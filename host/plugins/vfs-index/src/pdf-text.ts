import type { NativePdfium } from '../../../platform/native/pdfium/api.ts';
import { rustTrim } from '../../../platform/util/portable.ts';
import type { LaneLogger } from './logger.ts';
import type { PdfHeadingHints } from './pdf-outline.ts';

export async function openPdfWithEmptyPassword(bytes: Uint8Array, pdfium?: Pick<NativePdfium, 'open'>) {
  if (pdfium === undefined) {
    if (typeof Worker !== 'function' || typeof globalThis.location === 'undefined') {
      throw new Error('PDF 阅读器不可用');
    }
    pdfium = (await import('../../../platform/native/pdfium/web.ts')).webPdf;
  }
  // A PDF with an owner password can still grant access with a blank user password.
  return pdfium.open(bytes, '');
}

export async function readPdfText(
  bytes: Uint8Array,
  pdfium?: Pick<NativePdfium, 'open'>,
  logger?: Pick<LaneLogger, 'warn'>,
  signal?: AbortSignal,
): Promise<{ pageCount: number; text: string | null }> {
  const document = await openPdfWithEmptyPassword(bytes, pdfium);
  const pages: string[] = [];
  try {
    for (let index = 0; index < document.pageCount && !signal?.aborted; index += 1) {
      try {
        const page = await document.page(index);
        pages.push(rustTrim((await page.text()).replaceAll('\f', '\n')));
      } catch (error) {
        logger?.warn(`Failed to read PDF page ${index + 1}: ${String(error)}`);
        pages.push('');
      }
    }
    return { pageCount: document.pageCount, text: pages.some(Boolean) ? pages.join('\f') : null };
  } finally {
    await document.close();
  }
}

/**
 * Per-page typography for the outline's heading lane.
 *
 * Returns `null` when the renderer exposes no line API (older doubles) or when
 * every page fails, so callers fall back to text-only heuristics.  A page that
 * throws is skipped rather than failing the whole document.
 */
export async function readPdfHeadingHints(
  bytes: Uint8Array,
  pdfium?: Pick<NativePdfium, 'open'>,
  logger?: Pick<LaneLogger, 'warn'>,
  signal?: AbortSignal,
): Promise<PdfHeadingHints[] | null> {
  const document = await openPdfWithEmptyPassword(bytes, pdfium);
  const hints: PdfHeadingHints[] = [];
  try {
    for (let index = 0; index < document.pageCount && !signal?.aborted; index += 1) {
      try {
        const page = await document.page(index);
        if (typeof page.lines !== 'function') return null;
        const lines = await page.lines();
        hints.push({
          page_index: index,
          lines: lines.map(line => ({ text: line.text, size: line.size, weight: line.weight })),
        });
      } catch (error) {
        logger?.warn(`Failed to read PDF typography for page ${index + 1}: ${String(error)}`);
      }
    }
    return hints.length > 0 ? hints : null;
  } finally {
    await document.close();
  }
}
