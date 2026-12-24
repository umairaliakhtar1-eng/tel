const db = require('../db');
const { graphUrl } = require('./send');
const metaRate = require('./meta-rate');

// Imports PRE-EXISTING chats for the account from Meta's "conversations" edge.
// Meta does not expose the full history via the API, but:
//   - the LIST of threads is available (paginated)
//   - the CONTENT of the latest messages (up to 20) of each thread is available
//   - content of messages older than 20 is removed by Meta with a
//     "message has been deleted" error (platform policy — no workaround)
// Endpoints:
//   Facebook  -> GET /{page_id}/conversations
//   Instagram -> GET /{ig_id}/conversations?platform=instagram
// (WhatsApp has no history API at all - only new webhook messages arrive.)
//
// Import only adds data that is not already present; re-running the sync does
// not create duplicates (dedupe by meta_id).

const FIELD_SETS = {
  facebook:
    'participants{name,id,email},snippet,updated_time,unread_count,message_count,messages{id,message,created_time,from{id,name,email},attachments{type,media_type}}',
  instagram:
    'participants{name,id,username},snippet,updated_time,unread_count,message_count,messages{id,message,created_time,from{id,username},attachments{type,media_type}}',
};

async function syncConnection(conn) {
  const result = {
    channel: conn.channel,
    total: 0,
    created: 0,
    with_snippet: 0,
    messages_imported: 0,
    failed: 0,
    error: null,
  };

  const fields = FIELD_SETS[conn.channel];
  if (!fields) {
    result.error =
      "WhatsApp/Telegram have no history API for old messages and nothing beyond the webhook - only new messages arrive. (This works on Facebook/Instagram.)";
    return result;
  }
  if (!conn.token) {
    result.error = 'Access token missing';
    return result;
  }
  if (!conn.accountId) {
    result.error = 'Account ID/Page ID missing';
    return result;
  }

  // Another request already hit Meta's app-level limit. Do not add more calls.
  if (metaRate.coolingDown()) {
    result.error = metaRate.friendlyMessage();
    result.rate_limited = true;
    return result;
  }

  // How to identify our own account among participants/messages.
  // On Instagram, the account's scoped ID inside conversations ("ig_id")
  // has a different format from accountId, so matching by username is safer.
  // On Facebook, the page ID is the accountId.
  const selfUsername = await resolveSelfUsername(conn);

  const host = conn.apiHost === 'instagram' ? 'instagram' : 'facebook';
  // The Instagram URL already has the platform param; in that case the next
  // params are joined with `&` (a double ? would be a URL bug).
  const base = `${graphUrl(host, conn.accountId)}/conversations`;
  const sep = conn.channel === 'instagram' ? '?platform=instagram&' : '?';

  let url =
    `${base}${sep}fields=${encodeURIComponent(fields)}&limit=100&access_token=${encodeURIComponent(conn.token)}`;
  let pages = 0;

  try {
    while (url && pages < 20) {
      pages += 1;
      const res = await fetch(url);
      const data = await res.json().catch(() => ({}));
      if (data.error) {
        // When Meta rate-limits or temporarily blocks us (as this feature
        // recently triggered), stop immediately — do not keep hammering and
        // make the block worse. Give the UI a simple, clear error message.
        if (metaRate.isRateLimitError(data.error)) {
          metaRate.markRateLimited();
          result.error = metaRate.friendlyMessage();
          result.rate_limited = true;
          break;
        }
        result.error = data.error.message;
        if (data.error.code === 190) result.error += ' (has the token expired?)';
        break;
      }

      for (const conv of data.data || []) {
        result.total += 1;
        importOne(conn, conv, result, selfUsername);
      }
      url = data.paging && data.paging.next ? data.paging.next : null;

      // Give Meta some breathing room — a 1.2s gap between pages; otherwise
      // reading 800+ threads at once gets the account blocked (which is exactly
      // what happened last time).
      if (url) await sleep(1200);
    }
  } catch (err) {
    result.error = err.message;
  }

  return result;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Tries to look up the account's username (needed for IG — there, message and
// participant IDs are in a scoped format that does not match accountId).
// Returns null on failure — sender detection then uses the ID only
// (which is enough for FB).
async function resolveSelfUsername(conn) {
  if (metaRate.coolingDown()) return null;
  try {
    const host = conn.apiHost === 'instagram' ? 'instagram' : 'facebook';
    const url = `${graphUrl(host, conn.accountId)}?fields=id,username&access_token=${encodeURIComponent(conn.token)}`;
    const res = await fetch(url);
    const data = await res.json().catch(() => ({}));
    return data.username || null;
  } catch {
    return null;
  }
}

// Is this participant/message our own account?
// - Facebook: page id == accountId
// - Instagram: username match (the scoped ID has a different format)
function isSelf(conn, selfUsername, who) {
  if (!who) return false;
  if (who.username && selfUsername && String(who.username) === String(selfUsername)) {
    return true;
  }
  if (who.id && String(who.id) === String(conn.accountId)) return true;
  // In Meta FB messages, "from" sometimes contains an email instead of an id
  // ({psid}@facebook.com). The prefix of the email is the PSID.
  if (who.email) {
    const prefix = String(who.email).split('@')[0];
    if (prefix && String(prefix) === String(conn.accountId)) return true;
  }
  return false;
}

function importOne(conn, apiConversation, result, selfUsername) {
  // "participant" = the customer who messages the page/account.
  // Exclude our own account; for group chats the conversation id is the key.
  const participants = (apiConversation.participants && apiConversation.participants.data) || [];
  const others = participants.filter((p) => !isSelf(conn, selfUsername, p));

  let externalId;
  let contactName = null;
  let photo = null;

  if (others.length === 1) {
    externalId = String(others[0].id);
    contactName = others[0].name || others[0].username || null;
  } else if (others.length > 1) {
    // group/thread - the conversation id is the identity
    externalId = String(apiConversation.id);
    contactName = others
      .map((p) => p.name || p.username || p.id)
      .slice(0, 3)
      .join(', ');
  } else {
    // no participant info available - just use the conversation id
    externalId = String(apiConversation.id);
    contactName = null;
  }

  const apiMessages = (apiConversation.messages && apiConversation.messages.data) || [];

  let conversation;
  try {
    conversation = db.findOrCreateConversation({
      channel: conn.channel,
      externalId,
      contactName,
      photo,
      connectionId: conn.id,
    });
  } catch {
    result.failed += 1;
    return;
  }

  const updatedTime = apiConversation.updated_time
    ? Math.floor(new Date(apiConversation.updated_time).getTime() / 1000)
    : null;
  if (updatedTime) db.setConversationTimestamps(conversation.id, { lastMessageAt: updatedTime });

  // Import the actual thread messages. Meta does not provide the content of
  // MOST messages in a thread - only the latest (up to 20); older ones return
  // a "message has been deleted" error. Import whatever content is available.
  let importedMessages = 0;
  let lastCreated = 0;
  for (const msg of apiMessages) {
    const metaId = `msg:${conn.id}:${msg.id}`;
    const existing = db.findMessageByMetaId(metaId, conversation.id);
    if (existing) continue; // already imported - dedupe

    // If our own page/account sent it, it is outbound; otherwise it is an
    // inbound message from the customer.
    const direction = isSelf(conn, selfUsername, msg.from) ? 'outbound' : 'inbound';

    let body = (msg.message || '').trim();
    let type = 'text';
    if (!body && Array.isArray(msg.attachments) && msg.attachments.length) {
      const a = msg.attachments[0];
      type = a.type && a.type !== 'file' ? a.type : 'document';
      body = `[${type}]`;
    }

    if (!body) continue; // no content (just echo/deleted) - skip

    const createdAt = msg.created_time
      ? Math.floor(new Date(msg.created_time).getTime() / 1000)
      : null;

    try {
      db.addMessage({
        conversationId: conversation.id,
        direction,
        body,
        type,
        metaId,
        sender: direction === 'outbound' ? 'agent' : 'customer',
        touchConversation: false,
        createdAt,
      });
      importedMessages += 1;
      if (createdAt && createdAt > lastCreated) lastCreated = createdAt;
    } catch {
      result.failed += 1;
      continue;
    }
  }
  result.messages_imported += importedMessages;

  // Meta does not provide content for old thread messages — only the last
  // snippet. If no message content was available (e.g. the whole thread is
  // older than 20 messages), import the snippet so the conversation does not
  // look empty.
  if (!importedMessages) {
    const snippet = (apiConversation.snippet || '').trim();
    if (snippet && !db.hasMessages(conversation.id)) {
      const metaId = `snip:${conn.id}:${externalId}`;
      if (!db.findMessageByMetaId(metaId, conversation.id)) {
        try {
          db.addMessage({
            conversationId: conversation.id,
            direction: 'inbound',
            body: snippet,
            type: 'text',
            metaId,
            sender: 'customer',
            touchConversation: false,
            createdAt: updatedTime,
          });
          result.with_snippet += 1;
        } catch {
          result.failed += 1;
        }
      }
    }
  }

  // Also put the timestamp of the last imported message on the conversation,
  // so inbox ordering stays correct. (New webhook messages create their own
  // unread count; imported ones have their unread set to 0 below.)
  if (lastCreated) {
    db.db
      .prepare('UPDATE conversations SET last_message_at = ? WHERE id = ? AND ? > last_message_at')
      .run(lastCreated, conversation.id, lastCreated);
  }

  // No unread after import - these are old chats being viewed right now.
  // (New webhook messages still keep their normal unread count.)
  db.db.prepare('UPDATE conversations SET unread = 0 WHERE id = ?').run(conversation.id);

  result.created += 1;
}

module.exports = { syncConnection };