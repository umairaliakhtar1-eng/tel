const TOKEN_KEY = 'boss_lucy_token';
const AGENT_KEY = 'boss_lucy_agent';

export const getToken = () => localStorage.getItem(TOKEN_KEY) || null;
export const getAgent = () => {
  try {
    return JSON.parse(localStorage.getItem(AGENT_KEY) || 'null');
  } catch {
    return null;
  }
};

export const saveSession = (token, agent) => {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(AGENT_KEY, JSON.stringify(agent));
};

export const clearSession = () => {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(AGENT_KEY);
};

async function request(path, { method = 'GET', body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(`/api${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(data.error || `Request failed with ${res.status}`);
    error.status = res.status;
    error.data = data;
    throw error;
  }
  return data;
}

export async function uploadFile(file) {
  const token = getToken();
  const form = new FormData();
  form.append('file', file);
  const res = await fetch('/api/upload', {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: form,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(data.error || `Upload failed with ${res.status}`);
    error.status = res.status;
    throw error;
  }
  return data;
}

export const api = {
  login: (email, password) => request('/auth/login', { method: 'POST', body: { email, password } }),
  me: () => request('/auth/me'),
  agents: () => request('/auth/agents'),
  createAgent: (name, email, password, role) =>
    request('/auth/agents', { method: 'POST', body: { name, email, password, role } }),
  deleteAgent: (id) => request(`/auth/agents/${id}`, { method: 'DELETE' }),
  updateAgent: (id, payload) => request(`/auth/agents/${id}`, { method: 'PATCH', body: payload }),
  updateAgentPhoto: (id, photo) => request(`/auth/agents/${id}`, { method: 'PATCH', body: { photo } }),

  connections: () => request('/connections'),
  createConnection: (payload) => request('/connections', { method: 'POST', body: payload }),
  updateConnection: (id, payload) => request(`/connections/${id}`, { method: 'PATCH', body: payload }),
  deleteConnection: (id) => request(`/connections/${id}`, { method: 'DELETE' }),
  verifyConnection: (id) => request(`/connections/${id}/verify`, { method: 'POST' }),
  subscribeConnection: (id, callbackUrl) =>
    request(`/connections/${id}/subscribe`, { method: 'POST', body: { callback_url: callbackUrl } }),
  syncConnection: (id) => request(`/connections/${id}/sync`, { method: 'POST' }),

  conversations: (params = {}) => {
    const qs = new URLSearchParams();
    if (params.status && params.status !== 'all') qs.set('status', params.status);
    if (params.channel) {
      // Channel can be a single key or an array (multi-select filter).
      const list = Array.isArray(params.channel) ? params.channel : [params.channel];
      const channels = list.filter((key) => key && key !== 'all');
      if (channels.length) qs.set('channel', channels.join(','));
    }
    if (params.unread) qs.set('unread', '1');
    if (params.agent && params.agent !== 'all') qs.set('agent', params.agent);
    if (params.q && String(params.q).trim()) qs.set('q', String(params.q).trim());
    return request(`/conversations?${qs.toString()}`);
  },
  assignmentCounts: () => request('/conversations/assignment-counts'),
  unreadTotal: () => request('/conversations/unread-total'),
  dailyClientReport: (params = {}) => {
    const qs = new URLSearchParams();
    qs.set('days', String(params.days || 14));
    qs.set('tz_offset', String(params.tzOffset ?? -new Date().getTimezoneOffset()));
    return request(`/reports/daily-clients?${qs.toString()}`);
  },

  waQrStatus: () => request('/wa-qr/status'),
  waQrAccounts: () => request('/wa-qr/accounts'),
  waQrAddAccount: (name) => request('/wa-qr/accounts', { method: 'POST', body: { name } }),
  waQrRenameAccount: (id, name) => request(`/wa-qr/accounts/${id}`, { method: 'PATCH', body: { name } }),
  waQrDeleteAccount: (id) => request(`/wa-qr/accounts/${id}`, { method: 'DELETE' }),
  waQrConnect: (id, name) =>
    request(id ? `/wa-qr/accounts/${id}/connect` : '/wa-qr/connect', {
      method: 'POST',
      body: name ? { name } : undefined,
    }),
  waQrLogout: (id) =>
    request(id ? `/wa-qr/accounts/${id}/logout` : '/wa-qr/logout', { method: 'POST' }),
  waQrBulk: (payload) =>
    request(payload?.connection_id ? `/wa-qr/accounts/${payload.connection_id}/bulk` : '/wa-qr/bulk', {
      method: 'POST',
      body: payload,
    }),
  waQrJob: (id) => request(`/wa-qr/bulk/${id}`),
  waQrCancel: (id) => request(`/wa-qr/bulk/${id}/cancel`, { method: 'POST' }),
  waQrPause: (id) => request(`/wa-qr/bulk/${id}/pause`, { method: 'POST' }),
  waQrResume: (id) => request(`/wa-qr/bulk/${id}/resume`, { method: 'POST' }),

  tgUserConfig: () => request('/telegram-user/config'),
  tgUserApiApps: () => request('/telegram-user/api-apps'),
  tgUserCreateApiApp: (payload) => request('/telegram-user/api-apps', { method: 'POST', body: payload }),
  tgUserDeleteApiApp: (id) => request(`/telegram-user/api-apps/${id}`, { method: 'DELETE' }),
  tgUserAccounts: () => request('/telegram-user/accounts'),
  tgUserImportAccounts: (payload) => request('/telegram-user/import-accounts', { method: 'POST', body: payload }),
  tgUserCreate: (name) => request('/telegram-user/accounts', { method: 'POST', body: { name } }),
  tgUserStartLogin: (payload) => request('/telegram-user/start-login', { method: 'POST', body: payload }),
  tgUserQrStart: (payload) => request('/telegram-user/qr-start', { method: 'POST', body: payload }),
  tgUserQrCancel: (payload) => request('/telegram-user/qr-cancel', { method: 'POST', body: payload }),
  tgUserResendCode: (payload) => request('/telegram-user/resend-code', { method: 'POST', body: payload }),
  tgUserConfirmCode: (payload) => request('/telegram-user/confirm-code', { method: 'POST', body: payload }),
  tgUserConfirmPassword: (payload) => request('/telegram-user/confirm-password', { method: 'POST', body: payload }),
  tgUserConnect: (id) => request(`/telegram-user/accounts/${id}/connect`, { method: 'POST' }),
  tgUserSetApiApp: (id, api_app_id) => request(`/telegram-user/accounts/${id}/api-app`, { method: 'POST', body: { api_app_id } }),
  tgUserLogout: (id) => request(`/telegram-user/accounts/${id}/logout`, { method: 'POST' }),
  tgUserDelete: (id) => request(`/telegram-user/accounts/${id}`, { method: 'DELETE' }),

  tgBulkStatus: () => request('/tg-bulk/status'),
  tgBulkSetLimits: (payload) => request('/tg-bulk/limits', { method: 'PATCH', body: payload }),
  tgBulkResetQuota: (id) => request(`/tg-bulk/accounts/${id}/reset-quota`, { method: 'POST' }),
  tgBulkStart: (payload) => request('/tg-bulk/start', { method: 'POST', body: payload }),
  tgBulkJobs: () => request('/tg-bulk/jobs'),
  tgBulkJob: (id) => request(`/tg-bulk/jobs/${id}`),
  adminCredits: () => request('/admin-credits'),
  adminCreditsAdd: (payload) => request('/admin-credits/add', { method: 'POST', body: payload }),
  tgBulkPause: (id) => request(`/tg-bulk/jobs/${id}/pause`, { method: 'POST' }),
  tgBulkResume: (id) => request(`/tg-bulk/jobs/${id}/resume`, { method: 'POST' }),
  tgBulkCancel: (id) => request(`/tg-bulk/jobs/${id}/cancel`, { method: 'POST' }),
  tgBulkDeleteJob: (id) => request(`/tg-bulk/jobs/${id}`, { method: 'DELETE' }),
  tgBulkSaveCampaign: (payload) => request('/tg-bulk/campaigns', { method: 'POST', body: payload }),
  tgBulkDuplicateCampaign: (id) => request(`/tg-bulk/campaigns/${id}/duplicate`, { method: 'POST' }),
  tgBulkQueueCampaign: (id, front = false) => request(`/tg-bulk/campaigns/${id}/queue`, { method: 'POST', body: { front } }),
  tgBulkDequeueCampaign: (id) => request(`/tg-bulk/campaigns/${id}/dequeue`, { method: 'POST' }),
  tgBulkCancelQueue: () => request('/tg-bulk/queue/cancel', { method: 'POST' }),
  tgBulkDeleteCampaign: (id) => request(`/tg-bulk/campaigns/${id}`, { method: 'DELETE' }),

  tgValidatorStatus: () => request('/tg-validator/status'),
  tgValidatorStart: (payload) => request('/tg-validator/start', { method: 'POST', body: payload }),
  tgValidatorJob: (id) => request(`/tg-validator/jobs/${id}`),
  tgValidatorCancel: (id) => request(`/tg-validator/jobs/${id}/cancel`, { method: 'POST' }),
  tgValidatorResume: (id) => request(`/tg-validator/jobs/${id}/resume`, { method: 'POST' }),
  tgValidatorDeleteJob: (id) => request(`/tg-validator/jobs/${id}`, { method: 'DELETE' }),
  conversation: (id) => request(`/conversations/${id}`),
  reply: (id, payload) => request(`/conversations/${id}/reply`, { method: 'POST', body: payload }),
  editMessage: (id, messageId, body) =>
    request(`/conversations/${id}/messages/${messageId}/edit`, { method: 'POST', body: { body } }),
  assign: (id, agentId, note, media) => request(`/conversations/${id}/assign`, {
    method: 'POST',
    body: { agent_id: agentId, note: note || '', ...(media || {}) },
  }),
  addNote: (id, payload) => request(`/conversations/${id}/note`, { method: 'POST', body: payload }),
  deleteNote: (id, messageId) => request(`/conversations/${id}/notes/${messageId}`, { method: 'DELETE' }),
  deleteMessage: (id, messageId) => request(`/conversations/${id}/messages/${messageId}`, { method: 'DELETE' }),
  deleteConversation: (id) => request(`/conversations/${id}`, { method: 'DELETE' }),
  archiveConversation: (id, archived) => request(`/conversations/${id}/archive`, { method: 'POST', body: { archived } }),
  pinConversation: (id, pinned) => request(`/conversations/${id}/pin-chat`, { method: 'POST', body: { pinned } }),
  markUnread: (id) => request(`/conversations/${id}/unread`, { method: 'POST' }),
  setStatus: (id, status) => request(`/conversations/${id}/status`, { method: 'POST', body: { status } }),
  markRead: (id) => request(`/conversations/${id}/read`, { method: 'POST' }),
  pinMessage: (id, messageId) => request(`/conversations/${id}/pin`, { method: 'POST', body: { message_id: messageId } }),
  unpinMessage: (id) => request(`/conversations/${id}/pin`, { method: 'POST', body: { message_id: null } }),
  translate: (text) => request('/translate', { method: 'POST', body: { text } }),
  scripts: () => request('/scripts'),
  createScript: (payload) => request('/scripts', { method: 'POST', body: payload }),
  updateScript: (id, payload) => request(`/scripts/${id}`, { method: 'PATCH', body: payload }),
  deleteScript: (id) => request(`/scripts/${id}`, { method: 'DELETE' }),

  faqs: (params = {}) => {
    const qs = new URLSearchParams();
    if (params.q && String(params.q).trim()) qs.set('q', String(params.q).trim());
    if (params.category && params.category !== 'all') qs.set('category', params.category);
    if (params.enabled && params.enabled !== 'all') qs.set('enabled', params.enabled);
    return request(`/faqs?${qs.toString()}`);
  },
  createFaq: (payload) => request('/faqs', { method: 'POST', body: payload }),
  updateFaq: (id, payload) => request(`/faqs/${id}`, { method: 'PATCH', body: payload }),
  deleteFaq: (id) => request(`/faqs/${id}`, { method: 'DELETE' }),
  importFaqs: (payload) => request('/faqs/import', { method: 'POST', body: payload }),
  faqCategories: () => request('/faq-categories'),
  createFaqCategory: (payload) => request('/faq-categories', { method: 'POST', body: payload }),
  updateFaqCategory: (id, payload) => request(`/faq-categories/${id}`, { method: 'PATCH', body: payload }),
  deleteFaqCategory: (id) => request(`/faq-categories/${id}`, { method: 'DELETE' }),
  faqMisses: (params = {}) => {
    const qs = new URLSearchParams();
    if (params.status) qs.set('status', params.status);
    return request(`/faq-misses?${qs.toString()}`);
  },
  updateFaqMiss: (id, payload) => request(`/faq-misses/${id}`, { method: 'PATCH', body: payload }),
  scanFaqCandidates: () => request('/faq-candidates/scan', { method: 'POST' }),
  faqCandidates: (params = {}) => {
    const qs = new URLSearchParams();
    if (params.status) qs.set('status', params.status);
    if (params.limit) qs.set('limit', params.limit);
    return request(`/faq-candidates?${qs.toString()}`);
  },
  reviewFaqCandidate: (id, payload) => request(`/faq-candidates/${id}`, { method: 'PATCH', body: payload }),
  deleteFaqCandidate: (id) => request(`/faq-candidates/${id}`, { method: 'DELETE' }),
  aiSettings: () => request('/ai/settings'),
  saveAiSettings: (payload) => request('/ai/settings', { method: 'PUT', body: payload }),
  testAi: (message) => request('/ai/test', { method: 'POST', body: { message } }),
};

// Download the owner's daily client report as a CSV file.
export async function downloadDailyClientsCsv({ days = 14, tzOffset } = {}) {
  const qs = new URLSearchParams();
  qs.set('days', String(days));
  qs.set('tz_offset', String(tzOffset ?? -new Date().getTimezoneOffset()));
  qs.set('format', 'csv');
  const token = getToken();
  const res = await fetch(`/api/reports/daily-clients?${qs.toString()}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Export failed with ${res.status}`);
  }
  const blob = await res.blob();
  const disposition = res.headers.get('content-disposition') || '';
  const match = disposition.match(/filename="?([^";]+)"?/i);
  const filename = match ? match[1] : 'daily-clients.csv';
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Download a saved Telegram bulk sending log as CSV.
export async function downloadTgBulkCsv(jobId) {
  const token = getToken();
  const res = await fetch(`/api/tg-bulk/jobs/${encodeURIComponent(jobId)}/csv`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Export failed with ${res.status}`);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `tg-bulk-log-${jobId}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Download a saved Telegram validator log as CSV (needs the auth header).
export async function downloadTgValidatorCsv(jobId) {
  const token = getToken();
  const res = await fetch(`/api/tg-validator/jobs/${encodeURIComponent(jobId)}/csv`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Export failed with ${res.status}`);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `tg-validator-${jobId}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Download an authenticated FAQ export as a file (JSON or CSV).
export async function downloadFaqExport(format = 'json') {
  const token = getToken();
  const res = await fetch(`/api/faqs/export?format=${encodeURIComponent(format)}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Export failed with ${res.status}`);
  }
  const blob = await res.blob();
  const disposition = res.headers.get('content-disposition') || '';
  const match = disposition.match(/filename="?([^";]+)"?/i);
  const filename = match ? match[1] : `faqs.${format}`;
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}