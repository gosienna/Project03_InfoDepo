/**
 * Drive ↔ IndexedDB transfer steps used by the pipelines in libraryDriveSync.js.
 * Files are identified by Google file ID everywhere; names are never used to match records.
 */
import { isPdfAnnotationSidecarFilename, pdfAnnotationSidecarFileName, serializePdfAnnotationSidecar, pdfAnnotationSidecarNeedsBackup } from './pdfAnnotationSidecar.js';
import { hasDriveCopy, isTempDriveId, parseDeskLayoutKey } from './driveRecordKey.js';
import { resolveLayoutEntry } from './deskEntryKeys.js';
import { driveCreateFolder, driveDownload, driveDownloadText, driveGetMeta, driveListFolder, drivePatchMeta, driveSaveFile, mapPool, withItemLock } from './driveClient.js';
import { buildIndexEntry, patchOwnerIndex } from './ownerIndex.js';
import { googleIdOf, isContentDirty, isOwnRecord, stripLocalFields, timeMs } from './syncRecords.js';

export const CHANNEL_JSON_MARKER = 'infodepo-channel';
export const DESK_JSON_MARKER = 'infodepo-desk';
const OWNER_INDEX_FILENAME = '_infodepo_index.json';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
/** Already-downloaded files up to this size are refreshed during sync; larger ones wait until opened. */
const EAGER_REFRESH_BYTES = 10 * 1024 * 1024;

const isImageMime = (m) => String(m || '').startsWith('image/');
const isMarkdownName = (n) => /\.(md|markdown|mdown|mkd)$/i.test(n || '');
const isYoutubeUrl = (u) => /youtube\.com|youtu\.be/.test(u || '');
const safeFileName = (n) => String(n).replace(/[/\\?%*:|"<>]/g, '-');

const COVER_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
const coverSidecarFilename = (itemName, mime) => `${itemName}.infodepo-cover.${COVER_EXT[mime] || 'bin'}`;
export const isCoverSidecarFilename = (name) => String(name).includes('.infodepo-cover.');
const coverSidecarParentName = (name) => String(name).replace(/\.infodepo-cover\.[^.]+$/, '');

/** True when the file content is on this device and Drive does not have it yet. */
export function itemNeedsBackupUpload(item) {
  return Boolean(item?.data) && (!hasDriveCopy(item) || isContentDirty(item));
}

const jsonBlob = (value) => new Blob([JSON.stringify(value)], { type: 'application/json' });

/** File name, MIME type and body to upload for a record that maps to a single Drive file. */
function drivePayload(record, storeName) {
  if (storeName === 'channels' || storeName === 'desks') {
    const isDesk = storeName === 'desks';
    const label = isDesk ? record.name || `desk-${record.driveId}` : record.name || record.handle || record.channelId;
    const content = stripLocalFields(record);
    return {
      name: `${safeFileName(label)}.${isDesk ? 'desk' : 'channel'}.json`,
      mimeType: 'application/json',
      blob: jsonBlob({ _type: isDesk ? DESK_JSON_MARKER : CHANNEL_JSON_MARKER, ...content }),
      content,
    };
  }
  if (record.type === 'application/x-youtube') {
    return { name: record.name.replace(/\.youtube$/i, '.json'), mimeType: 'application/json', blob: record.data };
  }
  return { name: record.name, mimeType: record.type || 'application/octet-stream', blob: record.data };
}

// ---------------------------------------------------------------------------
// Classify
// ---------------------------------------------------------------------------

const laterTime = (a, b) => ((timeMs(b) ?? -1) > (timeMs(a) ?? -1) ? b : a);

/**
 * Decide what to do with every record. Pure — no I/O.
 *
 * @param {object|null} index  - my _infodepo_index.json
 * @param {{files: Map, removed: Set}|null} remote - what changed on Drive (driveChanges.js)
 * @returns toBackup  [{record, storeName}]        upload content
 *          toPull    [index entry]                download content
 *          toMerge   [{record, entry}]            desks changed on both sides
 *          toIndex   [{record, storeName}]        index entry missing or metadata edited here
 *          drops     [google id]                  index entries that are not mine or no longer exist
 */
export function classifyChanges({ index, remote = null, items, channels, desks, ownerEmail }) {
  const toBackup = []; const toPull = []; const toMerge = []; const toIndex = [];
  const drops = new Set();
  const known = new Set();
  const entries = new Map((index?.items || []).map((e) => [String(e.driveId || '').trim(), e]));
  entries.delete('');

  // A channel's identity is its YouTube channelId, which the index lacks. If an index entry with
  // this name is unknown here, pull it first: the upsert joins it to the local row by channelId.
  const localFileIds = new Set((channels || []).map(googleIdOf).filter(Boolean));
  const unclaimedChannels = new Set([...entries.values()]
    .filter((e) => e.type === 'infodepo-channel' && !localFileIds.has(e.driveId)).map((e) => e.name));

  const check = (record, storeName) => {
    const fileId = googleIdOf(record);
    if (fileId) known.add(fileId);
    if (record.pendingDriveFileId) known.add(record.pendingDriveFileId);
    if (!isOwnRecord(record, ownerEmail)) { // shared by a peer: their index lists it, not mine
      if (entries.has(fileId)) drops.add(fileId);
      return;
    }
    const isImage = storeName === 'images'; // uploaded only from the tile's Upload button
    const hasContent = storeName === 'channels' || storeName === 'desks' || Boolean(record.data);
    if (!fileId) {
      const adopting = storeName === 'channels' && unclaimedChannels.has(record.name);
      if (!isImage && hasContent && !adopting) toBackup.push({ record, storeName });
      return;
    }
    const entry = entries.get(fileId);
    const file = remote?.files.get(fileId);
    const remoteTime = laterTime(entry?.modifiedTime, file?.modifiedTime);
    const remoteNewer = (timeMs(remoteTime) ?? 0) > (timeMs(record.modifiedTime) ?? 0);
    const dirty = isContentDirty(record);
    const pullEntry = () => ({
      ...(entry || { driveId: fileId, name: record.name, type: buildType(record, storeName) }),
      modifiedTime: remoteTime, size: file?.size || entry?.size || record.size || 0,
    });

    if (storeName === 'desks' && dirty && remoteNewer) toMerge.push({ record, entry: pullEntry(), storeName });
    else if (dirty && hasContent && !isImage && !(remoteNewer && timeMs(record.localModifiedAt) <= timeMs(remoteTime))) toBackup.push({ record, storeName });
    else if (remoteNewer && !(dirty && isImage)) toPull.push(pullEntry());

    if (record.metaDirtyAt || (!entry && !record.driveMissing)) toIndex.push({ record, storeName });
  };

  for (const item of items || []) check(item, item.idbStore || 'books');
  for (const ch of channels || []) check(ch, 'channels');
  for (const dk of desks || []) check(dk, 'desks');

  for (const [id, entry] of entries) {
    if (remote?.removed.has(id)) drops.add(id);
    else if (!known.has(id)) {
      const file = remote?.files.get(id);
      toPull.push({ ...entry, modifiedTime: laterTime(entry.modifiedTime, file?.modifiedTime), size: file?.size || entry.size || 0 });
    }
  }
  return { toBackup, toPull, toMerge, toIndex, drops: [...drops] };
}

const buildType = (record, storeName) =>
  storeName === 'channels' ? 'infodepo-channel' : storeName === 'desks' ? 'infodepo-desk' : record.type;

// ---------------------------------------------------------------------------
// Upload
// ---------------------------------------------------------------------------

/**
 * Upload one record's content. Call inside `withItemLock` with a freshly read record.
 * `onSetDriveId` re-keys a first-time upload, so everything afterwards uses the returned `driveId`.
 *
 * @returns {{ driveId, storeName, driveFileId, modifiedTime, rev, content }}
 */
async function uploadRecord(record, storeName, { accessToken, folderId, onSetDriveId, onSetNoteFolderData, patchRecords, signal }) {
  const fileId = googleIdOf(record);
  const saveOptions = {
    fileId,
    reservedId: record.pendingDriveFileId,
    onReserve: (id) => patchRecords([{ storeName, driveId: record.driveId, patch: { pendingDriveFileId: id } }]),
    signal,
  };
  const linkFile = async (saved) => {
    const res = await onSetDriveId(record.driveId, storeName, saved.id, {
      modifiedTime: saved.modifiedTime,
      uploadedLocalModifiedAt: record.localModifiedAt,
    });
    return res?.newDriveId || record.driveId;
  };

  const payload = drivePayload(record, storeName);
  const assets = storeName === 'notes' && Array.isArray(record.assets) ? record.assets.filter((a) => a?.data) : [];
  let parentId = folderId;
  if (assets.length) {
    parentId = await ensureNoteFolder(record, { accessToken, folderId, onSetNoteFolderData });
    await uploadNoteAssets(record, assets, parentId, { accessToken, onSetNoteFolderData });
  }
  // The note goes last: once it is clean, all of its images are known to be on Drive.
  const saved = await driveSaveFile(accessToken, { ...saveOptions, ...payload, parentId });
  const driveId = await linkFile(saved);
  return { driveId, storeName, driveFileId: saved.id, modifiedTime: saved.modifiedTime, rev: record.rev, content: payload.content };
}

/** Folder holding a note and its images; created once, then remembered on the note. */
async function ensureNoteFolder(record, { accessToken, folderId, onSetNoteFolderData }) {
  const existing = String(record.driveFolderId || '').trim();
  if (existing) return existing;
  const fileId = googleIdOf(record);
  let noteFolder = '';
  if (fileId) {
    // Already uploaded: either its folder link was lost, or it had no images until now.
    const meta = await driveGetMeta(accessToken, fileId).catch((err) => { if (err.status === 404) return null; throw err; });
    const parent = meta?.parents?.[0];
    if (parent && parent !== folderId) noteFolder = parent;
  }
  if (!noteFolder) {
    noteFolder = (await driveCreateFolder(accessToken, record.name.replace(/\.(md|markdown|mdown|mkd)$/i, ''), folderId)).id;
    if (fileId) {
      await drivePatchMeta(accessToken, fileId, {}, `&addParents=${encodeURIComponent(noteFolder)}&removeParents=${encodeURIComponent(folderId)}`)
        .catch((err) => { if (err.status !== 404) throw err; });
    }
  }
  await onSetNoteFolderData(record.driveId, noteFolder, []);
  return noteFolder;
}

async function uploadNoteAssets(record, assets, noteFolder, { accessToken, onSetNoteFolderData }) {
  const missing = assets.filter((a) => !String(a.driveId || '').trim() || isTempDriveId(a.driveId));
  if (!missing.length) return;
  // Same name in this note's folder = the same image: left by an interrupted upload, or since replaced.
  const onDrive = new Map((await driveListFolder(accessToken, noteFolder)).map((f) => [f.name, f.id]));
  const uploaded = [];
  await mapPool(missing, async (asset) => {
    const saved = await driveSaveFile(accessToken, {
      fileId: onDrive.get(asset.name), name: asset.name, mimeType: asset.type, blob: asset.data, parentId: noteFolder,
    });
    uploaded.push({ name: asset.name, driveId: saved.id, modifiedTime: saved.modifiedTime });
  }, 3);
  await onSetNoteFolderData(record.driveId, noteFolder, uploaded);
}

/** Upload one desk now (per-edit auto-backup and "Sync now"). Returns 'skipped' when clean or already gone. */
export async function backupSingleDesk(desk, options) {
  return withItemLock(desk.driveId, async () => {
    const fresh = await options.getRecord('desks', desk.driveId);
    if (!fresh || (hasDriveCopy(fresh) && !isContentDirty(fresh))) return 'skipped';
    return uploadRecord(fresh, 'desks', options);
  });
}

/** Tile Upload button: upload a record now, then list it in the index so other devices see it. */
export async function uploadRecordNow(record, storeName, options) {
  const result = await withItemLock(record.driveId, async () => {
    const fresh = await options.getRecord(storeName, record.driveId);
    if (!fresh) return null; // a sync uploaded and re-keyed it while we waited
    if (hasDriveCopy(fresh) && !fresh.driveMissing && !isContentDirty(fresh)) return null;
    if (!fresh.data && storeName !== 'channels') {
      throw new Error('File data is not on this device (storage was cleared). Re-import the file, then upload again.');
    }
    return uploadRecord(fresh, storeName, options);
  });
  if (!result) return;
  const saved = await options.getRecord(storeName, result.driveId);
  if (!saved) return;
  try {
    const { accessToken, folderId, ownerEmail } = options;
    await patchOwnerIndex({ accessToken, folderId, ownerEmail, upserts: [buildIndexEntry(saved, storeName)] });
  } catch (err) {
    console.warn('[upload] index update failed; the next sync will add it:', err.message);
  }
}

/** Marks a desk clean once its upload is also in the index — unless it was edited meanwhile. */
export const deskCleanPatch = (r) => ({
  storeName: 'desks', driveId: r.driveId, when: { rev: r.rev }, patch: { dirty: false, baseSnapshot: r.content },
});

/** Upload the records chosen by `classifyChanges`. */
export async function backupChangedItems(toBackup, options) {
  const progress = options.onProgress || (() => {});
  const uploaded = [];
  let failed = 0;
  let done = 0;
  const upload = async ({ record, storeName }) => {
    try {
      const result = await withItemLock(record.driveId, async () => {
        // Re-read under the lock: another tab or the tile button may have just uploaded it.
        const fresh = await options.getRecord(storeName, record.driveId);
        if (!fresh || (hasDriveCopy(fresh) && !isContentDirty(fresh))) return null;
        return uploadRecord(fresh, storeName, options);
      });
      if (result) uploaded.push(result);
    } catch (err) {
      if (err.status === 401) throw err;
      console.warn(`Backup failed for "${record.name || record.driveId}":`, err.message);
      failed++;
    }
    progress(`Backing up ${++done} / ${toBackup.length}`);
  };
  // Desks last: uploading an item re-keys it in desk layouts, and other devices need the new key.
  await mapPool(toBackup.filter((t) => t.storeName !== 'desks'), upload);
  await mapPool(toBackup.filter((t) => t.storeName === 'desks'), upload);
  return { backed: uploaded.length, failed, uploaded };
}

/** Upload PDF annotations and cover images, which change independently of their item. */
export async function backupSidecars(items, { accessToken, folderId, getPdfAnnotationSidecar, setPdfAnnotationDriveSync, patchRecords, onProgress }) {
  let backed = 0;
  let failed = 0;
  const jobs = [];
  for (const item of items) {
    const fileId = googleIdOf(item);
    if (!fileId || item.driveMissing) continue;
    if (item.type === 'application/pdf') {
      const sc = await getPdfAnnotationSidecar(item.driveId, item.idbStore);
      const worthSaving = sc && (sc.annotationDriveId || sc.annotations?.length);
      if (worthSaving && pdfAnnotationSidecarNeedsBackup(sc)) jobs.push({ item, fileId, sc });
    }
    if (item.coverImage?.data && !item.coverImageDriveId) jobs.push({ item, cover: item.coverImage });
  }
  await mapPool(jobs, async ({ item, fileId, sc, cover }) => {
    const { driveId, idbStore } = item;
    try {
      if (cover) {
        onProgress?.(`Backing up cover for "${item.name}"…`);
        const mimeType = cover.type || 'image/jpeg';
        const saved = await driveSaveFile(accessToken, {
          reservedId: item.pendingCoverDriveId,
          onReserve: (id) => patchRecords([{ storeName: idbStore, driveId, patch: { pendingCoverDriveId: id } }]),
          name: coverSidecarFilename(item.name, mimeType), mimeType, blob: cover.data, parentId: folderId,
        });
        await patchRecords([{
          storeName: idbStore, driveId, when: { coverImageDriveId: item.coverImageDriveId },
          patch: { coverImageDriveId: saved.id, pendingCoverDriveId: undefined, replacedCoverDriveId: undefined, metaDirtyAt: Date.now() },
        }]);
        if (item.replacedCoverDriveId) await drivePatchMeta(accessToken, item.replacedCoverDriveId, { trashed: true }).catch(() => {});
      } else {
        onProgress?.(`Backing up annotations for "${item.name}"…`);
        const confirmed = Boolean(sc.modifiedTime); // an ID without a Drive time was only reserved
        const saved = await driveSaveFile(accessToken, {
          fileId: confirmed ? sc.annotationDriveId : '',
          reservedId: confirmed ? '' : sc.annotationDriveId,
          onReserve: (id) => setPdfAnnotationDriveSync(driveId, idbStore, { annotationDriveId: id }),
          name: pdfAnnotationSidecarFileName(item.name), mimeType: 'application/json', parentId: folderId,
          blob: new Blob([serializePdfAnnotationSidecar({ pdfDriveId: fileId, itemDriveId: driveId, idbStore, annotations: sc.annotations || [] })], { type: 'application/json' }),
        });
        await setPdfAnnotationDriveSync(driveId, idbStore, {
          annotationDriveId: saved.id, modifiedTime: saved.modifiedTime, pdfDriveId: fileId, uploadedLocalModifiedAt: sc.localModifiedAt,
        });
      }
      backed++;
    } catch (err) {
      if (err.status === 401) throw err;
      console.warn(`Sidecar backup failed for "${item.name}":`, err.message);
      failed++;
    }
  });
  return { backed, failed };
}

// ---------------------------------------------------------------------------
// Download
// ---------------------------------------------------------------------------

/** YouTube links are stored on Drive as plain JSON; give them back their local name and type. */
function asYoutube(file, text) {
  try {
    const parsed = JSON.parse(text);
    if (!isYoutubeUrl(parsed.url)) return null;
    return {
      file: { ...file, name: `${safeFileName(parsed.title || 'YouTube Video')}.youtube`, mimeType: 'application/x-youtube' },
      blob: new Blob([text], { type: 'application/x-youtube' }),
    };
  } catch { return null; }
}

async function fetchNoteAssets(accessToken, noteFolder, localAssets) {
  const images = (await driveListFolder(accessToken, noteFolder)).filter((f) => isImageMime(f.mimeType));
  const have = new Map((localAssets || []).map((a) => [a.driveId, a]));
  const assets = new Array(images.length);
  await mapPool(images, async (img, i) => {
    const local = have.get(img.id);
    const unchanged = local?.data && local.data.size === Number(img.size)
      && (!local.modifiedTime || timeMs(local.modifiedTime) === timeMs(img.modifiedTime));
    assets[i] = unchanged
      ? { ...local, name: img.name }
      : { name: img.name, type: img.mimeType, driveId: img.id, modifiedTime: img.modifiedTime, data: await driveDownload(accessToken, img.id) };
  }, 3);
  return assets;
}

/**
 * Download index entries. Books are stored as metadata only when `lazyBooks` is set and fetched
 * when opened, unless this device already holds a copy that needs refreshing.
 * @returns {{ added, updated, skipped, failed, gone: string[] }} `gone` = files that no longer exist
 */
export async function pullChangedItems(toPull, {
  accessToken, upsertDriveBook, upsertDriveChannel, upsertDriveDesk, getBookByDriveFileId, lazyBooks = false, onProgress, onBatchComplete,
}) {
  const counts = { added: 0, updated: 0, skipped: 0, failed: 0, gone: [] };
  let done = 0;

  const pullOne = async (entry) => {
    const driveId = String(entry.driveId || '').trim();
    if (!driveId) return 'skipped';
    const base = {
      driveId, name: entry.name, mimeType: entry.type, size: entry.size || 0, modifiedTime: entry.modifiedTime,
      sharedWith: entry.sharedWith, tags: entry.tags, driveFolderId: entry.driveFolderId, ownerEmail: entry.ownerEmail,
    };
    if (entry.type === 'infodepo-channel' || entry.type === 'infodepo-desk') {
      const upsert = entry.type === 'infodepo-desk' ? upsertDriveDesk : upsertDriveChannel;
      if (!upsert) return 'skipped';
      const data = stripLocalFields(JSON.parse(await driveDownloadText(accessToken, driveId)));
      if (entry.sharedWith) data.sharedWith = entry.sharedWith;
      if (entry.tags) data.tags = entry.tags;
      if (entry.ownerEmail) data.ownerEmail = entry.ownerEmail;
      return upsert({ ...base, mimeType: 'application/json' }, data);
    }
    if (!upsertDriveBook) return 'skipped';

    const isMarkdown = entry.type === 'text/markdown' || isMarkdownName(entry.name);
    const isLink = entry.type === 'application/x-youtube' || entry.type === 'application/x-url' || entry.type === 'application/json' || entry.name?.endsWith('.json');
    const local = getBookByDriveFileId ? await getBookByDriveFileId(driveId) : null;
    if (lazyBooks && !isMarkdown && !isLink) {
      const refresh = local?.data && (entry.size || local.data.size) <= EAGER_REFRESH_BYTES;
      return upsertDriveBook(base, refresh ? await driveDownload(accessToken, driveId) : null);
    }
    const blob = await driveDownload(accessToken, driveId);
    if (isMarkdown) {
      const assets = entry.driveFolderId ? await fetchNoteAssets(accessToken, entry.driveFolderId, local?.assets) : undefined;
      return upsertDriveBook({ ...base, mimeType: 'text/markdown' }, new Blob([blob], { type: 'text/markdown' }), assets);
    }
    const youtube = entry.type === 'application/x-url' ? null : asYoutube(base, await blob.text());
    return youtube ? upsertDriveBook(youtube.file, youtube.blob) : upsertDriveBook(base, new Blob([blob], { type: entry.type }));
  };

  await mapPool(toPull, async (entry) => {
    try {
      const action = await pullOne(entry);
      counts[action === 'added' ? 'added' : action === 'updated' || action === 'merged' ? 'updated' : 'skipped']++;
    } catch (err) {
      if (err.status === 401) throw err;
      if (err.status === 404) counts.gone.push(entry.driveId);
      else { console.warn(`[pullChangedItems] failed for "${entry.name}":`, err.message); counts.failed++; }
    }
    onProgress?.(`${++done} / ${toPull.length}`);
    onBatchComplete?.();
  });
  return counts;
}

/** Fetch covers whose index entry points at a different file than the local row. */
export async function pullCovers(index, items, { accessToken, ownerEmail, upsertDriveCoverImage }) {
  const covers = new Map((index?.items || []).filter((e) => e.coverImageDriveId).map((e) => [e.driveId, e.coverImageDriveId]));
  const jobs = items.filter((item) => {
    const cover = covers.get(googleIdOf(item));
    const hasUnsavedCover = item.coverImage?.data && !item.coverImageDriveId;
    return cover && cover !== item.coverImageDriveId && !hasUnsavedCover && isOwnRecord(item, ownerEmail);
  });
  let failed = 0;
  await mapPool(jobs, async (item) => {
    const coverId = covers.get(googleIdOf(item));
    try {
      const blob = await driveDownload(accessToken, coverId);
      await upsertDriveCoverImage({ driveId: coverId, itemDriveId: item.driveId, storeName: item.idbStore, mimeType: blob.type }, blob, { silent: true });
    } catch (err) {
      if (err.status === 401) throw err;
      if (err.status !== 404) failed++;
    }
  });
  return { failed };
}

/**
 * Handle files in the folder that the index does not describe: annotations, images belonging to
 * old notes, covers saved before the index recorded them, and files placed there by hand.
 * `remote.files` is only what changed since the last sync, and known files are skipped
 * before anything is downloaded.
 */
export async function pullUnindexedFiles(remote, { accessToken, index, items, channels, desks, ownerEmail, getAnnotationByDriveId, upsertDrivePdfAnnotation, upsertDriveImage, upsertDriveCoverImage, upsertDriveBook, upsertDriveChannel, upsertDriveDesk, lazyBooks, onProgress, onBatchComplete }) {
  const counts = { added: 0, updated: 0, skipped: 0, failed: 0 };
  const known = new Set((index?.items || []).flatMap((e) => [e.driveId, e.coverImageDriveId]));
  const assetTimes = new Map();
  for (const rec of [...items, ...channels, ...desks]) {
    known.add(googleIdOf(rec)); known.add(rec.pendingDriveFileId);
    known.add(rec.coverImageDriveId); known.add(rec.pendingCoverDriveId);
    for (const a of rec.assets || []) assetTimes.set(a.driveId, a.modifiedTime ?? null);
  }
  const files = [...remote.files.values()].filter((f) => f.inRoot && f.mimeType !== FOLDER_MIME && f.name !== OWNER_INDEX_FILENAME && !known.has(f.driveId));

  const content = []; const annotations = []; const covers = []; const images = [];
  for (const f of files) {
    if (isPdfAnnotationSidecarFilename(f.name)) annotations.push(f);
    else if (isCoverSidecarFilename(f.name)) covers.push(f);
    else if (isImageMime(f.mimeType)) images.push(f);
    else if (['application/epub+zip', 'application/pdf', 'text/plain', 'text/markdown', 'application/json'].includes(f.mimeType)) content.push(f);
  }

  const run = (list, worker) => mapPool(list, async (file) => {
    try {
      const action = await worker(file);
      counts[action in counts ? action : 'skipped']++;
    } catch (err) {
      if (err.status === 401) throw err;
      if (err.status !== 404) { console.warn(`[InfoDepo][sync] "${file.name}" failed:`, err.message); counts.failed++; }
    }
    onBatchComplete?.();
  });

  await run(content, async (file) => {
    onProgress?.(`Found "${file.name}"…`);
    if (file.mimeType === 'application/json') {
      const text = await driveDownloadText(accessToken, file.driveId);
      let parsed;
      try { parsed = JSON.parse(text); } catch { return 'skipped'; }
      if (parsed?._type === CHANNEL_JSON_MARKER && parsed.channelId) return upsertDriveChannel(file, stripLocalFields(parsed));
      if (parsed?._type === DESK_JSON_MARKER) return upsertDriveDesk(file, stripLocalFields(parsed));
      const youtube = asYoutube(file, text);
      return youtube ? upsertDriveBook(youtube.file, youtube.blob) : 'skipped';
    }
    const isMarkdown = file.mimeType === 'text/markdown' || isMarkdownName(file.name);
    return upsertDriveBook(file, lazyBooks && !isMarkdown ? null : await driveDownload(accessToken, file.driveId));
  });

  await run(annotations, async (file) => {
    const local = await getAnnotationByDriveId(file.driveId);
    if (local && timeMs(file.modifiedTime) <= timeMs(local.modifiedTime)) return 'skipped';
    return upsertDrivePdfAnnotation(file, await driveDownloadText(accessToken, file.driveId));
  });

  // Covers from before the index recorded them can only be matched by name; do so only when unambiguous.
  await run(covers, async (file) => {
    const parents = items.filter((i) => i.name === coverSidecarParentName(file.name) && isOwnRecord(i, ownerEmail));
    if (parents.length !== 1 || parents[0].coverImage?.data || parents[0].coverImageDriveId) return 'skipped';
    return upsertDriveCoverImage(
      { driveId: file.driveId, itemDriveId: parents[0].driveId, storeName: parents[0].idbStore, mimeType: file.mimeType },
      await driveDownload(accessToken, file.driveId), { silent: true, metaDirtyAt: Date.now() },
    );
  });

  if (images.length) {
    const noteByImage = new Map();
    for (const note of items.filter((i) => i.idbStore === 'notes' && i.data)) {
      const text = typeof note.data === 'string' ? note.data : await note.data.text();
      for (const m of text.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)) noteByImage.set(m[1], note.driveId);
    }
    const wanted = images.filter((f) => noteByImage.has(f.name)
      && !(assetTimes.has(f.driveId) && timeMs(f.modifiedTime) <= (timeMs(assetTimes.get(f.driveId)) ?? Infinity)));
    // One at a time: several images may belong to the same note row.
    for (const file of wanted) {
      await run([file], async () => upsertDriveImage(file, await driveDownload(accessToken, file.driveId), noteByImage.get(file.name)));
    }
  }
  return counts;
}

// ---------------------------------------------------------------------------
// Single-desk helpers
// ---------------------------------------------------------------------------

/** Before the first desk is shown: take Drive's copy if it is newer, so a stale one is not edited. */
export async function syncSingleDeskFromDrive(desk, { accessToken, upsertDriveDesk }) {
  const fileId = googleIdOf(desk);
  if (!fileId || !upsertDriveDesk) return 'skipped';
  const meta = await driveGetMeta(accessToken, fileId);
  if (meta.trashed || timeMs(meta.modifiedTime) <= (timeMs(desk.modifiedTime) ?? 0)) return 'skipped';
  const { sharedWith, tags, ...data } = stripLocalFields(JSON.parse(await driveDownloadText(accessToken, fileId)));
  await upsertDriveDesk({ driveId: fileId, modifiedTime: meta.modifiedTime, name: meta.name }, data);
  return 'updated';
}

function indexEntryFromDriveFile(meta) {
  const name = meta.name || '';
  const type = /\.channel\.json$/i.test(name) ? 'infodepo-channel'
    : /\.desk\.json$/i.test(name) ? 'infodepo-desk'
      : meta.mimeType || 'application/octet-stream';
  return { driveId: meta.id, name, type, modifiedTime: meta.modifiedTime || '', size: Number(meta.size) || 0 };
}

/** Pull rows a desk layout refers to that are not in this browser yet. */
export async function pullMissingDeskLayoutRefs(desk, { accessToken, folderId, items, channels, desks, fetchOwnerIndex, ...pullOptions }) {
  const layout = desk?.layout && typeof desk.layout === 'object' ? desk.layout : {};
  const missing = new Set();
  for (const [key, pos] of Object.entries(layout)) {
    if (!key.startsWith('drive:')) continue;
    if (resolveLayoutEntry(key, items, channels, desks, pos)._entryType !== 'pending') continue;
    const suffix = parseDeskLayoutKey(key);
    const fileId = String(pos?.driveFileId || '').trim() || (!suffix || isTempDriveId(suffix) ? '' : suffix);
    if (fileId) missing.add(fileId);
  }
  if (!missing.size) return { added: 0, updated: 0, skipped: 0 };

  const index = folderId ? await fetchOwnerIndex({ accessToken, folderId }).catch(() => null) : null;
  const entries = new Map((index?.items || []).map((e) => [e.driveId, e]));
  const toPull = [];
  await mapPool(missing, async (fileId) => {
    const entry = entries.get(fileId);
    if (entry) { toPull.push(entry); return; }
    try {
      const meta = await driveGetMeta(accessToken, fileId);
      if (!meta.trashed) toPull.push(indexEntryFromDriveFile(meta));
    } catch (err) {
      console.warn('[pullMissingDeskLayoutRefs] could not resolve Drive file:', fileId, err.message);
    }
  });
  return pullChangedItems(toPull, { accessToken, ...pullOptions });
}
