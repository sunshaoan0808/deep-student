import { expect, it } from 'vitest';
import { buildPdfOutline, type PdfOutlineNode, type PdfOutlinePage } from '../src/pdf-outline.ts';

function page(page_index: number, text: string): PdfOutlinePage {
  return { page_index, text };
}

function flatten(nodes: readonly PdfOutlineNode[]): PdfOutlineNode[] {
  return nodes.flatMap(node => [node, ...flatten(node.children)]);
}

/** Builds a page list where printed page P lives at PDF index P + offset. */
function bodyPages(
  offset: number,
  totalPrintedPages: number,
  headings: ReadonlyArray<{ printed: number; text: string }>,
): PdfOutlinePage[] {
  const byPrinted = new Map(headings.map(heading => [heading.printed, heading.text]));
  return Array.from({ length: totalPrintedPages }, (_, position) => {
    const printed = position + 1;
    return page(printed - 1 + offset, byPrinted.get(printed) ?? `第 ${printed} 页正文`);
  });
}

it('rebuilds a Chinese textbook outline from the printed TOC and remaps page numbers', () => {
  const toc = [
    '目录',
    '上　　篇　　表面组装核心解析 /1',
    '第 1 章 表面组装技术基础 /3',
    '1.1 电子封装工程 /3',
    '1.2 主要工艺流程 /7',
    '第 2 章 工艺辅料 /59',
    '2.1 焊膏 /59',
    '2.2 贴片胶 /70',
  ].join('\n');
  const toc2 = [
    '下　　篇　　表面组装案例分析 /101',
    '第 3 章 典型缺陷分析 /103',
    '3.1 立碑 /103',
    '3.2 桥连 /110',
    '第 4 章 质量控制 /131',
    '4.1 检测方法 /131',
    '附录 A 术语表 /150',
  ].join('\n');

  const pages: PdfOutlinePage[] = [
    page(0, '封面'),
    page(1, '前言'),
    page(2, toc),
    page(3, toc2),
    ...bodyPages(2, 154, [
      { printed: 1, text: '上 篇 表面组装核心解析' },
      { printed: 3, text: '第 1 章 表面组装技术基础\n正文。' },
      { printed: 59, text: '第 2 章 工艺辅料\n正文。' },
      { printed: 103, text: '第 3 章 典型缺陷分析\n正文。' },
      { printed: 131, text: '第 4 章 质量控制\n正文。' },
      { printed: 150, text: '附录 A 术语表\n术语。' },
    ]),
  ];

  const outline = flatten(buildPdfOutline(pages));
  const byTitle = new Map(outline.map(node => [node.title, node]));

  // Hierarchy comes from the TOC numbering: 篇 -> 章 -> 节.
  expect(byTitle.get('第 1 章 表面组装技术基础')?.level).toBe(2);
  expect(byTitle.get('1.1 电子封装工程')?.level).toBe(3);
  expect(byTitle.get('附录 A 术语表')?.level).toBe(2);

  // Printed page 3 sits on PDF page index 4 (offset 2).
  expect(byTitle.get('第 1 章 表面组装技术基础')?.pageStart).toBe(4);
  expect(byTitle.get('第 2 章 工艺辅料')?.pageStart).toBe(60);
  expect(byTitle.get('4.1 检测方法')?.pageStart).toBe(132);

  // No cover/preface noise, and starts stay ordered.
  expect(outline.some(node => /^(封面|前言|目录)$/.test(node.title))).toBe(false);
  const starts = outline.map(node => node.pageStart);
  expect(starts).toEqual([...starts].sort((left, right) => left - right));
});

it('maps dot-leader thesis TOCs with roman front matter onto body pages', () => {
  const toc = [
    'Table of Contents',
    'Acknowledgements..... ii',
    'List of Tables..... v',
    'Chapter 1 Introduction..... 1',
    '1.1 Background..... 1',
    '1.2 Motivation of the Study..... 4',
    'Chapter 2 Literature Review..... 7',
    '2.1 Reliability Fundamentals..... 8',
    '2.2 Packaging Trends..... 12',
    'Chapter 3 Methodology..... 20',
    '3.1 Experimental Setup..... 21',
  ].join('\n');

  const pages: PdfOutlinePage[] = [
    page(0, 'CALIFORNIA STATE UNIVERSITY'),
    page(1, 'By'),
    page(2, 'Professor Michael G. Pecht'),
    page(3, 'A thesis submitted in partial fulfillment of the requirements for the degree of Doctor of Philosophy'),
    page(4, toc),
    page(5, 'Acknowledgements\nThanks.'),
    page(6, 'List of Tables\nTable 1.'),
    page(7, ''),
    page(8, ''),
    page(9, ''),
    page(10, ''),
    ...bodyPages(11, 30, [
      { printed: 1, text: 'Chapter 1 Introduction\nOpening.' },
      { printed: 7, text: 'Chapter 2 Literature Review\nText.' },
      { printed: 20, text: 'Chapter 3 Methodology\nText.' },
    ]),
  ];

  const outline = flatten(buildPdfOutline(pages));
  const byTitle = new Map(outline.map(node => [node.title, node]));

  expect(byTitle.get('Chapter 1 Introduction')?.level).toBe(1);
  expect(byTitle.get('1.1 Background')?.level).toBe(2);
  expect(byTitle.get('Chapter 2 Literature Review')?.level).toBe(1);
  expect(byTitle.get('Chapter 3 Methodology')?.pageStart).toBe(30);
  expect(byTitle.get('2.2 Packaging Trends')?.pageStart).toBe(22);

  // Roman-numeral front matter resolves to the page it really sits on.
  expect(byTitle.get('Acknowledgements')?.pageStart).toBe(5);
  // The TOC never references itself.
  expect(outline.some(node => /^(table of )?contents$/i.test(node.title))).toBe(false);

  // Front-matter noise pages must not become headings.
  expect(outline.some(node => /^(By|Professor|A thesis submitted)/i.test(node.title))).toBe(false);
  expect(outline.length).toBeLessThan(20);
});

it('ignores TOC-shaped pages that only appear once in the body text', () => {
  const outline = buildPdfOutline([
    page(0, '1 Introduction\n2 apples ..... 4'),
    page(1, 'Body text only.'),
  ]);

  // Fewer than the minimum entries: fall back to line heuristics.
  expect(outline.map(node => node.title)).toEqual(['1 Introduction']);
});
