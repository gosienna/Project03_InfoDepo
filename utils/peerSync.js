/**
 * Download content that other owners share with me, found through their _infodepo_index.json.
 */
import { fetchOwnerIndex } from './ownerIndex.js';
import { listPeerUsers } from './userConfig.js';
import { pullChangedItems, pullCovers } from './driveSync.js';
import { mapPool } from './driveClient.js';
import { googleIdOf, normalizeEmails, sameList, timeMs } from './syncRecords.js';

const emptyCounts = () => ({ added: 0, updated: 0, skipped: 0, removed: 0, failed: 0 });

/**
 * Bring local copies of one owner's shared items in line with that owner's index.
 * @param {boolean} [options.prune] also delete local copies the owner no longer shares
 */
export async function pullSharedFromIndex(index, ownerEmail, { myEmail, getSyncSnapshot, patchRecords, deleteRecord, prune = true, ...io }) {
  const counts = emptyCounts();
  const owner = String(ownerEmail || '').trim().toLowerCase();
  const me = String(myEmail || '').trim().toLowerCase();
  const shared = (index.items || []).filter((e) => e.driveId && normalizeEmails(e.sharedWith).includes(me));
  const sharedIds = new Set(shared.map((e) => e.driveId));

  const { items, channels, desks } = await getSyncSnapshot();
  const rows = [
    ...items.map((record) => ({ record, storeName: record.idbStore })),
    ...channels.map((record) => ({ record, storeName: 'channels' })),
    ...desks.map((record) => ({ record, storeName: 'desks' })),
  ];
  const isTheirs = (record) => String(record.ownerEmail || '').trim().toLowerCase() === owner;

  if (prune && owner) {
    for (const { record, storeName } of rows) {
      if (!isTheirs(record) || sharedIds.has(googleIdOf(record) || record.driveId)) continue;
      await deleteRecord(storeName, record.driveId);
      counts.removed++;
    }
  }

  const byFileId = new Map(rows.map((r) => [googleIdOf(r.record), r]));
  const toPull = [];
  const patches = [];
  for (const entry of shared) {
    const local = byFileId.get(entry.driveId);
    if (!local || (timeMs(entry.modifiedTime) ?? 0) > (timeMs(local.record.modifiedTime) ?? 0)) {
      toPull.push({ ...entry, sharedWith: normalizeEmails(entry.sharedWith), ownerEmail: owner });
    } else if (!isTheirs(local.record) || !sameList(normalizeEmails(entry.sharedWith), normalizeEmails(local.record.sharedWith))) {
      // Only who it is shared with changed: no need to download the file again.
      patches.push({ storeName: local.storeName, driveId: local.record.driveId, patch: { ownerEmail: owner, sharedWith: normalizeEmails(entry.sharedWith) } });
    } else counts.skipped++;
  }
  await patchRecords(patches);
  counts.updated += patches.length;

  const pulled = await pullChangedItems(toPull, io);
  counts.added += pulled.added;
  counts.updated += pulled.updated;
  counts.skipped += pulled.skipped;
  counts.failed += pulled.failed + pulled.gone.length;

  const theirItems = (await getSyncSnapshot()).items.filter(isTheirs);
  await pullCovers({ items: shared }, theirItems, { ...io, ownerEmail: owner });
  return counts;
}

/** Sync shared content from every configured owner. */
export async function syncSharedFromPeers({ myEmail, config, ...io }) {
  const counts = emptyCounts();
  const peers = myEmail ? listPeerUsers(myEmail, config) : [];
  if (!peers.length) return counts;

  io.onProgress?.('Checking shared content…');
  const indexes = new Map();
  await mapPool(peers, async (peer) => {
    const index = await fetchOwnerIndex({ accessToken: io.accessToken, folderId: peer.folderId, expectedOwnerEmail: peer.email }).catch(() => null);
    // An unreadable index says nothing about what is shared, so nothing is pruned for that peer.
    if (Array.isArray(index?.items)) indexes.set(peer.email, index);
    else console.warn('[InfoDepo][peerSync] owner index missing or unreadable', { peerEmail: peer.email });
  });
  for (const [email, index] of indexes) {
    const result = await pullSharedFromIndex(index, email, { ...io, myEmail });
    for (const key of Object.keys(counts)) counts[key] += result[key];
  }
  return counts;
}
