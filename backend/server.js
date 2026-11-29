// FuelMate backend v1.1.0 — shared multi-app JSON backup vault.
// Zero dependencies, Node stdlib only. Runs on Cloady Nano (0.25 vCPU / 256 MB).
// Each app gets its own room under /data/backups/<app>/ with its own
// manifest.json + latest.json + <id>.json, each capped at MAX_BACKUPS.
// Default app is fuelmate, so old FuelMate calls without ?app= keep working.
//
// Data model for fuelmate is exactly FuelMate's own export:
// { vehicles, logs, settings }. Validation reuses FuelMate's own
// validateImportPayload (calculations.js) plus isSafeId (security.js),
// copied verbatim from appbuilderlee2/FuelMate-IndexedDB-v3.0.1, so server
// and app agree on what a valid backup is. API keys are rejected, never stored.
// Other apps use a generic check: a plain JSON object, no secret-looking keys.
//
// Endpoints (all JSON unless noted; ?app=<name> selects the room,
// default fuelmate; app names must match [a-z0-9-_]{1,64}):
//   GET  /                       service info (no auth)
//   GET  /api/v1/health          { ok, service, version, apps, backups, latest }
//   POST /api/v1/backup          Bearer auth, body = app JSON export
//   GET  /api/v1/backups         Bearer auth, list of versions (no full data)
//   GET  /api/v1/backup/latest  Bearer auth, latest full JSON
//   GET  /api/v1/backup/:id     Bearer auth, one version by id
//
// Env:
//   PORT            default 3000 (Cloady serves on 3000 unless PORT says otherwise)
//   DATA_DIR        default /data when it exists, else ./data
//                   On Cloady the compose file mounts a 1 Gi volume at /data.
//                   Files written anywhere else in the container are ephemeral.
//   FUELMATE_TOKEN  required Bearer token. No token = server refuses to start.
//   MAX_BACKUPS     default 30 per app (oldest pruned, per app)
//   MAX_BODY_BYTES  default 10485760 (10 MB)
'use strict';

require('./security.js');
require('./calculations.js');

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const VERSION = '1.1.0';
const PORT = Number.parseInt(process.env.PORT || '3000', 10);
const MAX_BACKUPS = Number.parseInt(process.env.MAX_BACKUPS || '30', 10);
const MAX_BODY_BYTES = Number.parseInt(process.env.MAX_BODY_BYTES || '10485760', 10);
const TOKEN = (process.env.FUELMATE_TOKEN || '').trim();
const DEFAULT_APP = 'fuelmate';
const APP_NAME_RE = /^[a-z0-9-_]{1,64}$/;
const SECRET_KEY_RE = /apikey|token|password|secret/i;

if (!TOKEN) {
  console.error('FUELMATE_TOKEN is not set — refusing to start without auth.');
  process.exit(1);
}
if (TOKEN.length < 32) {
  console.error('FUELMATE_TOKEN is too short (need >= 32 chars).');
  process.exit(1);
}

function resolveDataDir() {
  const configured = (process.env.DATA_DIR || '').trim();
  if (configured) return configured;
  try {
    fs.accessSync('/data', fs.constants.W_OK);
    return '/data';
  } catch (_) {
    return path.join(__dirname, 'data');
  }
}

const DATA_DIR = resolveDataDir();
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
fs.mkdirSync(BACKUP_DIR, { recursive: true });

// Validate an app name from user input. Only whitelisted names are ever
// joined into a path, so a crafted ?app= can never escape BACKUP_DIR.
function parseApp(url) {
  const raw = url.searchParams.get('app');
  if (raw === null || raw === '') return DEFAULT_APP;
  if (!APP_NAME_RE.test(raw)) return null;
  return raw;
}

function appDir(app) {
  // app is always validated by parseApp before this is called.
  return path.join(BACKUP_DIR, app);
}

function manifestPath(app) {
  return path.join(appDir(app), 'manifest.json');
}

function latestPath(app) {
  return path.join(appDir(app), 'latest.json');
}

// One-time migration (v1.0.x -> v1.1.0): if the fuelmate room does not exist
// yet but legacy flat files live directly under backups/ (manifest.json,
// latest.json, <id>.json), move them unchanged into backups/fuelmate/.
// If the fuelmate room already exists, nothing is moved.
function migrateLegacyFlatLayout() {
  const fuelmateDir = appDir(DEFAULT_APP);
  if (fs.existsSync(fuelmateDir)) return;
  let legacyFiles;
  try {
    legacyFiles = fs.readdirSync(BACKUP_DIR).filter((name) => {
      if (name === 'manifest.json' || name === 'latest.json') return true;
      return /^\d{4}-\d{2}-\d{2}T\d{4}-[0-9a-f]{8}\.json$/.test(name);
    });
  } catch (_) {
    return;
  }
  if (legacyFiles.length === 0) return;
  fs.mkdirSync(fuelmateDir, { recursive: true });
  for (const name of legacyFiles) {
    try {
      fs.renameSync(path.join(BACKUP_DIR, name), path.join(fuelmateDir, name));
    } catch (err) {
      console.error(`migration: could not move ${name}: ${err.message}`);
    }
  }
  console.log(`migration: moved ${legacyFiles.length} legacy file(s) into ${DEFAULT_APP}/`);
}

migrateLegacyFlatLayout();

const { validateImportPayload } = globalThis.FuelMateCore;
const { isSafeId } = globalThis.FuelMateSecurity;

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function readManifest(app) {
  try {
    const raw = fs.readFileSync(manifestPath(app), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.backups)) return parsed;
  } catch (_) { /* missing or corrupt: start fresh, files on disk stay */ }
  return { version: 1, backups: [] };
}

function writeManifest(app, manifest) {
  const target = manifestPath(app);
  const tmp = `${target}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, target);
}

function summarizeFuelmate(data) {
  const vehicles = Array.isArray(data.vehicles) ? data.vehicles : [];
  const logs = Array.isArray(data.logs) ? data.logs : [];
  const typeCounts = {};
  for (const log of logs) {
    const t = log && typeof log.type === 'string' ? log.type : 'unknown';
    typeCounts[t] = (typeCounts[t] || 0) + 1;
  }
  return {
    vehiclesCount: vehicles.length,
    logsCount: logs.length,
    typeCounts,
    settings: {
      units: data.settings?.units,
      currency: data.settings?.currency,
      language: data.settings?.language,
    },
  };
}

function summarizeGeneric(data, sizeBytes) {
  return {
    topLevelKeys: Object.keys(data),
    sizeBytes,
  };
}

// Generic-app validation: must be a plain JSON object (not an array/null),
// and no key anywhere in the tree may look like a secret. Returns an array
// of error strings (empty = valid).
function validateGenericPayload(data) {
  const errors = [];
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    errors.push('payload must be a JSON object');
    return errors;
  }
  const seen = new Set();
  const walk = (node) => {
    if (node === null || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    for (const key of Object.keys(node)) {
      if (SECRET_KEY_RE.test(key)) {
        errors.push(`secret-looking key rejected: ${key}`);
        return;
      }
      walk(node[key]);
      if (errors.length > 0) return;
    }
  };
  walk(data);
  return errors;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

function isAuthorized(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return false;
  const presented = header.slice('Bearer '.length).trim();
  if (presented.length !== TOKEN.length) return false;
  // Constant-time compare to avoid leaking the token via timing.
  return crypto.timingSafeEqual(Buffer.from(presented), Buffer.from(TOKEN));
}

// Tiny in-memory rate limit: 120 requests / minute per IP. Shared, no data kept.
const hits = new Map();
function rateLimited(req) {
  const now = Date.now();
  const ip = req.socket.remoteAddress || 'unknown';
  const list = (hits.get(ip) || []).filter((t) => now - t < 60_000);
  list.push(now);
  hits.set(ip, list);
  return list.length > 120;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooBig = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooBig) reject(Object.assign(new Error('body_too_large'), { status: 413 }));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

function backupIdFrom(date, hash) {
  // e.g. 2026-11-29T003000-9f2c1a7b — safe for URLs and filenames.
  return `${date.toISOString().replace(/[:.]/g, '').slice(0, 15)}-${hash.slice(0, 8)}`;
}

// List the app rooms that actually exist on disk (whitelisted names only).
function listApps() {
  let names;
  try {
    names = fs.readdirSync(BACKUP_DIR, { withFileTypes: true })
      .filter((e) => e.isDirectory() && APP_NAME_RE.test(e.name))
      .map((e) => e.name);
  } catch (_) {
    names = [];
  }
  if (!names.includes(DEFAULT_APP)) names.unshift(DEFAULT_APP);
  return names.sort();
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'authorization, content-type',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'content-length': '0',
      });
      res.end();
      return;
    }

    if (rateLimited(req)) {
      sendJson(res, 429, { ok: false, error: 'rate_limited' });
      return;
    }

    if (req.method === 'GET' && pathname === '/') {
      // Public root stays minimal on purpose: no counts, no paths, no data dir.
      sendJson(res, 200, { ok: true, service: 'fuelmate-backend', version: VERSION });
      return;
    }

    // Everything below needs a Bearer token — including /health, since it
    // reveals backup counts and the latest backup's summary. Cloady decides
    // an app is live by whether its port accepts connections, not by this
    // endpoint, so locking it costs nothing.
    if (!isAuthorized(req)) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/v1/health') {
      const apps = {};
      let total = 0;
      for (const name of listApps()) {
        const manifest = readManifest(name);
        const latest = manifest.backups[0] || null;
        apps[name] = { backups: manifest.backups.length, latest };
        total += manifest.backups.length;
      }
      sendJson(res, 200, {
        ok: true,
        service: 'fuelmate-backend',
        version: VERSION,
        time: new Date().toISOString(),
        dataDir: DATA_DIR,
        apps,
        backups: total,
        latest: apps[DEFAULT_APP] ? apps[DEFAULT_APP].latest : null,
      });
      return;
    }

    // All backup endpoints take ?app=<name> (default fuelmate).
    const app = parseApp(url);
    if (app === null) {
      sendJson(res, 400, { ok: false, error: 'invalid_app' });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/v1/backup') {
      const raw = await readBody(req);
      let data;
      try {
        data = JSON.parse(raw);
      } catch (_) {
        sendJson(res, 400, { ok: false, error: 'invalid_json' });
        return;
      }
      let summary;
      if (app === DEFAULT_APP) {
        // Same validation the FuelMate app itself applies on import.
        // In particular this rejects any payload containing settings.aiApiKey.
        const validation = validateImportPayload(data, isSafeId);
        if (validation.errors.length > 0) {
          sendJson(res, 400, {
            ok: false,
            error: 'invalid_backup',
            errors: validation.errors,
            warnings: validation.warnings,
          });
          return;
        }
        summary = summarizeFuelmate(data);
      } else {
        const errors = validateGenericPayload(data);
        if (errors.length > 0) {
          sendJson(res, 400, { ok: false, error: 'invalid_backup', errors });
          return;
        }
        summary = summarizeGeneric(data, Buffer.byteLength(raw));
      }
      const receivedAt = new Date();
      const hash = sha256(raw);
      const id = backupIdFrom(receivedAt, hash);
      const filename = `${id}.json`;
      const dir = appDir(app);
      fs.mkdirSync(dir, { recursive: true });
      const filePath = path.join(dir, filename);
      const entry = {
        id,
        app,
        filename,
        receivedAt: receivedAt.toISOString(),
        sizeBytes: Buffer.byteLength(raw),
        sha256: hash,
        ...summary,
      };
      // Atomic write: tmp file then rename, so a crash never leaves a half file.
      const tmpPath = `${filePath}.tmp-${process.pid}`;
      fs.writeFileSync(tmpPath, raw, 'utf8');
      fs.renameSync(tmpPath, filePath);
      fs.copyFileSync(filePath, latestPath(app));

      const manifest = readManifest(app);
      manifest.backups = [entry, ...manifest.backups.filter((b) => b.id !== id)];
      // Prune oldest beyond MAX_BACKUPS, this app only (files first, then manifest).
      while (manifest.backups.length > MAX_BACKUPS) {
        const old = manifest.backups.pop();
        try { fs.unlinkSync(path.join(dir, old.filename)); } catch (_) { /* already gone */ }
      }
      writeManifest(app, manifest);
      console.log(`backup stored: app=${app} ${id} bytes=${entry.sizeBytes}`);
      sendJson(res, 200, { ok: true, ...entry });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/v1/backups') {
      const manifest = readManifest(app);
      sendJson(res, 200, {
        ok: true,
        app,
        backups: manifest.backups.map((b) => ({ app, ...b })),
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/v1/backup/latest') {
      const latest = latestPath(app);
      if (!fs.existsSync(latest)) {
        sendJson(res, 404, { ok: false, error: 'no_backup_yet' });
        return;
      }
      const raw = fs.readFileSync(latest, 'utf8');
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(raw),
        'access-control-allow-origin': '*',
        'cache-control': 'no-store',
      });
      res.end(raw);
      return;
    }

    const single = pathname.match(/^\/api\/v1\/backup\/([A-Za-z0-9][A-Za-z0-9._-]*)$/);
    if (req.method === 'GET' && single) {
      const id = single[1];
      if (!/^\d{4}-\d{2}-\d{2}T\d{4}-[0-9a-f]{8}$/.test(id)) {
        sendJson(res, 400, { ok: false, error: 'invalid_id' });
        return;
      }
      const filePath = path.join(appDir(app), `${id}.json`);
      if (!fs.existsSync(filePath)) {
        sendJson(res, 404, { ok: false, error: 'not_found' });
        return;
      }
      const raw = fs.readFileSync(filePath, 'utf8');
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(raw),
        'access-control-allow-origin': '*',
        'cache-control': 'no-store',
      });
      res.end(raw);
      return;
    }

    sendJson(res, 404, { ok: false, error: 'not_found' });
  } catch (err) {
    console.error(err);
    sendJson(res, err.status || 500, { ok: false, error: err.message || 'internal_error' });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`fuelmate-backend v${VERSION} listening on :${PORT}, data dir ${DATA_DIR}`);
});
// auto-deploy check: git push triggers a Cloady redeploy (2026-11-29)
