export interface PdfOutlinePage {
  page_index: number;
  text: string;
}

export interface PdfOutlineNode {
  id: string;
  title: string;
  level: number;
  pageStart: number;
  pageEnd: number;
  children: PdfOutlineNode[];
}

type DetectedHeading = {
  title: string;
  rawLevel: number;
};

/** One visual line as the PDF renderer laid it out (see `PdfTextLine`). */
export interface PdfHeadingHintLine {
  text: string;
  /** Rendered glyph height in points — the only size signal that survives
   *  text-matrix scaling (`FPDFText_GetFontSize` reports the base font size). */
  size: number;
  /** Font weight 0-900 as reported by the PDF; 0 when unknown. */
  weight: number;
}

/** Per-page typography, computed while the PDF bytes are available. */
export interface PdfHeadingHints {
  page_index: number;
  lines: readonly PdfHeadingHintLine[];
}

type HeadingOccurrence = DetectedHeading & {
  pageStart: number;
  order: number;
};

type InternalOutlineNode = PdfOutlineNode & {
  rawLevel: number;
};

/** A table-of-contents line: title plus the page number printed in the book. */
type TocEntry = {
  title: string;
  rawLevel: number;
  /** Printed page number (1-based); `null` for roman-numeral front matter. */
  printedPage: number | null;
  /** PDF page index the entry was printed on (the TOC page itself). */
  tocPageIndex: number;
  order: number;
};

/** A TOC entry that has been mapped onto a PDF page index. */
type TocMappedEntry = TocEntry & { pageStart: number };

const MAX_OUTLINE_LEVEL = 6;

/** Minimum TOC lines before the TOC lane is trusted over line heuristics. */
const MIN_TOC_ENTRIES = 5;

/** Page markers that identify a front-matter table of contents. */
const TOC_PAGE_HINTS = ['目录', '目 录', 'contents', 'table of contents', 'inhaltsverzeichnis'];

/** Front-matter / colophon lines that are never real section headings. */
const NOISE_TITLE_PATTERNS: readonly RegExp[] = [
  /^by$/i,
  /^directed by\b/i,
  /^copyright\b/i,
  /^©/,
  /^isbn[\s:]/i,
  /^issn[\s:]/i,
  /^doi[\s:]/i,
  /^https?:\/\//i,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/,
  /\bdoctor of philosophy\b/i,
  /\bprofessor\b/i,
  /^department of\b/i,
  /^university of\b/i,
  /^faculty of\b/i,
  /^(the )?graduate school\b/i,
  /^in partial fulfillment\b/i,
  /^中国版本图书馆/i,
  /^图书在版编目/i,
  /^版权所有/i,
];
const TITLE_STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'as',
  'at',
  'by',
  'for',
  'from',
  'in',
  'of',
  'on',
  'or',
  'the',
  'to',
  'via',
  'with',
]);

const WORD_PATTERN = /[A-Za-z]+(?:['’-][A-Za-z]+)*/g;
const CHINESE_ORDINAL = '(?:\\d+(?:\\.\\d+)*|[零〇一二三四五六七八九十百千万亿两]+|[（(][零〇一二三四五六七八九十百千万亿两]+[）)])';

/**
 * Build a conservative, deterministic outline from page-indexed PDF text.
 *
 * No PDF or persistence state is consulted here.  Heading levels are capped
 * at six so deeper headings remain represented without creating a seventh
 * public level.
 */
export function buildPdfOutline(pages: readonly PdfOutlinePage[], hints?: readonly PdfHeadingHints[]): PdfOutlineNode[] {
  const orderedPages = pages
    .map((page, originalOrder) => ({ page, originalOrder }))
    .sort((left, right) => {
      const pageDifference = left.page.page_index - right.page.page_index;
      return pageDifference || left.originalOrder - right.originalOrder;
    });

  if (orderedPages.length === 0) {
    return [];
  }

  const lastPageIndex = orderedPages[orderedPages.length - 1]!.page.page_index;
  const tocOutline = buildTocOutline(orderedPages, lastPageIndex);
  if (tocOutline !== null) {
    return tocOutline;
  }
  // Typography lane: extracted text alone cannot tell a heading from a body
  // line, but font size and weight can.  Hints come from the PDF itself, so
  // they are only available while the bytes are in hand.
  if (hints !== undefined && hints.length > 0) {
    const typography = buildTypographyOutline(orderedPages, hints, lastPageIndex);
    if (typography !== null) {
      return typography;
    }
  }
  return buildHeuristicOutline(orderedPages, lastPageIndex);
}

/**
 * Preferred lane: rebuild the outline from the printed table of contents.
 *
 * A TOC line carries both the title hierarchy and the page number the reader
 * sees, so the only extra work is mapping printed pages onto PDF pages.  That
 * mapping is derived from where the entries actually appear in the body, which
 * absorbs front matter, blank pages and roman-numeral numbering.
 *
 * Returns `null` when the document has no usable TOC, letting the line
 * heuristics take over.
 */
function buildTocOutline(
  orderedPages: readonly { page: PdfOutlinePage }[],
  lastPageIndex: number,
): PdfOutlineNode[] | null {
  const entries = collectTocEntries(orderedPages);
  if (entries.length < MIN_TOC_ENTRIES) {
    return null;
  }

  const tocPageIndexes = new Set(entries.map(entry => entry.tocPageIndex));
  const lastTocPageIndex = Array.from(tocPageIndexes).reduce((max, value) => Math.max(max, value), 0);
  const pageTextByIndex = new Map<number, string>();
  for (const { page } of orderedPages) {
    pageTextByIndex.set(page.page_index, normalizeForMatch(page.text ?? ''));
  }
  const anchors = locateTocAnchors(entries, pageTextByIndex, lastTocPageIndex);
  if (anchors.size === 0) {
    return null;
  }

  const offset = medianAnchorOffset(entries, anchors);
  const nodes = materializeTocNodes(entries, anchors, offset, lastPageIndex);
  if (nodes.length === 0) {
    return null;
  }

  const roots: InternalOutlineNode[] = [];
  const stack: InternalOutlineNode[] = [];
  let previousStart = 0;

  for (const entry of nodes) {
    const pageStart = Math.max(previousStart, entry.pageStart);
    previousStart = pageStart;
    const node: InternalOutlineNode = {
      id: `pdf-outline-toc-${entry.order.toString(36)}`,
      title: entry.title,
      level: Math.min(entry.rawLevel, MAX_OUTLINE_LEVEL),
      pageStart,
      pageEnd: lastPageIndex,
      children: [],
      rawLevel: entry.rawLevel,
    };

    while (stack.length > 0 && stack[stack.length - 1]!.rawLevel >= node.rawLevel) {
      stack.pop();
    }

    const parent = stack[stack.length - 1];
    const siblings = parent === undefined ? roots : parent.children;
    siblings.push(node);
    stack.push(node);
  }

  assignPageRanges(roots, lastPageIndex);
  return stripInternalFields(roots);
}

/** Collects the first run of TOC pages that carries enough entries to trust. */
function collectTocEntries(orderedPages: readonly { page: PdfOutlinePage }[]): TocEntry[] {
  const perPage = new Map<number, TocEntry[]>();

  for (const { page } of orderedPages) {
    const text = typeof page.text === 'string' ? page.text : '';
    if (text.length === 0) continue;
    const parsed = parseTocPage(text, page.page_index);
    if (parsed.length > 0) {
      perPage.set(page.page_index, parsed);
    }
  }

  const pageIndexes = Array.from(perPage.keys()).sort((left, right) => left - right);
  const runs: number[][] = [];

  for (const pageIndex of pageIndexes) {
    const current = runs[runs.length - 1];
    if (current !== undefined && pageIndex - current[current.length - 1]! <= 1) {
      current.push(pageIndex);
    } else {
      runs.push([pageIndex]);
    }
  }

  for (const run of runs) {
    const runEntries = run.flatMap(pageIndex => perPage.get(pageIndex) ?? []);
    if (runEntries.length < MIN_TOC_ENTRIES) continue;
    const hasHint = run.some(pageIndex => hasTocHint(orderedPages, pageIndex));
    if (!hasHint && runEntries.length < MIN_TOC_ENTRIES * 2) continue;
    return reindexTocEntries(runEntries);
  }

  return [];
}

/**
 * Numbers entries in document order and, when the book has 篇/Part headings,
 * nests chapters one level below them.
 */
function reindexTocEntries(entries: readonly TocEntry[]): TocEntry[] {
  const hasPart = entries.some(entry => isPartTitle(entry.title));
  return entries.map((entry, index) => ({
    ...entry,
    order: index,
    rawLevel: hasPart && !isPartTitle(entry.title)
      ? Math.min(entry.rawLevel + 1, MAX_OUTLINE_LEVEL)
      : entry.rawLevel,
  }));
}

function isPartTitle(title: string): boolean {
  return /^[上下中]\s*篇/.test(title)
    || /^第\s*[零〇一二三四五六七八九十百千0-9]+\s*篇/.test(title)
    || /^part\s+[0-9ivx]+/i.test(title);
}

function hasTocHint(orderedPages: readonly { page: PdfOutlinePage }[], pageIndex: number): boolean {
  const page = orderedPages.find(entry => entry.page.page_index === pageIndex)?.page;
  if (page === undefined) return false;
  const text = (page.text ?? '').toLocaleLowerCase();
  return TOC_PAGE_HINTS.some(hint => text.includes(hint));
}

/** Parses one page worth of TOC lines; empty when the page is not TOC-like. */
function parseTocPage(text: string, pageIndex: number): TocEntry[] {
  const entries: TocEntry[] = [];

  for (const rawLine of text.split(/\r\n?|\n/)) {
    const line = rawLine.replace(/[\u00a0\u3000]/g, ' ').trim();
    if (line.length === 0) continue;

    const parsed = parseTocLine(line);
    if (parsed === null) continue;
    entries.push({
      ...parsed,
      rawLevel: inferTocLevel(parsed.title, entries.length),
      tocPageIndex: pageIndex,
      order: entries.length,
    });
  }

  return entries;
}

function parseTocLine(line: string): { title: string; printedPage: number | null } | null {
  // 1) dot / middle-dot / ellipsis leaders: "2.5 Weighting factors ..... 31"
  const leaders = /^(.*?\S)\s*[.·…]{2,}\s*([0-9]{1,4}|[ivxlcdm]{1,7})\s*$/i.exec(line);
  if (leaders !== null) {
    return finishTocEntry(leaders[1]!, leaders[2]!);
  }

  // 2) slash page marks, common in Chinese textbooks: "第 1 章 表面组装技术基础 /3"
  const slash = /^(.*?\S)\s*\/\s*([0-9]{1,4})\s*$/.exec(line);
  if (slash !== null) {
    return finishTocEntry(slash[1]!, slash[2]!);
  }

  // 3) column layout where the page number is separated by a wide gap.
  const gap = /^(.*?\S)\s{2,}([0-9]{1,4})\s*$/.exec(line);
  if (gap !== null) {
    return finishTocEntry(gap[1]!, gap[2]!);
  }

  return null;
}

function finishTocEntry(rawTitle: string, rawPage: string): { title: string; printedPage: number | null } | null {
  const title = rawTitle
    .replace(/[.·…\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (title.length < 2 || title.length > 90) return null;
  if (/^[0-9\s.]+$/.test(title)) return null;
  if (NOISE_TITLE_PATTERNS.some(pattern => pattern.test(title))) return null;
  // Captions and lists are not navigable structure.
  if (/(^|\s)(table|figure|fig\.|listing)\s*\d+/i.test(title)) return null;
  if (/^(list of|index|bibliography|references)$/i.test(title)) return null;
  // The TOC never lists itself as a navigable section.
  if (TOC_PAGE_HINTS.some(hint => normalizeForMatch(title) === normalizeForMatch(hint))) return null;

  const printedRaw = rawPage.trim();
  const printedPage = /^[0-9]+$/.test(printedRaw) ? Number(printedRaw) : null;
  return { title, printedPage };
}

/** Depth from the entry's own numbering, mirroring the line-heuristic rules. */
function inferTocLevel(title: string, indexWithinPage: number): number {
  if (/^[上下中]\s*篇/.test(title) || /^第\s*[零〇一二三四五六七八九十百千0-9]+\s*篇/.test(title)) {
    return 1;
  }
  if (/^chapter\s+[0-9]+/i.test(title)) return 1;
  if (/^part\s+[0-9ivx]+/i.test(title)) return 1;
  if (/^第\s*\S{1,6}\s*章/.test(title)) return 1;
  if (/^第\s*\S{1,6}\s*节/.test(title)) return 2;
  if (/^附录\s*[A-Za-z一二三四五六七八九十]/.test(title)) return 1;

  const numeric = /^(\d+(?:\.\d+)*)\s+\S/.exec(title);
  if (numeric !== null) {
    return Math.min(numeric[1]!.split('.').length, MAX_OUTLINE_LEVEL);
  }
  const lettered = /^([A-Z])\.(\d+)(?:\.(\d+))?\s+\S/.exec(title);
  if (lettered !== null) {
    return lettered[3] === undefined ? 2 : 3;
  }

  // Unnumbered entries inside a TOC usually continue the current chapter.
  return indexWithinPage === 0 ? 1 : 2;
}

/**
 * Finds the body page each TOC entry actually starts on.
 * Matching is prefix-based on normalized text, so hyphenation, spacing and
 * punctuation differences between TOC and body do not break it.
 */
function locateTocAnchors(
  entries: readonly TocEntry[],
  pageTextByIndex: ReadonlyMap<number, string>,
  lastTocPageIndex: number,
): Map<number, number> {
  const anchors = new Map<number, number>();
  const searchableIndexes = Array.from(pageTextByIndex.keys())
    .filter(pageIndex => pageIndex > lastTocPageIndex)
    .sort((left, right) => left - right);

  const tocPageIndexes = new Set(entries.map(entry => entry.tocPageIndex));
  const frontMatterIndexes = Array.from(pageTextByIndex.keys())
    .filter(pageIndex => !tocPageIndexes.has(pageIndex))
    .sort((left, right) => left - right);

  for (const entry of entries) {
    const needle = normalizeForMatch(stripLeadingNumbering(entry.title)).slice(0, 24);
    if (needle.length < 4) continue;
    // Roman-numeral front matter (Dedication, Acknowledgements) sits before the TOC.
    const candidates = entry.printedPage === null ? frontMatterIndexes : searchableIndexes;
    for (const pageIndex of candidates) {
      const haystack = pageTextByIndex.get(pageIndex) ?? '';
      if (haystack.length === 0 || !haystack.includes(needle)) continue;
      anchors.set(entry.order, pageIndex);
      break;
    }
  }

  return anchors;
}

/**
 * Consensus offset of (bodyPage - printedPageIndex).
 *
 * The modal delta wins because a consistent offset repeats for every entry,
 * while occasional wrong anchors (running headers, repeated titles) scatter.
 * Ties fall back to the median so the result stays deterministic.
 */
function medianAnchorOffset(entries: readonly TocEntry[], anchors: ReadonlyMap<number, number>): number {
  const deltas: number[] = [];
  for (const entry of entries) {
    const bodyPage = anchors.get(entry.order);
    if (bodyPage === undefined || entry.printedPage === null) continue;
    deltas.push(bodyPage - (entry.printedPage - 1));
  }
  if (deltas.length === 0) return 0;

  const counts = new Map<number, number>();
  for (const delta of deltas) {
    counts.set(delta, (counts.get(delta) ?? 0) + 1);
  }
  let bestDelta = deltas[0]!;
  let bestCount = 0;
  for (const [delta, count] of Array.from(counts.entries())) {
    if (count > bestCount || (count === bestCount && delta < bestDelta)) {
      bestDelta = delta;
      bestCount = count;
    }
  }
  return bestDelta;
}

function materializeTocNodes(
  entries: readonly TocEntry[],
  anchors: ReadonlyMap<number, number>,
  offset: number,
  lastPageIndex: number,
): TocMappedEntry[] {
  const result: TocMappedEntry[] = [];
  let previousKey = '';

  for (const entry of entries) {
    const key = normalizeForMatch(entry.title);
    if (key === previousKey) continue;
    previousKey = key;

    let pageStart: number;
    if (entry.printedPage !== null) {
      pageStart = entry.printedPage - 1 + offset;
    } else {
      // Roman-numeral front matter: fall back to where the title really sits.
      pageStart = anchors.get(entry.order) ?? 0;
    }
    const clamped = Math.min(Math.max(pageStart, 0), lastPageIndex);
    result.push({ ...entry, pageStart: clamped });
  }

  return result;
}

function normalizeForMatch(text: string): string {
  return text
    .toLocaleLowerCase()
    .replace(/[\s\u00a0\u3000]+/g, '')
    .replace(/[^\p{L}\p{N}]/gu, '');
}

function stripLeadingNumbering(title: string): string {
  return title
    .replace(/^第\s*[零〇一二三四五六七八九十百千0-9]+\s*[章节篇]\s*/, '')
    .replace(/^附录\s*[A-Za-z一二三四五六七八九十]\s*/, '')
    .replace(/^\d+(?:\.\d+)*\s+/, '')
    .replace(/^[A-Z]\.\d+(?:\.\d+)?\s+/, '');
}

/** A heading candidate recovered from typography rather than from a TOC. */
type TypographyHeading = {
  title: string;
  size: number;
  weight: number;
  pageStart: number;
  order: number;
};

/**
 * Minimum ratio over the body size before a line counts as a heading.  Boldness
 * alone is not enough: thesis abstract headers and captions are bold at body
 * size, and they outnumber real headings.
 */
const HEADING_SIZE_RATIO = 1.12;
/** Below this, a page is too sparse to carry its own body-size estimate. */
const MIN_LINES_FOR_PAGE_BODY = 10;
/** Sizes closer than this are the same visual rank (kerning noise). */
const SIZE_RANK_TOLERANCE = 0.08;
/** Latin titles never end on these words; a wrapped body line usually does. */
const TRAILING_STOP_WORDS = /\b(of|the|to|and|in|on|for|with|by|from|as|at|that|this|is|are|was|were|which|when|where|it|its|be|been|than|into|over|under|between|using|via|an|a)$/iu;

/**
 * Typography lane: headings are whatever the document typeset larger or
 * bolder than its body text.  Level comes from the size rank, so the ladder
 * (for example 篇 28pt / 章 17pt / 节 12pt) reproduces itself without any
 * book-specific knowledge.
 */
function buildTypographyOutline(
  orderedPages: readonly { page: PdfOutlinePage }[],
  hints: readonly PdfHeadingHints[],
  lastPageIndex: number,
): PdfOutlineNode[] | null {
  const lineByPage = new Map<number, readonly PdfHeadingHintLine[]>();
  for (const hint of hints) {
    if (Array.isArray(hint.lines) && hint.lines.length > 0) {
      lineByPage.set(hint.page_index, hint.lines);
    }
  }
  if (lineByPage.size === 0) return null;

  const bodySize = estimateBodySize(lineByPage);
  if (bodySize <= 0) return null;

  const candidates: TypographyHeading[] = [];
  for (const { page } of orderedPages) {
    const lines = lineByPage.get(page.page_index);
    if (lines === undefined) continue;
    // A page set in a larger face than the document body must not lift its own
    // text over the global threshold.  Sparse pages (covers, dividers, or a
    // page that holds only one heading) cannot estimate a body size at all.
    const pageBody = lines.length >= MIN_LINES_FOR_PAGE_BODY
      ? Math.max(bodySize, estimatePageBodySize(lines))
      : bodySize;
    let lineOrder = 0;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      const title = line.text.trim();
      lineOrder += 1;
      // A heading stands alone: same-face neighbours mean wrapped prose.
      const isolated = !hasSameFaceNeighbour(lines, index);
      if (!isHeadingShaped(title, line.size, line.weight, pageBody, isolated)) continue;
      candidates.push({ title, size: line.size, weight: line.weight, pageStart: page.page_index, order: lineOrder });
    }
  }
  if (candidates.length === 0) return null;

  const merged = mergeSplitHeadings(candidates);

  // Running headers and footers repeat the same string on most pages at the
  // same size; drop those groups, and for groups that keep a larger variant
  // (a chapter title plus its header) keep only the larger occurrences.
  const byText = new Map<string, TypographyHeading[]>();
  for (const candidate of merged) {
    const key = normalizeForMatch(stripLeadingNumbering(candidate.title));
    if (key.length < 2) continue;
    const bucket = byText.get(key);
    if (bucket === undefined) byText.set(key, [candidate]);
    else bucket.push(candidate);
  }

  const pageCount = Math.max(1, lastPageIndex + 1);
  const kept: TypographyHeading[] = [];
  for (const bucket of byText.values()) {
    const maxSize = Math.max(...bucket.map(item => item.size));
    const dominant = bucket.filter(item => item.size >= maxSize * 0.92);
    // A string that shows up on a large share of pages is a running header.
    if (dominant.length > 1 && dominant.length > Math.max(2, (pageCount * 0.15))) continue;
    kept.push(dominant[0]!);
  }
  if (kept.length === 0) return null;

  kept.sort((left, right) => left.pageStart - right.pageStart || left.order - right.order);
  const levels = rankSizes(kept, bodySize);

  const roots: InternalOutlineNode[] = [];
  const stack: InternalOutlineNode[] = [];
  let previousStart = 0;

  for (const heading of kept) {
    const rawLevel = levels.get(sizeKey(heading.size)) ?? 1;
    const pageStart = Math.max(previousStart, heading.pageStart);
    previousStart = pageStart;
    const node: InternalOutlineNode = {
      id: `pdf-outline-type-${heading.order.toString(36)}-${heading.pageStart.toString(36)}`,
      title: heading.title,
      level: Math.min(rawLevel, MAX_OUTLINE_LEVEL),
      pageStart,
      pageEnd: lastPageIndex,
      children: [],
      rawLevel,
    };

    while (stack.length > 0 && stack[stack.length - 1]!.rawLevel >= node.rawLevel) {
      stack.pop();
    }
    const parent = stack[stack.length - 1];
    const siblings = parent === undefined ? roots : parent.children;
    siblings.push(node);
    stack.push(node);
  }

  assignPageRanges(roots, lastPageIndex);
  return stripInternalFields(roots);
}

function sizeKey(size: number): number {
  return Math.round(size * 2) / 2;
}

/** Character-weighted mode of line sizes: body text dominates by volume. */
function estimateBodySize(lineByPage: ReadonlyMap<number, readonly PdfHeadingHintLine[]>): number {
  const weights = new Map<number, number>();
  for (const lines of lineByPage.values()) {
    for (const line of lines) {
      if (!Number.isFinite(line.size) || line.size <= 0) continue;
      const key = sizeKey(line.size);
      weights.set(key, (weights.get(key) ?? 0) + Math.max(1, line.text.trim().length));
    }
  }
  let best = 0;
  let bestWeight = 0;
  for (const [size, weight] of weights) {
    if (weight > bestWeight) {
      best = size;
      bestWeight = weight;
    }
  }
  return best;
}

/** Dominant size on one page, used to keep page-local zoom from skewing ranks. */
function estimatePageBodySize(lines: readonly PdfHeadingHintLine[]): number {
  const weights = new Map<number, number>();
  for (const line of lines) {
    if (!Number.isFinite(line.size) || line.size <= 0) continue;
    const key = sizeKey(line.size);
    weights.set(key, (weights.get(key) ?? 0) + Math.max(1, line.text.trim().length));
  }
  let best = 0;
  let bestWeight = 0;
  for (const [size, weight] of weights) {
    if (weight > bestWeight) {
      best = size;
      bestWeight = weight;
    }
  }
  return best;
}

/** Size buckets ordered from largest to smallest become levels 1..6. */
function rankSizes(headings: readonly TypographyHeading[], bodySize: number): Map<number, number> {
  const sizes = Array.from(new Set(headings.map(item => sizeKey(item.size)))).sort((left, right) => right - left);
  const levels = new Map<number, number>();
  let level = 0;
  let previous = Number.POSITIVE_INFINITY;
  for (const size of sizes) {
    // Sizes within tolerance share a rank, so 12.0/12.3 does not invent a level.
    if (previous === Number.POSITIVE_INFINITY || previous - size > previous * SIZE_RANK_TOLERANCE) level += 1;
    previous = size;
    levels.set(size, Math.min(level, MAX_OUTLINE_LEVEL));
  }
  // Body-sized bold headings sit below every larger-face rank.
  let deepest = 0;
  for (const value of levels.values()) deepest = Math.max(deepest, value);
  for (const heading of headings) {
    const key = sizeKey(heading.size);
    if (heading.size < bodySize * HEADING_SIZE_RATIO && (levels.get(key) ?? 1) < deepest) {
      levels.set(key, Math.min(deepest, MAX_OUTLINE_LEVEL));
    }
  }
  return levels;
}

/**
 * Display headings often break over two lines at the same size ("Chapter 1" /
 * "RELIABILITY CAPABILITY"). Join neighbours that share a face and a page.
 */
function mergeSplitHeadings(candidates: readonly TypographyHeading[]): TypographyHeading[] {
  const merged: TypographyHeading[] = [];
  for (const candidate of candidates) {
    const previous = merged[merged.length - 1];
    const sameFace =
      previous !== undefined &&
      previous.pageStart === candidate.pageStart &&
      candidate.order - previous.order <= 1 &&
      Math.abs(previous.size - candidate.size) <= previous.size * 0.03 &&
      previous.title.length + candidate.title.length <= 90 &&
      !/[.。,，;；:：]$/u.test(previous.title);
    if (sameFace && previous !== undefined) {
      merged[merged.length - 1] = {
        ...previous,
        title: `${previous.title} ${candidate.title}`.replace(/\s+/gu, ' ').trim(),
      };
      continue;
    }
    merged.push(candidate);
  }
  return merged;
}

function isHeadingShaped(title: string, size: number, weight: number, bodySize: number, isolated: boolean): boolean {
  // Headings are short: a line that wraps the column is running text.
  if (title.length < 2 || title.length > 90) return false;
  if (/^[\d\s.·…-]+$/u.test(title)) return false;
  // Sentence punctuation at the end means prose, not a title.
  if (/[。；，、,;:]$/u.test(title)) return false;
  if (/\.$/u.test(title) && !/^\.{1,3}$/u.test(title)) return false;
  if (/^[-+*•▪◦]\s+/u.test(title)) return false;
  // Wrapped prose that starts lowercase or ends on a function word.
  if (/^[a-z]/u.test(title)) return false;
  if (/[A-Za-z]$/u.test(title) && TRAILING_STOP_WORDS.test(title)) return false;
  // Citation-laden lines are literature review prose, never headings.
  if (/\[\d+\]/.test(title) || /\bet al\b/iu.test(title)) return false;
  if (NOISE_TITLE_PATTERNS.some(pattern => pattern.test(title))) return false;
  // Captions, table headers and TOC self-references are not navigable nodes.
  if (/(^|\s)(table|figure|fig\.|listing|chapter\s+\d+\s*:)\s*\d*/i.test(title) && !/^\d/u.test(title)) return false;
  if (/^(list of|index|bibliography|references|table of contents|contents)$/iu.test(title)) return false;
  if (/^(a |an )?(dissertation|thesis)\b|\bph\.?d\.?\b,?\s*\d{4}/iu.test(title)) return false;
  if (size >= bodySize * HEADING_SIZE_RATIO) return true;
  // Body-sized headings (common in theses and CJK section titles) are only
  // trustworthy when they are bold, short, and standing on their own line.
  return weight >= BOLD_WEIGHT && size >= bodySize * BOLD_SIZE_RATIO && isolated && title.length <= 60;
}

/** Bold-body threshold: any noticeable drop below body size disqualifies. */
const BOLD_SIZE_RATIO = 0.98;
const BOLD_WEIGHT = 600;
/** How close two lines must be in both size and weight to be one paragraph. */
const SAME_FACE_SIZE_TOLERANCE = 1.04;

function hasSameFaceNeighbour(lines: readonly PdfHeadingHintLine[], index: number): boolean {
  const line = lines[index];
  if (line === undefined) return true;
  const bold = line.weight >= BOLD_WEIGHT;
  for (const neighbourIndex of [index - 1, index + 1]) {
    const neighbour = lines[neighbourIndex];
    if (neighbour === undefined) continue;
    const closeSize = neighbour.size <= line.size * SAME_FACE_SIZE_TOLERANCE && line.size <= neighbour.size * SAME_FACE_SIZE_TOLERANCE;
    if (closeSize && neighbour.weight >= BOLD_WEIGHT === bold) return true;
  }
  return false;
}

/** Fallback lane: line heuristics for documents that ship without a TOC. */
function buildHeuristicOutline(
  orderedPages: readonly { page: PdfOutlinePage }[],
  lastPageIndex: number,
): PdfOutlineNode[] {
  const occurrences: HeadingOccurrence[] = [];

  for (const { page } of orderedPages) {
    const text = typeof page.text === 'string' ? page.text : '';
    const lines = text.split(/\r\n?|\n/u);

    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const heading = detectHeading(lines[lineIndex]!);
      if (heading === null) {
        continue;
      }

      occurrences.push({
        ...heading,
        pageStart: page.page_index,
        order: occurrences.length,
      });
    }
  }

  if (occurrences.length === 0) {
    return [];
  }

  const roots: InternalOutlineNode[] = [];
  const stack: InternalOutlineNode[] = [];

  for (const occurrence of occurrences) {
    const node: InternalOutlineNode = {
      id: `pdf-outline-${occurrence.order.toString(36)}`,
      title: occurrence.title,
      level: Math.min(occurrence.rawLevel, MAX_OUTLINE_LEVEL),
      pageStart: occurrence.pageStart,
      pageEnd: lastPageIndex,
      children: [],
      rawLevel: occurrence.rawLevel,
    };

    while (stack.length > 0 && stack[stack.length - 1]!.rawLevel >= node.rawLevel) {
      stack.pop();
    }

    const parent = stack[stack.length - 1];
    const siblings = parent === undefined ? roots : parent.children;

    siblings.push(node);
    stack.push(node);
  }

  assignPageRanges(roots, lastPageIndex);
  return stripInternalFields(roots);
}

function detectHeading(rawLine: string): DetectedHeading | null {
  const line = rawLine.trim();
  if (line.length === 0) {
    return null;
  }

  // Bulleted lines are never promoted by the title heuristics below.
  if (/^[-+*•▪◦]\s+/u.test(line)) {
    return null;
  }

  const markdown = /^(#+)[ \t]+(.+?)\s*$/u.exec(line);
  if (markdown !== null) {
    let title = markdown[2]!.trim();
    title = title.replace(/[ \t]+#+[ \t]*$/u, '').trim();
    if (title.length > 0) {
      return { title, rawLevel: markdown[1]!.length };
    }
  }

  const chinese = detectChineseHeading(line);
  if (chinese !== null) {
    return chinese;
  }

  // A trailing dot is accepted only when the rest is title-like.  This keeps
  // ordinary ordered-list sentences out while allowing common "1. Title"
  // section notation.
  const numbered = /^(\d+(?:\.\d+)*)(\.?)\s+(.+)$/u.exec(line);
  if (numbered !== null) {
    const title = numbered[3]!.trim();
    if (isTitleLike(title)) {
      return {
        title: line,
        rawLevel: numbered[1]!.split('.').length,
      };
    }
    return null;
  }

  // Do not let a failed ordered-list candidate fall through to the short
  // title detector (for example, "1. This is a list item").
  if (/^\d+(?:[.)]|\s)/u.test(line)) {
    return null;
  }

  if (isTitleLike(line)) {
    return { title: line, rawLevel: 1 };
  }

  return null;
}

function detectChineseHeading(line: string): DetectedHeading | null {
  const match = new RegExp(`^第\\s*${CHINESE_ORDINAL}\\s*(章|篇|部|小节|节|款|项|部分)\\s*(\\S.*)$`, 'u').exec(line);
  if (match === null) {
    return null;
  }

  const marker = match[1]!;
  const rawLevel = marker === '小节' || marker === '节' || marker === '款' || marker === '项' ? 2 : 1;
  return { title: line, rawLevel };
}

function isTitleLike(text: string): boolean {
  if (text.length === 0 || text.length > 80 || /[.!?;:，。！？；：]$/u.test(text)) {
    return false;
  }

  if (/^[\d\s]+$/u.test(text) || /^\d{1,4}[\s-]+\d{1,4}$/u.test(text)) {
    return false;
  }

  const words = text.match(WORD_PATTERN);
  if (words === null || words.length === 0 || words.length > 8) {
    return false;
  }

  // This is intentionally narrower than sentence detection.  Punctuation in
  // a short line is more often prose or a list item than a section title.
  if (/[^A-Za-z0-9\s'’\-&/]/u.test(text)) {
    return false;
  }

  if (isAllCapsTitle(text, words)) {
    return true;
  }

  if (/^[0-9]/u.test(text)) {
    return false;
  }

  return words.every((word, index) => {
    const lowerWord = word.toLocaleLowerCase('en-US');
    if (index > 0 && TITLE_STOP_WORDS.has(lowerWord)) {
      return true;
    }
    return /^[A-Z]/u.test(word);
  });
}

function isAllCapsTitle(text: string, words: RegExpMatchArray): boolean {
  if (!/[A-Z]/u.test(text) || /[a-z]/u.test(text)) {
    return false;
  }

  // A numeric-only page label has already been rejected; this additionally
  // avoids treating a bare number embedded in otherwise empty text as a title.
  return words.some(word => /[A-Za-z]/u.test(word));
}

function assignPageRanges(nodes: InternalOutlineNode[], boundary: number): void {
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index]!;
    const nextSibling = nodes[index + 1];
    const siblingBoundary = nextSibling === undefined
      ? boundary
      : nextSibling.pageStart - 1;

    node.pageEnd = Math.max(node.pageStart, siblingBoundary);
    assignPageRanges(node.children as InternalOutlineNode[], node.pageEnd);
  }
}

function stripInternalFields(nodes: InternalOutlineNode[]): PdfOutlineNode[] {
  return nodes.map(node => ({
    id: node.id,
    title: node.title,
    level: node.level,
    pageStart: node.pageStart,
    pageEnd: node.pageEnd,
    children: stripInternalFields(node.children as InternalOutlineNode[]),
  }));
}

/**
 * Payload version stored in `files.outline_json`; bump on shape changes.
 *
 * v2: TOC-driven outlines (printed page numbers remapped onto PDF pages).
 * v3: typography lane for PDFs without a TOC (size/weight driven headings).
 * Bumping invalidates stored payloads so the backfill rebuilds them.
 */
export const PDF_OUTLINE_PAYLOAD_VERSION = 3;

/** Stored outline payload. `sourceHash` pins it to the text it was built from. */
export interface PdfOutlinePayload {
  v: number;
  sourceChars: number;
  sourceHash: string;
  nodeCount: number;
  nodes: PdfOutlineNode[];
}

/**
 * Two-lane FNV-1a over UTF-16 code units. Deterministic across platforms and
 * cheap enough for multi-megabyte extracted text; not a security primitive.
 */
export function hashOutlineSource(text: string): string {
  let laneA = 0x811c9dc5;
  let laneB = 0x9e3779b9;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    laneA = Math.imul(laneA ^ code, 0x01000193) >>> 0;
    laneB = Math.imul(laneB ^ (code + (index & 0xffff)), 0x85ebca6b) >>> 0;
  }
  return laneA.toString(16).padStart(8, '0') + laneB.toString(16).padStart(8, '0');
}

/** Split `\f`-joined extracted text into the page list the builder consumes. */
export function splitExtractedTextPages(extractedText: string): PdfOutlinePage[] {
  return extractedText.split('\f').map((text, pageIndex) => ({ page_index: pageIndex, text }));
}

function countNodes(nodes: readonly PdfOutlineNode[]): number {
  let total = 0;
  for (const node of nodes) total += 1 + countNodes(node.children);
  return total;
}

/**
 * Build + serialize the outline payload for extracted PDF text. Returns `null`
 * when the text has no detectable headings, so an empty outline never
 * overwrites a previously good one with an empty shell.
 */
export function buildPdfOutlinePayload(
  extractedText: string,
  hints?: readonly PdfHeadingHints[],
): string | null {
  if (extractedText.trim() === '') return null;
  const nodes = buildPdfOutline(splitExtractedTextPages(extractedText), hints);
  if (nodes.length === 0) return null;
  const payload: PdfOutlinePayload = {
    v: PDF_OUTLINE_PAYLOAD_VERSION,
    sourceChars: extractedText.length,
    sourceHash: hashOutlineSource(extractedText),
    nodeCount: countNodes(nodes),
    nodes,
  };
  return JSON.stringify(payload);
}

/** True when the stored payload was written by the current builder version. */
export function isPdfOutlinePayloadCurrent(storedJson: string | null): boolean {
  if (storedJson === null) return false;
  try {
    const parsed = JSON.parse(storedJson) as { v?: unknown };
    return typeof parsed === 'object' && parsed !== null && parsed.v === PDF_OUTLINE_PAYLOAD_VERSION;
  } catch {
    return false;
  }
}

/** Node count recorded in a payload; 0 for missing/malformed payloads. */
export function pdfOutlineNodeCount(storedJson: string | null): number {
  if (storedJson === null) return 0;
  try {
    const parsed = JSON.parse(storedJson) as { nodeCount?: unknown };
    const count = Number(parsed?.nodeCount);
    return Number.isFinite(count) && count > 0 ? count : 0;
  } catch {
    return 0;
  }
}

/**
 * Parse a stored payload and verify it still matches `extractedText`.
 * Returns `null` for missing/malformed/version-mismatched/stale payloads so
 * callers treat them as "no outline" rather than surfacing wrong structure.
 */
export function parsePdfOutlinePayload(
  storedJson: string | null,
  extractedText: string | null,
): PdfOutlineNode[] | null {
  if (storedJson === null || extractedText === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(storedJson);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const payload = parsed as Partial<PdfOutlinePayload>;
  if (payload.v !== PDF_OUTLINE_PAYLOAD_VERSION) return null;
  if (!Array.isArray(payload.nodes)) return null;
  if (payload.sourceHash !== hashOutlineSource(extractedText)) return null;
  return sanitizeOutlineNodes(payload.nodes);
}

function sanitizeOutlineNodes(raw: readonly unknown[]): PdfOutlineNode[] {
  const nodes: PdfOutlineNode[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) continue;
    const candidate = entry as Record<string, unknown>;
    if (typeof candidate['id'] !== 'string' || typeof candidate['title'] !== 'string') continue;
    const level = Number(candidate['level']);
    const pageStart = Number(candidate['pageStart']);
    const pageEnd = Number(candidate['pageEnd']);
    if (!Number.isFinite(level) || !Number.isFinite(pageStart) || !Number.isFinite(pageEnd)) continue;
    const children = Array.isArray(candidate['children']) ? sanitizeOutlineNodes(candidate['children']) : [];
    nodes.push({ id: candidate['id'], title: candidate['title'], level, pageStart, pageEnd, children });
  }
  return nodes;
}
