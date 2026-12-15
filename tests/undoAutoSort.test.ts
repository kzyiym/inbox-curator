import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TFile } from 'obsidian';
import { appendAutoSortActionRecord, loadAutoSortHistory, type AutoSortActionRecord } from '../src/utils/autoSortHistory';
import { undoLastAutoSortRun } from '../src/undoAutoSort';
import { logOperation } from '../src/utils/operationLog';

vi.mock('../src/utils/operationLog', () => ({ logOperation: vi.fn().mockResolvedValue(undefined) }));

const now = Date.now();

function record(overrides: Partial<AutoSortActionRecord> = {}): AutoSortActionRecord {
  return {
    runId: 'run-1',
    timestamp: now,
    action: 'archive',
    sourcePath: 'Inbox/a.md',
    destinationPath: 'Archive/a.md',
    reviewMode: 'standard',
    parseStatus: 'parsed',
    confidence: 'high',
    reliabilityLabel: 'high',
    identity: { ctime: 100 },
    ...overrides,
  };
}

function createMockApp() {
  const files = new Map<string, TFile>();
  const adapterFiles = new Map<string, string>();
  const adapter = {
    exists: vi.fn(async (path: string) => adapterFiles.has(path)),
    read: vi.fn(async (path: string) => {
      if (!adapterFiles.has(path)) throw new Error('Missing history file');
      return adapterFiles.get(path)!;
    }),
    write: vi.fn(async (path: string, content: string) => { adapterFiles.set(path, content); }),
    mkdir: vi.fn(async (path: string) => { adapterFiles.set(path, ''); }),
  };
  const app = {
    vault: {
      adapter,
      getAbstractFileByPath: vi.fn((path: string) => files.get(path) ?? null),
      getMarkdownFiles: vi.fn(() => [...files.values()]),
    },
    fileManager: {
      renameFile: vi.fn(async (file: TFile, destination: string) => {
        if (files.has(destination)) throw new Error('Destination already exists');
        files.delete(file.path);
        file.path = destination;
        files.set(destination, file);
      }),
    },
  };
  function addFile(path: string, ctime = 100): TFile {
    const file = new TFile();
    file.path = path;
    file.extension = 'md';
    file.stat = { ctime, mtime: ctime, size: 1 };
    files.set(path, file);
    return file;
  }
  return { app: app as never, files, addFile, adapter };
}

describe('undoLastAutoSortRun', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns null when there is no recorded move', async () => {
    const { app } = createMockApp();
    expect(await undoLastAutoSortRun(app)).toBeNull();
  });

  it('restores a matching note and records a completed run', async () => {
    const { app, addFile, files } = createMockApp();
    const original = addFile('Archive/a.md');
    await appendAutoSortActionRecord(app, record());

    const result = await undoLastAutoSortRun(app);
    expect(result).toMatchObject({ restoredCount: 1, remainingCount: 0 });
    expect(files.get('Inbox/a.md')).toBe(original);
    expect((await loadAutoSortHistory(app)).runs[0]).toMatchObject({ undone: true, lastUndoStatus: 'complete' });
    expect(await undoLastAutoSortRun(app)).toBeNull();
  });

  it('does not move a replacement note and leaves a mismatch retryable', async () => {
    const { app, addFile, files } = createMockApp();
    const replacement = addFile('Archive/a.md', 999);
    await appendAutoSortActionRecord(app, record());

    const result = await undoLastAutoSortRun(app);
    expect(result).toMatchObject({ restoredCount: 0, skippedCount: 1, remainingCount: 1 });
    expect(files.get('Archive/a.md')).toBe(replacement);
    expect(app.fileManager.renameFile).not.toHaveBeenCalled();
    expect((await loadAutoSortHistory(app)).runs[0].undone).toBeFalsy();
    expect(logOperation).toHaveBeenCalledWith(app, expect.objectContaining({
      event: 'auto_sort_undo_failed',
      details: expect.objectContaining({ skippedReasons: expect.stringContaining('Archive/a.md') }),
    }));
  });

  it('skips an unverifiable legacy record once and allows an older run to be undone', async () => {
    const { app, addFile, files } = createMockApp();
    const older = addFile('Archive/old.md', 200);
    const legacy = addFile('Archive/a.md', 100);
    await appendAutoSortActionRecord(app, record({
      runId: 'older', timestamp: now - 100,
      sourcePath: 'Inbox/old.md', destinationPath: 'Archive/old.md', identity: { ctime: 200 },
    }));
    await appendAutoSortActionRecord(app, record({ runId: 'legacy', identity: undefined }));

    const first = await undoLastAutoSortRun(app);
    expect(first).toMatchObject({ restoredCount: 0, skippedCount: 1, remainingCount: 0 });
    expect(files.get('Archive/a.md')).toBe(legacy);
    const history = await loadAutoSortHistory(app);
    expect(history.runs.find((run) => run.runId === 'legacy')?.actions[0].unrestorableReason).toBe('missing_identity');
    expect(history.runs.find((run) => run.runId === 'legacy')?.undone).toBe(true);

    const second = await undoLastAutoSortRun(app);
    expect(second?.restoredCount).toBe(1);
    expect(files.get('Inbox/old.md')).toBe(older);
  });

  it('retries only unresolved actions in a partially restored run', async () => {
    const { app, addFile, files } = createMockApp();
    const first = addFile('Archive/a.md');
    await appendAutoSortActionRecord(app, record());
    await appendAutoSortActionRecord(app, record({
      timestamp: now + 1, action: 'read_later', sourcePath: 'Inbox/b.md',
      destinationPath: 'Read Later/b.md', identity: { ctime: 200 },
    }));

    const partial = await undoLastAutoSortRun(app);
    expect(partial).toMatchObject({ restoredCount: 1, skippedCount: 1, remainingCount: 1 });
    expect(files.get('Inbox/a.md')).toBe(first);

    const second = addFile('Read Later/b.md', 200);
    const retried = await undoLastAutoSortRun(app);
    expect(retried).toMatchObject({ restoredCount: 1, remainingCount: 0 });
    expect(app.fileManager.renameFile).toHaveBeenCalledTimes(2);
    expect(files.get('Inbox/b.md')).toBe(second);
    expect((await loadAutoSortHistory(app)).runs[0].undone).toBe(true);
  });

  it('keeps quarantine moves restorable with identity and uses a restored name on conflict', async () => {
    const { app, addFile, files } = createMockApp();
    const quarantined = addFile('Delete Candidates/a.md', 300);
    addFile('Inbox/a.md', 400);
    await appendAutoSortActionRecord(app, record({
      action: 'delete_candidate', destinationPath: 'Delete Candidates/a.md', identity: { ctime: 300 },
    }));

    expect((await undoLastAutoSortRun(app))?.restoredCount).toBe(1);
    expect(files.get('Inbox/a (restored).md')).toBe(quarantined);
  });
});
