import { App, Notice, TFile } from 'obsidian';
import {
  autoSortIdentityMatches,
  getLastUndoableAutoSortRun,
  updateAutoSortRunUndoProgress,
  type AutoSortUndoProgressUpdate,
} from './utils/autoSortHistory';
import { logOperation } from './utils/operationLog';
import { t } from './i18n';

export interface UndoResult {
  restoredCount: number;
  skippedCount: number;
  failedCount: number;
  runId: string;
  totalActions: number;
  remainingCount: number;
}

function buildRestoredPath(sourcePath: string, existingPaths: Set<string>): string {
  if (!existingPaths.has(sourcePath)) {
    return sourcePath;
  }

  const ext = sourcePath.endsWith('.md') ? '.md' : '';
  const base = ext ? sourcePath.slice(0, -ext.length) : sourcePath;
  let counter = 1;
  while (existingPaths.has(`${base} (restored)${ext}`)) {
    counter++;
  }
  if (counter === 1) {
    const candidate = `${base} (restored)${ext}`;
    if (!existingPaths.has(candidate)) {
      return candidate;
    }
    counter = 2;
  }
  return `${base} (restored ${counter})${ext}`;
}

export async function undoLastAutoSortRun(app: App): Promise<UndoResult | null> {
  const run = await getLastUndoableAutoSortRun(app);
  if (!run) {
    new Notice(t('notice.undoNoRun'));
    return null;
  }

  // Only actions that are not yet restored are retryable; successfully
  // restored actions from earlier attempts must not be moved again.
  const pending = run.actions
    .map((action, actionIndex) => ({ action, actionIndex }))
    .filter(({ action }) => action.restoredAt == null && action.unrestorableReason == null)
    .reverse();

  let restoredCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let unrestorableCount = 0;
  const skipped: string[] = [];
  const failed: string[] = [];
  const restoredPaths: string[] = [];
  const progressUpdates: AutoSortUndoProgressUpdate[] = [];

  const existingPaths = new Set<string>();
  const vaultFiles = app.vault.getMarkdownFiles();
  for (const f of vaultFiles) {
    existingPaths.add(f.path);
  }

  for (const { action, actionIndex } of pending) {
    try {
      const destPath = action.destinationPath;
      const sourcePath = action.sourcePath;

      // Pre-identity history is never safe to restore by path. Mark it as a
      // terminal skip so it cannot block earlier runs on every Undo attempt.
      if (!action.identity) {
        skippedCount++;
        unrestorableCount++;
        skipped.push(t('notice.undoSkipLegacyRecord', { path: destPath }));
        progressUpdates.push({ actionIndex, unrestorableReason: 'missing_identity' });
        continue;
      }

      const destFile = app.vault.getAbstractFileByPath(destPath);
      if (!destFile || !(destFile instanceof TFile)) {
        // Destination may reappear later, so leave the action unresolved/retryable.
        skippedCount++;
        skipped.push(`Destination not found: ${destPath}`);
        continue;
      }

      if (!autoSortIdentityMatches(action.identity, destFile)) {
        skippedCount++;
        skipped.push(t('notice.undoSkipIdentityMismatch', { path: destPath }));
        continue;
      }

      const resolvedSourcePath = buildRestoredPath(sourcePath, existingPaths);
      await app.fileManager.renameFile(destFile, resolvedSourcePath);
      existingPaths.add(resolvedSourcePath);
      restoredCount++;
      restoredPaths.push(sourcePath);
      progressUpdates.push({ actionIndex, restoredAt: Date.now() });
    } catch (err) {
      // Transient rename failures also stay retryable.
      failedCount++;
      const msg = err instanceof Error ? err.message : String(err);
      failed.push(`${action.sourcePath}: ${msg}`);
    }
  }

  const progress = await updateAutoSortRunUndoProgress(app, run.runId, progressUpdates);
  const allResolved = progress
    ? progress.allResolved
    : pending.length > 0 && restoredCount === pending.length;
  const resolvedCount = progress?.resolvedCount ?? restoredCount;
  const totalActions = progress?.totalActions ?? run.actions.length;
  const remainingCount = progress?.remainingCount ?? Math.max(0, totalActions - resolvedCount - unrestorableCount);

  const details = {
    runId: run.runId,
    restoredCount,
    skippedCount,
    failedCount,
    remainingCount,
    unrestorableCount,
    restoredPaths: restoredPaths.join('; ').slice(0, 500),
    skippedReasons: skipped.join('; ').slice(0, 500),
    failedReasons: failed.join('; ').slice(0, 500),
  };

  if (unrestorableCount > 0) {
    new Notice(t('notice.undoLegacySkipped', { count: unrestorableCount }));
  }

  if (allResolved) {
    new Notice(t('notice.undoSuccess', { count: restoredCount }));
    void logOperation(app, {
      timestamp: new Date().toISOString(),
      level: 'INFO',
      event: 'auto_sort_undo_completed',
      notePath: run.runId,
      message: `Auto-sort undo completed: ${restoredCount} notes restored`,
      details,
    });
  } else if (restoredCount > 0) {
    new Notice(
      t('notice.undoPartial', {
        restored: restoredCount,
        skipped: skippedCount,
        failed: failedCount,
      }),
    );
    void logOperation(app, {
      timestamp: new Date().toISOString(),
      level: 'WARN',
      event: 'auto_sort_undo_partial',
      notePath: run.runId,
      message: `Auto-sort undo partially completed: ${restoredCount} restored, ${skippedCount} skipped (${unrestorableCount} unverifiable), ${failedCount} failed, ${remainingCount} still retryable`,
      details,
    });
  } else {
    new Notice(t('notice.undoFailed'));
    void logOperation(app, {
      timestamp: new Date().toISOString(),
      level: 'ERROR',
      event: 'auto_sort_undo_failed',
      notePath: run.runId,
      message: `Auto-sort undo restored no notes: ${unrestorableCount} unverifiable, ${remainingCount} still retryable`,
      details,
    });
  }

  return {
    restoredCount,
    skippedCount,
    failedCount,
    runId: run.runId,
    totalActions,
    remainingCount,
  };
}
