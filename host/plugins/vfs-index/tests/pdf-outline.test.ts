import { expect, it } from 'vitest';
import { buildPdfOutline, type PdfOutlineNode, type PdfOutlinePage } from '../src/pdf-outline.ts';

function page(page_index: number, text: string): PdfOutlinePage {
  return { page_index, text };
}

function maxLevel(nodes: readonly PdfOutlineNode[]): number {
  return nodes.reduce((max, node) => Math.max(max, node.level, maxLevel(node.children)), 0);
}

it('builds a nested outline in page order and closes ranges at the next sibling', () => {
  const outline = buildPdfOutline([
    page(0, '1 Introduction\nOpening context.'),
    page(1, '1.1 Scope\nScope text.'),
    page(2, '1.1.1 Details\nDetail text.'),
    page(3, '1.2 Usage\nUsage text.'),
    page(4, '2 Conclusion\nClosing context.'),
  ]);

  expect(outline.map(node => [node.title, node.level, node.pageStart, node.pageEnd])).toEqual([
    ['1 Introduction', 1, 0, 3],
    ['2 Conclusion', 1, 4, 4],
  ]);
  expect(outline[0]!.children.map(node => [node.title, node.level, node.pageStart, node.pageEnd])).toEqual([
    ['1.1 Scope', 2, 1, 2],
    ['1.2 Usage', 2, 3, 3],
  ]);
  expect(outline[0]!.children[0]!.children).toHaveLength(1);
  expect(outline[0]!.children[0]!.children[0]!.title).toBe('1.1.1 Details');
  expect(outline[0]!.children[0]!.children[0]!.pageEnd).toBe(2);
});

it('recognizes markdown and short title-style headings while retaining their titles', () => {
  const outline = buildPdfOutline([page(0, [
    '# Document',
    '## Background',
    'METHODS',
    'Research Design',
    'This is ordinary prose, not a heading.',
  ].join('\n'))]);

  expect(outline.map(node => [node.title, node.level])).toEqual([
    ['Document', 1],
    ['METHODS', 1],
    ['Research Design', 1],
  ]);
  expect(outline[0]!.children.map(node => [node.title, node.level])).toEqual([
    ['Background', 2],
  ]);
});

it('does not promote ordinary prose, list items, or page numbers to headings', () => {
  const outline = buildPdfOutline([page(0, [
    'This is an ordinary prose sentence without a heading marker',
    '1. This is a normal list item that ends with a period.',
    '2 apples are on the table.',
    '2024',
    'the quick brown fox',
  ].join('\n'))]);

  expect(outline).toEqual([]);
});

it('assigns deterministic distinct ids to duplicate titles', () => {
  const pages = [
    page(0, '1 Repeated\n1 Repeated'),
    page(1, '1 Repeated'),
  ];
  const first = buildPdfOutline(pages);
  const second = buildPdfOutline(pages);
  const ids = first.map(node => node.id);

  expect(first).toEqual(second);
  expect(new Set(ids).size).toBe(ids.length);
  expect(first.map(node => node.title)).toEqual(['1 Repeated', '1 Repeated', '1 Repeated']);
});

it('includes empty trailing pages in ranges and ignores empty pages as headings', () => {
  const outline = buildPdfOutline([
    page(0, '1 Start'),
    page(1, ''),
    page(2, 'Continuation without a heading'),
    page(3, '2 End'),
    page(4, ''),
  ]);

  expect(outline.map(node => [node.title, node.pageStart, node.pageEnd])).toEqual([
    ['1 Start', 0, 2],
    ['2 End', 3, 4],
  ]);
});

it('recognizes Arabic and Chinese chapter headings with conservative levels', () => {
  const outline = buildPdfOutline([
    page(0, '第1章 绪论'),
    page(1, '第一节 背景'),
    page(2, '背景说明。'),
    page(3, '第2章 方法'),
    page(4, '第一章 附录标题'),
  ]);

  expect(outline.map(node => [node.title, node.level, node.pageStart, node.pageEnd])).toEqual([
    ['第1章 绪论', 1, 0, 2],
    ['第2章 方法', 1, 3, 3],
    ['第一章 附录标题', 1, 4, 4],
  ]);
  expect(outline[0]!.children.map(node => [node.title, node.level, node.pageStart, node.pageEnd])).toEqual([
    ['第一节 背景', 2, 1, 2],
  ]);
});

it('caps detected outline depth without losing the heading', () => {
  const outline = buildPdfOutline([page(0, '1 Root\n1.1 One\n1.1.1 Two\n1.1.1.1 Three\n1.1.1.1.1 Four\n1.1.1.1.1.1 Five\n1.1.1.1.1.1.1 Six')]);
  const deepest = outline[0]!.children[0]!.children[0]!.children[0]!.children[0]!.children[0]!.children[0]!;

  expect(outline[0]!.children[0]!.children[0]!.children[0]!.children[0]!.children[0]!.level).toBe(6);
  expect(deepest.level).toBe(6);
  expect(deepest.title).toBe('1.1.1.1.1.1.1 Six');
  expect(deepest.children).toHaveLength(0);
  expect(maxLevel(outline)).toBe(6);
});
