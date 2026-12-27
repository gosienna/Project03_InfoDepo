/** Find and trash duplicate files left on Drive by earlier versions of sync. */
import { driveListFolder, drivePatchMeta, mapPool } from './driveClient.js';
import { loadOwnIndex, patchOwnerIndex } from './ownerIndex.js';
import { isCoverSidecarFilename } from './driveSync.js';
import { googleIdOf } from './syncRecords.js';

/**
 * Read-only. Two kinds are reported: files in the folder with identical name and content, and cover
 * images no item uses. One file of every identical set is always kept and never listed.
 * @returns {Promise<Array<{ id, name, size, modifiedTime, reason, inLibrary }>>}
 */
export async function findDriveDuplicates({ accessToken, folderId, getSyncSnapshot }) {
  const [files, { index }, local] = await Promise.all([
    driveListFolder(accessToken, folderId),
    loadOwnIndex({ accessToken, folderId }),
    getSyncSnapshot(),
  ]);
  const entries = index?.items || [];
  const rows = [...local.items, ...local.channels, ...local.desks];
  const inLibrary = new Set([...entries.map((e) => e.driveId), ...rows.flatMap((r) => [googleIdOf(r), r.pendingDriveFileId])]);
  const usedCovers = new Set([...entries, ...rows].flatMap((r) => [r.coverImageDriveId, r.pendingCoverDriveId]));

  const found = [];
  const report = (f, reason) => found.push({
    id: f.id, name: f.name, size: Number(f.size) || 0, modifiedTime: f.modifiedTime, reason, inLibrary: inLibrary.has(f.id),
  });
  const groups = new Map();
  for (const f of files) {
    if (!f.md5Checksum || f.name === '_infodepo_index.json') continue; // folders have no checksum
    if (isCoverSidecarFilename(f.name)) {
      if (!usedCovers.has(f.id)) report(f, 'Cover image not used by any item');
      continue;
    }
    const key = JSON.stringify([f.name, f.md5Checksum]);
    groups.set(key, [...(groups.get(key) || []), f]);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const [, ...copies] = group.sort((a, b) =>
      inLibrary.has(b.id) - inLibrary.has(a.id) || new Date(a.modifiedTime) - new Date(b.modifiedTime));
    copies.forEach((f) => report(f, 'Identical copy'));
  }
  return found;
}

/**
 * Move the given files to Drive's trash (recoverable for 30 days) and remove their library entries.
 * @returns {{ trashed: number, failed: number }}
 */
export async function trashDriveDuplicates(files, { accessToken, folderId, ownerEmail, getSyncSnapshot, deleteRecord }) {
  const trashed = new Set();
  let failed = 0;
  await mapPool(files, async (f) => {
    try { await drivePatchMeta(accessToken, f.id, { trashed: true }); trashed.add(f.id); }
    catch (err) { console.warn(`[duplicates] could not trash "${f.name}":`, err.message); failed++; }
  });
  if (trashed.size) {
    await patchOwnerIndex({ accessToken, folderId, ownerEmail, deletes: files.filter((f) => f.inLibrary && trashed.has(f.id)).map((f) => f.id) });
    const { items, channels, desks } = await getSyncSnapshot();
    for (const [rows, store] of [[items], [channels, 'channels'], [desks, 'desks']]) {
      for (const r of rows) if (trashed.has(googleIdOf(r))) await deleteRecord(store || r.idbStore, r.driveId);
    }
  }
  return { trashed: trashed.size, failed };
}
