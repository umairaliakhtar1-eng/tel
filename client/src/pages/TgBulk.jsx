import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, downloadTgBulkCsv, uploadFile } from '../api';
import { useAuth } from '../context/AuthContext.jsx';

const STATUS_META = {
  sent: 'bg-emerald-100 text-emerald-700',
  failed: 'bg-red-100 text-red-700',
  invalid: 'bg-amber-100 text-amber-700',
  pending: 'bg-slate-100 text-slate-500',
};

function StatusBadge({ status }) {
  return (
    <span
      className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
        STATUS_META[status] || STATUS_META.pending
      }`}
    >
      {status}
    </span>
  );
}

function splitCsvLine(line) {
  const cells = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else quoted = !quoted;
    } else if ((ch === ',' || ch === ';' || ch === '\t' || ch === '|') && !quoted) {
      cells.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

// Accepts .csv / .txt / pasted lines. Handles "name,phone", "phone,name",
// one number per line, quoted CSV fields and duplicate numbers.
function parseContactsText(text, fileName = '') {
  let lines = String(text || '')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (lines.length && lines[0].startsWith('#')) lines = lines.slice(1);

  const isCsv = /\.csv$/i.test(fileName) || /[,;\t|]/.test(lines[0] || '');
  if (
    isCsv &&
    lines.length &&
    !/\d{7,}/.test(lines[0]) &&
    /name|phone|mobile|number|contact|naam/i.test(lines[0])
  ) {
    lines = lines.slice(1);
  }

  const entries = [];
  const seen = new Set();
  let ignored = 0;
  for (const line of lines) {
    if (line.startsWith('#')) continue;
    const cells = isCsv ? splitCsvLine(line) : [line];
    let phoneCell = cells[0] || '';
    let nameCell = '';
    if (cells.length >= 2) {
      const scored = cells.map((c) => ({ c, digits: c.replace(/\D/g, '') }));
      const best = scored.reduce((a, b) => (b.digits.length > a.digits.length ? b : a), scored[0]);
      phoneCell = best.c;
      nameCell = cells.filter((c) => c !== best.c).join(' ').trim();
    }
    const digits = phoneCell.replace(/\D/g, '');
    if (digits.length < 7) {
      ignored += 1;
      continue;
    }
    const key = digits.replace(/^00/, '');
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(nameCell ? `${nameCell} ${phoneCell}` : phoneCell);
  }
  return { text: entries.join('\n'), count: entries.length, ignored };
}

function countEntries(text) {
  return parseContactsText(text).count;
}

function fmtTime(ts) {
  if (!ts) return '—';
  return new Date(ts * 1000).toLocaleTimeString('en-GB', { hour12: false });
}

function fmtDate(ts) {
  if (!ts) return '—';
  return new Date(ts * 1000).toLocaleString('en-GB', { hour12: false });
}

function StatusPill({ status }) {
  const map = {
    draft: 'bg-slate-100 text-slate-600',
    queued: 'bg-indigo-100 text-indigo-700',
    running: 'bg-sky-100 text-sky-700',
    paused: 'bg-amber-100 text-amber-700',
    cancelling: 'bg-orange-100 text-orange-700',
    cancelled: 'bg-slate-200 text-slate-600',
    done: 'bg-emerald-100 text-emerald-700',
    failed: 'bg-red-100 text-red-700',
  };
  return (
    <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${map[status] || map.cancelled}`}>
      {status}
    </span>
  );
}

export default function TgBulk() {
  const { user } = useAuth();
  const isOwner = user?.role === 'owner';
  const [data, setData] = useState(null);
  const [selectedIds, setSelectedIds] = useState([]);
  const [numbers, setNumbers] = useState('');
  const [message, setMessage] = useState('');
  const [countryCode, setCountryCode] = useState('');
  const [delaySeconds, setDelaySeconds] = useState(15);
  const [limitPerAccount, setLimitPerAccount] = useState('');
  const [media, setMedia] = useState(null);
  const [mediaBusy, setMediaBusy] = useState(false);
  const [starting, setStarting] = useState(false);
  const [err, setErr] = useState('');
  const [notice, setNotice] = useState('');
  const [job, setJob] = useState(null);
  const [jobId, setJobId] = useState(null);
  const [csvBusy, setCsvBusy] = useState(false);
  const [campaignName, setCampaignName] = useState('');
  const [editingCampaignId, setEditingCampaignId] = useState(null);
  const [campaignBusy, setCampaignBusy] = useState(false);
  const [showLimits, setShowLimits] = useState(false);
  const [limitDraft, setLimitDraft] = useState(null);
  const [limitsBusy, setLimitsBusy] = useState(false);
  const [resetBusyId, setResetBusyId] = useState(null);

  const fileInputRef = useRef(null);
  const mediaInputRef = useRef(null);
  const messageRef = useRef(null);
  const selectedInit = useRef(false);

  const refresh = useCallback(async () => {
    try {
      const response = await api.tgBulkStatus();
      setData(response);
      if (!selectedInit.current) {
        selectedInit.current = true;
        setSelectedIds((response.accounts || []).filter((a) => a.connected).map((a) => a.id));
      }
      // Always point the live-log / Cancel controls at the currently active campaign.
      if (response.active_job) setJobId(response.active_job.id);
      if (response.limits?.default_delay_ms && delaySeconds === 15) {
        setDelaySeconds(Math.round(response.limits.default_delay_ms / 1000));
      }
      setErr('');
    } catch (e) {
      setErr(e.message || 'Could not read Telegram bulk status');
    }
  }, [delaySeconds]);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 4000);
    return () => clearInterval(t);
  }, [refresh]);

  function openLimits() {
    const L = data?.limits || {};
    setLimitDraft({
      min_delay_ms: Math.round((L.min_delay_ms || 1000) / 1000),
      default_delay_ms: Math.round((L.default_delay_ms || 15000) / 1000),
      hourly_cap: L.hourly_cap || 30,
      daily_cap: L.daily_cap || 150,
      error_cooldown_minutes: L.error_cooldown_minutes || 20,
      peer_flood_max_cooldown_minutes: L.peer_flood_max_cooldown_minutes || 360,
      break_every: L.break_every || 25,
      break_ms: Math.round((L.break_ms || 120000) / 60000),
    });
    setShowLimits(true);
  }

  async function saveLimits(e) {
    e.preventDefault();
    if (!limitDraft) return;
    setLimitsBusy(true);
    setErr('');
    try {
      await api.tgBulkSetLimits({
        min_delay_ms: Number(limitDraft.min_delay_ms) * 1000,
        default_delay_ms: Number(limitDraft.default_delay_ms) * 1000,
        hourly_cap: Number(limitDraft.hourly_cap),
        daily_cap: Number(limitDraft.daily_cap),
        error_cooldown_minutes: Number(limitDraft.error_cooldown_minutes),
        peer_flood_max_cooldown_minutes: Number(limitDraft.peer_flood_max_cooldown_minutes),
        break_every: Number(limitDraft.break_every),
        break_ms: Number(limitDraft.break_ms) * 60000,
      });
      setNotice('Limits save ho gaye — ab turant apply honge.');
      setShowLimits(false);
      await refresh();
    } catch (e) {
      setErr(e.message || 'Could not save limits');
    } finally {
      setLimitsBusy(false);
    }
  }

  async function resetQuota(e, acc) {
    e.preventDefault();
    e.stopPropagation();
    setResetBusyId(acc.id);
    setErr('');
    try {
      await api.tgBulkResetQuota(acc.id);
      setNotice(`"${acc.name}" ka rest/cooldown clear ho gaya.`);
      await refresh();
    } catch (e) {
      setErr(e.message || 'Could not reset rest');
    } finally {
      setResetBusyId(null);
    }
  }

  const activeStatus = job?.status;
  const jobActive = ['running', 'paused', 'cancelling'].includes(activeStatus);

  // Follow the selected job live (polls every 1.5s while running/paused).
  useEffect(() => {
    if (!jobId) return undefined;
    let alive = true;
    let timer = null;
    async function tick() {
      try {
        const { job: next } = await api.tgBulkJob(jobId);
        if (!alive) return;
        setJob(next);
        if (['running', 'paused', 'cancelling'].includes(next.status)) {
          timer = setTimeout(tick, 1500);
        } else {
          refresh();
        }
      } catch (e) {
        if (!alive) return;
        if (e.status === 404) {
          setJob(null);
          setJobId(null);
          return;
        }
        timer = setTimeout(tick, 3000);
      }
    }
    tick();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [jobId, refresh]);

  const accounts = data?.accounts || [];
  const limits = data?.limits || {};
  const connected = accounts.filter((a) => a.connected);
  const selectedConnected = accounts.filter((a) => selectedIds.includes(a.id) && a.connected);

  const contactCount = useMemo(() => countEntries(numbers), [numbers]);
  const minDelay = Math.round((limits.min_delay_ms || 1000) / 1000);
  const maxDelay = Math.round((limits.max_delay_ms || 300000) / 1000);
  const chosenDelay = Math.max(minDelay, Math.min(maxDelay, Number(delaySeconds) || 15));
  const messageLimit = media ? limits.max_caption_chars || 1024 : limits.max_message_chars || 4096;
  const overLimit = message.length > messageLimit;
  const perAccCap = Math.max(0, Number(limitPerAccount) || 0);
  const maxContacts = limits.max_contacts || 500;
  const effectiveRecipients = perAccCap > 0 && selectedConnected.length
    ? Math.min(contactCount, perAccCap * selectedConnected.length)
    : contactCount;
  const waves = Math.ceil(effectiveRecipients / Math.max(1, selectedConnected.length));
  const etaSeconds = waves * chosenDelay
    + Math.floor(Math.max(0, waves - 1) * Math.max(1, selectedConnected.length) / (limits.break_every || 25))
      * Math.round((limits.break_ms || 120000) / 1000);
  const eta = etaSeconds >= 60 ? `≈ ${Math.round(etaSeconds / 60)} min` : `≈ ${etaSeconds}s`;

  const activeDisplays = job || data?.active_job || null;

  function toggleAccount(id) {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  async function handleContactsFile(e) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) {
      setErr('Contacts file 8 MB se choti honi chahiye.');
      return;
    }
    let parsed;
    try {
      parsed = parseContactsText(await file.text(), file.name);
    } catch {
      setErr('File read nahi ho saki.');
      return;
    }
    if (!parsed.count) {
      setErr('Is file me koi valid phone number nahi mila.');
      return;
    }
    const merged = parseContactsText(`${numbers}\n${parsed.text}`);
    setNumbers(merged.text);
    setErr('');
    setNotice(`${parsed.count} numbers ${file.name} se import hue (${merged.count} total, duplicates skip).`);
  }

  async function handleMediaFile(e) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 50 * 1024 * 1024) {
      setErr('Media file 50 MB se choti honi chahiye.');
      return;
    }
    setMediaBusy(true);
    setErr('');
    try {
      const saved = await uploadFile(file);
      setMedia({ url: saved.url, name: file.name, size: file.size, type: saved.media_type });
    } catch (e2) {
      setErr(e2.message || 'Media upload nahi ho saka.');
    } finally {
      setMediaBusy(false);
    }
  }

  function insertNameToken() {
    const token = '{name}';
    const el = messageRef.current;
    if (!el) {
      setMessage((cur) => `${cur}${token}`);
      return;
    }
    const start = el.selectionStart ?? message.length;
    const end = el.selectionEnd ?? start;
    setMessage(`${message.slice(0, start)}${token}${message.slice(end)}`);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + token.length, start + token.length);
    });
  }

  async function startSend(e) {
    e.preventDefault();
    setErr('');
    setNotice('');
    setStarting(true);
    try {
      const parsed = parseContactsText(numbers);
      const { job: created } = await api.tgBulkStart({
        account_ids: selectedConnected.map((a) => a.id),
        numbers: parsed.text,
        message,
        default_country_code: countryCode.replace(/\D/g, ''),
        delay_seconds: chosenDelay,
        limit_per_account: perAccCap,
        media_url: media?.url,
        media_type: media?.type,
      });
      setJob(created);
      setJobId(created.id);
      setNotice(`Bulk send shuru ho gaya · ${created.total} entries · ${selectedConnected.length} account(s).`);
      await refresh();
    } catch (e2) {
      setErr(e2.message || 'Bulk send start nahi ho saka.');
    } finally {
      setStarting(false);
    }
  }

  async function act(action) {
    if (!jobId) return;
    setErr('');
    try {
      const fn = action === 'pause' ? api.tgBulkPause
        : action === 'resume' ? api.tgBulkResume
        : api.tgBulkCancel;
      const { job: next } = await fn(jobId);
      if (next) setJob((cur) => (cur ? { ...cur, ...next } : next));
      setNotice(action === 'pause' ? 'Send pause ho gaya.' : action === 'resume' ? 'Send dobara shuru ho gaya.' : 'Send cancel ho gaya — baaki numbers nahi bhejenge (jo already sent hue woh log me saved hain).');
      await refresh();
    } catch (e) {
      setErr(e.message || `Could not ${action}`);
    }
  }

  async function downloadLog(id) {
    setCsvBusy(true);
    try {
      await downloadTgBulkCsv(id);
    } catch (e) {
      setErr(e.message || 'CSV download nahi ho saka.');
    } finally {
      setCsvBusy(false);
    }
  }

  async function openSavedJob(id) {
    try {
      const { job: saved } = await api.tgBulkJob(id);
      setJob(saved);
      setJobId(saved.id);
      setNotice(`Saved log loaded: ${saved.id}`);
    } catch (e) {
      setErr(e.message || 'Log load nahi ho saka.');
    }
  }

  async function deleteSavedJob(id) {
    if (!window.confirm('Is sending log ko delete karein?')) return;
    try {
      await api.tgBulkDeleteJob(id);
      if (jobId === id) { setJob(null); setJobId(null); }
      await refresh();
    } catch (e) {
      setErr(e.message || 'Log delete nahi ho saka.');
    }
  }

  function currentSetupPayload(name) {
    return {
      name: String(name || '').trim().slice(0, 100),
      account_ids: selectedConnected.map((a) => a.id),
      numbers_text: parseContactsText(numbers).text || numbers,
      message_text: message,
      media_url: media?.url || null,
      media_type: media?.type || null,
      delay_seconds: chosenDelay,
      limit_per_account: perAccCap,
      default_country_code: countryCode.replace(/\D/g, ''),
    };
  }

  async function saveSetup(e) {
    e.preventDefault();
    setErr('');
    setNotice('');
    setCampaignBusy(true);
    try {
      const payload = currentSetupPayload(campaignName);
      if (!payload.name) {
        payload.name = `Campaign ${new Date().toLocaleString('en-GB', { hour12: false })}`;
      }
      const { campaign } = await api.tgBulkSaveCampaign(
        editingCampaignId ? { ...payload, id: editingCampaignId } : payload
      );
      setCampaignName('');
      setEditingCampaignId(null);
      setNotice(`Setup save ho gaya: “${campaign.name}” (${campaign.numbers_count} numbers). Ab queue me add karein ya Load karke edit karein.`);
      await refresh();
    } catch (e2) {
      setErr(e2.message || 'Setup save nahi ho saka.');
    } finally {
      setCampaignBusy(false);
    }
  }

  function loadSetup(c) {
    setSelectedIds(c.account_ids || []);
    setNumbers(c.numbers_text || '');
    setMessage(c.message_text || '');
    setDelaySeconds(Math.round((c.delay_ms || limits.default_delay_ms || 15000) / 1000));
    setLimitPerAccount(c.limit_per_account ? String(c.limit_per_account) : '');
    setCountryCode(c.default_country_code || '');
    setMedia(c.media_url ? { url: c.media_url, name: c.media_url.split('/').pop(), type: c.media_type } : null);
    setEditingCampaignId(c.id);
    setCampaignName(c.name);
    setErr('');
    setNotice(`“${c.name}” form me load hua. Edit karke Save karein ya seedha Start TG bulk send dabayein.`);
  }

  async function campaignAction(action, id, arg) {
    setErr('');
    setNotice('');
    setCampaignBusy(true);
    try {
      if (action === 'queue') {
        const r = await api.tgBulkQueueCampaign(id, !!arg);
        if (r.status?.active_job) setJobId(r.status.active_job.id);
        setNotice(`“${r.campaign.name}” queue me add hua. Ek ke baad doosra automatically chalega.`);
      } else if (action === 'dequeue') {
        await api.tgBulkDequeueCampaign(id);
        setNotice('Campaign queue se hata diya gaya (draft).');
      } else if (action === 'duplicate') {
        await api.tgBulkDuplicateCampaign(id);
        setNotice('Setup duplicate ho gaya.');
      } else if (action === 'delete') {
        if (!window.confirm('Ye campaign setup delete karein?')) return;
        await api.tgBulkDeleteCampaign(id);
        if (editingCampaignId === id) { setEditingCampaignId(null); setCampaignName(''); }
        setNotice('Campaign setup delete ho gaya.');
      } else if (action === 'cancelQueue') {
        const r = await api.tgBulkCancelQueue();
        setNotice(`${r.cancelled} campaign(s) queue se hataye gaye.`);
      }
      await refresh();
    } catch (e2) {
      setErr(e2.message || 'Campaign action fail hua.');
    } finally {
      setCampaignBusy(false);
    }
  }

  const campaigns = data?.campaigns || [];
  const queuedCampaigns = campaigns.filter((c) => c.status === 'queued').sort((a, b) => a.queue_order - b.queue_order);
  const runningCampaign = campaigns.find((c) => c.status === 'running');

  const results = activeDisplays?.results || [];
  // Newest entry sab se upar (latest first).
  const liveResults = [...results].reverse();
  const progress = activeDisplays?.total
    ? Math.round(((activeDisplays.sent + activeDisplays.failed) / activeDisplays.total) * 100)
    : 0;
  const isLive = activeDisplays && ['running', 'paused', 'cancelling'].includes(activeDisplays.status);

  return (
    <div className="h-full overflow-y-auto bg-sky-50 p-4 sm:p-6">
      <div className="mx-auto max-w-5xl space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="bg-gradient-to-br from-brand to-lemon bg-clip-text text-2xl font-bold text-transparent">
              Zeus9115 — TG Bulk Sending
            </h1>
            <p className="mt-1 text-sm text-slate-500">
              Added Telegram personal accounts se bulk messages bhejein — har selected account ek hi wave me parallel message bhejta hai,
              phir aapke set delay ke baad agla wave. CSV/TXT numbers aur saved live sending log ke sath.
            </p>
            <p className="mt-1 text-xs text-slate-400">
              {connected.length} connected / {accounts.length} personal accounts
              {selectedConnected.length ? ` · ${selectedConnected.length} selected` : ''}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {isOwner ? (
              <button
                type="button"
                onClick={showLimits ? () => setShowLimits(false) : openLimits}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                {showLimits ? 'Close limits' : 'Edit limits / rest'}
              </button>
            ) : null}
            <Link
              to="/channels"
              className="rounded-lg border border-brand bg-white px-3 py-1.5 text-xs font-semibold text-brand hover:bg-brand-soft"
            >
              + Personal account add karein
            </Link>
          </div>
        </div>

        {isOwner && showLimits && limitDraft ? (
          <form onSubmit={saveLimits} className="rounded-xl border border-brand/30 bg-white p-4 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-bold text-slate-800">Limits & Telegram rest (live editable)</h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  Changes turant save ho jate hain (redeploy ki zaroorat nahi). Telegram PEER_FLOOD par bhi rest lagta hai —
                  kisi account ka rest jaldi hatane ke liye us card par <b>Reset rest</b> dabayein.
                </p>
              </div>
            </div>
            <div className="mt-3 grid gap-3 sm:grid-cols-4">
              {[
                ['min_delay_ms', 'Min delay (sec)', 1, 300],
                ['default_delay_ms', 'Default delay (sec)', 1, 300],
                ['hourly_cap', 'Per-account hourly cap', 1, 100000],
                ['daily_cap', 'Per-account daily cap', 1, 1000000],
                ['error_cooldown_minutes', 'Throttle rest base (min)', 1, 1440],
                ['peer_flood_max_cooldown_minutes', 'PEER_FLOOD max rest (min)', 1, 1440],
                ['break_every', 'Break after N msgs', 1, 100000],
                ['break_ms', 'Break length (min)', 0, 600],
              ].map(([key, label, min, max]) => (
                <label key={key} className="text-xs font-semibold text-slate-600">
                  {label}
                  <input
                    type="number"
                    min={min}
                    max={max}
                    value={limitDraft[key]}
                    onChange={(e) => setLimitDraft((prev) => ({ ...prev, [key]: e.target.value }))}
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-normal"
                  />
                </label>
              ))}
            </div>
            <div className="mt-3 flex items-center gap-3">
              <button
                type="submit"
                disabled={limitsBusy}
                className="rounded-lg bg-gradient-to-br from-brand to-lemon px-4 py-2 text-xs font-semibold text-white disabled:opacity-50"
              >
                {limitsBusy ? 'Saving...' : 'Save limits'}
              </button>
              <button
                type="button"
                onClick={() => setShowLimits(false)}
                className="text-xs font-semibold text-slate-500 hover:underline"
              >
                Cancel
              </button>
            </div>
          </form>
        ) : null}

        {!accounts.length ? (
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-5 text-sm text-amber-800">
            Abhi koi Telegram personal account add nahi hai. Pehle <Link to="/channels" className="font-semibold underline">Channels</Link> page par phone + OTP se login karein.
          </div>
        ) : null}
        {!connected.length && accounts.length ? (
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-5 text-sm text-amber-800">
            Koi personal account connected nahi hai. <Link to="/channels" className="font-semibold underline">Channels</Link> page par OTP login complete karein.
          </div>
        ) : null}

        {err ? <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{err}</div> : null}
        {notice ? <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700">{notice}</div> : null}

        {data && data.credits && (
          <div className={`rounded-xl border px-4 py-3 text-sm ${data.credits.balance > 0 ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-amber-200 bg-amber-50 text-amber-800'}`}>
            <span className="font-semibold">Aapka TG sending balance:</span> {data.credits.balance} messages
            {data.credits.balance <= 0 ? ' — owner se credits add karwayein.' : ` (used ${data.credits.total_used || 0})`}
          </div>
        )}

        {/* Account selection + per-account safety quota */}
        {accounts.length ? (
          <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-bold text-slate-800">1. Sending accounts select karein</h2>
              <button
                type="button"
                onClick={() => setSelectedIds(connected.map((a) => a.id))}
                className="text-xs font-semibold text-brand hover:underline"
              >
                Select all connected
              </button>
            </div>
            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              {accounts.map((acc) => {
                const q = acc.quota;
                const blocked = q && (q.cooldown_left > 0 || q.day_used >= q.day_limit || q.hour_used >= q.hour_limit);
                return (
                  <label
                    key={acc.id}
                    className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition ${
                      selectedIds.includes(acc.id) ? 'border-brand bg-brand-soft/40' : 'border-slate-200 hover:bg-slate-50'
                    } ${!acc.connected ? 'opacity-70' : ''}`}
                  >
                    <input
                      type="checkbox"
                      checked={selectedIds.includes(acc.id)}
                      disabled={!acc.connected || jobActive}
                      onChange={() => toggleAccount(acc.id)}
                      className="mt-1 h-4 w-4 accent-brand"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-sm font-semibold text-slate-800">{acc.name}</span>
                        <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${acc.connected ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>
                          {acc.connected ? 'Connected' : acc.needs_code ? 'OTP needed' : 'Disconnected'}
                        </span>
                      </div>
                      <p className="mt-0.5 text-xs text-slate-500">
                        {acc.phone || acc.me?.phone || 'No phone'}
                        {acc.me?.username ? ` · @${acc.me.username}` : ''}
                      </p>
                      {q ? (
                        <p className={`mt-1 text-[11px] ${blocked ? 'font-semibold text-red-600' : 'text-slate-400'}`}>
                          Aaj {q.day_used}/{q.day_limit} · Ghanta {q.hour_used}/{q.hour_limit} · Total {q.total_sent}
                          {q.cooldown_left > 0 ? ` · ${Math.ceil(q.cooldown_left / 60)} min rest` : ''}
                        </p>
                      ) : null}
                      {isOwner && q && (q.cooldown_left > 0 || blocked) ? (
                        <button
                          type="button"
                          disabled={resetBusyId === acc.id}
                          onClick={(e) => resetQuota(e, acc)}
                          className="mt-1 rounded border border-red-200 bg-red-50 px-2 py-0.5 text-[10px] font-semibold text-red-700 hover:bg-red-100 disabled:opacity-50"
                        >
                          {resetBusyId === acc.id ? 'Resetting...' : 'Reset rest'}
                        </button>
                      ) : null}
                    </div>
                  </label>
                );
              })}
            </div>
          </section>
        ) : null}

        {/* Multiple reusable campaign setups + sequential queue */}
        <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold text-slate-800">2. Multiple campaign setups (queue)</h2>
              <p className="mt-0.5 text-xs text-slate-400">
                Alag-alag numbers, message, media, delay aur accounts ke multiple setups save karein —
                queue me daalein to ek khatam hote hi agla automatically safe tarah se chal jata hai.
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2 text-xs">
              {runningCampaign ? (
                <span className="rounded-full bg-sky-100 px-2.5 py-1 font-semibold text-sky-700">
                  Running: {runningCampaign.name}
                </span>
              ) : null}
              <span className="rounded-full bg-indigo-100 px-2.5 py-1 font-semibold text-indigo-700">
                {queuedCampaigns.length} queued
              </span>
              {queuedCampaigns.length ? (
                <button
                  type="button"
                  disabled={campaignBusy}
                  onClick={() => campaignAction('cancelQueue')}
                  className="rounded-lg border border-red-200 px-2.5 py-1 font-semibold text-red-600 hover:bg-red-50 disabled:opacity-50"
                >
                  Clear queue
                </button>
              ) : null}
            </div>
          </div>

          <form onSubmit={saveSetup} className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-dashed border-slate-300 bg-slate-50/70 p-2.5">
            <input
              value={campaignName}
              onChange={(e) => setCampaignName(e.target.value)}
              placeholder={editingCampaignId ? 'Editing setup name…' : 'New setup name (e.g. Offer A — 500 numbers)'}
              className="min-w-[220px] flex-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm outline-none focus:border-lemon"
            />
            <button
              type="submit"
              disabled={campaignBusy}
              className="rounded-lg bg-brand px-3 py-1.5 text-xs font-semibold text-white hover:brightness-110 disabled:opacity-50"
            >
              {editingCampaignId ? 'Update setup' : '+ Save current form as setup'}
            </button>
            {editingCampaignId ? (
              <button
                type="button"
                onClick={() => { setEditingCampaignId(null); setCampaignName(''); }}
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50"
              >
                Cancel edit
              </button>
            ) : null}
            <span className="text-[11px] text-slate-400">
              Upar form me accounts / numbers / message / media / delay set karke Save karein.
            </span>
          </form>

          {!campaigns.length ? (
            <p className="mt-3 text-sm text-slate-400">
              Abhi koi saved setup nahi. Upar form bhar kar <b>Save current form as setup</b> dabayein.
            </p>
          ) : (
            <div className="mt-3 space-y-2">
              {campaigns.map((c) => (
                <div
                  key={c.id}
                  className={`rounded-lg border p-3 ${editingCampaignId === c.id ? 'border-brand bg-brand-soft/30' : 'border-slate-200'}`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-slate-800">{c.name}</span>
                        <StatusPill status={c.status} />
                        {c.status === 'queued' ? <span className="text-[11px] text-indigo-600">#{c.queue_order}</span> : null}
                        {c.run_count > 0 ? <span className="text-[11px] text-slate-400">{c.run_count}x chal chuka</span> : null}
                      </div>
                      <p className="mt-1 text-xs text-slate-500">
                        <b>{c.numbers_count}</b> numbers · {c.account_ids.length} account(s) · {Math.round(c.delay_ms / 1000)}s delay
                        {c.limit_per_account ? ` · per-account limit ${c.limit_per_account}` : ''}
                        {c.media_url ? ` · 📎 ${c.media_type || 'media'}` : ''}
                        {c.default_country_code ? ` · +${c.default_country_code}` : ''}
                      </p>
                      <p className="mt-0.5 truncate text-xs text-slate-600">
                        {c.message_text ? `“${c.message_text.slice(0, 140)}”` : '(media only)'}
                      </p>
                      {c.last_error ? (
                        <p className="mt-1 text-[11px] font-medium text-amber-700">{c.last_error}</p>
                      ) : null}
                      {c.last_job_id ? (
                        <button
                          type="button"
                          onClick={() => openSavedJob(c.last_job_id)}
                          className="mt-1 text-[11px] font-semibold text-brand hover:underline"
                        >
                          Last sending log ({c.last_job_id}) dekhein →
                        </button>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      {c.status !== 'running' ? (
                        <button
                          type="button"
                          disabled={campaignBusy || jobActive}
                          onClick={() => campaignAction('queue', c.id, true)}
                          className="rounded-lg border border-brand bg-white px-2.5 py-1 text-xs font-semibold text-brand hover:bg-brand-soft disabled:opacity-40"
                          title={jobActive ? 'Abhi ek job chal rahi hai — iske baad chalega' : 'Abhi chalayein'}
                        >
                          ▶ Run now
                        </button>
                      ) : null}
                      {c.status !== 'queued' && c.status !== 'running' ? (
                        <button
                          type="button"
                          disabled={campaignBusy}
                          onClick={() => campaignAction('queue', c.id, false)}
                          className="rounded-lg border border-indigo-200 bg-white px-2.5 py-1 text-xs font-semibold text-indigo-700 hover:bg-indigo-50 disabled:opacity-50"
                        >
                          + Queue
                        </button>
                      ) : null}
                      {c.status === 'queued' ? (
                        <button
                          type="button"
                          disabled={campaignBusy}
                          onClick={() => campaignAction('dequeue', c.id)}
                          className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                        >
                          Remove
                        </button>
                      ) : null}
                      <button
                        type="button"
                        onClick={() => loadSetup(c)}
                        className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-600 hover:bg-slate-50"
                      >
                        Load / Edit
                      </button>
                      <button
                        type="button"
                        disabled={campaignBusy}
                        onClick={() => campaignAction('duplicate', c.id)}
                        className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                        title="Duplicate setup"
                      >
                        ⧉
                      </button>
                      <button
                        type="button"
                        disabled={campaignBusy}
                        onClick={() => campaignAction('delete', c.id)}
                        className="rounded-lg border border-red-200 bg-white px-2 py-1 text-xs text-red-600 hover:bg-red-50 disabled:opacity-50"
                        title="Delete setup"
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Campaign form */}
        <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-bold text-slate-800">3. Campaign setup / Quick send</h2>
            <p className="text-xs text-slate-400">
              Max {maxContacts} numbers · {minDelay}–{maxDelay}s delay · {limits.hourly_cap || 30}/hour &amp; {limits.daily_cap || 150}/day per account
            </p>
          </div>

          {contactCount > 0 ? (
            <p className="mt-2 text-xs text-slate-500">
              Andazan {eta} · {Math.min(contactCount, perAccCap > 0 ? perAccCap * Math.max(1, selectedConnected.length) : contactCount)} numbers bhejenge
              {selectedConnected.length > 1 ? ` · ${selectedConnected.length} accounts me distribute` : ''}
              {perAccCap > 0 ? ` · har account max ${perAccCap}` : ''}
            </p>
          ) : null}

          <form onSubmit={startSend} className="mt-4 space-y-4">
            <div>
              <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-600">
                  Numbers (CSV / TXT file import ya paste karein)
                </span>
                <span className="flex items-center gap-2">
                  <span className="text-xs text-slate-400">{contactCount} entries</span>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={jobActive}
                    className="rounded-lg border border-brand bg-white px-2.5 py-1 text-xs font-semibold text-brand hover:bg-brand-soft disabled:opacity-50"
                  >
                    Import .csv / .txt
                  </button>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".csv,.txt,.vcf,text/csv,text/plain,text/vcard"
                    className="hidden"
                    onChange={handleContactsFile}
                  />
                </span>
              </div>
              <textarea
                value={numbers}
                onChange={(e) => setNumbers(e.target.value)}
                rows={6}
                disabled={jobActive}
                placeholder={'919876543210\n917079621022\nAli Khan 917079621022\n\n…ya .csv / .txt file import karein (name,phone)'}
                className="w-full resize-y rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm outline-none focus:border-lemon disabled:bg-slate-50"
              />
              <span className="mt-1 block text-[11px] text-slate-400">
                CSV example: <code>name,phone</code> ya ek number per line. Country code ke sath number best hai (+91 / 91).
                Jo numbers us Telegram account ke contacts me na ho unhe message bhejne ke liye contact list me add kiya jata hai.
              </span>
            </div>

            <div className="grid gap-3 sm:grid-cols-4">
              <label className="block">
                <span className="mb-1 block text-xs font-semibold text-slate-600">Default country code</span>
                <input
                  value={countryCode}
                  onChange={(e) => setCountryCode(e.target.value.replace(/\D/g, '').slice(0, 4))}
                  placeholder="e.g. 91"
                  inputMode="numeric"
                  disabled={jobActive}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-lemon disabled:bg-slate-50"
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-xs font-semibold text-slate-600">Delay (seconds)</span>
                <input
                  type="number"
                  min={minDelay}
                  max={maxDelay}
                  value={delaySeconds}
                  onChange={(e) => setDelaySeconds(e.target.value)}
                  disabled={jobActive}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-lemon disabled:bg-slate-50"
                />
                <span className="mt-1 block text-[10px] text-slate-400">
                  {minDelay}–{maxDelay}s · har {limits.break_every || 25} baad {Math.round((limits.break_ms || 120000) / 60000)} min break
                </span>
              </label>
              <label className="block">
                <span className="mb-1 block text-xs font-semibold text-slate-600">Per account limit</span>
                <input
                  type="number"
                  min={0}
                  max={maxContacts}
                  value={limitPerAccount}
                  onChange={(e) => setLimitPerAccount(e.target.value)}
                  placeholder="0 = unlimited"
                  disabled={jobActive}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-lemon disabled:bg-slate-50"
                />
                <span className="mt-1 block text-[10px] text-slate-400">
                  Is campaign me har account kitne bheje (0 = limit nahi)
                </span>
              </label>
              <div className="flex flex-wrap content-start gap-1.5">
                {[
                  { label: 'Slow', value: Math.max(30, minDelay) },
                  { label: 'Normal', value: Math.round((limits.default_delay_ms || 15000) / 1000) },
                  { label: 'Fast', value: minDelay },
                ].map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    disabled={jobActive}
                    onClick={() => setDelaySeconds(p.value)}
                    className={`rounded-md border px-2 py-1 text-[10px] font-semibold disabled:opacity-50 ${
                      chosenDelay === p.value
                        ? 'border-brand bg-brand-soft text-brand'
                        : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    {p.label} {p.value}s
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-600">{media ? 'Caption' : 'Message'}</span>
                <span className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={insertNameToken}
                    disabled={jobActive}
                    className="rounded-md border border-slate-300 bg-white px-2 py-0.5 text-[10px] font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                  >
                    + {'{name}'}
                  </button>
                  <span className={`text-xs ${overLimit ? 'font-semibold text-red-600' : 'text-slate-400'}`}>
                    {message.length}/{messageLimit}
                  </span>
                </span>
              </div>
              <textarea
                ref={messageRef}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                rows={5}
                maxLength={messageLimit}
                disabled={jobActive}
                placeholder={'Assalam o Alaikum {name}, …'}
                className="w-full resize-y rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-lemon disabled:bg-slate-50"
              />
              <span className="mt-1 block text-[10px] text-slate-400">
                {'{name}'} likhein to har contact ka naam automatically aa jayega (CSV/TXT me naam ho to).
              </span>

              <div className="mt-3 flex flex-wrap items-center gap-3 rounded-lg border border-dashed border-slate-300 bg-slate-50/70 p-2.5">
                {media && /^image\//i.test(media.type || '') ? (
                  <img src={media.url} alt="Media" className="h-16 w-16 rounded-md border border-slate-200 object-cover" />
                ) : (
                  <div className="flex h-16 w-16 items-center justify-center rounded-md border border-slate-200 bg-white text-[10px] font-semibold uppercase text-slate-300">
                    Media
                  </div>
                )}
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-semibold text-slate-700">
                    {media ? media.name : 'Media attach karein (optional)'}
                  </p>
                  <p className="text-[10px] text-slate-400">
                    {media
                      ? `Har number ko yahi file jayegi${media.type === 'image' ? ` · caption max ${limits.max_caption_chars || 1024} chars` : ''}.`
                      : 'Image, video, audio ya document (JPG/PNG/PDF/MP4…), max 50 MB.'}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {media ? (
                    <button
                      type="button"
                      onClick={() => setMedia(null)}
                      disabled={jobActive}
                      className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-600 disabled:opacity-50"
                    >
                      Remove
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => mediaInputRef.current?.click()}
                    disabled={jobActive || mediaBusy}
                    className="rounded-lg border border-brand bg-white px-2.5 py-1 text-xs font-semibold text-brand hover:bg-brand-soft disabled:opacity-50"
                  >
                    {mediaBusy ? 'Uploading…' : media ? 'Change media' : 'Attach media'}
                  </button>
                  <input
                    ref={mediaInputRef}
                    type="file"
                    className="hidden"
                    onChange={handleMediaFile}
                  />
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-[11px] text-slate-400">
                {selectedConnected.length === 0
                  ? 'Pehle upar se kam se kam ek connected account select karein.'
                  : `Ready · ${selectedConnected.length} account(s) · ${chosenDelay}s delay · ${eta}`}
              </p>
              <button
                type="submit"
                disabled={
                  starting || jobActive || selectedConnected.length === 0 || contactCount === 0 ||
                  (!message.trim() && !media) || overLimit || contactCount > maxContacts
                }
                className="rounded-lg bg-gradient-to-br from-brand to-lemon px-5 py-2 text-sm font-semibold text-white transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {starting ? 'Starting…' : jobActive ? 'Send chal raha hai…' : 'Start TG bulk send'}
              </button>
            </div>
          </form>
        </section>

        {/* Live sending log */}
        {activeDisplays ? (
          <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 bg-slate-50 px-4 py-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-sm font-bold text-slate-800">Live sending log</h2>
                  <StatusPill status={activeDisplays.status} />
                  <span className="text-[10px] text-slate-400">{activeDisplays.id}</span>
                </div>
                <p className="mt-0.5 text-xs text-slate-500">
                  {activeDisplays.message_preview ? `“${activeDisplays.message_preview}” · ` : ''}
                  {fmtDate(activeDisplays.started_at)}
                  {activeDisplays.media_type ? ` · ${activeDisplays.media_type}` : ''}
                </p>
                {activeDisplays.pause_reason ? (
                  <p className="mt-0.5 text-xs font-semibold text-amber-700">{activeDisplays.pause_reason}</p>
                ) : null}
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => downloadLog(activeDisplays.id)}
                  disabled={csvBusy}
                  className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-white disabled:opacity-50"
                >
                  ⬇ Save log (CSV)
                </button>
                {activeDisplays.status === 'running' ? (
                  <button
                    type="button"
                    onClick={() => act('pause')}
                    className="rounded-lg border border-amber-200 px-3 py-1.5 text-xs font-semibold text-amber-700 hover:bg-amber-50"
                  >
                    ⏸ Pause
                  </button>
                ) : null}
                {activeDisplays.status === 'paused' ? (
                  <button
                    type="button"
                    onClick={() => act('resume')}
                    className="rounded-lg border border-emerald-200 px-3 py-1.5 text-xs font-semibold text-emerald-700 hover:bg-emerald-50"
                  >
                    ▶ Resume
                  </button>
                ) : null}
                {isLive ? (
                  <button
                    type="button"
                    onClick={() => act('cancel')}
                    disabled={activeDisplays.status === 'cancelling'}
                    className="rounded-lg border border-red-200 px-3 py-1.5 text-xs font-semibold text-red-600 hover:bg-red-50 disabled:opacity-50"
                  >
                    {activeDisplays.status === 'cancelling' ? 'Cancelling…' : 'Cancel'}
                  </button>
                ) : null}
              </div>
            </div>

            <div className="space-y-3 p-4">
              <div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
                  <div
                    className={`h-full rounded-full transition-all ${activeDisplays.failed ? 'bg-amber-500' : 'bg-brand'}`}
                    style={{ width: `${progress}%` }}
                  />
                </div>
                <div className="mt-2 flex flex-wrap justify-between gap-2 text-xs text-slate-500">
                  <span>{activeDisplays.sent + activeDisplays.failed} / {activeDisplays.total} processed · {progress}%</span>
                  <span>
                    <b className="text-emerald-600">{activeDisplays.sent} sent</b> ·{' '}
                    <b className="text-red-600">{activeDisplays.failed} failed</b> ·{' '}
                    <b className="text-slate-600">{activeDisplays.pending} pending</b>
                  </span>
                </div>
              </div>

              <div className="max-h-96 overflow-y-auto rounded-lg border border-slate-100">
                <table className="w-full text-sm">
                  <thead className="sticky top-0 bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                    <tr>
                      <th className="px-3 py-2 text-left font-semibold">Time</th>
                      <th className="px-3 py-2 text-left font-semibold">Account</th>
                      <th className="px-3 py-2 text-left font-semibold">Number</th>
                      <th className="px-3 py-2 text-left font-semibold">Status</th>
                      <th className="px-3 py-2 text-left font-semibold">Detail</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {liveResults.map((item) => (
                      <tr key={item.seq}>
                        <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-slate-400">
                          {fmtTime(item.sent_at || item.created_at)}
                        </td>
                        <td className="px-3 py-2 text-xs text-slate-600">{item.connection_name || '—'}</td>
                        <td className="px-3 py-2">
                          {item.name ? <div className="text-xs font-medium text-slate-700">{item.name}</div> : null}
                          <div className="whitespace-nowrap font-mono text-xs text-slate-500">{item.number}</div>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2"><StatusBadge status={item.status} /></td>
                        <td className="px-3 py-2 text-xs text-slate-500">
                          {item.error || (item.message_id ? `Sent · #${item.message_id}` : '—')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </section>
        ) : null}

        {/* Saved log history */}
        <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <h2 className="text-sm font-bold text-slate-800">Saved sending logs</h2>
          <p className="mt-0.5 text-xs text-slate-400">
            Har job aur uska per-number log database me save hota hai — server restart ke baad bhi available.
          </p>
          {!(data?.jobs || []).length ? (
            <p className="mt-3 text-sm text-slate-400">Abhi tak koi bulk send nahi hua.</p>
          ) : (
            <div className="mt-3 divide-y divide-slate-100">
              {(data.jobs || []).map((j) => (
                <div key={j.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusPill status={j.status} />
                      <span className="font-mono text-xs text-slate-500">{j.id}</span>
                      <span className="text-xs text-slate-400">{fmtDate(j.created_at)}</span>
                    </div>
                    <p className="mt-0.5 truncate text-xs text-slate-600">
                      {j.message_preview || '(media only)'}
                      {' · '}
                      <b className="text-emerald-600">{j.sent} sent</b>, <b className="text-red-600">{j.failed} failed</b>, {j.pending} pending / {j.total}
                      {j.account_names?.length ? ` · ${j.account_names.join(', ')}` : ''}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => openSavedJob(j.id)}
                      className="rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50"
                    >
                      View log
                    </button>
                    <button
                      type="button"
                      onClick={() => downloadLog(j.id)}
                      className="rounded-lg border border-brand px-2.5 py-1 text-xs font-semibold text-brand hover:bg-brand-soft"
                    >
                      ⬇ CSV
                    </button>
                    <button
                      type="button"
                      onClick={() => deleteSavedJob(j.id)}
                      className="rounded-lg border border-red-200 px-2 py-1 text-xs text-red-600 hover:bg-red-50"
                      title="Delete saved log"
                    >
                      ✕
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
