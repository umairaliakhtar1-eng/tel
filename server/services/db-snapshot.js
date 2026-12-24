// Render's filesystem is ephemeral — the SQLite DB is reset on every deploy.
// This used to lose chats and, especially, the attribution of which agent
// replied. This module keeps a consistent snapshot of the DB in Cloudflare R2
// and restores it at boot, so agent IDs, chats and inbox connections survive
// deploys.
//
// R2 is already configured for uploads (R2_ENDPOINT, R2_ACCESS_KEY_ID,
// R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME). The same bucket is used.
//
// Env knobs:
//   DB_SNAPSHOT=false            -> completely disabled
//   DB_SNAPSHOT_MS=30000         -> check interval (upload only when the DB changed)
//   DB_SNAPSHOT_KEY=db/boss-lucy.db
//   DB_RESTORE_FROM_R2=false     -> disable restore at boot
//   DB_RESTORE_ALWAYS=true       -> overwrite even when a local DB exists

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { GetObjectCommand, PutObjectCommand, HeadObjectCommand, CopyObjectCommand } = require('@aws-sdk/client-s3');
const config = require('../config');
const { isR2Configured, getR2Client } = require('../lib/r2');

const KEY = (process.env.DB_SNAPSHOT_KEY || 'db/boss-lucy.db').trim();
// Previous snapshot is kept so a bad upload can still be rolled back by
// setting DB_SNAPSHOT_KEY=<KEY>.prev on Render and restarting.
const PREV_KEY = `${KEY}.prev`;
// On the Render free tier, VACUUM INTO + R2 upload is expensive. Check every
// 30s instead of 10s, with at least a 30s gap between snapshots - this keeps
// the server from repeatedly blocking during live chats.
const INTERVAL_MS = Math.max(3000, parseInt(process.env.DB_SNAPSHOT_MS || '30000', 10) || 30000);
const DEBOUNCE_MS = Math.max(1000, parseInt(process.env.DB_SNAPSHOT_DEBOUNCE_MS || '10000', 10) || 10000);
const MIN_GAP_MS = Math.max(0, parseInt(process.env.DB_SNAPSHOT_MIN_GAP_MS || '30000', 10) || 30000);
const SQLITE_MAGIC = 'SQLite format 3\u0000';

const status = {
  key: KEY,
  prev_key: PREV_KEY,
  enabled: false,
  restored_at_startup: false,
  restore_error: null,
  r2_last_modified: null,
  r2_bytes: null,
  last_ok_at: null,
  last_bytes: null,
  last_error: null,
  uploads: 0,
};

let dbModule = null;
let timer = null;
let pendingTimer = null;
let lastChanges = null;
let running = false;
// Guard against a failed boot restore overwriting the last good R2 snapshot
// with a freshly-created empty local DB.
let uploadAllowed = false;

function enabled() {
  return process.env.DB_SNAPSHOT !== 'false' && isR2Configured;
}

function dbPath() {
  return config.dbFile;
}

function totalChanges() {
  if (!dbModule) return null;
  try {
    const row = dbModule.db.prepare('SELECT total_changes() AS n').get();
    return Number(row.n);
  } catch {
    return null;
  }
}

function looksLikeSqlite(buf) {
  return buf.length > 100 && buf.subarray(0, 16).toString('latin1') === SQLITE_MAGIC;
}

function isNoSuchKey(e) {
  return Boolean(e && (e.name === 'NoSuchKey' || e.Code === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404));
}

async function headSnapshot() {
  const s3 = getR2Client();
  try {
    return await s3.send(new HeadObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: KEY }));
  } catch (e) {
    if (isNoSuchKey(e)) return null;
    throw e;
  }
}

async function getSnapshotBuffer() {
  const s3 = getR2Client();
  const res = await s3.send(new GetObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: KEY }));
  const chunks = [];
  for await (const chunk of res.Body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function localConnectionCount(dest) {
  let d = null;
  try {
    d = new DatabaseSync(dest, { readOnly: true });
    return Number(d.prepare('SELECT count(*) AS n FROM connections').get().n);
  } catch {
    return -1;
  } finally {
    try { d?.close(); } catch {}
  }
}

// Runs at boot (BEFORE db.js is required): if there is no usable local DB, it
// downloads the latest snapshot from R2 and puts it in place.
async function restoreDbIfMissing() {
  if (process.env.DB_RESTORE_FROM_R2 === 'false') {
    uploadAllowed = true;
    return { restored: false, reason: 'DB_RESTORE_FROM_R2=false' };
  }
  if (!isR2Configured) {
    uploadAllowed = true;
    return { restored: false, reason: 'R2 not configured' };
  }

  const dest = dbPath();
  const force = process.env.DB_RESTORE_ALWAYS === 'true';
  try {
    const head = await headSnapshot();
    if (!head) {
      uploadAllowed = true;
      return { restored: false, reason: 'no snapshot in R2 yet' };
    }
    status.r2_last_modified = head.LastModified ? new Date(head.LastModified).toISOString() : null;
    status.r2_bytes = head.ContentLength || null;

    const exists = fs.existsSync(dest) && fs.statSync(dest).size > 0;
    if (exists && !force) {
      const st = fs.statSync(dest);
      const r2TimeMs = head.LastModified ? new Date(head.LastModified).getTime() : 0;
      const localConns = localConnectionCount(dest);
      // Keep local DB only when it actually has data and is not older than the
      // R2 snapshot. A freshly-created empty DB (e.g. bootstrap files on a
      // Render deploy) must never block the restore.
      if (localConns > 0 && (!r2TimeMs || st.mtimeMs >= r2TimeMs - 60000)) {
        uploadAllowed = true;
        return { restored: false, reason: 'local DB already exists and is up to date' };
      }
    }

    const buf = await getSnapshotBuffer();
    if (!looksLikeSqlite(buf)) {
      status.restore_error = 'R2 object is not a valid SQLite DB';
      uploadAllowed = false;
      return { restored: false, reason: status.restore_error };
    }
    // Old WAL/SHM files do not match the restored DB — remove them.
    for (const suffix of ['-wal', '-shm']) {
      try { fs.unlinkSync(dest + suffix); } catch {}
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.restore-${process.pid}`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, dest);
    status.restored_at_startup = true;
    status.restore_error = null;
    status.last_bytes = buf.length;
    uploadAllowed = true;
    return { restored: true, bytes: buf.length };
  } catch (e) {
    status.restore_error = e.message || String(e);
    // Do NOT let startAutoSnapshot overwrite R2 with an empty local DB.
    uploadAllowed = false;
    return { restored: false, reason: status.restore_error };
  }
}

// Open the current R2 snapshot as a read-only SQLite DB for safe runtime merges
// (caller must call cleanup()). Never replaces the live DB file underneath an
// open connection.
async function readSnapshotDb() {
  if (!isR2Configured) return null;
  const buf = await getSnapshotBuffer();
  if (!looksLikeSqlite(buf)) throw new Error('R2 snapshot is not a valid SQLite DB');
  const tmpDir = path.join(config.backupDir, 'r2-snapshot');
  fs.mkdirSync(tmpDir, { recursive: true });
  const tmp = path.join(tmpDir, `restore-${process.pid}-${Date.now()}.db`);
  fs.writeFileSync(tmp, buf);
  const snapshotDb = new DatabaseSync(tmp, { readOnly: true });
  return {
    db: snapshotDb,
    bytes: buf.length,
    lastModified: status.r2_last_modified,
    cleanup() {
      try { snapshotDb.close(); } catch {}
      try { fs.unlinkSync(tmp); } catch {}
    },
  };
}

async function snapshotNow(reason = 'manual') {
  if (!enabled() || !dbModule || running) return { ok: false, reason: 'disabled or busy' };
  if (!uploadAllowed && reason !== 'manual') {
    return { ok: false, reason: 'waiting for successful R2 restore (manual snapshot still allowed)' };
  }
  // Rate-limit debounced snapshots: skip if a snapshot was taken within the
  // last 30s - the interval check will upload it later.
  if (reason === 'debounced' && status.last_ok_at && Date.now() - status.last_ok_at < MIN_GAP_MS) {
    return { ok: true, skipped: true, reason: 'min gap' };
  }
  running = true;
  const tmpDir = path.join(config.backupDir, 'r2-snapshot');
  const tmp = path.join(tmpDir, `snap-${process.pid}-${Date.now()}.db`);
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    // Keep the previous good snapshot before overwriting the main key.
    try {
      await getR2Client().send(new CopyObjectCommand({
        Bucket: process.env.R2_BUCKET_NAME,
        CopySource: `${process.env.R2_BUCKET_NAME}/${KEY}`,
        Key: PREV_KEY,
      }));
    } catch (e) {
      if (!isNoSuchKey(e)) console.warn(`[snapshot] prev copy fail: ${e.message}`);
    }
    // VACUUM INTO gives a consistent snapshot even in WAL mode.
    const escaped = tmp.replace(/'/g, "''");
    dbModule.db.exec(`VACUUM INTO '${escaped}'`);
    const buf = fs.readFileSync(tmp);
    const s3 = getR2Client();
    await s3.send(
      new PutObjectCommand({
        Bucket: process.env.R2_BUCKET_NAME,
        Key: KEY,
        Body: buf,
        ContentType: 'application/x-sqlite3',
      })
    );
    lastChanges = totalChanges();
    uploadAllowed = true;
    status.last_ok_at = Date.now();
    status.last_bytes = buf.length;
    status.last_error = null;
    status.restore_error = null;
    status.uploads += 1;
    return { ok: true, bytes: buf.length, reason };
  } catch (e) {
    status.last_error = e.message || String(e);
    console.warn(`[snapshot] upload fail (${reason}): ${status.last_error}`);
    return { ok: false, error: status.last_error, reason };
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    running = false;
  }
}

// Debounced snapshot right after a reply/inbound message or account change —
// so agent attribution and inbox connections reach R2 before a deploy.
function requestSnapshot() {
  if (!enabled() || !dbModule) return;
  if (pendingTimer) return;
  pendingTimer = setTimeout(() => {
    pendingTimer = null;
    snapshotNow('debounced').catch(() => {});
  }, DEBOUNCE_MS);
  if (pendingTimer.unref) pendingTimer.unref();
}

function startAutoSnapshot(mod) {
  dbModule = mod;
  status.enabled = enabled();
  if (!enabled()) {
    console.warn('[snapshot] R2 not configured or DB_SNAPSHOT=false - DB snapshots disabled');
    return;
  }
  lastChanges = totalChanges();
  // First snapshot immediately — so the seed (owner/admin) is saved to R2 too,
  // but only when the boot restore succeeded (never overwrite a good snapshot
  // with an empty DB).
  snapshotNow('startup').catch(() => {});

  timer = setInterval(() => {
    const changes = totalChanges();
    if (changes === null) return;
    if (changes !== lastChanges) snapshotNow('interval').catch(() => {});
  }, INTERVAL_MS);
  if (timer.unref) timer.unref();

  const flush = () => {
    snapshotNow('shutdown')
      .catch(() => {})
      .finally(() => process.exit(0));
  };
  process.on('SIGTERM', flush);
  process.on('SIGINT', flush);

  console.log(`[snapshot] DB auto-snapshot ON -> r2://${process.env.R2_BUCKET_NAME}/${KEY} (check every ${INTERVAL_MS}ms)`);
}

function getStatus() {
  return {
    ...status,
    enabled: enabled(),
    upload_allowed: uploadAllowed,
    interval_ms: INTERVAL_MS,
    pending_changes: lastChanges === null || totalChanges() === null ? null : totalChanges() !== lastChanges,
  };
}

module.exports = {
  KEY,
  PREV_KEY,
  restoreDbIfMissing,
  readSnapshotDb,
  headSnapshot,
  startAutoSnapshot,
  requestSnapshot,
  snapshotNow,
  getStatus,
  isEnabled: enabled,
};
