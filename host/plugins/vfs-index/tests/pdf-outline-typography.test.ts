import { describe, expect, it } from 'vitest';

import {
  buildPdfOutline,
  buildPdfOutlinePayload,
  type PdfHeadingHints,
  type PdfOutlineNode,
  type PdfOutlinePage,
} from '../src/pdf-outline.ts';

type Line = { text: string; size: number; weight?: number };

const BODY = 10;

/** Thesis body face: 8.5pt, regular weight. */
const thinBody: readonly Line[] = Array.from({ length: 8 }, (_, index) => ({
  text: `body text of the thesis line number ${index + 1}`,
  size: 8.5,
  weight: 400,
}));

/** Six body lines, enough for a page to carry its own body-size estimate. */
const BODY_LINES: readonly Line[] = Array.from({ length: 6 }, (_, index) => ({
  text: `正文正文正文正文正文第${index + 1}行`,
  size: BODY,
  weight: 400,
}));

function build(hintsPerPage: readonly { page: number; lines: readonly Line[] }[], pageCount: number) {
  const pages: PdfOutlinePage[] = Array.from({ length: pageCount }, (_, index) => ({
    page_index: index,
    text: (hintsPerPage.find(entry => entry.page === index)?.lines ?? []).map(line => line.text).join('\n'),
  }));
  const hints: PdfHeadingHints[] = hintsPerPage.map(entry => ({
    page_index: entry.page,
    lines: entry.lines.map(line => ({ text: line.text, size: line.size, weight: line.weight ?? 400 })),
  }));
  return buildPdfOutline(pages, hints);
}

function flatten(nodes: readonly PdfOutlineNode[], depth = 1): Array<{ title: string; level: number; page: number }> {
  return nodes.flatMap(node => [
    { title: node.title, level: depth, page: node.pageStart },
    ...flatten(node.children, depth + 1),
  ]);
}

describe('typography lane', () => {
  it('derives levels from the size ladder (篇 / 章 / 节)', () => {
    const outline = build(
      [
        { page: 0, lines: [{ text: '第一篇 基础', size: 28 }, { text: '第 1 章 表面组装技术', size: 17 }, ...BODY_LINES] },
        { page: 1, lines: [{ text: '1.1 焊接原理', size: 12 }, ...BODY_LINES] },
      ],
      2,
    );

    expect(flatten(outline).map(node => [node.title, node.level, node.page])).toEqual([
      ['第一篇 基础', 1, 0],
      ['第 1 章 表面组装技术', 2, 0],
      ['1.1 焊接原理', 3, 1],
    ]);
  });

  it('accepts a short bold heading at body size but rejects bold prose', () => {
    const outline = build(
      [
        {
          page: 0,
          lines: [
            ...thinBody,
            { text: 'Chapter 1', size: 9.7, weight: 680 },
            { text: 'RELIABILITY CAPABILITY', size: 9.7, weight: 680 },
            { text: 'This chapter introduces a set of key practices', size: 8.5, weight: 680 },
            { text: 'an organization has the ability to design', size: 8.5, weight: 680 },
            ...thinBody.slice(0, 2),
            { text: '1.1 Reliability as an advantage', size: 8.5, weight: 680 },
            { text: 'Body text of the section follows here', size: 8.5, weight: 400 },
            ...thinBody.slice(0, 3),
          ],
        },
      ],
      1,
    );

    const titles = flatten(outline).map(node => node.title);

    // The split display heading is joined; the wrapped bold paragraph is not a node.
    expect(titles).toContain('Chapter 1 RELIABILITY CAPABILITY');
    expect(titles).toContain('1.1 Reliability as an advantage');
    expect(titles.some(title => title.startsWith('This dissertation'))).toBe(false);
  });

  it('drops running headers but keeps the larger title on its own page', () => {
    const outline = build(
      [
        { page: 0, lines: [{ text: '第 1 章 表面组装技术', size: 17 }, ...BODY_LINES] },
        ...Array.from({ length: 11 }, (_, index) => ({
          page: index + 1,
          lines: [
            { text: '第 1 章 表面组装技术', size: BODY },
            ...(index === 5 ? [{ text: '1.2 焊膏印刷', size: 12 }] : []),
            ...BODY_LINES,
          ],
        })),
      ],
      12,
    );

    expect(flatten(outline).map(node => [node.title, node.page])).toEqual([
      ['第 1 章 表面组装技术', 0],
      ['1.2 焊膏印刷', 6],
    ]);
  });

  it('rejects captions, citations and TOC self-references', () => {
    const outline = build(
      [
        {
          page: 0,
          lines: [
            { text: 'Figure 5: Typical structures', size: 12 },
            { text: 'Table 3: Results of the test', size: 12 },
            { text: 'Kelley [8] also illustrated the effect', size: 12 },
            { text: 'Valette et al. [11] assessed the claim', size: 12 },
            { text: 'Table of Contents', size: 12 },
            { text: '2.1 Sample preparation', size: 12 },
            ...BODY_LINES,
            ...BODY_LINES,
            ...BODY_LINES,
          ],
        },
      ],
      1,
    );

    expect(flatten(outline).map(node => node.title)).toEqual(['2.1 Sample preparation']);
  });

  it('prefers the TOC lane when the document carries one', () => {
    const toc = [
      'Contents',
      '1 Introduction ......... 1',
      '2 Methods ......... 5',
      '3 Results ......... 9',
      '4 Discussion ......... 12',
      '5 Conclusion ......... 15',
    ].join('\n');
    const pageCount = 16;
    const pages: PdfOutlinePage[] = Array.from({ length: pageCount }, (_, index) => ({ page_index: index, text: '' }));
    pages[0] = { page_index: 0, text: toc };
    const titles: Record<number, string> = { 1: '1 Introduction', 5: '2 Methods', 9: '3 Results', 12: '4 Discussion', 15: '5 Conclusion' };
    for (const [index, title] of Object.entries(titles)) {
      pages[Number(index)] = { page_index: Number(index), text: title };
    }
    const hints: PdfHeadingHints[] = Array.from({ length: pageCount }, (_, index) => ({
      page_index: index,
      lines: [{ text: 'Typed Heading', size: 24, weight: 680 }],
    }));

    expect(flatten(buildPdfOutline(pages, hints)).map(node => [node.title, node.page])).toEqual([
      ['1 Introduction', 1],
      ['2 Methods', 5],
      ['3 Results', 9],
      ['4 Discussion', 12],
      ['5 Conclusion', 15],
    ]);
  });

  it('records a typography-built outline in the payload', () => {
    const pages: PdfOutlinePage[] = [{ page_index: 0, text: '第 1 章 表面组装技术' }];
    const hints: PdfHeadingHints[] = [
      {
        page_index: 0,
        lines: [
          { text: '第 1 章 表面组装技术', size: 17, weight: 680 },
          ...BODY_LINES.map(line => ({ text: line.text, size: line.size, weight: line.weight ?? 400 })),
        ],
      },
    ];

    const payload = buildPdfOutlinePayload(pages[0]!.text, hints);

    expect(payload).not.toBeNull();
    expect(JSON.parse(payload!).nodes.map((node: PdfOutlineNode) => node.title)).toEqual(['第 1 章 表面组装技术']);
  });
});
