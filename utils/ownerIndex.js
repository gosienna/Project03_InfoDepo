/**
 * Owner index file: _infodepo_index.json at the root of each owner's Drive folder.
 * Receivers fetch this to discover which files are shared with them.
 */
import { fetchGoogleApisGet } from './googleApisFetch.js';
import { driveDownloadText, driveGetJson, driveSaveFile, withLock } from './driveClient.js';
import { googleIdOf, timeMs } from './syncRecords.js';

const INDEX_FILENAME = '_infodepo_index.json';
const MAX_TOMBSTONES = 1000;

const indexFileIds = new Map(); // folderId → Drive file id, so each sync skips the name lookup

/**
 * Read my own index. Unlike `fetchOwnerIndex` this throws when Drive cannot be read, so an
 * outage is never mistaken for "no index yet" and used to overwrite a good one.
 * @returns {{ fileId: string, index: object|null }}
 */
export async function loadOwnIndex({ accessToken, folderId }) {
  const read = async (fileId) => {
    const text = await driveDownloadText(accessToken, fileId);
    try { return { fileId, index: JSON.parse(text) }; } catch { return { fileId, index: null }; }
  };
  const cached = indexFileIds.get(folderId);
  if (cached) {
    try { return await read(cached); } catch (err) { if (err.status !== 404) throw err; }
    indexFileIds.delete(folderId);
  }
  const q = encodeURIComponent(`name='${INDEX_FILENAME}' and '${folderId}' in parents and trashed=false`);
  const data = await driveGetJson(accessToken, `/drive/v3/files?q=${q}&fields=${encodeURIComponent('files(id)')}&orderBy=modifiedTime%20desc`);
  const fileId = data.files?.[0]?.id || '';
  if (!fileId) return { fileId: '', index: null };
  indexFileIds.set(folderId, fileId);
  return read(fileId);
}

/** Index row for a local record that exists on Drive. */
export function buildIndexEntry(record, storeName) {
  const type = storeName === 'channels' ? 'infodepo-channel' : storeName === 'desks' ? 'infodepo-desk' : record.type;
  const mt = record.modifiedTime;
  return {
    driveId: googleIdOf(record),
    name: record.name,
    type,
    modifiedTime: mt instanceof Date ? mt.toISOString() : String(mt || ''),
    sharedWith: Array.isArray(record.sharedWith) ? record.sharedWith : [],
    tags: Array.isArray(record.tags) ? record.tags : [],
    ...(record.size ? { size: record.size } : {}),
    ...(record.coverImageDriveId ? { coverImageDriveId: record.coverImageDriveId } : {}),
    ...(record.driveFolderId ? { driveFolderId: record.driveFolderId } : {}),
  };
}

/**
 * Apply changes to the index on Drive without touching any other entry, so one device can
 * never drop rows another device added.
 *
 * @param {object[]} upserts - entries from `buildIndexEntry` (merged over the existing entry)
 * @param {string[]} deletes - user deletions; leaves a tombstone so other devices delete too
 * @param {string[]} drops   - stale entries to forget, without a tombstone
 * @returns {Promise<{ fileId: string, index: object|null }>} the index as it now stands
 */
export function patchOwnerIndex({ accessToken, folderId, ownerEmail, upserts = [], deletes = [], drops = [] }) {
  return withLock(`index:${folderId}`, async () => {
    const { fileId, index } = await loadOwnIndex({ accessToken, folderId });
    if (!fileId && !upserts.length) return { fileId, index };
    const entries = new Map((index?.items || []).map((e) => [String(e.driveId || '').trim(), e]));
    const tombstones = new Map((index?.deleted || []).map((t) => [t.driveId, t]));
    const deletedAt = new Date().toISOString();
    for (const id of drops) entries.delete(id);
    for (const id of deletes) { entries.delete(id); tombstones.set(id, { driveId: id, deletedAt }); }
    for (const e of upserts) {
      const prev = entries.get(e.driveId);
      // A tag edit on a device that has not pulled the latest content must not turn the clock back.
      const keepTime = prev && (timeMs(prev.modifiedTime) ?? 0) > (timeMs(e.modifiedTime) ?? 0);
      entries.set(e.driveId, { ...prev, ...e, ...(keepTime ? { modifiedTime: prev.modifiedTime } : {}) });
      tombstones.delete(e.driveId);
    }

    const items = [...entries.values()];
    const deleted = [...tombstones.values()].slice(-MAX_TOMBSTONES);
    if (index && JSON.stringify([items, deleted]) === JSON.stringify([index.items || [], index.deleted || []])) {
      return { fileId, index };
    }
    const next = { updatedAt: deletedAt, ownerEmail: ownerEmail || index?.ownerEmail || '', items, deleted };
    const saved = await driveSaveFile(accessToken, {
      fileId,
      name: INDEX_FILENAME,
      mimeType: 'application/json',
      blob: new Blob([JSON.stringify(next)], { type: 'application/json' }),
      parentId: folderId,
    });
    indexFileIds.set(folderId, saved.id);
    return { fileId: saved.id, index: next };
  });
}

/**
 * Fetch and parse _infodepo_index.json from a peer's folder.
 * Returns the parsed JSON or null on 403/404/error.
 *
 * Strategy:
 * 1. Folder-based search (works when caller owns the folder).
 * 2. If that fails, search sharedWithMe and try every candidate until one
 *    matches expectedOwnerEmail — necessary when multiple owners each share
 *    their index file with the viewer, because the fallback returns several
 *    results and we must pick the right one.
 */
export async function fetchOwnerIndex({ accessToken, folderId, expectedOwnerEmail = '' }) {
  const expected = String(expectedOwnerEmail || '').trim().toLowerCase();

  const tryFetch = async (fileId) => {
    const res = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (!res.ok) return null;
    try {
      const parsed = await res.json();
      const actual = String(parsed?.ownerEmail || '').trim().toLowerCase();
      if (expected && actual && expected !== actual) return null;
      return parsed;
    } catch {
      return null;
    }
  };

  const directId = await findIndexFileByFolder(accessToken, folderId);
  if (directId) {
    const result = await tryFetch(directId);
    if (result) return result;
  }

  // Fallback: the viewer can't list the peer's folder, but the index file may
  // be directly shared. Iterate all sharedWithMe candidates (up to 20) and
  // pick the one whose ownerEmail matches.
  const candidates = await listSharedIndexCandidates(accessToken);
  for (const id of candidates) {
    if (id === directId) continue;
    const result = await tryFetch(id);
    if (result) return result;
  }

  return null;
}

async function findIndexFileByFolder(accessToken, folderId) {
  const q = encodeURIComponent(`name='${INDEX_FILENAME}' and '${folderId}' in parents and trashed=false`);
  const f = encodeURIComponent('files(id)');
  const res = await fetchGoogleApisGet(
    `/drive/v3/files?q=${q}&fields=${f}&orderBy=modifiedTime%20desc`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!res.ok) return null;
  const data = await res.json();
  return data.files?.[0]?.id || null;
}

async function listSharedIndexCandidates(accessToken) {
  const q = encodeURIComponent(`name='${INDEX_FILENAME}' and sharedWithMe and trashed=false`);
  const f = encodeURIComponent('files(id,modifiedTime)');
  const res = await fetchGoogleApisGet(
    `/drive/v3/files?q=${q}&fields=${f}&orderBy=modifiedTime desc&pageSize=20`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  if (!res.ok) return [];
  const data = await res.json();
  return (data.files || []).map((file) => file.id).filter(Boolean);
}

/** Return the Drive file ID of the index file if it exists, or null. */
export async function getIndexFileId(accessToken, folderId) {
  return indexFileIds.get(folderId) || findIndexFileByFolder(accessToken, folderId);
}

/**
 * Grant reader access on the owner's index file to every email in `recipients`.
 * Called after the index is updated so viewers can discover the index via the
 * sharedWithMe fallback in fetchOwnerIndex even when they can't list the folder.
 * Grants made from this browser are remembered, so an unchanged recipient list costs no requests.
 */
export async function shareIndexWithRecipients(accessToken, folderId, recipients) {
  const emails = [...new Set(
    (recipients || []).map(e => String(e || '').trim().toLowerCase()).filter(Boolean)
  )];
  if (!emails.length) return;
  const fileId = await getIndexFileId(accessToken, folderId);
  if (!fileId) return;
  const key = `infodepo_index_grants:${fileId}`;
  let granted;
  try { granted = new Set(JSON.parse(localStorage.getItem(key) || '[]')); } catch { granted = new Set(); }
  for (const email of emails) {
    if (granted.has(email)) continue;
    try {
      const res = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/permissions?sendNotificationEmail=false&fields=id`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'user', role: 'reader', emailAddress: email }),
        }
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        const msg = err.error?.message || '';
        if (!/already|duplicate/i.test(msg)) {
          console.warn('[ownerIndex] shareIndexWithRecipients: grant failed for', email, msg);
          continue;
        }
      }
      granted.add(email);
    } catch (err) {
      console.warn('[ownerIndex] shareIndexWithRecipients: error for', email, err?.message);
    }
  }
  try { localStorage.setItem(key, JSON.stringify(emails.filter((e) => granted.has(e)))); } catch { /* granted again next time */ }
}
