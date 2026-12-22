// FuelMate backend sync: two-way sync through the FuelMate backend API.
//
// The backend copy is the single source of truth; each device (home-screen
// PWA, Space-embedded copy, Muse entering records via the backend) holds a
// local copy based on one backend backup version. This module tracks that
// base version plus a fingerprint of the local data at sync time, so it can
// tell "backend moved, local clean" (safe to auto-restore) apart from "both
// sides changed" (never overwrite either side; ask the user).
//
// The backend token lives in localStorage under its own key, never in
// IndexedDB settings and never inside a backup — the same rule as the AI
// API keys (see src/core/invoice-ai.js). Backups are the app's own JSON
// export, so the backend validates them with the same rules as import.
const FuelMateBackendSync = (() => {
  const DEFAULT_URL = 'https://fuelmate-backend.alphaleebackup.workers.dev';
  const URL_KEY = 'fuelmate_backend_url';
  const TOKEN_KEY = 'fuelmate_backend_token';
  const LAST_SYNC_KEY = 'fuelmate_backend_last_sync';
  const BASE_KEY = 'fuelmate_backend_sync_base';
  const AUTO_ERROR_KEY = 'fuelmate_backend_auto_backup_error';

  // Device-local settings: preserved across an auto-restore and excluded
  // from the fingerprint, so changing appearance/language/AI options on one
  // device never looks like a data change or flips another device's prefs.
  const DEVICE_SETTING_KEYS = [
    'appearance', 'language', 'reduceTransparency',
    'aiInvoiceEnabled', 'aiProvider', 'aiModel', 'aiEndpoint',
    'aiRememberKey', 'aiApiKey',
    'backendAutoBackup', 'lastBackupDate',
    'nativeNotificationsEnabled', 'nativeNotificationNotifiedIds',
  ];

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
    const previous = getUrl();
    if (clean) write(URL_KEY, clean);
    else remove(URL_KEY);
    // A different backend means the tracked base version is meaningless.
    if (getUrl() !== previous) clearBase();
  }
  function getToken() {
    return read(TOKEN_KEY).trim();
  }
  function setToken(value) {
    const clean = String(value || '').trim();
    const previous = getToken();
    if (clean) write(TOKEN_KEY, clean);
    else remove(TOKEN_KEY);
    if (clean !== previous) clearBase();
  }
  function clearToken() {
    remove(TOKEN_KEY);
    clearBase();
  }

  function getLastSync() {
    try { return JSON.parse(read(LAST_SYNC_KEY) || 'null'); } catch (_) { return null; }
  }
  function setLastSync(info) {
    try { localStorage.setItem(LAST_SYNC_KEY, JSON.stringify(info)); } catch (_) {}
  }

  // The backend backup version this device's data is based on, plus the
  // fingerprint of the local data when it matched that version.
  function getBase() {
    try {
      const base = JSON.parse(read(BASE_KEY) || 'null');
      return base && typeof base === 'object' && base.id ? base : null;
    } catch (_) { return null; }
  }
  function setBase(id, hash) {
    if (!id) return;
    try {
      localStorage.setItem(BASE_KEY, JSON.stringify({ id, hash: hash || null, at: new Date().toISOString() }));
    } catch (_) {}
  }
  function clearBase() {
    remove(BASE_KEY);
    conflictInfo = null;
    hideConflictNotice();
  }

  function stableStringify(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
    if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
    const keys = Object.keys(value).sort();
    return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
  }

  // Fingerprint of a backup payload, normalised so the same data hashes the
  // same whether it came from local IndexedDB or from the backend JSON.
  function fingerprintData(payload) {
    const data = payload && typeof payload === 'object' ? payload : {};
    const settings = { ...(data.settings || {}) };
    for (const key of DEVICE_SETTING_KEYS) delete settings[key];
    const byId = list => (Array.isArray(list) ? [...list] : [])
      .sort((a, b) => String(a?.id ?? '').localeCompare(String(b?.id ?? '')));
    const text = stableStringify({
      vehicles: byId(data.vehicles),
      logs: byId(data.logs),
      settings,
    });
    // cyrb53: small, deterministic, good enough to spot local edits.
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < text.length; i++) {
      const ch = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
  }

  function isLocalEmpty() {
    try {
      return typeof store !== 'undefined' && !!store?.data
        && !(store.data.vehicles?.length) && !(store.data.logs?.length);
    } catch (_) { return false; }
  }

  // A never-synced copy holding only the placeholder vehicle created on
  // first open (make/model "1", no logs) has no real data to protect, so
  // it may auto-restore from the backend instead of raising a conflict.
  function isLocalSeedOnly() {
    try {
      const vehicles = store?.data?.vehicles;
      if (!Array.isArray(vehicles) || vehicles.length !== 1) return false;
      if (store.data.logs?.length) return false;
      const v = vehicles[0] || {};
      const placeholder = value => ['', '1'].includes(String(value ?? '').trim());
      return placeholder(v.make) && placeholder(v.model);
    } catch (_) { return false; }
  }

  // ---- user-visible notices ---------------------------------------------
  // A fixed banner above the bottom navigation, so a conflict is seen on
  // whichever page is open — not buried in Settings.
  let conflictInfo = null;
  function getConflict() { return conflictInfo; }
  function isZh() {
    try { return store?.data?.settings?.language === 'zh'; } catch (_) { return false; }
  }
  function bannerElement(id) {
    if (typeof document === 'undefined' || !document.body || typeof document.createElement !== 'function') return null;
    let el = typeof document.getElementById === 'function' ? document.getElementById(id) : null;
    if (!el) {
      el = document.createElement('div');
      el.id = id;
      el.setAttribute('role', 'alert');
      el.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:calc(92px + env(safe-area-inset-bottom, 0px));z-index:70;max-width:min(400px,calc(100% - 1.5rem));width:max-content;background:#7f1d1d;color:#fff;border-radius:14px;padding:12px 14px;font-size:13px;font-weight:700;box-shadow:0 10px 25px rgba(15,23,42,.35);display:flex;flex-direction:column;gap:8px;';
      document.body.appendChild(el);
    }
    return el;
  }
  function hideConflictNotice() {
    try {
      const el = typeof document !== 'undefined' && typeof document.getElementById === 'function'
        ? document.getElementById('fuelmate-sync-conflict') : null;
      if (el) el.style.display = 'none';
    } catch (_) {}
  }
  function showConflictNotice(info) {
    conflictInfo = info || conflictInfo || {};
    const el = bannerElement('fuelmate-sync-conflict');
    if (!el) return;
    const zh = isZh();
    el.replaceChildren();
    const text = document.createElement('div');
    text.textContent = zh
      ? '同步衝突：本機同後端都有新改動，未覆蓋任何一邊。'
      : 'Sync conflict: both this device and the backend changed. Nothing was overwritten.';
    el.appendChild(text);
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;';
    const makeButton = (label, handler) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.style.cssText = 'background:#fff;color:#7f1d1d;border:0;border-radius:9px;padding:6px 10px;font-size:12px;font-weight:800;';
      button.addEventListener('click', handler);
      return button;
    };
    row.appendChild(makeButton(zh ? '用後端版本' : 'Use backend version', () => { resolveConflictUseBackend().catch(() => {}); }));
    row.appendChild(makeButton(zh ? '保留本機' : 'Keep this device', () => { resolveConflictKeepLocal().catch(() => {}); }));
    row.appendChild(makeButton(zh ? '稍後' : 'Later', hideConflictNotice));
    el.appendChild(row);
    el.style.display = 'flex';
  }

  // In-app confirmation. Native confirm()/alert() are silently suppressed
  // inside the Muse Space iframe (WKWebView), which made the conflict
  // buttons look dead there; only fall back to confirm() when there is no
  // DOM to render into (tests).
  function askInApp(message, confirmLabel, cancelLabel) {
    if (typeof document === 'undefined' || !document.body
        || typeof document.createElement !== 'function') {
      return Promise.resolve(typeof confirm === 'function' ? !!confirm(message) : false);
    }
    return new Promise(resolve => {
      const overlay = document.createElement('div');
      overlay.style.cssText = 'position:fixed;inset:0;z-index:90;background:rgba(15,23,42,.55);display:flex;align-items:center;justify-content:center;padding:20px;';
      const box = document.createElement('div');
      box.style.cssText = 'background:#fff;color:#0f172a;border-radius:16px;padding:18px;max-width:360px;width:100%;font-size:15px;font-weight:700;line-height:1.5;box-shadow:0 20px 40px rgba(15,23,42,.35);';
      const text = document.createElement('div');
      text.textContent = message;
      box.appendChild(text);
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;gap:10px;margin-top:16px;';
      const done = value => { overlay.remove(); resolve(value); };
      const makeButton = (label, primary, value) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.style.cssText = primary
          ? 'flex:1;background:#0f766e;color:#fff;border:0;border-radius:12px;padding:12px;font-size:15px;font-weight:800;'
          : 'flex:1;background:#e2e8f0;color:#0f172a;border:0;border-radius:12px;padding:12px;font-size:15px;font-weight:800;';
        button.addEventListener('click', () => done(value));
        return button;
      };
      row.appendChild(makeButton(cancelLabel, false, false));
      row.appendChild(makeButton(confirmLabel, true, true));
      box.appendChild(row);
      overlay.appendChild(box);
      document.body.appendChild(overlay);
    });
  }

  function showSyncToast(message) {
    const el = bannerElement('fuelmate-sync-toast');
    if (!el) return;
    el.style.background = '#0f766e';
    el.replaceChildren();
    const text = document.createElement('div');
    text.textContent = message;
    el.appendChild(text);
    el.style.display = 'flex';
    if (typeof setTimeout === 'function') {
      clearTimeout(showSyncToast._timer);
      showSyncToast._timer = setTimeout(() => { el.style.display = 'none'; }, 3000);
    }
  }

  // ---- auto-backup after a record is saved -------------------------------
  // The store's log mutations are wrapped once (see installAutoBackup) so
  // every save path backs up the same way. Fire-and-forget: a backup must
  // never block or break saving a record. If the backend has moved since
  // this device's base version, the push is blocked (see backupToBackend)
  // and the conflict banner is shown instead of overwriting.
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

  // The Muse Space embeds this app in an iframe whose storage may not
  // persist between opens. The Space can hand over the backend URL/token
  // in the URL fragment (never sent to any server); adopt them, then strip
  // the fragment so the token does not linger in the address/history.
  function adoptFragmentCredentials() {
    try {
      if (typeof location === 'undefined' || !location.hash) return;
      const params = new URLSearchParams(location.hash.replace(/^#/, ''));
      const token = params.get('fuelmate_token');
      const backend = params.get('fuelmate_backend');
      if (!token && !backend) return;
      if (backend) setUrl(normalizeUrl(backend));
      if (token) setToken(token);
      if (typeof history !== 'undefined' && typeof history.replaceState === 'function') {
        history.replaceState(null, '', location.pathname + location.search);
      }
    } catch (_) {}
  }

  function installAutoBackup() {
    adoptFragmentCredentials();
    // Embedded in the Muse Space iframe, env(safe-area-inset-bottom)
    // reflects the host app's bottom bar and lifts the floating nav
    // mid-page. Inside an iframe the host already keeps us clear of it.
    try {
      if (typeof window !== 'undefined' && window.top !== window.self
          && typeof document !== 'undefined' && document.documentElement) {
        document.documentElement.style.setProperty('--safe-bottom', '10px');
        document.documentElement.style.setProperty('--safe-top', '0px');
      }
    } catch (_) {}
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
    // Run the open-time sync check once local data has actually loaded.
    // store.init is called by ui.init on DOMContentLoaded, after this
    // module's own DOMContentLoaded hook has wrapped it.
    if (typeof store.init === 'function' && !store.__fuelmateSyncInitWrapped) {
      store.__fuelmateSyncInitWrapped = true;
      const originalInit = store.init;
      store.init = async function (...args) {
        const result = await originalInit.apply(this, args);
        syncOnOpen().catch(() => {});
        return result;
      };
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') syncOnOpen().catch(() => {});
      });
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('online', () => syncOnOpen().catch(() => {}));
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
  function localFingerprint() {
    return fingerprintData(buildBackupPayload());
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
        signal: AbortSignal.timeout(options.timeoutMs || 60000),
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

  async function listBackups() {
    const result = await request('/api/v1/backups');
    return Array.isArray(result?.backups) ? result.backups : [];
  }
  async function latestBackupMeta() {
    const backups = await listBackups();
    return backups[0] || null;
  }

  function conflictError(latest) {
    const info = {
      latestId: latest?.id || null,
      vehicles: latest?.vehiclesCount ?? null,
      logs: latest?.logsCount ?? null,
      at: new Date().toISOString(),
    };
    showConflictNotice(info);
    const error = new Error('sync_conflict');
    error.conflict = info;
    return error;
  }

  async function backupToBackend(options = {}) {
    const payload = buildBackupPayload();
    const hash = fingerprintData(payload);
    if (!options.force) {
      // Never overwrite a backend version this device is not based on:
      // someone else (another device, or Muse) pushed since our base.
      const latest = await latestBackupMeta();
      if (latest) {
        const base = getBase();
        if (base && latest.id !== base.id) throw conflictError(latest);
        if (!base && getLastSync()?.id !== latest.id) {
          // Unknown base (first run after upgrade, or a fresh device):
          // only push if local data already matches the backend exactly.
          const remote = await request('/api/v1/backup/latest');
          if (fingerprintData(remote) !== hash) throw conflictError(latest);
          setBase(latest.id, hash);
        }
        if (isLocalEmpty() && (latest.logsCount > 0 || latest.vehiclesCount > 0)
            && !(getBase() && getBase().id === latest.id)) {
          // An empty local copy must not wipe the backend.
          throw conflictError(latest);
        }
      }
    }
    const result = await request('/api/v1/backup', { method: 'POST', body: payload });
    const info = {
      at: result.receivedAt || new Date().toISOString(),
      direction: 'backup',
      id: result.id || null,
      vehicles: result.vehiclesCount ?? (Array.isArray(payload.vehicles) ? payload.vehicles.length : 0),
      logs: result.logsCount ?? (Array.isArray(payload.logs) ? payload.logs.length : 0),
    };
    setLastSync(info);
    setBase(info.id, hash);
    conflictInfo = null;
    hideConflictNotice();
    clearAutoBackupError();
    return { ...result, sync: info };
  }

  // Replace local data with a backend payload the user (or the clean-local
  // auto-sync) has accepted. Device-local settings survive; the base
  // fingerprint is taken from the imported local data, not the raw payload,
  // because import normalises settings.
  async function applyBackendData(data, meta) {
    if (typeof utils !== 'undefined' && typeof utils.validateImportData === 'function') {
      if (!utils.validateImportData(data).ok) throw new Error('backend_error');
    }
    const preserved = {};
    for (const key of DEVICE_SETTING_KEYS) {
      if (store.data.settings && key in store.data.settings) preserved[key] = store.data.settings[key];
    }
    await store.importData(data, { overwrite: true });
    Object.assign(store.data.settings, preserved);
    if (typeof store.saveData === 'function') await store.saveData();
    setBase(meta?.id || null, localFingerprint());
    setLastSync({
      at: new Date().toISOString(),
      direction: 'restore',
      id: meta?.id || null,
      vehicles: Array.isArray(data.vehicles) ? data.vehicles.length : 0,
      logs: Array.isArray(data.logs) ? data.logs.length : 0,
    });
    conflictInfo = null;
    hideConflictNotice();
    clearAutoBackupError();
    try {
      if (typeof ui !== 'undefined' && typeof ui.closeModal === 'function'
          && store.data.vehicles?.length) ui.closeModal();
      if (typeof ui !== 'undefined' && typeof ui.render === 'function') ui.render();
    } catch (_) {}
  }

  async function autoRestore(latest, expectedHash) {
    // Re-check at apply time: the user may have edited while we fetched.
    const localMoved = () => !isLocalEmpty() && expectedHash && localFingerprint() !== expectedHash;
    if (localMoved()) {
      showConflictNotice({ latestId: latest.id, vehicles: latest.vehiclesCount ?? null, logs: latest.logsCount ?? null, at: new Date().toISOString() });
      return { status: 'conflict' };
    }
    const data = await request('/api/v1/backup/latest');
    if (localMoved()) {
      showConflictNotice({ latestId: latest.id, vehicles: latest.vehiclesCount ?? null, logs: latest.logsCount ?? null, at: new Date().toISOString() });
      return { status: 'conflict' };
    }
    await applyBackendData(data, latest);
    showSyncToast(isZh() ? '已同步後端最新記錄。' : 'Synced the latest records from the backend.');
    return { status: 'restored', id: latest.id };
  }

  // Open-time (and resume / token-save) check. Safe cases sync silently;
  // anything ambiguous leaves both sides untouched and shows the banner.
  let syncCheckInFlight = null;
  let lastSyncCheckAt = 0;
  function syncOnOpen(options = {}) {
    if (syncCheckInFlight) return syncCheckInFlight;
    if (!options.force && Date.now() - lastSyncCheckAt < 30000) {
      return Promise.resolve({ status: 'skipped' });
    }
    syncCheckInFlight = (async () => {
      lastSyncCheckAt = Date.now();
      if (!getToken() || typeof store === 'undefined' || !store?.data) return { status: 'skipped' };
      try {
        const latest = await latestBackupMeta();
        if (!latest) return { status: 'no-backend' };
        // Placeholder-only copy: nothing real to protect, whatever base or
        // last-sync markers an earlier attempt left behind.
        if (isLocalSeedOnly() && (latest.logsCount > 0 || latest.vehiclesCount > 0)) {
          return await autoRestore(latest, null);
        }
        const base = getBase();
        if (base) {
          if (latest.id === base.id) {
            return { status: localFingerprint() === base.hash ? 'up-to-date' : 'local-changes' };
          }
          if (isLocalEmpty() || localFingerprint() === base.hash) {
            return await autoRestore(latest, base.hash);
          }
          showConflictNotice({ latestId: latest.id, vehicles: latest.vehiclesCount ?? null, logs: latest.logsCount ?? null, at: new Date().toISOString() });
          return { status: 'conflict' };
        }
        // No tracked base: first run after upgrade, or a fresh device.
        if (isLocalEmpty()) return await autoRestore(latest, null);
        const remote = await request('/api/v1/backup/latest');
        const remoteHash = fingerprintData(remote);
        const localHash = localFingerprint();
        if (remoteHash === localHash) {
          // Local data already matches the backend exactly: adopt the base.
          setBase(latest.id, localHash);
          return { status: 'adopted', id: latest.id };
        }
        if (getLastSync()?.id === latest.id) {
          // Backend is still this device's own last push; local edits since
          // then are simply unsynced and will push normally.
          setBase(latest.id, remoteHash);
          return { status: 'local-changes' };
        }
        // Cannot tell whether the backend or this device moved: ask, and
        // overwrite nothing until the user chooses.
        showConflictNotice({ latestId: latest.id, vehicles: latest.vehiclesCount ?? null, logs: latest.logsCount ?? null, at: new Date().toISOString() });
        return { status: 'conflict' };
      } catch (error) {
        if (error?.message && error.message !== 'backend_unreachable') {
          setAutoBackupError(error.message);
        }
        return { status: 'error', error: error?.message || 'backend_error' };
      } finally {
        syncCheckInFlight = null;
      }
    })();
    return syncCheckInFlight;
  }

  async function resolveConflictUseBackend() {
    const zh = isZh();
    if (!await askInApp(
        zh ? '用後端版本覆蓋本機？本機未同步嘅改動會無咗。'
           : 'Replace this device with the backend version? Unsynced local changes will be lost.',
        zh ? '用後端版本' : 'Use backend version',
        zh ? '取消' : 'Cancel')) {
      return { status: 'cancelled' };
    }
    const latest = await latestBackupMeta();
    if (!latest) return { status: 'no-backend' };
    const data = await request('/api/v1/backup/latest');
    await applyBackendData(data, latest);
    showSyncToast(zh ? '已用後端版本。' : 'Using the backend version.');
    return { status: 'restored', id: latest.id };
  }

  async function resolveConflictKeepLocal() {
    const zh = isZh();
    if (!await askInApp(
        zh ? '保留本機版本，並覆蓋後端？後端嗰份改動會俾本機蓋住（舊版本仍保留喺後端）。'
           : 'Keep this device and overwrite the backend? The backend change will be superseded (older versions are kept).',
        zh ? '保留本機' : 'Keep this device',
        zh ? '取消' : 'Cancel')) {
      return { status: 'cancelled' };
    }
    const result = await backupToBackend({ force: true });
    showSyncToast(zh ? '已保留本機版本並備份到後端。' : 'Kept this device and backed up to the backend.');
    return { status: 'pushed', id: result.id || null };
  }

  async function restoreFromBackend() {
    const latest = await latestBackupMeta().catch(() => null);
    const data = await request('/api/v1/backup/latest');
    const shown = await ui.importPayload(data, 'backend-latest', JSON.stringify(data).length, {
      skipLocalBackup: true,
      onImported: () => {
        setBase(latest?.id || null, localFingerprint());
        setLastSync({
          at: new Date().toISOString(),
          direction: 'restore',
          id: latest?.id || null,
          vehicles: Array.isArray(data.vehicles) ? data.vehicles.length : 0,
          logs: Array.isArray(data.logs) ? data.logs.length : 0,
        });
        conflictInfo = null;
        hideConflictNotice();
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
    getLastSync, setLastSync, getBase, clearBase, getConflict,
    normalizeUrl, buildBackupPayload, fingerprintData, isLocalEmpty,
    backupToBackend, listBackups, restoreFromBackend, testConnection,
    syncOnOpen, resolveConflictUseBackend, resolveConflictKeepLocal,
    isAutoBackupEnabled, triggerAutoBackup, installAutoBackup, getAutoBackupError,
  });
})();
