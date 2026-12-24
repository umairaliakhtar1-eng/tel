const config = require('../config');
const { resolveCredentials, graphUrl } = require('./send');
const metaRate = require('./meta-rate');

// Calling the Graph API on every inbound message was slow (and hit rate limits).
// Cache the contact's name/photo: successful lookups for 30 min, fallbacks for 5 min.
const contactCache = new Map();
const CONTACT_TTL_MS = 30 * 60 * 1000;
const FALLBACK_TTL_MS = 5 * 60 * 1000;

// Best-effort contact identity lookup. On any failure, the id becomes the name.
async function resolveContact(channel, externalId, connectionId) {
  const key = `${channel}:${connectionId || 'env'}:${externalId}`;
  const cached = contactCache.get(key);
  if (cached && Date.now() - cached.at < cached.ttl) return cached.info;

  // While Meta is rate-limiting the app, do not spend the remaining quota on
  // best-effort name/photo lookups - the fallback id is good enough.
  if (metaRate.coolingDown()) return { name: externalId, photo: null };

  const info = await fetchContact(channel, externalId, connectionId);
  if (contactCache.size > 5000) contactCache.clear();
  contactCache.set(key, {
    at: Date.now(),
    info,
    ttl: info && info.name && info.name !== externalId ? CONTACT_TTL_MS : FALLBACK_TTL_MS,
  });
  return info;
}

async function fetchContact(channel, externalId, connectionId) {
  const creds = resolveCredentials(channel, connectionId);
  if (!creds.token) return { name: externalId, photo: null };

  try {
    if (channel === 'facebook') {
      const res = await fetch(
        `${graphUrl('facebook', externalId)}?fields=name,profile_pic&access_token=${encodeURIComponent(creds.token)}`
      );
      const data = await res.json();
      if (data && (data.name || data.profile_pic)) {
        return { name: data.name || externalId, photo: data.profile_pic || null };
      }
      if (data && data.error && metaRate.isRateLimitError(data.error)) {
        metaRate.markRateLimited();
        return { name: externalId, photo: null };
      }
      // A direct PSID lookup can fail (dev-mode app / expired PSID).
      // The Messenger page-conversations edge can provide the participant name.
      const viaConv = await facebookNameFromConversations(creds, externalId);
      if (viaConv) return { name: viaConv, photo: null };
    }

    if (channel === 'instagram') {
      const host = creds.apiHost === 'instagram' ? 'instagram' : 'facebook';
      // The IGSID (webhook sender id) is the lookup key on both hosts:
      // graph.instagram.com/<IGSID> for Instagram Login and
      // graph.facebook.com/<IGSID> for Facebook-hosted Instagram.
      const node = externalId;
      const res = await fetch(
        `${graphUrl(host, node)}?fields=username,name,profile_pic&access_token=${encodeURIComponent(creds.token)}`
      );
      const data = await res.json();
      if (data && (data.username || data.name)) {
        return {
          name: data.username || data.name || externalId,
          photo: data.profile_pic || null,
        };
      }
      if (data && data.error) {
        if (metaRate.isRateLimitError(data.error)) metaRate.markRateLimited();
        console.warn(`[userinfo] IG resolve fail for ${externalId}: ${data.error.message}`);
      }
    }
  } catch {
    // network error - the fallback name will be used
  }
  return { name: externalId, photo: null };
}

// There can be multiple Facebook pages, so the cache is keyed per page;
// otherwise data from one page could leak into another.
const fbCache = new Map();

async function facebookNameFromConversations(creds, externalId) {
  if (!creds.accountId || !creds.token) return null;
  if (metaRate.coolingDown()) return null;
  const key = `${creds.connectionId || 'env'}:${creds.accountId}`;

  const cached = fbCache.get(key);
  if (!cached || Date.now() - cached.at > 5 * 60 * 1000) {
    const fetched = await loadParticipants(creds);
    if (!fetched) return null;
    fbCache.set(key, { at: Date.now(), ...fetched });
  }

  const map = fbCache.get(key);
  return map.byId[externalId] || map.byEmail[`${externalId}@facebook.com`] || null;
}

async function loadParticipants(creds) {
  try {
    let next = `${graphUrl('facebook', `${creds.accountId}/conversations`)}?fields=participants{name,id,email}&limit=100&access_token=${encodeURIComponent(creds.token)}`;
    const map = { byId: {}, byEmail: {} };
    const seen = new Set();
    while (next && seen.size < 500) {
      const res = await fetch(next);
      const data = await res.json();
      if (data.error) {
        if (metaRate.isRateLimitError(data.error)) metaRate.markRateLimited();
        break;
      }
      for (const c of data.data || []) {
        for (const p of (c.participants && c.participants.data) || []) {
          if (!p || p.id === creds.accountId) continue;
          map.byId[p.id] = p.name;
          if (p.email) map.byEmail[p.email] = p.name;
          seen.add(p.id);
        }
      }
      next = data.paging && data.paging.next ? data.paging.next : null;
      // Pace the participant pages as well - this fallback used to fire up to
      // five back-to-back calls per lookup, which contributed to #4 limits.
      if (next) await new Promise((r) => setTimeout(r, 250));
    }
    return map;
  } catch {
    return null;
  }
}

async function resolveContactName(channel, externalId, connectionId) {
  const info = await resolveContact(channel, externalId, connectionId);
  return info.name;
}

module.exports = { resolveContactName, resolveContact };
