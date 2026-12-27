
import { useState, useEffect, useCallback, useRef } from 'react';
import { INFO_DEPO_DB_NAME as DB_NAME, INFO_DEPO_DB_VERSION as DB_VERSION } from '../utils/infodepoDb.js';
import { normalizeTagsList } from '../utils/tagUtils.js';
import { parsePdfAnnotationSidecarText } from '../utils/pdfAnnotationSidecar.js';
import { getSyncSettings } from '../utils/syncSettings.js';
import {
  migrateDeskLayoutKeysForV10,
  normalizeDeskLayoutV11,
  normalizeLayoutPos,
} from '../utils/deskEntryKeys.js';
import { makeTempDriveId, migrationTempDriveId, deskLayoutKey, isTempDriveId } from '../utils/driveRecordKey.js';
import { mergeDesk } from '../utils/deskMerge.js';
import { editTime, googleIdOf, isContentDirty, normalizeEmails, sameList, stripLocalFields, timeMs } from '../utils/syncRecords.js';
import { clearSyncCursors } from '../utils/driveChanges.js';

const BOOKS_STORE    = 'books';
const NOTES_STORE    = 'notes';
const VIDEOS_STORE   = 'videos';
const IMAGES_STORE   = 'images';
const CHANNELS_STORE = 'channels';
const DESKS_STORE    = 'desks';
const PDF_ANNOTATIONS_STORE = 'pdfAnnotations';

const pdfAnnotationSidecarKey = (driveId, idbStore) => `${idbStore}:${driveId}`;

const migrateContentRow = (storeName, row) => {
  const trimmed = String(row?.driveId || '').trim();
  const driveId = trimmed || migrationTempDriveId(storeName, row.id);
  const { id: _removed, ...rest } = row;
  return { ...rest, driveId };
};

const DRIVE_FILE_ID_INDEX = 'driveFileId';

const migrateContentRowV11 = (storeName, row) => {
  const trimmed = String(row?.driveId || '').trim();
  let driveId = trimmed;
  let driveFileId = String(row?.driveFileId || '').trim();
  if (trimmed && !trimmed.startsWith('local:')) {
    driveFileId = driveFileId || trimmed;
    driveId = makeTempDriveId(storeName);
  }
  const out = { ...row, driveId };
  if (driveFileId) out.driveFileId = driveFileId;
  else delete out.driveFileId;
  return out;
};

const isYoutubeType = (type) =>
  type != null && String(type).trim() === 'application/x-youtube';
const isNoteType = (type) =>
  type != null && String(type).trim() === 'text/markdown';

const storeForType = (type) => {
  if (isYoutubeType(type)) return VIDEOS_STORE;
  if (isNoteType(type)) return NOTES_STORE;
  if (String(type || '').trim().toLowerCase().startsWith('image/')) return IMAGES_STORE;
  return BOOKS_STORE;
};

const blobLikeSize = (data) =>
  (data != null && typeof data.size === 'number' && !Number.isNaN(data.size)) ? data.size : 0;

const MARKDOWN_FILE_RE = /\.(md|markdown|mdown|mkd)$/i;

const storeForNewItem = (name, type) => {
  const n = (name || '').toLowerCase();
  const mime = typeof type === 'string' ? type.trim().toLowerCase() : '';
  if (n.endsWith('.youtube')) return VIDEOS_STORE;
  if (isYoutubeType(type)) return VIDEOS_STORE;
  if (MARKDOWN_FILE_RE.test(n)) return NOTES_STORE;
  if (isNoteType(type)) return NOTES_STORE;
  if (mime === 'text/x-markdown' || mime === 'text/md') return NOTES_STORE;
  if (mime.startsWith('image/')) return IMAGES_STORE;
  return BOOKS_STORE;
};

const SET_ITEM_DRIVE_ID_STORES = [
  BOOKS_STORE, NOTES_STORE, VIDEOS_STORE, IMAGES_STORE, CHANNELS_STORE, DESKS_STORE,
];

const storeCandidatesForSetDriveId = (hint) => {
  const h = String(hint || '').trim();
  const rest = SET_ITEM_DRIVE_ID_STORES.filter((s) => s !== h);
  return h ? [h, ...rest] : [...SET_ITEM_DRIVE_ID_STORES];
};

/** Find a row by `driveFileId` index, trying stores in order. */
const getRecordByDriveFileId = (db, driveFileId, stores) => {
  const id = String(driveFileId || '').trim();
  if (!id || !db) return Promise.resolve(null);
  const candidates = stores?.length ? stores : SET_ITEM_DRIVE_ID_STORES;
  return new Promise((resolve) => {
    let i = 0;
    const tryNext = () => {
      if (i >= candidates.length) {
        resolve(null);
        return;
      }
      const store = candidates[i++];
      let tx;
      try { tx = db.transaction(store, 'readonly'); } catch { tryNext(); return; }
      const os = tx.objectStore(store);
      if (!os.indexNames.contains(DRIVE_FILE_ID_INDEX)) {
        tryNext();
        return;
      }
      const req = os.index(DRIVE_FILE_ID_INDEX).get(id);
      req.onsuccess = () => {
        if (req.result) resolve({ store, record: req.result });
        else tryNext();
      };
      req.onerror = () => tryNext();
    };
    tryNext();
  });
};

const LIBRARY_ITEM_STORES = [BOOKS_STORE, NOTES_STORE, VIDEOS_STORE, IMAGES_STORE];

/** Row for a Google file id: linked rows first, then rows keyed directly by that id. */
const findByGoogleId = async (db, googleId, stores) =>
  (await getRecordByDriveFileId(db, googleId, stores)) || getRecordByDriveId(db, googleId, stores);

/**
 * Read-modify-write one row in a single transaction, so an edit made between the read and the
 * write cannot be lost. `change(existing)` returns the row to store, or null to leave it alone.
 * Resolves to the stored row, or null when nothing was written.
 */
const updateRow = (db, storeName, driveId, change) => new Promise((resolve, reject) => {
  let tx;
  try { tx = db.transaction(storeName, 'readwrite'); } catch (err) { reject(err); return; }
  const os = tx.objectStore(storeName);
  let result = null;
  const req = os.get(driveId);
  req.onsuccess = () => {
    try {
      result = change(req.result) || null;
      if (result) {
        if (req.result && result.driveId !== driveId) os.delete(driveId);
        os.put(result);
      }
    } catch (err) { tx.abort(); reject(err); }
  };
  tx.oncomplete = () => resolve(result);
  tx.onerror = () => reject(tx.error);
  tx.onabort = () => reject(tx.error);
});

/** Find a row by primary key `driveId`, trying the hinted store then other content stores. */
const getRecordByDriveId = (db, driveId, stores) => {
  const id = String(driveId || '').trim();
  if (!id || !db) return Promise.resolve(null);
  const candidates = stores?.length ? stores : SET_ITEM_DRIVE_ID_STORES;
  return new Promise((resolve) => {
    let i = 0;
    const tryNext = () => {
      if (i >= candidates.length) {
        resolve(null);
        return;
      }
      const store = candidates[i++];
      let tx;
      try { tx = db.transaction(store, 'readonly'); } catch { tryNext(); return; }
      const req = tx.objectStore(store).get(id);
      req.onsuccess = () => {
        if (req.result) resolve({ store, record: req.result });
        else tryNext();
      };
      req.onerror = () => tryNext();
    };
    tryNext();
  });
};

const modifiedTimeSortKey = (rec) => {
  const t = rec?.localModifiedAt ?? rec?.modifiedTime;
  if (t instanceof Date && !Number.isNaN(t.getTime())) return t.getTime();
  if (typeof t === 'string' || typeof t === 'number') {
    const ms = new Date(t).getTime();
    return Number.isNaN(ms) ? 0 : ms;
  }
  return 0;
};


export const useIndexedDB = () => {
  const [db, setDb] = useState(null);
  const [items, setItems] = useState([]);
  const [channels, setChannels] = useState([]);
  const [desks, setDesks] = useState([]);
  const [isInitialized, setIsInitialized] = useState(false);
  const [dataReady, setDataReady] = useState(false);
  const isEvicting = useRef(false);

  const initDB = useCallback(() => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onblocked = () => {
      console.warn('[InfoDepo] IndexedDB upgrade blocked — close other tabs using this site, then reload.');
    };

    request.onerror = (event) => {
      const err = event.target.error;
      console.error('Database error:', err);
      if (err?.name === 'VersionError') {
        // The browser has a DB at a higher version than the current code requests.
        // Delete it and reinitialize from scratch.
        console.warn('[InfoDepo] VersionError — deleting stale database and reinitializing.');
        const del = indexedDB.deleteDatabase(DB_NAME);
        del.onsuccess = () => initDB();
        del.onerror   = () => setIsInitialized(true);
        return;
      }
      setIsInitialized(true);
    };

    request.onsuccess = (event) => {
      const database = event.target.result;
      if (!database.objectStoreNames.contains(PDF_ANNOTATIONS_STORE)) {
        console.warn(
          '[InfoDepo] IndexedDB is missing pdfAnnotations — close other tabs, hard refresh, and ensure the app bundle includes INFO_DEPO_DB_VERSION',
          DB_VERSION,
          '(current DB version:',
          database.version,
          ')'
        );
      }
      if (!database.objectStoreNames.contains(DESKS_STORE)) {
        console.warn(
          '[InfoDepo] IndexedDB is missing desks — close other tabs and reload so the DB can upgrade to version',
          DB_VERSION,
          '(current DB version:',
          database.version,
          ')'
        );
      }
      // Another tab opened a higher DB version — close gracefully and let the
      // upgrade proceed. The page will reinitialize on the next user interaction
      // or on reload. Without this handler the browser force-closes the
      // connection mid-transaction, producing InvalidStateError.
      database.onversionchange = () => {
        database.close();
        setDb(null);
        console.warn('[InfoDepo] Database version change — connection closed. Reload the tab to reconnect.');
      };
      setDb(database);
      setIsInitialized(true);
    };

    request.onupgradeneeded = (event) => {
      const dbInstance = event.target.result;
      const tx = event.target.transaction;
      const targetVersion = event.newVersion;

      /** v11 content migration — must not run concurrently with the v10 async read/recreate pass. */
      const runV11Migration = () => {
        const v11Stores = [BOOKS_STORE, NOTES_STORE, VIDEOS_STORE, CHANNELS_STORE, DESKS_STORE, IMAGES_STORE];
        for (const storeName of v11Stores) {
          if (!dbInstance.objectStoreNames.contains(storeName)) continue;
          const os = tx.objectStore(storeName);
          if (!os.indexNames.contains(DRIVE_FILE_ID_INDEX)) {
            os.createIndex(DRIVE_FILE_ID_INDEX, DRIVE_FILE_ID_INDEX, { unique: false });
          }
        }

        const snap = { books: [], notes: [], videos: [], channels: [], desks: [], images: [] };
        let readsLeft = v11Stores.filter((n) => dbInstance.objectStoreNames.contains(n)).length;

        const afterV11Reads = () => {
          const withStore = (rows, store) => (rows || []).map((r) => {
            const migrated = migrateContentRowV11(store, r);
            return store === BOOKS_STORE || store === NOTES_STORE || store === VIDEOS_STORE || store === IMAGES_STORE
              ? { ...migrated, idbStore: store }
              : migrated;
          });
          const items = [
            ...withStore(snap.books, BOOKS_STORE),
            ...withStore(snap.notes, NOTES_STORE),
            ...withStore(snap.videos, VIDEOS_STORE),
            ...withStore(snap.images, IMAGES_STORE),
          ];
          const channels = withStore(snap.channels, CHANNELS_STORE);
          const desks = withStore(snap.desks, DESKS_STORE);

          for (const storeName of v11Stores) {
            if (!dbInstance.objectStoreNames.contains(storeName)) continue;
            const os = tx.objectStore(storeName);
            const rows = snap[storeName] || [];
            for (const row of rows) {
              const oldKey = String(row?.driveId || '').trim();
              let toPut = migrateContentRowV11(storeName, row);
              if (storeName === DESKS_STORE) {
                try {
                  const norm = normalizeDeskLayoutV11(
                    toPut.layout,
                    toPut.connections,
                    items,
                    channels,
                    desks.filter((d) => d.driveId !== toPut.driveId),
                  );
                  if (norm.changed) {
                    toPut = { ...toPut, layout: norm.layout, connections: norm.connections };
                  }
                } catch (deskErr) {
                  console.warn('[InfoDepo] v11 desk layout normalize failed:', oldKey, deskErr);
                }
              }
              const newKey = String(toPut.driveId || '').trim();
              if (oldKey && newKey && oldKey !== newKey) {
                os.delete(oldKey);
              }
              os.put(toPut);
            }
          }
        };

        const finishV11Read = (storeName, rows) => {
          snap[storeName] = rows || [];
          readsLeft--;
          if (readsLeft === 0) afterV11Reads();
        };

        if (readsLeft === 0) {
          afterV11Reads();
        } else {
          for (const storeName of v11Stores) {
            if (!dbInstance.objectStoreNames.contains(storeName)) continue;
            const req = tx.objectStore(storeName).getAll();
            req.onsuccess = (e) => finishV11Read(storeName, e.target.result);
            req.onerror = () => finishV11Read(storeName, []);
          }
        }
      };
      if (event.oldVersion < 1) {
        const addStore = (name, indexSpec, opts = { keyPath: 'driveId' }) => {
          const s = dbInstance.createObjectStore(name, opts);
          (indexSpec || []).forEach(({ key, path, unique }) => s.createIndex(key, path, { unique: !!unique }));
          return s;
        };
        const driveFileIdIndex = [{ key: DRIVE_FILE_ID_INDEX, path: DRIVE_FILE_ID_INDEX, unique: false }];
        addStore(BOOKS_STORE, driveFileIdIndex);
        addStore(NOTES_STORE, driveFileIdIndex);
        addStore(VIDEOS_STORE, driveFileIdIndex);
        addStore(IMAGES_STORE, [{ key: 'noteDriveId', path: 'noteDriveId', unique: false }, ...driveFileIdIndex]);
        addStore(CHANNELS_STORE, [{ key: 'channelId', path: 'channelId', unique: true }, ...driveFileIdIndex]);
        addStore(DESKS_STORE, driveFileIdIndex);
      }
      if (!dbInstance.objectStoreNames.contains(PDF_ANNOTATIONS_STORE)) {
        const s = dbInstance.createObjectStore(PDF_ANNOTATIONS_STORE, { keyPath: 'sidecarKey' });
        s.createIndex('pdfDriveId', 'pdfDriveId', { unique: false });
        s.createIndex('annotationDriveId', 'annotationDriveId', { unique: false });
        s.createIndex('itemDriveId', 'itemDriveId', { unique: false });
      }
      if (!dbInstance.objectStoreNames.contains(DESKS_STORE)) {
        const s = dbInstance.createObjectStore(DESKS_STORE, { keyPath: 'driveId' });
        s.createIndex(DRIVE_FILE_ID_INDEX, DRIVE_FILE_ID_INDEX, { unique: false });
      }

      if (event.oldVersion > 0 && event.oldVersion < 10) {
        const contentStores = [BOOKS_STORE, NOTES_STORE, VIDEOS_STORE, CHANNELS_STORE, DESKS_STORE];
        const snapshot = {};
        let readsPending = contentStores.filter((n) => dbInstance.objectStoreNames.contains(n)).length;
        const noteOldIdToDriveId = new Map();

        const afterReads = () => {
          for (const storeName of contentStores) {
            if (!dbInstance.objectStoreNames.contains(storeName)) continue;
            dbInstance.deleteObjectStore(storeName);
            const s = dbInstance.createObjectStore(storeName, { keyPath: 'driveId' });
            if (storeName === CHANNELS_STORE) {
              s.createIndex('channelId', 'channelId', { unique: true });
            }
            s.createIndex(DRIVE_FILE_ID_INDEX, DRIVE_FILE_ID_INDEX, { unique: false });
            for (const row of snapshot[storeName] || []) {
              const { _oldNumericId, ...toPut } = row;
              if (storeName === DESKS_STORE) {
                s.put({
                  ...toPut,
                  layout: migrateDeskLayoutKeysForV10(row.layout),
                });
              } else {
                s.put(toPut);
                if (storeName === NOTES_STORE && _oldNumericId != null) {
                  noteOldIdToDriveId.set(_oldNumericId, toPut.driveId);
                }
              }
            }
          }

          if (dbInstance.objectStoreNames.contains(IMAGES_STORE)) {
            const imgOs = tx.objectStore(IMAGES_STORE);
            const imgReq = imgOs.getAll();
            imgReq.onsuccess = () => {
              const images = imgReq.result || [];
              dbInstance.deleteObjectStore(IMAGES_STORE);
              const newImg = dbInstance.createObjectStore(IMAGES_STORE, { keyPath: 'driveId' });
              newImg.createIndex('noteDriveId', 'noteDriveId', { unique: false });
              newImg.createIndex(DRIVE_FILE_ID_INDEX, DRIVE_FILE_ID_INDEX, { unique: false });
              for (const img of images) {
                const { id: _i, noteId, ...imgRest } = img;
                const noteDriveId = noteOldIdToDriveId.get(noteId)
                  || (noteId != null ? migrationTempDriveId(NOTES_STORE, noteId) : '');
                const driveId = String(img.driveId || '').trim() || migrationTempDriveId(IMAGES_STORE, img.id);
                newImg.put({ ...imgRest, driveId, noteDriveId });
              }
              migratePdfAnnotationsStore();
            };
          } else {
            migratePdfAnnotationsStore();
          }
        };

        const migratePdfAnnotationsStore = () => {
          if (!dbInstance.objectStoreNames.contains(PDF_ANNOTATIONS_STORE)) {
            if (targetVersion >= 11) runV11Migration();
            return;
          }
          const annOs = tx.objectStore(PDF_ANNOTATIONS_STORE);
          const annReq = annOs.getAll();
          annReq.onsuccess = () => {
            const rows = annReq.result || [];
            dbInstance.deleteObjectStore(PDF_ANNOTATIONS_STORE);
            const newAnn = dbInstance.createObjectStore(PDF_ANNOTATIONS_STORE, { keyPath: 'sidecarKey' });
            newAnn.createIndex('pdfDriveId', 'pdfDriveId', { unique: false });
            newAnn.createIndex('annotationDriveId', 'annotationDriveId', { unique: false });
            newAnn.createIndex('itemDriveId', 'itemDriveId', { unique: false });
            for (const row of rows) {
              const idbStore = row.idbStore || BOOKS_STORE;
              let itemDriveId = row.itemDriveId;
              if (!itemDriveId && row.itemId != null) {
                const mapped = noteOldIdToDriveId.get(row.itemId)
                  ?? snapshot[BOOKS_STORE]?.find((b) => b._oldNumericId === row.itemId)?.driveId
                  ?? snapshot[NOTES_STORE]?.find((n) => n._oldNumericId === row.itemId)?.driveId;
                itemDriveId = mapped || migrationTempDriveId(idbStore, row.itemId);
              }
              const pdfDriveId = String(row.pdfDriveId || '').trim() || itemDriveId;
              const sidecarKey = pdfAnnotationSidecarKey(itemDriveId, idbStore);
              const { itemId: _legacy, ...rest } = row;
              newAnn.put({ ...rest, sidecarKey, itemDriveId, pdfDriveId });
            }
            if (targetVersion >= 11) runV11Migration();
          };
        };

        const finishRead = (storeName, rows) => {
          snapshot[storeName] = (rows || []).map((row) => {
            const migrated = migrateContentRow(storeName, row);
            return { ...migrated, _oldNumericId: row.id };
          });
          readsPending--;
          if (readsPending === 0) afterReads();
        };

        for (const storeName of contentStores) {
          if (!dbInstance.objectStoreNames.contains(storeName)) continue;
          const req = tx.objectStore(storeName).getAll();
          req.onsuccess = (e) => finishRead(storeName, e.target.result);
          req.onerror = () => finishRead(storeName, []);
        }
      }
      // v7: drop shares store, add sharedWith + ownerEmail to content stores
      if (event.oldVersion > 0 && event.oldVersion < 7) {
        if (dbInstance.objectStoreNames.contains('shares')) {
          dbInstance.deleteObjectStore('shares');
        }
        const contentStores = [BOOKS_STORE, NOTES_STORE, VIDEOS_STORE, CHANNELS_STORE, IMAGES_STORE];
        for (const storeName of contentStores) {
          if (!tx.objectStoreNames.contains(storeName)) continue;
          const os = tx.objectStore(storeName);
          const curReq = os.openCursor();
          curReq.onsuccess = (e) => {
            const cursor = e.target.result;
            if (!cursor) return;
            const val = cursor.value;
            let changed = false;
            if (val.sharedWith === undefined) { val.sharedWith = []; changed = true; }
            if (storeName !== IMAGES_STORE && val.ownerEmail === undefined) { val.ownerEmail = ''; changed = true; }
            if (changed) cursor.update(val);
            cursor.continue();
          };
        }
      }

      // v11: v10→v11 only (v9→v11 chains through v10's migratePdfAnnotationsStore completion).
      if (event.oldVersion >= 10 && event.oldVersion < 11) {
        runV11Migration();
      }

      tx.onerror = (e) => {
        console.error('[InfoDepo] IndexedDB upgrade transaction error:', e.target?.error);
      };
      tx.onabort = (e) => {
        console.error('[InfoDepo] IndexedDB upgrade transaction aborted:', e.target?.error);
      };
    };
  }, []);

  useEffect(() => { initDB(); }, [initDB]);

  const loadItems = useCallback((caller = 'unknown') => {
    console.log('[InfoDepo] loadItems called by:', caller);
    if (!db) return;
    let tx;
    try {
      tx = db.transaction([BOOKS_STORE, NOTES_STORE, VIDEOS_STORE, IMAGES_STORE], 'readonly');
    } catch (err) {
      console.error('IndexedDB transaction failed (missing store or closed DB):', err);
      setItems([]);
      return;
    }
    let books = [];
    let notes = [];
    let videos = [];
    let images = [];
    let remaining = 4;

    const tryCombine = () => {
      remaining--;
      if (remaining > 0) return;
      const withTags = (r, store) => ({
        ...r,
        idbStore: store,
        tags: Array.isArray(r.tags) ? r.tags : [],
      });
      const merged = [
        ...books.map((r) => withTags(r, BOOKS_STORE)),
        ...notes.map((r) => withTags(r, NOTES_STORE)),
        ...videos.map((r) => withTags(r, VIDEOS_STORE)),
        ...images.map((r) => withTags(r, IMAGES_STORE)),
      ].sort((a, b) => modifiedTimeSortKey(b) - modifiedTimeSortKey(a));
      if (import.meta.env.DEV) {
        console.info(
          `[InfoDepo] ${location.origin} — DB rows: books=${books.length} notes=${notes.length} videos=${videos.length} images=${images.length} → library UI: ${merged.length}`
        );
      }
      setItems(merged);
    };

    const booksReq = tx.objectStore(BOOKS_STORE).getAll();
    booksReq.onsuccess  = (e) => { books  = e.target.result; tryCombine(); };
    booksReq.onerror    = (e) => { console.error('Error loading books:', e.target.error); tryCombine(); };

    const notesReq = tx.objectStore(NOTES_STORE).getAll();
    notesReq.onsuccess  = (e) => { notes  = e.target.result; tryCombine(); };
    notesReq.onerror    = (e) => { console.error('Error loading notes:', e.target.error); tryCombine(); };

    const videosReq = tx.objectStore(VIDEOS_STORE).getAll();
    videosReq.onsuccess = (e) => { videos = e.target.result; tryCombine(); };
    videosReq.onerror   = (e) => { console.error('Error loading videos:', e.target.error); tryCombine(); };

    const imagesReq = tx.objectStore(IMAGES_STORE).getAll();
    imagesReq.onsuccess = (e) => { images = e.target.result; tryCombine(); };
    imagesReq.onerror   = (e) => { console.error('Error loading images:', e.target.error); tryCombine(); };
  }, [db]);

  const loadChannels = useCallback((caller = 'unknown') => {
    console.log('[InfoDepo] loadChannels called by:', caller);
    if (!db) return;
    let tx;
    try { tx = db.transaction(CHANNELS_STORE, 'readonly'); }
    catch { setChannels([]); return; }
    const req = tx.objectStore(CHANNELS_STORE).getAll();
    req.onsuccess = (e) => setChannels(
      e.target.result
        .map((r) => ({ ...r, tags: Array.isArray(r.tags) ? r.tags : [] }))
        .sort((a, b) => modifiedTimeSortKey(b) - modifiedTimeSortKey(a))
    );
    req.onerror = () => setChannels([]);
  }, [db]);

  const loadDesks = useCallback((caller = 'unknown') => {
    console.log('[InfoDepo] loadDesks called by:', caller);
    if (!db) return;
    let tx;
    try { tx = db.transaction(DESKS_STORE, 'readonly'); }
    catch { setDesks([]); return; }
    const req = tx.objectStore(DESKS_STORE).getAll();
    req.onsuccess = (e) => setDesks(
      (e.target.result || []).sort((a, b) => modifiedTimeSortKey(b) - modifiedTimeSortKey(a))
    );
    req.onerror = () => setDesks([]);
  }, [db]);

  /** Load all stores concurrently and apply setters in one React batch → single render. */
  const loadAll = useCallback(() => {
    if (!db) return;
    const readStore = (storeName) =>
      new Promise((resolve) => {
        let tx;
        try { tx = db.transaction(storeName, 'readonly'); } catch { resolve([]); return; }
        const req = tx.objectStore(storeName).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror  = () => resolve([]);
      });
    Promise.all([
      readStore(BOOKS_STORE),
      readStore(NOTES_STORE),
      readStore(VIDEOS_STORE),
      readStore(CHANNELS_STORE),
      readStore(DESKS_STORE),
      readStore(IMAGES_STORE),
    ]).then(([books, notes, videos, chans, desksRows, images]) => {
      const withTags = (r, store) => ({ ...r, idbStore: store, tags: Array.isArray(r.tags) ? r.tags : [] });
      const merged = [
        ...books.map((r) => withTags(r, BOOKS_STORE)),
        ...notes.map((r) => withTags(r, NOTES_STORE)),
        ...videos.map((r) => withTags(r, VIDEOS_STORE)),
        ...(images || []).map((r) => withTags(r, IMAGES_STORE)),
      ].sort((a, b) => modifiedTimeSortKey(b) - modifiedTimeSortKey(a));
      const sortedChans = chans
        .map((r) => ({ ...r, tags: Array.isArray(r.tags) ? r.tags : [] }))
        .sort((a, b) => modifiedTimeSortKey(b) - modifiedTimeSortKey(a));
      const sortedDesks = (desksRows || [])
        .sort((a, b) => modifiedTimeSortKey(b) - modifiedTimeSortKey(a));
      setItems(merged);
      setChannels(sortedChans);
      setDesks(sortedDesks);
      setDataReady(true);
    });
  }, [db]);


  useEffect(() => {
    if (isInitialized) loadAll();
  }, [isInitialized, loadAll]);

  /** Merged books + notes + videos + images for Drive share ACL resolution (same shape as Library `items`). */
  const getMergedLibraryItems = useCallback(() => {
    if (!db) return Promise.resolve([]);
    return new Promise((resolve) => {
      let tx;
      try {
        tx = db.transaction([BOOKS_STORE, NOTES_STORE, VIDEOS_STORE, IMAGES_STORE], 'readonly');
      } catch {
        resolve([]);
        return;
      }
      let books = [];
      let notes = [];
      let videos = [];
      let images = [];
      let remaining = 4;
      const finish = () => {
        remaining--;
        if (remaining > 0) return;
        const withTags = (r, store) => ({
          ...r,
          idbStore: store,
          tags: Array.isArray(r.tags) ? r.tags : [],
        });
        const merged = [
          ...books.map((r) => withTags(r, BOOKS_STORE)),
          ...notes.map((r) => withTags(r, NOTES_STORE)),
          ...videos.map((r) => withTags(r, VIDEOS_STORE)),
          ...images.map((r) => withTags(r, IMAGES_STORE)),
        ].sort((a, b) => modifiedTimeSortKey(b) - modifiedTimeSortKey(a));
        resolve(merged);
      };
      const bq = tx.objectStore(BOOKS_STORE).getAll();
      bq.onsuccess = (e) => { books = e.target.result; finish(); };
      bq.onerror = () => finish();
      const nq = tx.objectStore(NOTES_STORE).getAll();
      nq.onsuccess = (e) => { notes = e.target.result; finish(); };
      nq.onerror = () => finish();
      const vq = tx.objectStore(VIDEOS_STORE).getAll();
      vq.onsuccess = (e) => { videos = e.target.result; finish(); };
      vq.onerror = () => finish();
      const iq = tx.objectStore(IMAGES_STORE).getAll();
      iq.onsuccess = (e) => { images = e.target.result; finish(); };
      iq.onerror = () => finish();
    });
  }, [db]);


  const addItem = useCallback(async (name, type, data, ownerEmail = '') => {
    if (!db) { console.error('Database not initialized'); return Promise.reject(new Error('Database not initialized')); }
    const mime = typeof type === 'string' ? type.trim() : type;
    const size = blobLikeSize(data);
    const store = storeForNewItem(name, mime);
    if (store === VIDEOS_STORE && size === 0) {
      return Promise.reject(new Error('YouTube entry has no data to save.'));
    }
    let storedType = mime;
    const lowerName = (name || '').toLowerCase();
    if (store === NOTES_STORE && !isNoteType(mime)) {
      storedType = 'text/markdown';
    } else if (store === VIDEOS_STORE && !isYoutubeType(mime) && lowerName.endsWith('.youtube')) {
      storedType = 'application/x-youtube';
    }
    return new Promise((resolve, reject) => {
      let tx;
      try {
        tx = db.transaction(store, 'readwrite');
      } catch (err) {
        console.error('addItem: transaction failed:', store, err);
        reject(err);
        return;
      }
      const now = new Date();
      const driveId = makeTempDriveId(store);
      const record = {
        driveId,
        name, type: storedType, data, size,
        modifiedTime: now,
        localModifiedAt: now,
        lastVisitedAt: now,
        metaDirtyAt: null,
        tags: [],
        sharedWith: [],
        ownerEmail: String(ownerEmail || '').trim().toLowerCase(),
      };
      const putRequest = tx.objectStore(store).put(record);
      putRequest.onsuccess = () => { loadItems('addItem'); resolve(driveId); };
      putRequest.onerror   = (e) => { console.error('Error adding item:', store, e.target.error); reject(e.target.error); };
    });
  }, [db, loadItems]);

  const updateItem = useCallback((driveId, content, type) => {
    if (!db) return Promise.reject(new Error('Database not initialized'));
    const mime = type != null && String(type).trim() !== '' ? String(type).trim() : 'text/markdown';
    const preferred  = storeForType(mime);
    const secondary  = preferred === NOTES_STORE ? BOOKS_STORE : NOTES_STORE;
    const size       = blobLikeSize(content);

    const tryStore = (store, allowFallback) =>
      new Promise((resolve, reject) => {
        let tx;
        try { tx = db.transaction(store, 'readwrite'); } catch (err) { reject(err); return; }
        const os = tx.objectStore(store);
        const getRequest = os.get(driveId);
        getRequest.onsuccess = () => {
          const existing = getRequest.result;
          if (!existing) {
            if (allowFallback) { tryStore(secondary, false).then(resolve).catch(reject); }
            else               { reject(new Error('Item not found')); }
            return;
          }
          const nextType = store === NOTES_STORE && !isNoteType(existing.type) ? 'text/markdown' : existing.type;
          // Do NOT update modifiedTime here — it tracks the last known Drive revision.
          // localModifiedAt marks local edits for backup upload (local newer than Drive).
          const putRequest = os.put({
            ...existing,
            type: nextType,
            data: content,
            size,
            localModifiedAt: editTime(existing),
            tags: Array.isArray(existing.tags) ? existing.tags : [],
          });
          putRequest.onsuccess = () => { loadItems('updateItem'); resolve(); };
          putRequest.onerror   = () => reject(putRequest.error);
        };
        getRequest.onerror = () => reject(getRequest.error);
      });

    return tryStore(preferred, true);
  }, [db, loadItems]);

  // Store image inside the parent note's `assets` array instead of a separate images record.
  const addImage = useCallback((noteDriveId, name, data, type) => {
    if (!db) return Promise.reject(new Error('Database not initialized'));
    return new Promise((resolve, reject) => {
      const tx = db.transaction(NOTES_STORE, 'readwrite');
      const os = tx.objectStore(NOTES_STORE);
      const req = os.get(noteDriveId);
      req.onsuccess = () => {
        const note = req.result;
        if (!note) { reject(new Error('Note not found')); return; }
        const assets = Array.isArray(note.assets) ? [...note.assets] : [];
        const idx = assets.findIndex(a => a.name === name);
        const asset = { name, data, type, driveId: makeTempDriveId('note-asset') };
        if (idx >= 0) assets[idx] = asset; else assets.push(asset);
        const putReq = os.put({ ...note, assets, localModifiedAt: editTime(note) });
        putReq.onsuccess = (e) => resolve(e.target.result);
        putReq.onerror   = (e) => reject(e.target.error);
      };
      req.onerror = (e) => reject(e.target.error);
    });
  }, [db]);

  const setNoteCoverImage = useCallback((noteDriveId, file, storeName) => {
    if (!db) return Promise.reject(new Error('Database not initialized'));
    if (!file) return Promise.reject(new Error('No image selected'));
    if (!String(file.type || '').toLowerCase().startsWith('image/')) {
      return Promise.reject(new Error('Please choose an image file.'));
    }
    const store = storeName || NOTES_STORE;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      const os = tx.objectStore(store);
      const req = os.get(noteDriveId);
      req.onsuccess = () => {
        const note = req.result;
        if (!note) {
          reject(new Error('Note not found'));
          return;
        }
        const coverImage = {
          name: String(file.name || 'cover-image'),
          type: String(file.type || 'image/*'),
          data: file,
        };
        const putReq = os.put({
          ...note,
          coverImage,
          // The cover is its own Drive file: the item's content is unchanged, so it is not marked dirty.
          coverImageDriveId: null,
          pendingCoverDriveId: undefined,
          replacedCoverDriveId: note.coverImageDriveId || note.replacedCoverDriveId,
        });
        putReq.onsuccess = () => {
          if (store === DESKS_STORE) loadDesks('setNoteCoverImage');
          else loadItems('setNoteCoverImage');
          resolve();
        };
        putReq.onerror = (e) => reject(e.target.error);
      };
      req.onerror = (e) => reject(e.target.error);
    });
  }, [db, loadItems, loadDesks]);

  // Read assets from note.assets; fall back to legacy images store for old records.
  const getImagesForNote = useCallback((noteDriveId) => {
    if (!db) return Promise.resolve([]);
    return new Promise((resolve) => {
      let noteAssets = [];
      let legacyAssets = [];
      let pending = 2;
      const finish = () => {
        pending--;
        if (pending > 0) return;
        // Merge: note.assets takes precedence; legacy entries not already present by name are appended.
        const names = new Set(noteAssets.map(a => a.name));
        resolve([...noteAssets, ...legacyAssets.filter(a => !names.has(a.name))]);
      };
      const noteTx = db.transaction(NOTES_STORE, 'readonly');
      const noteReq = noteTx.objectStore(NOTES_STORE).get(noteDriveId);
      noteReq.onsuccess = (e) => { noteAssets = Array.isArray(e.target.result?.assets) ? e.target.result.assets : []; finish(); };
      noteReq.onerror   = () => finish();
      const imgTx = db.transaction(IMAGES_STORE, 'readonly');
      let imgReq;
      try {
        imgReq = imgTx.objectStore(IMAGES_STORE).index('noteDriveId').getAll(IDBKeyRange.only(noteDriveId));
      } catch {
        try {
          imgReq = imgTx.objectStore(IMAGES_STORE).index('noteId').getAll(IDBKeyRange.only(noteDriveId));
        } catch {
          finish();
          return;
        }
      }
      imgReq.onsuccess = (e) => { legacyAssets = e.target.result || []; finish(); };
      imgReq.onerror   = () => finish();
    });
  }, [db]);




  // Update or insert an asset inside the parent note's assets array.
  const upsertDriveImage = useCallback(async (driveFile, blob, noteDriveId) => {
    if (!db) return Promise.reject(new Error('Database not initialized'));
    if (!blob) return Promise.resolve('skipped');
    if (!noteDriveId) return Promise.resolve('skipped');

    return new Promise((resolve, reject) => {
      const tx = db.transaction(NOTES_STORE, 'readwrite');
      const os = tx.objectStore(NOTES_STORE);
      const req = os.get(noteDriveId);
      req.onsuccess = () => {
        const note = req.result;
        if (!note) { resolve('skipped'); return; }
        const assets = Array.isArray(note.assets) ? [...note.assets] : [];
        const idx = assets.findIndex(a => a.driveId === driveFile.driveId || a.name === driveFile.name);
        const driveModifiedTime = driveFile?.modifiedTime ? new Date(driveFile.modifiedTime) : undefined;
        const updated = {
          name: driveFile.name,
          data: blob,
          type: driveFile.mimeType,
          driveId: driveFile.driveId,
          ...(driveModifiedTime ? { modifiedTime: driveModifiedTime, localModifiedAt: driveModifiedTime } : {}),
        };
        const action = idx >= 0 ? 'updated' : 'added';
        if (idx >= 0) assets[idx] = updated; else assets.push(updated);
        const putReq = os.put({ ...note, assets });
        putReq.onsuccess = () => resolve(action);
        putReq.onerror   = (e) => reject(e.target.error);
      };
      req.onerror = (e) => reject(e.target.error);
    });
  }, [db]);

  /** Persist the Drive folder ID and per-asset Drive file IDs back onto the note record. */
  const setNoteFolderData = useCallback((noteDriveId, folderId, assetDriveIds, { silent = false } = {}) => {
    if (!db) return Promise.reject(new Error('Database not initialized'));
    return new Promise((resolve, reject) => {
      const tx = db.transaction(NOTES_STORE, 'readwrite');
      const os = tx.objectStore(NOTES_STORE);
      const req = os.get(noteDriveId);
      req.onsuccess = () => {
        const note = req.result;
        if (!note) { resolve(); return; }
        const assets = Array.isArray(note.assets) ? note.assets.map(a => {
          const match = (assetDriveIds || []).find(ad => ad.name === a.name);
          return match ? { ...a, driveId: match.driveId, ...(match.modifiedTime ? { modifiedTime: match.modifiedTime } : {}) } : a;
        }) : [];
        const putReq = os.put({ ...note, driveFolderId: folderId, assets });
        putReq.onsuccess = () => { if (!silent) loadItems('setNoteFolderData'); resolve(); };
        putReq.onerror   = () => reject(putReq.error);
      };
      req.onerror = () => reject(req.error);
    });
  }, [db, loadItems]);


  const deleteImagesForNote = useCallback((noteDriveId) => {
    if (!db) return Promise.resolve();
    // Clear legacy images store records for this note.
    const clearLegacy = () => new Promise((resolve, reject) => {
      const tx = db.transaction(IMAGES_STORE, 'readwrite');
      let request;
      try {
        request = tx.objectStore(IMAGES_STORE).index('noteDriveId').openCursor(IDBKeyRange.only(noteDriveId));
      } catch {
        try {
          request = tx.objectStore(IMAGES_STORE).index('noteId').openCursor(IDBKeyRange.only(noteDriveId));
        } catch {
          resolve();
          return;
        }
      }
      request.onsuccess = (event) => {
        const cursor = event.target.result;
        if (cursor) { cursor.delete(); cursor.continue(); } else resolve();
      };
      request.onerror = (e) => reject(e.target.error);
    });
    // assets embedded in the note record are removed when the note itself is deleted — no extra step needed.
    return clearLegacy();
  }, [db]);

  const deleteItem = useCallback((driveId, type) => {
    if (!db) return Promise.resolve();
    const store = storeForType(type);
    const isPdf = String(type || '').trim() === 'application/pdf';
    return deleteImagesForNote(driveId).then(() => new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      const deleteRequest = tx.objectStore(store).delete(driveId);
      deleteRequest.onsuccess = () => {
        loadItems('deleteItem');
        if (isPdf) {
          try {
            const tx2 = db.transaction(PDF_ANNOTATIONS_STORE, 'readwrite');
            tx2.objectStore(PDF_ANNOTATIONS_STORE).delete(pdfAnnotationSidecarKey(driveId, store));
          } catch {
            /* store may not exist on very old DB */
          }
        }
        resolve();
      };
      deleteRequest.onerror   = (e) => { console.error('Error deleting item:', e.target.error); reject(e.target.error); };
    }));
  }, [db, loadItems, deleteImagesForNote]);

  const clearAll = useCallback(() => {
    if (!db) return;
    clearSyncCursors(); // an empty library must list the whole Drive folder again
    // Close the active connection so the delete request isn't blocked.
    db.close();
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => window.location.reload();
    req.onerror   = (e) => console.error('Error deleting database:', e.target.error);
    req.onblocked = () => console.warn('[InfoDepo] deleteDatabase blocked — close other tabs and reload.');
  }, [db]);

  /**
   * Set Google Drive file id on a record.
   * When the record has a temp local driveId (local:…), promotes it: deletes the old
   * record and inserts a new one keyed by the Drive file id. Desk layout keys,
   * connections, and PDF annotation sidecars are re-keyed to match.
   * Returns { promoted, oldDriveId, newDriveId } so callers can update view state.
   */
  const setItemDriveId = useCallback((localDriveId, storeName, driveFileId, syncMeta = null) => {
    if (!db) return Promise.reject(new Error('Database not initialized'));
    const silent = syncMeta?.silent ?? false;
    const trimmedLocal = String(localDriveId || '').trim();
    const trimmedFileId = String(driveFileId || '').trim();
    if (!trimmedLocal) return Promise.reject(new Error('Record driveId required'));
    if (!trimmedFileId) return Promise.reject(new Error('Google Drive file id required'));

    const mt = syncMeta?.modifiedTime != null ? new Date(syncMeta.modifiedTime) : undefined;
    const shouldPromote = isTempDriveId(trimmedLocal) && trimmedFileId !== trimmedLocal;

    const patchDesks = (oldKey, newKey) => new Promise((resolve) => {
      let tx2;
      try { tx2 = db.transaction(DESKS_STORE, 'readwrite'); } catch { resolve(false); return; }
      const dos = tx2.objectStore(DESKS_STORE);
      const ga = dos.getAll();
      ga.onsuccess = () => {
        const rows = ga.result || [];
        const toPut = [];
        for (const desk of rows) {
          const layout = desk.layout && typeof desk.layout === 'object' ? { ...desk.layout } : {};
          const conns = Array.isArray(desk.connections) ? desk.connections : [];
          let changed = false;

          if (oldKey in layout) {
            const pos = normalizeLayoutPos(layout[oldKey], trimmedFileId);
            if (newKey !== oldKey) {
              delete layout[oldKey];
              layout[newKey] = pos;
            } else {
              layout[oldKey] = pos;
            }
            changed = true;
          }

          const newConns = conns.map((c) => {
            const from = c.fromKey === oldKey ? newKey : c.fromKey;
            const to = c.toKey === oldKey ? newKey : c.toKey;
            if (from !== c.fromKey || to !== c.toKey) {
              changed = true;
              return { ...c, fromKey: from, toKey: to };
            }
            return c;
          });

          if (!changed) continue;
          // A new key is a content change other devices need; adding a file id to an entry is not.
          const rekeyed = newKey !== oldKey ? { dirty: true, rev: (desk.rev || 0) + 1, localModifiedAt: editTime(desk) } : {};
          toPut.push({ ...desk, layout, connections: newConns, ...rekeyed });
        }
        if (!toPut.length) { resolve(false); return; }
        let left = toPut.length;
        toPut.forEach((row) => {
          const pr = dos.put(row);
          pr.onsuccess = () => { left -= 1; if (left === 0) resolve(true); };
          pr.onerror = () => { left -= 1; if (left === 0) resolve(true); };
        });
      };
      ga.onerror = () => resolve(false);
    });

    const rekeyPdfAnnotation = (oldDriveId, newDriveId, idbStore) => new Promise((resolve) => {
      const oldSk = pdfAnnotationSidecarKey(oldDriveId, idbStore);
      const newSk = pdfAnnotationSidecarKey(newDriveId, idbStore);
      if (oldSk === newSk) { resolve(); return; }
      let tx3;
      try { tx3 = db.transaction(PDF_ANNOTATIONS_STORE, 'readwrite'); } catch { resolve(); return; }
      const os3 = tx3.objectStore(PDF_ANNOTATIONS_STORE);
      const gr = os3.get(oldSk);
      gr.onsuccess = () => {
        if (!gr.result) { resolve(); return; }
        const updated = { ...gr.result, sidecarKey: newSk, itemDriveId: newDriveId };
        os3.delete(oldSk);
        const pr = os3.put(updated);
        pr.onsuccess = () => resolve();
        pr.onerror = () => resolve();
      };
      gr.onerror = () => resolve();
    });

    const notify = (actualStore, patchedDesks) => {
      if (patchedDesks) {
        if (!silent) loadAll('setItemDriveId/desksPatch');
        else loadDesks('setItemDriveId/desksPatch');
      } else if (!silent) {
        if (actualStore === CHANNELS_STORE) loadChannels('setItemDriveId');
        else if (actualStore === DESKS_STORE) loadDesks('setItemDriveId');
        else loadItems('setItemDriveId');
      }
    };

    const candidates = storeCandidatesForSetDriveId(storeName);

    return getRecordByDriveId(db, trimmedLocal, candidates)
      .then((found) => {
        if (!found) return Promise.reject(new Error('Record not found'));
        const actualStore = found.store;

        const oldLayoutKey = deskLayoutKey(trimmedLocal);
        const newDriveId = shouldPromote ? trimmedFileId : trimmedLocal;
        const newLayoutKey = deskLayoutKey(newDriveId);

        const uploadedAt = syncMeta?.uploadedLocalModifiedAt;
        const link = (row) => {
          if (!row) throw new Error('Record not found');
          // Edited while the upload was running: Drive has the older text, so stay dirty.
          const editedSince = mt && uploadedAt !== undefined && (timeMs(row.localModifiedAt) ?? 0) > (timeMs(uploadedAt) ?? 0);
          return {
            ...row,
            driveId: newDriveId,
            driveFileId: trimmedFileId,
            ...(mt ? { modifiedTime: mt, localModifiedAt: editedSince ? new Date(Math.max(timeMs(row.localModifiedAt), mt.getTime() + 1)) : mt } : {}),
            pendingDriveFileId: undefined,
            driveMissing: undefined,
          };
        };
        const writeRecord = async () => {
          if (shouldPromote && (await getRecordByDriveId(db, newDriveId, [actualStore]))) {
            throw new Error(`Another record is already linked to Drive file ${newDriveId}`);
          }
          await updateRow(db, actualStore, trimmedLocal, link);
        };

        return writeRecord()
          .then(() => patchDesks(oldLayoutKey, newLayoutKey))
          .then((patchedDesks) => {
            const afterPdf = shouldPromote
              ? rekeyPdfAnnotation(trimmedLocal, newDriveId, actualStore)
              : Promise.resolve();
            return afterPdf.then(() => {
              notify(actualStore, patchedDesks);
              return { promoted: shouldPromote, oldDriveId: trimmedLocal, newDriveId };
            });
          });
      });
  }, [db, loadAll, loadItems, loadChannels, loadDesks]);

  // --- Drive sync operations (books + notes stores) ---






  // assets (optional): array of { name, data, type, driveId } to embed in the note record.
  // driveFile may carry driveFolderId for note bundles synced from Drive subfolders.
  const getBookByDriveFileId = useCallback(async (driveFileId) => {
    const found = await findByGoogleId(db, driveFileId, LIBRARY_ITEM_STORES);
    return found?.record;
  }, [db]);

  /**
   * Store a file pulled from Drive. Rows are matched by Google file id only: two files with the
   * same name are two items. `blob` null means metadata only (downloaded when opened).
   */
  const upsertDriveBook = useCallback(async (driveFile, blob, assets, { silent = false } = {}) => {
    if (!db) throw new Error('Database not initialized');
    const googleId = String(driveFile.driveId || '').trim();
    if (!googleId || driveFile.name === '_infodepo_index.json') return 'skipped';
    const found = await findByGoogleId(db, googleId, LIBRARY_ITEM_STORES);
    const mt = driveFile.modifiedTime ? new Date(driveFile.modifiedTime) : new Date();
    const fromDrive = {
      driveFileId: googleId,
      driveMissing: undefined,
      ...(Array.isArray(driveFile.sharedWith) ? { sharedWith: normalizeEmails(driveFile.sharedWith) } : {}),
      ...(driveFile.ownerEmail ? { ownerEmail: driveFile.ownerEmail } : {}),
      ...(driveFile.driveFolderId ? { driveFolderId: driveFile.driveFolderId } : {}),
      ...(Array.isArray(assets) ? { assets } : {}),
    };
    let action = 'updated';
    if (found) {
      const stored = await updateRow(db, found.store, found.record.driveId, (row) => {
        if (!row) return null;
        if (isContentDirty(row) && timeMs(row.localModifiedAt) > mt.getTime()) return null; // edited here since
        if (row.metaDirtyAt) delete fromDrive.sharedWith;
        const contentChanged = mt.getTime() > (timeMs(row.modifiedTime) ?? 0);
        // Without a new blob an older copy must not be kept as if it were current.
        const data = blob ?? (contentChanged ? null : row.data ?? null);
        return {
          ...row, ...fromDrive,
          name: driveFile.name || row.name,
          modifiedTime: mt, localModifiedAt: mt,
          data, size: data?.size ?? (driveFile.size || row.size || 0),
        };
      });
      if (!stored) action = 'skipped';
    } else {
      action = 'added';
      await updateRow(db, storeForType(driveFile.mimeType), googleId, () => ({
        name: driveFile.name, type: driveFile.mimeType,
        data: blob ?? null, size: blob?.size ?? (driveFile.size || 0),
        driveId: googleId,
        modifiedTime: mt, localModifiedAt: mt,
        metaDirtyAt: null,
        sharedWith: [], ownerEmail: '',
        ...fromDrive,
        tags: normalizeTagsList(driveFile.tags),
      }));
    }
    if (!silent && action !== 'skipped') loadItems(`upsertDriveBook/${action}`);
    return action;
  }, [db, loadItems]);

  const updateBookBlob = useCallback(async (driveId, blob, storeName) => {
    if (!db) return Promise.reject(new Error('Database not initialized'));
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      const os = tx.objectStore(storeName);
      const getReq = os.get(driveId);
      getReq.onsuccess = () => {
        const record = getReq.result;
        if (!record) { reject(new Error('Record not found')); return; }
        const putReq = os.put({ ...record, data: blob, size: blob.size });
        putReq.onsuccess = () => { loadItems('updateBookBlob'); resolve(); };
        putReq.onerror = (e) => reject(e.target.error);
      };
      getReq.onerror = (e) => reject(e.target.error);
    });
  }, [db, loadItems]);

  // --- Channel operations ---

  const addChannel = useCallback((record) => {
    if (!db) return Promise.reject(new Error('Database not initialized'));
    return new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(CHANNELS_STORE, 'readwrite'); } catch (err) { reject(err); return; }
      const os = tx.objectStore(CHANNELS_STORE);
      const now = new Date();
      const normalizedTags = normalizeTagsList(record.tags);
      const existingByChannelReq = os.index('channelId').get(record.channelId);

      const normOwner = String(record.ownerEmail || '').trim().toLowerCase();
      existingByChannelReq.onsuccess = () => {
        const existing = existingByChannelReq.result;
        if (existing) {
          const putReq = os.put({
            ...existing,
            ...record,
            tags: normalizedTags.length ? normalizedTags : (Array.isArray(existing.tags) ? existing.tags : []),
            // Preserve existing Drive linkage when re-importing the same channel locally.
            driveId: existing.driveId || makeTempDriveId(CHANNELS_STORE),
            modifiedTime: now,
            localModifiedAt: now,
            sharedWith: Array.isArray(existing.sharedWith) ? existing.sharedWith : [],
            ownerEmail: normOwner || existing.ownerEmail || '',
          });
          putReq.onsuccess = () => { loadChannels('addChannel/updated'); resolve(existing.driveId); };
          putReq.onerror = (e) => reject(e.target.error);
          return;
        }

        const driveId = makeTempDriveId(CHANNELS_STORE);
        const putReq = os.put({
          ...record,
          tags: normalizedTags,
          driveId,
          modifiedTime: now,
          localModifiedAt: now,
          sharedWith: Array.isArray(record.sharedWith) ? record.sharedWith : [],
          ownerEmail: normOwner,
        });
        putReq.onsuccess = () => { loadChannels('addChannel/added'); resolve(driveId); };
        putReq.onerror = (e) => reject(e.target.error);
      };
      existingByChannelReq.onerror = (e) => reject(e.target.error);
    });
  }, [db, loadChannels]);

  const deleteChannel = useCallback((driveId) => {
    if (!db) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CHANNELS_STORE, 'readwrite');
      const req = tx.objectStore(CHANNELS_STORE).delete(driveId);
      req.onsuccess = () => {
        loadChannels('deleteChannel');
        resolve();
      };
      req.onerror = (e) => reject(e.target.error);
    });
  }, [db, loadChannels]);

  const updateChannel = useCallback((driveId, data) => {
    if (!db) return Promise.reject(new Error('Database not initialized'));
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CHANNELS_STORE, 'readwrite');
      const os = tx.objectStore(CHANNELS_STORE);
      const getReq = os.get(driveId);
      getReq.onsuccess = () => {
        const existing = getReq.result;
        if (!existing) { reject(new Error('Channel not found')); return; }
        const putReq = os.put({ ...existing, ...data, localModifiedAt: editTime(existing) });
        putReq.onsuccess = () => { loadChannels('updateChannel'); resolve(); };
        putReq.onerror = (e) => reject(e.target.error);
      };
      getReq.onerror = (e) => reject(e.target.error);
    });
  }, [db, loadChannels]);


  const getChannelByDriveFileId = useCallback(async (driveFileId) => {
    const found = await getRecordByDriveFileId(db, driveFileId, [CHANNELS_STORE]);
    return found?.record;
  }, [db]);

  const upsertDriveChannel = useCallback(async (driveFile, channelData, { silent = false } = {}) => {
    if (!db) return Promise.reject(new Error('Database not initialized'));
    const googleId = String(driveFile.driveId || '').trim();
    channelData = stripLocalFields(channelData);
    let existing = googleId ? await getChannelByDriveFileId(googleId) : undefined;
    if (!existing) {
      // fall back to matching by channelId
      existing = await new Promise((resolve, reject) => {
        const tx = db.transaction(CHANNELS_STORE, 'readonly');
        const req = tx.objectStore(CHANNELS_STORE).index('channelId').get(channelData.channelId);
        req.onsuccess = (e) => resolve(e.target.result);
        req.onerror = (e) => reject(e.target.error);
      });
    }
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CHANNELS_STORE, 'readwrite');
      const os = tx.objectStore(CHANNELS_STORE);
      if (existing) {
        // A local row not yet on Drive that matches by channelId adopts the Drive copy.
        const driveIsNewer = !googleIdOf(existing) || !existing.modifiedTime ||
          new Date(driveFile.modifiedTime) > new Date(existing.modifiedTime);
        const nextSharedWith = Array.isArray(channelData.sharedWith)
          ? [...new Set(channelData.sharedWith.map((e) => String(e || '').trim().toLowerCase()).filter(Boolean))].sort()
          : null;
        const currentSharedWith = Array.isArray(existing.sharedWith)
          ? [...new Set(existing.sharedWith.map((e) => String(e || '').trim().toLowerCase()).filter(Boolean))].sort()
          : [];
        const sharedWithChanged = nextSharedWith
          ? (nextSharedWith.length !== currentSharedWith.length ||
            nextSharedWith.some((email, idx) => email !== currentSharedWith[idx]))
          : false;
        const ownerEmailChanged = !!(driveFile.ownerEmail && driveFile.ownerEmail !== existing.ownerEmail);
        if (!driveIsNewer && !sharedWithChanged && !ownerEmailChanged) { resolve('skipped'); return; }
        const mtCh = new Date(driveFile.modifiedTime);
        const updatedCh = {
          ...existing,
          ...channelData,
          tags: Array.isArray(channelData.tags)
            ? normalizeTagsList(channelData.tags)
            : (Array.isArray(existing.tags) ? existing.tags : []),
          driveFileId: googleId || existing.driveFileId,
          driveMissing: undefined,
          metaDirtyAt: existing.metaDirtyAt ?? null,
          modifiedTime: driveIsNewer ? mtCh : existing.modifiedTime,
          localModifiedAt: driveIsNewer ? mtCh : existing.localModifiedAt,
          ...(driveFile.ownerEmail ? { ownerEmail: driveFile.ownerEmail } : {}),
          sharedWith: nextSharedWith ?? (Array.isArray(existing.sharedWith) ? existing.sharedWith : []),
        };
        const putReq = os.put(updatedCh);
        putReq.onsuccess = () => { if (!silent) loadChannels('upsertDriveChannel/updated'); resolve('updated'); };
        putReq.onerror = (e) => reject(e.target.error);
      } else {
        const mtAdd = new Date(driveFile.modifiedTime);
        const nextSharedWith = Array.isArray(channelData.sharedWith)
          ? channelData.sharedWith.map((e) => String(e || '').trim().toLowerCase()).filter(Boolean)
          : [];
        const putReq = os.put({
          ...channelData,
          tags: normalizeTagsList(channelData.tags),
          driveId: googleId || makeTempDriveId(CHANNELS_STORE),
          driveFileId: googleId || undefined,
          modifiedTime: mtAdd,
          localModifiedAt: mtAdd,
          metaDirtyAt: null,
          sharedWith: nextSharedWith,
        });
        putReq.onsuccess = () => { if (!silent) loadChannels('upsertDriveChannel/added'); resolve('added'); };
        putReq.onerror = (e) => reject(e.target.error);
      }
    });
  }, [db, loadChannels, getChannelByDriveFileId]);


  // --- Desk operations ---

  const addDesk = useCallback((name, ownerEmail = '') => {
    if (!db) return Promise.reject(new Error('Database not initialized'));
    return new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(DESKS_STORE, 'readwrite'); } catch (err) { reject(err); return; }
      const now = new Date();
      const driveId = makeTempDriveId(DESKS_STORE);
      const record = { driveId, name, layout: {}, connections: [], modifiedTime: now, localModifiedAt: now, tags: [], sharedWith: [], ownerEmail: String(ownerEmail || '').trim().toLowerCase() };
      const req = tx.objectStore(DESKS_STORE).put(record);
      req.onsuccess = () => { loadDesks('addDesk'); resolve(driveId); };
      req.onerror = (e) => reject(e.target.error);
    });
  }, [db, loadDesks]);

  const deleteDesk = useCallback((driveId) => {
    if (!db) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(DESKS_STORE, 'readwrite');
      const req = tx.objectStore(DESKS_STORE).delete(driveId);
      req.onsuccess = () => { loadDesks('deleteDesk'); resolve(); };
      req.onerror = (e) => reject(e.target.error);
    });
  }, [db, loadDesks]);

  const setDeskLayout = useCallback((driveId, layout) => {
    if (!db) return Promise.reject(new Error('Database not initialized'));
    return new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(DESKS_STORE, 'readwrite'); } catch (err) { reject(err); return; }
      const os = tx.objectStore(DESKS_STORE);
      const req = os.get(driveId);
      req.onsuccess = () => {
        const existing = req.result;
        if (!existing) { reject(new Error('Desk not found')); return; }
        const putReq = os.put({ ...existing, layout, localModifiedAt: editTime(existing), dirty: true, rev: (existing.rev || 0) + 1 });
        putReq.onsuccess = () => { loadDesks('setDeskLayout'); resolve(); };
        putReq.onerror = () => reject(putReq.error);
      };
      req.onerror = () => reject(req.error);
    });
  }, [db, loadDesks]);

  const setDeskConnections = useCallback((driveId, connections) => {
    if (!db) return Promise.reject(new Error('Database not initialized'));
    return new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(DESKS_STORE, 'readwrite'); } catch (err) { reject(err); return; }
      const os = tx.objectStore(DESKS_STORE);
      const req = os.get(driveId);
      req.onsuccess = () => {
        const existing = req.result;
        if (!existing) { reject(new Error('Desk not found')); return; }
        const putReq = os.put({
          ...existing,
          connections: Array.isArray(connections) ? connections : [],
          localModifiedAt: editTime(existing),
          dirty: true,
          rev: (existing.rev || 0) + 1,
        });
        putReq.onsuccess = () => { loadDesks('setDeskConnections'); resolve(); };
        putReq.onerror = () => reject(putReq.error);
      };
      req.onerror = () => reject(req.error);
    });
  }, [db, loadDesks]);

  // Rewrite layout keys and connections without bumping localModifiedAt.
  // Used by the Desk component's key-migration effect so a format-only change
  // on a freshly-synced device doesn't mark the desk as locally modified.
  const migrateDeskLayout = useCallback((driveId, layout, connections) => {
    if (!db) return Promise.reject(new Error('Database not initialized'));
    return new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(DESKS_STORE, 'readwrite'); } catch (err) { reject(err); return; }
      const os = tx.objectStore(DESKS_STORE);
      const req = os.get(driveId);
      req.onsuccess = () => {
        const existing = req.result;
        if (!existing) { reject(new Error('Desk not found')); return; }
        const putReq = os.put({
          ...existing,
          layout,
          connections: Array.isArray(connections) ? connections : existing.connections,
          // localModifiedAt intentionally not updated — this is a format migration, not a user edit
        });
        putReq.onsuccess = () => { loadDesks('migrateDeskLayout'); resolve(); };
        putReq.onerror = () => reject(putReq.error);
      };
      req.onerror = () => reject(req.error);
    });
  }, [db, loadDesks]);

  const setDeskTextItems = useCallback((driveId, textItems) => {
    if (!db) return Promise.reject(new Error('Database not initialized'));
    return new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(DESKS_STORE, 'readwrite'); } catch (err) { reject(err); return; }
      const os = tx.objectStore(DESKS_STORE);
      const req = os.get(driveId);
      req.onsuccess = () => {
        const existing = req.result;
        if (!existing) { reject(new Error('Desk not found')); return; }
        const putReq = os.put({
          ...existing,
          textItems: Array.isArray(textItems) ? textItems : [],
          localModifiedAt: editTime(existing),
          dirty: true,
          rev: (existing.rev || 0) + 1,
        });
        putReq.onsuccess = () => { loadDesks('setDeskTextItems'); resolve(); };
        putReq.onerror = () => reject(putReq.error);
      };
      req.onerror = () => reject(req.error);
    });
  }, [db, loadDesks]);

  const setDeskSections = useCallback((driveId, sections) => {
    if (!db) return Promise.reject(new Error('Database not initialized'));
    return new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(DESKS_STORE, 'readwrite'); } catch (err) { reject(err); return; }
      const os = tx.objectStore(DESKS_STORE);
      const req = os.get(driveId);
      req.onsuccess = () => {
        const existing = req.result;
        if (!existing) { reject(new Error('Desk not found')); return; }
        const putReq = os.put({
          ...existing,
          sections: Array.isArray(sections) ? sections : [],
          localModifiedAt: editTime(existing),
          dirty: true,
          rev: (existing.rev || 0) + 1,
        });
        putReq.onsuccess = () => { loadDesks('setDeskSections'); resolve(); };
        putReq.onerror = () => reject(putReq.error);
      };
      req.onerror = () => reject(req.error);
    });
  }, [db, loadDesks]);


  /**
   * Store a desk pulled from Drive. A desk with unsaved local edits is always 3-way merged,
   * never replaced, and stays dirty so the merged result is uploaded.
   */
  const upsertDriveDesk = useCallback(async (driveFile, rawData, { silent = false, mode = 'replace' } = {}) => {
    if (!db) throw new Error('Database not initialized');
    const googleId = String(driveFile.driveId || '').trim();
    if (!googleId) return 'skipped';
    const deskData = stripLocalFields(rawData);
    const ownerEmail = driveFile.ownerEmail || deskData.ownerEmail || '';
    const mt = new Date(driveFile.modifiedTime);
    const found = await findByGoogleId(db, googleId, [DESKS_STORE]);
    let action = 'updated';
    if (!found) {
      action = 'added';
      await updateRow(db, DESKS_STORE, googleId, () => ({
        ...deskData,
        driveId: googleId, driveFileId: googleId,
        modifiedTime: mt, localModifiedAt: mt,
        tags: Array.isArray(deskData.tags) ? deskData.tags : [],
        sharedWith: normalizeEmails(deskData.sharedWith),
        ownerEmail, dirty: false, metaDirtyAt: null, baseSnapshot: deskData,
      }));
    } else {
      const stored = await updateRow(db, DESKS_STORE, found.record.driveId, (row) => {
        if (!row) return null;
        const meta = row.metaDirtyAt ? { sharedWith: row.sharedWith, tags: row.tags } : {};
        const link = { driveId: row.driveId, driveFileId: googleId, driveMissing: undefined, ownerEmail: ownerEmail || row.ownerEmail || '' };
        if (mode === 'merge' || row.dirty === true) {
          action = 'merged';
          const merged = mergeDesk(row.baseSnapshot, row, deskData);
          return { ...row, ...merged, ...link, localModifiedAt: editTime(row), dirty: true, baseSnapshot: deskData };
        }
        const driveIsNewer = mt.getTime() > (timeMs(row.modifiedTime) ?? 0);
        const sharedWithChanged = deskData.sharedWith && !sameList(normalizeEmails(row.sharedWith), normalizeEmails(deskData.sharedWith));
        const ownerEmailChanged = Boolean(ownerEmail && ownerEmail !== row.ownerEmail);
        if (!driveIsNewer && !sharedWithChanged && !ownerEmailChanged) return null;
        const at = driveIsNewer ? mt : new Date(row.modifiedTime);
        return {
          ...row, ...deskData, ...meta, ...link,
          modifiedTime: at, localModifiedAt: at, dirty: false,
          baseSnapshot: driveIsNewer ? deskData : row.baseSnapshot,
        };
      });
      if (!stored) action = 'skipped';
    }
    if (!silent && action !== 'skipped') loadDesks(`upsertDriveDesk/${action}`);
    return action;
  }, [db, loadDesks]);

  // --- Generic record access for the sync pipelines ---

  const getRecord = useCallback(async (storeName, driveId) =>
    (await getRecordByDriveId(db, driveId, [storeName]))?.record || null, [db]);

  /** Every record as stored right now; React state can lag behind during a sync. */
  const getSyncSnapshot = useCallback(async () => {
    const readAll = (storeName) => new Promise((resolve, reject) => {
      const req = db.transaction(storeName, 'readonly').objectStore(storeName).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    const [items, channelRows, deskRows] = await Promise.all([
      Promise.all(LIBRARY_ITEM_STORES.map(async (idbStore) => (await readAll(idbStore)).map((r) => ({ ...r, idbStore })))),
      readAll(CHANNELS_STORE),
      readAll(DESKS_STORE),
    ]);
    return { items: items.flat(), channels: channelRows, desks: deskRows };
  }, [db]);

  /**
   * Apply many small updates. A patch with `when` is skipped if any listed field has changed,
   * i.e. the user edited the record since the caller read it.
   * @param {Array<{ storeName, driveId, patch, when? }>} patches
   */
  const patchRecords = useCallback(async (patches) => {
    const byStore = new Map();
    for (const p of patches || []) byStore.set(p.storeName, [...(byStore.get(p.storeName) || []), p]);
    await Promise.all([...byStore].map(([storeName, list]) => new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      const os = tx.objectStore(storeName);
      for (const { driveId, patch, when } of list) {
        const req = os.get(driveId);
        req.onsuccess = () => {
          const row = req.result;
          if (row && Object.entries(when || {}).every(([k, v]) => row[k] === v)) os.put({ ...row, ...patch });
        };
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    })));
  }, [db]);

  /** Delete one row and its PDF annotations, without touching Drive. */
  const deleteRecord = useCallback((storeName, driveId) => new Promise((resolve, reject) => {
    const tx = db.transaction([storeName, PDF_ANNOTATIONS_STORE], 'readwrite');
    tx.objectStore(storeName).delete(driveId);
    tx.objectStore(PDF_ANNOTATIONS_STORE).delete(pdfAnnotationSidecarKey(driveId, storeName));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  }), [db]);

  /**
   * Merge rows that point at the same Drive file (left behind by earlier versions of sync).
   * Keeps the row with unsaved edits, else the one holding data; tags and sharing are combined
   * and desk layouts are pointed at the surviving row.
   */
  const dedupeLocalRecords = useCallback(async () => {
    const { items: allItems, channels: allChannels, desks: allDesks } = await getSyncSnapshot();
    const groups = new Map();
    const collect = (rows, kind, storeOf) => rows.forEach((row) => {
      const id = googleIdOf(row);
      if (id) groups.set(`${kind}:${id}`, [...(groups.get(`${kind}:${id}`) || []), { row, storeName: storeOf(row) }]);
    });
    collect(allItems, 'item', (r) => r.idbStore);
    collect(allChannels, 'channel', () => CHANNELS_STORE);
    collect(allDesks, 'desk', () => DESKS_STORE);

    const rekey = new Map(); // dropped layout key → surviving layout key
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const isDesk = group[0].storeName === DESKS_STORE;
      const score = ({ row, storeName }) =>
        (isContentDirty(row) && (isDesk || row.data) ? 4 : 0) + (row.data ? 2 : 0) + (isDesk || storeName === storeForType(row.type) ? 1 : 0);
      const [keep, ...drop] = [...group].sort((a, b) => score(b) - score(a) || modifiedTimeSortKey(b.row) - modifiedTimeSortKey(a.row));
      if (!isDesk && drop.some((d) => d.row.data && isContentDirty(d.row))) continue; // two unsaved versions: leave both
      let row = keep.row;
      for (const { row: other } of drop) {
        if (isDesk) row = { ...mergeDesk(undefined, row, other), dirty: true, localModifiedAt: editTime(row) };
        row = {
          ...other, ...row,
          coverImage: row.coverImage || other.coverImage,
          coverImageDriveId: row.coverImage ? row.coverImageDriveId : other.coverImageDriveId,
          tags: normalizeTagsList([...(row.tags || []), ...(other.tags || [])]),
          sharedWith: normalizeEmails([...(row.sharedWith || []), ...(other.sharedWith || [])]),
        };
        rekey.set(deskLayoutKey(other.driveId), deskLayoutKey(keep.row.driveId));
      }
      const { idbStore: _store, ...stored } = row;
      await updateRow(db, keep.storeName, keep.row.driveId, () => ({ ...stored, driveId: keep.row.driveId, metaDirtyAt: Date.now() }));
      for (const d of drop) {
        if (d.storeName !== keep.storeName || d.row.driveId !== keep.row.driveId) await deleteRecord(d.storeName, d.row.driveId);
      }
    }
    for (const [from, to] of rekey) if (from === to) rekey.delete(from);
    if (!rekey.size) return;
    for (const { driveId } of allDesks) {
      await updateRow(db, DESKS_STORE, driveId, (desk) => {
        const layout = desk?.layout || {};
        const uses = (c) => rekey.has(c.fromKey) || rekey.has(c.toKey);
        if (!desk || (!Object.keys(layout).some((k) => rekey.has(k)) && !(desk.connections || []).some(uses))) return null;
        const next = {};
        for (const [k, pos] of Object.entries(layout)) {
          const key = rekey.get(k) || k;
          if (!(key in next) || !rekey.has(k)) next[key] = pos;
        }
        const connections = (desk.connections || []).map((c) =>
          (uses(c) ? { ...c, fromKey: rekey.get(c.fromKey) || c.fromKey, toKey: rekey.get(c.toKey) || c.toKey } : c));
        return { ...desk, layout: next, connections, localModifiedAt: editTime(desk), dirty: true, rev: (desk.rev || 0) + 1 };
      });
    }
  }, [db, getSyncSnapshot, deleteRecord]);

  const setRecordTags = useCallback((driveId, storeName, tags) => {
    if (!db) return Promise.reject(new Error('Database not initialized'));
    const normalized = normalizeTagsList(tags);
    return new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(storeName, 'readwrite'); } catch (err) { reject(err); return; }
      const os = tx.objectStore(storeName);
      const getReq = os.get(driveId);
      getReq.onsuccess = () => {
        const existing = getReq.result;
        if (!existing) { reject(new Error('Record not found')); return; }
        const putReq = os.put({ ...existing, tags: normalized, metaDirtyAt: Date.now() });
        putReq.onsuccess = () => {
          if (storeName === CHANNELS_STORE) loadChannels('setRecordTags');
          else if (storeName === DESKS_STORE) loadDesks('setRecordTags');
          else if (storeName !== IMAGES_STORE) loadItems('setRecordTags');
          resolve();
        };
        putReq.onerror = () => reject(putReq.error);
      };
      getReq.onerror = () => reject(getReq.error);
    });
  }, [db, loadItems, loadChannels]);

  const setItemSharedWith = useCallback((driveId, storeName, emails) => {
    if (!db) return Promise.reject(new Error('Database not initialized'));
    const sharedWith = (emails || []).map((e) => String(e).trim().toLowerCase()).filter(Boolean);
    return new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(storeName, 'readwrite'); } catch (err) { reject(err); return; }
      const os = tx.objectStore(storeName);
      const getReq = os.get(driveId);
      getReq.onsuccess = () => {
        const existing = getReq.result;
        if (!existing) { reject(new Error('Record not found')); return; }
        const putReq = os.put({ ...existing, sharedWith, metaDirtyAt: Date.now() });
        putReq.onsuccess = () => {
          if (storeName === CHANNELS_STORE) loadChannels('setItemSharedWith');
          else if (storeName === DESKS_STORE) loadDesks('setItemSharedWith');
          else if (storeName !== IMAGES_STORE) loadItems('setItemSharedWith');
          resolve();
        };
        putReq.onerror = () => reject(putReq.error);
      };
      getReq.onerror = () => reject(getReq.error);
    });
  }, [db, loadItems, loadChannels]);


  const renameItem = useCallback((driveId, storeName, nextName) => {
    if (!db) return Promise.reject(new Error('Database not initialized'));
    const name = String(nextName || '').trim();
    if (!name) return Promise.reject(new Error('Name cannot be empty'));
    return new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(storeName, 'readwrite'); } catch (err) { reject(err); return; }
      const os = tx.objectStore(storeName);
      const getReq = os.get(driveId);
      getReq.onsuccess = () => {
        const existing = getReq.result;
        if (!existing) { reject(new Error('Record not found')); return; }
        const putReq = os.put({
          ...existing, name, localModifiedAt: editTime(existing),
          ...(storeName === DESKS_STORE ? { dirty: true, rev: (existing.rev || 0) + 1 } : {}),
        });
        putReq.onsuccess = () => {
          if (storeName === CHANNELS_STORE) loadChannels('renameItem');
          else if (storeName === DESKS_STORE) loadDesks('renameItem');
          else if (storeName !== IMAGES_STORE) loadItems('renameItem');
          resolve();
        };
        putReq.onerror = () => reject(putReq.error);
      };
      getReq.onerror = () => reject(getReq.error);
    });
  }, [db, loadItems, loadChannels]);

  const setItemReadingPosition = useCallback((driveId, storeName, readingPosition) => {
    if (!db) return Promise.reject(new Error('Database not initialized'));
    if (!driveId) return Promise.reject(new Error('Record driveId is required'));

    const candidates = [
      storeName,
      BOOKS_STORE,
      NOTES_STORE,
      VIDEOS_STORE,
    ].filter((s, idx, arr) => s && arr.indexOf(s) === idx);

    const tryStore = (index) =>
      new Promise((resolve, reject) => {
        if (index >= candidates.length) {
          reject(new Error('Record not found in candidate stores'));
          return;
        }
        const targetStore = candidates[index];
        let tx;
        try { tx = db.transaction(targetStore, 'readwrite'); } catch (err) { reject(err); return; }
        const os = tx.objectStore(targetStore);
        const getReq = os.get(driveId);
        getReq.onsuccess = () => {
          const existing = getReq.result;
          if (!existing) {
            tryStore(index + 1).then(resolve).catch(reject);
            return;
          }
          let nextReadingPosition = readingPosition;
          if (readingPosition && readingPosition.kind === 'pdf' && readingPosition.pdfAnnotations != null) {
            const { pdfAnnotations: _legacyAnn, ...rest } = readingPosition;
            nextReadingPosition = rest;
          }
          const putReq = os.put({ ...existing, readingPosition: nextReadingPosition });
          putReq.onsuccess = () => {
            if (targetStore === CHANNELS_STORE) {
              setChannels((prev) =>
                prev.map((rec) => (rec.driveId === driveId ? { ...rec, readingPosition: nextReadingPosition } : rec))
              );
            } else if (targetStore !== IMAGES_STORE) {
              setItems((prev) =>
                prev.map((rec) => (rec.driveId === driveId ? { ...rec, readingPosition: nextReadingPosition } : rec))
              );
            }
            resolve();
          };
          putReq.onerror = () => reject(putReq.error);
        };
        getReq.onerror = () => reject(getReq.error);
      });

    return tryStore(0);
  }, [db]);

  const getAnnotationByDriveId = useCallback((annotationDriveId) => {
    if (!db || !annotationDriveId) return Promise.resolve(null);
    return new Promise((resolve) => {
      let tx;
      try { tx = db.transaction(PDF_ANNOTATIONS_STORE, 'readonly'); }
      catch { resolve(null); return; }
      const req = tx.objectStore(PDF_ANNOTATIONS_STORE).index('annotationDriveId').get(annotationDriveId);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  }, [db]);

  const getPdfAnnotationSidecar = useCallback((itemDriveId, idbStore) => {
    if (!db || itemDriveId == null || !idbStore) return Promise.resolve(null);
    const sidecarKey = pdfAnnotationSidecarKey(itemDriveId, idbStore);
    return new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(PDF_ANNOTATIONS_STORE, 'readonly'); }
      catch (err) { resolve(null); return; }
      const req = tx.objectStore(PDF_ANNOTATIONS_STORE).get(sidecarKey);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }, [db]);

  const putPdfAnnotationsForItem = useCallback((itemDriveId, idbStore, annotations, pdfDriveId = '') => {
    if (!db || itemDriveId == null || !idbStore) return Promise.reject(new Error('Database not initialized'));
    const sidecarKey = pdfAnnotationSidecarKey(itemDriveId, idbStore);
    const now = new Date();
    return new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(PDF_ANNOTATIONS_STORE, 'readwrite'); }
      catch (err) { reject(err); return; }
      const os = tx.objectStore(PDF_ANNOTATIONS_STORE);
      const g = os.get(sidecarKey);
      g.onsuccess = () => {
        const prev = g.result;
        const pdfD = String(pdfDriveId || '').trim() || (prev && String(prev.pdfDriveId || '').trim()) || '';
        const rec = {
          sidecarKey,
          itemDriveId,
          idbStore,
          pdfDriveId: pdfD,
          annotations: Array.isArray(annotations) ? annotations : [],
          version: 1,
          annotationDriveId: prev?.annotationDriveId || '',
          modifiedTime: prev?.modifiedTime || '',
          localModifiedAt: editTime(prev),
        };
        const p = os.put(rec);
        p.onsuccess = () => resolve();
        p.onerror = () => reject(p.error);
      };
      g.onerror = () => reject(g.error);
    });
  }, [db]);

  /** Attach a downloaded cover to its item. `itemDriveId`/`storeName` identify the row; names are not used. */
  const upsertDriveCoverImage = useCallback(async ({ driveId, itemDriveId, storeName, mimeType }, blob, { silent = false, metaDirtyAt } = {}) => {
    if (!db || !blob) return 'skipped';
    const stored = await updateRow(db, storeName, itemDriveId, (row) => {
      if (!row || (row.coverImage?.data && !row.coverImageDriveId)) return null; // a newer local cover is waiting to upload
      return {
        ...row,
        coverImage: { name: row.name, type: mimeType, data: blob },
        coverImageDriveId: driveId,
        ...(metaDirtyAt ? { metaDirtyAt } : {}),
      };
    });
    if (!stored) return 'skipped';
    if (!silent) loadItems('upsertDriveCoverImage');
    return 'updated';
  }, [db, loadItems]);

  const setPdfAnnotationDriveSync = useCallback((itemDriveId, idbStore, { annotationDriveId, modifiedTime, pdfDriveId, uploadedLocalModifiedAt } = {}) => {
    if (!db || itemDriveId == null || !idbStore) return Promise.reject(new Error('Database not initialized'));
    const sidecarKey = pdfAnnotationSidecarKey(itemDriveId, idbStore);
    return new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(PDF_ANNOTATIONS_STORE, 'readwrite'); }
      catch (err) { reject(err); return; }
      const os = tx.objectStore(PDF_ANNOTATIONS_STORE);
      const g = os.get(sidecarKey);
      g.onsuccess = () => {
        const prev = g.result || {
          sidecarKey,
          itemDriveId,
          idbStore,
          pdfDriveId: '',
          annotations: [],
          version: 1,
          annotationDriveId: '',
          modifiedTime: '',
          localModifiedAt: new Date(),
        };
        const rec = { ...prev };
        if (pdfDriveId != null && String(pdfDriveId).trim() !== '') {
          rec.pdfDriveId = String(pdfDriveId).trim();
        }
        if (annotationDriveId != null && String(annotationDriveId).trim() !== '') {
          rec.annotationDriveId = String(annotationDriveId).trim();
        }
        if (modifiedTime != null && String(modifiedTime).trim() !== '') {
          const editedSince = uploadedLocalModifiedAt !== undefined
            && (timeMs(prev.localModifiedAt) ?? 0) > (timeMs(uploadedLocalModifiedAt) ?? 0);
          rec.modifiedTime = modifiedTime;
          rec.localModifiedAt = editedSince ? editTime(rec) : new Date(modifiedTime);
        }
        const p = os.put(rec);
        p.onsuccess = () => resolve();
        p.onerror = () => reject(p.error);
      };
      g.onerror = () => reject(g.error);
    });
  }, [db]);

  const upsertDrivePdfAnnotation = useCallback(async (driveFile, text) => {
    const payload = db ? parsePdfAnnotationSidecarText(text) : null;
    if (!payload) return 'skipped';
    const found = await findByGoogleId(db, payload.pdfDriveId, [BOOKS_STORE, NOTES_STORE]);
    if (found?.record.type !== 'application/pdf') return 'skipped';
    const itemDriveId = found.record.driveId;
    let action = 'added';
    return new Promise((resolve, reject) => {
      const tx = db.transaction(PDF_ANNOTATIONS_STORE, 'readwrite');
      const os = tx.objectStore(PDF_ANNOTATIONS_STORE);
      const sidecarKey = pdfAnnotationSidecarKey(itemDriveId, found.store);
      const req = os.get(sidecarKey);
      req.onsuccess = () => {
        const existing = req.result;
        const at = timeMs(existing?.modifiedTime);
        const locallyEdited = at != null && (timeMs(existing.localModifiedAt) ?? 0) > at;
        if (existing && (locallyEdited || (at != null && timeMs(driveFile.modifiedTime) <= at))) { action = 'skipped'; return; }
        if (existing) action = 'updated';
        os.put({
          sidecarKey, itemDriveId, idbStore: found.store,
          pdfDriveId: payload.pdfDriveId,
          annotations: Array.isArray(payload.annotations) ? payload.annotations : [],
          version: payload.version || 1,
          annotationDriveId: driveFile.driveId,
          modifiedTime: driveFile.modifiedTime,
          localModifiedAt: new Date(driveFile.modifiedTime),
        });
      };
      tx.oncomplete = () => resolve(action);
      tx.onerror = () => reject(tx.error);
    });
  }, [db]);

  const touchItemVisit = useCallback((driveId, storeName) => {
    if (!db || driveId == null || !storeName) return Promise.resolve();
    return new Promise((resolve) => {
      let tx;
      try { tx = db.transaction(storeName, 'readwrite'); } catch { resolve(); return; }
      const os = tx.objectStore(storeName);
      const req = os.get(driveId);
      req.onsuccess = () => {
        const existing = req.result;
        if (!existing) { resolve(); return; }
        const put = os.put({ ...existing, lastVisitedAt: new Date() });
        put.onsuccess = () => resolve();
        put.onerror  = () => resolve();
      };
      req.onerror = () => resolve();
    });
  }, [db]);

  const getTotalStorageUsed = useCallback(() => {
    if (!db) return Promise.resolve(0);
    return Promise.all(
      [BOOKS_STORE, NOTES_STORE, VIDEOS_STORE].map(storeName =>
        new Promise(resolve => {
          let tx;
          try { tx = db.transaction(storeName, 'readonly'); } catch { resolve(0); return; }
          const req = tx.objectStore(storeName).getAll();
          req.onsuccess = () =>
            resolve((req.result || []).reduce((s, r) => s + (r.size || 0), 0));
          req.onerror = () => resolve(0);
        })
      )
    ).then(totals => totals.reduce((a, b) => a + b, 0));
  }, [db]);

  const evictLeastRecentlyVisited = useCallback(async (limitBytes) => {
    if (!db || isEvicting.current) return;
    isEvicting.current = true;
    try {
      const allByStore = {};
      let totalUsed = 0;
      await Promise.all(
        [BOOKS_STORE, NOTES_STORE, VIDEOS_STORE].map(storeName =>
          new Promise(resolve => {
            let tx;
            try { tx = db.transaction(storeName, 'readonly'); } catch { resolve(); return; }
            const req = tx.objectStore(storeName).getAll();
            req.onsuccess = () => {
              allByStore[storeName] = req.result || [];
              totalUsed += allByStore[storeName].reduce((s, r) => s + (r.size || 0), 0);
              resolve();
            };
            req.onerror = () => resolve();
          })
        )
      );

      if (totalUsed <= limitBytes) return;

      const candidates = [];
      for (const storeName of [BOOKS_STORE, NOTES_STORE]) {
        for (const row of (allByStore[storeName] || [])) {
          if ((row.size || 0) > 1024 && row.data != null) {
            candidates.push({ row, storeName });
          }
        }
      }
      candidates.sort((a, b) => {
        const ta = a.row.lastVisitedAt ? new Date(a.row.lastVisitedAt).getTime() : 0;
        const tb = b.row.lastVisitedAt ? new Date(b.row.lastVisitedAt).getTime() : 0;
        return ta - tb;
      });

      let evicted = false;
      for (const { row, storeName } of candidates) {
        if (totalUsed <= limitBytes) break;
        const freed = row.size || 0;
        const key = String(row.driveId || '').trim();
        if (!key) continue;
        await new Promise(resolve => {
          let tx;
          try { tx = db.transaction(storeName, 'readwrite'); } catch { resolve(); return; }
          const os = tx.objectStore(storeName);
          const g = os.get(key);
          g.onsuccess = () => {
            if (!g.result) {
              resolve();
              return;
            }
            const p = os.put({ ...g.result, data: null, size: 0 });
            p.onsuccess = () => resolve();
            p.onerror = () => resolve();
          };
          g.onerror = () => resolve();
        });
        totalUsed -= freed;
        evicted = true;
      }

      if (evicted) loadAll();
    } finally {
      isEvicting.current = false;
    }
  }, [db, loadAll]);

  const checkAndEvict = useCallback(async () => {
    if (!db) return;
    const { maxStorageGB } = getSyncSettings();
    const limitBytes = maxStorageGB * 1024 ** 3;
    const used = await getTotalStorageUsed();
    if (used > limitBytes) await evictLeastRecentlyVisited(limitBytes);
  }, [db, getTotalStorageUsed, evictLeastRecentlyVisited]);

  return {
    items, channels, desks, isInitialized, dataReady,
    addItem, updateItem, deleteItem, clearAll,
    setNoteCoverImage,
    addImage, getImagesForNote, upsertDriveImage,
    setItemDriveId, setNoteFolderData,
    addChannel, deleteChannel, updateChannel,
    upsertDriveChannel,
    getBookByDriveFileId, upsertDriveBook, updateBookBlob,
    addDesk, deleteDesk, setDeskLayout, setDeskConnections, setDeskTextItems, setDeskSections, migrateDeskLayout,
    upsertDriveDesk,
    getRecord, getSyncSnapshot, patchRecords, deleteRecord, dedupeLocalRecords,
    setRecordTags,
    setItemSharedWith,
    renameItem,
    setItemReadingPosition,
    getAnnotationByDriveId,
    getPdfAnnotationSidecar,
    putPdfAnnotationsForItem,
    upsertDriveCoverImage,
    setPdfAnnotationDriveSync,
    upsertDrivePdfAnnotation,
    getMergedLibraryItems,
    loadItems, loadChannels, loadAll,
    touchItemVisit, getTotalStorageUsed, evictLeastRecentlyVisited, checkAndEvict,
  };
};
