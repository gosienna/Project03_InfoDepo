/** In-memory stand-in for the parts of Google Drive v3 the app uses. */
export class FakeDrive {
  constructor({ latencyMs = 0 } = {}) {
    this.files = new Map();
    this.changes = [];
    this.faults = [];      // { match(req), kind, times }
    this.latencyMs = latencyMs;
    this.clock = Date.now();
    this.nextId = 1;
    this.resetStats();
    this.files.set('root-folder', this.#file({ id: 'root-folder', name: 'InfoDepo', mimeType: 'application/vnd.google-apps.folder', parents: [] }));
  }

  resetStats() { this.log = []; }
  stats() {
    const of = (f) => this.log.filter(f).length;
    return {
      requests: this.log.length,
      downloads: of((r) => r.method === 'GET' && r.query.get('alt') === 'media' && r.name !== '_infodepo_index.json'),
      uploads: of((r) => r.path.startsWith('/upload/') && r.name !== '_infodepo_index.json'),
      indexWrites: of((r) => r.path.startsWith('/upload/') && r.name === '_infodepo_index.json'),
    };
  }

  now() { this.clock = Math.max(Date.now(), this.clock + 1); return new Date(this.clock).toISOString(); }
  newId() { return `gid${String(this.nextId++).padStart(5, '0')}`; }
  #file(meta) { return { trashed: false, content: '', size: '0', modifiedTime: this.now(), permissions: [], ...meta }; }
  #touch(id, removed = false) { this.changes.push({ fileId: id, removed }); }

  put(meta, content = '') {
    const id = meta.id || this.newId();
    const f = this.#file({ parents: ['root-folder'], ...meta, id, content: Buffer.from(content).toString('base64'), size: String(Buffer.byteLength(content)) });
    this.files.set(id, f); this.#touch(id);
    return f;
  }
  remove(id) { this.files.delete(id); this.#touch(id, true); }
  live() { return [...this.files.values()].filter((f) => !f.trashed && f.id !== 'root-folder'); }
  named(re) { return this.live().filter((f) => re.test(f.name)); }
  text(f) { return Buffer.from(f.content, 'base64').toString(); }
  index() { const f = this.named(/^_infodepo_index\.json$/)[0]; return f ? JSON.parse(this.text(f)) : null; }
  fault(kind, match, times = 1) { this.faults.push({ kind, match, times }); }

  #out(f) { const { content, permissions, ...meta } = f; return { ...meta, md5Checksum: String(content.length) + content.slice(0, 40) }; }
  #err(status, message, reason) { return { status, json: { error: { code: status, message, errors: [{ reason: reason || 'x', message }] } } }; }

  async handle(req) {
    const url = new URL(req.url);
    const rec = { method: req.method, path: url.pathname, query: url.searchParams, body: req };
    const idIn = (/\/files\/([^/]+)/.exec(url.pathname) || [])[1];
    rec.id = idIn && decodeURIComponent(idIn);
    rec.name = req.metadata?.name || this.files.get(rec.id)?.name || '';
    this.log.push(rec);
    if (this.latencyMs) await new Promise((r) => setTimeout(r, this.latencyMs));
    const fault = this.faults.find((f) => f.times > 0 && f.match(rec));
    if (fault) {
      fault.times--;
      if (fault.kind === 'rate') return this.#err(403, 'User Rate Limit Exceeded', 'userRateLimitExceeded');
      if (fault.kind === 'forbidden') return this.#err(403, 'Insufficient permissions', 'insufficientFilePermissions');
      if (fault.kind === 'lost') { this.#route(rec); return { networkError: true }; }
      if (typeof fault.kind === 'function') await fault.kind(rec);
    }
    return this.#route(rec);
  }

  #route({ method, path, query, id, body }) {
    if (path.endsWith('/userinfo')) return { status: 200, json: { email: 'me@test.dev' } };
    if (path === '/drive/v3/files/generateIds') {
      return { status: 200, json: { ids: Array.from({ length: Number(query.get('count') || 10) }, () => this.newId()) } };
    }
    if (path === '/drive/v3/changes/startPageToken') return { status: 200, json: { startPageToken: String(this.changes.length) } };
    if (path === '/drive/v3/changes') {
      const from = Number(query.get('pageToken'));
      if (!Number.isInteger(from) || from > this.changes.length) return this.#err(400, 'Invalid page token');
      const seen = new Map(this.changes.slice(from).map((c) => [c.fileId, c]));
      return { status: 200, json: { newStartPageToken: String(this.changes.length), changes: [...seen.values()].map((c) => {
        const f = this.files.get(c.fileId);
        return f ? { fileId: c.fileId, removed: false, file: this.#out(f) } : { fileId: c.fileId, removed: true };
      }) } };
    }
    if (/\/permissions/.test(path)) {
      const f = this.files.get(id);
      if (!f) return this.#err(404, 'File not found');
      if (method === 'POST') { f.permissions.push(body.json); return { status: 200, json: { id: 'p' } }; }
      return { status: 200, json: { permissions: [] } };
    }
    if (method === 'GET' && !id) {
      const q = query.get('q') || '';
      if (q.includes('sharedWithMe')) return { status: 200, json: { files: [] } };
      const parent = (/'([^']+)' in parents/.exec(q) || [])[1];
      const name = (/name='((?:[^'\\]|\\.)*)'/.exec(q) || [])[1]?.replace(/\\'/g, "'");
      const files = this.live().filter((f) => (!parent || f.parents.includes(parent)) && (name === undefined || f.name === name));
      return { status: 200, json: { files: files.map((f) => this.#out(f)) } };
    }
    if (method === 'GET') {
      const f = this.files.get(id);
      if (!f) return this.#err(404, 'File not found');
      if (query.get('alt') === 'media') return { status: 200, b64: f.content, type: f.mimeType };
      return { status: 200, json: this.#out(f) };
    }
    if (method === 'DELETE') {
      if (!this.files.has(id)) return this.#err(404, 'File not found');
      for (const f of [...this.files.values()]) if (f.parents.includes(id)) this.remove(f.id);
      this.remove(id);
      return { status: 204 };
    }
    const meta = body.metadata || body.json || {};
    if (method === 'POST') {
      if (meta.id && this.files.has(meta.id)) return this.#err(409, 'A file already exists with the provided ID.', 'fileIdInUse');
      const f = this.#file({ parents: ['root-folder'], ...meta, id: meta.id || this.newId(), content: body.fileB64 || '', size: String(Buffer.from(body.fileB64 || '', 'base64').length) });
      this.files.set(f.id, f); this.#touch(f.id);
      return { status: 200, json: this.#out(f) };
    }
    if (method === 'PATCH') {
      const f = this.files.get(id);
      if (!f) return this.#err(404, 'File not found');
      Object.assign(f, meta, { id });
      if (body.fileB64 != null) { f.content = body.fileB64; f.size = String(Buffer.from(body.fileB64, 'base64').length); }
      const add = query.get('addParents'); const rm = query.get('removeParents');
      if (add || rm) f.parents = [...f.parents.filter((p) => !(rm || '').split(',').includes(p)), ...(add ? [add] : [])];
      f.modifiedTime = this.now(); this.#touch(id);
      return { status: 200, json: this.#out(f) };
    }
    return this.#err(500, `Unhandled ${method} ${path}`);
  }
}

/** Runs in the page: sends every googleapis request (or proxied one) to the fake. */
export const interceptFetch = () => {
  const real = window.fetch.bind(window);
  const b64 = async (blob) => {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let s = ''; for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s);
  };
  window.fetch = async (input, init = {}) => {
    let url = typeof input === 'string' ? input : input.url;
    if (url.startsWith('/.netlify/functions/google-api-proxy')) {
      url = `https://www.googleapis.com${new URL(url, location.href).searchParams.get('u')}`;
    }
    if (!url.startsWith('https://www.googleapis.com/')) return real(input, init);
    const req = { url, method: init.method || 'GET' };
    if (init.body instanceof FormData) {
      req.metadata = JSON.parse(await init.body.get('metadata').text());
      req.fileB64 = await b64(init.body.get('file'));
    } else if (typeof init.body === 'string') req.json = JSON.parse(init.body);
    const res = await window.__fakeDrive(req);
    if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (res.networkError) throw new TypeError('Failed to fetch');
    if (res.b64 != null) {
      const bytes = Uint8Array.from(atob(res.b64), (c) => c.charCodeAt(0));
      return new Response(bytes, { status: res.status, headers: { 'Content-Type': res.type } });
    }
    return new Response(res.json ? JSON.stringify(res.json) : null, { status: res.status, headers: { 'Content-Type': 'application/json' } });
  };
};
