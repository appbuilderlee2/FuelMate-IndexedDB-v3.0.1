# FuelMate backend v1.1.0 — Cloady (shared, multi-app)

Shared JSON backup vault for FuelMate and other apps. Zero dependencies,
Node stdlib only. Each app gets its own room, so apps never see each
other's backups.

## What it is

FuelMate stores everything locally in IndexedDB and already exports the whole
dataset as one JSON file: `{ vehicles, logs, settings }`. This backend stores
those exact files, versioned, behind a Bearer token. It does not do per-record
sync — v1 is whole-document, last-write-wins, same as the app's own
overwrite import.

Other apps (e.g. SmartFinance-Max) store their own JSON export the same way,
in their own room, with a generic validation instead of FuelMate's.

Validation for `fuelmate` reuses FuelMate's own `validateImportPayload`
(copied from `src/core/calculations.js`) and `isSafeId`
(`src/core/security.js`), so the server and the app agree on what a valid
backup is. Payloads containing `settings.aiApiKey` are rejected, never stored.

## Rooms and the `app` parameter

Every backup endpoint takes `?app=<name>`:

- `POST /api/v1/backup?app=smartfinance-max`
- `GET /api/v1/backups?app=smartfinance-max`
- `GET /api/v1/backup/latest?app=smartfinance-max`
- `GET /api/v1/backup/:id?app=smartfinance-max`

No `app` parameter means `app=fuelmate`, so old FuelMate calls keep working
unchanged. App names must match `[a-z0-9-_]{1,64}` (lowercase, digits, `-`,
`_`); anything else returns `400 invalid_app`. Names are whitelisted before
they are ever joined into a path, so `?app=../evil` cannot escape the
backups directory.

## Endpoints

- `GET /` — minimal service info, no auth (`{ ok, service, version }` only)
- `GET /api/v1/health` — Bearer auth, `{ ok, service, version, time, dataDir,
  apps: { fuelmate: { backups, latest }, "smartfinance-max": { ... } },
  backups, latest }`. `backups` is the total across apps; `latest` is
  fuelmate's latest entry, kept for v1.0.x compatibility.
- `POST /api/v1/backup` — Bearer auth, body = app JSON export, max 10 MB
- `GET /api/v1/backups` — Bearer auth, version list for that app only
  (counts only, no full data); each entry carries an `app` field
- `GET /api/v1/backup/latest` — Bearer auth, latest full JSON for that app
- `GET /api/v1/backup/:id` — Bearer auth, one version from that app only
  (an id from another app returns 404)

## Validation

- `fuelmate`: FuelMate's own `validateImportPayload` (vehicles/logs/settings
  shape, rejects `settings.aiApiKey`). Summary in the manifest keeps the
  v1 fields: `vehiclesCount`, `logsCount`, `typeCounts`, `settings`.
- Other apps (generic check): body must be a JSON object (not an array or
  null), max 10 MB, and no key anywhere in the tree may contain `apikey`,
  `token`, `password` or `secret` (case-insensitive). Failures return
  `400 invalid_backup`. The generic summary is `{ topLevelKeys, sizeBytes }`
  — it never assumes `vehicles`/`logs` exist.

## Storage and migration

Backups live in `<DATA_DIR>/backups/<app>/` as `<timestamp>-<sha8>.json`,
plus `latest.json` and `manifest.json` per app. The volume survives restarts,
redeploys and stops; only deleting the app removes it. Each app keeps its
last 30 versions; older ones are pruned from that app only. Files written
anywhere else in the container are ephemeral — do not rely on them.

Migration from v1.0.x: on first start, if `backups/fuelmate/` does not exist
yet but legacy flat files (`manifest.json`, `latest.json`, `<id>.json`) are
still directly under `backups/`, the server moves them unchanged into
`backups/fuelmate/`. If `backups/fuelmate/` already exists, nothing is moved.

Free-tier note: free-tier apps get no automatic nightly snapshot (docs:
Backups tab), so keep a local copy of any backup that matters — the app's
own JSON export is that copy.

## Deploy on Cloady (free workspace `workspace-smbh8e`, region `usw1`)

1. New application → drop this folder. Cloady reads `docker-compose.yml`.
2. App name: `fuelmate-backend`. Resources in the compose file: 0.25 vCPU /
   256 MB, plus a 1 Gi volume mounted at `/data`. Together with the existing
   `hello-world` (0.25 vCPU / 256 MB) the workspace total stays inside the
   free allowance: 0.5 vCPU / 1 GB / 5 GB. If the deploy screen shows any
   charge or asks for a card, STOP — do not add a card.
3. Before deploying, set the environment variable `FUELMATE_TOKEN` (secret)
   to a long random token. The server refuses to start without it. `DATA_DIR`
   is already `/data` in the compose file; `PORT` defaults to 3000.
4. Deploy. The app answers on `https://<app>-<code>-workspace-smbh8e.cloady.io`
   with HTTPS. Check `GET /api/v1/health` first (no auth needed).

## Test (local)

```sh
export FUELMATE_TOKEN="test-token-...-at-least-32-chars"
export DATA_DIR="$PWD/.test-data" PORT=3031
node server.js &
curl -s localhost:3031/api/v1/health -H "Authorization: Bearer $FUELMATE_TOKEN"
curl -s -X POST 'localhost:3031/api/v1/backup?app=smartfinance-max' \
  -H "Authorization: Bearer $FUELMATE_TOKEN" \
  -H 'Content-Type: application/json' \
  --data-binary @/tmp/sfm-test/sample.json
curl -s 'localhost:3031/api/v1/backup/latest?app=smartfinance-max' \
  -H "Authorization: Bearer $FUELMATE_TOKEN"
```

## Limits (v1.1.0, by design)

- One user, one token shared by all apps. No accounts, no per-record merge.
- Whole-document last-write-wins per app. The FuelMate app already
  auto-downloads a `fuelmate_autobackup` before an overwrite import — keep
  that behaviour.
- Rate limit 120 req/min per IP, in memory.
- CORS is open (`*`) because the frontends are on GitHub Pages and
  auth is a Bearer header, not a cookie. Do not put the token in a URL.
