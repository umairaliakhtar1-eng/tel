import { useCallback, useEffect, useRef, useState } from 'react';
import { api, uploadFile } from '../api';
import { useAuth } from '../context/AuthContext.jsx';
import Avatar from '../components/Avatar.jsx';

function AgentRowPhoto({ agent, onPhoto }) {
  const ref = useRef(null);
  const [busy, setBusy] = useState(false);
  async function pick(e) {
    const f = e.target.files?.[0];
    if (!f || busy) return;
    setBusy(true);
    try {
      const up = await uploadFile(f);
      await onPhoto(agent.id, up.url);
    } catch (err) {
      console.error('photo upload failed', err.message);
    } finally {
      setBusy(false);
      if (ref.current) ref.current.value = '';
    }
  }
  return (
    <>
      <input ref={ref} type="file" accept="image/*" hidden onChange={pick} />
      <button
        type="button"
        onClick={() => ref.current?.click()}
        disabled={busy}
        title="Set profile picture"
        className="rounded-lg border border-slate-200 px-2 py-1 text-sm text-slate-500 hover:bg-slate-50"
      >
        {busy ? '…' : '📷'}
      </button>
    </>
  );
}

export default function Agents() {
  const { user } = useAuth();
  const isOwner = user?.role === 'owner';
  const [agents, setAgents] = useState([]);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState('agent');
  const [msg, setMsg] = useState(null);
  const [err, setErr] = useState('');
  const [credits, setCredits] = useState([]);
  const [creditTarget, setCreditTarget] = useState('');
  const [creditAmount, setCreditAmount] = useState('100');
  const [creditBusy, setCreditBusy] = useState(false);

  const load = useCallback(async () => {
    const { agents: list } = await api.agents();
    setAgents(Array.isArray(list) ? list : []);
    if (isOwner) {
      try {
        const r = await api.adminCredits();
        const admins = Array.isArray(r.admins) ? r.admins : [];
        setCredits(admins);
        setCreditTarget((prev) => prev || String(admins[0]?.agent_id || ''));
      } catch { /* ignore */ }
    }
  }, [isOwner]);

  useEffect(() => {
    load();
  }, [load]);

  async function create(e) {
    e.preventDefault();
    setErr('');
    try {
      await api.createAgent(name.trim(), email.trim(), password, isOwner ? role : 'agent');
      setMsg(`${role === 'admin' ? 'Admin' : 'Agent'} created: ${email.trim()}`);
      setName('');
      setEmail('');
      setPassword('');
      setRole('agent');
      load();
    } catch (e) {
      setErr(e.message || 'Something went wrong');
    }
  }

  async function remove(id) {
    if (!window.confirm('Delete this agent?')) return;
    try {
      await api.deleteAgent(id);
      setAgents((prev) => prev.filter((a) => a.id !== id));
    } catch (e) {
      setErr(e.message);
    }
  }

  async function updateRole(id, nextRole) {
    setErr('');
    try {
      const { agent } = await api.updateAgent(id, { role: nextRole });
      setAgents((prev) => prev.map((a) => (a.id === agent.id ? agent : a)));
    } catch (e) {
      setErr(e.message);
      load();
    }
  }

  // The owner can delete anyone (except themselves and other owners);
  // admins can delete only agents. Owner accounts can never be deleted.
  const canDelete = (a) =>
    a.id !== user?.id && a.role !== 'owner' && (isOwner || a.role !== 'admin');

  async function updatePhoto(id, photo) {
    const { agent } = await api.updateAgentPhoto(id, photo);
    setAgents((prev) => prev.map((a) => (a.id === agent.id ? agent : a)));
  }

  async function addCredits(e) {
    e.preventDefault();
    if (!creditTarget) return;
    setCreditBusy(true);
    setErr('');
    try {
      await api.adminCreditsAdd({ agent_id: Number(creditTarget), amount: Number(creditAmount) });
      setMsg(`Credits added: ${creditAmount}`);
      await load();
    } catch (e) {
      setErr(e.message || 'Could not add credits');
    } finally {
      setCreditBusy(false);
    }
  }

  return (
    <div className="h-full overflow-y-auto bg-sky-50 p-6">
      <h1 className="bg-gradient-to-br from-brand to-lemon bg-clip-text text-2xl font-bold text-transparent">
        Agents
      </h1>

      <form onSubmit={create} className="mt-4 rounded-xl border border-lemon-soft bg-white p-4 shadow">
        <div className={`grid gap-3 ${isOwner ? 'sm:grid-cols-5' : 'sm:grid-cols-4'}`}>
          <input
            placeholder="Name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
            className="rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-lemon"
          />
          <input
            type="email"
            placeholder="Email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
            className="rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-lemon"
          />
          <input
            type="password"
            placeholder="Password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            className="rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-lemon"
          />
          {isOwner && (
            <select
              value={role}
              onChange={(e) => setRole(e.target.value)}
              title="Role"
              className="rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-700 outline-none focus:border-lemon"
            >
              <option value="agent">Agent</option>
              <option value="admin">Admin</option>
            </select>
          )}
          <button className="rounded-lg bg-gradient-to-br from-brand to-lemon px-4 py-2 text-sm font-semibold text-white hover:brightness-110">
            Create
          </button>
        </div>
        {msg && <p className="mt-2 text-sm text-green-600">{msg}</p>}
        {err && <p className="mt-2 text-sm text-brand">{err}</p>}
      </form>

      {isOwner && (
        <form onSubmit={addCredits} className="mt-4 rounded-xl border border-lemon-soft bg-white p-4 shadow">
          <h2 className="text-sm font-bold text-slate-800">Telegram sending credits (admins)</h2>
          <p className="mt-1 text-xs text-slate-500">Owner unlimited hai. Admin ko jitne credits dein, woh utne hi Telegram bulk messages bhej sakega (1 message = 1 credit).</p>
          <div className="mt-3 grid gap-3 sm:grid-cols-4">
            <select value={creditTarget} onChange={(e) => setCreditTarget(e.target.value)} className="rounded-lg border border-slate-300 px-3 py-2 text-sm">
              <option value="">Select admin...</option>
              {credits.map((c) => <option key={c.agent_id} value={c.agent_id}>{c.name} ({c.balance} left)</option>)}
            </select>
            <input type="number" min="1" max="1000000" value={creditAmount} onChange={(e) => setCreditAmount(e.target.value)} className="rounded-lg border border-slate-300 px-3 py-2 text-sm" placeholder="Credits" />
            <button disabled={creditBusy || !creditTarget} className="rounded-lg bg-gradient-to-br from-brand to-lemon px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">{creditBusy ? 'Adding...' : 'Add credits'}</button>
            <div className="flex items-center text-xs text-slate-500">{credits.length ? credits.map((c) => `${c.name}: ${c.balance}`).join(' · ') : 'No admin accounts yet.'}</div>
          </div>
        </form>
      )}

      <div className="mt-4 overflow-hidden rounded-xl border border-lemon-soft bg-white shadow">
        {agents.map((a) => (
          <div
            key={a.id}
            className="flex items-center justify-between gap-3 border-b border-slate-100 px-4 py-3 last:border-0"
          >
            <div className="flex items-center gap-3">
              <Avatar name={a.name} photo={a.photo} className="h-10 w-10 text-base" />
              <div>
                <p className="text-sm font-semibold text-slate-800">{a.name}</p>
                <p className="text-xs text-slate-500">
                  {a.email}
                  {(a.role === 'admin' || a.role === 'owner') && (
                    <span
                      className={`ml-2 rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${
                        a.role === 'owner' ? 'bg-lemon-soft text-brand' : 'bg-brand-soft text-brand'
                      }`}
                    >
                      {a.role}
                    </span>
                  )}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <AgentRowPhoto agent={a} onPhoto={updatePhoto} />
              {isOwner && a.role !== 'owner' && a.id !== user?.id && (
                <select
                  value={a.role}
                  onChange={(e) => updateRole(a.id, e.target.value)}
                  title="Change role"
                  className="rounded-lg border border-slate-200 px-2 py-1 text-xs text-slate-600 outline-none focus:border-lemon"
                >
                  <option value="agent">Agent</option>
                  <option value="admin">Admin</option>
                </select>
              )}
              {canDelete(a) && (
                <button
                  onClick={() => remove(a.id)}
                  className="rounded-lg px-3 py-1.5 text-sm text-brand hover:bg-brand-soft"
                >
                  Delete
                </button>
              )}
            </div>
          </div>
        ))}
        {!agents.length && <p className="p-4 text-sm text-slate-400">No agents yet.</p>}
      </div>
    </div>
  );
}