export const CHANNELS = {
  telegram: { label: 'Telegram Bot', short: 'TG', color: '#229ED9', managed: true },
  // Personal Telegram account logged in via OTP (MTProto). Managed via its own
  // login flow, not a bot token field.
  telegram_user: { label: 'Telegram Account', short: 'TG', color: '#229ED9', managed: false },
};

// Only the credentials-based channels can be added/edited on the Channels page.
export const CONNECTION_CHANNELS = Object.fromEntries(
  Object.entries(CHANNELS).filter(([, meta]) => meta.managed)
);

export function channelOf(key) {
  return CHANNELS[key] || { label: key || 'Unknown', short: '?', color: '#888' };
}

// Best human-readable label for the ad a chat came from. Meta does not always
// send an ad name, so fall back to the advertiser's ref/campaign values before
// showing the numeric ad id.
export function adLabel(conversation) {
  if (!conversation) return '';
  return (
    conversation.ad_title ||
    conversation.ad_content ||
    conversation.ad_ref ||
    conversation.ad_campaign ||
    conversation.ad_id ||
    ''
  );
}

export function adTooltip(conversation) {
  if (!conversation || !adLabel(conversation)) return '';
  const parts = [];
  const title = conversation.ad_title || conversation.ad_content;
  if (title) parts.push(title);
  if (conversation.ad_campaign) parts.push(`Campaign: ${conversation.ad_campaign}`);
  if (conversation.ad_ref) parts.push(`Ref: ${conversation.ad_ref}`);
  if (conversation.ad_id) parts.push(`Ad ID: ${conversation.ad_id}`);
  return parts.join(' · ');
}

export function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts * 1000);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return sameDay ? time : d.toLocaleDateString([], { day: 'numeric', month: 'short' });
}

export function formatClock(ts) {
  if (!ts) return '';
  return new Date(ts * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function formatFull(ts) {
  if (!ts) return '-';
  return new Date(ts * 1000).toLocaleString();
}
