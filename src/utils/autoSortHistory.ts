import { App, normalizePath } from 'obsidian';
import { ensureDotFolder } from './folder';
import type { ReviewMode, ReviewReliabilityLabel } from '../types';
import type { ReviewJobSource } from '../queue/queueTypes';
import type { ReviewParseStatus, ReviewConfidence } from '../reviewNormalizer';

const HISTORY_PATH = normalizePath('.inbox-curator/auto-sort-history.json');
const MAX_AUTO_SORT_HISTORY_RUNS = 20;
const AUTO_SORT_HISTORY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Durable identity guard recorded at move time so Undo can prove that the file
 * currently at a recorded destination is the same file that was moved.
 *
 * `ctime` is Obsidian's file creation time (Stat.ctime). It is stable across
 * renames, so a file created to replace the moved note at the same path has a
 * different creation time and is rejected. On a platform that refreshes ctime
 * on edit, an edited original is skipped rather than moved: fail closed with a
 * visible reason. A missing or non-finite value means identity could not be
 * captured, and such records are treated as unverifiable.
 */
export type AutoSortFileIdentity = {
  ctime: number;
};

export type AutoSortActionRecord = {
  runId: string;
  timestamp: number;
  action: 'archive' | 'read_later' | 'task' | 'delete_candidate';
  sourcePath: string;
  destinationPath: string;
  reviewMode: ReviewMode;
  parseStatus: ReviewParseStatus;
  confidence: ReviewConfidence;
  reliabilityLabel: ReviewReliabilityLabel;
  /**
   * Identity of the file at `destinationPath` immediately after the move.
   * Optional: records written before identity tracking have no value and are
   * treated as unverifiable (skipped, never moved by path alone).
   */
  identity?: AutoSortFileIdentity;
  /**
   * Set once Undo successfully moved this note back to its source path.
   * Absent means the action is still unresolved and remains retryable.
   * Purely additive so legacy history records stay readable.
   */
  restoredAt?: number;
  /** A legacy record without identity was skipped permanently, not restored. */
  unrestorableReason?: 'missing_identity';
};

/**
 * Capture the durable identity for a file. Returns undefined when the runtime
 * does not expose a usable creation time, so callers never store a partial or
 * misleading guard.
 */
export function captureAutoSortIdentity(
  file: { stat?: { ctime?: number } } | null | undefined,
): AutoSortFileIdentity | undefined {
  const ctime = file?.stat?.ctime;
  if (typeof ctime !== 'number' || !Number.isFinite(ctime)) {
    return undefined;
  }
  return { ctime };
}

/**
 * True only when a recorded identity and the file's current identity are both
 * present and equal. Missing identity on either side returns false so callers
 * fail closed instead of moving an unverifiable file.
 */
export function autoSortIdentityMatches(
  identity: AutoSortFileIdentity | undefined,
  file: { stat?: { ctime?: number } } | null | undefined,
): boolean {
  if (!identity) {
    return false;
  }
  const ctime = file?.stat?.ctime;
  return typeof ctime === 'number' && Number.isFinite(ctime) && ctime === identity.ctime;
}

export type AutoSortRunRecord = {
  runId: string;
  timestamp: number;
  source: ReviewJobSource;
  actions: AutoSortActionRecord[];
  undone?: boolean;
  undoneAt?: number;
  /**
   * Outcome of the most recent Undo attempt for this run.
   * 'complete' is only recorded when every action has been restored.
   */
  lastUndoStatus?: AutoSortUndoStatus;
  lastUndoAttemptAt?: number;
};

export type AutoSortUndoStatus = 'complete' | 'partial' | 'failed';

export type AutoSortUndoProgressUpdate = {
  actionIndex: number;
  restoredAt?: number;
  unrestorableReason?: 'missing_identity';
};

export type AutoSortUndoProgressResult = {
  allResolved: boolean;
  resolvedCount: number;
  totalActions: number;
  remainingCount: number;
  unrestorableCount: number;
  status: AutoSortUndoStatus;
};

export type AutoSortHistoryFile = {
  version: 1;
  runs: AutoSortRunRecord[];
};

function defaultHistory(): AutoSortHistoryFile {
  return { version: 1, runs: [] };
}

/**
 * Serializes every read-modify-write of the history file so concurrent
 * mutations cannot interleave their load and save steps.
 *
 * The queue is keyed by the vault adapter so tests (and multiple plugin
 * instances sharing one vault) serialize against the same underlying file.
 * Each queued operation starts only after the previous one settles, whether
 * it resolved or rejected, so a failed write never wedges the chain.
 */
const historyMutationTails = new WeakMap<App['vault']['adapter'], Promise<unknown>>();

export function runSerializedHistoryMutation<T>(
  app: App,
  operation: () => Promise<T>,
): Promise<T> {
  const adapter = app.vault.adapter;
  if (!adapter) {
    return operation();
  }

  const previous = historyMutationTails.get(adapter) ?? Promise.resolve();
  const result = previous.then(operation, operation);
  historyMutationTails.set(
    adapter,
    result.then(
      () => undefined,
      () => undefined,
    ),
  );
  return result;
}

export async function loadAutoSortHistory(app: App): Promise<AutoSortHistoryFile> {
  const adapter = app.vault.adapter;
  if (!adapter) return defaultHistory();
  try {
    if (await adapter.exists(HISTORY_PATH)) {
      const raw = await adapter.read(HISTORY_PATH);
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && parsed.version === 1 && Array.isArray(parsed.runs)) {
        return parsed as AutoSortHistoryFile;
      }
    }
  } catch {
    // ignore corrupt or missing files
  }
  return defaultHistory();
}

export async function saveAutoSortHistory(app: App, history: AutoSortHistoryFile): Promise<void> {
  const adapter = app.vault.adapter;
  if (!adapter) return;
  await ensureDotFolder(app, normalizePath('.inbox-curator'));
  await adapter.write(HISTORY_PATH, JSON.stringify(history, null, 2));
}

export function pruneAutoSortHistory(
  history: AutoSortHistoryFile,
  now?: number,
): AutoSortHistoryFile {
  const cutoff = (now ?? Date.now()) - AUTO_SORT_HISTORY_RETENTION_MS;
  const filtered = history.runs.filter((r) => r.timestamp >= cutoff);
  const sorted = filtered.sort((a, b) => b.timestamp - a.timestamp);
  const kept = sorted.slice(0, MAX_AUTO_SORT_HISTORY_RUNS);
  return { ...history, runs: kept };
}

export async function appendAutoSortActionRecord(
  app: App,
  record: AutoSortActionRecord,
): Promise<void> {
  await runSerializedHistoryMutation(app, async () => {
    const history = await loadAutoSortHistory(app);
    const existingRun = history.runs.find((r) => r.runId === record.runId && !r.undone);

    if (existingRun) {
      existingRun.actions.push(record);
      existingRun.timestamp = Math.max(existingRun.timestamp, record.timestamp);
    } else {
      history.runs.push({
        runId: record.runId,
        timestamp: record.timestamp,
        source: 'auto-create',
        actions: [record],
      });
    }

    const pruned = pruneAutoSortHistory(history);
    // Re-sort by timestamp descending after append
    pruned.runs.sort((a, b) => b.timestamp - a.timestamp);
    await saveAutoSortHistory(app, pruned);
  });
}

export function hasUnresolvedActions(run: AutoSortRunRecord): boolean {
  return run.actions.some((action) => action.restoredAt == null && action.unrestorableReason == null);
}

export async function getLastUndoableAutoSortRun(app: App): Promise<AutoSortRunRecord | null> {
  const history = await loadAutoSortHistory(app);
  const sorted = [...history.runs].sort((a, b) => b.timestamp - a.timestamp);
  return sorted.find((r) => !r.undone && r.actions.length > 0 && hasUnresolvedActions(r)) ?? null;
}

export async function markAutoSortRunUndone(
  app: App,
  runId: string,
  undoneAt?: number,
): Promise<void> {
  await runSerializedHistoryMutation(app, async () => {
    const history = await loadAutoSortHistory(app);
    const run = history.runs.find((r) => r.runId === runId && !r.undone);
    if (run) {
      run.undone = true;
      run.undoneAt = undoneAt ?? Date.now();
      run.lastUndoStatus = 'complete';
      await saveAutoSortHistory(app, history);
    }
  });
}

/**
 * Persist per-action restore progress for a run in a single history write.
 * A run is marked fully undone only when every action has a restoredAt value;
 * otherwise it stays undoable so unresolved actions can be retried.
 * Returns null when the run no longer exists (e.g. pruned between attempts).
 */
export async function updateAutoSortRunUndoProgress(
  app: App,
  runId: string,
  updates: AutoSortUndoProgressUpdate[],
  attemptedAt?: number,
): Promise<AutoSortUndoProgressResult | null> {
  return runSerializedHistoryMutation(app, async () => {
    const history = await loadAutoSortHistory(app);
    // A batch can add another move after its earlier actions have been undone.
    // appendAutoSortActionRecord then creates a new record with the same runId;
    // never apply progress to the already-undone record instead of that one.
    const run = history.runs.find((r) => r.runId === runId && !r.undone && hasUnresolvedActions(r));
    if (!run) return null;

    const at = attemptedAt ?? Date.now();
    for (const update of updates) {
      const action = run.actions[update.actionIndex];
      if (!action) continue;
      if (update.restoredAt != null) {
        action.restoredAt = update.restoredAt;
      } else if (update.unrestorableReason === 'missing_identity' && action.restoredAt == null) {
        action.unrestorableReason = update.unrestorableReason;
      }
    }

    const totalActions = run.actions.length;
    const resolvedCount = run.actions.filter((action) => action.restoredAt != null).length;
    const unrestorableCount = run.actions.filter((action) => action.unrestorableReason != null).length;
    const remainingCount = totalActions - resolvedCount - unrestorableCount;
    const allResolved = totalActions > 0 && resolvedCount === totalActions;
    const status: AutoSortUndoStatus = allResolved
      ? 'complete'
      : resolvedCount > 0 || unrestorableCount > 0
        ? 'partial'
        : 'failed';

    run.lastUndoStatus = status;
    run.lastUndoAttemptAt = at;
    if (remainingCount === 0) {
      // A legacy action is terminally skipped, not restored. Do not allow it to
      // block older undoable runs or claim that it was successfully restored.
      run.undone = true;
      run.undoneAt = at;
    }

    await saveAutoSortHistory(app, history);
    return { allResolved, resolvedCount, totalActions, remainingCount, unrestorableCount, status };
  });
}
