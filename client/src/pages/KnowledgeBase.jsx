import { useCallback, useEffect, useRef, useState } from 'react';
import { api, downloadFaqExport } from '../api';

const TABS = [
  { id: 'questions', label: 'Questions & Answers' },
  { id: 'learn', label: 'Learn from Chats' },
  { id: 'categories', label: 'Categories' },
  { id: 'unanswered', label: 'Human Support Queue' },
  { id: 'settings', label: 'AI Settings' },
  { id: 'import-export', label: 'Import / Export' },
];

const PROVIDERS = [
  {
    id: 'auto',
    label: 'Auto (recommended)',
    hint: 'Uses your key if present, otherwise the free no-key Pollinations model. Falls back to the local matcher if the network fails.',
  },
  {
    id: 'pollinations',
    label: 'Pollinations — free, no API key',
    hint: 'Free public AI endpoint. No signup. May rate-limit at busy times; the local matcher still answers.',
  },
  {
    id: 'groq',
    label: 'Groq — free API key',
    hint: 'Create a free key at console.groq.com. Fast Llama models with a generous free tier.',
  },
  {
    id: 'gemini',
    label: 'Google Gemini — free API key',
    hint: 'Create a free key at aistudio.google.com. Free tier for Gemini Flash models.',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter — free models',
    hint: 'Create a key at openrouter.ai and use a model ending in :free.',
  },
  {
    id: 'none',
    label: 'No LLM — local keyword matcher only',
    hint: 'Zero cost, works offline. Matches paraphrases using the built-in multilingual synonym engine.',
  },
];

function formatDate(ts) {
  if (!ts) return '—';
  return new Date(ts * 1000).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function Badge({ children, tone = 'slate' }) {
  const tones = {
    slate: 'bg-slate-100 text-slate-600',
    green: 'bg-emerald-100 text-emerald-700',
    amber: 'bg-amber-100 text-amber-700',
    red: 'bg-red-100 text-red-700',
    sky: 'bg-sky-100 text-sky-700',
    violet: 'bg-violet-100 text-violet-700',
  };
  return (
    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${tones[tone] || tones.slate}`}>
      {children}
    </span>
  );
}

function Toggle({ checked, onChange, label, disabled }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={onChange}
      className={`relative h-6 w-11 shrink-0 rounded-full transition disabled:opacity-50 ${
        checked ? 'bg-brand' : 'bg-slate-300'
      }`}
    >
      <span
        className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition ${
          checked ? 'left-[1.375rem]' : 'left-0.5'
        }`}
      />
    </button>
  );
}

function Modal({ title, subtitle, onClose, children, wide }) {
  return (
    <div className="fixed inset-0 z-[70] flex items-start justify-center overflow-y-auto bg-slate-900/50 p-4 sm:items-center">
      <div className={`my-6 w-full ${wide ? 'max-w-3xl' : 'max-w-2xl'} rounded-2xl bg-white shadow-2xl`}>
        <div className="flex items-start justify-between gap-4 border-b border-slate-100 px-5 py-4">
          <div>
            <h2 className="text-base font-bold text-slate-800">{title}</h2>
            {subtitle && <p className="mt-0.5 text-xs text-slate-500">{subtitle}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg px-2 py-1 text-lg leading-none text-slate-400 hover:bg-slate-100 hover:text-slate-700"
            aria-label="Close"
          >
            ✕
          </button>
        </div>
        <div className="p-5">{children}</div>
      </div>
    </div>
  );
}

function FaqEditor({ initial, categories, onClose, onSaved, notify }) {
  const editing = Boolean(initial && initial.id);
  const [form, setForm] = useState({
    question: initial?.question || '',
    answer: initial?.answer || '',
    aliases: initial?.aliases || '',
    category_id: initial?.category_id ? String(initial.category_id) : '',
    enabled: initial ? initial.enabled !== false : true,
  });
  const [busy, setBusy] = useState(false);

  const set = (key) => (event) => {
    const value = event.target.type === 'checkbox' ? event.target.checked : event.target.value;
    setForm((current) => ({ ...current, [key]: value }));
  };

  async function save(event) {
    event.preventDefault();
    setBusy(true);
    try {
      const payload = {
        question: form.question.trim(),
        answer: form.answer.trim(),
        aliases: form.aliases.trim(),
        category_id: form.category_id ? Number(form.category_id) : null,
        enabled: form.enabled,
      };
      const result = editing
        ? await api.updateFaq(initial.id, payload)
        : await api.createFaq(payload);
      onSaved(result.faq);
      notify(editing ? 'Question updated' : 'Question added');
    } catch (error) {
      notify(error.message, true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={editing ? 'Edit question & answer' : 'Add a question & answer'}
      subtitle="The AI sends only the saved answer below. It never invents business information."
      onClose={onClose}
      wide
    >
      <form onSubmit={save} className="space-y-4">
        <label className="block">
          <span className="mb-1 block text-xs font-semibold text-slate-600">Customer question *</span>
          <input
            value={form.question}
            onChange={set('question')}
            required
            placeholder="What is your delivery time?"
            className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-brand"
          />
        </label>

        <label className="block">
          <span className="mb-1 block text-xs font-semibold text-slate-600">Approved answer *</span>
          <textarea
            value={form.answer}
            onChange={set('answer')}
            required
            rows={6}
            placeholder="Write the exact approved answer. The AI may translate it faithfully but will not add new facts."
            className="w-full resize-y rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-brand"
          />
        </label>

        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block">
            <span className="mb-1 block text-xs font-semibold text-slate-600">Category</span>
            <select
              value={form.category_id}
              onChange={set('category_id')}
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-brand"
            >
              <option value="">Uncategorized</option>
              {categories.map((category) => (
                <option key={category.id} value={category.id}>
                  {category.name}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-semibold text-slate-600">Status</span>
            <div className="flex h-[38px] items-center gap-3 rounded-lg border border-slate-300 px-3">
              <Toggle
                checked={form.enabled}
                onChange={() => setForm((current) => ({ ...current, enabled: !current.enabled }))}
                label="Enabled"
              />
              <span className="text-sm text-slate-600">{form.enabled ? 'Enabled for AI' : 'Disabled'}</span>
            </div>
          </label>
        </div>

        <label className="block">
          <span className="mb-1 block text-xs font-semibold text-slate-600">
            Aliases — other ways customers ask this (optional)
          </span>
          <textarea
            value={form.aliases}
            onChange={set('aliases')}
            rows={3}
            placeholder="delivery time, how long does shipping take, kitne din mein delivery hoti hai"
            className="w-full resize-y rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-brand"
          />
          <span className="mt-1 block text-[11px] text-slate-400">
            Separate alternative questions or keywords with commas or new lines. This improves matching.
          </span>
        </label>

        <div className="flex items-center justify-end gap-2 border-t border-slate-100 pt-4">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-600 hover:bg-slate-50"
          >
            Cancel
          </button>
          <button
            disabled={busy}
            className="rounded-lg bg-gradient-to-br from-brand to-lemon px-4 py-2 text-sm font-semibold text-white hover:brightness-110 disabled:opacity-50"
          >
            {busy ? 'Saving…' : editing ? 'Save changes' : 'Add question'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function Stats({ stats }) {
  const items = [
    { label: 'Saved questions', value: stats?.total || 0, tone: 'text-slate-800' },
    { label: 'Enabled for AI', value: stats?.enabled || 0, tone: 'text-emerald-600' },
    { label: 'Categories', value: stats?.categories || 0, tone: 'text-sky-600' },
    { label: 'Waiting for human', value: stats?.unanswered || 0, tone: 'text-amber-600' },
  ];
  return (
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      {items.map((item) => (
        <div key={item.label} className="rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm">
          <p className="text-[11px] font-medium uppercase tracking-wide text-slate-400">{item.label}</p>
          <p className={`mt-1 text-2xl font-bold ${item.tone}`}>{item.value}</p>
        </div>
      ))}
    </div>
  );
}

function FaqCard({ faq, onToggle, onEdit, onDelete, busy }) {
  const aliases = String(faq.aliases || '')
    .split(/[,;\n|]+/)
    .map((value) => value.trim())
    .filter(Boolean)
    .slice(0, 8);

  return (
    <div className={`rounded-xl border border-slate-200 bg-white p-4 shadow-sm transition ${faq.enabled ? '' : 'opacity-65'}`}>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={faq.enabled ? 'green' : 'slate'}>{faq.enabled ? 'Enabled' : 'Disabled'}</Badge>
            <Badge tone={faq.category_name ? 'sky' : 'slate'}>{faq.category_name || 'Uncategorized'}</Badge>
          </div>
          <h3 className="mt-2 text-sm font-semibold leading-snug text-slate-800">{faq.question}</h3>
          <p className="mt-1 whitespace-pre-wrap text-sm leading-relaxed text-slate-600">{faq.answer}</p>
          {aliases.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1">
              {aliases.map((alias) => (
                <span key={alias} className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">
                  {alias}
                </span>
              ))}
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Toggle
            checked={faq.enabled}
            onChange={() => onToggle(faq)}
            disabled={busy === faq.id}
            label={`${faq.enabled ? 'Disable' : 'Enable'} ${faq.question}`}
          />
          <button
            type="button"
            onClick={() => onEdit(faq)}
            className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
          >
            Edit
          </button>
          <button
            type="button"
            onClick={() => onDelete(faq)}
            className="rounded-lg px-2.5 py-1.5 text-xs font-medium text-red-500 hover:bg-red-50"
          >
            Delete
          </button>
        </div>
      </div>
    </div>
  );
}

function CategoryManager({ categories, onChanged, notify }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [editingId, setEditingId] = useState(null);
  const [editName, setEditName] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [busy, setBusy] = useState(false);

  async function add(event) {
    event.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    try {
      await api.createFaqCategory({ name: name.trim(), description: description.trim() });
      setName('');
      setDescription('');
      notify('Category added');
      onChanged();
    } catch (error) {
      notify(error.message, true);
    } finally {
      setBusy(false);
    }
  }

  function startEdit(category) {
    setEditingId(category.id);
    setEditName(category.name);
    setEditDescription(category.description || '');
  }

  async function saveEdit(id) {
    setBusy(true);
    try {
      await api.updateFaqCategory(id, { name: editName.trim(), description: editDescription.trim() });
      setEditingId(null);
      notify('Category updated');
      onChanged();
    } catch (error) {
      notify(error.message, true);
    } finally {
      setBusy(false);
    }
  }

  async function remove(category) {
    if (!window.confirm(`Delete category "${category.name}"? Its questions will stay and become Uncategorized.`)) return;
    try {
      await api.deleteFaqCategory(category.id);
      notify('Category deleted');
      onChanged();
    } catch (error) {
      notify(error.message, true);
    }
  }

  return (
    <div className="space-y-4">
      <form onSubmit={add} className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <h2 className="text-sm font-semibold text-slate-800">Add a category</h2>
        <div className="mt-3 grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto]">
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Category name"
            required
            className="rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-brand"
          />
          <input
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="Short description (optional)"
            className="rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-brand"
          />
          <button
            disabled={busy}
            className="rounded-lg bg-gradient-to-br from-brand to-lemon px-4 py-2 text-sm font-semibold text-white hover:brightness-110 disabled:opacity-50"
          >
            Add category
          </button>
        </div>
      </form>

      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
        {!categories.length && <p className="p-4 text-sm text-slate-400">No categories yet.</p>}
        {categories.map((category) => (
          <div key={category.id} className="flex flex-col gap-3 border-b border-slate-100 px-4 py-3 last:border-0 sm:flex-row sm:items-center sm:justify-between">
            {editingId === category.id ? (
              <div className="grid flex-1 gap-2 sm:grid-cols-2">
                <input
                  value={editName}
                  onChange={(event) => setEditName(event.target.value)}
                  className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm outline-none focus:border-brand"
                />
                <input
                  value={editDescription}
                  onChange={(event) => setEditDescription(event.target.value)}
                  placeholder="Description"
                  className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm outline-none focus:border-brand"
                />
              </div>
            ) : (
              <div className="min-w-0">
                <p className="text-sm font-semibold text-slate-800">{category.name}</p>
                <p className="text-xs text-slate-500">{category.description || 'No description'}</p>
              </div>
            )}
            <div className="flex items-center gap-2">
              <Badge tone="sky">{category.faq_count} FAQ</Badge>
              {editingId === category.id ? (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => saveEdit(category.id)}
                    className="rounded-lg bg-brand px-2.5 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
                  >
                    Save
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditingId(null)}
                    className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-600"
                  >
                    Cancel
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => startEdit(category)}
                    className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50"
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    onClick={() => remove(category)}
                    className="rounded-lg px-2.5 py-1.5 text-xs text-red-500 hover:bg-red-50"
                  >
                    Delete
                  </button>
                </>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function UnansweredQueue({ misses, status, onStatus, onAddFaq, onResolve, busy }) {
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        {['open', 'resolved', 'ignored', 'all'].map((value) => (
          <button
            key={value}
            type="button"
            onClick={() => onStatus(value)}
            className={`rounded-lg px-3 py-1.5 text-xs font-semibold capitalize transition ${
              status === value ? 'bg-brand text-white' : 'bg-white text-slate-600 ring-1 ring-slate-200 hover:bg-slate-50'
            }`}
          >
            {value === 'open' ? 'Waiting for human' : value}
          </button>
        ))}
      </div>

      <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
        When the AI has no approved answer, it politely tells the customer that human support will help, marks the chat as
        <strong> Pending</strong>, and adds the question here. A human reply in the Inbox automatically closes the queue item.
      </p>

      <div className="space-y-3">
        {!misses.length && (
          <div className="rounded-xl border border-slate-200 bg-white p-5 text-sm text-slate-400">
            Nothing here. The AI has an approved answer for every question so far.
          </div>
        )}
        {misses.map((miss) => (
          <div key={miss.id} className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={miss.status === 'open' ? 'amber' : miss.status === 'resolved' ? 'green' : 'slate'}>
                    {miss.status}
                  </Badge>
                  <Badge tone="violet">{miss.conversation_channel || miss.channel || 'unknown channel'}</Badge>
                  <span className="text-[11px] text-slate-400">{formatDate(miss.created_at)}</span>
                </div>
                <p className="mt-2 whitespace-pre-wrap text-sm font-medium text-slate-800">{miss.question}</p>
                <p className="mt-1 text-xs text-slate-500">
                  Customer: {miss.conversation_contact_name || miss.customer_name || 'Unknown'}
                  {miss.conversation_id ? ` · Chat #${miss.conversation_id}` : ''}
                  {miss.faq_question ? ` · Added as FAQ: ${miss.faq_question}` : ''}
                </p>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {miss.status === 'open' && (
                  <>
                    <button
                      type="button"
                      onClick={() => onAddFaq(miss)}
                      className="rounded-lg bg-brand px-3 py-1.5 text-xs font-semibold text-white hover:brightness-110"
                    >
                      Add as FAQ
                    </button>
                    <button
                      type="button"
                      disabled={busy === miss.id}
                      onClick={() => onResolve(miss, 'resolved')}
                      className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                    >
                      Mark resolved
                    </button>
                    <button
                      type="button"
                      disabled={busy === miss.id}
                      onClick={() => onResolve(miss, 'ignored')}
                      className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-500 hover:bg-slate-50 disabled:opacity-50"
                    >
                      Ignore
                    </button>
                  </>
                )}
                {miss.status !== 'open' && (
                  <button
                    type="button"
                    disabled={busy === miss.id}
                    onClick={() => onResolve(miss, 'open')}
                    className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                  >
                    Reopen
                  </button>
                )}
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function CandidateEditor({ candidate, categories, onClose, onReviewed, notify }) {
  const [form, setForm] = useState({
    question: candidate.question || '',
    answer: candidate.answer || '',
    aliases: candidate.aliases || '',
    category_id: '',
    enabled: true,
  });
  const [busy, setBusy] = useState(false);

  const set = (key) => (event) => {
    const value = event.target.type === 'checkbox' ? event.target.checked : event.target.value;
    setForm((current) => ({ ...current, [key]: value }));
  };

  async function submit(action) {
    setBusy(true);
    try {
      const response = await api.reviewFaqCandidate(candidate.id, {
        action,
        question: form.question,
        answer: form.answer,
        aliases: form.aliases,
        category_id: form.category_id,
        enabled: form.enabled,
      });
      if (action === 'approve') {
        notify(
          response.linked
            ? 'This question already exists — suggestion linked to the saved FAQ'
            : 'Approved and added to the AI knowledge base'
        );
      } else {
        notify('Suggestion rejected');
      }
      onReviewed();
    } catch (error) {
      notify(error.message, true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Review suggestion from old chats"
      subtitle="Edit if needed, then approve it to make it a live AI answer."
      onClose={onClose}
      wide
    >
      <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); submit('approve'); }}>
        {candidate.has_pii && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
            This suggestion may contain a phone number, email, ID number or other personal info. Remove it unless it is
            an official business contact detail.
          </div>
        )}

        <label className="block">
          <span className="mb-1 block text-xs font-semibold text-slate-600">Customer question *</span>
          <input
            value={form.question}
            onChange={set('question')}
            required
            className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-brand"
          />
        </label>

        <label className="block">
          <span className="mb-1 block text-xs font-semibold text-slate-600">Approved answer *</span>
          <textarea
            value={form.answer}
            onChange={set('answer')}
            required
            rows={6}
            className="w-full resize-y rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-brand"
          />
        </label>

        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block">
            <span className="mb-1 block text-xs font-semibold text-slate-600">Category</span>
            <select
              value={form.category_id}
              onChange={set('category_id')}
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-brand"
            >
              <option value="">Uncategorized</option>
              {categories.map((category) => (
                <option key={category.id} value={category.id}>
                  {category.name}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-semibold text-slate-600">Status</span>
            <div className="flex h-[38px] items-center gap-3 rounded-lg border border-slate-300 px-3">
              <Toggle
                checked={form.enabled}
                onChange={() => setForm((current) => ({ ...current, enabled: !current.enabled }))}
                label="Enabled"
              />
              <span className="text-sm text-slate-600">{form.enabled ? 'Enabled for AI' : 'Disabled'}</span>
            </div>
          </label>
        </div>

        <label className="block">
          <span className="mb-1 block text-xs font-semibold text-slate-600">
            Aliases — other ways customers ask this (optional)
          </span>
          <textarea
            value={form.aliases}
            onChange={set('aliases')}
            rows={3}
            className="w-full resize-y rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-brand"
          />
          <span className="mt-1 block text-[11px] text-slate-400">
            These came from other customer phrasings in your old chats. Separate them with commas or new lines.
          </span>
        </label>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-slate-100 pt-4">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-600 hover:bg-slate-50"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => submit('reject')}
            className="rounded-lg border border-red-200 px-4 py-2 text-sm font-semibold text-red-600 hover:bg-red-50 disabled:opacity-50"
          >
            Reject
          </button>
          <button
            disabled={busy}
            className="rounded-lg bg-gradient-to-br from-brand to-lemon px-4 py-2 text-sm font-semibold text-white hover:brightness-110 disabled:opacity-50"
          >
            {busy ? 'Saving…' : 'Approve & add to KB'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function LearnFromChats({ categories, notify, onApproved }) {
  const [status, setStatus] = useState('pending');
  const [candidates, setCandidates] = useState([]);
  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [scanResult, setScanResult] = useState(null);
  const [busy, setBusy] = useState(null);
  const [editor, setEditor] = useState(null);

  const load = useCallback(async () => {
    try {
      const response = await api.faqCandidates({ status });
      setCandidates(response.candidates || []);
      setStats(response.stats || null);
    } catch (error) {
      notify(error.message, true);
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  useEffect(() => {
    load();
  }, [load]);

  async function scan() {
    setScanning(true);
    setScanResult(null);
    try {
      const result = await api.scanFaqCandidates();
      setScanResult(result);
      notify(`Scan complete: ${result.created} new, ${result.updated} updated suggestion(s)`);
      await load();
    } catch (error) {
      notify(error.message, true);
    } finally {
      setScanning(false);
    }
  }

  async function review(candidate, action) {
    setBusy(candidate.id);
    try {
      const response = await api.reviewFaqCandidate(candidate.id, { action });
      if (action === 'approve') {
        notify(response.linked ? 'Question already exists — suggestion linked' : 'Approved and added to the AI knowledge base');
      } else {
        notify('Suggestion rejected');
      }
      await load();
      onApproved();
    } catch (error) {
      notify(error.message, true);
    } finally {
      setBusy(null);
    }
  }

  async function remove(candidate) {
    setBusy(candidate.id);
    try {
      await api.deleteFaqCandidate(candidate.id);
      await load();
    } catch (error) {
      notify(error.message, true);
    } finally {
      setBusy(null);
    }
  }

  async function afterReviewed() {
    setEditor(null);
    await load();
    onApproved();
  }

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="max-w-2xl">
            <h2 className="text-sm font-semibold text-slate-800">Learn from old chats</h2>
            <p className="mt-1 text-xs text-slate-500">
              Scans past conversations and pairs each customer question with the human agent reply that followed it.
              AI replies, internal notes, deleted messages and greetings are ignored. Nothing goes live until you
              approve it — so an outdated price from an old chat can never become an AI answer by itself.
            </p>
          </div>
          <button
            type="button"
            onClick={scan}
            disabled={scanning}
            className="rounded-lg bg-gradient-to-br from-brand to-lemon px-4 py-2 text-sm font-semibold text-white hover:brightness-110 disabled:opacity-60"
          >
            {scanning ? 'Scanning chats…' : 'Scan old chats'}
          </button>
        </div>

        {scanResult && (
          <div className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
            Read {scanResult.scannedMessages} messages · {scanResult.scannedPairs} question/reply pairs ·{' '}
            {scanResult.created} new · {scanResult.updated} updated · {scanResult.skippedExisting} already in KB ·{' '}
            {scanResult.skippedNoise} ignored
          </div>
        )}

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Badge tone="amber">{stats?.pending || 0} pending</Badge>
          <Badge tone="green">{stats?.approved || 0} approved</Badge>
          <Badge tone="red">{stats?.rejected || 0} rejected</Badge>
          <select
            value={status}
            onChange={(event) => setStatus(event.target.value)}
            className="ml-auto rounded-lg border border-slate-300 px-3 py-1.5 text-sm text-slate-700 outline-none focus:border-brand"
          >
            <option value="pending">Pending review</option>
            <option value="approved">Approved</option>
            <option value="rejected">Rejected</option>
            <option value="all">All suggestions</option>
          </select>
        </div>
      </div>

      {loading && <p className="p-4 text-sm text-slate-400">Loading suggestions…</p>}

      {!loading && !candidates.length && (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-6 text-center text-sm text-slate-500">
          {status === 'pending' ? (
            <>
              No suggestions yet. Click <span className="font-semibold">Scan old chats</span> to read past
              conversations. If your live database has no old chats yet, this list will stay empty.
            </>
          ) : (
            <>Nothing in this list.</>
          )}
        </div>
      )}

      {candidates.map((candidate) => {
        const aliases = String(candidate.aliases || '')
          .split(/[,;\n|]+/)
          .map((part) => part.trim())
          .filter(Boolean);
        return (
          <div key={candidate.id} className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <p className="min-w-0 flex-1 text-sm font-semibold text-slate-800">{candidate.question}</p>
              <div className="flex flex-wrap items-center gap-1">
                <Badge tone="sky">{candidate.sample_count}× seen</Badge>
                {candidate.channel && <Badge>{candidate.channel}</Badge>}
                {candidate.has_pii && <Badge tone="red">Personal info — review</Badge>}
                <Badge tone={candidate.status === 'approved' ? 'green' : candidate.status === 'rejected' ? 'red' : 'amber'}>
                  {candidate.status}
                </Badge>
              </div>
            </div>

            <p className="mt-2 whitespace-pre-wrap break-words rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-700">
              {candidate.answer}
            </p>

            {aliases.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1">
                {aliases.slice(0, 12).map((alias) => (
                  <span key={alias} className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">
                    {alias}
                  </span>
                ))}
              </div>
            )}

            {candidate.status === 'approved' && candidate.faq_question && (
              <p className="mt-2 text-xs text-emerald-700">Linked to saved FAQ: {candidate.faq_question}</p>
            )}

            <div className="mt-3 flex flex-wrap gap-2">
              {candidate.status === 'pending' ? (
                <>
                  <button
                    type="button"
                    disabled={busy === candidate.id}
                    onClick={() => review(candidate, 'approve')}
                    className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                  >
                    Approve & add
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditor(candidate)}
                    className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
                  >
                    Edit & review
                  </button>
                  <button
                    type="button"
                    disabled={busy === candidate.id}
                    onClick={() => review(candidate, 'reject')}
                    className="rounded-lg border border-red-200 px-3 py-1.5 text-xs font-medium text-red-600 hover:bg-red-50 disabled:opacity-50"
                  >
                    Reject
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={busy === candidate.id}
                  onClick={() => remove(candidate)}
                  className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-500 hover:bg-slate-50 disabled:opacity-50"
                >
                  Remove from list
                </button>
              )}
            </div>
          </div>
        );
      })}

      {editor && (
        <CandidateEditor
          candidate={editor}
          categories={categories}
          onClose={() => setEditor(null)}
          onReviewed={afterReviewed}
          notify={notify}
        />
      )}
    </div>
  );
}

function AiSettings({ settings, onSaved, notify }) {
  const [form, setForm] = useState(null);
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [testMessage, setTestMessage] = useState('');
  const [testBusy, setTestBusy] = useState(false);
  const [testResult, setTestResult] = useState(null);

  useEffect(() => {
    if (!settings) return;
    setForm({
      autoReply: !!settings.autoReply,
      provider: settings.provider || 'auto',
      model: settings.model || '',
      fallbackMessage: settings.fallbackMessage || '',
      greetingMessage: settings.greetingMessage || '',
      confidence: Number(settings.confidence) || 0.5,
      channels: Array.isArray(settings.channels) ? settings.channels : ['facebook', 'instagram', 'telegram', 'whatsapp'],
    });
  }, [settings]);

  if (!form) {
    return <div className="rounded-xl border border-slate-200 bg-white p-5 text-sm text-slate-400">Loading AI settings…</div>;
  }

  const set = (key) => (event) => {
    const value = event.target.type === 'checkbox' ? event.target.checked : event.target.value;
    setForm((current) => ({ ...current, [key]: value }));
  };

  function toggleChannel(channel) {
    setForm((current) => {
      const has = current.channels.includes(channel);
      const channels = has ? current.channels.filter((value) => value !== channel) : [...current.channels, channel];
      return { ...current, channels: channels.length ? channels : current.channels };
    });
  }

  async function save(event) {
    event.preventDefault();
    setBusy(true);
    try {
      const payload = {
        ...form,
        confidence: Number(form.confidence),
        apiKey: apiKey.trim() || undefined,
      };
      const result = await api.saveAiSettings(payload);
      setApiKey('');
      onSaved(result.settings);
      notify('AI settings saved — live immediately');
    } catch (error) {
      notify(error.message, true);
    } finally {
      setBusy(false);
    }
  }

  async function clearKey() {
    if (!window.confirm('Remove the saved AI API key? The free no-key / local matcher will still work.')) return;
    setBusy(true);
    try {
      const result = await api.saveAiSettings({ clearKey: true });
      onSaved(result.settings);
      notify('AI API key removed');
    } catch (error) {
      notify(error.message, true);
    } finally {
      setBusy(false);
    }
  }

  async function runTest(event) {
    event.preventDefault();
    if (!testMessage.trim()) return;
    setTestBusy(true);
    setTestResult(null);
    try {
      const result = await api.testAi(testMessage.trim());
      setTestResult(result);
    } catch (error) {
      notify(error.message, true);
    } finally {
      setTestBusy(false);
    }
  }

  const provider = PROVIDERS.find((item) => item.id === form.provider) || PROVIDERS[0];

  return (
    <div className="grid gap-4 xl:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
      <form onSubmit={save} className="space-y-4">
        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-800">Automatic AI replies</h2>
              <p className="mt-0.5 text-xs text-slate-500">Answer customers automatically on the selected channels.</p>
            </div>
            <Toggle
              checked={form.autoReply}
              onChange={() => setForm((current) => ({ ...current, autoReply: !current.autoReply }))}
              label="Automatic AI replies"
            />
          </div>

          <div className="mt-4 grid gap-2 sm:grid-cols-2">
            {[
              ['facebook', 'Facebook Messenger'],
              ['instagram', 'Instagram DM'],
              ['telegram', 'Telegram Bot'],
              ['whatsapp', 'WhatsApp'],
            ].map(([id, label]) => (
              <label key={id} className="flex items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-600">
                <input
                  type="checkbox"
                  checked={form.channels.includes(id)}
                  onChange={() => toggleChannel(id)}
                  className="h-4 w-4 accent-sky-600"
                />
                {label}
              </label>
            ))}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <h2 className="text-sm font-semibold text-slate-800">AI provider</h2>
          <div className="mt-3 space-y-3">
            <label className="block">
              <span className="mb-1 block text-xs font-semibold text-slate-600">Provider</span>
              <select
                value={form.provider}
                onChange={set('provider')}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-brand"
              >
                {PROVIDERS.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
              <span className="mt-1 block text-[11px] text-slate-400">{provider.hint}</span>
            </label>

            <label className="block">
              <span className="mb-1 flex items-center justify-between gap-2 text-xs font-semibold text-slate-600">
                <span>Model (optional)</span>
                <span className="font-normal text-slate-400">Leave blank for the default</span>
              </span>
              <input
                value={form.model}
                onChange={set('model')}
                placeholder="e.g. llama-3.3-70b-versatile"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm outline-none focus:border-brand"
              />
            </label>

            <label className="block">
              <span className="mb-1 flex items-center justify-between gap-2 text-xs font-semibold text-slate-600">
                <span>API key</span>
                <span className="font-normal text-slate-400">
                  {settings?.hasKey ? `Saved (${settings.keyMasked || '••••'})` : 'No key saved'}
                </span>
              </span>
              <input
                type="password"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                placeholder={settings?.hasKey ? 'Leave blank to keep the saved key' : 'Paste a free API key (not needed for Pollinations)'}
                autoComplete="off"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm outline-none focus:border-brand"
              />
              <span className="mt-1 flex items-center gap-2 text-[11px] text-slate-400">
                Stored encrypted in the database.
                {settings?.hasKey && (
                  <button type="button" onClick={clearKey} className="font-medium text-red-500 hover:underline">
                    Remove key
                  </button>
                )}
              </span>
            </label>
          </div>

          <div className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
            <strong>Current status:</strong> {settings?.provider_status || '—'}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <h2 className="text-sm font-semibold text-slate-800">Matching & safety</h2>
          <div className="mt-3 space-y-4">
            <label className="block">
              <span className="mb-1 flex items-center justify-between gap-2 text-xs font-semibold text-slate-600">
                <span>Minimum match confidence</span>
                <span className="font-mono text-brand">{Number(form.confidence).toFixed(2)}</span>
              </span>
              <input
                type="range"
                min="0.15"
                max="0.9"
                step="0.01"
                value={form.confidence}
                onChange={set('confidence')}
                className="w-full accent-sky-600"
              />
              <span className="mt-1 block text-[11px] text-slate-400">
                Higher = stricter (fewer answers, more human handoffs). Lower = more matches.
              </span>
            </label>

            <label className="block">
              <span className="mb-1 block text-xs font-semibold text-slate-600">No-answer message</span>
              <textarea
                value={form.fallbackMessage}
                onChange={set('fallbackMessage')}
                rows={4}
                className="w-full resize-y rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-brand"
              />
              <span className="mt-1 block text-[11px] text-slate-400">
                Sent only when no approved FAQ matches. The chat is also moved to the human support queue.
              </span>
            </label>

            <label className="block">
              <span className="mb-1 block text-xs font-semibold text-slate-600">Greeting message</span>
              <textarea
                value={form.greetingMessage}
                onChange={set('greetingMessage')}
                rows={2}
                className="w-full resize-y rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-brand"
              />
            </label>
          </div>
        </div>

        <button
          disabled={busy}
          className="rounded-lg bg-gradient-to-br from-brand to-lemon px-5 py-2.5 text-sm font-semibold text-white hover:brightness-110 disabled:opacity-50"
        >
          {busy ? 'Saving…' : 'Save AI settings'}
        </button>
      </form>

      <div className="space-y-4">
        <form onSubmit={runTest} className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <h2 className="text-sm font-semibold text-slate-800">Test the AI</h2>
          <p className="mt-0.5 text-xs text-slate-500">Runs the real matcher. Nothing is sent to a customer.</p>
          <textarea
            value={testMessage}
            onChange={(event) => setTestMessage(event.target.value)}
            rows={3}
            placeholder="e.g. kitne din mein delivery hoti hai?"
            className="mt-3 w-full resize-y rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-brand"
          />
          <button
            disabled={testBusy || !testMessage.trim()}
            className="mt-3 rounded-lg border border-brand px-4 py-2 text-sm font-semibold text-brand hover:bg-brand-soft disabled:opacity-50"
          >
            {testBusy ? 'Testing…' : 'Run test'}
          </button>

          {testResult && (
            <div className="mt-4 space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={testResult.matched ? 'green' : 'amber'}>
                  {testResult.matched ? 'FAQ matched' : 'Human support fallback'}
                </Badge>
                <Badge tone="sky">provider: {testResult.provider}</Badge>
                <Badge tone="slate">mode: {testResult.mode}</Badge>
                <Badge tone="violet">confidence: {Number(testResult.confidence || 0).toFixed(2)}</Badge>
              </div>
              {testResult.faq && (
                <p className="text-xs text-slate-500">
                  Matched FAQ #{testResult.faq.id}: <strong>{testResult.faq.question}</strong>
                </p>
              )}
              {testResult.error && (
                <p className="rounded bg-amber-100 px-2 py-1 text-[11px] text-amber-800">
                  LLM unavailable, local matcher used: {testResult.error}
                </p>
              )}
              <p className="whitespace-pre-wrap rounded-lg bg-white p-3 text-slate-700">
                {testResult.matched ? testResult.reply : testResult.fallback_message}
              </p>
            </div>
          )}
        </form>

        <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-xs leading-relaxed text-emerald-900">
          <h2 className="text-sm font-semibold">Free AI options</h2>
          <ul className="mt-2 list-disc space-y-1 pl-4">
            <li><strong>No key:</strong> the built-in multilingual matcher always works offline and costs nothing.</li>
            <li><strong>No key + internet:</strong> Pollinations is tried for paraphrase matching and translation.</li>
            <li><strong>Free key:</strong> Groq or Google Gemini free tiers are fast and reliable.</li>
            <li>The AI only returns a saved FAQ answer. If none matches, it hands the chat to a human.</li>
          </ul>
        </div>
      </div>
    </div>
  );
}

function ImportExport({ onImported, notify }) {
  const [format, setFormat] = useState('auto');
  const [data, setData] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const fileRef = useRef(null);

  async function exportFile(kind) {
    try {
      await downloadFaqExport(kind);
      notify(`Exported ${kind.toUpperCase()}`);
    } catch (error) {
      notify(error.message, true);
    }
  }

  function pickFile(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      setData(String(reader.result || ''));
      setFormat(file.name.toLowerCase().endsWith('.json') ? 'json' : 'csv');
      setResult(null);
    };
    reader.readAsText(file);
    event.target.value = '';
  }

  async function runImport(event) {
    event.preventDefault();
    if (!data.trim()) return;
    setBusy(true);
    setResult(null);
    try {
      const response = await api.importFaqs({ data, format });
      setResult(response);
      notify(`Import complete: ${response.imported} added, ${response.updated} updated`);
      onImported();
    } catch (error) {
      notify(error.message, true);
    } finally {
      setBusy(false);
    }
  }

  function loadSample() {
    setFormat('csv');
    setData(
      'question,answer,category,aliases,enabled\n' +
        '"What are your delivery charges?","Delivery charges are Rs 200 inside the city.","Delivery","delivery fee, shi"+"pping cost, kitne delivery charges",true\n' +
        '"What is your delivery time?","Orders are delivered in 2-3 working days.","Delivery","how long is delivery, kitne din",true\n'
    );
    setResult(null);
  }

  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <h2 className="text-sm font-semibold text-slate-800">Export FAQs</h2>
        <p className="mt-1 text-xs text-slate-500">
          Download the real database contents. JSON can be re-imported later; CSV also works in a spreadsheet.
        </p>
        <div className="mt-4 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => exportFile('json')}
            className="rounded-lg bg-gradient-to-br from-brand to-lemon px-4 py-2 text-sm font-semibold text-white hover:brightness-110"
          >
            Export JSON
          </button>
          <button
            type="button"
            onClick={() => exportFile('csv')}
            className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-600 hover:bg-slate-50"
          >
            Export CSV
          </button>
        </div>

        <div className="mt-5 rounded-lg bg-slate-50 p-3 text-xs text-slate-500">
          <p className="font-semibold text-slate-700">Import format</p>
          <p className="mt-1">CSV columns: question, answer, category, aliases, enabled</p>
          <p className="mt-1">JSON: an array of the same fields, or <code>{'{ "faqs": [...] }'}</code>.</p>
          <p className="mt-1">Import is merge-safe: an existing identical question is updated, not duplicated.</p>
        </div>
      </div>

      <form onSubmit={runImport} className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-slate-800">Import FAQs</h2>
          <div className="flex items-center gap-2">
            <button type="button" onClick={loadSample} className="text-xs font-medium text-brand hover:underline">
              Load sample
            </button>
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              className="rounded-lg border border-slate-200 px-2.5 py-1 text-xs text-slate-600 hover:bg-slate-50"
            >
              Choose file
            </button>
            <input ref={fileRef} type="file" accept=".json,.csv,text/csv,application/json" hidden onChange={pickFile} />
          </div>
        </div>

        <div className="mt-3 flex items-center gap-2">
          <label className="text-xs font-semibold text-slate-600">Format</label>
          <select
            value={format}
            onChange={(event) => setFormat(event.target.value)}
            className="rounded-lg border border-slate-300 px-2 py-1.5 text-xs outline-none focus:border-brand"
          >
            <option value="auto">Auto-detect</option>
            <option value="json">JSON</option>
            <option value="csv">CSV</option>
          </select>
        </div>

        <textarea
          value={data}
          onChange={(event) => setData(event.target.value)}
          rows={12}
          placeholder="Paste JSON or CSV here, or choose a file above."
          className="mt-3 w-full resize-y rounded-lg border border-slate-300 px-3 py-2 font-mono text-xs outline-none focus:border-brand"
        />

        <button
          disabled={busy || !data.trim()}
          className="mt-3 rounded-lg bg-gradient-to-br from-brand to-lemon px-4 py-2 text-sm font-semibold text-white hover:brightness-110 disabled:opacity-50"
        >
          {busy ? 'Importing…' : 'Import FAQs'}
        </button>

        {result && (
          <div className="mt-4 space-y-1 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-600">
            <p><strong>{result.imported}</strong> added · <strong>{result.updated}</strong> updated · <strong>{result.skipped}</strong> skipped</p>
            {result.errors?.length > 0 && (
              <ul className="list-disc pl-4 text-amber-700">
                {result.errors.map((error) => <li key={error}>{error}</li>)}
              </ul>
            )}
          </div>
        )}
      </form>
    </div>
  );
}

export default function KnowledgeBase() {
  const [tab, setTab] = useState('questions');
  const [faqs, setFaqs] = useState([]);
  const [categories, setCategories] = useState([]);
  const [stats, setStats] = useState(null);
  const [misses, setMisses] = useState([]);
  const [missStatus, setMissStatus] = useState('open');
  const [settings, setSettings] = useState(null);
  const [q, setQ] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [enabledFilter, setEnabledFilter] = useState('all');
  const [loading, setLoading] = useState(true);
  const [toast, setToast] = useState(null);
  const [editor, setEditor] = useState(null);
  const [busy, setBusy] = useState(null);

  function notify(text, bad = false) {
    setToast({ text, bad });
    if (!bad) {
      window.clearTimeout(notify.timer);
      notify.timer = window.setTimeout(() => setToast(null), 4000);
    }
  }

  const loadFaqs = useCallback(async () => {
    try {
      const response = await api.faqs({ q, category: categoryFilter, enabled: enabledFilter });
      setFaqs(response.faqs || []);
      setCategories(response.categories || []);
      setStats(response.stats || null);
    } catch (error) {
      notify(error.message, true);
    } finally {
      setLoading(false);
    }
  }, [q, categoryFilter, enabledFilter]);

  const loadMisses = useCallback(async () => {
    try {
      const response = await api.faqMisses({ status: missStatus });
      setMisses(response.misses || []);
      if (response.stats) setStats(response.stats);
    } catch (error) {
      notify(error.message, true);
    }
  }, [missStatus]);

  const loadSettings = useCallback(async () => {
    try {
      const response = await api.aiSettings();
      setSettings(response.settings);
      if (response.stats) setStats(response.stats);
    } catch (error) {
      notify(error.message, true);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(loadFaqs, q ? 250 : 0);
    return () => window.clearTimeout(timer);
  }, [loadFaqs, q]);

  useEffect(() => {
    loadMisses();
  }, [loadMisses]);

  // While the queue tab is open, pick up new AI handoffs automatically.
  useEffect(() => {
    if (tab !== 'unanswered') return undefined;
    const timer = window.setInterval(loadMisses, 15000);
    return () => window.clearInterval(timer);
  }, [tab, loadMisses]);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  async function toggleFaq(faq) {
    setBusy(faq.id);
    try {
      await api.updateFaq(faq.id, { enabled: !faq.enabled });
      await loadFaqs();
      notify(faq.enabled ? 'FAQ disabled for AI' : 'FAQ enabled for AI');
    } catch (error) {
      notify(error.message, true);
    } finally {
      setBusy(null);
    }
  }

  async function deleteFaq(faq) {
    if (!window.confirm(`Delete this question and answer?\n\n${faq.question}`)) return;
    setBusy(faq.id);
    try {
      await api.deleteFaq(faq.id);
      await loadFaqs();
      notify('Question deleted');
    } catch (error) {
      notify(error.message, true);
    } finally {
      setBusy(null);
    }
  }

  function openAddFaq() {
    setEditor({ faq: null });
  }

  function openFromMiss(miss) {
    setEditor({ faq: { question: miss.question, answer: '', aliases: '', enabled: true }, missId: miss.id });
  }

  async function onFaqSaved(faq) {
    const missId = editor?.missId;
    setEditor(null);
    if (missId && faq?.id) {
      try {
        await api.updateFaqMiss(missId, { status: 'resolved', faq_id: faq.id });
      } catch (error) {
        notify(error.message, true);
      }
    }
    await Promise.all([loadFaqs(), loadMisses()]);
  }

  async function resolveMiss(miss, status) {
    setBusy(miss.id);
    try {
      await api.updateFaqMiss(miss.id, { status });
      await loadMisses();
      notify(status === 'open' ? 'Queue item reopened' : `Queue item marked ${status}`);
    } catch (error) {
      notify(error.message, true);
    } finally {
      setBusy(null);
    }
  }

  async function onSettingsSaved(next) {
    setSettings(next);
  }

  return (
    <div className="h-full overflow-y-auto bg-cloud p-4 sm:p-6">
      <div className="mx-auto max-w-6xl">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="bg-gradient-to-br from-brand to-lemon bg-clip-text text-2xl font-bold text-transparent">
              AI Knowledge Base
            </h1>
            <p className="mt-1 max-w-2xl text-sm text-slate-500">
              The AI receptionist answers only from these approved questions and answers. Changes are stored in the real
              database and go live immediately across Facebook, Instagram, Telegram and WhatsApp.
            </p>
          </div>
          <button
            type="button"
            onClick={openAddFaq}
            className="rounded-lg bg-gradient-to-br from-brand to-lemon px-4 py-2 text-sm font-semibold text-white hover:brightness-110"
          >
            + Add question
          </button>
        </div>

        {toast && (
          <div
            className={`mt-4 rounded-lg px-3 py-2 text-sm ${
              toast.bad ? 'bg-red-50 text-red-700' : 'bg-emerald-50 text-emerald-700'
            }`}
          >
            {toast.text}
          </div>
        )}

        <div className="mt-5">
          <Stats stats={stats} />
        </div>

        <div className="mt-5 flex gap-1 overflow-x-auto rounded-xl border border-slate-200 bg-white p-1 shadow-sm">
          {TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`whitespace-nowrap rounded-lg px-3 py-2 text-xs font-semibold transition sm:text-sm ${
                tab === item.id ? 'bg-brand text-white shadow-sm' : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              {item.label}
              {item.id === 'unanswered' && stats?.unanswered > 0 && (
                <span className={`ml-2 rounded-full px-1.5 py-0.5 text-[10px] ${tab === item.id ? 'bg-white/20' : 'bg-amber-100 text-amber-700'}`}>
                  {stats.unanswered}
                </span>
              )}
              {item.id === 'learn' && stats?.suggestions > 0 && (
                <span className={`ml-2 rounded-full px-1.5 py-0.5 text-[10px] ${tab === item.id ? 'bg-white/20' : 'bg-violet-100 text-violet-700'}`}>
                  {stats.suggestions}
                </span>
              )}
            </button>
          ))}
        </div>

        <div className="mt-4">
          {tab === 'questions' && (
            <div className="space-y-4">
              <div className="rounded-xl border border-slate-200 bg-white p-3 shadow-sm">
                <div className="grid gap-2 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_auto]">
                  <div className="relative">
                    <input
                      value={q}
                      onChange={(event) => setQ(event.target.value)}
                      placeholder="Search saved questions, answers or keywords…"
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 pr-8 text-sm outline-none focus:border-brand"
                    />
                    {q && (
                      <button
                        type="button"
                        onClick={() => setQ('')}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
                        aria-label="Clear search"
                      >
                        ✕
                      </button>
                    )}
                  </div>
                  <select
                    value={categoryFilter}
                    onChange={(event) => setCategoryFilter(event.target.value)}
                    className="rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-700 outline-none focus:border-brand"
                  >
                    <option value="all">All categories</option>
                    <option value="none">Uncategorized</option>
                    {categories.map((category) => (
                      <option key={category.id} value={category.id}>
                        {category.name}
                      </option>
                    ))}
                  </select>
                  <select
                    value={enabledFilter}
                    onChange={(event) => setEnabledFilter(event.target.value)}
                    className="rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-700 outline-none focus:border-brand"
                  >
                    <option value="all">Enabled + disabled</option>
                    <option value="true">Enabled only</option>
                    <option value="false">Disabled only</option>
                  </select>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => downloadFaqExport('json').then(() => notify('Exported JSON')).catch((error) => notify(error.message, true))}
                      className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50"
                    >
                      Export
                    </button>
                    <button
                      type="button"
                      onClick={() => setTab('import-export')}
                      className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50"
                    >
                      Import
                    </button>
                  </div>
                </div>
              </div>

              {loading && <p className="text-sm text-slate-400">Loading knowledge base…</p>}
              {!loading && !faqs.length && (
                <div className="rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center">
                  <p className="text-sm font-semibold text-slate-700">No questions found</p>
                  <p className="mt-1 text-sm text-slate-500">
                    Add your first question and answer. The AI will start using it immediately.
                  </p>
                  <button
                    type="button"
                    onClick={openAddFaq}
                    className="mt-4 rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white"
                  >
                    Add question
                  </button>
                </div>
              )}

              <div className="space-y-3">
                {faqs.map((faq) => (
                  <FaqCard
                    key={faq.id}
                    faq={faq}
                    busy={busy}
                    onToggle={toggleFaq}
                    onEdit={(item) => setEditor({ faq: item })}
                    onDelete={deleteFaq}
                  />
                ))}
              </div>
            </div>
          )}

          {tab === 'categories' && (
            <CategoryManager categories={categories} onChanged={loadFaqs} notify={notify} />
          )}

          {tab === 'learn' && (
            <LearnFromChats categories={categories} notify={notify} onApproved={loadFaqs} />
          )}

          {tab === 'unanswered' && (
            <UnansweredQueue
              misses={misses}
              status={missStatus}
              onStatus={setMissStatus}
              onAddFaq={openFromMiss}
              onResolve={resolveMiss}
              busy={busy}
            />
          )}

          {tab === 'settings' && <AiSettings settings={settings} onSaved={onSettingsSaved} notify={notify} />}

          {tab === 'import-export' && <ImportExport onImported={loadFaqs} notify={notify} />}
        </div>
      </div>

      {editor && (
        <FaqEditor
          initial={editor.faq}
          categories={categories}
          onClose={() => setEditor(null)}
          onSaved={onFaqSaved}
          notify={notify}
        />
      )}
    </div>
  );
}
