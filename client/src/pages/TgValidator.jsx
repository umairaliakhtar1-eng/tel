import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, downloadTgValidatorCsv } from '../api';

const STATUS_BADGE = {
  valid: 'bg-emerald-100 text-emerald-700',
  invalid: 'bg-amber-100 text-amber-700',
  error: 'bg-red-100 text-red-700',
  pending: 'bg-slate-100 text-slate-600',
};

function StatusBadge({ status }) {
  return (
    <span className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${STATUS_BADGE[status] || STATUS_BADGE.pending}`}>
      {status}
    </span>
  );
}

function JobPill({ status }) {
  const map = {
    running: 'bg-sky-100 text-sky-700',
    paused: 'bg-amber-100 text-amber-700',
    completed: 'bg-emerald-100 text-emerald-700',
    cancelled: 'bg-slate-100 text-slate-600',
    error: 'bg-red-100 text-red-700',
  };
  return <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${map[status] || map.cancelled}`}>{status}</span>;
}

function formatLastSeen(r) {
  if (r.last_seen_type === 'offline' && r.last_seen_at) {
    return `Last seen ${new Date(r.last_seen_at * 1000).toLocaleString()}`;
  }
  return r.last_seen || '—';
}

function formatTime(ts) {
  return ts ? new Date(ts * 1000).toLocaleString() : '—';
}

export default function TgValidator() {
  const [statusData, setStatusData] = useState(null);
  const [selectedIds, setSelectedIds] = useState([]);
  const [input, setInput] = useState('');
  const [countryCode, setCountryCode] = useState('92');
  const [delayMs, setDelayMs] = useState('800');
  const [jobId, setJobId] = useState(null);
  const [job, setJob] = useState(null);
  const [filter, setFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [notice, setNotice] = useState('');
  const [activity, setActivity] = useState('');
  const fileRef = useRef(null);
  const jobIdRef = useRef(null);
  const selectedInitRef = useRef(false);

  useEffect(() => { jobIdRef.current = jobId; }, [jobId]);

  const applyStatus = useCallback((data) => {
    if (!data) return;
    setStatusData(data);
    if (!selectedInitRef.current) {
      selectedInitRef.current = true;
      setSelectedIds((data.accounts || []).filter((a) => a.connected).map((a) => a.id));
    }
  }, []);

  const refreshStatus = useCallback(async () => {
    try {
      const data = await api.tgValidatorStatus();
      applyStatus(data);
      if (data.active_job && !jobIdRef.current) setJobId(data.active_job.id);
      setErr('');
    } catch (e) {
      setErr(e.message || 'Could not load Telegram validator status');
    }
  }, [applyStatus]);

  useEffect(() => {
    refreshStatus();
    const t = setInterval(refreshStatus, 5000);
    return () => clearInterval(t);
  }, [refreshStatus]);

  // Live log over the shared SSE stream: every checked number / activity event
  // is pushed by the server as soon as it happens (no waiting for polling).
  useEffect(() => {
    const source = new EventSource('/api/stream');
    source.addEventListener('tg-validator', (event) => {
      let payload;
      try { payload = JSON.parse(event.data); } catch { return; }
      if (payload.status) {
        applyStatus(payload.status);
        if (payload.status.active_job && !jobIdRef.current) setJobId(payload.status.active_job.id);
      }
      if (payload.activity) setActivity(payload.activity);

      const current = jobIdRef.current;
      if (!current || payload.job_id !== current) return;

      if (payload.result) {
        setJob((prev) => {
          if (!prev || prev.id !== current) return prev;
          if ((prev.results || []).some((r) => r.seq === payload.result.seq)) return prev;
          return { ...prev, results: [...(prev.results || []), payload.result] };
        });
      }
      const active = payload.status?.active_job;
      if (active && active.id === current) {
        setJob((prev) => (prev && prev.id === current ? {
          ...prev,
          status: active.status,
          total: active.total,
          valid: active.valid,
          invalid: active.invalid,
          error: active.error,
          pending: active.pending,
          finished_at: active.finished_at,
          last_error: active.last_error,
        } : prev));
      }
      if (payload.done) {
        api.tgValidatorJob(current).then(({ job: fresh }) => {
          if (jobIdRef.current === current) { setJob(fresh); setActivity(''); }
        }).catch(() => {});
        refreshStatus();
      }
    });
    return () => source.close();
  }, [applyStatus, refreshStatus]);

  // Polling fallback in case SSE reconnects or an event is missed.
  useEffect(() => {
    if (!jobId) return undefined;
    let alive = true;
    let timer = null;
    async function tick() {
      try {
        const { job: next } = await api.tgValidatorJob(jobId);
        if (!alive) return;
        setJob(next);
        if (next.status === 'running') timer = setTimeout(tick, 3000);
        else { setActivity(''); refreshStatus(); }
      } catch (e) {
        if (!alive) return;
        if (e.status === 404) {
          setJob(null);
          setJobId(null);
          return;
        }
        timer = setTimeout(tick, 4000);
      }
    }
    tick();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [jobId, refreshStatus]);

  const accounts = statusData?.accounts || [];
  const connected = accounts.filter((a) => a.connected);
  const jobs = statusData?.jobs || [];
  const results = useMemo(() => {
    const list = job?.results || [];
    const q = query.trim().toLowerCase();
    return list.filter((r) => {
      if (filter !== 'all' && r.status !== filter) return false;
      if (!q) return true;
      return [r.input, r.name, r.username, r.number, r.connection_name, r.last_seen, r.error]
        .some((v) => String(v || '').toLowerCase().includes(q));
    });
  }, [job, filter, query]);

  function toggleAccount(id) {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  async function onFileChange(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      setInput((prev) => (prev.trim() ? `${prev.trim()}\n${text}` : text));
      setNotice(`${file.name} load ho gaya.`);
    } catch (err2) {
      setErr(`File read nahi ho saka: ${err2.message}`);
    } finally {
      e.target.value = '';
    }
  }

  async function start(e) {
    e.preventDefault();
    setBusy(true);
    setErr('');
    setNotice('');
    try {
      const res = await api.tgValidatorStart({
        input,
        account_ids: selectedIds,
        default_country_code: countryCode,
        delay_ms: Number(delayMs) || 800,
      });
      setJob(res.job);
      setJobId(res.job.id);
      setFilter('all');
      setActivity('Validation start ho gayi — pehla check chal raha hai…');
      setNotice('Validation start ho gaya — sab connected accounts se data check ho raha hai.');
      refreshStatus();
    } catch (e2) {
      setErr(e2.message || 'Could not start validation');
    } finally {
      setBusy(false);
    }
  }

  async function cancel() {
    if (!jobId) return;
    try {
      const res = await api.tgValidatorCancel(jobId);
      setJob(res.job);
      refreshStatus();
    } catch (e2) {
      setErr(e2.message || 'Could not cancel');
    }
  }

  async function resume(id) {
    setErr('');
    try {
      const res = await api.tgValidatorResume(id);
      setJob(res.job);
      setJobId(res.job.id);
      setNotice('Validation dobara start ho gayi — sirf error / pending entries check hongi.');
      refreshStatus();
    } catch (e2) {
      setErr(e2.message || 'Could not resume validation');
    }
  }

  async function deleteJob(id) {
    try {
      await api.tgValidatorDeleteJob(id);
      if (jobId === id) { setJobId(null); setJob(null); }
      refreshStatus();
    } catch (e2) {
      setErr(e2.message || 'Could not delete job');
    }
  }

  async function downloadCsv(id) {
    try {
      await downloadTgValidatorCsv(id);
    } catch (e2) {
      setErr(e2.message || 'CSV download nahi ho saka.');
    }
  }

  const isLive = job?.status === 'running';
  const progress = job?.total ? Math.round(((job.valid + job.invalid + job.error) / job.total) * 100) : 0;

  return (
    <div className="h-full overflow-y-auto bg-sky-50 p-4 sm:p-6">
      <div className="mx-auto max-w-6xl space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="bg-gradient-to-br from-brand to-lemon bg-clip-text text-2xl font-bold text-transparent">
              Zeus9115 — Telegram Validator
            </h1>
            <p className="mt-1 text-sm text-slate-500">
              Phone numbers ya <span className="font-semibold">@usernames</span> paste karein — sabhi connected Telegram personal accounts se
              validate hote hain, aur Telegram name, username, bio aur <span className="font-semibold">last seen</span> milta hai.
            </p>
            <p className="mt-1 text-xs text-slate-400">
              {connected.length} connected / {accounts.length} personal accounts
              {selectedIds.length ? ` · ${selectedIds.length} selected` : ''}
            </p>
          </div>
          <Link
            to="/channels"
            className="rounded-lg border border-brand bg-white px-3 py-1.5 text-xs font-semibold text-brand hover:bg-brand-soft"
          >
            + Personal account add karein
          </Link>
        </div>

        {!accounts.length ? (
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-5 text-sm text-amber-800">
            Abhi koi Telegram personal account add nahi hai. Pehle <Link to="/channels" className="font-semibold underline">Channels</Link> page par login karein.
          </div>
        ) : null}
        {!connected.length && accounts.length ? (
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-5 text-sm text-amber-800">
            Koi personal account connected nahi hai. <Link to="/channels" className="font-semibold underline">Channels</Link> page par connect karein.
          </div>
        ) : null}

        {err ? <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{err}</div> : null}
        {notice ? <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700">{notice}</div> : null}

        <form onSubmit={start} className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-bold text-slate-800">1. Accounts select karein (validation in sab se distribute hogi)</h2>
            <button
              type="button"
              onClick={() => setSelectedIds(connected.map((a) => a.id))}
              className="text-xs font-semibold text-brand hover:underline"
            >
              Select all connected
            </button>
          </div>
          <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {accounts.map((acc) => (
              <label
                key={acc.id}
                className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-xs ${
                  acc.connected ? 'border-slate-200 bg-slate-50' : 'border-slate-100 bg-slate-50/50 opacity-60'
                }`}
              >
                <input
                  type="checkbox"
                  disabled={!acc.connected}
                  checked={selectedIds.includes(acc.id)}
                  onChange={() => toggleAccount(acc.id)}
                  className="h-4 w-4 accent-brand"
                />
                <span className="min-w-0 flex-1 truncate font-semibold text-slate-700">{acc.name || `Account #${acc.id}`}</span>
                <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${acc.connected ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-200 text-slate-600'}`}>
                  {acc.connected ? 'connected' : acc.phase || 'offline'}
                </span>
              </label>
            ))}
          </div>

          <div className="mt-5 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-bold text-slate-800">2. Numbers / @usernames dalein</h2>
            <div>
              <input ref={fileRef} type="file" accept=".txt,.csv,text/plain,text/csv" onChange={onFileChange} className="hidden" />
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                Upload TXT / CSV
              </button>
            </div>
          </div>
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            rows={6}
            placeholder={'Ek line me ek number ya username:\n+92 300 1234567\n03001234567\n@username\nt.me/username\nAli Khan +92 300 1234567'}
            className="mt-2 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs leading-6 text-slate-800 outline-none focus:border-brand"
          />
          <p className="mt-1 text-[11px] text-slate-400">
            Max 10,000 entries · duplicate automatically remove hote hain · agar local number (0300...) ho to default country code use hoga.
          </p>

          <div className="mt-3 flex flex-wrap items-end gap-3">
            <label className="text-xs font-semibold text-slate-600">
              Default country code (without +)
              <input
                value={countryCode}
                onChange={(e) => setCountryCode(e.target.value)}
                placeholder="92"
                className="mt-1 block w-28 rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-normal"
              />
            </label>
            <label className="text-xs font-semibold text-slate-600">
              Delay per check (ms)
              <input
                type="number"
                min="200"
                max="30000"
                value={delayMs}
                onChange={(e) => setDelayMs(e.target.value)}
                className="mt-1 block w-32 rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-normal"
              />
            </label>
            <button
              type="submit"
              disabled={busy || !connected.length || !input.trim() || !selectedIds.length}
              className="rounded-lg bg-gradient-to-br from-brand to-lemon px-5 py-2 text-xs font-semibold text-white shadow-sm disabled:opacity-50"
            >
              {busy ? 'Starting…' : 'Start Validation'}
            </button>
          </div>
          <p className="mt-2 text-[11px] text-slate-400">
            Note: Phone validate karne ke liye Telegram us number ko selected account ke contacts me import karta hai (bulk sender jaisa hi behavior).
            Agar user ne privacy se last seen chhupaya ho to &ldquo;Hidden&rdquo; dikhega.
          </p>
        </form>

        {job ? (
          <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-bold text-slate-800">Live / selected validation</h2>
                <JobPill status={job.status} />
                <span className="text-xs text-slate-400">{job.id}</span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {isLive ? (
                  <button type="button" onClick={cancel} className="rounded-lg border border-red-200 bg-red-50 px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-100">
                    Cancel
                  </button>
                ) : job.error + job.pending > 0 || job.valid + job.invalid < job.total ? (
                  <button type="button" onClick={() => resume(job.id)} className="rounded-lg border border-brand bg-brand-soft px-3 py-1.5 text-xs font-semibold text-brand hover:opacity-90">
                    Resume remaining
                  </button>
                ) : null}
                <button type="button" onClick={() => downloadCsv(job.id)} className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50">
                  Download CSV
                </button>
                <button type="button" onClick={() => deleteJob(job.id)} className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-500 hover:bg-slate-50">
                  Delete
                </button>
              </div>
            </div>

            <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-5">
              {[
                ['Total', job.total, 'text-slate-800'],
                ['Valid Telegram', job.valid, 'text-emerald-700'],
                ['Not registered', job.invalid, 'text-amber-700'],
                ['Error / busy', job.error, 'text-red-700'],
                ['Pending', job.pending, 'text-slate-500'],
              ].map(([label, value, cls]) => (
                <div key={label} className="rounded-lg border border-slate-100 bg-slate-50 px-3 py-2">
                  <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">{label}</p>
                  <p className={`text-lg font-bold ${cls}`}>{value}</p>
                </div>
              ))}
            </div>
            <div className="mt-3">
              <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
                <div className="h-full rounded-full bg-gradient-to-r from-brand to-lemon transition-all" style={{ width: `${progress}%` }} />
              </div>
              <p className="mt-1 text-[11px] text-slate-400">{progress}% complete · accounts: {(job.account_names || []).join(', ') || '—'}</p>
              {isLive ? (
                <p className="mt-1 flex items-center gap-1.5 text-[11px] font-medium text-brand">
                  <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-brand" />
                  {activity || 'Live log on — har check ka result foran table me aa jayega…'}
                </p>
              ) : job.last_error ? (
                <p className="mt-1 text-[11px] font-medium text-red-600">{job.last_error}</p>
              ) : null}
            </div>

            <div className="mt-4 flex flex-wrap items-center gap-2">
              {['all', 'valid', 'invalid', 'error'].map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => setFilter(s)}
                  className={`rounded-full px-3 py-1 text-xs font-semibold ${filter === s ? 'bg-brand text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}
                >
                  {s}
                </button>
              ))}
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search name / number / username…"
                className="ml-auto w-full rounded-lg border border-slate-300 px-3 py-1.5 text-xs sm:w-64"
              />
            </div>

            <div className="mt-3 overflow-x-auto">
              <table className="w-full min-w-[820px] text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-[11px] uppercase tracking-wide text-slate-400">
                    <th className="px-2 py-2">Input</th>
                    <th className="px-2 py-2">Status</th>
                    <th className="px-2 py-2">Name</th>
                    <th className="px-2 py-2">Username</th>
                    <th className="px-2 py-2">Last seen</th>
                    <th className="px-2 py-2">Account</th>
                    <th className="px-2 py-2">Detail</th>
                  </tr>
                </thead>
                <tbody>
                  {results.map((r) => (
                    <tr key={r.seq} className="border-b border-slate-100 hover:bg-slate-50">
                      <td className="px-2 py-2 font-mono text-slate-700">{r.input}</td>
                      <td className="px-2 py-2"><StatusBadge status={r.status} /></td>
                      <td className="px-2 py-2 font-semibold text-slate-800">
                        {r.name || '—'}
                        {r.is_bot ? <span className="ml-1 rounded bg-sky-100 px-1 text-[9px] text-sky-700">BOT</span> : null}
                      </td>
                      <td className="px-2 py-2 text-brand">{r.username || '—'}</td>
                      <td className="px-2 py-2 text-slate-700">{formatLastSeen(r)}</td>
                      <td className="px-2 py-2 text-slate-500">{r.connection_name || '—'}</td>
                      <td className="max-w-[220px] truncate px-2 py-2 text-slate-500" title={r.error || r.bio}>
                        {r.error || r.bio || (r.last_seen_type === 'hidden' ? 'Privacy: last seen hidden' : '')}
                      </td>
                    </tr>
                  ))}
                  {!results.length ? (
                    <tr><td colSpan={7} className="px-2 py-6 text-center text-slate-400">Abhi koi result nahi.</td></tr>
                  ) : null}
                </tbody>
              </table>
            </div>
          </section>
        ) : null}

        {jobs.length ? (
          <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <h2 className="text-sm font-bold text-slate-800">Validation history</h2>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full min-w-[640px] text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-[11px] uppercase tracking-wide text-slate-400">
                    <th className="px-2 py-2">Job</th>
                    <th className="px-2 py-2">Status</th>
                    <th className="px-2 py-2">Total</th>
                    <th className="px-2 py-2">Valid</th>
                    <th className="px-2 py-2">Invalid</th>
                    <th className="px-2 py-2">Error</th>
                    <th className="px-2 py-2">Created</th>
                    <th className="px-2 py-2">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {jobs.map((j) => (
                    <tr key={j.id} className="border-b border-slate-100 hover:bg-slate-50">
                      <td className="px-2 py-2 font-mono text-slate-700">{j.id}</td>
                      <td className="px-2 py-2"><JobPill status={j.status} /></td>
                      <td className="px-2 py-2">{j.total}</td>
                      <td className="px-2 py-2 text-emerald-700">{j.valid}</td>
                      <td className="px-2 py-2 text-amber-700">{j.invalid}</td>
                      <td className="px-2 py-2 text-red-700">{j.error}</td>
                      <td className="px-2 py-2 text-slate-500">{formatTime(j.created_at)}</td>
                      <td className="px-2 py-2">
                        <div className="flex items-center gap-3">
                          <button type="button" onClick={() => { setJobId(j.id); window.scrollTo({ top: 0, behavior: 'smooth' }); }} className="font-semibold text-brand hover:underline">View</button>
                          <button type="button" onClick={() => downloadCsv(j.id)} className="font-semibold text-slate-600 hover:underline">CSV</button>
                          <button type="button" onClick={() => deleteJob(j.id)} className="font-semibold text-red-500 hover:underline">Delete</button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}
