#!/usr/bin/env node
/**
 * test-sync-browser.js
 * Runs the real sync pipeline + IndexedDB hook in headless Chromium against an in-memory
 * fake Google Drive. Starts its own Vite server; no credentials or network needed.
 * Run: npm run test:sync:headless [-- <name filter>]   (CHROMIUM_PATH=… to use another Chromium, VERBOSE=1 for logs)
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import os from 'node:os';
import { chromium } from '@playwright/test';
import { createServer } from 'vite';
import { FakeDrive, interceptFetch } from './sync-harness/fake-drive.js';

const filter = process.argv[2] || '';
const verbose = process.env.VERBOSE === '1';
// Fake credentials for the app scenario; these take precedence over any local .env.
Object.assign(process.env, { VITE_CLIENT_ID: 'test-client', VITE_API_KEY: 'test-key', VITE_MASTER: 'me@test.dev', VITE_CONFIG: '', VITE_GOOGLE_API_PROXY: '' });
const server = await createServer({ server: { port: 3117, host: '127.0.0.1', hmr: false, watch: null }, logLevel: 'error' });
await server.listen();
const base = server.resolvedUrls.local[0];
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const eq = (a, b, msg) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const ok = (v, msg) => { if (!v) throw new Error(msg); };

/** A "device" is a browser context with its own IndexedDB, sharing one fake Drive. */
const contexts = new AsyncLocalStorage(); // per-scenario list, so scenarios can run side by side
async function openTab(ctx, params = '') {
  const page = await ctx.newPage();
  const crashed = new Promise((_, reject) => page.on('pageerror', (e) => reject(new Error(`page error: ${e.message}`))));
  crashed.catch(() => {});
  if (verbose) page.on('console', (m) => console.log('   [browser]', m.text()));
  await page.goto(`${base}test_sync.html${params}`);
  await Promise.race([crashed, page.waitForFunction(() => window.__t?.ready, null, { timeout: 15000 })]);
  return page;
}
async function device(drive, params, { open = true } = {}) {
  const ctx = await browser.newContext();
  contexts.getStore().push(ctx);
  await ctx.exposeFunction('__fakeDrive', (req) => drive.handle(req));
  await ctx.addInitScript(interceptFetch);
  const page = open ? await openTab(ctx, params) : await ctx.newPage();
  page.ctx = ctx;
  return page;
}
const sync = (d, config) => d.evaluate((c) => window.__t.sync(c), config ?? null);
const rows = (d) => d.evaluate(() => window.__t.rows());
const add = (d, name, type, text) => d.evaluate(([n, t, x]) => window.__t.hook.addItem(n, t, window.__t.blob(x, t), window.__t.EMAIL), [name, type, text]);
const upload = (d, name, mime, text) => d.evaluate(async ([n, t, x]) => {
  // What a tile's Upload button does for a standalone image.
  const id = await window.__t.hook.addItem(n, t, window.__t.blob(x, t), window.__t.EMAIL);
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify({ name: n, mimeType: t, parents: [window.__t.FOLDER] })]));
  form.append('file', window.__t.blob(x, t));
  const f = await (await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart', { method: 'POST', body: form })).json();
  await window.__t.hook.setItemDriveId(id, 'images', f.id, { modifiedTime: f.modifiedTime });
  return f.id;
}, [name, mime, text]);
const call = (d, method, ...args) => d.evaluate(async ([m, a]) => { await window.__t.settle(); const r = await window.__t.hook[m](...a); await window.__t.settle(); return r ?? null; }, [method, args]);
const setCover = (d, id, store, text) => d.evaluate(([i, s, x]) => window.__t.hook.setNoteCoverImage(i, new File([x], 'c.png', { type: 'image/png' }), s), [id, store, text]);
const titles = (r) => r.items.map((i) => i.name).sort();

test('150 mixed items: a no-change sync transfers no files', async () => {
  const drive = new FakeDrive({ latencyMs: 40 });
  const d = await device(drive);
  for (let i = 0; i < 40; i++) await upload(d, `img-${i}.png`, 'image/png', `img${i}`);
  await d.evaluate(async () => {
    const { hook: h, blob: b, EMAIL } = window.__t;
    for (let i = 0; i < 50; i++) await h.addItem(`book-${i}.pdf`, 'application/pdf', b(`pdf${i}`, 'application/pdf'), EMAIL);
    for (let i = 0; i < 40; i++) await h.addItem(`note-${i}.md`, 'text/markdown', b(`note${i}`, 'text/markdown'), EMAIL);
    for (let i = 0; i < 20; i++) await h.addItem(`v-${i}.youtube`, 'application/x-youtube', b(JSON.stringify({ url: `https://youtu.be/${i}`, title: `v-${i}` }), 'application/x-youtube'), EMAIL);
  });
  for (const it of (await rows(d)).items.filter((i) => i.type === 'application/pdf').slice(0, 20)) await setCover(d, it.driveId, 'books', `cover ${it.name}`);
  let t = Date.now(); await sync(d); const first = Date.now() - t;
  await sync(d); await sync(d);
  drive.resetStats(); t = Date.now(); await sync(d); const again = Date.now() - t;
  const s = drive.stats();
  console.log(`      first sync ${first} ms; no-change sync ${again} ms, ${JSON.stringify(s)}`);
  eq((await rows(d)).items.length, 150, 'row count');
  eq(s.downloads, 0, 'downloads'); eq(s.uploads, 0, 'uploads');
  ok(s.requests <= 5, `requests ${s.requests} > 5`);
});

test('D1 uploaded image does not gain a second tile', async () => {
  const drive = new FakeDrive(); const d = await device(drive);
  await upload(d, 'photo.png', 'image/png', 'px');
  await add(d, 'a.txt', 'text/plain', 'x');
  await sync(d); await sync(d); await sync(d);
  const r = await rows(d);
  eq(titles(r), ['a.txt', 'photo.png'], 'tiles');
  eq(r.items.find((i) => i.name === 'photo.png').text, 'px', 'image data');
});

test('D1 second device gets one tile per image, in the images store', async () => {
  const drive = new FakeDrive(); const a = await device(drive); const b = await device(drive);
  await upload(a, 'photo.png', 'image/png', 'px'); await add(a, 'a.txt', 'text/plain', 'x');
  await sync(a); await sync(b); await sync(b);
  const r = await rows(b);
  eq(titles(r), ['a.txt', 'photo.png'], 'tiles');
  eq(r.items.find((i) => i.name === 'photo.png').store, 'images', 'store');
});

test('D2 rate-limited update does not create a second file', async () => {
  const drive = new FakeDrive(); const d = await device(drive);
  const id = await add(d, 'n.md', 'text/markdown', 'one'); await sync(d);
  const key = (await rows(d)).items[0].driveId;
  await d.evaluate((k) => window.__t.hook.updateItem(k, window.__t.blob('two', 'text/markdown'), 'text/markdown'), key);
  drive.fault('rate', (r) => r.method === 'PATCH' && r.name === 'n.md');
  await sync(d);
  eq(drive.named(/^n\.md$/).map((f) => drive.text(f)), ['two'], 'files');
});

test('D2 permission error is reported, not copied', async () => {
  const drive = new FakeDrive(); const d = await device(drive);
  await add(d, 'n.md', 'text/markdown', 'one'); await sync(d);
  const key = (await rows(d)).items[0].driveId;
  await d.evaluate((k) => window.__t.hook.updateItem(k, window.__t.blob('two', 'text/markdown'), 'text/markdown'), key);
  drive.fault('forbidden', (r) => r.method === 'PATCH' && r.name === 'n.md', 99);
  const res = await sync(d);
  eq(drive.named(/^n\.md$/).length, 1, 'files'); eq(res.backupFailed, 1, 'failed');
});

test('lost create response, then retry, leaves one file', async () => {
  const drive = new FakeDrive(); const d = await device(drive);
  await add(d, 'n.md', 'text/markdown', 'one');
  drive.fault('lost', (r) => r.method === 'POST' && r.name === 'n.md', 1);
  await sync(d); await sync(d);
  eq(drive.named(/^n\.md$/).length, 1, 'files'); eq((await rows(d)).items.length, 1, 'rows');
});

test('create that keeps losing its response still leaves one file', async () => {
  const drive = new FakeDrive(); const d = await device(drive);
  await add(d, 'n.md', 'text/markdown', 'one');
  let on = true;
  drive.fault('lost', (r) => on && r.path.startsWith('/upload/') && r.name === 'n.md', 99);
  await sync(d); on = false; await sync(d); await sync(d);
  eq(drive.named(/^n\.md$/).length, 1, 'files'); eq((await rows(d)).items.length, 1, 'rows');
});

test('D3 note with image + cover: one folder, one note, one cover after edits', async () => {
  const drive = new FakeDrive(); const d = await device(drive);
  const id = await add(d, 'trip.md', 'text/markdown', '![](p.png)');
  await d.evaluate((i) => window.__t.hook.addImage(i, 'p.png', window.__t.blob('P', 'image/png'), 'image/png'), id);
  await setCover(d, id, 'notes', 'cov');
  await sync(d); await sync(d);
  let n = (await rows(d)).items[0];
  await d.evaluate((k) => window.__t.hook.updateItem(k, window.__t.blob('edited ![](p.png)', 'text/markdown'), 'text/markdown'), n.driveId);
  await sync(d); await sync(d);
  eq(drive.live().filter((f) => f.mimeType.endsWith('.folder')).length, 1, 'folders');
  eq(drive.named(/^trip\.md$/).map((f) => drive.text(f)), ['edited ![](p.png)'], 'notes');
  eq(drive.named(/^p\.png$/).length, 1, 'assets');
  eq(drive.named(/infodepo-cover/).length, 1, 'covers');
  const b = await device(drive); await sync(b); await sync(b);
  n = (await rows(b)).items;
  eq(n.length, 1, 'rows on B'); eq(n[0].assetNames, ['p.png'], 'assets on B'); ok(n[0].hasCover, 'cover on B');
});

test('D3 adding an image to an already-uploaded note keeps one note', async () => {
  const drive = new FakeDrive(); const d = await device(drive);
  await add(d, 'n.md', 'text/markdown', 'plain'); await sync(d);
  const key = (await rows(d)).items[0].driveId;
  await d.evaluate((k) => window.__t.hook.addImage(k, 'p.png', window.__t.blob('P', 'image/png'), 'image/png'), key);
  await sync(d); await sync(d); await sync(d);
  eq(drive.named(/^n\.md$/).length, 1, 'files'); eq((await rows(d)).items.length, 1, 'rows');
});

test('D4 desk edits on two devices merge into one desk', async () => {
  const drive = new FakeDrive(); const a = await device(drive); const b = await device(drive);
  const id = await call(a, 'addDesk', 'D', 'me@test.dev'); await sync(a); await sync(b);
  const ka = (await rows(a)).desks[0].driveId; const kb = (await rows(b)).desks[0].driveId;
  await call(a, 'setDeskLayout', ka, { 'drive:x': { x: 1, y: 1 } });
  await call(b, 'setDeskLayout', kb, { 'drive:y': { x: 2, y: 2 } });
  await sync(a); await sync(b); await sync(a); await sync(b);
  for (const d of [a, b]) {
    const { desks } = await rows(d);
    eq(desks.length, 1, 'desk rows'); eq(Object.keys(desks[0].layout).sort(), ['drive:x', 'drive:y'], 'layout');
  }
  eq(drive.named(/desk\.json$/).length, 1, 'desk files');
});

test('D4 desk payload from a device with a different key does not add a row', async () => {
  const drive = new FakeDrive(); const d = await device(drive);
  await call(d, 'addDesk', 'D', 'me@test.dev'); await sync(d);
  const f = drive.named(/desk\.json$/)[0];
  const body = { ...JSON.parse(drive.text(f)), driveId: 'local:desks:other-device', textItems: [{ id: 't', text: 'hi' }] };
  f.content = Buffer.from(JSON.stringify(body)).toString('base64');
  f.modifiedTime = new Date(Date.now() + 5000).toISOString(); drive.changes.push({ fileId: f.id });
  const idx = drive.named(/^_infodepo_index/)[0]; const j = JSON.parse(drive.text(idx));
  j.items[0].modifiedTime = f.modifiedTime; idx.content = Buffer.from(JSON.stringify(j)).toString('base64');
  await sync(d);
  const { desks } = await rows(d);
  eq(desks.length, 1, 'desk rows'); eq(desks[0].textItems?.length, 1, 'text items');
});

test('desk file does not grow across sync round trips', async () => {
  const drive = new FakeDrive(); const a = await device(drive); const b = await device(drive);
  await call(a, 'addDesk', 'D', 'me@test.dev'); await sync(a); await sync(b);
  const sizes = [];
  for (let i = 0; i < 4; i++) {
    const d = i % 2 ? b : a; const k = (await rows(d)).desks[0].driveId;
    await call(d, 'setDeskLayout', k, { 'drive:x': { x: i, y: 1 } });
    await sync(d); await sync(i % 2 ? a : b);
    sizes.push(Number(drive.named(/desk\.json$/)[0].size));
  }
  ok(sizes[3] - sizes[0] < 20, `sizes ${sizes}`);
});

test('D5 delete propagates to the other device and stays deleted', async () => {
  const drive = new FakeDrive(); const a = await device(drive); const b = await device(drive);
  await add(a, 'gone.txt', 'text/plain', 'x'); await add(a, 'keep.txt', 'text/plain', 'y');
  await sync(a); await sync(b);
  const it = (await rows(a)).items.find((i) => i.name === 'gone.txt');
  await a.evaluate(async (item) => {
    const m = await window.__t.import('/utils/deleteLibraryContentOnDrive.js');
    const opts = { folderId: window.__t.FOLDER, ownerEmail: window.__t.EMAIL };
    await m.deleteDriveFilesForMergedItem(window.__t.TOKEN, item, async () => [], opts);
    await window.__t.hook.deleteItem(item.driveId, item.type);
  }, it);
  await sync(a); await sync(b); await sync(a); await sync(b);
  eq(titles(await rows(a)), ['keep.txt'], 'A'); eq(titles(await rows(b)), ['keep.txt'], 'B');
});

test('D6 peer content stays out of my index and does not come back after unshare', async () => {
  const drive = new FakeDrive();
  drive.put({ id: 'peer-folder', name: 'peer', mimeType: 'application/vnd.google-apps.folder', parents: [] });
  const f = drive.put({ name: 'theirs.pdf', mimeType: 'application/pdf', parents: ['peer-folder'] }, 'T');
  const entry = { driveId: f.id, name: f.name, type: f.mimeType, modifiedTime: f.modifiedTime, sharedWith: ['me@test.dev'], tags: [] };
  const pi = drive.put({ name: '_infodepo_index.json', mimeType: 'application/json', parents: ['peer-folder'] }, JSON.stringify({ ownerEmail: 'peer@test.dev', items: [entry] }));
  const config = { users: { 'me@test.dev': { role: 'editor', folderId: 'root-folder' }, 'peer@test.dev': { role: 'editor', folderId: 'peer-folder' } } };
  const d = await device(drive);
  await sync(d, config); eq(titles(await rows(d)), ['theirs.pdf'], 'shared');
  await add(d, 'mine.txt', 'text/plain', 'x'); await sync(d, config);
  const mine = JSON.parse(drive.text(drive.live().find((x) => x.name === '_infodepo_index.json' && x.parents.includes('root-folder'))));
  eq(mine.items.map((i) => i.name), ['mine.txt'], 'my index');
  pi.content = Buffer.from(JSON.stringify({ ownerEmail: 'peer@test.dev', items: [{ ...entry, sharedWith: [] }] })).toString('base64');
  await sync(d, config); await sync(d, config);
  eq(titles(await rows(d)), ['mine.txt'], 'after unshare');
});

test('D7 two tabs syncing together upload once', async () => {
  const drive = new FakeDrive({ latencyMs: 30 }); const a = await device(drive);
  for (let i = 0; i < 3; i++) await add(a, `n${i}.md`, 'text/markdown', `t${i}`);
  await call(a, 'addDesk', 'D', 'me@test.dev');
  const tab = await openTab(a.ctx);
  await Promise.all([sync(a), sync(tab)]); await sync(a);
  eq(drive.live().map((f) => f.name).sort(), ['D.desk.json', '_infodepo_index.json', 'n0.md', 'n1.md', 'n2.md'], 'drive files');
  eq((await rows(a)).items.length, 3, 'rows');
});

test('two different files with the same name both survive', async () => {
  const drive = new FakeDrive(); const a = await device(drive); const b = await device(drive);
  await add(a, 'Untitled.md', 'text/markdown', 'first'); await add(a, 'Untitled.md', 'text/markdown', 'second');
  await sync(a); await sync(b); await sync(a); await sync(b);
  eq(drive.named(/^Untitled/).map((f) => drive.text(f)).sort(), ['first', 'second'], 'Drive');
  for (const d of [a, b]) eq((await rows(d)).items.map((i) => i.text).sort(), ['first', 'second'], 'rows');
});

test('an edit made while uploading stays pending and uploads next', async () => {
  const drive = new FakeDrive(); const d = await device(drive);
  await add(d, 'n.md', 'text/markdown', 'one'); await sync(d);
  const key = (await rows(d)).items[0].driveId;
  const edit = (t) => d.evaluate(([k, x]) => window.__t.hook.updateItem(k, window.__t.blob(x, 'text/markdown'), 'text/markdown'), [key, t]);
  await edit('two');
  drive.fault(async () => { await new Promise((r) => setTimeout(r, 20)); await edit('three'); }, (r) => r.method === 'PATCH' && r.name === 'n.md');
  await sync(d); await sync(d);
  eq(drive.text(drive.named(/^n\.md$/)[0]), 'three', 'Drive text');
});

test('a device with new items keeps index entries it has not pulled yet', async () => {
  const drive = new FakeDrive(); const a = await device(drive); const b = await device(drive);
  await add(a, 'a.txt', 'text/plain', 'a'); await sync(a);
  await add(b, 'b.txt', 'text/plain', 'b'); await sync(b);
  eq(drive.index().items.map((i) => i.name).sort(), ['a.txt', 'b.txt'], 'index');
});

test('tag and share edits reach the other device without re-uploading the file', async () => {
  const drive = new FakeDrive(); const a = await device(drive); const b = await device(drive);
  await add(a, 'big.pdf', 'application/pdf', 'PDF'); await sync(a); await sync(b);
  const k = (await rows(a)).items[0].driveId;
  await call(a, 'setRecordTags', k, 'books', ['math']); await call(a, 'setItemSharedWith', k, 'books', ['v@test.dev']);
  drive.resetStats(); await sync(a); eq(drive.stats().uploads, 0, 'uploads');
  await sync(b);
  const r = (await rows(b)).items[0]; eq(r.tags, ['math'], 'tags'); eq(r.sharedWith, ['v@test.dev'], 'shares');
});

test('text edits propagate to the other device', async () => {
  const drive = new FakeDrive(); const a = await device(drive); const b = await device(drive);
  await add(a, 'n.md', 'text/markdown', 'one'); await sync(a); await sync(b);
  const k = (await rows(b)).items[0].driveId;
  await b.evaluate((key) => window.__t.hook.updateItem(key, window.__t.blob('two', 'text/markdown'), 'text/markdown'), k);
  await sync(b); await sync(a);
  eq((await rows(a)).items.map((i) => i.text), ['two'], 'A');
});

test('new desk with new items resolves on the other device', async () => {
  const drive = new FakeDrive({ latencyMs: 15 }); const a = await device(drive); const b = await device(drive);
  const id = await add(a, 'n.md', 'text/markdown', 'x');
  const k = await call(a, 'addDesk', 'D', 'me@test.dev');
  await call(a, 'setDeskLayout', k, { [`drive:${id}`]: { x: 5, y: 6 } });
  await sync(a); await sync(b);
  const r = await rows(b);
  eq(Object.keys(r.desks[0].layout), [`drive:${r.items[0].driveId}`], 'layout keys');
});

test('PDF annotations round-trip; PDFs without any upload nothing extra', async () => {
  const drive = new FakeDrive(); const a = await device(drive); const b = await device(drive);
  await add(a, 'p.pdf', 'application/pdf', 'P'); await add(a, 'q.pdf', 'application/pdf', 'Q');
  await sync(a); await sync(b);
  const pa = (await rows(a)).items.find((i) => i.name === 'p.pdf');
  await call(a, 'putPdfAnnotationsForItem', pa.driveId, 'books', [{ id: 1 }]);
  await sync(a); await sync(b); await sync(a);
  eq(drive.named(/annotations\.json$/).length, 1, 'files');
  eq((await rows(b)).annotations.map((x) => x.annotations), [[{ id: 1 }]], 'B');
});

test('changing a cover replaces it everywhere and leaves one cover on Drive', async () => {
  const drive = new FakeDrive(); const a = await device(drive); const b = await device(drive);
  await add(a, 'p.pdf', 'application/pdf', 'P'); await sync(a);
  const k = (await rows(a)).items[0].driveId;
  await setCover(a, k, 'books', 'one'); await sync(a); await sync(b);
  const before = (await rows(b)).items[0]; ok(before.hasCover, 'first cover on B');
  await setCover(a, k, 'books', 'two'); await sync(a); await sync(b);
  const covers = drive.named(/infodepo-cover/);
  eq(covers.map((f) => drive.text(f)), ['two'], 'Drive'); eq((await rows(b)).items[0].coverImageDriveId, covers[0].id, 'B');
});

test('repairs duplicates left by the old version', async () => {
  const drive = new FakeDrive(); const d = await device(drive);
  const gid = await upload(d, 'photo.png', 'image/png', 'px');
  const k = await call(d, 'addDesk', 'D', 'me@test.dev');
  // The old bug: an empty copy of the image in `books`, keyed by the same Drive file.
  await d.evaluate((id) => new Promise((res) => {
    const open = indexedDB.open('InfoDepo');
    open.onsuccess = () => {
      const tx = open.result.transaction(['books', 'images'], 'readwrite');
      const img = tx.objectStore('images'); const get = img.get(id);
      get.onsuccess = () => { img.delete(id); img.put({ ...get.result, driveId: 'local:images:x', tags: ['a'] }); };
      tx.objectStore('books').put({ driveId: id, driveFileId: id, name: 'photo.png', type: 'image/png', data: null, size: 0, tags: ['b'], sharedWith: [], ownerEmail: '', modifiedTime: new Date(), localModifiedAt: new Date() });
      tx.oncomplete = () => { open.result.close(); res(); };
    };
  }), gid);
  await call(d, 'setDeskLayout', k, { [`drive:${gid}`]: { x: 1, y: 2 } });
  await sync(d);
  const r = await rows(d);
  eq(r.items.map((i) => [i.store, i.text, i.tags]), [['images', 'px', ['a', 'b']]], 'rows');
  eq(Object.keys(r.desks[0].layout), [`drive:${r.items[0].driveId}`], 'desk layout');
});

test('switching to another Drive folder does not delete local items', async () => {
  const drive = new FakeDrive(); const d = await device(drive);
  await add(d, 'a.pdf', 'application/pdf', 'A'); await sync(d);
  drive.put({ id: 'other', name: 'other', mimeType: 'application/vnd.google-apps.folder', parents: [] });
  const tab = await openTab(d.ctx, '?folder=other');
  await sync(tab); await tab.evaluate(() => localStorage.clear()); await sync(tab);
  eq(titles(await rows(tab)), ['a.pdf'], 'rows');
});

test('file trashed directly in Drive: local copy is kept, not re-uploaded', async () => {
  const drive = new FakeDrive(); const a = await device(drive); const b = await device(drive);
  await add(a, 'a.pdf', 'application/pdf', 'A'); await sync(a); await sync(b);
  const f = drive.named(/^a\.pdf$/)[0]; f.trashed = true; drive.changes.push({ fileId: f.id });
  await sync(a); await sync(b); await sync(a);
  eq((await rows(a)).items.map((i) => i.text), ['A'], 'A keeps its copy');
  eq((await rows(b)).items, [], 'B drops its empty tile'); eq(drive.index().items, [], 'index');
  eq(drive.named(/^a\.pdf$/).length, 0, 'Drive');
});

test('a failed download is retried by the next sync', async () => {
  const drive = new FakeDrive(); const d = await device(drive); await sync(d);
  const f = drive.put({ name: 'dropped.md', mimeType: 'text/markdown' }, 'hand-placed');
  drive.fault('forbidden', (r) => r.id === f.id, 1);
  await sync(d); eq((await rows(d)).items.length, 0, 'first try');
  await sync(d); eq((await rows(d)).items.map((i) => i.text), ['hand-placed'], 'second try');
});

test('an unreadable index is never overwritten', async () => {
  const drive = new FakeDrive(); const a = await device(drive); const b = await device(drive);
  await add(a, 'a.txt', 'text/plain', 'a'); await sync(a); await add(b, 'b.txt', 'text/plain', 'b');
  drive.fault('forbidden', (r) => r.name === '_infodepo_index.json' && r.method === 'GET', 1);
  await b.evaluate(() => window.__t.sync().catch(() => {}));
  eq(drive.index().items.map((i) => i.name), ['a.txt'], 'index'); await sync(b);
  eq(drive.index().items.map((i) => i.name).sort(), ['a.txt', 'b.txt'], 'index after retry');
});

test('same channel added on two devices becomes one', async () => {
  const drive = new FakeDrive(); const a = await device(drive); const b = await device(drive);
  const ch = { channelId: 'UC1', name: 'Chan', handle: '@c', videos: [], ownerEmail: 'me@test.dev' };
  await call(a, 'addChannel', ch); await call(b, 'addChannel', ch);
  await sync(a); await sync(b); await sync(b); await sync(a);
  eq(drive.named(/channel\.json$/).length, 1, 'files');
  for (const d of [a, b]) eq((await rows(d)).channels.length, 1, 'rows');
});

test('viewer: own desks sync, shared items arrive and are pruned', async () => {
  const drive = new FakeDrive(); const owner = await device(drive);
  drive.put({ id: 'viewer-folder', name: 'v', mimeType: 'application/vnd.google-apps.folder', parents: [] });
  const config = { users: { 'me@test.dev': { role: 'editor', folderId: 'root-folder' }, 'v@test.dev': { role: 'viewer', folderId: 'viewer-folder' } } };
  await add(owner, 'n.md', 'text/markdown', 'shared text'); await sync(owner);
  const k = (await rows(owner)).items[0].driveId;
  await call(owner, 'setItemSharedWith', k, 'notes', ['v@test.dev']); await sync(owner);
  const v = await device(drive, '?email=v@test.dev&folder=viewer-folder');
  const vsync = () => v.evaluate(async (cfg) => {
    const { runViewerDeskSyncPipeline } = await window.__t.import('/utils/libraryDriveSync.js');
    const { syncSharedFromPeers } = await window.__t.import('/utils/peerSync.js');
    const io = { ...window.__t.helpers(), accessToken: 't', myEmail: window.__t.EMAIL, lazyBooks: true };
    const r = await runViewerDeskSyncPipeline({ ...io, folderId: window.__t.FOLDER, ownerEmail: window.__t.EMAIL });
    await syncSharedFromPeers({ ...io, config: cfg }); return r;
  }, config);
  await call(v, 'addDesk', 'Mine', 'v@test.dev');
  await vsync(); await vsync();
  let r = await rows(v); eq(r.items.map((i) => [i.text, i.ownerEmail]), [['shared text', 'me@test.dev']], 'shared'); eq(r.desks.length, 1, 'desks');
  eq(drive.named(/Mine\.desk/).length, 1, 'desk files');
  await call(owner, 'setItemSharedWith', k, 'notes', []); await sync(owner); await vsync();
  r = await rows(v); eq(r.items.length, 0, 'after unshare'); eq(r.desks.length, 1, 'desks kept');
});

test('duplicate finder lists extra copies and trashes only the chosen ones', async () => {
  const drive = new FakeDrive(); const d = await device(drive);
  await add(d, 'a.txt', 'text/plain', 'same'); await sync(d);
  const copy = drive.put({ name: 'a.txt', mimeType: 'text/plain' }, 'same');
  drive.put({ name: 'a.txt', mimeType: 'text/plain' }, 'different');
  const cover = drive.put({ name: 'a.txt.infodepo-cover.png', mimeType: 'image/png' }, 'old');
  const res = await d.evaluate(async () => {
    const m = await window.__t.import('/utils/driveDuplicates.js');
    const io = { ...window.__t.helpers(), accessToken: 't', folderId: window.__t.FOLDER, ownerEmail: window.__t.EMAIL };
    const found = await m.findDriveDuplicates(io);
    return { found, done: await m.trashDriveDuplicates(found, io) };
  });
  eq(res.found.map((f) => f.id).sort(), [copy.id, cover.id].sort(), 'found'); eq(res.done.trashed, 2, 'trashed');
  eq(drive.named(/^a\.txt$/).length, 2, 'original and the different file remain');
});

test('app UI: startup sync, Sync button, duplicate finder and tile upload', async () => {
  const drive = new FakeDrive(); drive.put({ name: 'existing.md', mimeType: 'text/markdown' }, 'from drive');
  const d = await device(drive, '', { open: false }); const errors = [];
  d.on('pageerror', (e) => { if (!/tailwind/.test(e.message)) errors.push(e.message); });
  await d.ctx.route((u) => !u.href.startsWith(base) && !u.protocol.startsWith('blob'), (r) => r.abort());
  await d.ctx.addInitScript(() => {
    window.google = { accounts: { oauth2: { initTokenClient: () => ({ requestAccessToken() {} }), revoke() {} } } };
    const scope = 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.readonly openid https://www.googleapis.com/auth/userinfo.email';
    localStorage.setItem('infodepo_drive_folder_id', 'root-folder');
    window.__seed = import('/utils/driveOAuthStorage.js').then((m) => m.saveStoredAccessToken('test-client', scope, 'tok', 3600));
  });
  await d.goto(base); await d.evaluate(() => window.__seed); await d.goto(base);
  const syncButton = d.getByRole('button', { name: 'Sync', exact: true });
  await syncButton.waitFor({ timeout: 8000 });
  await d.waitForFunction(() => new Promise((res) => { const o = indexedDB.open('InfoDepo'); o.onsuccess = () => { const q = o.result.transaction('notes').objectStore('notes').count(); q.onsuccess = () => { o.result.close(); res(q.result === 1); }; }; }), null, { timeout: 8000 });
  await syncButton.waitFor({ timeout: 8000 }); await syncButton.click(); await syncButton.waitFor({ timeout: 8000 });
  eq(drive.named(/^existing\.md$/).length, 1, 'files');

  drive.put({ name: 'existing.md', mimeType: 'text/markdown' }, 'from drive');
  d.on('dialog', (dlg) => dlg.accept());
  await d.getByTitle('System settings').click();
  await d.getByRole('button', { name: 'Find duplicates' }).click();
  await d.getByRole('button', { name: 'Move 1 to trash' }).click();
  await d.getByText('Moved 1 to trash.').waitFor({ timeout: 8000 });
  eq(drive.named(/^existing\.md$/).length, 1, 'files after cleanup');

  // A new image is local until its tile's Upload button is pressed.
  await d.goto(base); await syncButton.waitFor({ timeout: 8000 });
  await d.locator('input[type=file][accept*=image]').first().setInputFiles({ name: 'pic.png', mimeType: 'image/png', buffer: Buffer.from('px') });
  const picUpload = d.locator('.group', { hasText: 'pic.png' }).locator('[title="Upload to Google Drive"]').first();
  await picUpload.waitFor({ state: 'attached', timeout: 8000 });
  await picUpload.dispatchEvent('click');
  for (let i = 0; i < 80 && !drive.index()?.items.some((e) => e.name === 'pic.png'); i++) await new Promise((r) => setTimeout(r, 100));
  eq(drive.named(/^pic\.png$/).length, 1, 'uploaded image'); ok(drive.index().items.some((e) => e.name === 'pic.png'), 'image is in the index');
  eq(drive.index().ownerEmail, 'me@test.dev', 'index owner');
  eq(errors, [], 'page errors');
});

let failed = 0;
const run = ({ name, fn }) => contexts.run([], async () => {
  try { await fn(); console.log(`✅  ${name}`); }
  catch (e) { failed++; console.log(`❌  ${name}\n      ${e.message.split('\n')[0]}`); }
  await Promise.all(contexts.getStore().map((c) => c.close()));
});
// If the page cannot load at all, say why once instead of failing every scenario.
await run({ name: 'harness page loads', fn: async () => { await device(new FakeDrive()); } });
if (failed) { await browser.close(); await server.close(); process.exit(1); }
const selected = tests.filter((t) => t.name.includes(filter));
// The timing scenario runs alone; the rest are independent (own fake Drive, own contexts).
for (const t of selected.filter((t) => t.name.startsWith('150'))) await run(t);
const queue = selected.filter((t) => !t.name.startsWith('150'));
const workers = Math.max(1, Math.min(4, Math.floor(os.cpus().length / 2)));
await Promise.all(Array.from({ length: workers }, async () => { while (queue.length) await run(queue.shift()); }));
console.log(failed ? `\n${failed} failed` : '\nAll passed');
await browser.close(); await server.close();
process.exit(failed ? 1 : 0);
