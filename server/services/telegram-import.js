// Restore / merge Telegram personal-account inboxes without replacing the live
// DB. Used both by the owner-only import endpoint (JSON exported from a local
// DB) and by "Restore from R2 snapshot" after a deploy lost connections.

const crypto = require('node:crypto');
const db = require('../db');
const dbSnapshot = require('./db-snapshot');
const { encrypt, decrypt } = require('./crypto');

const MAX_ACCOUNTS = 200;
const AUTH_KEY_RE = /^\d+:(session|config|pending)$/;

// Local/dev SQLite files were encrypted with the default secret before a
// dedicated JWT_SECRET was configured on Render. Try it as a fallback so those
// sessions can be re-encrypted with the current key instead of being dropped.
function decryptWithFallback(payload) {
  const parts = String(payload || '').split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;
  const key = crypto.createHash('sha256').update('please_change_in_production').digest();
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(parts[1], 'hex'));
    decipher.setAuthTag(Buffer.from(parts[2], 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(parts[3], 'hex')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

function normalizeEncryptedValue(value) {
  const raw = String(value || '');
  if (!raw) return null;
  if (raw.startsWith('v1:')) {
    if (decrypt(raw)) return raw; // already encrypted with current key
    const plain = decryptWithFallback(raw);
    return plain ? encrypt(plain) : null;
  }
  // Plain JSON from an older export — encrypt before storing.
  try {
    JSON.parse(raw);
    return encrypt(raw);
  } catch {
    return null;
  }
}

function mergeTelegramAccounts(payload = {}) {
  const connections = Array.isArray(payload.connections) ? payload.connections : [];
  const auth = Array.isArray(payload.auth) ? payload.auth : [];
  if (!connections.length && !auth.length) {
    const err = new Error('Koi Telegram account data nahi mila.'); err.status = 400; throw err;
  }
  if (connections.length > MAX_ACCOUNTS) {
    const err = new Error(`Ek dafa me max ${MAX_ACCOUNTS} accounts import ho sakte hain.`); err.status = 400; throw err;
  }

  let imported = 0;
  let updated = 0;
  let skipped = 0;
  let authImported = 0;
  let authSkipped = 0;
  const ids = new Set();

  db.db.exec('BEGIN IMMEDIATE');
  try {
    for (const c of connections) {
      const id = Number(c.id);
      if (!Number.isInteger(id) || id <= 0) { skipped += 1; continue; }
      const name = String(c.name || '').trim().slice(0, 80) || `Telegram ${id}`;
      const enabled = c.enabled === undefined || c.enabled === null ? 1 : (c.enabled === 0 || c.enabled === false || c.enabled === '0' ? 0 : 1);
      const extra = typeof c.extra === 'string' ? c.extra : JSON.stringify(c.extra || {});
      const accountId = c.account_id === undefined || c.account_id === null ? null : String(c.account_id);
      const existing = db.db.prepare('SELECT id, channel, name, enabled FROM connections WHERE id = ?').get(id);
      if (existing) {
        if (existing.channel !== 'telegram_user') { skipped += 1; continue; }
        db.db.prepare(`UPDATE connections
          SET name = ?, enabled = ?, account_id = COALESCE(?, account_id), extra = ?, updated_at = unixepoch()
          WHERE id = ?`).run(name, enabled, accountId, extra, id);
        updated += 1;
        ids.add(id);
      } else {
        db.db.prepare(`INSERT INTO connections
          (id, channel, name, app_id, app_secret_enc, account_id, token_enc, verify_token_enc, api_host, extra, enabled, created_at, updated_at)
          VALUES (?, 'telegram_user', ?, NULL, NULL, ?, NULL, NULL, ?, ?, ?, unixepoch(), unixepoch())`)
          .run(id, name, accountId, String(c.api_host || 'telegram_user'), extra, enabled);
        imported += 1;
        ids.add(id);
      }
    }

    for (const a of auth) {
      const key = String(a.key || '');
      if (!AUTH_KEY_RE.test(key) || !ids.has(Number(key.split(':')[0]))) { authSkipped += 1; continue; }
      const value = normalizeEncryptedValue(a.value);
      if (!value) { authSkipped += 1; continue; }
      // Never overwrite a working live session.
      const res = db.db.prepare('INSERT OR IGNORE INTO telegram_auth (key, value) VALUES (?, ?)').run(key, value);
      if (res.changes) authImported += 1;
      else authSkipped += 1;
    }
    db.db.exec('COMMIT');
  } catch (e) {
    try { db.db.exec('ROLLBACK'); } catch {}
    throw e;
  }

  dbSnapshot.requestSnapshot();
  return { ok: true, imported, updated, skipped, auth_imported: authImported, auth_skipped: authSkipped };
}

async function restoreFromR2Snapshot() {
  const snap = await dbSnapshot.readSnapshotDb();
  if (!snap) {
    const err = new Error('R2 snapshot configured nahi hai (R2 env vars check karein).'); err.status = 400; throw err;
  }
  try {
    const connections = snap.db.prepare(
      "SELECT id, name, enabled, account_id, extra, api_host FROM connections WHERE channel = 'telegram_user' ORDER BY id"
    ).all();
    const ids = new Set(connections.map((c) => Number(c.id)));
    const auth = snap.db.prepare('SELECT key, value FROM telegram_auth').all()
      .filter((a) => ids.has(Number(String(a.key || '').split(':')[0])));
    const result = mergeTelegramAccounts({ connections, auth });
    return { ...result, source: 'r2', snapshot_bytes: snap.bytes, snapshot_last_modified: snap.lastModified };
  } finally {
    snap.cleanup();
  }
}

module.exports = { mergeTelegramAccounts, restoreFromR2Snapshot };
