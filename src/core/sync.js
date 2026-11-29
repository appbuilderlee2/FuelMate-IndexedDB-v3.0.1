// FuelMate backend sync: backup / restore through the FuelMate backend API.
// The backend token lives in localStorage under its own key, never in
// IndexedDB settings and never inside a backup — the same rule as the AI
// API keys (see src/core/invoice-ai.js). Backups are the app's own JSON
// export, so the backend validates them with the same rules as import.
const FuelMateBackendSync = (() => {
  const DEFAULT_URL = 'https://fuelmate-backend-usosuecm-workspace-smbh8e.cloady.io';
  const URL_KEY = 'fuelmate_backend_url';
  const TOKEN_KEY = 'fuelmate_backend_token';
  const LAST_SYNC_KEY = 'fuelmate_backend_last_sync';

  function read(key) {
    try { return localStorage.getItem(key) || ''; } catch (_) { return ''; }
  }
  function write(key, value) {
    try { localStorage.setItem(key, value); }
    catch (error) { throw new Error('storage_unavailable'); }
  }
  function remove(key) {
    try { localStorage.removeItem(key); } catch (_) {}
  }

  function getUrl() {
    return read(URL_KEY).trim() || DEFAULT_URL;
  }
  function setUrl(value) {
    const clean = String(value || '').trim().replace(/\/+$/, '');
    if (clean) write(URL_KEY, clean);
    else remove(URL_KEY);
  }
  function getToken() {
    return read(TOKEN_KEY).trim();
  }
  function setToken(value) {
    const clean = String(value || '').trim();
    if (clean) write(TOKEN_KEY, clean);
    else remove(TOKEN_KEY);
  }
  function clearToken() {
    remove(TOKEN_KEY);
  }

  function getLastSync() {
    try { return JSON.parse(read(LAST_SYNC_KEY) || 'null'); } catch (_) { return null; }
  }
  function setLastSync(info) {
    try { localStorage.setItem(LAST_SYNC_KEY, JSON.stringify(info)); } catch (_) {}
  }

  // Auto-backup after a record is saved: the store's log mutations are
  // wrapped once (see installAutoBackup) so every save path — fuel,
  // parking, service, trips, invoice import — backs up the same way.
  // Fire-and-forget: a backup must never block or break saving a record.
  // No token / disabled / already up to date means do nothing, silently.
  const AUTO_ERROR_KEY = 'fuelmate_backend_auto_backup_error';
  let autoBackupInstalled = false;
  let autoBackupInFlight = false;
  let autoBackupQueued = false;

  function isAutoBackupEnabled() {
    try { return typeof store !== 'undefined' && store?.data?.settings?.backendAutoBackup !== false; }
    catch (_) { return true; }
  }
  function getAutoBackupError() {
    return read(AUTO_ERROR_KEY) || '';
  }
  function setAutoBackupError(message) {
    try { localStorage.setItem(AUTO_ERROR_KEY, String(message || 'backend_error').slice(0, 240)); } catch (_) {}
  }
  function clearAutoBackupError() {
    remove(AUTO_ERROR_KEY);
  }

  function triggerAutoBackup() {
    if (!isAutoBackupEnabled() || !getToken()) return;
    if (autoBackupInFlight) { autoBackupQueued = true; return; }
    autoBackupInFlight = true;
    backupToBackend().then(
      () => { clearAutoBackupError(); },
      (error) => { setAutoBackupError(error?.message || 'backend_error'); },
    ).finally(() => {
      autoBackupInFlight = false;
      if (autoBackupQueued) { autoBackupQueued = false; triggerAutoBackup(); }
    });
  }

  function installAutoBackup() {
    if (autoBackupInstalled) return;
    if (typeof store === 'undefined' || !store || typeof store.addLog !== 'function') return;
    autoBackupInstalled = true;
    for (const method of ['addLog', 'updateLog', 'deleteLog']) {
      if (typeof store[method] !== 'function') continue;
      const original = store[method];
      store[method] = async function (...args) {
        const result = await original.apply(this, args);
        triggerAutoBackup();
        return result;
      };
    }
  }

  // The store is defined in a later script, so install once the page is
  // parsed rather than at load time.
  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', installAutoBackup);
    else installAutoBackup();
  }

  function normalizeUrl(value) {
    const clean = String(value || '').trim().replace(/\/+$/, '');
    if (!clean) return DEFAULT_URL;
    let url;
    try { url = new URL(clean); } catch (_) { throw new Error('invalid_url'); }
    if (url.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('invalid_url');
    if (url.username || url.password) throw new Error('invalid_url');
    return url.toString().replace(/\/$/, '');
  }

  // The backup payload is the app's own JSON export. Strip any AI key
  // defensively — the backend rejects payloads that carry one — and never
  // let the backend token into the payload: it is not part of store.data.
  function buildBackupPayload() {
    const payload = JSON.parse(JSON.stringify(store.data));
    if (payload && typeof payload === 'object' && payload.settings && typeof payload.settings === 'object') {
      delete payload.settings.aiApiKey;
    }
    return payload;
  }

  async function request(path, options = {}) {
    const token = getToken();
    if (!token) throw new Error('missing_token');
    const base = normalizeUrl(getUrl());
    let response;
    try {
      response = await fetch(`${base}${path}`, {
        method: options.method || 'GET',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: AbortSignal.timeout(60000),
      });
    } catch (_) {
      throw new Error('backend_unreachable');
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(
        response.status === 401 || response.status === 403 ? 'invalid_token'
          : response.status === 404 ? 'not_found'
          : 'backend_error'
      );
      error.status = response.status;
      error.detail = String(data?.error?.message || data?.message || data?.error || '').slice(0, 240);
      throw error;
    }
    return data;
  }

  async function backupToBackend() {
    const payload = buildBackupPayload();
    const result = await request('/api/v1/backup', { method: 'POST', body: payload });
    const info = {
      at: result.receivedAt || new Date().toISOString(),
      direction: 'backup',
      id: result.id || null,
      vehicles: result.vehiclesCount ?? (Array.isArray(payload.vehicles) ? payload.vehicles.length : 0),
      logs: result.logsCount ?? (Array.isArray(payload.logs) ? payload.logs.length : 0),
    };
    setLastSync(info);
    return { ...result, sync: info };
  }

  async function listBackups() {
    const result = await request('/api/v1/backups');
    return Array.isArray(result?.backups) ? result.backups : [];
  }

  async function restoreFromBackend() {
    const data = await request('/api/v1/backup/latest');
    const shown = await ui.importPayload(data, 'backend-latest', JSON.stringify(data).length, {
      onImported: (imported) => {
        setLastSync({
          at: new Date().toISOString(),
          direction: 'restore',
          id: null,
          vehicles: Array.isArray(imported.vehicles) ? imported.vehicles.length : 0,
          logs: Array.isArray(imported.logs) ? imported.logs.length : 0,
        });
      },
    });
    return shown;
  }

  async function testConnection() {
    return request('/api/v1/health');
  }

  return Object.freeze({
    DEFAULT_URL,
    getUrl, setUrl, getToken, setToken, clearToken,
    getLastSync, setLastSync,
    normalizeUrl, buildBackupPayload,
    backupToBackend, listBackups, restoreFromBackend, testConnection,
    isAutoBackupEnabled, triggerAutoBackup, installAutoBackup, getAutoBackupError,
  });
})();
