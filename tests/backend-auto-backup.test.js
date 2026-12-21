import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const syncSource = await fs.readFile(new URL('../src/core/sync.js', import.meta.url), 'utf8');

function loadSync({ settings = {}, token = '', fetchImpl, logImpls = {} } = {}) {
  const storage = new Map();
  if (token) storage.set('fuelmate_backend_token', token);
  storage.set('fuelmate_backend_url', 'https://backend.example.test');
  const fetchCalls = [];
  const context = vm.createContext({
    localStorage: {
      getItem: key => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => { storage.set(key, String(value)); },
      removeItem: key => { storage.delete(key); },
    },
    fetch: async (url, options) => {
      fetchCalls.push({ url, options });
      return fetchImpl ? fetchImpl(url, options) : {
        ok: true,
        status: 200,
        json: async () => ({ receivedAt: '2026-11-29T00:00:00.000Z', id: 'backup-1', vehiclesCount: 1, logsCount: 1 }),
      };
    },
    store: {
      data: {
        vehicles: [{ id: 'v1', make: 'Test', model: 'Car', currentOdometer: 1000 }],
        logs: [{ id: 'l1', vehicleId: 'v1', type: 'fuel', odometer: 1000, liters: 10, cost: 20 }],
        settings: { backendAutoBackup: true, language: 'en', ...settings },
      },
      addLog: logImpls.addLog || (async () => {}),
      updateLog: logImpls.updateLog || (async () => {}),
      deleteLog: logImpls.deleteLog || (async () => {}),
    },
    document: { readyState: 'complete', addEventListener() {} },
    AbortSignal,
    JSON, Date, URL, Promise,
  });
  vm.runInContext(syncSource, context);
  const sync = vm.runInContext('FuelMateBackendSync', context);
  return { sync, context, fetchCalls, storage };
}

const tick = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));

test('auto-backup does nothing without a token', async () => {
  const { context, fetchCalls } = loadSync();
  await context.store.addLog({ id: 'l2' });
  await tick();
  assert.equal(fetchCalls.length, 0);
});

test('auto-backup posts a backup after addLog when a token is set', async () => {
  const { sync, context, fetchCalls, storage } = loadSync({ token: 'test-token' });
  await context.store.addLog({ id: 'l2' });
  await tick();
  // Two-way sync checks the backend version before pushing.
  assert.equal(fetchCalls.length, 2);
  assert.equal(fetchCalls[0].url, 'https://backend.example.test/api/v1/backups');
  assert.equal(fetchCalls[1].url, 'https://backend.example.test/api/v1/backup');
  assert.equal(fetchCalls[1].options.method, 'POST');
  assert.equal(fetchCalls[1].options.headers.Authorization, 'Bearer test-token');
  const payload = JSON.parse(fetchCalls[1].options.body);
  assert.equal(payload.logs[0].id, 'l1');
  assert.ok(storage.has('fuelmate_backend_last_sync'));
  assert.equal(sync.getAutoBackupError(), '');
});

test('auto-backup is skipped when the setting is off', async () => {
  const { context, fetchCalls } = loadSync({ token: 'test-token', settings: { backendAutoBackup: false } });
  await context.store.addLog({ id: 'l2' });
  await tick();
  assert.equal(fetchCalls.length, 0);
});

test('updateLog and deleteLog also trigger auto-backup', async () => {
  const { context, fetchCalls } = loadSync({ token: 'test-token' });
  await context.store.updateLog({ id: 'l1' });
  await context.store.deleteLog('l1');
  await tick();
  assert.equal(fetchCalls.filter(c => c.options.method === 'POST').length, 2);
});

test('a failed auto-backup records an error and the next success clears it', async () => {
  let failNext = true;
  const { sync, context, fetchCalls } = loadSync({
    token: 'test-token',
    fetchImpl: async () => (failNext
      ? { ok: false, status: 500, json: async () => ({ error: { message: 'boom' } }) }
      : { ok: true, status: 200, json: async () => ({ receivedAt: '2026-11-29T00:00:00.000Z', id: 'backup-2', vehiclesCount: 1, logsCount: 1 }) }),
  });
  await context.store.addLog({ id: 'l2' });
  await tick();
  assert.equal(fetchCalls.length, 1);
  assert.equal(sync.getAutoBackupError(), 'backend_error');
  failNext = false;
  await context.store.addLog({ id: 'l3' });
  await tick();
  // Failed version check, then a successful check + push.
  assert.equal(fetchCalls.length, 3);
  assert.equal(sync.getAutoBackupError(), '');
});

test('a failed log save does not trigger a backup', async () => {
  const { context, fetchCalls } = loadSync({
    token: 'test-token',
    logImpls: { addLog: async () => { throw new Error('save failed'); } },
  });
  await assert.rejects(context.store.addLog({ id: 'l2' }), /save failed/);
  await tick();
  assert.equal(fetchCalls.length, 0);
});
