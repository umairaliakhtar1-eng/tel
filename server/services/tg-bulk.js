// Telegram personal-account bulk sender (owner only).
//
// Uses the exact same MTProto sessions as the inbox (telegram-user.js).
// Contacts are distributed round-robin across the selected personal accounts;
// each account has its own campaign cap and persistent hourly/daily cap.
// Every attempt is stored in SQLite so the live log survives restarts and can
// be exported as CSV at any time.

const fs = require('node:fs');
const path = require('node:path');
const { Api } = require('telegram');
const config = require('../config');
const db = require('../db');
const dbSnapshot = require('./db-snapshot');
const { broadcast } = require('../realtime');
const tgUser = require('./telegram-user');
const { rawNumberList, splitNameAndNumber, personalize } = require('./wa-qr');

function envInt(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.round(value) : fallback;
}

const MAX_CONTACTS = envInt('TG_BULK_MAX_CONTACTS', 500);
const MIN_DELAY_MS = envInt('TG_BULK_MIN_DELAY_MS', 1000);
const MAX_DELAY_MS = envInt('TG_BULK_MAX_DELAY_MS', 300000);
const DEFAULT_DELAY_MS = envInt('TG_BULK_DEFAULT_DELAY_MS', 15000);
const HOURLY_CAP = envInt('TG_BULK_HOURLY_CAP', 30);
const DAILY_CAP = envInt('TG_BULK_DAILY_CAP', 150);
const BREAK_EVERY = envInt('TG_BULK_BREAK_EVERY', 25);
const BREAK_MS = envInt('TG_BULK_BREAK_MS', 120000);
const JOB_COOLDOWN_MS = envInt('TG_BULK_JOB_COOLDOWN_SECONDS', 60) * 1000;
const ERROR_COOLDOWN_MS = envInt('TG_BULK_ERROR_COOLDOWN_MINUTES', 20) * 60000;
// PEER_FLOOD is Telegram's account-level spam flag (no FLOOD_WAIT seconds are
// returned). Rest grows progressively on repeated hits so we stop hammering a
// flagged account every 20 minutes; cap it via env if needed.
const PEER_FLOOD_MAX_COOLDOWN_SEC = envInt('TG_BULK_PEER_FLOOD_MAX_COOLDOWN_MINUTES', 360) * 60;
// Retryable Telegram throttling (PEER_FLOOD, FLOOD_WAIT, spam warnings).
// A recipient blocking us is NOT retryable — that stays a permanent failure.
const SPAM_ERROR_RE = /flood|spam|ban|restrict|too many|rate.?limit|cooldown/i;

function isFrozenMethodError(err) {
  const msg = String(err?.message || err || '');
  return /FROZEN_METHOD_INVALID/i.test(msg) || Number(err?.code) === 420 && /method/i.test(msg);
}
const MAX_MESSAGE_CHARS = 4096;
const MAX_CAPTION_CHARS = 1024;
const ALLOWED_MEDIA_TYPES = ['image', 'video', 'audio', 'document'];

// Limits can be edited live by the owner (persisted in app_meta), so tuning
// caps/rest does not require a Render redeploy or losing in-flight jobs.
const LIMITS_META_KEY = 'tg_bulk_runtime_limits';
const BASE_LIMITS = {
  max_contacts: MAX_CONTACTS,
  min_delay_ms: MIN_DELAY_MS,
  max_delay_ms: MAX_DELAY_MS,
  default_delay_ms: DEFAULT_DELAY_MS,
  hourly_cap: HOURLY_CAP,
  daily_cap: DAILY_CAP,
  break_every: BREAK_EVERY,
  break_ms: BREAK_MS,
  error_cooldown_minutes: Math.round(ERROR_COOLDOWN_MS / 60000),
  peer_flood_max_cooldown_minutes: Math.round(PEER_FLOOD_MAX_COOLDOWN_SEC / 60),
};
const LIMIT_BOUNDS = {
  min_delay_ms: [1000, 300000],
  max_delay_ms: [1000, 600000],
  default_delay_ms: [1000, 300000],
  hourly_cap: [1, 100000],
  daily_cap: [1, 1000000],
  break_every: [1, 100000],
  break_ms: [0, 600000],
  error_cooldown_minutes: [1, 1440],
  peer_flood_max_cooldown_minutes: [1, 1440],
};

function getLimitOverrides() {
  try {
    const row = db.db.prepare('SELECT value FROM app_meta WHERE key = ?').get(LIMITS_META_KEY);
    return row ? JSON.parse(row.value || '{}') : {};
  } catch { return {}; }
}

function getLimits() {
  const overrides = getLimitOverrides();
  const out = { ...BASE_LIMITS };
  for (const [key, [min, max]] of Object.entries(LIMIT_BOUNDS)) {
    const raw = Number(overrides[key]);
    if (Number.isFinite(raw)) out[key] = Math.max(min, Math.min(max, Math.round(raw)));
  }
  if (out.max_delay_ms < out.min_delay_ms) out.max_delay_ms = out.min_delay_ms;
  if (out.default_delay_ms < out.min_delay_ms) out.default_delay_ms = out.min_delay_ms;
  if (out.default_delay_ms > out.max_delay_ms) out.default_delay_ms = out.max_delay_ms;
  return { ...out, max_message_chars: MAX_MESSAGE_CHARS, max_caption_chars: MAX_CAPTION_CHARS };
}

function setLimits(patch = {}) {
  const overrides = getLimitOverrides();
  let changed = 0;
  for (const key of Object.keys(LIMIT_BOUNDS)) {
    if (patch[key] === undefined || patch[key] === '') continue;
    const raw = Number(patch[key]);
    if (!Number.isFinite(raw)) {
      const err = new Error(`Invalid value for ${key}`);
      err.status = 400; throw err;
    }
    overrides[key] = raw;
    changed += 1;
  }
  if (!changed) {
    const err = new Error('Koi limit value dalein.');
    err.status = 400; throw err;
  }
  db.db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)')
    .run(LIMITS_META_KEY, JSON.stringify(overrides));
  dbSnapshot.requestSnapshot();
  emit({ limits_updated: true });
  return getLimits();
}

function resetAccountQuota(connectionId) {
  const cid = Number(connectionId);
  if (!db.db.prepare('SELECT 1 FROM connections WHERE id = ?').get(cid)) return null;
  const now = nowSec();
  getCounters(cid);
  db.db.prepare(`UPDATE tg_user_send_counters
    SET cooldown_until = 0, hour_start = ?, hour_count = 0, day_start = ?, day_count = 0, updated_at = ?
    WHERE connection_id = ?`).run(hourBoundary(now), dayBoundary(now), now, cid);
  floodStrikes.delete(cid);
  dbSnapshot.requestSnapshot();
  emit({ quota_reset_account: cid });
  return getQuota(cid);
}

function nowSec() { return Math.floor(Date.now() / 1000); }

function emit(event = {}) {
  try { broadcast('tg-bulk', { ...event, status: getStatus() }); } catch {}
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (timer.unref) timer.unref();
  });
}

function jitter(ms) {
  return Math.round(ms * (0.8 + Math.random() * 0.4));
}

function hourBoundary(ts) {
  const d = new Date(ts * 1000);
  d.setMinutes(0, 0, 0);
  return Math.floor(d.getTime() / 1000);
}

function dayBoundary(ts) {
  const d = new Date(ts * 1000);
  d.setHours(0, 0, 0, 0);
  return Math.floor(d.getTime() / 1000);
}

// ------------------------------------------------------------- safe counters
function getCounters(connectionId) {
  const cid = Number(connectionId);
  const now = nowSec();
  const hBoundary = hourBoundary(now);
  const dBoundary = dayBoundary(now);
  let row = db.db.prepare('SELECT * FROM tg_user_send_counters WHERE connection_id = ?').get(cid);
  if (!row) {
    db.db.prepare('INSERT OR IGNORE INTO tg_user_send_counters (connection_id) VALUES (?)').run(cid);
    row = { hour_start: hBoundary, hour_count: 0, day_start: dBoundary, day_count: 0, total_sent: 0, cooldown_until: 0 };
  }
  let changed = false;
  if (row.hour_start !== hBoundary) { row.hour_start = hBoundary; row.hour_count = 0; changed = true; }
  if (row.day_start !== dBoundary) { row.day_start = dBoundary; row.day_count = 0; changed = true; }
  if (changed) {
    db.db.prepare('UPDATE tg_user_send_counters SET hour_start = ?, hour_count = ?, day_start = ?, day_count = ?, updated_at = ? WHERE connection_id = ?')
      .run(row.hour_start, row.hour_count, row.day_start, row.day_count, now, cid);
  }
  return row;
}

const floodStrikes = new Map(); // connection_id -> consecutive PEER_FLOOD count

function recordSent(connectionId) {
  const cid = Number(connectionId);
  getCounters(cid);
  floodStrikes.delete(cid);
  db.db.prepare(`UPDATE tg_user_send_counters
    SET hour_count = hour_count + 1, day_count = day_count + 1, total_sent = total_sent + 1, updated_at = ?
    WHERE connection_id = ?`).run(nowSec(), cid);
  dbSnapshot.requestSnapshot();
}

function setCooldown(connectionId, untilSec) {
  const cid = Number(connectionId);
  db.db.prepare('INSERT OR IGNORE INTO tg_user_send_counters (connection_id) VALUES (?)').run(cid);
  db.db.prepare('UPDATE tg_user_send_counters SET cooldown_until = ?, updated_at = ? WHERE connection_id = ?')
    .run(Math.max(0, Math.round(untilSec)), nowSec(), cid);
  dbSnapshot.requestSnapshot();
}

function getQuota(connectionId) {
  const c = getCounters(connectionId);
  const L = getLimits();
  return {
    hour_used: c.hour_count,
    hour_limit: L.hourly_cap,
    day_used: c.day_count,
    day_limit: L.daily_cap,
    total_sent: c.total_sent,
    cooldown_until: c.cooldown_until,
    cooldown_left: Math.max(0, c.cooldown_until - nowSec()),
  };
}

function quotaMessage(quota, name) {
  const label = name ? `"${name}"` : 'Is account';
  if (quota.cooldown_left > 0) {
    return `${label} ko Telegram ne rest diya hai (${Math.ceil(quota.cooldown_left / 60)} min). Baad me Resume karein.`;
  }
  if (quota.hour_used >= quota.hour_limit) {
    return `${label} ka hourly limit (${quota.hour_limit}) pura ho gaya. Aghle ghante Resume karein.`;
  }
  if (quota.day_used >= quota.day_limit) {
    return `${label} ka daily limit (${quota.day_limit}) pura ho gaya. Kal Resume karein.`;
  }
  return null;
}

function floodWaitSeconds(err) {
  const msg = String(err?.message || err || '');
  const m = msg.match(/FLOOD_WAIT_(\d+)|A wait of (\d+) seconds/i);
  if (m) return Number(m[1] || m[2]) || 0;
  return 0;
}

// --------------------------------------------------------------- media file
function resolveMedia(url, type) {
  const value = String(url || '').trim();
  if (!value) return null;
  const kind = String(type || '').toLowerCase();
  if (kind && !ALLOWED_MEDIA_TYPES.includes(kind)) {
    const err = new Error('Unsupported media type'); err.status = 400; throw err;
  }
  if (/^https?:\/\//i.test(value)) {
    return { file: value, type: kind || 'document', url: value };
  }
  if (value.startsWith('/uploads/')) {
    const filePath = path.join(config.uploadDir, path.basename(value));
    if (!fs.existsSync(filePath)) {
      const err = new Error('Attached media file nahi mila. Dobara upload karein.');
      err.status = 400; throw err;
    }
    const ext = path.extname(filePath).toLowerCase();
    const imageExt = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp'];
    const videoExt = ['.mp4', '.mov', '.mkv', '.webm', '.avi'];
    const audioExt = ['.mp3', '.m4a', '.ogg', '.wav', '.aac'];
    const detected = imageExt.includes(ext) ? 'image'
      : videoExt.includes(ext) ? 'video'
      : audioExt.includes(ext) ? 'audio' : 'document';
    return {
      file: filePath,
      type: kind && kind !== 'image' ? kind : detected,
      forceDocument: !!kind && kind !== 'image' && detected === 'image',
      url: value,
    };
  }
  const err = new Error('Media uploaded file hona chahiye'); err.status = 400; throw err;
}

// ------------------------------------------------------- Telegram peer lookup
// Keep a cached contact list per client. Numbers that are not already contacts
// are imported via contacts.ImportContacts (Telegram needs an accessHash to
// open a private chat). Imported numbers are saved in that Telegram account's
// contact list - this is expected and mentioned in the UI.
const contactCaches = new Map(); // client -> { map: Map<digits, user> }

function digitsOnly(value) {
  return String(value || '').replace(/\D/g, '');
}

async function getPeer(client, phoneDigits, name) {
  let cache = contactCaches.get(client);
  if (!cache) {
    cache = { map: new Map() };
    contactCaches.set(client, cache);
  }
  if (cache.map.has(phoneDigits)) return cache.map.get(phoneDigits);

  const res = await client.invoke(new Api.contacts.GetContacts({ hash: BigInt(0) }));
  if (res && res.users) {
    for (const u of res.users) {
      if (u && u.phone) cache.map.set(digitsOnly(u.phone), u);
    }
  }
  if (cache.map.has(phoneDigits)) return cache.map.get(phoneDigits);

  // Prefer ResolvePhone: checks a number without importing it into contacts.
  // Some accounts hit FROZEN_METHOD_INVALID on contacts.ImportContacts.
  try {
    const resolved = await client.invoke(new Api.contacts.ResolvePhone({ phone: `+${phoneDigits}` }));
    const user = (resolved.users || []).find((u) => u && u.className === 'User' && u.phone && digitsOnly(u.phone) === phoneDigits)
      || (resolved.users || []).find((u) => u && u.className === 'User');
    if (user && !(user instanceof Api.UserEmpty)) {
      cache.map.set(phoneDigits, user);
      return user;
    }
  } catch (e) {
    const msg = String(e?.message || e || '');
    if (/PHONE_NOT_OCCUPIED|No user has .* as phone|not registered/i.test(msg)) {
      const err = new Error('Ye number Telegram par registered nahi hai');
      err.status = 400;
      err.notRegistered = true;
      throw err;
    }
    // Frozen/restricted method on this account: don't fall back to another
    // contacts method (ImportContacts is often frozen too). Let caller rotate.
    if (isFrozenMethodError(e)) throw e;
    // Method-restricted or transient: fall back to ImportContacts below.
  }

  const clientId = BigInt(Math.floor(Math.random() * 2000000000) + 1000);
  let imported;
  try {
    imported = await client.invoke(new Api.contacts.ImportContacts({
      contacts: [new Api.InputPhoneContact({
        clientId,
        phone: phoneDigits,
        firstName: String(name || '').trim().slice(0, 40) || 'Contact',
        lastName: '',
      })],
    }));
  } catch (e) {
    if (isFrozenMethodError(e)) throw e;
    throw e;
  }
  const byClientId = new Map((imported.imported || []).map((entry) => [Number(entry.clientId), Number(entry.userId)]));
  const uid = byClientId.get(Number(clientId));
  let user = (imported.users || []).find((u) => uid && Number(u.id) === uid);
  if (!user) user = (imported.users || []).find((u) => u.phone && digitsOnly(u.phone) === phoneDigits);
  if (user && !(user instanceof Api.UserEmpty)) {
    cache.map.set(phoneDigits, user);
    return user;
  }
  const err = new Error('Ye number Telegram par registered nahi hai');
  err.status = 400;
  err.notRegistered = true;
  throw err;
}

// ------------------------------------------------------------ job persistence
const jobs = new Map(); // jobId -> in-memory active job

// Existing installs created before message_text was added get it automatically;
// short messages are fully recoverable from message_preview.
function ensureMessageTextColumn() {
  const cols = db.db.prepare('PRAGMA table_info(tg_user_bulk_jobs)').all().map((c) => c.name);
  if (!cols.includes('message_text')) {
    db.db.exec("ALTER TABLE tg_user_bulk_jobs ADD COLUMN message_text TEXT NOT NULL DEFAULT ''");
    db.db.exec("UPDATE tg_user_bulk_jobs SET message_text = message_preview WHERE message_text = ''");
  }
}
ensureMessageTextColumn();

function loadLogRows(jobId) {
  return db.db.prepare('SELECT * FROM tg_user_bulk_log WHERE job_id = ? ORDER BY seq').all(jobId)
    .map((r) => ({
      seq: r.seq,
      connection_id: r.connection_id,
      connection_name: r.connection_name,
      number: r.number,
      name: r.name,
      status: r.status,
      error: r.error || null,
      message_id: r.message_id || null,
      created_at: r.created_at,
      sent_at: r.sent_at || null,
    }));
}

function loadJobRow(id) {
  return db.db.prepare('SELECT * FROM tg_user_bulk_jobs WHERE id = ?').get(String(id));
}

function jobFromRow(row, withResults = false) {
  if (!row) return null;
  let accountIds = [];
  let accountNames = [];
  try { accountIds = JSON.parse(row.account_ids || '[]'); } catch {}
  try { accountNames = JSON.parse(row.account_names || '[]'); } catch {}
  const out = {
    id: row.id,
    status: row.status,
    account_ids: accountIds,
    account_names: accountNames,
    delay_ms: row.delay_ms,
    limit_per_account: row.limit_per_account,
    message_preview: row.message_preview,
    text: row.message_text || row.message_preview || '',
    media_url: row.media_url || null,
    media_type: row.media_type || null,
    default_country_code: row.default_country_code || '',
    total: row.total,
    sent: row.sent,
    failed: row.failed,
    pending: row.pending,
    invalid: row.invalid,
    pause_reason: row.pause_reason || null,
    last_error: row.last_error || null,
    created_by: row.created_by || null,
    created_at: row.created_at,
    started_at: row.started_at,
    finished_at: row.finished_at || null,
  };
  if (withResults) out.results = loadLogRows(row.id);
  return out;
}

function persistJobStats(job) {
  db.db.prepare(`UPDATE tg_user_bulk_jobs
    SET status = ?, sent = ?, failed = ?, pending = ?, pause_reason = ?, last_error = ?, finished_at = ?
    WHERE id = ?`).run(
    job.status, job.sent, job.failed, job.pending,
    job.pause_reason || null, job.last_error || null, job.finished_at || null, job.id
  );
  dbSnapshot.requestSnapshot();
}

function persistResult(job, item) {
  db.db.prepare(`UPDATE tg_user_bulk_log
    SET status = ?, error = ?, message_id = ?, sent_at = ?
    WHERE job_id = ? AND seq = ?`).run(
    item.status, item.error || null, item.message_id || null, item.sent_at || null, job.id, item.seq
  );
}

function summarizeJob(job) {
  return jobFromRow({
    ...job,
    account_ids: JSON.stringify(job.account_ids || []),
    account_names: JSON.stringify(job.account_names || []),
    message_text: job.text || job.message_text || '',
  }, false);
}

function getActiveJob() {
  for (const job of jobs.values()) {
    if (['running', 'paused', 'cancelling'].includes(job.status)) return job;
  }
  return null;
}

// On startup, resume-able jobs are paused with a clear message so nothing is
// silently lost or sends without the owner explicitly clicking Resume.
function restoreOnStartup() {
  const stale = db.db.prepare("SELECT id FROM tg_user_bulk_jobs WHERE status IN ('running', 'paused', 'cancelling')").all();
  for (const { id } of stale) {
    // Keep the original PEER_FLOOD / cooldown reason when one is already set.
    db.db.prepare("UPDATE tg_user_bulk_jobs SET status = 'paused', pause_reason = COALESCE(NULLIF(pause_reason, ''), ?) WHERE id = ?")
      .run('Server restart hua — baaki numbers safe hain. Resume dabayein.', id);
    const row = loadJobRow(id);
    if (row) jobs.set(id, { ...jobFromRow(row, true), _running: false });
  }
  if (stale.length) dbSnapshot.requestSnapshot();
  // A campaign whose job was interrupted is paused, not queued — the owner
  // decides whether to Resume or Cancel before the queue moves on.
  db.db.prepare("UPDATE tg_user_bulk_campaigns SET status = 'paused', updated_at = ? WHERE status = 'running'").run(nowSec());
}

function waitWithCancel(job, ms) {
  let remaining = ms;
  let last = Date.now();
  const tick = async () => {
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
  };
  return tick();
}

function pauseJobWithReason(job, reason) {
  job.status = 'paused';
  job.pause_reason = reason;
  persistJobStats(job);
  emit({ job_id: job.id });
}

// Returns a sideline reason when the error is a Telegram throttle (PEER_FLOOD /
// FLOOD_WAIT): the number stays pending for a later retry instead of being
// counted as a permanent failure, and that account is skipped for the rest of
// this run so the other accounts keep sending.
function handleSendError(job, item, name, err) {
  const message = String(err?.message || err || 'Unknown error').slice(0, 300);
  const wait = floodWaitSeconds(err);
  const peerFlood = /PEER_FLOOD/i.test(message);
  const frozen = isFrozenMethodError(err);
  const throttle = frozen || wait > 0 || SPAM_ERROR_RE.test(message);

  if (throttle) {
    item.status = 'pending';
    item.error = `${message} — baad me retry`;
    persistResult(job, item);
    const L = getLimits();
    let cooldownSec;
    if (peerFlood && wait === 0) {
      const strike = (floodStrikes.get(item.connection_id) || 0) + 1;
      floodStrikes.set(item.connection_id, strike);
      cooldownSec = Math.min(L.peer_flood_max_cooldown_minutes * 60, L.error_cooldown_minutes * 60 * Math.min(8, 2 ** (strike - 1)));
    } else {
      cooldownSec = wait > 0
        ? Math.min(wait + 30, L.peer_flood_max_cooldown_minutes * 60)
        : L.error_cooldown_minutes * 60;
    }
    const until = nowSec() + cooldownSec;
    setCooldown(item.connection_id, until);
    const mins = Math.max(1, Math.ceil((until - nowSec()) / 60));
    return wait > 0
      ? `"${name}" ko Telegram ne ${wait}s wait karne ko kaha (${mins} min rest). Baaki accounts chal rahe hain; iske pending numbers baad me retry honge.`
      : `"${name}" par ${message.slice(0, 80)} (${mins} min rest). Baaki accounts chal rahe hain; Resume par iske pending numbers healthy accounts par shift ho sakte hain.`;
  }

  item.status = 'failed';
  item.error = message;
  job.failed += 1;
  job.pending = Math.max(0, job.pending - 1);
  persistResult(job, item);
  return null;
}

async function runJob(job) {
  if (job._running) return;
  job._running = true;
  try {
    const connectedClients = new Map();
    const sidelined = new Map(); // connection_id -> reason (skip rest of this pass)

    while (true) {
      while (job.status === 'paused' && !job.cancel_requested) await sleep(250);
      if (job.cancel_requested || job.status === 'cancelling' || job.status !== 'running') break;

      // Build one wave: first pending item per available account (parallel across accounts).
      const usedInWave = new Set();
      const wave = [];
      for (const item of job.results) {
        if (item.status !== 'pending') continue;
        const cid = Number(item.connection_id);
        if (!cid || usedInWave.has(cid) || sidelined.has(cid)) continue;

        const acc = tgUser.listAccounts().find((a) => a.id === cid);
        const name = acc?.name || item.connection_name || `Account ${cid}`;
        const reason = quotaMessage(getQuota(cid), name);
        if (reason) {
          sidelined.set(cid, reason);
          emit({ job_id: job.id, sidelined_account: cid });
          continue;
        }

        let client = connectedClients.get(cid);
        if (!client || !client.connected) {
          client = tgUser.getClient(cid);
          if (!client) {
            sidelined.set(cid, `"${name}" abhi connected nahi hai. Channels me dobara connect karein.`);
            emit({ job_id: job.id, sidelined_account: cid });
            continue;
          }
          connectedClients.set(cid, client);
        }

        usedInWave.add(cid);
        wave.push({ item, client, cid, name });
      }

      if (!wave.length) break;

      // Admin balance gate: only send as many messages as credits available.
      let sendWave = wave;
      if (job.created_by) {
        const balance = Math.max(0, Number(db.getAdminCredits(job.created_by).balance) || 0);
        if (balance <= 0) {
          pauseJobWithReason(job, 'Balance khatam ho gaya — owner se Telegram sending credits add karwayein, phir Resume karein.');
          break;
        }
        if (sendWave.length > balance) sendWave = sendWave.slice(0, balance);
      }

      // Send this wave in parallel (one message per account at the same time).
      const outcomes = await Promise.allSettled(sendWave.map(async ({ item, client, cid, name }) => {
        if (job.cancel_requested || job.status === 'cancelled') return { item, cancelled: true };
        const peer = await getPeer(client, item.number, item.name);
        if (job.cancel_requested || job.status === 'cancelled') return { item, cancelled: true };
        const caption = personalize(job.text, item.name);
        const shortCaption = (job.media ? caption.slice(0, MAX_CAPTION_CHARS).trimEnd() : caption)
          || (job.media ? '📎' : '');
        let result;
        if (job.media) {
          result = await client.sendFile(peer, {
            file: job.media.file,
            caption: shortCaption,
            ...(job.media.forceDocument ? { forceDocument: true } : {}),
          });
        } else {
          result = await client.sendMessage(peer, { message: shortCaption });
        }
        return { item, cid, name, result };
      }));

      let sentThisWave = 0;
      let creditExhausted = false;
      for (let i = 0; i < outcomes.length; i++) {
        const outcome = outcomes[i];
        const ctx = sendWave[i];
        if (outcome.status === 'fulfilled') {
          const v = outcome.value;
          if (v && v.cancelled) continue;
          const { item, cid, result } = v;
          item.status = 'sent';
          item.message_id = String(result?.id ?? (Array.isArray(result) ? result[0]?.id : '') ?? '') || null;
          item.sent_at = nowSec();
          item.error = null;
          job.sent += 1;
          job.pending = Math.max(0, job.pending - 1);
          persistResult(job, item);
          recordSent(cid);
          sentThisWave += 1;
          if (job.created_by && !db.tryDeductAdminCredit(job.created_by, job.id)) {
            creditExhausted = true;
          }
          emit({ job_id: job.id, sent_to: item.number });
        } else {
          const sidelineReason = handleSendError(job, ctx.item, ctx.name, outcome.reason);
          if (sidelineReason) {
            sidelined.set(ctx.cid, sidelineReason);
            emit({ job_id: job.id, sidelined_account: ctx.cid });
          }
        }
      }

      if (sentThisWave > 0) persistJobStats(job);
      if (creditExhausted) {
        pauseJobWithReason(job, 'Balance khatam ho gaya — owner se Telegram sending credits add karwayein, phir Resume karein.');
        break;
      }
      if (job.cancel_requested || job.status === 'paused' || job.status === 'cancelling') continue;

      const morePending = job.results.some((r) => r.status === 'pending');
      if (!morePending) break;
      // Respect configured delay between waves (all accounts sent in parallel each wave).
      if (morePending) await waitWithCancel(job, jitter(job.delay_ms));
    }

    if (job.cancel_requested) {
      job.status = 'cancelled';
      job.finished_at = nowSec();
    } else if (job.status === 'running') {
      const remaining = job.results.filter((r) => r.status === 'pending');
      if (remaining.length) {
        // Only sidelined accounts are left. Pause so the owner can Resume later;
        // healthy accounts already finished their share in this pass.
        const reasons = [...new Set(sidelined.values())];
        pauseJobWithReason(job, reasons.join(' · ') || 'Kuch numbers pending hain — Resume dabayein.');
      } else {
        job.status = 'done';
        job.finished_at = nowSec();
        for (const cid of new Set(job.results.filter((r) => r.status === 'sent').map((r) => r.connection_id).filter(Boolean))) {
          const c = getCounters(cid);
          if (c.cooldown_until < job.finished_at + JOB_COOLDOWN_MS / 1000) {
            setCooldown(cid, job.finished_at + JOB_COOLDOWN_MS / 1000);
          }
        }
      }
    }
    if (['done', 'cancelled', 'failed'].includes(job.status)) job.pause_reason = null;
    persistJobStats(job);
    emit({ job_id: job.id });
  } catch (e) {
    job.status = 'failed';
    job.last_error = String(e?.message || e).slice(0, 300);
    job.finished_at = nowSec();
    persistJobStats(job);
    emit({ job_id: job.id });
  } finally {
    job._running = false;
    syncCampaignForJob(job);
    pumpQueue();
  }
}

// ------------------------------------------------------------------- start
async function startBulk({
  accountIds,
  numbers,
  message,
  defaultCountryCode,
  delaySeconds,
  limitPerAccount,
  mediaUrl,
  mediaType,
  createdBy = null,
} = {}) {
  const chargedAgentId = createdBy ? Number(createdBy) : null;
  if (chargedAgentId) {
    const credits = db.getAdminCredits(chargedAgentId);
    if (credits.balance <= 0) {
      const err = new Error('Aapke paas Telegram sending credits nahi hain. Owner se balance add karwayein.');
      err.status = 402; throw err;
    }
  }
  const active = getActiveJob();
  if (active) {
    const err = new Error('Ek bulk send pehle se chal raha hai / paused hai. Pehle uska Resume ya Cancel karein.');
    err.status = 409; throw err;
  }

  const accounts = tgUser.listAccounts();
  const requestedIds = Array.isArray(accountIds) && accountIds.length
    ? accountIds.map(Number)
    : accounts.filter((a) => a.connected).map((a) => a.id);
  const selected = [];
  for (const id of requestedIds) {
    const acc = accounts.find((a) => a.id === id);
    if (!acc) continue;
    if (!acc.connected) {
      const err = new Error(`"${acc.name}" connected nahi hai. Pehle Channels me OTP login complete karein.`);
      err.status = 409; throw err;
    }
    if (!selected.some((a) => a.id === acc.id)) selected.push(acc);
  }
  if (!selected.length) {
    const err = new Error('Koi connected Telegram personal account select nahi kiya.');
    err.status = 400; throw err;
  }

  const text = String(message || '').trim();
  const media = resolveMedia(mediaUrl, mediaType);
  if (!text && !media) {
    const err = new Error('Message ya media attach karein.'); err.status = 400; throw err;
  }
  const maxChars = media ? MAX_CAPTION_CHARS : MAX_MESSAGE_CHARS;
  if (text.length > maxChars) {
    const err = new Error(`Message ${maxChars} characters se lamba hai${media ? ' (media caption limit)' : ''}.`);
    err.status = 400; throw err;
  }

  const raws = rawNumberList(numbers);
  if (!raws.length) {
    const err = new Error('Kam se kam ek number dalein ya CSV/TXT file import karein.');
    err.status = 400; throw err;
  }
  const L = getLimits();
  if (raws.length > L.max_contacts) {
    const err = new Error(`Ek send me max ${L.max_contacts} numbers ho sakte hain.`);
    err.status = 400; throw err;
  }

  const delayMs = Math.min(
    L.max_delay_ms,
    Math.max(L.min_delay_ms, Math.round((Number(delaySeconds) || L.default_delay_ms / 1000) * 1000))
  );
  const perAccountCap = Math.max(0, Math.min(L.max_contacts, Math.round(Number(limitPerAccount) || 0)));
  const cc = String(defaultCountryCode || '').replace(/\D/g, '').slice(0, 4);

  const seen = new Set();
  const parsed = [];
  for (const raw of raws) {
    const { number, name } = splitNameAndNumber(raw, cc);
    if (!number) {
      parsed.push({ number: raw.slice(0, 60), name: '', status: 'invalid', error: 'Invalid number — country code ke sath dalein, e.g. +91 7079621022' });
      continue;
    }
    if (seen.has(number)) continue;
    seen.add(number);
    parsed.push({ number, name, status: 'pending' });
  }
  if (!parsed.some((r) => r.status === 'pending')) {
    const err = new Error('Koi valid phone number nahi mila.'); err.status = 400; throw err;
  }

  // Round-robin distribution with a per-account campaign cap.
  const used = new Map(selected.map((a) => [a.id, 0]));
  const accountsToSend = selected.filter((a) => !quotaMessage(getQuota(a.id), a.name));
  if (!accountsToSend.length) {
    const err = new Error(quotaMessage(getQuota(selected[0].id), selected[0].name));
    err.status = 429; throw err;
  }
  let cursor = 0;
  const results = parsed.map((item) => {
    if (item.status === 'invalid') return { ...item, connection_id: null, connection_name: '' };
    let tries = 0;
    while (tries < accountsToSend.length) {
      const acc = accountsToSend[cursor % accountsToSend.length];
      cursor += 1;
      tries += 1;
      const count = used.get(acc.id) || 0;
      if (perAccountCap > 0 && count >= perAccountCap) continue;
      used.set(acc.id, count + 1);
      return { ...item, connection_id: acc.id, connection_name: acc.name };
    }
    return { ...item, status: 'failed', error: 'Per-account sending limit pura ho gaya', connection_id: null, connection_name: '' };
  });

  const id = `tg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const ts = nowSec();
  const invalid = results.filter((r) => r.status === 'invalid').length;
  const pending = results.filter((r) => r.status === 'pending').length;
  const job = {
    id,
    status: 'running',
    total: results.length,
    sent: 0,
    failed: results.length - pending - invalid,
    pending,
    invalid,
    account_ids: selected.map((a) => a.id),
    account_names: selected.map((a) => a.name),
    delay_ms: delayMs,
    limit_per_account: perAccountCap,
    message_preview: text.slice(0, 160),
    media_url: media?.url || null,
    media_type: media?.type || null,
    default_country_code: cc,
    pause_reason: null,
    last_error: null,
    created_by: chargedAgentId,
    created_at: ts,
    started_at: ts,
    finished_at: null,
    text,
    media,
    results: results.map((r, idx) => ({
      seq: idx + 1,
      connection_id: r.connection_id,
      connection_name: r.connection_name,
      number: r.number,
      name: r.name || '',
      status: r.status,
      error: r.error || null,
      message_id: null,
      created_at: ts,
      sent_at: null,
    })),
    _running: false,
    cancel_requested: false,
  };

  db.db.exec('BEGIN');
  try {
    db.db.prepare(`INSERT INTO tg_user_bulk_jobs
      (id, status, account_ids, account_names, delay_ms, limit_per_account, message_preview,
       message_text, media_url, media_type, default_country_code, total, sent, failed, pending, invalid,
       created_by, created_at, started_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      job.id, job.status, JSON.stringify(job.account_ids), JSON.stringify(job.account_names),
      job.delay_ms, job.limit_per_account, job.message_preview, job.text, job.media_url, job.media_type,
      job.default_country_code, job.total, job.sent, job.failed, job.pending, job.invalid,
      job.created_by, job.created_at, job.started_at
    );
    const insertLog = db.db.prepare(`INSERT INTO tg_user_bulk_log
      (job_id, seq, connection_id, connection_name, number, name, status, error, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const r of job.results) {
      insertLog.run(job.id, r.seq, r.connection_id, r.connection_name, r.number, r.name, r.status, r.error, ts);
    }
    db.db.exec('COMMIT');
  } catch (e) {
    db.db.exec('ROLLBACK');
    throw e;
  }
  dbSnapshot.requestSnapshot();
  jobs.set(job.id, job);
  emit({ job_id: job.id });

  // Not awaited: caller gets the job immediately and polls the live log.
  runJob(job);
  return jobFromRow(loadJobRow(job.id), true);
}

function getJob(id) {
  const live = jobs.get(String(id));
  if (live) return { ...summarizeJob(live), results: live.results };
  return jobFromRow(loadJobRow(id), true);
}

function listJobs(limit = 25) {
  return db.db.prepare('SELECT * FROM tg_user_bulk_jobs ORDER BY created_at DESC, rowid DESC LIMIT ?').all(limit)
    .map((r) => jobFromRow(r, false));
}

function getStatus({ agentId = null, isOwner = true } = {}) {
  const accounts = tgUser.listAccounts().map((a) => ({ ...a, quota: getQuota(a.id) }));
  const active = getActiveJob();
  return {
    accounts,
    active_job: active ? summarizeJob(active) : null,
    jobs: listJobs(10),
    campaigns: listCampaigns(),
    limits: getLimits(),
    // Owner is unlimited; admins see their remaining message credits.
    credits: isOwner ? null : db.getAdminCredits(agentId),
  };
}

function findJob(id) {
  return jobs.get(String(id)) || null;
}

function cancelJob(id) {
  const job = findJob(id);
  const row = loadJobRow(id);
  if (!job || !['running', 'paused', 'cancelling'].includes(job.status)) {
    return row ? jobFromRow(row, true) : null;
  }
  job.cancel_requested = true;
  // Mark cancelled immediately so the UI never gets stuck on "Cancelling…".
  // If a send is already in flight, the run loop stops right after it returns;
  // the queue is pumped only from runJob's finally in that case (no overlap).
  job.status = 'cancelled';
  job.finished_at = nowSec();
  job.pause_reason = null;
  persistJobStats(job);
  emit({ job_id: job.id });
  if (!job._running) {
    syncCampaignForJob(job);
    pumpQueue();
  }
  return summarizeJob(job);
}

function pauseJob(id) {
  const job = findJob(id);
  const row = loadJobRow(id);
  if (!job || job.status !== 'running') return row ? jobFromRow(row, true) : null;
  pauseJobWithReason(job, 'Paused by you — baaki numbers safe hain.');
  return summarizeJob(job);
}

// A PEER_FLOOD account may stay in cooldown longer than the rest of the run.
// On Resume, move its pending numbers to healthy connected accounts so the
// campaign finishes instead of repeatedly retrying the same flagged account.
function reassignBlockedPending(job) {
  const accounts = tgUser.listAccounts();
  const healthy = accounts.filter(
    (a) => job.account_ids.includes(a.id) && a.connected && !quotaMessage(getQuota(a.id), a.name)
  );
  if (!healthy.length) return 0;
  const healthyIds = new Set(healthy.map((a) => a.id));
  const used = new Map(healthy.map((a) => [a.id, 0]));
  for (const r of job.results) {
    if (r.status === 'pending' && healthyIds.has(r.connection_id)) {
      used.set(r.connection_id, (used.get(r.connection_id) || 0) + 1);
    }
  }
  let cursor = 0;
  let moved = 0;
  for (const r of job.results) {
    if (r.status !== 'pending' || !r.connection_id || healthyIds.has(r.connection_id)) continue;
    let tries = 0;
    while (tries < healthy.length) {
      const target = healthy[cursor % healthy.length];
      cursor += 1;
      tries += 1;
      const count = used.get(target.id) || 0;
      if (job.limit_per_account > 0 && count >= job.limit_per_account) continue;
      used.set(target.id, count + 1);
      r.connection_id = target.id;
      r.connection_name = target.name;
      r.error = 'Rest me hone wale account se healthy account par shift kiya gaya';
      persistResult(job, r);
      moved += 1;
      break;
    }
  }
  if (moved) dbSnapshot.requestSnapshot();
  return moved;
}

function resumeJob(id) {
  const job = findJob(id);
  if (!job) return null;
  if (job.status !== 'paused') return summarizeJob(job);

  reassignBlockedPending(job);

  const pendingByAccount = new Map();
  for (const r of job.results) {
    if (r.status === 'pending' && r.connection_id) {
      pendingByAccount.set(r.connection_id, (pendingByAccount.get(r.connection_id) || 0) + 1);
    }
  }
  const blockedReasons = [];
  for (const cid of pendingByAccount.keys()) {
    const acc = tgUser.listAccounts().find((a) => a.id === cid);
    const reason = quotaMessage(getQuota(cid), acc?.name);
    if (reason) blockedReasons.push(reason);
  }
  // Some accounts may still be resting: let the healthy ones resume now,
  // and leave the resting accounts' numbers pending for a later Resume.
  if (blockedReasons.length === pendingByAccount.size && blockedReasons.length) {
    const reason = blockedReasons.join(' · ');
    job.pause_reason = reason;
    persistJobStats(job);
    const err = new Error(reason); err.status = 429; throw err;
  }
  job.status = 'running';
  job.pause_reason = null;
  job.cancel_requested = false;
  persistJobStats(job);
  emit({ job_id: job.id });
  runJob(job);
  return summarizeJob(job);
}

function deleteJob(id) {
  const live = findJob(id);
  if (live && ['running', 'paused', 'cancelling'].includes(live.status)) {
    const err = new Error('Pehle job ko Cancel karein.'); err.status = 409; throw err;
  }
  jobs.delete(String(id));
  const r = db.db.prepare('DELETE FROM tg_user_bulk_jobs WHERE id = ?').run(String(id));
  if (r.changes) dbSnapshot.requestSnapshot();
  return r.changes > 0;
}

function csvForJob(id) {
  const job = getJob(id);
  if (!job) return null;
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const started = job.started_at ? new Date(job.started_at * 1000).toLocaleString('en-GB') : '';
  const rows = [
    ['Date', 'Job ID', 'Account', 'Number', 'Name', 'Status', 'Detail', 'Message ID', 'Message'],
    ...(job.results || []).map((r) => [
      started, job.id, r.connection_name || '', r.number || '', r.name || '',
      r.status || '', r.error || '', r.message_id || '', job.message_preview || '',
    ]),
  ];
  return `\uFEFF${rows.map((row) => row.map(cell).join(',')).join('\r\n')}`;
}

// ---------------------------------------------------- multiple campaign setups
// Each campaign stores its own accounts, numbers, message, media, delay and
// per-account cap. Campaigns run sequentially through a safe queue: only one
// sending job is active at a time so per-account flood caps are respected.

function campaignFromRow(r) {
  if (!r) return null;
  let accountIds = [];
  try { accountIds = JSON.parse(r.account_ids || '[]'); } catch {}
  return {
    id: r.id,
    name: r.name,
    status: r.status,
    account_ids: accountIds,
    numbers_text: r.numbers_text || '',
    numbers_count: rawNumberList(r.numbers_text || '').length,
    message_text: r.message_text || '',
    media_url: r.media_url || null,
    media_type: r.media_type || null,
    delay_ms: r.delay_ms,
    limit_per_account: r.limit_per_account,
    default_country_code: r.default_country_code || '',
    queue_order: r.queue_order,
    last_job_id: r.last_job_id || null,
    last_error: r.last_error || null,
    run_count: r.run_count || 0,
    created_by: r.created_by || null,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

function listCampaigns() {
  return db.db.prepare(`SELECT * FROM tg_user_bulk_campaigns ORDER BY
    CASE status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 WHEN 'paused' THEN 2 WHEN 'draft' THEN 3 ELSE 4 END,
    queue_order, created_at DESC`).all().map(campaignFromRow);
}

function getCampaign(id) {
  return campaignFromRow(db.db.prepare('SELECT * FROM tg_user_bulk_campaigns WHERE id = ?').get(String(id)));
}

function saveCampaign(body = {}, createdBy = null) {
  const existing = body.id ? db.db.prepare('SELECT * FROM tg_user_bulk_campaigns WHERE id = ?').get(String(body.id)) : null;
  if (body.id && !existing) {
    const err = new Error('Campaign setup not found'); err.status = 404; throw err;
  }
  const id = existing ? existing.id : `cmp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const name = String(body.name || existing?.name || '').trim().slice(0, 100)
    || `Campaign ${new Date().toLocaleString('en-GB')}`;
  const accountIds = body.account_ids !== undefined
    ? [...new Set((Array.isArray(body.account_ids) ? body.account_ids : []).map(Number).filter(Boolean))]
    : (campaignFromRow(existing)?.account_ids || []);
  const numbersText = body.numbers_text !== undefined ? String(body.numbers_text) : (existing?.numbers_text || '');
  const messageText = body.message_text !== undefined ? String(body.message_text) : (existing?.message_text || '');
  const mediaUrl = body.media_url !== undefined ? (String(body.media_url || '').trim() || null) : (existing?.media_url || null);
  const mediaType = body.media_type !== undefined ? (String(body.media_type || '').trim() || null) : (existing?.media_type || null);
  const L = getLimits();
  const delaySec = body.delay_seconds !== undefined
    ? Number(body.delay_seconds)
    : (existing ? existing.delay_ms / 1000 : L.default_delay_ms / 1000);
  const delayMs = Math.min(L.max_delay_ms, Math.max(L.min_delay_ms,
    Math.round((delaySec || L.default_delay_ms / 1000) * 1000)));
  const limitPerAccount = body.limit_per_account !== undefined
    ? Math.max(0, Math.min(L.max_contacts, Math.round(Number(body.limit_per_account) || 0)))
    : (existing?.limit_per_account || 0);
  const cc = body.default_country_code !== undefined
    ? String(body.default_country_code).replace(/\D/g, '').slice(0, 4)
    : (existing?.default_country_code || '');

  const ts = nowSec();
  if (existing) {
    db.db.prepare(`UPDATE tg_user_bulk_campaigns
      SET name = ?, account_ids = ?, numbers_text = ?, message_text = ?, media_url = ?, media_type = ?,
          delay_ms = ?, limit_per_account = ?, default_country_code = ?, updated_at = ?
      WHERE id = ?`).run(name, JSON.stringify(accountIds), numbersText, messageText, mediaUrl, mediaType,
        delayMs, limitPerAccount, cc, ts, id);
  } else {
    db.db.prepare(`INSERT INTO tg_user_bulk_campaigns
      (id, name, status, account_ids, numbers_text, message_text, media_url, media_type,
       delay_ms, limit_per_account, default_country_code, queue_order, created_by, created_at, updated_at)
      VALUES (?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`).run(
      id, name, JSON.stringify(accountIds), numbersText, messageText, mediaUrl, mediaType,
      delayMs, limitPerAccount, cc, createdBy ? Number(createdBy) : null, ts, ts
    );
  }
  dbSnapshot.requestSnapshot();
  emit({ campaign_id: id });
  return getCampaign(id);
}

function duplicateCampaign(id, createdBy = null) {
  const src = getCampaign(id);
  if (!src) return null;
  return saveCampaign({
    name: `${src.name} (copy)`.slice(0, 100),
    account_ids: src.account_ids,
    numbers_text: src.numbers_text,
    message_text: src.message_text,
    media_url: src.media_url,
    media_type: src.media_type,
    delay_seconds: src.delay_ms / 1000,
    limit_per_account: src.limit_per_account,
    default_country_code: src.default_country_code,
  }, createdBy);
}

function deleteCampaign(id) {
  const row = getCampaign(id);
  if (!row) return false;
  const active = getActiveJob();
  if (active && row.last_job_id === active.id) {
    const err = new Error('Pehle is campaign ka active job Cancel karein.'); err.status = 409; throw err;
  }
  const r = db.db.prepare('DELETE FROM tg_user_bulk_campaigns WHERE id = ?').run(String(id));
  if (r.changes) { dbSnapshot.requestSnapshot(); emit({ campaign_id: String(id) }); }
  return r.changes > 0;
}

function syncCampaignForJob(job) {
  const row = db.db.prepare('SELECT id FROM tg_user_bulk_campaigns WHERE last_job_id = ?').get(job.id);
  if (!row) return;
  const status = job.status === 'done' ? 'done'
    : job.status === 'cancelled' ? 'draft'
    : 'paused';
  const error = job.status === 'paused' ? (job.pause_reason || job.last_error)
    : job.status === 'failed' ? job.last_error : null;
  db.db.prepare('UPDATE tg_user_bulk_campaigns SET status = ?, last_error = ?, queue_order = 0, updated_at = ? WHERE id = ?')
    .run(status, error ? String(error).slice(0, 300) : null, nowSec(), row.id);
}

// Starts the next queued campaign only when no job is active/running/paused.
async function pumpQueue() {
  if (getActiveJob()) return null;
  const next = db.db.prepare("SELECT * FROM tg_user_bulk_campaigns WHERE status = 'queued' ORDER BY queue_order, created_at, rowid LIMIT 1").get();
  if (!next) return null;
  try {
    const job = await startBulk({
      accountIds: campaignFromRow(next).account_ids,
      numbers: next.numbers_text,
      message: next.message_text,
      defaultCountryCode: next.default_country_code,
      delaySeconds: next.delay_ms / 1000,
      limitPerAccount: next.limit_per_account,
      mediaUrl: next.media_url,
      mediaType: next.media_type,
      createdBy: next.created_by || null,
    });
    db.db.prepare("UPDATE tg_user_bulk_campaigns SET status = 'running', last_job_id = ?, last_error = NULL, run_count = run_count + 1, queue_order = 0, updated_at = ? WHERE id = ?")
      .run(job.id, nowSec(), next.id);
    dbSnapshot.requestSnapshot();
    emit({ campaign_id: next.id, job_id: job.id });
    return job;
  } catch (e) {
    // Stop the queue on the first failure so the rest stay queued until fixed.
    db.db.prepare("UPDATE tg_user_bulk_campaigns SET status = 'paused', last_error = ?, queue_order = 0, updated_at = ? WHERE id = ?")
      .run(String(e?.message || e).slice(0, 300), nowSec(), next.id);
    dbSnapshot.requestSnapshot();
    emit({ campaign_id: next.id });
    return null;
  }
}

function queueCampaign(id, { front = false } = {}) {
  const row = getCampaign(id);
  if (!row) {
    const err = new Error('Campaign setup not found'); err.status = 404; throw err;
  }
  if (row.status === 'running') {
    const err = new Error('Ye campaign abhi chal raha hai.'); err.status = 409; throw err;
  }
  const maxOrder = db.db.prepare("SELECT COALESCE(MAX(queue_order), 0) AS m FROM tg_user_bulk_campaigns WHERE status = 'queued'").get().m;
  db.db.prepare("UPDATE tg_user_bulk_campaigns SET status = 'queued', queue_order = ?, last_error = NULL, updated_at = ? WHERE id = ?")
    .run(front ? -1 : maxOrder + 1, nowSec(), row.id);
  dbSnapshot.requestSnapshot();
  emit({ campaign_id: row.id });
  // Starts immediately if nothing is active, otherwise waits in line.
  pumpQueue();
  return getCampaign(row.id);
}

function dequeueCampaign(id) {
  const row = getCampaign(id);
  if (!row) return null;
  if (row.status === 'queued') {
    db.db.prepare("UPDATE tg_user_bulk_campaigns SET status = 'draft', queue_order = 0, updated_at = ? WHERE id = ?")
      .run(nowSec(), row.id);
    dbSnapshot.requestSnapshot();
    emit({ campaign_id: row.id });
  }
  return getCampaign(row.id);
}

function cancelQueue() {
  const r = db.db.prepare("UPDATE tg_user_bulk_campaigns SET status = 'draft', queue_order = 0, updated_at = ? WHERE status = 'queued'").run(nowSec());
  if (r.changes) { dbSnapshot.requestSnapshot(); emit({}); }
  return r.changes;
}

module.exports = {
  LIMITS: BASE_LIMITS,
  getLimits,
  setLimits,
  resetAccountQuota,
  restoreOnStartup,
  getStatus,
  startBulk,
  getJob,
  listJobs,
  cancelJob,
  pauseJob,
  resumeJob,
  deleteJob,
  csvForJob,
  getQuota,
  getPeer,
  floodWaitSeconds,
  listCampaigns,
  getCampaign,
  saveCampaign,
  duplicateCampaign,
  deleteCampaign,
  queueCampaign,
  dequeueCampaign,
  cancelQueue,
  pumpQueue,
};
