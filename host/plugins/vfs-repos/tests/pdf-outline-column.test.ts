import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { createTestHost } from '../../../kernel/testing.ts';
import { notesServiceDouble } from './support/notes-service.ts';
import { pathsServiceDouble } from './support/paths-service.ts';
import { createVfsTestStorage } from './support/vfs-test-storage.ts';
import type { createStorageService } from '../../../platform/storage/service.ts';
import type { DatabaseHandle } from '../../../platform/storage/api.ts';
import plugin from '../index.ts';

let root: string;
let storage: ReturnType<typeof createStorageService>;
let host: Awaited<ReturnType<typeof createTestHost>>;
let db: DatabaseHandle;

beforeEach(async () => {
  ({ root, storage } = await createVfsTestStorage('l11-pdf-outline-'));
  host = await createTestHost({
    plugins: [plugin],
    provide: {
      storage,
      paths: pathsServiceDouble(),
      'notes': notesServiceDouble(() => storage.database('vfs')),
    },
  });
  db = storage.database('vfs');
}, 120_000);

afterEach(async () => {
  await host?.dispose();
  storage?.dispose();
  if (root) rmSync(root, { recursive: true, force: true });
}, 120_000);

const files = () => host.ctx.vfsRepo.files;

function newFile(sha: string): ReturnType<ReturnType<typeof files>['createFile']> {
  return files().createFile(db, sha, `${sha}.pdf`, 10, 'file', 'application/pdf', null, null);
}

function row(fileId: string): Record<string, unknown> {
  return db.get<Record<string, unknown>>('SELECT * FROM files WHERE id = ?1', [fileId])!;
}

describe('files.outline_json (V20261209)', { timeout: 120_000 }, () => {
  it('migrates the column as nullable so existing rows stay valid', () => {
    const file = newFile('outline-column-default');
    expect(row(file.id).outline_json).toBeNull();
  });

  it('writes extracted text, page count and outline in one row state', () => {
    const file = newFile('outline-single-statement');
    const outline = JSON.stringify({ v: 1, sourceHash: 'abc', nodes: [] });

    files().updatePdfExtractedText(db, file.id, 'page one\fpage two', 2, outline);

    const written = row(file.id);
    expect(written.extracted_text).toBe('page one\fpage two');
    expect(written.page_count).toBe(2);
    expect(written.outline_json).toBe(outline);
  });

  it('keeps the legacy four-argument call from clearing an existing outline', () => {
    const file = newFile('outline-legacy-call');
    const outline = JSON.stringify({ v: 1, sourceHash: 'keep-me', nodes: [] });
    files().updatePdfExtractedText(db, file.id, 'first pass', 1, outline);

    files().updatePdfExtractedText(db, file.id, 'second pass', 1);

    const written = row(file.id);
    expect(written.extracted_text).toBe('second pass');
    expect(written.outline_json).toBe(outline);
  });

  it('rewrites and clears the outline column independently', () => {
    const file = newFile('outline-standalone');
    const outline = JSON.stringify({ v: 1, sourceHash: 'standalone', nodes: [] });

    files().updatePdfOutlineJson(db, file.id, outline);
    expect(row(file.id).outline_json).toBe(outline);

    files().updatePdfOutlineJson(db, file.id, null);
    expect(row(file.id).outline_json).toBeNull();
  });

  it('rolls the outline back with its caller transaction', () => {
    const file = newFile('outline-transaction');
    const outline = JSON.stringify({ v: 1, sourceHash: 'tx', nodes: [] });

    expect(() => db.transaction(conn => {
      files().updatePdfOutlineJson(conn, file.id, outline);
      expect(row(file.id).outline_json).toBe(outline);
      throw new Error('rollback outline fixture');
    })).toThrow('rollback outline fixture');

    expect(row(file.id).outline_json).toBeNull();
  });
});
