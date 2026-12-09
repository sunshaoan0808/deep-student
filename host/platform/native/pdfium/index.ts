/**
 * PDFium adapter over `@embedpdf/pdfium`'s raw FPDF exports.
 *
 * Rust uses `pdfium-render 0.9.4` bound to the `pdfium_7350` prebuilt. The
 * npm package embeds PDFium `chromium/7689`, so API behaviour is reproduced
 * call-for-call but raster output is not guaranteed to be byte-identical.
 *
 * Text uses the same `FPDFText_GetBoundedText(0, height, width, 0)` call as
 * `pdfium-render`'s `PdfPageText::all()`; rendering clears to white and asks
 * PDFium to reverse BGRA into RGBA (`FPDF_REVERSE_BYTE_ORDER`).
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { init, type WrappedPdfiumModule } from '@embedpdf/pdfium';
import type { NativePdfium, PdfTextLine, PdfiumDocument, PdfiumPage } from './api.ts';
import { pdfiumDiagnostics } from './diagnostics.ts';

const FPDF_ANNOT = 0x01;
const FPDF_REVERSE_BYTE_ORDER = 0x10;
const FPDF_BITMAP_BGRA = 4;

let pdfiumPromise: Promise<WrappedPdfiumModule> | null = null;

/** Rust logs page-level text failures with `debug!`; the plugin installs the sink. */
let logSink: ((line: string) => void) | null = null;

export function setPdfiumLogSink(sink: ((line: string) => void) | null): void {
  logSink = sink;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function loadPdfium(): Promise<WrappedPdfiumModule> {
  if (pdfiumPromise === null) {
    // Rust OnceLock caches failures as well as successful initialization.
    pdfiumPromise = Promise.resolve().then(() => {
      const require = createRequire(import.meta.url);
      const wasmPath = require.resolve('@embedpdf/pdfium/pdfium.wasm');
      return init({ wasmBinary: readFileSync(wasmPath) });
    }).then((module) => {
      module.PDFiumExt_Init();
      return module;
    });
  }
  return pdfiumPromise;
}

/** `FPDF_GetLastError` values; `pdfium-render` surfaces these as load failures. */
const LOAD_ERRORS: Record<number, string> = {
  0: 'success',
  1: 'unknown error',
  2: 'file not found or could not be opened',
  3: 'file not in PDF format or corrupted',
  4: 'password required or incorrect password',
  5: 'unsupported security scheme',
  6: 'page not found or content cannot be rendered',
};

function loadErrorCode(module: WrappedPdfiumModule): number {
  return module.FPDF_GetLastError();
}

function describeLoadError(module: WrappedPdfiumModule): string {
  const code = loadErrorCode(module);
  return `PDF document load failed (FPDF_GetLastError=${code}: ${LOAD_ERRORS[code] ?? 'unknown'})`;
}

export class PdfiumError extends Error {
  readonly code: number | null;
  constructor(message: string, code: number | null = null) {
    super(message);
    this.name = 'PdfiumError';
    this.code = code;
  }
}

function utf16(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('utf16le');
}

async function openDocument(bytes: Uint8Array, password: string | null | undefined): Promise<PdfiumDocument> {
  if (bytes.length === 0) throw new PdfiumError('PDF document load failed (empty input)');
  const module = await loadPdfium();
  // Emscripten may grow (and replace) the heap during any PDFium call, so never
  // cache HEAPU8 across allocations or library calls.
  const heap = (): Uint8Array => (module.pdfium as unknown as { HEAPU8: Uint8Array }).HEAPU8;
  const dataPointer = module.pdfium.wasmExports.malloc(bytes.length);
  if (dataPointer === 0) throw new PdfiumError('PDF document load failed (out of memory)');
  heap().set(bytes, dataPointer);
  // PDFium keeps the memory buffer alive for the lifetime of the document.
  const document = module.FPDF_LoadMemDocument64(dataPointer, bytes.length, password ?? '');
  if (document === 0) {
    module.pdfium.wasmExports.free(dataPointer);
    throw new PdfiumError(describeLoadError(module), loadErrorCode(module));
  }
  const pageCount = module.FPDF_GetPageCount(document);
  let closed = false;

  const requireOpen = (): void => {
    if (closed) throw new PdfiumError('PDF document is closed');
  };

  const withPage = async <T>(index: number, action: (page: number, width: number, height: number) => T): Promise<T> => {
    requireOpen();
    if (!Number.isInteger(index) || index < 0 || index >= pageCount) {
      throw new PdfiumError(`PDF page index out of range: ${index}`);
    }
    const page = module.FPDF_LoadPage(document, index);
    if (page === 0) {
      throw new PdfiumError(describeLoadError(module), loadErrorCode(module));
    }
    try {
      return action(page, module.FPDF_GetPageWidthF(page), module.FPDF_GetPageHeightF(page));
    } finally {
      module.FPDF_ClosePage(page);
    }
  };

  const text = (page: number, width: number, height: number): string => {
    const textPage = module.FPDFText_LoadPage(page);
    // pdfium-render's `PdfPage::text()` propagates the constructor failure;
    // `extract_text_from_document` logs it and skips the page.
    if (textPage === 0) throw new PdfiumError('PDF text page load failed');
    try {
      // pdfium-render 0.9.4 `PdfPageText::all()` -> `inside_rect(page_size())`,
      // whose PDF coordinate rect is (bottom=0, left=0, top=height, right=width).
      const count = module.FPDFText_GetBoundedText(textPage, 0, height, width, 0, 0, 0);
      if (count <= 0) return '';
      const buffer = module.pdfium.wasmExports.malloc(count * 2);
      if (buffer === 0) throw new PdfiumError('PDF text extraction failed (out of memory)');
      try {
        const written = module.FPDFText_GetBoundedText(textPage, 0, height, width, 0, buffer, count);
        if (written <= 0) return '';
        return utf16(heap().subarray(buffer, buffer + written * 2));
      } finally {
        module.pdfium.wasmExports.free(buffer);
      }
    } finally {
      module.FPDFText_ClosePage(textPage);
    }
  };

  /**
   * Line-level typography, read char-by-char from the text page.
   *
   * `FPDFText_GetBoundedText` only returns a flat string, so heading detection
   * cannot see font size or weight.  Walking `FPDFText_CountChars` gives both,
   * plus the char box needed to regroup the flat text into visual lines.
   */
  const textLines = (page: number): PdfTextLine[] => {
    const textPage = module.FPDFText_LoadPage(page);
    if (textPage === 0) throw new PdfiumError('PDF text page load failed');
    // 4 doubles: left, right, bottom, top.  PDFium writes through these
    // pointers on every call, so the buffer is reused for the whole page.
    const boxBytes = 4 * 8;
    const boxPointer = module.pdfium.wasmExports.malloc(boxBytes);
    if (boxPointer === 0) {
      module.FPDFText_ClosePage(textPage);
      throw new PdfiumError('PDF text extraction failed (out of memory)');
    }
    try {
      const count = module.FPDFText_CountChars(textPage);
      if (count <= 0) return [];
      const lines: PdfTextLine[] = [];
      let current: { parts: string[]; size: number; weight: number; left: number; bottom: number } | null = null;
      const flush = (): void => {
        if (current === null) return;
        const joined = current.parts.join('').trim();
        if (joined.length > 0) {
          lines.push({ text: joined, size: current.size, weight: current.weight, x: current.left });
        }
        current = null;
      };

      for (let index = 0; index < count; index += 1) {
        const code = module.FPDFText_GetUnicode(textPage, index);
        if (code === 0) continue;
        // PDFium reports soft line breaks as control characters; they end a
        // visual line just like a box jump does.
        if (code === 0x0d || code === 0x0a) {
          flush();
          continue;
        }
        const weight = module.FPDFText_GetFontWeight(textPage, index);
        module.FPDFText_GetCharBox(textPage, index, boxPointer, boxPointer + 8, boxPointer + 16, boxPointer + 24);
        const view = new DataView((module.pdfium as unknown as { HEAPU8: Uint8Array }).HEAPU8.buffer, boxPointer, boxBytes);
        const left = view.getFloat64(0, true);
        const right = view.getFloat64(8, true);
        const bottom = view.getFloat64(16, true);
        const top = view.getFloat64(24, true);
        // `FPDFText_GetFontSize` reports the font's base size (1.0 for text
        // drawn through a scaling matrix), so the rendered glyph box is the
        // only reliable size signal.
        const height = Number.isFinite(top - bottom) ? Math.max(0, top - bottom) : 0;
        const width = Number.isFinite(right - left) ? Math.max(0, right - left) : 0;
        const char = String.fromCharCode(code);
        const isBlank = char.trim().length === 0 || (width < 0.05 && height < 0.05);
        const tolerance = Math.max(2, (current?.size ?? 0) * 0.6);

        if (current !== null && Math.abs(bottom - current.bottom) > tolerance) {
          flush();
        }
        if (current === null) {
          current = { parts: [], size: 0, weight: 0, left, bottom };
        }
        current.parts.push(char);
        if (!isBlank && height > current.size) current.size = height;
        if (Number.isFinite(weight) && weight > current.weight) current.weight = weight;
        if (Number.isFinite(left) && left < current.left) current.left = left;
      }
      flush();
      return lines;
    } finally {
      module.pdfium.wasmExports.free(boxPointer);
      module.FPDFText_ClosePage(textPage);
    }
  };

  const documentHandle: PdfiumDocument = {
    pageCount,
    async page(index: number): Promise<PdfiumPage> {
      const [width, height] = await withPage(index, (_page, pageWidth, pageHeight) => [pageWidth, pageHeight]);
      return {
        width,
        height,
        async text() {
          return withPage(index, (page, pageWidth, pageHeight) => text(page, pageWidth, pageHeight));
        },
        async lines() {
          return withPage(index, (page) => textLines(page));
        },
        async render(options) {
          const { width: targetWidth, height: targetHeight, annotations } = options;
          if (!Number.isSafeInteger(targetWidth) || targetWidth <= 0
            || !Number.isSafeInteger(targetHeight) || targetHeight <= 0) {
            throw new RangeError('render width and height must be positive integers');
          }
          return withPage(index, (page) => {
            const stride = targetWidth * 4;
            const size = stride * targetHeight;
            const buffer = module.pdfium.wasmExports.malloc(size);
            if (buffer === 0) throw new PdfiumError('PDF render failed (out of memory)');
            const bitmap = module.FPDFBitmap_CreateEx(targetWidth, targetHeight, FPDF_BITMAP_BGRA, buffer, stride);
            if (bitmap === 0) {
              module.pdfium.wasmExports.free(buffer);
              throw new PdfiumError('PDF render failed (bitmap allocation)');
            }
            try {
              module.FPDFBitmap_FillRect(bitmap, 0, 0, targetWidth, targetHeight, 0xffffffff);
              const flags = FPDF_REVERSE_BYTE_ORDER | (annotations ? FPDF_ANNOT : 0);
              module.FPDF_RenderPageBitmap(bitmap, page, 0, 0, targetWidth, targetHeight, 0, flags);
              return {
                width: targetWidth,
                height: targetHeight,
                rgba: new Uint8Array(heap().subarray(buffer, buffer + size)),
              };
            } finally {
              module.FPDFBitmap_Destroy(bitmap);
              module.pdfium.wasmExports.free(buffer);
            }
          });
        },
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      module.FPDF_CloseDocument(document);
      module.pdfium.wasmExports.free(dataPointer);
    },
  };

  return documentHandle;
}

export const pdfium: NativePdfium = {
  diagnostics: () => pdfiumDiagnostics(loadPdfium, (bytes) => openDocument(bytes, null),
    createRequire(import.meta.url).resolve('@embedpdf/pdfium/pdfium.wasm')),
  open: openDocument,
  async extractText(bytes) {
    // `pdfium_utils.rs::extract_text_from_document`: one `\f` between pages,
    // each page trimmed, embedded form feeds replaced by newlines, empty pages skipped.
    const document = await openDocument(bytes, null);
    try {
      let output = '';
      for (let index = 0; index < document.pageCount; index++) {
        if (index > 0) output += '\f';
        try {
          const page = await document.page(index);
          try {
            const pageText = await page.text();
            if (pageText.trim().length > 0) output += pageText.split('\f').join('\n').trim();
          } catch (error) {
            logSink?.(`[Pdfium] Failed to extract text from page ${index}: ${errorText(error)}`);
          }
        } catch (error) {
          logSink?.(`[Pdfium] Failed to get page ${index}: ${errorText(error)}`);
          continue;
        }
      }
      return output;
    } finally {
      await document.close();
    }
  },
};

export { openDocument as openPdfiumDocument };
