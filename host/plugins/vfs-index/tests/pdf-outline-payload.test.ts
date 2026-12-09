import { describe, expect, it } from 'vitest';
import type { SqlExecutor } from '../../../platform/storage/api.ts';
import { getPdfOutlineJsonRow } from '../repository/pdf.ts';
import {
  buildPdfOutlinePayload, hashOutlineSource, parsePdfOutlinePayload, splitExtractedTextPages,
  type PdfOutlineNode, PDF_OUTLINE_PAYLOAD_VERSION,
} from '../src/pdf-outline.ts';

const BOOK = [
  '# Chapter 1 Introduction',
  'Body prose that should never become a heading.',
  '\f## 1.1 Background',
  'More prose.',
  '\f## 1.2 Motivation',
  'Prose.',
].join('\n');

function flatten(nodes: readonly PdfOutlineNode[]): PdfOutlineNode[] {
  return nodes.flatMap(node => [node, ...flatten(node.children)]);
}

describe('pdf outline payload', () => {
  it('splits \\f-joined text back into page-indexed pages', () => {
    expect(splitExtractedTextPages('a\fb\fc')).toEqual([
      { page_index: 0, text: 'a' },
      { page_index: 1, text: 'b' },
      { page_index: 2, text: 'c' },
    ]);
  });

  it('serializes a payload whose hash and shape survive a read-back', () => {
    const stored = buildPdfOutlinePayload(BOOK);
    expect(stored).not.toBeNull();
    const payload = JSON.parse(stored!) as { v: number; sourceHash: string; nodeCount: number };
    expect(payload.v).toBe(PDF_OUTLINE_PAYLOAD_VERSION);
    expect(payload.sourceHash).toBe(hashOutlineSource(BOOK));

    const nodes = parsePdfOutlinePayload(stored, BOOK);
    expect(nodes).not.toBeNull();
    const flat = flatten(nodes!);
    expect(flat.map(node => node.title)).toEqual([
      'Chapter 1 Introduction',
      '1.1 Background',
      '1.2 Motivation',
    ]);
    // Page ranges derive from the page each heading starts on.
    expect(flat.map(node => node.pageStart)).toEqual([0, 1, 2]);
    expect(payload.nodeCount).toBe(flat.length);
  });

  it('treats a payload built from different text as stale', () => {
    const stored = buildPdfOutlinePayload(BOOK);
    expect(parsePdfOutlinePayload(stored, `${BOOK}\nappendix`)).toBeNull();
  });

  it('rejects malformed, version-mismatched and missing payloads', () => {
    const stored = buildPdfOutlinePayload(BOOK)!;
    const parsed = JSON.parse(stored) as Record<string, unknown>;
    expect(parsePdfOutlinePayload('{not json', BOOK)).toBeNull();
    expect(parsePdfOutlinePayload(JSON.stringify({ ...parsed, v: 999 }), BOOK)).toBeNull();
    expect(parsePdfOutlinePayload(null, BOOK)).toBeNull();
    expect(parsePdfOutlinePayload(stored, null)).toBeNull();
  });

  it('returns null instead of an empty shell when no heading is detectable', () => {
    expect(buildPdfOutlinePayload('')).toBeNull();
    expect(buildPdfOutlinePayload('   \n  ')).toBeNull();
    expect(buildPdfOutlinePayload('Just one paragraph of prose without any structure.')).toBeNull();
  });

  it('hashes deterministically and distinguishes near-identical text', () => {
    expect(hashOutlineSource(BOOK)).toBe(hashOutlineSource(BOOK));
    expect(hashOutlineSource(BOOK)).toHaveLength(16);
    expect(hashOutlineSource(BOOK)).not.toBe(hashOutlineSource(`${BOOK} `));
  });
});

describe('pdf outline read path', () => {
  function dbReturning(row: Record<string, unknown> | undefined): SqlExecutor {
    return { get: () => row } as unknown as SqlExecutor;
  }

  it('reads outline_json together with the text used to build it', () => {
    const stored = buildPdfOutlinePayload(BOOK)!;
    const row = getPdfOutlineJsonRow(dbReturning({ outline_json: stored, extracted_text: BOOK }), 'file_1');
    expect(row).toEqual({ outlineJson: stored, extractedText: BOOK });

    const nodes = parsePdfOutlinePayload(row!.outlineJson, row!.extractedText);
    expect(nodes?.map(node => node.title)).toEqual([
      'Chapter 1 Introduction',
    ]);
  });

  it('reports a missing file and a null column distinctly', () => {
    expect(getPdfOutlineJsonRow(dbReturning(undefined), 'file_missing')).toBeNull();
    expect(getPdfOutlineJsonRow(dbReturning({ outline_json: null, extracted_text: 'x' }), 'file_1'))
      .toEqual({ outlineJson: null, extractedText: 'x' });
  });
});
