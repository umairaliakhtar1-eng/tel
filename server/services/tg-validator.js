// Telegram validator (admin/owner only).
//
// Validates pasted phone numbers / @usernames against EVERY connected personal
// Telegram account (the same MTProto sessions used by the inbox and bulk sender).
// Lookups are distributed round-robin across the connected accounts, with
// automatic fallback to another account on flood/spam/network errors.
// Returns Telegram name, username, bio and last-seen status (online / offline
// with exact time, recently, within a week/month, or hidden by privacy).

const crypto = require('node:crypto');
const { Api } = require('telegram');
const db = require('../db');
const dbSnapshot = require('./db-snapshot');
const { broadcast } = require('../realtime');
const tgUser = require('./telegram-user');
const { rawNumberList, normalizeNumber, splitNameAndNumber } = require('./wa-qr');
const { getPeer, floodWaitSeconds } = require('./tg-bulk');

const MAX_ITEMS = 10000;
const MIN_DELAY_MS = 200;
const MAX_DELAY_MS = 30000;
const DEFAULT_DELAY_MS = 800;
const LOOKUP_TIMEOUT_MS = 12000;
const ENTRY_TIMEOUT_MS = 45000;

function nowSec() { return Math.floor(Date.now() / 1000); }

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (timer.unref) timer.unref();
  });
}

function emit(event = {}) {
  try { broadcast('tg-validator', { ...event, status: getStatus() }); } catch {}
}

async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timeout`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function safeJsonArray(value) {
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

// ------------------------------------------------------------ input parsing
function parseInput(input, defaultCountryCode) {
  const cc = String(defaultCountryCode || '').replace(/\D/g, '');
  const seen = new Set();
  const items = [];
  for (const raw of rawNumberList(input)) {
    const text = String(raw || '').trim();
    if (!text) continue;
    const urlMatch = text.match(/(?:https?:\/\/)?(?:www\.)?t\.me\/([a-zA-Z0-9_]{5,32})(?:[/?#]|$)/i);
    const atMatch = text.match(/^@([a-zA-Z0-9_]{5,32})$/);
    // Plain usernames are only accepted with an underscore (e.g. ali_khan) so
    // stray words / CSV headers are not mistaken for Telegram usernames.
    const plainUserMatch = /^[a-zA-Z][a-zA-Z0-9_]{3,31}$/.test(text) && text.includes('_');
    let entry;
    if (urlMatch || atMatch || plainUserMatch) {
      const username = urlMatch ? urlMatch[1] : atMatch ? atMatch[1] : text;
      entry = { kind: 'username', username, input: text };
    } else {
      const parsed = splitNameAndNumber(text, cc);
      if (parsed.number) {
        entry = { kind: 'phone', number: parsed.number, name: parsed.name, input: text };
      } else {
        entry = { kind: 'invalid', input: text, error: 'Number parse nahi ho saka (default country code set karein)' };
      }
    }
    const key = entry.kind === 'phone' ? `p:${entry.number}`
      : entry.kind === 'username' ? `u:${entry.username.toLowerCase()}`
      : `bad:${entry.input}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(entry);
    if (items.length >= MAX_ITEMS) break;
  }
  return items;
}

// -------------------------------------------------------------- user details
function lastSeenOf(user) {
  const st = user && user.status;
  if (!st || st.className === 'UserStatusEmpty') return { label: 'Hidden', type: 'hidden', at: null };
  if (st.className === 'UserStatusOnline') {
    return { label: 'Online', type: 'online', at: st.expires ? Number(st.expires) : null };
  }
  if (st.className === 'UserStatusOffline') {
    return { label: 'Offline', type: 'offline', at: st.wasOnline ? Number(st.wasOnline) : null };
  }
  if (st.className === 'UserStatusRecently') return { label: 'Last seen recently', type: 'recently', at: null };
  if (st.className === 'UserStatusLastWeek') return { label: 'Last seen within a week', type: 'last_week', at: null };
  if (st.className === 'UserStatusLastMonth') return { label: 'Last seen within a month', type: 'last_month', at: null };
  return { label: 'Hidden', type: 'hidden', at: null };
}

function fullNameOf(user) {
  return [user.firstName, user.lastName].filter(Boolean).join(' ').trim();
}

const NOT_REGISTERED_RE = /registered nahi|not registered|USERNAME_NOT_OCCUPIED|USERNAME_INVALID|USER_NOT_FOUND|PEER_ID_INVALID/i;
const FLOOD_RE = /FLOOD_WAIT|A wait of \d+ seconds|PEER_FLOOD|spam|too many requests|rate.?limit/i;

async function refreshFullUser(client, user) {
  if (!user || !user.accessHash) return { user, bio: '' };
  try {
    const res = await client.invoke(new Api.users.GetFullUser({
      id: new Api.InputPeerUser({ userId: user.id, accessHash: user.accessHash }),
    }));
    const fresh = (res.users || []).find((u) => u && u.className === 'User' && Number(u.id) === Number(user.id));
    return { user: fresh || user, bio: String(res.fullUser?.about || '') };
  } catch {
    return { user, bio: '' };
  }
}

async function resolveWithAccount(client, entry) {
  let user = null;
  if (entry.kind === 'phone') {
    user = await getPeer(client, entry.number, entry.name);
  } else if (entry.kind === 'username') {
    const res = await client.invoke(new Api.contacts.ResolveUsername({ username: entry.username }));
    user = (res.users || []).find((u) => u && u.className === 'User');
    if (!user) {
      const err = new Error('Ye username Telegram par nahi mila');
      err.notRegistered = true;
      throw err;
    }
  }
  if (!user || user.className === 'UserEmpty' || user.deleted) {
    const err = new Error(entry.kind === 'phone' ? 'Ye number Telegram par registered nahi hai' : 'Ye username Telegram par nahi mila');
    err.notRegistered = true;
    throw err;
  }
  return await refreshFullUser(client, user);
}

function resultFromUser(entry, user, bio, account) {
  const seen = lastSeenOf(user);
  return {
    input: entry.input || entry.number || entry.username || '',
    number: String(user.phone || entry.number || ''),
    username: user.username ? `@${user.username}` : '',
    name: fullNameOf(user) || entry.name || '',
    bio: String(bio || '').trim(),
    telegram_user_id: user.id != null ? String(user.id) : null,
    last_seen: seen.label,
    last_seen_type: seen.type,
    last_seen_at: seen.at,
    is_bot: user.bot ? 1 : 0,
    connection_id: account.id,
    connection_name: account.name || `Account #${account.id}`,
    status: 'valid',
    error: null,
  };
}

// -------------------------------------------------------------- persistence
function loadResults(jobId) {
  return db.db.prepare('SELECT * FROM tg_validator_results WHERE job_id = ? ORDER BY seq').all(String(jobId))
    .map((r) => ({
      seq: r.seq,
      input: r.input,
      number: r.number || '',
      username: r.username || '',
      name: r.name || '',
      bio: r.bio || '',
      telegram_user_id: r.telegram_user_id || null,
      last_seen: r.last_seen || '',
      last_seen_type: r.last_seen_type || '',
      last_seen_at: r.last_seen_at || null,
      is_bot: !!r.is_bot,
      connection_id: r.connection_id || null,
      connection_name: r.connection_name || '',
      status: r.status,
      error: r.error || null,
      created_at: r.created_at,
      checked_at: r.checked_at || null,
    }));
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
    default_country_code: row.default_country_code || '',
    total: row.total,
    valid: row.valid,
    invalid: row.invalid,
    error: row.error,
    pending: row.pending,
    last_error: row.last_error || null,
    created_by: row.created_by || null,
    created_at: row.created_at,
    started_at: row.started_at,
    finished_at: row.finished_at || null,
  };
  if (withResults) out.results = loadResults(row.id);
  return out;
}

function getJob(id) {
  const row = db.db.prepare('SELECT * FROM tg_validator_jobs WHERE id = ?').get(String(id));
  return jobFromRow(row, true);
}

function listJobs(limit = 15) {
  return db.db.prepare('SELECT * FROM tg_validator_jobs ORDER BY created_at DESC, rowid DESC LIMIT ?').all(limit)
    .map((r) => jobFromRow(r, false));
}

function getStatus() {
  const accounts = tgUser.listAccounts();
  const active = db.db.prepare("SELECT * FROM tg_validator_jobs WHERE status = 'running' ORDER BY created_at DESC LIMIT 1").get();
  return {
    accounts,
    active_job: active ? jobFromRow(active, false) : null,
    jobs: listJobs(10),
  };
}

function csvForJob(id) {
  const job = getJob(id);
  if (!job) return null;
  const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [
    ['Job ID', 'Input', 'Status', 'Name', 'Username', 'Phone', 'Telegram User ID', 'Last Seen', 'Last Seen At (ISO)', 'Bio', 'Bot', 'Account', 'Error'],
    ...(job.results || []).map((r) => [
      job.id, r.input, r.status, r.name, r.username, r.number, r.telegram_user_id || '',
      r.last_seen, r.last_seen_at ? new Date(r.last_seen_at * 1000).toISOString() : '',
      r.bio, r.is_bot ? 'yes' : '', r.connection_name, r.error || '',
    ]),
  ];
  return `\uFEFF${rows.map((row) => row.map(cell).join(',')).join('\r\n')}`;
}

const activeJobs = new Map(); // jobId -> { cancel_requested }
const accountCooldown = new Map(); // connection_id -> epoch ms

function persistStats(job) {
  db.db.prepare(`UPDATE tg_validator_jobs
    SET status = ?, valid = ?, invalid = ?, error = ?, pending = ?, last_error = ?, finished_at = ?
    WHERE id = ?`).run(
    job.status, job.valid, job.invalid, job.error, job.pending, job.last_error || null, job.finished_at || null, job.id
  );
  dbSnapshot.requestSnapshot();
}

function insertResult(job, seq, result) {
  db.db.prepare(`INSERT INTO tg_validator_results
    (job_id, seq, input, number, username, name, bio, telegram_user_id, last_seen, last_seen_type,
     last_seen_at, is_bot, connection_id, connection_name, status, error, checked_at)
    VALUES (@job_id, @seq, @input, @number, @username, @name, @bio, @telegram_user_id, @last_seen,
     @last_seen_type, @last_seen_at, @is_bot, @connection_id, @connection_name, @status, @error, @checked_at)`)
    .run({
      job_id: job.id,
      seq,
      input: result.input || '',
      number: result.number || '',
      username: result.username || '',
      name: result.name || '',
      bio: result.bio || '',
      telegram_user_id: result.telegram_user_id || null,
      last_seen: result.last_seen || '',
      last_seen_type: result.last_seen_type || '',
      last_seen_at: result.last_seen_at || null,
      is_bot: result.is_bot ? 1 : 0,
      connection_id: result.connection_id || null,
      connection_name: result.connection_name || '',
      status: result.status,
      error: result.error || null,
      checked_at: nowSec(),
    });
}

// ------------------------------------------------------------- run the job
function activeConnections(accountIds) {
  const rows = tgUser.listAccounts();
  return rows
    .filter((a) => a.connected && (!accountIds || !accountIds.length || accountIds.includes(a.id)))
    .map((a) => {
      const client = tgUser.getClient(a.id);
      return client ? { id: a.id, name: a.name || `Account #${a.id}`, client } : null;
    })
    .filter(Boolean);
}

function invalidResult(entry, msg) {
  return {
    input: entry.input,
    number: entry.kind === 'phone' ? entry.number : '',
    username: entry.kind === 'username' ? `@${entry.username}` : '',
    name: entry.name || '',
    status: 'invalid',
    error: msg || 'Invalid input',
    last_seen: '',
    last_seen_type: 'invalid',
  };
}

// Try every connected account (rotating the start so load is shared), with a
// hard per-account timeout so one stuck session cannot freeze the whole job.
async function lookupEntry(connections, entry, job) {
  const start = (job._cursor = ((job._cursor || 0) + 1) % connections.length);
  const order = [...connections.slice(start), ...connections.slice(0, start)];
  const deadline = Date.now() + ENTRY_TIMEOUT_MS;
  let lastErr = '';

  for (let round = 0; round < 2; round += 1) {
    if (Date.now() >= deadline) break;
    if (round > 0) {
      const cooled = order.map((a) => accountCooldown.get(a.id) || 0).filter((t) => t > Date.now());
      const waitMs = cooled.length === order.length
        ? Math.min(30000, Math.max(500, Math.min(...cooled) - Date.now() + 200))
        : Math.min(3000, Math.max(500, job.delay_ms));
      if (Date.now() + waitMs >= deadline) break;
      await sleep(waitMs);
    }
    for (const account of order) {
      if (Date.now() >= deadline) break;
      if (job.cancel_requested || activeJobs.get(job.id)?.cancel_requested) return null;
      if ((accountCooldown.get(account.id) || 0) > Date.now()) continue;
      emit({ job_id: job.id, activity: `Checking ${entry.input} via ${account.name}…` });
      try {
        const { user, bio } = await withTimeout(
          resolveWithAccount(account.client, entry),
          Math.min(LOOKUP_TIMEOUT_MS, Math.max(1000, deadline - Date.now())),
          'Telegram lookup'
        );
        return { result: resultFromUser(entry, user, bio, account), lastErr: '' };
      } catch (e) {
        const msg = String(e?.message || e || 'Lookup failed');
        lastErr = msg;
        if (e?.notRegistered || NOT_REGISTERED_RE.test(msg)) {
          // Authoritative Telegram answer: number not registered / username not found.
          return { result: invalidResult(entry, msg), lastErr: msg };
        }
        if (FLOOD_RE.test(msg)) {
          const waitSec = Math.max(30, floodWaitSeconds(e) || 60);
          accountCooldown.set(account.id, Date.now() + waitSec * 1000);
          emit({ job_id: job.id, activity: `${account.name}: flood wait ${waitSec}s — agle account par try…` });
        }
      }
    }
  }
  return { result: null, lastErr };
}

async function runJob(job, items) {
  console.log(`[tg-validator] job ${job.id} start: ${items.length} entries, ${(job.account_names || []).length} accounts`);
  const connections = activeConnections(job.account_ids);
  if (!connections.length) {
    job.status = 'error';
    job.last_error = 'Koi Telegram account connected nahi hai. Pehle Channels me account connect karein.';
    job.pending = 0;
    persistStats(job);
    emit({ job_id: job.id });
    return;
  }

  for (let i = 0; i < items.length; i += 1) {
    if (job.cancel_requested || activeJobs.get(job.id)?.cancel_requested) {
      job.status = 'cancelled';
      break;
    }
    const entry = items[i];
    let result;
    if (entry.kind === 'invalid') {
      result = invalidResult(entry, entry.error);
    } else {
      const outcome = await lookupEntry(connections, entry, job);
      if (!outcome) { job.status = 'cancelled'; break; }
      result = outcome.result || {
        input: entry.input,
        number: entry.kind === 'phone' ? entry.number : '',
        username: entry.kind === 'username' ? `@${entry.username}` : '',
        name: entry.name || '',
        status: 'error',
        error: outcome.lastErr || 'Sare accounts busy ya rate-limited hain',
        last_seen: '',
        last_seen_type: 'error',
      };
    }

    job.pending = Math.max(0, job.pending - 1);
    if (result.status === 'valid') job.valid += 1;
    else if (result.status === 'invalid') job.invalid += 1;
    else job.error += 1;
    insertResult(job, (job.seq_offset || 0) + i + 1, result);
    persistStats(job);
    emit({ job_id: job.id, result });
    console.log(`[tg-validator] ${job.id} ${result.status}: ${result.input} -> ${result.name || result.error || ''}`);

    if (job.delay_ms > 0 && i < items.length - 1) await sleep(job.delay_ms);
  }

  if (!job.status || job.status === 'running') job.status = 'completed';
  if (job.pending > 0) job.pending = 0;
  job.finished_at = nowSec();
  persistStats(job);
  activeJobs.delete(job.id);
  emit({ job_id: job.id, done: true });
}

function startValidation(body = {}, createdBy = null) {
  const items = parseInput(body.input ?? body.numbers ?? '', body.default_country_code);
  if (!items.length) {
    const err = new Error('Koi valid number ya @username dalein.');
    err.status = 400;
    throw err;
  }
  const accounts = tgUser.listAccounts().filter((a) => a.connected);
  if (!accounts.length) {
    const err = new Error('Koi Telegram account connected nahi hai. Pehle Channels me account connect karein.');
    err.status = 400;
    throw err;
  }
  let accountIds = Array.isArray(body.account_ids) ? body.account_ids.map(Number).filter(Boolean) : [];
  if (accountIds.length) {
    const valid = new Set(accounts.map((a) => a.id));
    accountIds = accountIds.filter((id) => valid.has(id));
    if (!accountIds.length) {
      const err = new Error('Selected accounts me se koi connected nahi hai.');
      err.status = 400;
      throw err;
    }
  }
  const chosen = accounts.filter((a) => !accountIds.length || accountIds.includes(a.id));
  const rawDelay = Number(body.delay_ms);
  const delayMs = Number.isFinite(rawDelay) && rawDelay >= 0
    ? Math.max(MIN_DELAY_MS, Math.min(MAX_DELAY_MS, Math.round(rawDelay)))
    : DEFAULT_DELAY_MS;
  const cc = String(body.default_country_code || '').replace(/\D/g, '').slice(0, 4);

  const id = `v_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const job = {
    id,
    status: 'running',
    account_ids: accountIds,
    account_names: chosen.map((a) => a.name),
    delay_ms: delayMs,
    default_country_code: cc,
    total: items.length,
    valid: 0,
    invalid: 0,
    error: 0,
    pending: items.length,
    last_error: null,
    created_by: createdBy,
    created_at: nowSec(),
    started_at: nowSec(),
    finished_at: null,
  };
  db.db.prepare(`INSERT INTO tg_validator_jobs
    (id, status, account_ids, account_names, delay_ms, default_country_code, total, valid, invalid,
     error, pending, created_by, created_at, started_at)
    VALUES (@id, @status, @account_ids, @account_names, @delay_ms, @default_country_code, @total,
     @valid, @invalid, @error, @pending, @created_by, @created_at, @started_at)`)
    .run({
      id: job.id,
      status: job.status,
      account_ids: JSON.stringify(job.account_ids),
      account_names: JSON.stringify(job.account_names),
      delay_ms: job.delay_ms,
      default_country_code: job.default_country_code,
      total: job.total,
      valid: job.valid,
      invalid: job.invalid,
      error: job.error,
      pending: job.pending,
      created_by: job.created_by,
      created_at: job.created_at,
      started_at: job.started_at,
    });
  dbSnapshot.requestSnapshot();

  const state = { cancel_requested: false };
  activeJobs.set(id, state);
  console.log(`[tg-validator] started ${id} (${items.length} entries, accounts: ${job.account_names.join(', ')})`);
  setImmediate(() => {
    runJob(job, items).catch((e) => {
      console.warn(`[tg-validator] job ${id} fatal:`, e.message);
      job.status = 'error';
      job.last_error = String(e?.message || e);
      job.finished_at = nowSec();
      persistStats(job);
      activeJobs.delete(id);
      emit({ job_id: id, done: true });
    });
  });
  return jobFromRow(db.db.prepare('SELECT * FROM tg_validator_jobs WHERE id = ?').get(id), true);
}

// Re-run only error/pending entries of an existing job (e.g. after a flood or
// server restart stopped it midway). Valid/invalid results are kept as-is.
function resumeJob(id) {
  const key = String(id);
  const row = db.db.prepare('SELECT * FROM tg_validator_jobs WHERE id = ?').get(key);
  if (!row) return null;
  if (activeJobs.has(key) || row.status === 'running') return getJob(key);

  const all = db.db.prepare('SELECT * FROM tg_validator_results WHERE job_id = ? ORDER BY seq').all(key);
  const redoRows = all.filter((r) => r.status === 'error' || r.status === 'pending');
  if (!redoRows.length) return getJob(key);
  const entries = redoRows.map((r) => parseInput(r.input, row.default_country_code)[0]).filter(Boolean);
  if (!entries.length) return getJob(key);

  db.db.prepare("DELETE FROM tg_validator_results WHERE job_id = ? AND status IN ('error', 'pending')").run(key);
  const kept = all.filter((r) => r.status === 'valid' || r.status === 'invalid');
  const job = {
    id: key,
    status: 'running',
    account_ids: safeJsonArray(row.account_ids),
    account_names: safeJsonArray(row.account_names),
    delay_ms: row.delay_ms,
    default_country_code: row.default_country_code || '',
    total: kept.length + entries.length,
    valid: kept.filter((r) => r.status === 'valid').length,
    invalid: kept.filter((r) => r.status === 'invalid').length,
    error: 0,
    pending: entries.length,
    last_error: null,
    created_by: row.created_by,
    created_at: row.created_at,
    started_at: nowSec(),
    finished_at: null,
    seq_offset: all.reduce((max, r) => Math.max(max, Number(r.seq) || 0), 0),
  };
  persistStats(job);
  activeJobs.set(key, { cancel_requested: false });
  console.log(`[tg-validator] resume ${key} (${entries.length} entries)`);
  setImmediate(() => {
    runJob(job, entries).catch((e) => {
      console.warn(`[tg-validator] resume ${key} fatal:`, e.message);
      job.status = 'error';
      job.last_error = String(e?.message || e);
      job.finished_at = nowSec();
      persistStats(job);
      activeJobs.delete(key);
      emit({ job_id: key, done: true });
    });
  });
  return getJob(key);
}

function cancelJob(id) {
  const state = activeJobs.get(String(id));
  if (state) state.cancel_requested = true;
  const row = db.db.prepare('SELECT * FROM tg_validator_jobs WHERE id = ?').get(String(id));
  if (!row) return null;
  if (row.status === 'running') {
    db.db.prepare("UPDATE tg_validator_jobs SET status = 'cancelled', finished_at = ? WHERE id = ?")
      .run(nowSec(), String(id));
    dbSnapshot.requestSnapshot();
    emit({ job_id: String(id) });
  }
  return getJob(id);
}

function deleteJob(id) {
  const r = db.db.prepare('DELETE FROM tg_validator_jobs WHERE id = ?').run(String(id));
  if (r.changes) dbSnapshot.requestSnapshot();
  return r.changes > 0;
}

function restoreOnStartup() {
  db.db.prepare("UPDATE tg_validator_jobs SET status = 'cancelled', finished_at = ? WHERE status = 'running'")
    .run(nowSec());
}

module.exports = {
  MAX_ITEMS,
  parseInput,
  startValidation,
  resumeJob,
  getJob,
  listJobs,
  getStatus,
  cancelJob,
  deleteJob,
  csvForJob,
  restoreOnStartup,
};
