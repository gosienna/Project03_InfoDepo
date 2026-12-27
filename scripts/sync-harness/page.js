/** Mounts the real useIndexedDB hook and exposes it, plus the real sync pipeline, on window.__t. */
import React from 'react';
import { createRoot } from 'react-dom/client';
import { useIndexedDB } from '../../hooks/useIndexedDB.js';
import { runOwnerSyncPipeline } from '../../utils/libraryDriveSync.js';
import { ownerSyncHelpers } from '../../utils/ownerSyncWiring.js';

const params = new URLSearchParams(location.search);
const EMAIL = params.get('email') || 'me@test.dev';
const FOLDER = params.get('folder') || 'root-folder';
const TOKEN = 'test-token';

let hook = null;
const App = () => { hook = useIndexedDB(); return null; };
createRoot(document.getElementById('root')).render(React.createElement(App));

const settle = () => new Promise((r) => setTimeout(r, 60));
const blob = (text, type) => new Blob([text], { type });

const rows = async () => {
  const items = await hook.getMergedLibraryItems();
  const read = (store) => new Promise((resolve, reject) => {
    const open = indexedDB.open('InfoDepo');
    open.onsuccess = () => {
      const req = open.result.transaction(store).objectStore(store).getAll();
      req.onsuccess = () => { open.result.close(); resolve(req.result); };
      req.onerror = () => reject(req.error);
    };
  });
  const slim = async (r, store) => ({
    ...r, store,
    data: undefined, coverImage: undefined, assets: undefined, baseSnapshot: undefined,
    hasData: r.data != null,
    text: r.data instanceof Blob ? await r.data.text() : null,
    hasCover: Boolean(r.coverImage?.data),
    assetNames: (r.assets || []).map((a) => a.name),
    assetIds: (r.assets || []).map((a) => a.driveId),
  });
  return {
    items: await Promise.all(items.map((r) => slim(r, r.idbStore))),
    channels: await Promise.all((await read('channels')).map((r) => slim(r, 'channels'))),
    desks: await Promise.all((await read('desks')).map((r) => slim(r, 'desks'))),
    annotations: await read('pdfAnnotations'),
  };
};

const helpers = () => ownerSyncHelpers({
  ...hook, onSetDriveId: hook.setItemDriveId, onSetNoteFolderData: hook.setNoteFolderData, ownerEmail: EMAIL,
});

window.__t = {
  helpers,
  get hook() { return hook; },
  get ready() { return Boolean(hook?.isInitialized && hook?.dataReady); },
  blob, rows, settle, EMAIL, FOLDER, TOKEN,
  import: (path) => import(/* @vite-ignore */ path),
  async sync(config = null) {
    await settle();
    const result = await runOwnerSyncPipeline({
      ...helpers(),
      accessToken: TOKEN,
      folderId: FOLDER,
      ownerEmail: EMAIL,
      config,
      onProgress: () => {},
      onBatchComplete: hook.loadAll,
    });
    hook.loadAll();
    await settle();
    return result;
  },
};
