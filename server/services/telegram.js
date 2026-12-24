const crypto = require('node:crypto');

// Telegram Bot API helpers. The bot token goes in the URL, so it is never
// sent to the client/browser. The webhook secret token is also derived from
// the token, so there is no need to store a separate secret in the DB.

const API_BASE = 'https://api.telegram.org';

function botUrl(token, method) {
  return `${API_BASE}/bot${token}/${method}`;
}

async function telegramApi(token, method, payload = {}) {
  if (!token) return { ok: false, error: 'Telegram bot token missing' };
  try {
    const res = await fetch(botUrl(token, method), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      return { ok: false, error: data.description || `HTTP ${res.status}` };
    }
    return { ok: true, data: data.result, raw: data };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// setWebhook's secret_token only allows A-Z a-z 0-9 _ -. SHA-256 hex works
// for all of them and changes automatically when the token changes.
function secretForToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function fileUrl(token, filePath) {
  return `${API_BASE}/file/bot${token}/${filePath}`;
}

module.exports = { botUrl, telegramApi, secretForToken, fileUrl };
