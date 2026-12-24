const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { NewMessage } = require('telegram/events');
const QRCode = require('qrcode');
const config = require('../config');
const db = require('../db');
const dbSnapshot = require('./db-snapshot');
const { encrypt, decrypt } = require('./crypto');
const { broadcast } = require('../realtime');
const { saveUpload } = require('./uploads');

const CHANNEL = 'telegram_user';

function nowSec() { return Math.floor(Date.now() / 1000); }

// Telegram rate-limits OTP requests per phone number (PHONE_PASSWORD_FLOOD).
// Guard repeated Send OTP / Resend clicks so the cooldown does not keep growing.
const OTP_MIN_INTERVAL_MS = 60 * 1000;
const OTP_FLOOD_COOLDOWN_MS = 5 * 60 * 1000;
const otpRequests = new Map(); // normalized phone digits -> { until, flood }

function phoneKey(phone) { return String(phone || '').replace(/\D/g, '').replace(/^00/, ''); }

function checkOtpCooldown(phone) {
  const prev = otpRequests.get(phoneKey(phone));
  if (!prev) return;
  const waitMs = prev.until - Date.now();
  if (waitMs > 0) {
    const err = new Error(prev.flood
      ? `Is number par Telegram ne OTP flood lagaya hai. Abhi ${Math.ceil(waitMs / 60000)} min wait karein, phir ek hi dafa Send OTP dabayein (baar baar Resend na karein).`
      : `OTP request bahut jaldi ki gayi. ${Math.ceil(waitMs / 1000)} second wait karke dobara koshish karein.`);
    err.status = 429;
    throw err;
  }
}

function markOtpRequest(phone, flood = false, waitSec = 0) {
  const ms = flood ? Math.max(OTP_FLOOD_COOLDOWN_MS, waitSec * 1000) : OTP_MIN_INTERVAL_MS;
  otpRequests.set(phoneKey(phone), { until: Date.now() + ms, flood });
}

function friendlyAuthError(err) {
  const raw = String(err?.message || err || 'Unknown error');
  const waitMatch = raw.match(/FLOOD_WAIT_(\d+)|A wait of (\d+) seconds/i);
  const waitSec = waitMatch ? Number(waitMatch[1] || waitMatch[2]) || 0 : 0;
  if (/PHONE_PASSWORD_FLOOD/i.test(raw)) {
    return {
      status: 429,
      flood: true,
      waitSec,
      message: `Telegram ne is number par OTP flood lagaya hai (PHONE_PASSWORD_FLOOD). Baar baar Send OTP / Resend dabane se rest aur barh jata hai. ${waitSec ? `${waitSec}s` : '5–10 min'} wait karein, phir ek hi dafa code mangayein. Ye restriction phone number par hai — API ID/Hash badalne se nahi hatta. (${raw})`,
    };
  }
  if (waitSec > 0) {
    return {
      status: 429, flood: true, waitSec,
      message: `Telegram ne ${waitSec}s wait karne ko kaha. Wait karke dobara koshish karein. (${raw})`,
    };
  }
  if (/PHONE_CODE_EXPIRED/i.test(raw)) {
    return { status: 400, flood: false, waitSec: 0, message: `OTP expire ho gaya. Naya code mangayein. (${raw})` };
  }
  if (/PHONE_CODE_INVALID/i.test(raw)) {
    return { status: 400, flood: false, waitSec: 0, message: `OTP galat hai. Telegram app / SMS me sahi code dekhein. (${raw})` };
  }
  return { status: err?.status || 400, flood: false, waitSec: 0, message: raw };
}

function authKey(connectionId, key) { return `${connectionId}:${key}`; }
function readAuth(connectionId, key) {
  const row = db.db.prepare('SELECT value FROM telegram_auth WHERE key = ?').get(authKey(connectionId, key));
  if (!row) return null;
  try {
    const raw = String(row.value);
    const plain = raw.startsWith('v1:') ? decrypt(raw) : raw;
    return JSON.parse(plain);
  } catch { return null; }
}
function writeAuth(connectionId, key, value) {
  db.db.prepare('INSERT OR REPLACE INTO telegram_auth (key, value) VALUES (?, ?)').run(authKey(connectionId, key), encrypt(JSON.stringify(value)));
  dbSnapshot.requestSnapshot();
}
function removeAuth(connectionId) {
  try {
    db.db.prepare('DELETE FROM telegram_auth WHERE key LIKE ?').run(`${connectionId}:%`);
    dbSnapshot.requestSnapshot();
  } catch {}
}
function deleteAuthKey(connectionId, key) {
  try {
    db.db.prepare('DELETE FROM telegram_auth WHERE key = ?').run(authKey(connectionId, key));
    dbSnapshot.requestSnapshot();
  } catch {}
}
function hasSession(connectionId) {
  const s = readAuth(connectionId, 'session');
  return !!(s && s.session);
}

const sessions = new Map(); // connectionId -> state

function getSessionState(id) {
  const cid = Number(id);
  if (!cid) return null;
  let s = sessions.get(cid);
  if (!s) {
    // Pending OTP state is persisted (encrypted) so a server restart does not
    // lose the phoneCodeHash before the user enters the code.
    const pending = readAuth(cid, 'pending');
    s = {
      id: cid,
      phase: pending ? 'code_sent' : 'disconnected',
      me: null,
      last_error: null,
      updated_at: nowSec(),
      client: null,
      pending: pending || null,
      handlerAdded: false,
      qr: null,
      qrToken: null,
      qrMode: false,
      qrPassword: null,
    };
    sessions.set(cid, s);
  }
  return s;
}

function clearQrState(s) {
  if (!s) return;
  s.qrToken = null;
  s.qr = null;
  if (s.qrPassword) {
    const p = s.qrPassword;
    s.qrPassword = null;
    try { p.reject(new Error('QR login cancelled')); } catch {}
  }
}

function broadcastAccounts() {
  // Never broadcast the QR login token over the shared SSE stream - only the
  // owner-only /telegram-user/accounts endpoint returns qr_data_url.
  try { broadcast('telegram-user', { accounts: listAccounts(false) }); } catch {}
}
function emit(s) { s.updated_at = nowSec(); broadcastAccounts(); }

function safeJson(v) { try { return v ? JSON.parse(v) : {}; } catch { return {}; } }
function listTgConnections() {
  try {
    return db.db.prepare('SELECT id, name, enabled, account_id, extra FROM connections WHERE channel = ? ORDER BY id').all(CHANNEL)
      .map((r) => ({ ...r, extra: safeJson(r.extra) }));
  } catch { return []; }
}

function accountStatus(row, includeQr = true) {
  const s = getSessionState(row.id);
  const sessionSaved = hasSession(row.id);
  return {
    id: row.id,
    name: row.name,
    enabled: !!row.enabled,
    account_id: row.account_id || null,
    phone: (row.extra && row.extra.phone) || s?.pending?.phone || null,
    phase: s?.phase || 'disconnected',
    connected: s?.phase === 'open',
    has_session: sessionSaved,
    me: s?.me || null,
    last_error: s?.last_error || null,
    needs_code: s?.phase === 'code_sent',
    needs_qr: s?.phase === 'qr_waiting',
    needs_password: s?.phase === 'password_needed',
    login_method: s?.qrMode ? 'qr' : (s?.pending ? 'otp' : null),
    qr_data_url: includeQr && s?.phase === 'qr_waiting' ? (s.qr?.dataUrl || null) : null,
    qr_expires_at: s?.phase === 'qr_waiting' ? (s.qr?.expiresAt || null) : null,
  };
}

function listAccounts(includeQr = true) { return listTgConnections().map((r) => accountStatus(r, includeQr)); }

function getStatus(id) {
  const cid = Number(id);
  const row = db.db.prepare('SELECT id, name, enabled, account_id, extra FROM connections WHERE id = ? AND channel = ?').get(cid, CHANNEL);
  if (!row) { const err = new Error('Telegram account not found'); err.status = 404; throw err; }
  row.extra = safeJson(row.extra);
  return accountStatus(row, true);
}

function resolveApiCreds(body = {}) {
  const apiId = Number(body.api_id || body.apiId || config.telegramApiId || 0);
  const apiHash = String(body.api_hash || body.apiHash || config.telegramApiHash || '').trim();
  if (!apiId || !apiHash) {
    const err = new Error('Telegram API ID aur API Hash chahiye (my.telegram.org → API Development Tools). Form me API ID/Hash dal dein, ya server environment me TELEGRAM_API_ID / TELEGRAM_API_HASH set karein (Render Dashboard → Environment).');
    err.status = 400;
    throw err;
  }
  return { apiId, apiHash };
}

function makeClient(apiId, apiHash, sessionStr = '') {
  return new TelegramClient(new StringSession(sessionStr || ''), apiId, apiHash, {
  connectionRetries: 5,
  useWSS: true,
  useIPV6: false,
});
}

async function ensureLoginClient(connectionId, s) {
  if (s.client && s.client.connected) return s.client;
  const p = s.pending || readAuth(connectionId, 'pending');
  if (!p?.phoneCodeHash) {
    const err = new Error('Pehle Send OTP dabayein.'); err.status = 400; throw err;
  }
  s.pending = p;
  const client = makeClient(p.apiId, p.apiHash, '');
  await client.connect();
  s.client = client;
  return client;
}

function saveSessionString(connectionId, client) {
  try { const session = client.session.save(); if (session) writeAuth(connectionId, 'session', { session }); } catch (e) { console.warn('[telegram-user] save session fail:', e.message); }
}
async function safeDisconnect(client) { try { if (client && client.connected) await client.disconnect(); } catch {} }

function peerKey(peer) {
  if (!peer) return null;
  if (peer.userId != null) return String(peer.userId);
  if (peer.chatId != null) return String(peer.chatId);
  if (peer.channelId != null) return String(peer.channelId);
  if (peer.id != null) return String(peer.id);
  return null;
}

async function resolveSender(client, msg) {
  try {
    const sender = await msg.getSender();
    if (!sender) return { id: null, name: 'Telegram user', username: null, phone: null };
    const name = [sender.firstName, sender.lastName].filter(Boolean).join(' ') || sender.title || sender.username || 'Telegram user';
    return { id: sender.id ? String(sender.id) : null, name, username: sender.username || null, phone: sender.phone ? `+${sender.phone}` : null, isBot: !!sender.bot };
  } catch { return { id: null, name: 'Telegram user', username: null, phone: null }; }
}

function textFromMessage(msg) { return String((msg && (msg.message || msg.text)) || '').trim(); }

async function handleIncoming(connectionId, client, event) {
  try {
    const msg = event.message;
    if (!msg || msg.out) return;
    const peerId = peerKey(msg.peerId);
    if (!peerId) return;
    const isUser = !!(msg.peerId && msg.peerId.className === 'PeerUser');
    if (!isUser) return; // keep to private chats for now

    const sender = await resolveSender(client, msg);
    const externalId = sender.id || peerId;
    const contactName = sender.name || externalId;

    const conversation = db.findOrCreateConversation({ channel: CHANNEL, externalId, contactName, connectionId });
    try { db.setTelegramIdentity(conversation.id, { userId: sender.id, username: sender.username, phone: sender.phone }); } catch {}

    const metaId = msg.id != null ? String(msg.id) : null;
    if (metaId && db.findMessageByMetaId(metaId, conversation.id)) return;

    let body = textFromMessage(msg);
    let type = 'text';
    let mediaType = null;
    let mediaUrl = null;
    if (msg.media && !body) {
      if (msg.photo) { type = 'image'; mediaType = 'image'; body = '[Photo]'; }
      else if (msg.video || msg.videoNote) { type = 'video'; mediaType = 'video'; body = '[Video]'; }
      else if (msg.voice) { type = 'audio'; mediaType = 'audio'; body = '[Voice message]'; }
      else if (msg.document) { type = 'document'; mediaType = 'document'; body = '[Document]'; }
      else { type = 'document'; body = '[Media]'; }
    } else if (msg.media && msg.photo) { type = 'image'; mediaType = 'image'; }

    db.incrementUnread(conversation.id, false);
    db.reopenIfResolved(conversation.id);

    const record = db.addMessage({ conversationId: conversation.id, direction: 'inbound', body: body || '[Message]', type, metaId, mediaType, mediaUrl, sender: 'customer' });
    const full = db.getConversation(conversation.id);
    broadcast('message', { conversation: full, message: record });
    console.log(`[telegram-user] <- ${contactName} (${connectionId}): ${(body || '').slice(0, 80)}`);
  } catch (e) { console.warn('[telegram-user] incoming error:', e.message); }
}

async function attachHandler(connectionId, client) {
  const s = getSessionState(connectionId);
  if (s?.handlerAdded) return;
  client.addEventHandler((event) => handleIncoming(connectionId, client, event), new NewMessage({ incoming: true }));
  if (s) s.handlerAdded = true;
}

async function connectClient(connectionId, client, row) {
  const s = getSessionState(connectionId);
  s.phase = 'connecting'; s.last_error = null; emit(s);
  await client.connect();
  const me = await client.getMe();
  s.client = client;
  s.phase = 'open';
  s.me = { id: me?.id ? String(me.id) : null, name: [me?.firstName, me?.lastName].filter(Boolean).join(' ') || me?.username || row.name, username: me?.username || null, phone: me?.phone ? `+${me.phone}` : null };
  s.last_error = null;
  const extra = safeJson(row.extra);
  if (s.me.phone) extra.phone = s.me.phone;
  if (s.me.username) extra.username = s.me.username;
  db.updateConnection(connectionId, { accountId: s.me.id || row.account_id || null, extra, name: row.name || s.me.name });
  saveSessionString(connectionId, client);
  deleteAuthKey(connectionId, 'pending');
  s.pending = null;
  s.qrMode = false;
  clearQrState(s);
  await attachHandler(connectionId, client);
  emit(s);
  console.log(`[telegram-user] connected ${connectionId} (${s.me.name})`);
  return accountStatus({ ...row, extra, account_id: s.me.id || row.account_id });
}

function ensureConnectionRow({ id, name, phone } = {}) {
  if (id) {
    const row = db.db.prepare('SELECT * FROM connections WHERE id = ? AND channel = ?').get(Number(id), CHANNEL);
    if (!row) { const err = new Error('Telegram account not found'); err.status = 404; throw err; }
    row.extra = safeJson(row.extra);
    if (phone) { row.extra.phone = phone; db.updateConnection(row.id, { extra: row.extra }); }
    if (name && String(name).trim()) db.updateConnection(row.id, { name: String(name).trim() });
    return db.db.prepare('SELECT * FROM connections WHERE id = ?').get(row.id) ? { ...row, ...db.db.prepare('SELECT * FROM connections WHERE id = ?').get(row.id), extra: safeJson(db.db.prepare('SELECT * FROM connections WHERE id = ?').get(row.id).extra) } : row;
  }
  const cleanName = String(name || '').trim() || `Telegram ${Date.now().toString(36)}`;
  const created = db.createConnection({ channel: CHANNEL, name: cleanName, apiHost: 'telegram_user', extra: phone ? { phone } : {}, enabled: true });
  return { ...created, extra: phone ? { phone } : {} };
}

async function startLogin(body = {}) {
  const { apiId, apiHash } = resolveApiCreds(body);
  const phone = String(body.phone || '').trim();
  if (!phone) { const err = new Error('Phone number zaroori hai (international format, e.g. +923001234567)'); err.status = 400; throw err; }
  checkOtpCooldown(phone);
  const row = ensureConnectionRow({ id: body.id || body.connection_id, name: body.name, phone });
  const cid = row.id;
  const s = getSessionState(cid);
  clearQrState(s);
  s.qrMode = false;
  if (s.client) { try { await safeDisconnect(s.client); } catch {} }
  const client = makeClient(apiId, apiHash, '');
  s.phase = 'connecting'; s.last_error = null; emit(s);
  let result;
  try {
    await client.connect();
    result = await client.sendCode({ apiId, apiHash }, phone);
  } catch (e) {
    const info = friendlyAuthError(e);
    markOtpRequest(phone, info.flood, info.waitSec);
    try { await safeDisconnect(client); } catch {}
    s.phase = 'disconnected';
    s.client = null;
    s.last_error = info.message;
    emit(s);
    const err = new Error(info.message); err.status = info.status; throw err;
  }
  markOtpRequest(phone, false);
  s.client = client;
  s.pending = { phoneCodeHash: result.phoneCodeHash, phone, apiId, apiHash, isCodeViaApp: !!result.isCodeViaApp };
  writeAuth(cid, 'pending', s.pending);
  s.phase = 'code_sent';
  s.last_error = null;
  const extra = safeJson(row.extra); extra.phone = phone; extra.api_id = apiId;
  writeAuth(cid,'config',{apiId, apiHash});
  db.updateConnection(cid, { extra, name: row.name });
  emit(s);
  return { ok: true, id: cid, phase: s.phase, phone, message: 'OTP code Telegram par bhej diya gaya hai. Code enter karein.' };
}

// QR code login (Telegram's official auth.exportLoginToken / loginToken flow).
// The QR encodes `tg://login?token=...`; scanning it in the Telegram app
// authorizes this MTProto client with no phone number or OTP needed.
async function startQrLogin(body = {}) {
  const { apiId, apiHash } = resolveApiCreds(body);
  const row = ensureConnectionRow({ id: body.id || body.connection_id, name: body.name });
  const cid = row.id;
  const s = getSessionState(cid);
  clearQrState(s);
  if (s.client) { try { await safeDisconnect(s.client); } catch {} }
  s.client = null;
  s.pending = null;
  s.qrMode = true;
  s.phase = 'connecting';
  s.last_error = null;
  emit(s);

  const extra = safeJson(row.extra);
  extra.api_id = apiId;
  writeAuth(cid, 'config', { apiId, apiHash });
  db.updateConnection(cid, { extra, name: row.name });

  const client = makeClient(apiId, apiHash, '');
  s.client = client;
  const myToken = Symbol('qr-login');
  s.qrToken = myToken;
  const firstQr = {};
  firstQr.promise = new Promise((resolve, reject) => { firstQr.resolve = resolve; firstQr.reject = reject; });
  let firstQrDone = false;

  (async () => {
    try {
      await client.connect();
      if (s.qrToken !== myToken) return;
      await client.signInUserWithQrCode({ apiId, apiHash }, {
        qrCode: async ({ token, expires }) => {
          if (s.qrToken !== myToken) return;
          const url = `tg://login?token=${Buffer.from(token).toString('base64url')}`;
          const dataUrl = await QRCode.toDataURL(url, { width: 280, margin: 1 });
          if (s.qrToken !== myToken) return;
          s.qr = { dataUrl, url, expiresAt: Date.now() + expires * 1000 };
          s.phase = 'qr_waiting';
          s.last_error = null;
          emit(s);
          if (!firstQrDone) { firstQrDone = true; firstQr.resolve(); }
        },
        password: async () => {
          if (s.qrToken !== myToken) throw new Error('QR login cancelled');
          s.qr = null;
          s.phase = 'password_needed';
          s.last_error = null;
          emit(s);
          return await new Promise((resolve, reject) => { s.qrPassword = { resolve, reject }; });
        },
        onError: async (err) => {
          if (s.qrToken !== myToken) return true;
          const p = s.qrPassword;
          s.qrPassword = null;
          if (p) { try { p.reject(err); } catch {} }
          s.last_error = friendlyAuthError(err).message;
          emit(s);
          return false; // let the user retry the 2FA password
        },
      });
      if (s.qrToken !== myToken) return;
      s.qr = null;
      const fresh = db.db.prepare('SELECT * FROM connections WHERE id = ?').get(cid);
      fresh.extra = safeJson(fresh.extra);
      await connectClient(cid, client, fresh);
    } catch (e) {
      if (s.qrToken !== myToken) return;
      const info = friendlyAuthError(e);
      s.qr = null;
      s.qrMode = false;
      s.phase = 'disconnected';
      s.last_error = /QR login cancelled/i.test(info.message) ? null : info.message;
      s.client = null;
      emit(s);
      if (!firstQrDone) {
        firstQrDone = true;
        firstQr.reject(new Error(s.last_error || 'QR code generate nahi ho saka.'));
      }
    }
  })();

  try {
    await Promise.race([
      firstQr.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('QR generate hone me waqt lag raha hai. Dobara koshish karein.')), 20000)),
    ]);
  } catch (e) {
    clearQrState(s);
    try { await safeDisconnect(client); } catch {}
    s.client = null;
    s.qrMode = false;
    s.phase = 'disconnected';
    s.last_error = e.message;
    emit(s);
    throw e;
  }
  return {
    ok: true,
    id: cid,
    phase: s.phase,
    qr_data_url: s.qr?.dataUrl || null,
    expires_at: s.qr?.expiresAt || null,
    message: 'QR code tayyar hai. Telegram app se scan karein.',
  };
}

async function cancelQrLogin(body = {}) {
  const cid = Number(body.id || body.connection_id);
  if (!cid) { const err = new Error('connection id required'); err.status = 400; throw err; }
  const s = getSessionState(cid);
  clearQrState(s);
  if (s.client) { try { await safeDisconnect(s.client); } catch {} }
  s.client = null;
  s.qrMode = false;
  if (['qr_waiting', 'password_needed', 'connecting'].includes(s.phase)) s.phase = 'disconnected';
  emit(s);
  return { ok: true, id: cid, phase: s.phase };
}

async function resendCode(body = {}) {
  const cid = Number(body.id || body.connection_id);
  if (!cid) { const err = new Error('connection id required'); err.status = 400; throw err; }
  const s = getSessionState(cid);
  const phone = s.pending?.phone;
  if (phone) checkOtpCooldown(phone);
  try {
    const client = await ensureLoginClient(cid, s);
    const res = await client.invoke(new Api.auth.ResendCode({
      phoneNumber: s.pending.phone,
      phoneCodeHash: s.pending.phoneCodeHash,
    }));
    if (res.phoneCodeHash) {
      s.pending.phoneCodeHash = res.phoneCodeHash;
      writeAuth(cid, 'pending', s.pending);
    }
    markOtpRequest(phone, false);
    s.phase = 'code_sent';
    s.last_error = null;
    emit(s);
    return { ok: true, id: cid, phase: s.phase, message: 'OTP dobara bhej diya gaya. Telegram app / SMS check karein.' };
  } catch (e) {
    const info = friendlyAuthError(e);
    if (phone) markOtpRequest(phone, info.flood, info.waitSec);
    s.last_error = info.message;
    emit(s);
    const err = new Error(info.message); err.status = info.status; throw err;
  }
}

async function confirmCode(body = {}) {
  const cid = Number(body.id || body.connection_id);
  if (!cid) { const err = new Error('connection id required'); err.status = 400; throw err; }
  const s = getSessionState(cid);
  if (!s.pending) { const err = new Error('Pehle phone number se login start karein.'); err.status = 400; throw err; }
  const code = String(body.code || '').trim().replace(/\s+/g, '');
  if (!code) { const err = new Error('OTP code zaroori hai'); err.status = 400; throw err; }
  try {
    const client = await ensureLoginClient(cid, s);
    await client.invoke(new Api.auth.SignIn({ phoneNumber: s.pending.phone, phoneCodeHash: s.pending.phoneCodeHash, phoneCode: code }));
    const row = db.db.prepare('SELECT * FROM connections WHERE id = ?').get(cid);
    row.extra = safeJson(row.extra);
    return await connectClient(cid, client, row);
  } catch (e) {
    const msg = String(e?.message || e);
    if (msg.includes('SESSION_PASSWORD_NEEDED')) {
      s.phase = 'password_needed'; s.last_error = null; emit(s);
      return { ok: false, id: cid, phase: 'password_needed', needs_password: true, message: '2FA password required.' };
    }
    s.last_error = msg; s.phase = 'code_sent'; emit(s);
    const err = new Error(msg); err.status = 400; throw err;
  }
}

async function confirmPassword(body = {}) {
  const cid = Number(body.id || body.connection_id);
  if (!cid) { const err = new Error('connection id required'); err.status = 400; throw err; }
  const s = getSessionState(cid);
  const password = String(body.password || '');
  if (!password) { const err = new Error('2FA password zaroori hai'); err.status = 400; throw err; }
  if (s.qrPassword) {
    const p = s.qrPassword;
    s.qrPassword = null;
    p.resolve(password);
    return { ok: true, id: cid, phase: 'connecting', message: '2FA password check ho raha hai...' };
  }
  if (s.qrMode && s.phase === 'password_needed') {
    const err = new Error('QR login session expire ho gaya hai. Cancel karke dobara QR scan karein.');
    err.status = 400;
    throw err;
  }
  if (!s.pending) { const err = new Error('Pehle login start karein.'); err.status = 400; throw err; }
  try {
    const client = await ensureLoginClient(cid, s);
    await client.signInWithPassword({ apiId: s.pending.apiId, apiHash: s.pending.apiHash }, { password: () => password, onError: async () => {} });
    const row = db.db.prepare('SELECT * FROM connections WHERE id = ?').get(cid);
    row.extra = safeJson(row.extra);
    return await connectClient(cid, client, row);
  } catch (e) {
    s.last_error = String(e?.message || e); s.phase = 'password_needed'; emit(s);
    const err = new Error(s.last_error); err.status = 400; throw err;
  }
}

async function connectSaved(id) {
  const cid = Number(id);
  const row = db.db.prepare('SELECT * FROM connections WHERE id = ? AND channel = ?').get(cid, CHANNEL);
  if (!row) { const err = new Error('Telegram account not found'); err.status = 404; throw err; }
  row.extra = safeJson(row.extra);
  const saved = readAuth(cid, 'session');
  if (!saved?.session) { const err = new Error('Is account ka session nahi mila. Dobara login karein.'); err.status = 400; throw err; }
  const savedCfg = readAuth(cid,'config') || {};
  const apiId = Number(row.extra.api_id || savedCfg.apiId || config.telegramApiId || 0);
  const apiHash = String(row.extra.api_hash || savedCfg.apiHash || config.telegramApiHash || '');
  if (!apiId || !apiHash) { const err = new Error('API ID/Hash missing. .env me TELEGRAM_API_ID/HASH set karein.'); err.status = 400; throw err; }
  const s = getSessionState(cid);
  if (s.client) { try { await safeDisconnect(s.client); } catch {} }
  const client = makeClient(apiId, apiHash, saved.session);
  return await connectClient(cid, client, row);
}

async function autoStart() {
  for (const row of listTgConnections()) {
    if (!row.enabled || !hasSession(row.id)) continue;
    try { await connectSaved(row.id); }
    catch (e) { console.warn(`[telegram-user] auto-connect failed ${row.id}: ${e.message}`); const s=getSessionState(row.id); s.phase='disconnected'; s.last_error=e.message; emit(s); }
  }
}

async function logout(id) {
  const cid = Number(id);
  const s = getSessionState(cid);
  clearQrState(s);
  if (s) s.qrMode = false;
  if (s?.client) {
    try { await s.client.invoke(new Api.auth.LogOut()); } catch {}
    await safeDisconnect(s.client);
  }
  if (s) { s.client = null; s.pending = null; s.phase = 'disconnected'; s.me = null; s.last_error = null; emit(s); }
  removeAuth(cid);
  return { ok: true };
}

async function removeAccount(id) {
  const cid = Number(id);
  const row = db.db.prepare('SELECT id FROM connections WHERE id = ? AND channel = ?').get(cid, CHANNEL);
  if (!row) { const err = new Error('Telegram account not found'); err.status = 404; throw err; }
  await logout(cid);
  try { db.deleteConnection(cid); } catch { db.updateConnection(cid, { enabled: false }); }
  sessions.delete(cid);
  broadcastAccounts();
  return { ok: true };
}

async function sendText(externalId, text, attachment, connectionId) {
  const cid = Number(connectionId);
  const s = getSessionState(cid);
  if (!s?.client || s.phase !== 'open') return { ok: false, error: 'Telegram account connected nahi hai. Channels me login karein.' };
  try {
    const peer = Number(externalId);
    if (!peer) return { ok: false, error: 'Invalid Telegram user id' };
    if (attachment?.url) {
      // simple: send as file/url text fallback
      const caption = String(text || '').trim();
      const url = String(attachment.url);
      if (/^https?:\/\//i.test(url)) {
        await s.client.sendFile(peer, { file: url, caption, forceDocument: attachment.type === 'document' });
      } else {
        // local file
        const path = require('node:path');
        const fs = require('node:fs');
        const config = require('../config');
        const filePath = path.join(config.uploadDir, path.basename(url));
        if (fs.existsSync(filePath)) await s.client.sendFile(peer, { file: filePath, caption, forceDocument: attachment.type === 'document' });
        else return { ok: false, error: 'Local attachment not found for Telegram send' };
      }
    } else {
      await s.client.sendMessage(peer, { message: String(text || '') });
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

function createAccount(name) {
  const clean = String(name || '').trim().slice(0, 80) || `Telegram ${Date.now().toString(36)}`;
  const created = db.createConnection({ channel: CHANNEL, name: clean, apiHost: 'telegram_user', extra: {}, enabled: true });
  broadcastAccounts();
  return { id: created.id, name: clean };
}

// Expose the connected MTProto client so the bulk sender can use the exact same
// session as the inbox (no second login, no duplicate connection).
function getClient(id) {
  const s = getSessionState(Number(id));
  return s && s.phase === 'open' && s.client ? s.client : null;
}

module.exports = { CHANNEL, listAccounts, getStatus, startLogin, startQrLogin, cancelQrLogin, resendCode, confirmCode, confirmPassword, connectSaved, logout, removeAccount, autoStart, sendText, createAccount, getClient };
