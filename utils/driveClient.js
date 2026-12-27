/**
 * Shared Google Drive v3 request layer: retry with backoff, bounded parallelism,
 * locks, and creates that cannot produce duplicate files.
 */
import { fetchGoogleApisGet } from './googleApisFetch.js';
import { cloneBlobForNetwork } from './cloneBlobForNetwork.js';

const API = 'https://www.googleapis.com';
const MAX_ATTEMPTS = 4;
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
// Drive reports throttling as 403 too; only these reasons are worth retrying.
const RATE_LIMIT_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded']);

/** Running totals, sampled by the sync pipeline for its summary line. */
export const driveStats = { requests: 0, bytesDown: 0, bytesUp: 0 };

export class DriveError extends Error {
  constructor(message, status, reason = '') {
    super(message);
    this.name = 'DriveError';
    this.status = status;
    this.reason = reason;
  }
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => {
    clearTimeout(timer);
    reject(new DOMException('Aborted', 'AbortError'));
  }, { once: true });
});

/** Runs `send` until it succeeds or fails permanently. Resolves to an OK Response, else throws DriveError. */
async function withRetry(send, { signal, retryNetwork = true } = {}) {
  for (let attempt = 1; ; attempt++) {
    let error;
    let waitMs = 0;
    try {
      driveStats.requests++;
      const res = await send();
      if (res.ok) return res;
      const body = await res.json().catch(() => ({}));
      const reason = body.error?.errors?.[0]?.reason || '';
      error = new DriveError(body.error?.message || res.statusText || `HTTP ${res.status}`, res.status, reason);
      if (!RETRY_STATUSES.has(res.status) && !RATE_LIMIT_REASONS.has(reason)) throw error;
      waitMs = (Number(res.headers.get('Retry-After')) || 0) * 1000;
    } catch (err) {
      if (err === error || err.name === 'AbortError' || !retryNetwork) throw err;
      error = err;
    }
    if (attempt >= MAX_ATTEMPTS) throw error;
    await sleep(Math.max(waitMs, 500 * 2 ** (attempt - 1) + Math.random() * 250), signal);
  }
}

const auth = (accessToken) => ({ Authorization: `Bearer ${accessToken}` });

/** GET a Drive JSON resource. `path` starts with /drive/v3. */
export async function driveGetJson(accessToken, path, { signal } = {}) {
  const res = await withRetry(() => fetchGoogleApisGet(path, { headers: auth(accessToken), signal }), { signal });
  return res.json();
}

export async function driveDownload(accessToken, fileId, { signal } = {}) {
  const res = await withRetry(
    () => fetch(`${API}/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`, { headers: auth(accessToken), signal }),
    { signal },
  );
  const blob = await res.blob();
  driveStats.bytesDown += blob.size;
  return blob;
}

export const driveDownloadText = async (accessToken, fileId, opts) =>
  (await driveDownload(accessToken, fileId, opts)).text();

const FILE_FIELDS = 'id,name,mimeType,size,modifiedTime,md5Checksum,parents,trashed,ownedByMe';

export const driveGetMeta = (accessToken, fileId) =>
  driveGetJson(accessToken, `/drive/v3/files/${encodeURIComponent(fileId)}?fields=${encodeURIComponent(FILE_FIELDS)}`);

/** Metadata-only update (move, trash). */
export async function drivePatchMeta(accessToken, fileId, patch, query = '') {
  const res = await withRetry(() => fetch(
    `${API}/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,modifiedTime${query}`,
    { method: 'PATCH', headers: { ...auth(accessToken), 'Content-Type': 'application/json' }, body: JSON.stringify(patch) },
  ));
  return res.json();
}

/** Every non-trashed child of a folder. Throws rather than returning a partial list. */
export async function driveListFolder(accessToken, folderId) {
  const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
  const fields = encodeURIComponent(`nextPageToken,files(${FILE_FIELDS})`);
  const files = [];
  let pageToken = '';
  do {
    const page = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
    const data = await driveGetJson(accessToken, `/drive/v3/files?q=${q}&fields=${fields}&pageSize=1000${page}`);
    files.push(...(data.files || []));
    pageToken = data.nextPageToken || '';
  } while (pageToken);
  return files;
}

async function sendMultipart(accessToken, { fileId, metadata, blob, signal }) {
  const mimeType = metadata.mimeType || 'application/octet-stream';
  const body = await cloneBlobForNetwork(blob, mimeType);
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify({ ...metadata, mimeType })], { type: 'application/json' }));
  form.append('file', body);
  const target = fileId ? `/${encodeURIComponent(fileId)}` : '';
  const res = await withRetry(() => fetch(
    `${API}/upload/drive/v3/files${target}?uploadType=multipart&fields=id,name,modifiedTime,size`,
    { method: fileId ? 'PATCH' : 'POST', headers: auth(accessToken), body: form, signal },
  ), { signal });
  driveStats.bytesUp += body.size;
  return res.json();
}

let reservedIds = [];
let reservedFor = '';
let reserving = null;

async function reserveDriveFileId(accessToken) {
  if (reservedFor !== accessToken) { reservedIds = []; reservedFor = accessToken; reserving = null; }
  while (!reservedIds.length) {
    reserving ??= driveGetJson(accessToken, '/drive/v3/files/generateIds?count=50&space=drive')
      .then((data) => { reservedIds.push(...(data.ids || [])); })
      .finally(() => { reserving = null; });
    await reserving;
  }
  return reservedIds.pop();
}

/**
 * Update `fileId`, or create the file when it has none (or it was deleted on Drive).
 *
 * Creates use an ID reserved in advance and handed to `onReserve` before the upload starts.
 * If the response is lost, retrying with the same ID gets a 409 and becomes an update, so a
 * file is never created twice. Other failures (e.g. 403) throw: they never fall back to a copy.
 */
export async function driveSaveFile(accessToken, { fileId, reservedId, onReserve, name, mimeType, blob, parentId, signal }) {
  const patch = (id) => sendMultipart(accessToken, { fileId: id, metadata: { name, mimeType }, blob, signal });
  if (fileId) {
    try { return await patch(fileId); } catch (err) { if (err.status !== 404) throw err; }
  }
  for (let id = fileId ? '' : reservedId; ; id = '') {
    const resumed = Boolean(id);
    if (!id) {
      id = await reserveDriveFileId(accessToken);
      await onReserve?.(id);
    }
    try {
      return await sendMultipart(accessToken, {
        metadata: { id, name, mimeType, ...(parentId ? { parents: [parentId] } : {}) }, blob, signal,
      });
    } catch (err) {
      if (err.status === 409) {
        try { return await patch(id); } catch (patchErr) { if (!resumed || patchErr.status !== 404) throw patchErr; }
      } else if (!resumed || err.status !== 400) throw err;
      // The ID we resumed with is no longer usable; loop once more with a fresh one.
    }
  }
}

/** Not retried on network failure: a folder has no reserved ID, so a blind retry could create two. */
export async function driveCreateFolder(accessToken, name, parentId) {
  const res = await withRetry(() => fetch(`${API}/drive/v3/files?fields=id,name`, {
    method: 'POST',
    headers: { ...auth(accessToken), 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', ...(parentId ? { parents: [parentId] } : {}) }),
  }), { retryNetwork: false });
  return res.json();
}

/** Run `worker` over `items`, at most `limit` at a time. The first throw stops new work and rejects. */
export async function mapPool(items, worker, limit = 6) {
  const list = [...items];
  let next = 0;
  let stopped = false;
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (!stopped && next < list.length) {
      const i = next++;
      try { await worker(list[i], i); } catch (err) { stopped = true; throw err; }
    }
  }));
}

/** Calls `fn` at most once per second, so a long sync does not keep re-rendering the library. */
export function throttle(fn, ms = 1000) {
  let last = Date.now();
  return () => { if (fn && Date.now() - last >= ms) { last = Date.now(); fn(); } };
}

const localLocks = new Map();

/** Exclusive section shared by every tab of this browser (single-tab fallback without Web Locks). */
export function withLock(name, fn) {
  const key = `infodepo:${name}`;
  if (globalThis.navigator?.locks) return navigator.locks.request(key, fn);
  const run = (localLocks.get(key) || Promise.resolve()).then(fn, fn);
  localLocks.set(key, run.catch(() => {}));
  return run;
}

/** All upload paths for one record (Sync, tile button, desk auto-backup) go through this. */
export const withItemLock = (driveId, fn) => withLock(`item:${driveId}`, fn);
