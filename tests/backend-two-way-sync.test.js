import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const syncSource = await fs.readFile(new URL('../src/core/sync.js', import.meta.url), 'utf8');

function makeData(logIds, settings = {}) {
  return {
    vehicles: [{ id: 'v1', make: 'Test', model: 'Car', currentOdometer: 1000 }],
    logs: logIds.map(id => ({ id, vehicleId: 'v1', type: 'fuel', odometer: 1000, liters: 10, cost: 20 })),
    settings: { backendAutoBackup: true, language: 'zh', currency: '$', activeVehicleId: 'v1', ...settings },
  };
}

// In-memory mock of the FuelMate backend: versioned full-JSON backups.
function makeBackend() {
  const versions = [];
  let counter = 0;
  const posts = [];
  const meta = v => ({
    id: v.id,
    receivedAt: v.receivedAt,
    vehiclesCount: v.data.vehicles.length,
    logsCount: v.data.logs.length,
  });
  return {
    versions,
    posts,
    pushExternal(data) {
      counter += 1;
      const version = { id: `backup-${counter}`, receivedAt: new Date().toISOString(), data: JSON.parse(JSON.stringify(data)) };
      versions.unshift(version);
      return version;
    },
    latest() { return versions[0] || null; },
    async fetch(url, options = {}) {
      const path = new URL(url).pathname;
      const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });
      if (path === '/api/v1/backups') return reply(200, { ok: true, backups: versions.map(meta) });
      if (path === '/api/v1/backup/latest') {
        return versions.length ? reply(200, JSON.parse(JSON.stringify(versions[0].data))) : reply(404, { error: 'no_backup_yet' });
      }
      if (path === '/api/v1/backup' && options.method === 'POST') {
        posts.push(options.body);
        const version = this.pushExternal(JSON.parse(options.body));
        return reply(200, { ok: true, ...meta(version) });
      }
      return reply(404, { error: 'not_found' });
    },
  };
}

function loadSync({ data = makeData(['l1']), backend = makeBackend(), storage = new Map(), confirmResult = true } = {}) {
  if (!storage.has('fuelmate_backend_token')) storage.set('fuelmate_backend_token', 'test-token');
  storage.set('fuelmate_backend_url', 'https://backend.example.test');
  const store = {
    data: JSON.parse(JSON.stringify(data)),
    async addLog(log) { this.data.logs.push(log); },
    async updateLog() {},
    async deleteLog() {},
    async importData(imported, { overwrite } = {}) {
      assert.equal(overwrite, true);
      this.data = JSON.parse(JSON.stringify(imported));
    },
    async saveData() {},
  };
  const context = vm.createContext({
    localStorage: {
      getItem: key => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => { storage.set(key, String(value)); },
      removeItem: key => { storage.delete(key); },
    },
    fetch: (url, options) => backend.fetch(url, options),
    store,
    utils: { validateImportData: () => ({ ok: true }) },
    ui: { render() {} },
    document: { readyState: 'complete', addEventListener() {} },
    confirm: () => confirmResult,
    setTimeout, clearTimeout,
    AbortSignal, JSON, Date, URL, Promise,
  });
  vm.runInContext(syncSource, context);
  const sync = vm.runInContext('FuelMateBackendSync', context);
  return { sync, context, store, backend, storage };
}

const tick = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));
const logIds = store => store.data.logs.map(l => l.id).sort();

test('(a) backend newer + local clean auto-restores on open', async () => {
  const { sync, store, backend } = loadSync();
  await sync.backupToBackend(); // base = backup-1
  assert.equal(sync.getBase().id, 'backup-1');
  backend.pushExternal(makeData(['l1', 'l2'])); // e.g. Muse entered l2
  const result = await sync.syncOnOpen({ force: true });
  assert.equal(result.status, 'restored');
  assert.deepEqual(logIds(store), ['l1', 'l2']);
  assert.equal(sync.getBase().id, 'backup-2');
});

test('(b) local dirty + backend newer: conflict, neither side overwritten', async () => {
  const { sync, store, backend } = loadSync();
  await sync.backupToBackend();
  store.data.logs.push({ id: 'local-only', vehicleId: 'v1', type: 'fuel' });
  backend.pushExternal(makeData(['l1', 'backend-only']));
  const result = await sync.syncOnOpen({ force: true });
  assert.equal(result.status, 'conflict');
  assert.deepEqual(logIds(store), ['l1', 'local-only']);
  assert.equal(backend.latest().data.logs.length, 2);
  assert.ok(sync.getConflict());
});

test('(c) push is blocked when the backend moved; backend latest unchanged', async () => {
  const { sync, store, backend } = loadSync();
  await sync.backupToBackend();
  backend.pushExternal(makeData(['l1', 'backend-only']));
  const postsBefore = backend.posts.length;
  store.data.logs.push({ id: 'local-only', vehicleId: 'v1', type: 'fuel' });
  await assert.rejects(sync.backupToBackend(), /sync_conflict/);
  assert.equal(backend.posts.length, postsBefore);
  assert.equal(backend.latest().id, 'backup-2');
  assert.deepEqual(backend.latest().data.logs.map(l => l.id), ['l1', 'backend-only']);
});

test('(d) normal add auto-backs up and updates the base', async () => {
  const { sync, context, backend } = loadSync();
  await sync.backupToBackend();
  await context.store.addLog({ id: 'l2', vehicleId: 'v1', type: 'fuel', odometer: 1100, liters: 9, cost: 18 });
  await tick();
  assert.equal(backend.latest().id, 'backup-2');
  assert.deepEqual(backend.latest().data.logs.map(l => l.id).sort(), ['l1', 'l2']);
  assert.equal(sync.getBase().id, 'backup-2');
  assert.equal(sync.getAutoBackupError(), '');
  // The token and any AI key never enter a backup payload.
  assert.ok(!backend.posts.at(-1).includes('test-token'));
});

test('(e) empty local copy auto-restores after token is saved', async () => {
  const backend = makeBackend();
  backend.pushExternal(makeData(['l1', 'l2']));
  const { sync, store } = loadSync({
    data: { vehicles: [], logs: [], settings: { language: 'zh' } },
    backend,
  });
  const result = await sync.syncOnOpen({ force: true });
  assert.equal(result.status, 'restored');
  assert.deepEqual(logIds(store), ['l1', 'l2']);
  assert.equal(sync.getBase().id, 'backup-1');
});

test('(f) legacy first run never silently overwrites local data', async () => {
  // No base, no lastSync, local differs from backend: conflict, local intact.
  const backend = makeBackend();
  backend.pushExternal(makeData(['l1', 'backend-only']));
  const first = loadSync({ backend });
  const result = await first.sync.syncOnOpen({ force: true });
  assert.equal(result.status, 'conflict');
  assert.deepEqual(logIds(first.store), ['l1']);

  // Local already identical to backend: base is adopted, no restore needed.
  const backend2 = makeBackend();
  backend2.pushExternal(makeData(['l1']));
  const second = loadSync({ backend: backend2 });
  const adopted = await second.sync.syncOnOpen({ force: true });
  assert.equal(adopted.status, 'adopted');
  assert.equal(second.sync.getBase().id, 'backup-1');

  // Backend is still this device's own last push, local has unsynced edits:
  // normal flow keeps working — adding a record pushes without manual steps.
  const backend3 = makeBackend();
  backend3.pushExternal(makeData(['l1']));
  const storage = new Map([['fuelmate_backend_last_sync', JSON.stringify({ id: 'backup-1', direction: 'backup' })]]);
  const third = loadSync({ data: makeData(['l1', 'unsynced']), backend: backend3, storage });
  const checked = await third.sync.syncOnOpen({ force: true });
  assert.equal(checked.status, 'local-changes');
  await third.context.store.addLog({ id: 'l3', vehicleId: 'v1', type: 'fuel' });
  await tick();
  assert.deepEqual(backend3.latest().data.logs.map(l => l.id).sort(), ['l1', 'l3', 'unsynced']);
  assert.equal(third.sync.getBase().id, backend3.latest().id);
});

test('conflict resolution: keep local force-pushes, use backend restores', async () => {
  const keep = loadSync();
  await keep.sync.backupToBackend();
  keep.store.data.logs.push({ id: 'local-only', vehicleId: 'v1', type: 'fuel' });
  keep.backend.pushExternal(makeData(['l1', 'backend-only']));
  await keep.sync.syncOnOpen({ force: true });
  const kept = await keep.sync.resolveConflictKeepLocal();
  assert.equal(kept.status, 'pushed');
  assert.deepEqual(keep.backend.latest().data.logs.map(l => l.id).sort(), ['l1', 'local-only']);
  assert.equal(keep.sync.getConflict(), null);

  const use = loadSync();
  await use.sync.backupToBackend();
  use.store.data.logs.push({ id: 'local-only', vehicleId: 'v1', type: 'fuel' });
  use.backend.pushExternal(makeData(['l1', 'backend-only']));
  await use.sync.syncOnOpen({ force: true });
  const used = await use.sync.resolveConflictUseBackend();
  assert.equal(used.status, 'restored');
  assert.deepEqual(logIds(use.store), ['backend-only', 'l1']);
  assert.equal(use.sync.getConflict(), null);
});

test('an empty local copy cannot wipe the backend by pushing', async () => {
  const backend = makeBackend();
  backend.pushExternal(makeData(['l1']));
  const { sync } = loadSync({ data: { vehicles: [], logs: [], settings: { language: 'zh' } }, backend });
  await assert.rejects(sync.backupToBackend(), /sync_conflict/);
  assert.equal(backend.latest().data.logs.length, 1);
});

test('(g) base survives a reload; SW cache bumped and sync.js precached', async () => {
  const first = loadSync();
  await first.sync.backupToBackend();
  const second = loadSync({ backend: first.backend, storage: first.storage });
  const result = await second.sync.syncOnOpen({ force: true });
  assert.equal(result.status, 'up-to-date');

  const sw = await fs.readFile(new URL('../public/sw.js', import.meta.url), 'utf8');
  assert.match(sw, /fuelmate-cache-v56/);
  assert.match(sw, /src\/core\/sync\.js/);
  assert.match(sw, /cache miss|network/i); // v51 network fallback kept (comment/behaviour below)
  assert.match(sw, /fetch\(key, \{ cache: 'no-store' \}\)/);

  const settings = await fs.readFile(new URL('../src/ui/pages/settings.js', import.meta.url), 'utf8');
  assert.match(settings, /backend-sync-conflict/);
  const data = await fs.readFile(new URL('../src/ui/actions/data.js', import.meta.url), 'utf8');
  assert.match(data, /sync_conflict/);
  assert.match(data, /syncOnOpen\(\{ force: true \}\)/);
});

test('(h) never-synced placeholder-only copy auto-restores instead of conflicting', async () => {
  const backend = makeBackend();
  backend.pushExternal(makeData(['l1', 'l2']));
  const seed = { vehicles: [{ id: 'seed', make: '1', model: '1', year: '2026', currentOdometer: 1 }], logs: [], settings: { language: 'zh' } };
  const { sync, store } = loadSync({ data: seed, backend });
  const result = await sync.syncOnOpen({ force: true });
  assert.equal(result.status, 'restored');
  assert.deepEqual(logIds(store), ['l1', 'l2']);
});

test('(i) placeholder-only copy auto-restores even with stale base/last-sync markers', async () => {
  const backend = makeBackend();
  backend.pushExternal(makeData(['l1', 'l2']));
  const seed = { vehicles: [{ id: 'seed', make: '1', model: '1', year: '2026', currentOdometer: 1 }], logs: [], settings: { language: 'zh' } };
  const storage = new Map([
    ['fuelmate_backend_sync_base', JSON.stringify({ id: 'backup-1', hash: 'stale' })],
    ['fuelmate_backend_last_sync', JSON.stringify({ id: 'backup-1', direction: 'restore' })],
  ]);
  const { sync, store } = loadSync({ data: seed, backend, storage });
  const result = await sync.syncOnOpen({ force: true });
  assert.equal(result.status, 'restored');
  assert.deepEqual(logIds(store), ['l1', 'l2']);
});
