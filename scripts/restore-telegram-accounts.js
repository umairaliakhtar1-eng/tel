// Diagnose and restore Telegram inbox accounts on a deployed Render instance.
//
// Usage:
//   node scripts/restore-telegram-accounts.js --url https://your-app.onrender.com
//   node scripts/restore-telegram-accounts.js --url https://your-app.onrender.com --r2
//
// Owner credentials are read from RENDER_OWNER_EMAIL / RENDER_OWNER_PASSWORD
// (or prompted interactively). Default import file: data/telegram-accounts-export.json
// Generate that file first with: node scripts/export-telegram-accounts.js

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline/promises');

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback;
}
const flag = (name) => process.argv.includes(`--${name}`);
const BASE = arg('url').replace(/\/+$/, '');
const FILE = path.resolve(arg('file', path.join(__dirname, '..', 'data', 'telegram-accounts-export.json')));

async function ask(prompt, secret = false) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (secret) {
      process.stdout.write(prompt);
      const chunks = [];
      for await (const chunk of process.stdin) {
        chunks.push(chunk);
        if (chunks.join('').includes('\n')) break;
      }
      process.stdout.write('\n');
      return chunks.join('').trim();
    }
    return (await rl.question(prompt)).trim();
  } finally {
    rl.close();
  }
}

async function req(urlPath, token, method = 'GET', body) {
  const res = await fetch(`${BASE}${urlPath}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${urlPath} -> ${res.status}: ${data.error || JSON.stringify(data)}`);
  return data;
}

async function main() {
  if (!BASE) { console.error('Usage: node scripts/restore-telegram-accounts.js --url https://your-app.onrender.com [--r2]'); process.exit(1); }
  const email = process.env.RENDER_OWNER_EMAIL || await ask('Owner email: ');
  const password = process.env.RENDER_OWNER_PASSWORD || await ask('Owner password: ', true);

  const auth = await req('/api/auth/login', '', 'POST', { email, password });
  if (auth.agent?.role !== 'owner') throw new Error('Owner login required');
  const token = auth.token;
  console.log('[1] Logged in as owner:', auth.agent.email);

  const status = await req('/api/db-status', token);
  console.log('[2] Server DB status:', {
    connections: status.connections,
    telegram_accounts: status.telegram_accounts,
    telegram_auth_rows: status.telegram_auth_rows,
    conversations: status.conversations,
    snapshot: {
      enabled: status.snapshot?.enabled,
      restored_at_startup: status.snapshot?.restored_at_startup,
      restore_error: status.snapshot?.restore_error,
      last_error: status.snapshot?.last_error,
      upload_allowed: status.snapshot?.upload_allowed,
      r2_last_modified: status.snapshot?.r2_last_modified,
    },
  });

  if (flag('r2')) {
    const r = await req('/api/telegram-user/import-accounts', token, 'POST', { from_r2: true });
    console.log('[3] R2 restore:', r);
  }

  if (!flag('r2-only')) {
    if (!fs.existsSync(FILE)) throw new Error(`Export file not found: ${FILE}\nRun: node scripts/export-telegram-accounts.js`);
    const payload = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const r = await req('/api/telegram-user/import-accounts', token, 'POST', payload);
    console.log(flag('r2') ? '[4]' : '[3]', 'JSON import:', r);
  }

  const accounts = await req('/api/telegram-user/accounts', token);
  console.log('Final accounts:', accounts.accounts?.length, 'connected:', accounts.accounts?.filter((a) => a.connected).length);
  for (const a of accounts.accounts || []) {
    console.log(`  #${a.id} ${a.name} -> ${a.connected ? 'Connected' : a.phase}${a.last_error ? ` (${a.last_error})` : ''}`);
  }
}

main().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
