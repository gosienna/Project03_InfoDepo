/**
 * What changed on Drive since the last successful sync.
 * First run (or a lost cursor) lists the folder; afterwards `changes.list` answers in one request.
 */
import { driveGetJson, driveListFolder } from './driveClient.js';

const CURSOR_PREFIX = 'infodepo_sync_cursor:';
const MAX_CHANGE_PAGES = 5; // beyond this a fresh folder listing is cheaper

const cursorKey = (account, folderId) => `${CURSOR_PREFIX}${String(account || '').toLowerCase()}:${folderId}`;

/** Forget all cursors, e.g. when the local database is deleted. */
export function clearSyncCursors() {
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith(CURSOR_PREFIX)) localStorage.removeItem(key);
  }
}

const toRemoteFile = (f, folderId) => ({
  driveId: f.id,
  name: f.name,
  mimeType: f.mimeType,
  size: parseInt(f.size, 10) || 0,
  modifiedTime: f.modifiedTime,
  inRoot: (f.parents || []).includes(folderId),
});

async function readChanges(accessToken, folderId, token) {
  const fields = encodeURIComponent('nextPageToken,newStartPageToken,changes(fileId,removed,file(id,name,mimeType,size,modifiedTime,trashed,parents))');
  const files = new Map();
  const removed = new Set();
  let pageToken = token;
  for (let page = 0; page < MAX_CHANGE_PAGES; page++) {
    const data = await driveGetJson(
      accessToken,
      `/drive/v3/changes?pageToken=${encodeURIComponent(pageToken)}&pageSize=1000&spaces=drive&includeRemoved=true&fields=${fields}`,
    );
    for (const c of data.changes || []) {
      files.delete(c.fileId);
      removed.delete(c.fileId);
      if (c.removed || c.file?.trashed) removed.add(c.fileId);
      else if (c.file) files.set(c.fileId, toRemoteFile(c.file, folderId));
    }
    if (data.newStartPageToken) return { files, removed, next: data.newStartPageToken };
    pageToken = data.nextPageToken;
    if (!pageToken) break;
  }
  return null;
}

/**
 * @returns {{ full: boolean, files: Map, removed: Set, commit: () => void }}
 *   `full` means `files` is the complete folder listing. Call `commit` only once everything
 *   here has been applied, so a failed sync sees the same changes again.
 */
export async function fetchRemoteState({ accessToken, folderId, account, forceFull = false }) {
  const key = cursorKey(account, folderId);
  const commit = (token) => () => { try { localStorage.setItem(key, token); } catch { /* next sync lists again */ } };
  const saved = forceFull ? null : localStorage.getItem(key);
  if (saved) {
    try {
      const delta = await readChanges(accessToken, folderId, saved);
      if (delta) return { full: false, files: delta.files, removed: delta.removed, commit: commit(delta.next) };
    } catch (err) {
      if (![400, 404, 410].includes(err.status)) throw err; // these mean the cursor expired
    }
  }
  // Take the cursor before listing so changes made during the listing are not missed.
  const { startPageToken } = await driveGetJson(accessToken, '/drive/v3/changes/startPageToken');
  const listing = await driveListFolder(accessToken, folderId);
  const files = new Map(listing.map((f) => [f.id, { ...toRemoteFile(f, folderId), inRoot: true }]));
  return { full: true, files, removed: new Set(), commit: commit(startPageToken) };
}
