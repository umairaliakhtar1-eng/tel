// WhatsApp Web (QR login) connection + bulk text sender.
//
// This is deliberately separate from the official WhatsApp Cloud API
// connections: the owner scans a QR once from WhatsApp > Linked devices, the
// session keys are stored in SQLite (so the R2 snapshot restores them after a
// deploy), and messages are sent through WhatsApp Web (Baileys).
//
// Bulk sending is risky for a personal number, so jobs are rate limited and
// capped. Only owner accounts can call the API.

const QRCode = require('qrcode');
const pino = require('pino');
const fs = require('node:fs');
const path = require('node:path');
const config = require('../config');
const db = require('../db');
const dbSnapshot = require('./db-snapshot');
const { encrypt, decrypt } = require('./crypto');
const { broadcast } = require('../realtime');
const { saveUpload } = require('./uploads');

const logger = pino({ level: process.env.WA_QR_LOG_LEVEL || 'silent' });

// Personal-number chats live in their own channel so they never mix with the
// official WhatsApp Cloud API conversations (different transport, different
// number, different reply path).
const CHANNEL = 'whatsapp_qr';

function envInt(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.round(value) : fallback;
}

// Safe-pacing defaults. A personal number should never blast hundreds of
// identical messages in one go - slow, irregular sending with caps and breaks
// keeps the account healthy. All values can be tuned via env vars.
const MAX_CONTACTS = envInt('WA_QR_MAX_CONTACTS', 150);
const MIN_DELAY_MS = envInt('WA_QR_MIN_DELAY_MS', 10000);
const MAX_DELAY_MS = envInt('WA_QR_MAX_DELAY_MS', 120000);
const DEFAULT_DELAY_MS = envInt('WA_QR_DEFAULT_DELAY_MS', 18000);
const HOURLY_CAP = envInt('WA_QR_HOURLY_CAP', 60);
const DAILY_CAP = envInt('WA_QR_DAILY_CAP', 200);
const WARMUP_DAYS = envInt('WA_QR_WARMUP_DAYS', 1);
const WARMUP_DAILY_CAP = envInt('WA_QR_WARMUP_DAILY_CAP', 30);
const WARMUP_HOURLY_CAP = envInt('WA_QR_WARMUP_HOURLY_CAP', 20);
const WARMUP_DELAY_MS = envInt('WA_QR_WARMUP_DELAY_MS', 25000);
const BREAK_EVERY = envInt('WA_QR_BREAK_EVERY', 20);
const BREAK_MS = envInt('WA_QR_BREAK_MS', 150000);
const JOB_COOLDOWN_MS = envInt('WA_QR_JOB_COOLDOWN_MINUTES', 10) * 60000;
const ERROR_COOLDOWN_MS = envInt('WA_QR_ERROR_COOLDOWN_MINUTES', 30) * 60000;
// WhatsApp/WebSocket errors that mean "slow down" rather than "bad number".
const SPAM_ERROR_RE = /spam|block|ban|restrict|rate|too many|cooldown|flood|limit|suspend/i;
const MAX_MESSAGE_CHARS = 4096;
// WhatsApp limits media captions to 1024 characters.
const MAX_CAPTION_CHARS = 1024;
const BULK_IMAGE_MIMES = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];

let libPromise = null;
function loadLib() {
  if (!libPromise) libPromise = import('@whiskeysockets/baileys');
  return libPromise;
}

// ------------------------------------------------------------- auth storage
// Same shape as Baileys' useMultiFileAuthState, but backed by SQLite and scoped
// to one connection (WhatsApp account). Keys are prefixed with connections.id,
// so several numbers can stay linked at the same time.
// The values are AES-256-GCM encrypted (same key as the channel tokens), because
// the session keys include the WhatsApp identity/private keys and the DB
// snapshot is uploaded to R2.
function authKey(connectionId, key) {
  return connectionId ? `${connectionId}:${key}` : String(key);
}

async function useDbAuthState(connectionId) {
  const { initAuthCreds, BufferJSON, proto } = await loadLib();
  const read = (key) => {
    const row = db.db.prepare('SELECT value FROM wa_qr_auth WHERE key = ?').get(authKey(connectionId, key));
    if (!row) return null;
    try {
      // Rows written before encryption are plain JSON - fall back to them once.
      const raw = String(row.value);
      const plain = raw.startsWith('v1:') ? decrypt(raw) : raw;
      return JSON.parse(plain, BufferJSON.reviver);
    } catch {
      return null;
    }
  };
  const write = (key, value) => {
    db.db
      .prepare('INSERT OR REPLACE INTO wa_qr_auth (key, value) VALUES (?, ?)')
      .run(authKey(connectionId, key), encrypt(JSON.stringify(value, BufferJSON.replacer)));
  };
  const remove = (key) =>
    db.db.prepare('DELETE FROM wa_qr_auth WHERE key = ?').run(authKey(connectionId, key));

  const creds = read('creds') || initAuthCreds();

  const authState = {
    creds,
    keys: {
      get: async (type, ids) => {
        const data = {};
        await Promise.all(
          ids.map(async (id) => {
            let value = read(`${type}-${id}`);
            if (type === 'app-state-sync-key' && value) {
              try {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              } catch {}
            }
            data[id] = value === null ? undefined : value;
          })
        );
        return data;
      },
      set: async (data) => {
        for (const type of Object.keys(data)) {
          for (const id of Object.keys(data[type])) {
            const value = data[type][id];
            if (value) write(`${type}-${id}`, value);
            else remove(`${type}-${id}`);
          }
        }
        dbSnapshot.requestSnapshot();
      },
    },
  };

  const saveCreds = () => {
    write('creds', authState.creds);
    dbSnapshot.requestSnapshot();
  };

  return { state: authState, saveCreds };
}

function clearAuth(connectionId) {
  try {
    if (connectionId) {
      db.db.prepare('DELETE FROM wa_qr_auth WHERE key LIKE ?').run(`${connectionId}:%`);
    } else {
      // Only the old unprefixed session - never wipe another account's keys.
      db.db.prepare("DELETE FROM wa_qr_auth WHERE key NOT LIKE '%:%'").run();
    }
    dbSnapshot.requestSnapshot();
  } catch {}
}

function hasSession(connectionId) {
  try {
    return !!db.db
      .prepare('SELECT 1 AS ok FROM wa_qr_auth WHERE key = ? LIMIT 1')
      .get(authKey(connectionId, 'creds'));
  } catch {
    return false;
  }
}

// Older builds kept one unprefixed session. Turn it into the first named
// account so an existing linked number does not have to scan the QR again.
let legacyMigrated = false;
function migrateLegacySession() {
  if (legacyMigrated) return;
  legacyMigrated = true;
  try {
    const legacy = db.db.prepare("SELECT key, value FROM wa_qr_auth WHERE key NOT LIKE '%:%'").all();
    if (!legacy.length) return;
    let row = db.db.prepare('SELECT id FROM connections WHERE channel = ? ORDER BY id LIMIT 1').get(CHANNEL);
    if (!row) {
      const created = db.createConnection({
        channel: CHANNEL,
        name: 'WhatsApp 1',
        apiHost: CHANNEL,
        extra: {},
        enabled: true,
      });
      row = { id: created.id };
    }
    const move = db.db.prepare('INSERT OR REPLACE INTO wa_qr_auth (key, value) VALUES (?, ?)');
    const del = db.db.prepare('DELETE FROM wa_qr_auth WHERE key = ?');
    // node:sqlite has no db.transaction() helper - use explicit SQL transaction.
    db.db.exec('BEGIN');
    try {
      for (const item of legacy) {
        move.run(`${row.id}:${item.key}`, item.value);
        del.run(item.key);
      }
      db.db.exec('COMMIT');
    } catch (err) {
      db.db.exec('ROLLBACK');
      throw err;
    }
    dbSnapshot.requestSnapshot();
    console.log(`[wa-qr] moved saved session to account ${row.id}`);
  } catch (e) {
    console.warn(`[wa-qr] session migration skipped: ${e.message}`);
  }
}

// ------------------------------------------------------------- connection
// One Baileys socket per named connection row. Sessions are kept in a Map
// keyed by connections.id, so every account has its own QR, socket, session
// keys and message window at the same time.
const sessions = new Map();

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function connectionName(id) {
  try {
    const row = db.db.prepare('SELECT name FROM connections WHERE id = ?').get(Number(id));
    return row?.name || `WhatsApp ${id}`;
  } catch {
    return `WhatsApp ${id}`;
  }
}

function getSession(id) {
  const cid = Number(id);
  if (!cid) return null;
  let session = sessions.get(cid);
  if (!session) {
    session = {
      id: cid,
      phase: 'disconnected', // disconnected | connecting | qr | open | logged_out
      qr: null,
      qr_data_url: null,
      me: null,
      last_error: null,
      connected_at: null,
      updated_at: nowSec(),
      sock: null,
      wanted: false,
      connecting: null,
      reconnectTimer: null,
      reconnectAttempts: 0,
      qrToken: 0,
    };
    sessions.set(cid, session);
  }
  return session;
}

function broadcastAccounts() {
  try {
    broadcast('wa-qr', { accounts: listAccounts(), status: getStatus() });
  } catch {}
}

function emitStatus(session) {
  session.updated_at = nowSec();
  broadcastAccounts();
}

function setQr(session, qr) {
  session.phase = 'qr';
  session.qr = qr;
  session.qr_data_url = null;
  session.last_error = null;
  const token = ++session.qrToken;
  QRCode.toDataURL(qr, { margin: 1, width: 360, errorCorrectionLevel: 'M' })
    .then((url) => {
      if (token === session.qrToken && session.qr === qr) {
        session.qr_data_url = url;
        emitStatus(session);
      }
    })
    .catch(() => {});
  emitStatus(session);
}

function resetState(session, phase, error = null) {
  session.phase = phase;
  session.qr = null;
  session.qr_data_url = null;
  session.qrToken += 1;
  session.last_error = error;
  session.connected_at = null;
  session.updated_at = nowSec();
}

function scheduleReconnect(session) {
  if (session.reconnectTimer || !session.wanted) return;
  const delay = Math.min(30000, 3000 * (session.reconnectAttempts + 1));
  session.reconnectAttempts += 1;
  session.reconnectTimer = setTimeout(() => {
    session.reconnectTimer = null;
    if (session.wanted && !session.sock) connectSession(session).catch(() => {});
  }, delay);
  if (session.reconnectTimer.unref) session.reconnectTimer.unref();
}

// ------------------------------------------------------------- safe pacing
// Counters live in SQLite (not memory) so a restart cannot reset the daily
// limit. Windows use UTC hour/day boundaries; rows are created lazily.
function hourBoundary(ts) {
  return Math.floor(ts / 3600) * 3600;
}

function dayBoundary(ts) {
  return Math.floor(ts / 86400) * 86400;
}

function getCounters(connectionId) {
  const t = nowSec();
  const hour = hourBoundary(t);
  const day = dayBoundary(t);
  const read = () =>
    db.db.prepare('SELECT * FROM wa_qr_send_counters WHERE connection_id = ?').get(connectionId);
  let row = read();
  if (!row) {
    try {
      db.db
        .prepare(
          'INSERT OR IGNORE INTO wa_qr_send_counters (connection_id, hour_start, day_start, updated_at) VALUES (?, ?, ?, ?)'
        )
        .run(connectionId, hour, day, t);
      row = read();
    } catch {
      // Connection was removed between listing and reading - fall through to
      // an in-memory row so status calls never crash.
    }
  }
  if (!row) {
    return {
      connection_id: connectionId,
      hour_start: hour,
      hour_count: 0,
      day_start: day,
      day_count: 0,
      total_sent: 0,
      first_connected_at: null,
      cooldown_until: 0,
    };
  }
  if (row.hour_start !== hour || row.day_start !== day) {
    db.db
      .prepare(
        `UPDATE wa_qr_send_counters SET hour_start = ?, hour_count = ?, day_start = ?,
          day_count = ?, updated_at = ? WHERE connection_id = ?`
      )
      .run(
        hour,
        row.hour_start === hour ? row.hour_count : 0,
        day,
        row.day_start === day ? row.day_count : 0,
        t,
        connectionId
      );
    row = read();
  }
  return row;
}

function markConnected(connectionId) {
  const t = nowSec();
  getCounters(connectionId);
  db.db
    .prepare(
      'UPDATE wa_qr_send_counters SET first_connected_at = COALESCE(first_connected_at, ?), updated_at = ? WHERE connection_id = ?'
    )
    .run(t, t, connectionId);
}

function recordSent(connectionId) {
  const row = getCounters(connectionId);
  db.db
    .prepare(
      'UPDATE wa_qr_send_counters SET hour_count = ?, day_count = ?, total_sent = ?, updated_at = ? WHERE connection_id = ?'
    )
    .run(row.hour_count + 1, row.day_count + 1, row.total_sent + 1, nowSec(), connectionId);
}

function setCooldown(connectionId, untilSec) {
  getCounters(connectionId);
  db.db
    .prepare('UPDATE wa_qr_send_counters SET cooldown_until = ?, updated_at = ? WHERE connection_id = ?')
    .run(Math.max(0, Math.round(untilSec)), nowSec(), connectionId);
}

function getQuota(connectionId) {
  const row = getCounters(connectionId);
  const t = nowSec();
  const warmup = !row.first_connected_at || t - row.first_connected_at < WARMUP_DAYS * 86400;
  return {
    hour_used: row.hour_count,
    hour_limit: warmup ? Math.min(HOURLY_CAP, WARMUP_HOURLY_CAP) : HOURLY_CAP,
    day_used: row.day_count,
    day_limit: warmup ? Math.min(DAILY_CAP, WARMUP_DAILY_CAP) : DAILY_CAP,
    total_sent: row.total_sent,
    warmup,
    warmup_until: row.first_connected_at
      ? row.first_connected_at + WARMUP_DAYS * 86400
      : null,
    cooldown_until: row.cooldown_until,
    min_delay_ms: warmup ? Math.max(WARMUP_DELAY_MS, MIN_DELAY_MS) : MIN_DELAY_MS,
  };
}

function quotaMessage(quota) {
  const t = nowSec();
  if (quota.cooldown_until > t) {
    return `Is account thoda rest par hai — ${Math.ceil((quota.cooldown_until - t) / 60)} min baad dobara try karein.`;
  }
  if (quota.hour_used >= quota.hour_limit) {
    return 'Is account ka hourly sending limit ho gaya. Aghle ghante try karein.';
  }
  if (quota.day_used >= quota.day_limit) {
    return 'Is account ka daily sending limit ho gaya. Kal dobara try karein.';
  }
  return null;
}

function quotaError(quota) {
  const message = quotaMessage(quota);
  if (!message) return null;
  const err = new Error(message);
  err.status = 429;
  return err;
}

const LIMITS = {
  min_delay_ms: MIN_DELAY_MS,
  max_delay_ms: MAX_DELAY_MS,
  default_delay_ms: DEFAULT_DELAY_MS,
  max_contacts: MAX_CONTACTS,
  hourly_cap: HOURLY_CAP,
  daily_cap: DAILY_CAP,
  warmup_days: WARMUP_DAYS,
  warmup_daily_cap: WARMUP_DAILY_CAP,
  warmup_delay_ms: WARMUP_DELAY_MS,
  break_every: BREAK_EVERY,
  break_ms: BREAK_MS,
  job_cooldown_ms: JOB_COOLDOWN_MS,
};

// ------------------------------------------------------------- accounts CRUD
function listQrConnections() {
  migrateLegacySession();
  return db.db
    .prepare('SELECT id, name, enabled FROM connections WHERE channel = ? AND enabled = 1 ORDER BY id')
    .all(CHANNEL);
}

function getSessionStatus(session) {
  session.name = connectionName(session.id);
  return {
    connection_id: session.id,
    connection_name: session.name,
    phase: session.phase,
    connected: session.phase === 'open',
    qr: session.qr,
    qr_data_url: session.qr_data_url,
    me: session.me,
    last_error: session.last_error,
    connected_at: session.connected_at,
    updated_at: session.updated_at,
    has_session: hasSession(session.id),
    bulk_running: [...jobs.values()].filter(
      (job) => job.connection_id === session.id && job.status === 'running'
    ).length,
    limits: LIMITS,
    quota: getQuota(session.id),
  };
}

function listAccounts() {
  return listQrConnections().map((row) => ({
    id: row.id,
    name: row.name,
    enabled: !!row.enabled,
    ...getSessionStatus(getSession(row.id)),
    name: row.name,
  }));
}

function primaryConnectionId() {
  const rows = listQrConnections();
  const chosen = rows.find((row) => row.enabled) || rows[0];
  return chosen ? chosen.id : null;
}

function primarySession() {
  const id = primaryConnectionId();
  return id ? getSession(id) : null;
}

function createAccount(name) {
  migrateLegacySession();
  const clean = String(name || '').trim().slice(0, 80) || `WhatsApp ${Date.now().toString(36)}`;
  const created = db.createConnection({
    channel: CHANNEL,
    name: clean,
    apiHost: CHANNEL,
    extra: {},
    enabled: true,
  });
  broadcastAccounts();
  return { id: created.id, name: clean };
}

function renameAccount(id, name) {
  const cid = Number(id);
  const clean = String(name || '').trim().slice(0, 80);
  if (!clean) {
    const err = new Error('Account name is required');
    err.status = 400;
    throw err;
  }
  const row = db.db.prepare('SELECT id FROM connections WHERE id = ? AND channel = ?').get(cid, CHANNEL);
  if (!row) {
    const err = new Error('WhatsApp account not found');
    err.status = 404;
    throw err;
  }
  db.updateConnection(cid, { name: clean });
  const session = getSession(cid);
  if (session) session.name = clean;
  broadcastAccounts();
  return { id: cid, name: clean };
}

async function removeAccount(id) {
  const cid = Number(id);
  const row = db.db.prepare('SELECT id FROM connections WHERE id = ? AND channel = ?').get(cid, CHANNEL);
  if (!row) {
    const err = new Error('WhatsApp account not found');
    err.status = 404;
    throw err;
  }
  const session = getSession(cid);
  if (session) await logoutSession(session);
  clearAuth(cid);
  try {
    db.deleteConnection(cid); // chats stay in the inbox, just without the name tag
  } catch {
    // If two removed accounts had a chat with the same number, nulling both
    // connection_id values would break the unique index. Keep the row hidden
    // (disabled) so the chats and their names survive instead.
    db.updateConnection(cid, { enabled: false });
  }
  sessions.delete(cid);
  broadcastAccounts();
  return { ok: true };
}

// Resolves the account for old endpoints (no id -> first account) and for new
// per-account endpoints. An explicit name renames the account on first connect.
function ensureConnection({ id, name } = {}) {
  migrateLegacySession();
  if (id) {
    const row = db.db
      .prepare('SELECT id, name FROM connections WHERE id = ? AND channel = ?')
      .get(Number(id), CHANNEL);
    if (!row) {
      const err = new Error('WhatsApp account not found');
      err.status = 404;
      throw err;
    }
    const clean = String(name || '').trim().slice(0, 80);
    if (clean && clean !== row.name) renameAccount(row.id, clean);
    return Number(row.id);
  }
  const existing = primaryConnectionId();
  if (existing) return existing;
  return createAccount(name || 'WhatsApp 1').id;
}

async function connectSession(session) {
  if (session.sock && (session.phase === 'open' || session.phase === 'connecting' || session.phase === 'qr')) {
    return getSessionStatus(session);
  }
  if (session.connecting) return session.connecting;

  session.wanted = true;
  session.phase = 'connecting';
  session.last_error = null;
  emitStatus(session);

  session.connecting = (async () => {
    const {
      default: makeWASocket,
      Browsers,
      DisconnectReason,
      fetchLatestBaileysVersion,
    } = await loadLib();

    const { state: authState, saveCreds } = await useDbAuthState(session.id);

    let version;
    try {
      ({ version } = await fetchLatestBaileysVersion());
    } catch {}

    const socket = makeWASocket({
      auth: authState,
      logger,
      version,
      printQRInTerminal: false,
      browser: Browsers.ubuntu('Zeus9115'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
    });
    session.sock = socket;
    socket.ev.on('creds.update', saveCreds);
    socket.ev.on('messages.upsert', (update) => onMessagesUpsert(session, update));

    socket.ev.on('connection.update', (update) => {
      if (session.sock !== socket) return;
      const { connection, lastDisconnect, qr } = update || {};

      if (qr) setQr(session, qr);

      if (connection === 'open') {
        session.reconnectAttempts = 0;
        session.phase = 'open';
        session.qr = null;
        session.qr_data_url = null;
        session.last_error = null;
        session.connected_at = nowSec();
        markConnected(session.id); // starts the 24h warm-up clock (once)
        const user = socket.user || {};
        const rawId = String(user.id || '');
        session.me = {
          id: rawId || null,
          phone: rawId ? rawId.split('@')[0].split(':')[0] : null,
          name: user.name || user.verifiedName || user.pushName || null,
        };
        dbSnapshot.requestSnapshot();
        emitStatus(session);
      }

      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode;
        const loggedOut =
          code === 401 || (DisconnectReason && code === DisconnectReason.loggedOut);
        const restart =
          code === 515 || (DisconnectReason && code === DisconnectReason.restartRequired);
        session.sock = null;
        session.qr = null;
        session.qr_data_url = null;
        session.qrToken += 1;

        if (loggedOut) {
          session.wanted = false;
          resetState(session, 'logged_out', 'Logged out from WhatsApp. Scan the QR again.');
          clearAuth(session.id);
          emitStatus(session);
          return;
        }

        if (!session.wanted) {
          resetState(session, 'disconnected', null);
          emitStatus(session);
          return;
        }

        session.phase = 'connecting';
        session.last_error = lastDisconnect?.error?.message || 'WhatsApp connection closed';
        session.connected_at = null;
        emitStatus(session);
        if (restart) {
          // Baileys asks for a quick restart right after pairing.
          setTimeout(() => {
            if (session.wanted && !session.sock) connectSession(session).catch(() => {});
          }, 250);
        } else {
          scheduleReconnect(session);
        }
      }
    });

    return getSessionStatus(session);
  })()
    .catch((err) => {
      session.wanted = false;
      resetState(session, 'disconnected', err.message || String(err));
      emitStatus(session);
      throw err;
    })
    .finally(() => {
      session.connecting = null;
    });

  return session.connecting;
}

// Public helpers used by the API. Without an id they work on the first
// account, which keeps the old single-account endpoints alive.
async function connect({ id, name } = {}) {
  const session = getSession(ensureConnection({ id, name }));
  return connectSession(session);
}

async function autoStart() {
  migrateLegacySession();
  for (const row of listQrConnections()) {
    if (!row.enabled || !hasSession(row.id)) continue;
    connectSession(getSession(row.id)).catch((e) =>
      console.warn(`[wa-qr] auto-connect failed for account ${row.id}: ${e.message}`)
    );
  }
}

async function logoutSession(session) {
  session.wanted = false;
  session.reconnectAttempts = 0;
  if (session.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
    session.reconnectTimer = null;
  }
  const old = session.sock;
  session.sock = null;
  resetState(session, 'disconnected', null);
  emitStatus(session);
  if (old) {
    try {
      await old.logout();
    } catch {}
  }
  clearAuth(session.id);
  resetState(session, 'disconnected', null);
  emitStatus(session);
  return getSessionStatus(session);
}

async function logout({ id } = {}) {
  const session = id ? getSession(Number(id)) : primarySession();
  if (!session) return getStatus();
  return logoutSession(session);
}

function getStatus(id) {
  const session = id ? getSession(Number(id)) : primarySession();
  if (!session) {
    return {
      phase: 'disconnected',
      connected: false,
      qr: null,
      qr_data_url: null,
      me: null,
      last_error: null,
      connected_at: null,
      updated_at: nowSec(),
      has_session: false,
      bulk_running: 0,
      limits: LIMITS,
    };
  }
  return getSessionStatus(session);
}

// ------------------------------------------------------------- bulk sending
const jobs = new Map();
let jobSeq = 0;

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (timer.unref) timer.unref();
  });
}

// Pause-aware sleep: time spent paused does not count towards the delay, and a
// cancel request is noticed within ~250ms.
async function waitWithCancel(job, ms) {
  let remaining = ms;
  let last = Date.now();
  while (remaining > 0) {
    if (job.cancel_requested) return;
    if (job.status === 'paused') {
      await sleep(250);
      last = Date.now();
      continue;
    }
    const now = Date.now();
    remaining -= now - last;
    last = now;
    if (remaining <= 0) break;
    await sleep(Math.min(250, remaining));
  }
}

function rawNumberList(input) {
  if (Array.isArray(input)) {
    return input.flatMap((value) => String(value || '').split(/[\n,;]+/)).map((s) => s.trim()).filter(Boolean);
  }
  return String(input || '')
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// Accepts "+92 300 1234567", "0092...", "0300 1234567" (with a default country
// code) and lines like "Ali Khan 03001234567".
function normalizeNumber(value, defaultCountryCode) {
  const text = String(value || '').trim();
  if (!text) return null;
  const chunks = text.match(/\+?\d[\d\s().-]{5,}\d/g);
  const candidate = chunks && chunks.length ? chunks[chunks.length - 1] : text;

  let digits = candidate.replace(/\D/g, '');
  if (!digits) return null;
  if (digits.startsWith('00')) digits = digits.slice(2);

  const cc = String(defaultCountryCode || '').replace(/\D/g, '');
  if (digits.startsWith('0')) {
    if (!cc) return null; // local format without a country code is ambiguous
    digits = cc + digits.replace(/^0+/, '');
  } else if (cc && digits.length <= 10 && !digits.startsWith(cc)) {
    digits = cc + digits;
  }

  if (digits.length < 8 || digits.length > 15) return null;
  return digits;
}

// ------------------------------------------------------------- inbox (inbound)
// Messages that arrive on the linked personal number become normal inbox
// conversations in their own channel, so they can be read and replied to from
// the dashboard like every other channel.

const MIME_BY_EXT = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.3gp': 'video/3gpp',
  '.mkv': 'video/x-matroska',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
};

// WhatsApp wraps some messages (disappearing, view-once, captions, edits).
function unwrapMessage(message) {
  let current = message;
  for (let i = 0; i < 5 && current; i += 1) {
    const next =
      current.ephemeralMessage?.message ||
      current.viewOnceMessage?.message ||
      current.viewOnceMessageV2?.message ||
      current.viewOnceMessageV2Extension?.message ||
      current.documentWithCaptionMessage?.message ||
      current.editedMessage?.message;
    if (!next) break;
    current = next;
  }
  return current || null;
}

function inboundJid(key) {
  const remote = String(key?.remoteJid || '');
  const alt = String(key?.remoteJidAlt || '');
  // Newer accounts can address the chat by a LID; remoteJidAlt usually carries
  // the phone-number JID. Reply to whichever one is present.
  if (remote.endsWith('@s.whatsapp.net')) return remote;
  if (alt.endsWith('@s.whatsapp.net')) return alt;
  if (remote.endsWith('@lid')) return remote;
  if (alt.endsWith('@lid')) return alt;
  return null; // groups, status@broadcast, newsletters
}

function textFromContent(m) {
  return String(
    m.conversation ||
      m.extendedTextMessage?.text ||
      m.imageMessage?.caption ||
      m.videoMessage?.caption ||
      m.documentMessage?.caption ||
      m.buttonsResponseMessage?.selectedDisplayText ||
      m.listResponseMessage?.title ||
      m.templateButtonReplyMessage?.selectedDisplayText ||
      m.interactiveResponseMessage?.body?.text ||
      ''
  ).trim();
}

function mediaFromContent(m) {
  if (m.imageMessage) {
    return { type: 'image', mediaType: 'image', mime: m.imageMessage.mimetype || 'image/jpeg', fileName: 'wa-image.jpg', placeholder: '[Image]' };
  }
  if (m.stickerMessage) {
    return { type: 'sticker', mediaType: 'image', mime: m.stickerMessage.mimetype || 'image/webp', fileName: 'wa-sticker.webp', placeholder: '[Sticker]' };
  }
  if (m.videoMessage) {
    return { type: 'video', mediaType: 'video', mime: m.videoMessage.mimetype || 'video/mp4', fileName: 'wa-video.mp4', placeholder: '[Video]' };
  }
  if (m.audioMessage) {
    return {
      type: 'audio',
      mediaType: 'audio',
      mime: m.audioMessage.mimetype || 'audio/ogg',
      fileName: 'wa-audio.ogg',
      placeholder: m.audioMessage.ptt ? '[Voice message]' : '[Audio]',
    };
  }
  if (m.documentMessage) {
    const name = String(m.documentMessage.fileName || '').trim();
    return {
      type: 'document',
      mediaType: 'document',
      mime: m.documentMessage.mimetype || 'application/octet-stream',
      fileName: name || 'wa-document',
      placeholder: name ? `[Document: ${name}]` : '[Document]',
    };
  }
  return null;
}

async function downloadIncomingMedia(msg, media) {
  try {
    const { downloadMediaMessage } = await loadLib();
    const buffer = await downloadMediaMessage(msg, 'buffer', {});
    if (!buffer || !buffer.length) return null;
    const saved = await saveUpload(Buffer.from(buffer), media.fileName, media.mime);
    return { url: saved.url, media_type: saved.media_type || media.mediaType };
  } catch (e) {
    console.warn(`[wa-qr] media download fail (${media.type}): ${e.message}`);
    return null;
  }
}

async function handleIncomingMessage(msg, session) {
  const key = msg?.key || {};
  if (key.fromMe) return;
  const jid = inboundJid(key);
  if (!jid) return;

  const content = unwrapMessage(msg.message);
  if (!content || content.protocolMessage || content.senderKeyDistributionMessage || content.reactionMessage) {
    return;
  }

  const media = mediaFromContent(content);
  const caption = textFromContent(content);
  if (!media && !caption) return;

  const phone = jid.endsWith('@s.whatsapp.net')
    ? jid.split('@')[0].split(':')[0].replace(/\D/g, '')
    : '';
  const externalId = phone || jid;
  const pushName = String(msg.pushName || '').trim();

  const conversation = db.findOrCreateConversation({
    channel: CHANNEL,
    externalId,
    contactName: pushName || (phone ? `+${phone}` : 'WhatsApp contact'),
    connectionId: session ? session.id : null,
  });

  // A reconnect can replay recent messages - store every id only once.
  if (key.id && db.findMessageByMetaId(key.id, conversation.id)) return;

  db.incrementUnread(conversation.id, false);
  db.reopenIfResolved(conversation.id);

  let body = caption;
  let type = 'text';
  let mediaType = null;
  let mediaUrl = null;

  if (media) {
    type = media.type;
    mediaType = media.mediaType;
    const saved = await downloadIncomingMedia(msg, media);
    if (saved) {
      mediaUrl = saved.url;
      mediaType = saved.media_type || mediaType;
    }
    if (!body) body = media.placeholder;
  }

  const record = db.addMessage({
    conversationId: conversation.id,
    direction: 'inbound',
    body,
    type,
    metaId: key.id || null,
    mediaType,
    mediaUrl,
    sender: 'customer',
  });

  const full = db.getConversation(conversation.id);
  broadcast('message', { conversation: full, message: record });
  console.log(`[wa-qr] [${session?.name || 'WhatsApp'}] <- ${pushName || externalId}: ${
    media ? `[${type}]` : body.slice(0, 80)
  }`);
}

function onMessagesUpsert(session, update) {
  const { messages, type } = update || {};
  if (type !== 'notify' || !Array.isArray(messages)) return;
  for (const message of messages) {
    handleIncomingMessage(message, session).catch((e) =>
      console.warn(`[wa-qr] inbound fail: ${e.message}`)
    );
  }
}

// ------------------------------------------------------------- outbound replies
// Used by the inbox reply endpoint (send.js) for whatsapp_qr conversations.

async function loadAttachmentBuffer(url) {
  const value = String(url || '');
  if (value.startsWith('/uploads/')) {
    const file = path.join(config.uploadDir, path.basename(value));
    return {
      buffer: fs.readFileSync(file),
      mime: MIME_BY_EXT[path.extname(file).toLowerCase()] || 'application/octet-stream',
      name: path.basename(file),
    };
  }
  if (/^https?:\/\//i.test(value)) {
    const res = await fetch(value, { signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error(`Attachment download failed (${res.status})`);
    return {
      buffer: Buffer.from(await res.arrayBuffer()),
      mime: (res.headers.get('content-type') || '').split(';')[0].trim() || 'application/octet-stream',
      name: path.basename(new URL(value).pathname) || 'file',
    };
  }
  return null;
}

async function attachmentContent(attachment, caption) {
  const loaded = await loadAttachmentBuffer(attachment?.url);
  if (!loaded) return null;
  const { buffer, mime, name } = loaded;

  const kind = String(attachment.type || '').toLowerCase();
  if (kind === 'image') return { image: buffer, mimetype: mime, caption: caption || undefined };
  if (kind === 'video') return { video: buffer, mimetype: mime, caption: caption || undefined };
  if (kind === 'audio') return { audio: buffer, mimetype: mime, ptt: false };
  return { document: buffer, mimetype: mime, fileName: name, caption: caption || undefined };
}

async function sendText(to, text, attachment, connectionId) {
  const session = connectionId ? getSession(Number(connectionId)) : primarySession();
  if (!session || session.phase !== 'open' || !session.sock) {
    return {
      ok: false,
      error: `WhatsApp account "${session?.name || 'QR'}" is not connected. Open "WhatsApp QR / Bulk" and scan its QR.`,
    };
  }

  const raw = String(to || '').trim();
  if (!raw) return { ok: false, error: 'Missing WhatsApp contact id' };

  let jid = raw;
  if (!jid.includes('@')) {
    const digits = normalizeNumber(jid);
    if (!digits) return { ok: false, error: 'Invalid WhatsApp number' };
    jid = `${digits}@s.whatsapp.net`;
  }

  try {
    if (jid.endsWith('@s.whatsapp.net')) {
      const number = jid.split('@')[0];
      const found = await session.sock.onWhatsApp(number);
      const match = Array.isArray(found) ? found.find((entry) => entry && entry.exists) : null;
      if (!match) return { ok: false, error: 'This number is not on WhatsApp' };
      if (match.jid) jid = match.jid;
    }

    const content = attachment?.url
      ? await attachmentContent(attachment, text)
      : { text: text || '' };
    if (!content) return { ok: false, error: 'Could not read the attachment' };
    if (!content.text && !attachment?.url) return { ok: false, error: 'Message is empty' };

    const sent = await session.sock.sendMessage(jid, content);
    return { ok: true, data: { message_id: sent?.key?.id || null } };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

// Wider spread than the old +/-25%: a fixed rhythm looks robotic. 0.7x-1.5x
// keeps even the "fast" preset irregular while staying near the chosen delay.
function jitter(ms) {
  return Math.round(ms * (0.7 + Math.random() * 0.8));
}

// Longer breaks between groups of sends (2-3 minutes by default).
function breakDuration() {
  return Math.round(BREAK_MS * (0.8 + Math.random() * 0.4));
}

// A contacts line can carry a display name in front of the number, which is the
// format the .vcf import writes ("Ali Khan +92 300 1234567"). Return both.
function splitNameAndNumber(value, defaultCountryCode) {
  const text = String(value || '').trim();
  const number = normalizeNumber(text, defaultCountryCode);
  if (!number) return { number: null, name: '' };

  const chunks = text.match(/\+?\d[\d\s().-]{5,}\d/g) || [];
  let name = text;
  if (chunks.length) {
    const last = chunks[chunks.length - 1];
    const at = text.lastIndexOf(last);
    if (at >= 0) name = `${text.slice(0, at)} ${text.slice(at + last.length)}`;
  }
  name = name
    .replace(/[@/\\|:=*#~+]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[-–—\s]+|[-–—\s]+$/g, '')
    .trim();
  return { number, name };
}

// `{name}` / `{naam}` in the message is replaced per contact with the name from
// the contacts list. With no saved name the token disappears and the spacing
// before punctuation is cleaned up.
function personalize(text, name) {
  let out = String(text || '');
  for (const token of [/\{\{name\}\}/gi, /\{\{naam\}\}/gi, /\{name\}/gi, /\{naam\}/gi]) {
    out = out.replace(token, name || '');
  }
  return out
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([,.!?;:])/g, '$1')
    .trim();
}

function jobSummary(job) {
  return {
    id: job.id,
    status: job.status,
    total: job.total,
    sent: job.sent,
    failed: job.failed,
    pending: job.pending,
    message_preview: job.message_preview,
    media_type: job.media_type || null,
    media_url: job.media_url || null,
    delay_ms: job.delay_ms,
    effective_delay_ms: job.effective_delay_ms || job.delay_ms,
    pause_reason: job.pause_reason || null,
    connection_id: job.connection_id || null,
    connection_name: job.connection_name || null,
    created_at: job.created_at,
    started_at: job.started_at,
    finished_at: job.finished_at,
  };
}

// The resumable sending loop. One job per account runs at a time; pause holds
// the loop in place without losing the remaining contacts.
async function runJob(job, session, text, image) {
  if (job._running) return;
  job._running = true;
  try {
    for (const item of job.results) {
      while (job.status === 'paused' && !job.cancel_requested) {
        await sleep(250);
      }
      if (job.cancel_requested || job.status === 'cancelling') break;
      if (item.status !== 'pending') continue;

      // Re-check caps before each send: an hour/day boundary or a cooldown can
      // be reached while a long job is already in progress.
      const quotaNow = getQuota(session.id);
      const reason = quotaMessage(quotaNow);
      if (reason) {
        job.status = 'paused';
        job.pause_reason = reason;
        emitStatus(session);
        continue;
      }

      if (session.phase !== 'open' || !session.sock) {
        item.status = 'failed';
        item.error = 'WhatsApp disconnected during the send';
        job.failed += 1;
        job.pending -= 1;
        continue;
      }

      try {
        const found = await session.sock.onWhatsApp(item.number);
        const match = Array.isArray(found) ? found.find((entry) => entry && entry.exists) : null;
        if (!match) throw new Error('This number is not on WhatsApp');
        const jid = match.jid || `${item.number}@s.whatsapp.net`;
        let caption = personalize(text, item.name);
        if (image && caption.length > MAX_CAPTION_CHARS) {
          caption = caption.slice(0, MAX_CAPTION_CHARS).trimEnd();
        }
        const content = image
          ? { image: image.buffer, mimetype: image.mimetype, ...(caption ? { caption } : {}) }
          : { text: caption };
        const sent = await session.sock.sendMessage(jid, content);
        item.status = 'sent';
        item.message_id = sent?.key?.id || null;
        job.sent += 1;
        recordSent(session.id);
      } catch (e) {
        const message = String(e?.message || e).slice(0, 300);
        item.status = 'failed';
        item.error = message;
        job.failed += 1;
        // A spam/rate/block error means "slow down", not "bad number".
        if (SPAM_ERROR_RE.test(message)) {
          setCooldown(session.id, nowSec() + ERROR_COOLDOWN_MS / 1000);
          job.status = 'paused';
          job.pause_reason = `WhatsApp ne sending slow karne ko kaha (${message.slice(0, 90)}). ${Math.round(ERROR_COOLDOWN_MS / 60000)} min baad resume karein.`;
          emitStatus(session);
        }
      }
      job.pending -= 1;

      if (job.cancel_requested || job.status === 'paused') continue;

      // Long break after every group, but not after the final contact.
      const morePending = job.results.some((result) => result.status === 'pending');
      if (morePending && job.sent > 0 && job.sent % BREAK_EVERY === 0) {
        await waitWithCancel(job, breakDuration());
      }
      if (job.cancel_requested || job.status === 'paused') continue;
      // Jitter must not push a send under the hard minimum (25s while warming up).
      await waitWithCancel(
        job,
        Math.max(quotaNow.min_delay_ms, jitter(job.effective_delay_ms))
      );
    }

    if (job.cancel_requested) {
      job.status = 'cancelled';
      job.finished_at = nowSec();
    } else if (job.status === 'running') {
      job.status = 'done';
      job.finished_at = nowSec();
      // Short rest so two back-to-back jobs cannot form a burst.
      setCooldown(session.id, job.finished_at + JOB_COOLDOWN_MS / 1000);
    }
    emitStatus(session);
  } catch (e) {
    job.status = 'failed';
    job.last_error = String(e?.message || e);
    job.finished_at = nowSec();
    emitStatus(session);
  } finally {
    job._running = false;
  }
}

function pruneJobs() {
  const done = [...jobs.values()]
    .filter((job) => job.status !== 'running' && job.status !== 'paused')
    .sort((a, b) => b.created_at - a.created_at);
  for (const job of done.slice(20)) jobs.delete(job.id);
  for (const [id, job] of jobs) {
    // Paused/cancelling jobs have no finished_at and must never be pruned.
    if (
      !['running', 'paused', 'cancelling'].includes(job.status) &&
      job.finished_at &&
      nowSec() - job.finished_at > 3600
    ) {
      jobs.delete(id);
    }
  }
}

// The file extension/content-type can lie (or a remote URL can return an HTML
// error page). Check the usual image signatures before queueing 500 sends.
function looksLikeImage(buffer, mime) {
  if (!buffer || buffer.length < 12) return false;
  if (mime === 'image/png') {
    return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  }
  if (mime === 'image/jpeg' || mime === 'image/jpg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mime === 'image/webp') {
    return buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
  }
  return false;
}

// The bulk form uploads the image first (/api/upload), then passes its URL.
// Only uploaded files or remote http(s) URLs are accepted, and the buffer is
// validated to be a real image before the job starts.
async function loadBulkImage(url, mediaType) {
  const value = String(url || '').trim();
  if (!value) return null;
  const kind = String(mediaType || '').toLowerCase();
  if (kind && kind !== 'image') {
    const err = new Error('Only images can be attached to a bulk send');
    err.status = 400;
    throw err;
  }
  if (!value.startsWith('/uploads/') && !/^https?:\/\//i.test(value)) {
    const err = new Error('Image must be an uploaded file');
    err.status = 400;
    throw err;
  }

  let loaded;
  try {
    loaded = await loadAttachmentBuffer(value);
  } catch (e) {
    const err = new Error(`Could not read the image: ${e.message}`);
    err.status = 400;
    throw err;
  }
  if (!loaded) {
    const err = new Error('Could not read the image');
    err.status = 400;
    throw err;
  }

  const mime = String(loaded.mime || '').toLowerCase();
  if (!BULK_IMAGE_MIMES.includes(mime)) {
    const err = new Error('Use a JPG, PNG or WEBP image');
    err.status = 400;
    throw err;
  }
  if (!looksLikeImage(loaded.buffer, mime)) {
    const err = new Error('That file is not a valid JPG, PNG or WEBP image');
    err.status = 400;
    throw err;
  }
  return {
    buffer: loaded.buffer,
    mimetype: mime === 'image/jpg' ? 'image/jpeg' : mime,
    url: value,
  };
}

async function startBulk({
  connectionId,
  numbers,
  message,
  defaultCountryCode,
  delaySeconds,
  mediaUrl,
  mediaType,
} = {}) {
  const session = connectionId ? getSession(Number(connectionId)) : primarySession();
  if (session) session.name = connectionName(session.id);
  if (!session || session.phase !== 'open' || !session.sock) {
    const err = new Error(
      `WhatsApp "${session?.name || 'QR'}" is not connected. Scan its QR first.`
    );
    err.status = 409;
    throw err;
  }
  // One send at a time per account - different accounts may send in parallel.
  const busy = [...jobs.values()].find(
    (job) =>
      job.connection_id === session.id &&
      ['running', 'paused', 'cancelling'].includes(job.status)
  );
  if (busy) {
    const err = new Error(
      'Is account par pehle se ek bulk send chal/jhool raha hai. Pehle Resume ya Cancel karein.'
    );
    err.status = 409;
    throw err;
  }

  // Hard caps live in the DB so a restart cannot reset the day's count.
  const quota = getQuota(session.id);
  const limitError = quotaError(quota);
  if (limitError) throw limitError;

  const text = String(message || '').trim();
  const hasImage = Boolean(String(mediaUrl || '').trim());
  if (!text && !hasImage) {
    const err = new Error('Message or image is required');
    err.status = 400;
    throw err;
  }
  const maxChars = hasImage ? MAX_CAPTION_CHARS : MAX_MESSAGE_CHARS;
  if (text.length > maxChars) {
    const err = new Error(
      hasImage
        ? `Caption is too long for an image (max ${MAX_CAPTION_CHARS} characters)`
        : `Message is too long (max ${MAX_MESSAGE_CHARS} characters)`
    );
    err.status = 400;
    throw err;
  }

  const raws = rawNumberList(numbers);
  if (!raws.length) {
    const err = new Error('Add at least one contact number');
    err.status = 400;
    throw err;
  }
  if (raws.length > MAX_CONTACTS) {
    const err = new Error(`Too many contacts (max ${MAX_CONTACTS} per send)`);
    err.status = 400;
    throw err;
  }

  // Read the image once; the same buffer is attached to every message (only
  // the caption is personalised per contact).
  const image = hasImage ? await loadBulkImage(mediaUrl, mediaType) : null;

  const delayMs = Math.min(
    MAX_DELAY_MS,
    Math.max(MIN_DELAY_MS, Math.round((Number(delaySeconds) || DEFAULT_DELAY_MS / 1000) * 1000))
  );
  // New numbers get a slower floor for their first day.
  const effectiveDelayMs = quota.warmup ? Math.max(delayMs, WARMUP_DELAY_MS) : delayMs;

  const seen = new Set();
  const results = [];
  for (const raw of raws) {
    const { number, name } = splitNameAndNumber(raw, defaultCountryCode);
    if (!number) {
      results.push({
        number: raw.slice(0, 40),
        name: '',
        status: 'invalid',
        error: 'Invalid number. Include the country code, e.g. +92 300 1234567.',
        message_id: null,
      });
      continue;
    }
    if (seen.has(number)) continue;
    seen.add(number);
    results.push({ number, name, status: 'pending', error: null, message_id: null });
  }

  if (!results.some((item) => item.status === 'pending')) {
    const err = new Error('No valid contact numbers found');
    err.status = 400;
    throw err;
  }

  pruneJobs();
  const invalid = results.filter((item) => item.status === 'invalid').length;
  const job = {
    id: `wa-${Date.now().toString(36)}-${(jobSeq += 1)}`,
    status: 'running',
    total: results.length,
    sent: 0,
    failed: invalid,
    pending: results.length - invalid,
    results,
    message_preview: text.slice(0, 140),
    media_type: image ? 'image' : null,
    media_url: image ? image.url : null,
    delay_ms: delayMs,
    effective_delay_ms: effectiveDelayMs,
    pause_reason: null,
    connection_id: session.id,
    connection_name: session.name,
    created_at: nowSec(),
    started_at: nowSec(),
    finished_at: null,
    cancel_requested: false,
  };
  jobs.set(job.id, job);
  emitStatus(session);
  // Not awaited: the caller gets the job immediately and polls /status.
  runJob(job, session, text, image);

  return jobSummary(job);
}

function getJob(id) {
  const job = jobs.get(String(id));
  if (!job) return null;
  return { ...jobSummary(job), results: job.results };
}

function listJobs() {
  return [...jobs.values()]
    .sort((a, b) => b.created_at - a.created_at)
    .slice(0, 10)
    .map(jobSummary);
}

function cancelJob(id) {
  const job = jobs.get(String(id));
  if (!job) return null;
  if (job.status === 'running' || job.status === 'paused') {
    job.cancel_requested = true;
    job.status = 'cancelling';
    emitStatus(getSession(job.connection_id));
  }
  return jobSummary(job);
}

function pauseJob(id, reason) {
  const job = jobs.get(String(id));
  if (!job) return null;
  if (job.status === 'running') {
    job.status = 'paused';
    job.pause_reason = reason || 'Paused by you';
    emitStatus(getSession(job.connection_id));
  }
  return jobSummary(job);
}

function resumeJob(id) {
  const job = jobs.get(String(id));
  if (!job) return null;
  if (job.status !== 'paused') return jobSummary(job);

  // Re-check caps on resume so a cooldown cannot be bypassed by clicking.
  const reason = quotaMessage(getQuota(job.connection_id));
  if (reason) {
    job.pause_reason = reason;
    emitStatus(getSession(job.connection_id));
    const err = new Error(reason);
    err.status = 429;
    throw err;
  }
  job.status = 'running';
  job.pause_reason = null;
  emitStatus(getSession(job.connection_id));
  return jobSummary(job);
}

module.exports = {
  connect,
  logout,
  autoStart,
  getStatus,
  listAccounts,
  createAccount,
  renameAccount,
  removeAccount,
  startBulk,
  getJob,
  listJobs,
  cancelJob,
  pauseJob,
  resumeJob,
  LIMITS,
  rawNumberList,
  normalizeNumber,
  splitNameAndNumber,
  personalize,
  sendText,
  loadBulkImage,
  CHANNEL,
  hasSession,
  MIN_DELAY_MS,
  MAX_DELAY_MS,
  DEFAULT_DELAY_MS,
  MAX_CONTACTS,
  MAX_MESSAGE_CHARS,
  MAX_CAPTION_CHARS,
};
