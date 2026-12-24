// Export Telegram personal-account inboxes (connections + encrypted sessions)
// from the local SQLite DB into data/telegram-accounts-export.json.
// Upload that JSON on Render via Telegram Personal Accounts → Import accounts JSON
// to restore inboxes lost after a deploy.
//
// Usage: node scripts/export-telegram-accounts.js [path/to/boss-lucy.db]

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const config = require('../server/config');

const src = process.argv[2]
  ? path.resolve(process.argv[2])
  : config.dbFile;
const dest = path.join(__dirname, '..', 'data', 'telegram-accounts-export.json');

if (!fs.existsSync(src)) {
  console.error(`DB not found: ${src}`);
  process.exit(1);
}

const db = new DatabaseSync(src, { readOnly: true });
const connections = db.prepare(
  "SELECT id, name, enabled, account_id, extra, api_host, created_at, updated_at FROM connections WHERE channel = 'telegram_user' ORDER BY id"
).all();
const ids = new Set(connections.map((c) => Number(c.id)));
const auth = db.prepare('SELECT key, value FROM telegram_auth').all()
  .filter((a) => ids.has(Number(String(a.key || '').split(':')[0])));
db.close();

const payload = {
  exported_at: new Date().toISOString(),
  source: path.basename(src),
  connections,
  auth,
};

fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.writeFileSync(dest, JSON.stringify(payload, null, 2));
console.log(`Exported ${connections.length} Telegram accounts, ${auth.length} auth rows -> ${dest}`);
