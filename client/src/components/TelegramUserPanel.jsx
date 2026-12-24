import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';

export default function TelegramUserPanel() {
  const [accounts, setAccounts] = useState([]);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [apiId, setApiId] = useState('');
  const [apiHash, setApiHash] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [activeId, setActiveId] = useState(null);
  const [loginMode, setLoginMode] = useState('qr'); // qr|otp
  const [phase, setPhase] = useState('idle'); // idle|connecting|qr_waiting|code_sent|password_needed
  const [qrUrl, setQrUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const [resendAt, setResendAt] = useState(0);
  const [resendLeft, setResendLeft] = useState(0);
  const [envApiConfigured, setEnvApiConfigured] = useState(false);

  useEffect(() => {
    const tick = () => setResendLeft(Math.max(0, Math.ceil((resendAt - Date.now()) / 1000)));
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [resendAt]);

  const load = useCallback(async () => {
    try {
      const r = await api.tgUserAccounts();
      const list = r.accounts || [];
      setAccounts(list);
      // If a login is already waiting for QR/OTP/2FA on the server (e.g. after a
      // refresh or server restart), resume that flow instead of starting a new one.
      const isPending = (a) => a.needs_qr || a.needs_code || a.needs_password;
      const pending = list.find((a) => a.id === activeId && isPending(a)) || list.find(isPending);
      if (pending) {
        setActiveId(pending.id);
        if (pending.needs_qr) setLoginMode('qr');
        if (pending.needs_code) setLoginMode('otp');
        setPhase((p) =>
          pending.needs_password
            ? 'password_needed'
            : pending.needs_qr
              ? 'qr_waiting'
              : pending.needs_code
                ? 'code_sent'
                : p
        );
      } else {
        setPhase((p) => (p === 'qr_waiting' || p === 'connecting' ? 'idle' : p));
      }
    } catch {
      // Ignore - backend will return an error for non-owner users.
    }
  }, [activeId]);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    api
      .tgUserConfig()
      .then((r) => setEnvApiConfigured(!!r.env_api_configured))
      .catch(() => {});
  }, []);

  // Poll while waiting for a QR scan / 2FA so token refreshes and login
  // completion show up automatically.
  useEffect(() => {
    if (!['qr_waiting', 'connecting', 'password_needed'].includes(phase)) return;
    const t = setInterval(load, 2500);
    return () => clearInterval(t);
  }, [phase, load]);

  async function startLogin(e) {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.tgUserStartLogin({
        name: name.trim() || undefined,
        phone: phone.trim(),
        api_id: apiId.trim() || undefined,
        api_hash: apiHash.trim() || undefined,
      });
      setActiveId(r.id);
      setPhase('code_sent');
      setMsg({ ok: true, text: r.message || 'OTP bhej diya gaya. Code enter karein.' });
      setResendAt(Date.now() + 60000);
      setCode('');
      setPassword('');
      await load();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    } finally {
      setBusy(false);
    }
  }

  async function startQr(e) {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.tgUserQrStart({
        name: name.trim() || undefined,
        api_id: apiId.trim() || undefined,
        api_hash: apiHash.trim() || undefined,
      });
      setActiveId(r.id);
      setQrUrl(r.qr_data_url || '');
      setPhase('qr_waiting');
      setMsg({ ok: true, text: r.message || 'QR scan karein.' });
      await load();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    } finally {
      setBusy(false);
    }
  }

  async function cancelQr() {
    if (!activeId) return;
    setBusy(true);
    setMsg(null);
    try {
      await api.tgUserQrCancel({ id: activeId });
      setPhase('idle');
      setQrUrl('');
      setMsg({ ok: true, text: 'QR login cancel ho gaya.' });
      await load();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    } finally {
      setBusy(false);
    }
  }

  async function confirmCode(e) {
    e.preventDefault();
    if (!activeId) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.tgUserConfirmCode({ id: activeId, code: code.trim() });
      const acc = r.account || r;
      if (acc.needs_password || acc.phase === 'password_needed') {
        setPhase('password_needed');
        setMsg({ ok: true, text: '2FA password required. Password enter karein.' });
      } else {
        setPhase('idle');
        setCode('');
        setPassword('');
        setPhone('');
        setName('');
        setMsg({ ok: true, text: 'Telegram account login ho gaya.' });
        await load();
      }
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    } finally {
      setBusy(false);
    }
  }

  async function confirmPassword(e) {
    e.preventDefault();
    if (!activeId) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.tgUserConfirmPassword({ id: activeId, password });
      setPassword('');
      if (r?.phase === 'connecting') {
        setPhase('connecting');
        setMsg({ ok: true, text: r.message || '2FA password check ho raha hai...' });
      } else {
        setPhase('idle');
        setCode('');
        setPhone('');
        setName('');
        setMsg({ ok: true, text: 'Telegram account login ho gaya (2FA).' });
      }
      await load();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    } finally {
      setBusy(false);
    }
  }

  async function connect(id) {
    setBusy(true);
    setMsg(null);
    try {
      await api.tgUserConnect(id);
      setMsg({ ok: true, text: 'Connected.' });
      await load();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    } finally {
      setBusy(false);
    }
  }

  async function logout(id) {
    if (!window.confirm('Logout this Telegram account?')) return;
    setBusy(true);
    setMsg(null);
    try {
      await api.tgUserLogout(id);
      setMsg({ ok: true, text: 'Logged out.' });
      await load();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    } finally {
      setBusy(false);
    }
  }

  async function remove(id) {
    if (!window.confirm('Remove this Telegram account?')) return;
    setBusy(true);
    setMsg(null);
    try {
      await api.tgUserDelete(id);
      setMsg({ ok: true, text: 'Removed.' });
      await load();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    } finally {
      setBusy(false);
    }
  }

  async function restoreFromR2() {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.tgUserImportAccounts({ from_r2: true });
      setMsg({ ok: true, text: `R2 backup se ${r.imported} naye + ${r.updated} existing accounts restore hue (${r.auth_imported} sessions).` });
      await load();
    } catch (err) {
      setMsg({ ok: false, text: err.message });
    } finally {
      setBusy(false);
    }
  }

  async function importAccountsFile(e) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBusy(true);
    setMsg(null);
    try {
      const data = JSON.parse(await file.text());
      const r = await api.tgUserImportAccounts(data);
      setMsg({ ok: true, text: `File se ${r.imported} naye + ${r.updated} existing accounts restore hue (${r.auth_imported} sessions).` });
      await load();
    } catch (err) {
      setMsg({ ok: false, text: err.message || 'Import file invalid hai.' });
    } finally {
      setBusy(false);
    }
  }

  const activeAccount = accounts.find((a) => a.id === activeId);
  const displayedQr = qrUrl || activeAccount?.qr_data_url;

  return (
    <div className="mt-6 rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-slate-800">Telegram Personal Accounts (QR / OTP Login)</h2>
          <p className="mt-1 text-xs text-slate-500">
            QR scan karein ya phone + OTP se personal Telegram account login karein. Multiple accounts add ho sakte hain.
            Sab chats aik hi Inbox me aayengi aur har chat par account name show hoga.
          </p>
        </div>
        <button
          onClick={load}
          className="rounded border border-slate-200 px-2 py-1 text-xs text-slate-600 hover:bg-slate-50"
        >
          Refresh
        </button>
      </div>

      {msg && (
        <div
          className={`mt-3 rounded-lg px-3 py-2 text-sm ${
            msg.ok ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-700'
          }`}
        >
          {msg.text}
        </div>
      )}

      <div className="mt-4 inline-flex rounded-lg border border-slate-200 bg-slate-50 p-1">
        {[
          ['qr', 'QR Scan Login'],
          ['otp', 'Phone + OTP Login'],
        ].map(([mode, label]) => (
          <button
            key={mode}
            type="button"
            onClick={() => setLoginMode(mode)}
            className={`rounded-md px-3 py-1.5 text-xs font-semibold ${
              loginMode === mode ? 'bg-white text-slate-800 shadow-sm' : 'text-slate-500 hover:text-slate-700'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      <form
        onSubmit={loginMode === 'qr' ? startQr : startLogin}
        className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2"
      >
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-slate-600">Account name (optional)</span>
          <input
            className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="My Telegram"
          />
        </label>
        {loginMode === 'otp' && (
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-slate-600">Phone number (with country code)</span>
            <input
              className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              placeholder="+923001234567"
              required
            />
          </label>
        )}
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-slate-600">API ID (my.telegram.org)</span>
          <input
            className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm"
            value={apiId}
            onChange={(e) => setApiId(e.target.value)}
            placeholder="123456"
          />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-slate-600">API Hash</span>
          <input
            className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm"
            value={apiHash}
            onChange={(e) => setApiHash(e.target.value)}
            placeholder="abcdef..."
          />
        </label>
        <div className="md:col-span-2 flex flex-wrap items-center gap-2">
          <button
            disabled={busy}
            className="rounded-lg bg-gradient-to-br from-brand to-lemon px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
          >
            {busy ? 'Please wait...' : loginMode === 'qr' ? 'Generate QR Code' : 'Send OTP'}
          </button>
          <span className="text-xs text-slate-500">
            {envApiConfigured
              ? 'Server par TELEGRAM_API_ID / TELEGRAM_API_HASH configured hai — ye fields khali chhor kar login karein.'
              : 'API ID/Hash yahan dal dein (my.telegram.org → API Development Tools), ya server env me TELEGRAM_API_ID / TELEGRAM_API_HASH set karein.'}
          </span>
        </div>
      </form>

      {phase === 'qr_waiting' && (
        <div className="mt-4 flex flex-col items-center gap-2 rounded-xl border border-dashed border-slate-200 bg-slate-50 p-4">
          {displayedQr ? (
            <img
              src={displayedQr}
              alt="Telegram login QR code"
              className="h-64 w-64 rounded-lg bg-white p-2 shadow-sm"
            />
          ) : (
            <div className="flex h-64 w-64 items-center justify-center rounded-lg bg-white text-sm text-slate-400">
              Generating QR...
            </div>
          )}
          <p className="text-center text-xs text-slate-500">
            Telegram app me <b>Settings → Devices → Scan QR / Link a device</b> khol kar ye QR scan karein.
            QR automatic refresh hota hai; scan hone par account khud connected ho jayega.
          </p>
          <button
            type="button"
            disabled={busy}
            onClick={cancelQr}
            className="rounded border border-slate-300 px-3 py-1 text-xs text-slate-600 hover:bg-white disabled:opacity-50"
          >
            Cancel QR Login
          </button>
        </div>
      )}

      {phase === 'code_sent' && (
        <form onSubmit={confirmCode} className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3">
          <div className="text-sm font-medium text-amber-800">OTP code enter karein (Telegram par aaya hoga)</div>
          <div className="mt-2 flex gap-2">
            <input
              className="flex-1 rounded-lg border border-amber-200 px-3 py-2 text-sm"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="12345"
            />
            <button
              disabled={busy}
              className="rounded-lg bg-amber-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
            >
              Confirm Code
            </button>
            <button
              type="button"
              disabled={busy || resendLeft > 0}
              onClick={async () => {
                setBusy(true);
                setMsg(null);
                try {
                  const r = await api.tgUserResendCode({ id: activeId });
                  setMsg({ ok: true, text: r.message || 'OTP dobara bhej diya gaya.' });
                  setResendAt(Date.now() + 60000);
                } catch (err) {
                  setMsg({ ok: false, text: err.message });
                  if (err.status === 429) setResendAt(Date.now() + 60000);
                } finally {
                  setBusy(false);
                }
              }}
              className="rounded-lg border border-amber-300 px-4 py-2 text-sm font-semibold text-amber-800 hover:bg-amber-100 disabled:opacity-50"
            >
              {resendLeft > 0 ? `Resend OTP (${resendLeft}s)` : 'Resend OTP'}
            </button>
          </div>
          <div className="mt-2 text-xs text-amber-700">
            Code Telegram app ke “Telegram Login” chat me ya SMS me aata hai. Thoda wait karein, phir Resend dabayein.
            Agar <b>PHONE_PASSWORD_FLOOD</b> aaye to 5–10 min wait karein aur ek hi dafa code mangayein — baar baar Resend dabane se rest barh jata hai.
          </div>
        </form>
      )}

      {phase === 'password_needed' && (
        <form onSubmit={confirmPassword} className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3">
          <div className="text-sm font-medium text-amber-800">2FA password enter karein</div>
          <div className="mt-2 flex gap-2">
            <input
              type="password"
              className="flex-1 rounded-lg border border-amber-200 px-3 py-2 text-sm"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Telegram 2FA password"
            />
            <button
              disabled={busy}
              className="rounded-lg bg-amber-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
            >
              Confirm Password
            </button>
          </div>
        </form>
      )}

      <div className="mt-5 space-y-2">
        {accounts.length === 0 ? (
          <div className="text-sm text-slate-500">No Telegram personal accounts yet.</div>
        ) : (
          accounts.map((a) => (
            <div key={a.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 px-3 py-2">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="font-medium text-slate-800">{a.name}</span>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                      a.connected
                        ? 'bg-emerald-100 text-emerald-700'
                        : a.needs_code || a.needs_password || a.needs_qr
                          ? 'bg-amber-100 text-amber-700'
                          : 'bg-slate-100 text-slate-600'
                    }`}
                  >
                    {a.connected
                      ? 'Connected'
                      : a.needs_qr
                        ? 'QR waiting'
                        : a.needs_code
                          ? 'OTP needed'
                          : a.needs_password
                            ? '2FA needed'
                            : a.phase || 'Disconnected'}
                  </span>
                </div>
                <div className="text-xs text-slate-500">
                  {a.phone || a.me?.phone || (a.needs_password ? 'Phone dikhega 2FA complete hone ke baad' : 'No phone')}
                  {a.me?.username ? ` · @${a.me.username}` : ''}
                  {a.last_error ? ` · Error: ${a.last_error}` : ''}
                </div>
                {a.needs_password && <AccountTwoFa account={a} onDone={load} />}
              </div>
              <div className="flex items-center gap-2">
                {(a.needs_qr || (a.needs_password && a.login_method === 'qr')) && (
                  <button
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        await api.tgUserQrCancel({ id: a.id });
                        await load();
                      } catch (err) {
                        setMsg({ ok: false, text: err.message });
                      } finally {
                        setBusy(false);
                      }
                    }}
                    className="rounded border border-slate-200 px-2 py-1 text-xs text-slate-600 hover:bg-slate-50"
                  >
                    Cancel
                  </button>
                )}
                {!a.connected && a.has_session && (
                  <button
                    disabled={busy}
                    onClick={() => connect(a.id)}
                    className="rounded border border-slate-200 px-2 py-1 text-xs hover:bg-slate-50"
                  >
                    Connect
                  </button>
                )}
                {a.connected && (
                  <button
                    disabled={busy}
                    onClick={() => logout(a.id)}
                    className="rounded border border-slate-200 px-2 py-1 text-xs hover:bg-slate-50"
                  >
                    Logout
                  </button>
                )}
                <button
                  disabled={busy}
                  onClick={() => remove(a.id)}
                  className="rounded border border-red-200 px-2 py-1 text-xs text-red-600 hover:bg-red-50"
                >
                  Remove
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 p-3">
        <span className="text-xs font-medium text-slate-600">Deploy ke baad inbox accounts wapas laayein:</span>
        <button
          type="button"
          disabled={busy}
          onClick={restoreFromR2}
          className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50"
        >
          Restore from R2 backup
        </button>
        <label className="cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100">
          Import accounts JSON
          <input type="file" accept=".json,application/json" onChange={importAccountsFile} className="hidden" disabled={busy} />
        </label>
      </div>
    </div>
  );
}

// QR scan completes authorization but Telegram still asks for the 2FA password
// on protected accounts. Give each pending account its own inline 2FA form so
// multiple "2FA needed" accounts can be finished independently.
function AccountTwoFa({ account, onDone }) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(e) {
    e.preventDefault();
    if (!value.trim()) return;
    setBusy(true);
    setError('');
    try {
      await api.tgUserConfirmPassword({ id: account.id, password: value });
      setValue('');
      await onDone();
    } catch (err) {
      setError(err.message || '2FA fail ho gayi.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="mt-2 flex flex-wrap items-center gap-2">
      <input
        type="password"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder="Telegram 2FA password"
        className="w-56 rounded-lg border border-amber-300 px-3 py-1.5 text-sm"
      />
      <button
        disabled={busy}
        className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
      >
        {busy ? 'Checking...' : 'Submit 2FA'}
      </button>
      {error && <span className="text-xs text-red-600">{error}</span>}
    </form>
  );
}
