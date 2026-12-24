// Meta (Facebook / Instagram / WhatsApp) app-level rate limiting.
//
// Error code 4 = "Application request limit reached". It means the whole app
// (not one token) is making too many Graph API calls - history sync, contact
// lookups and sends all share the same quota. When that happens there is no
// point retrying: we keep a process-wide cooldown so background jobs stop
// hammering Meta and the quota can recover.
const RATE_CODES = new Set([4, 17, 32, 368, 613, 80004]);
const RATE_SUBCODES = new Set([2018109, 2018022, 2018023]);
const RATE_PATTERN =
  /application request limit|request limit reached|rate limit|too many (?:requests|calls)|temporarily blocked|throttl|\(#4\)/i;

const DEFAULT_COOLDOWN_MS = 10 * 60 * 1000;
let cooldownUntil = 0;

// Detects Meta's rate-limit / temporary-block errors from any shape of error
// object (Graph responses, our own `{ code, message }` results, plain strings).
function isRateLimitError(err) {
  if (!err) return false;
  const code = Number(err.code ?? err.error_code);
  const subcode = Number(err.error_subcode ?? err.subcode);
  if (RATE_CODES.has(code) || RATE_SUBCODES.has(subcode)) return true;
  const text =
    typeof err === 'string' ? err : `${err.message || ''} ${err.error || ''} ${err.description || ''}`;
  return RATE_PATTERN.test(text);
}

function markRateLimited(ms = DEFAULT_COOLDOWN_MS) {
  cooldownUntil = Math.max(cooldownUntil, Date.now() + ms);
}

function coolingDown() {
  return Date.now() < cooldownUntil;
}

function cooldownSeconds() {
  return Math.ceil(Math.max(0, cooldownUntil - Date.now()) / 1000);
}

// A short, user-facing explanation. Kept non-technical on purpose.
function friendlyMessage() {
  const secs = cooldownSeconds();
  if (!secs) {
    return 'Meta is temporarily limiting this app\'s requests. Please try again in a few minutes. No messages were lost.';
  }
  const wait = secs > 90 ? `${Math.ceil(secs / 60)} minute(s)` : `${secs} seconds`;
  return `Meta is temporarily limiting this app's requests (too many API calls). Please wait about ${wait} and try again. No messages were lost.`;
}

module.exports = {
  isRateLimitError,
  markRateLimited,
  coolingDown,
  cooldownSeconds,
  friendlyMessage,
};
