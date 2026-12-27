/**
 * Orchestrates Google Drive sync: owner backup + pull + peer shared content.
 * See documents/drive-synchronization.md.
 */
import {
  classifyChanges, backupChangedItems, backupSidecars, deskCleanPatch,
  pullChangedItems, pullCovers, pullUnindexedFiles,
} from './driveSync.js';
import { buildIndexEntry, loadOwnIndex, patchOwnerIndex, shareIndexWithRecipients } from './ownerIndex.js';
import { fetchRemoteState } from './driveChanges.js';
import { driveDownloadText, driveGetMeta, driveStats, mapPool, throttle, withLock } from './driveClient.js';
import { googleIdOf, isContentDirty, isOwnRecord, normalizeEmails, sameList, stripLocalFields } from './syncRecords.js';
import { normalizeTagsList } from './tagUtils.js';
import { syncSharedFromPeers } from './peerSync.js';

const NO_REMOTE_CHANGES = { full: false, files: new Map(), removed: new Set(), commit: () => {} };

/** Times each step and logs one line, so a slow sync can be diagnosed from the console. */
function startTrace(label) {
  const t0 = performance.now();
  const before = { ...driveStats };
  const steps = [];
  let last = t0;
  return {
    step(name) { const now = performance.now(); steps.push(`${name} ${Math.round(now - last)}ms`); last = now; },
    end() {
      const kb = (k) => Math.round((driveStats[k] - before[k]) / 1024);
      console.info(`[InfoDepo][sync] ${label}: ${Math.round(performance.now() - t0)}ms, ${driveStats.requests - before.requests} requests, `
        + `↓${kb('bytesDown')}KB ↑${kb('bytesUp')}KB (${steps.join(', ')})`);
    },
  };
}

const allRows = ({ items, channels, desks }) => [
  ...items.map((record) => ({ record, storeName: record.idbStore })),
  ...channels.map((record) => ({ record, storeName: 'channels' })),
  ...desks.map((record) => ({ record, storeName: 'desks' })),
];

/**
 * After a full listing, look up index entries whose file is not directly in the folder.
 * Notes with images live one level down (their folder link is restored if it was lost).
 * `gone` files no longer exist. `foreign` ones exist but belong to someone else, so they only
 * leave the index. My own files elsewhere in Drive (e.g. an earlier folder) are left alone.
 */
async function verifyUnlisted(index, remote, { accessToken, folderId }) {
  const gone = [];
  const foreign = [];
  await mapPool((index?.items || []).filter((e) => !remote.files.has(e.driveId)), async (entry) => {
    if (entry.driveFolderId && remote.files.has(entry.driveFolderId)) return;
    try {
      const meta = await driveGetMeta(accessToken, entry.driveId);
      const parent = meta.parents?.[0];
      if (meta.trashed) gone.push(entry.driveId);
      else if (parent && remote.files.has(parent)) entry.driveFolderId = parent;
      else if (parent !== folderId && meta.ownedByMe === false) foreign.push(entry.driveId);
    } catch (err) {
      if (err.status === 404) gone.push(entry.driveId);
      else if (err.status === 401) throw err;
    }
  });
  return { gone, foreign };
}

/** Copy tags/sharing from the index to local rows, except where this device has newer edits. */
function metadataPatches(index, rows, ownerEmail) {
  const entries = new Map((index?.items || []).map((e) => [e.driveId, e]));
  const patches = [];
  for (const { record, storeName } of rows) {
    const entry = entries.get(googleIdOf(record));
    if (!entry || record.metaDirtyAt || !isOwnRecord(record, ownerEmail)) continue;
    const patch = {};
    const shared = normalizeEmails(entry.sharedWith);
    if (Array.isArray(entry.sharedWith) && !sameList(shared, normalizeEmails(record.sharedWith))) patch.sharedWith = shared;
    if (Array.isArray(entry.tags) && !sameList(entry.tags, record.tags)) {
      if (record.metaDirtyAt === undefined) {
        // Row from before metadata edits were tracked: we cannot tell which side is newer, so keep both.
        patch.tags = normalizeTagsList([...entry.tags, ...(record.tags || [])]);
        patch.metaDirtyAt = Date.now();
      } else patch.tags = entry.tags;
    }
    if (entry.driveFolderId && !record.driveFolderId) patch.driveFolderId = entry.driveFolderId;
    if (record.metaDirtyAt === undefined && !('metaDirtyAt' in patch)) patch.metaDirtyAt = null;
    if (Object.keys(patch).length) patches.push({ storeName, driveId: record.driveId, patch });
  }
  return patches;
}

/** Apply deletions: made in the app on another device (tombstones) or directly in Drive (`removed`). */
async function applyRemovals(index, remote, rows, { ownerEmail, deleteRecord, patchRecords }) {
  const tombstones = new Set((index?.deleted || []).map((t) => t.driveId));
  const missing = [];
  let removed = 0;
  for (const { record, storeName } of rows) {
    const id = googleIdOf(record);
    if (!id || !isOwnRecord(record, ownerEmail)) continue;
    const deletedInApp = tombstones.has(id);
    if (!deletedInApp && !remote.removed.has(id)) continue;
    if (isContentDirty(record)) continue; // an unsaved edit wins over a delete and is uploaded again
    const isJson = storeName === 'channels' || storeName === 'desks';
    // Not deleted through the app: never discard the only remaining copy.
    if (deletedInApp || (!isJson && record.data == null)) { await deleteRecord(storeName, record.driveId); removed++; }
    else if (!record.driveMissing) missing.push({ storeName, driveId: record.driveId, patch: { driveMissing: true } });
  }
  if (missing.length) await patchRecords(missing);
  return removed;
}

/** Desks edited here and elsewhere: 3-way merge, leaving the result dirty so it is uploaded next. */
async function mergeConflictingDesks(toMerge, { accessToken, upsertDriveDesk }) {
  const toBackup = [];
  let failed = 0;
  for (const { record, entry } of toMerge) {
    try {
      const data = stripLocalFields(JSON.parse(await driveDownloadText(accessToken, entry.driveId)));
      delete data.sharedWith; delete data.tags; // the index is authoritative for these
      await upsertDriveDesk({ driveId: entry.driveId, name: entry.name, modifiedTime: entry.modifiedTime }, data, { mode: 'merge' });
      toBackup.push({ record, storeName: 'desks' });
    } catch (err) {
      if (err.status === 404) toBackup.push({ record, storeName: 'desks' });
      else if (err.status === 401) throw err;
      else { console.warn('[libraryDriveSync] desk merge failed, will retry next sync:', err.message); failed++; }
    }
  }
  return { toBackup, failed };
}

const emptyResult = () => ({
  backed: 0, backupFailed: 0, added: 0, updated: 0, skipped: 0, removed: 0, peerAdded: 0, peerRemoved: 0, peerFailed: 0,
});

/** Only one tab syncs at a time; a second one reports that instead of duplicating the work. */
const exclusiveSync = (run) => {
  if (!globalThis.navigator?.locks) return withLock('sync', run);
  return navigator.locks.request('infodepo:sync', { ifAvailable: true }, (lock) =>
    (lock ? run() : { ...emptyResult(), busy: true }));
};

/**
 * Owner: upload local changes, pull Drive changes, update the owner index, then fetch peers' shares.
 * `helpers` come from `ownerSyncHelpers(useIndexedDB())`.
 */
export const runOwnerSyncPipeline = (options) => exclusiveSync(() => ownerSync(options));

async function ownerSync({ accessToken, folderId, ownerEmail, config, onProgress, onBatchComplete, ...helpers }) {
  const trace = startTrace('owner sync');
  const progress = onProgress || (() => {});
  const refresh = throttle(onBatchComplete);
  const { getSyncSnapshot, patchRecords } = helpers;
  const io = { ...helpers, accessToken, folderId, ownerEmail, onProgress, onBatchComplete: refresh, lazyBooks: true };

  progress('Checking for changes…');
  await helpers.dedupeLocalRecords();
  let local = await getSyncSnapshot();
  const everSynced = allRows(local).some(({ record }) => googleIdOf(record));
  const [{ index }, remote] = await Promise.all([
    loadOwnIndex({ accessToken, folderId }),
    // A cursor without any synced rows means the database was cleared: list everything again.
    fetchRemoteState({ accessToken, folderId, account: ownerEmail, forceFull: !everSynced }),
  ]);
  const unlisted = remote.full ? await verifyUnlisted(index, remote, io) : { gone: [], foreign: [] };
  for (const id of unlisted.gone) remote.removed.add(id);
  if (unlisted.foreign.length) index.items = index.items.filter((e) => !unlisted.foreign.includes(e.driveId));
  trace.step(remote.full ? 'full listing' : 'changes');

  const removed = await applyRemovals(index, remote, allRows(local), io);
  await patchRecords(metadataPatches(index, allRows(local), ownerEmail));
  local = await getSyncSnapshot();
  const plan = classifyChanges({ index, remote, ...local, ownerEmail });
  const drops = [...plan.drops, ...unlisted.foreign];

  const merged = await mergeConflictingDesks(plan.toMerge, io);
  const backup = await backupChangedItems([...plan.toBackup, ...merged.toBackup], io);
  local = await getSyncSnapshot(); // first uploads change record keys
  const sidecars = await backupSidecars(local.items.filter((i) => isOwnRecord(i, ownerEmail)), io);
  trace.step('upload');

  // Index everything uploaded above plus rows whose tags, sharing or cover changed here.
  local = await getSyncSnapshot();
  const uploadedIds = new Set(backup.uploaded.map((u) => u.driveFileId));
  const pending = new Set(classifyChanges({ index, remote, ...local, ownerEmail }).toIndex.map((p) => p.record));
  const toIndex = allRows(local).filter(({ record }) =>
    isOwnRecord(record, ownerEmail) && (uploadedIds.has(googleIdOf(record)) || pending.has(record)));
  const indexUpserts = toIndex.map(({ record, storeName }) => buildIndexEntry(record, storeName));
  let current = index;
  if (indexUpserts.length || drops.length) {
    progress('Updating index…');
    ({ index: current } = await patchOwnerIndex({ accessToken, folderId, ownerEmail, upserts: indexUpserts, drops }));
    // Only now is an upload visible to other devices, so only now does it stop being pending.
    await patchRecords([
      ...toIndex.filter(({ record }) => record.metaDirtyAt).map(({ record, storeName }) => ({
        storeName, driveId: record.driveId, when: { metaDirtyAt: record.metaDirtyAt }, patch: { metaDirtyAt: null },
      })),
      ...backup.uploaded.filter((u) => u.storeName === 'desks').map(deskCleanPatch),
    ]);
  }
  await shareIndexWithRecipients(accessToken, folderId, allRows(local)
    .filter(({ record }) => isOwnRecord(record, ownerEmail)).flatMap(({ record }) => record.sharedWith || []));
  trace.step('index');

  const pulled = await pullChangedItems(plan.toPull, io);
  if (pulled.gone.length) await patchOwnerIndex({ accessToken, folderId, ownerEmail, drops: pulled.gone });
  local = await getSyncSnapshot();
  const covers = await pullCovers(current, local.items, io);
  const extra = await pullUnindexedFiles(remote, { ...io, index: current, ...local });
  trace.step('download');

  // Keep the old cursor if anything failed, so the next sync sees the same changes again.
  if (!pulled.failed && !covers.failed && !extra.failed && !merged.failed) remote.commit();

  let peer = { added: 0, removed: 0, failed: 0 };
  if (config) {
    try {
      peer = await syncSharedFromPeers({ ...io, myEmail: ownerEmail, config });
    } catch (err) {
      console.warn('[libraryDriveSync] peer sync failed:', err);
    }
    trace.step('peers');
  }
  trace.end();

  return {
    ...emptyResult(),
    backed: backup.backed + sidecars.backed,
    backupFailed: backup.failed + sidecars.failed + merged.failed,
    added: pulled.added + extra.added + peer.added,
    updated: pulled.updated + extra.updated,
    skipped: pulled.skipped + extra.skipped,
    removed: removed + (peer.removed || 0),
    peerAdded: peer.added,
    peerRemoved: peer.removed || 0,
    peerFailed: peer.failed,
  };
}

/** Viewer: back up and pull only the desks the viewer created, in the viewer's own folder. */
export const runViewerDeskSyncPipeline = (options) => exclusiveSync(() => viewerDeskSync(options));

async function viewerDeskSync({ accessToken, folderId, ownerEmail, onProgress, onBatchComplete, ...helpers }) {
  const trace = startTrace('viewer desk sync');
  const io = { ...helpers, accessToken, folderId, ownerEmail, onProgress, onBatchComplete: throttle(onBatchComplete) };
  const deskRows = async () => ({ items: [], channels: [], desks: (await helpers.getSyncSnapshot()).desks });

  let local = await deskRows();
  const { index } = await loadOwnIndex({ accessToken, folderId });
  await applyRemovals(index, NO_REMOTE_CHANGES, allRows(local), io);
  local = await deskRows();
  const plan = classifyChanges({ index, ...local, ownerEmail });
  const merged = await mergeConflictingDesks(plan.toMerge, io);
  const backup = await backupChangedItems([...plan.toBackup, ...merged.toBackup], io);

  local = await deskRows();
  const uploadedIds = new Set(backup.uploaded.map((u) => u.driveFileId));
  const missing = new Set(plan.toIndex.map(({ record }) => googleIdOf(record)));
  const upserts = local.desks
    .filter((d) => isOwnRecord(d, ownerEmail) && (uploadedIds.has(googleIdOf(d)) || missing.has(googleIdOf(d))))
    .map((d) => buildIndexEntry(d, 'desks'));
  if (upserts.length || plan.drops.length) {
    await patchOwnerIndex({ accessToken, folderId, ownerEmail, upserts, drops: plan.drops });
    await helpers.patchRecords(backup.uploaded.map(deskCleanPatch));
  }
  const pulled = await pullChangedItems(plan.toPull, io);
  trace.end();
  return {
    ...emptyResult(),
    backed: backup.backed, backupFailed: backup.failed + merged.failed,
    added: pulled.added, updated: pulled.updated, skipped: pulled.skipped,
  };
}
