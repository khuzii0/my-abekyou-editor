import { useEffect, useState, type FormEvent } from 'react';
import { apiJson } from '../lib/api';
import { MAX_GEMINI_KEYS } from '../lib/limits';

interface KeyInfo {
  id: string; label: string; projectId: string; masked: string; status: 'active' | 'off' | 'rejected'; inUse: boolean;
  restUntil: number; quotaUntil: number; quotaKind: string; lastUsedAt: number; totalCalls: number; okCalls: number; limitedCalls: number; failedCalls: number; lastError: string | null;
}
interface Pause { model: string; quotaKind: string; until: number; projectId: string; projectKey: string; projectLabel: string }
interface KeyList { keys: KeyInfo[]; pauses: Pause[]; gapMs: number }

const EMPTY = { label: '', projectId: '', key: '' };
const PAUSE_NAMES: Record<string, string> = { daily: 'Daily limit (RPD)', minute: 'Per-minute limit (RPM)' };
const quiet = 'rounded-lg border border-white/10 px-3 py-2 text-xs font-semibold text-slate-300 hover:bg-white/[0.06] disabled:opacity-40';

function statusOf(item: KeyInfo): [string, string] {
  if (item.status === 'rejected') return ['Rejected by Google', 'text-rose-300'];
  if (item.status === 'off') return ['Off', 'text-slate-400'];
  if (item.quotaUntil > Date.now()) return [item.quotaKind === 'daily' ? 'Daily quota cooldown' : 'Quota cooldown', 'text-amber-300'];
  if (item.restUntil) return ['Resting after errors', 'text-amber-300'];
  return item.inUse ? ['In use', 'text-emerald-300'] : ['Backup', 'text-sky-300'];
}

export default function KeysPanel() {
  const [list, setList] = useState<KeyList | null>(null);
  /** The key being edited, 'new' for the add form, or nothing. */
  const [open, setOpen] = useState<string | null>(null);
  const [form, setForm] = useState(EMPTY);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const run = async (action: () => Promise<KeyList>, done = '') => {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      setList(await action());
      setMessage(done);
      return true;
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'Something went wrong. Try again.');
      return false;
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => { void run(() => apiJson<KeyList>('/api/gemini-keys')); }, []);

  const show = (id: string | null, values = EMPTY) => { setOpen(id); setForm(values); setMessage(''); setError(''); };
  const save = async (event: FormEvent) => {
    event.preventDefault();
    const { label, projectId, key } = form;
    const saved = open === 'new' || !list?.keys.length
      ? await run(() => apiJson('/api/gemini-keys', 'POST', { label, projectId, key }), 'Key saved and encrypted.')
      : await run(() => apiJson('/api/gemini-keys/' + open, 'PATCH', { label, projectId, ...(key.trim() ? { key } : {}) }), 'Changes saved.');
    if (saved) { setOpen(null); setForm(EMPTY); }
  };
  const move = (index: number, by: number) => {
    const ids = list!.keys.map(item => item.id);
    [ids[index], ids[index + by]] = [ids[index + by], ids[index]];
    void run(() => apiJson('/api/gemini-keys/order', 'PUT', { ids }));
  };
  const remove = (item: KeyInfo) => {
    if (window.confirm(`Delete the key “${item.label}”? You will need to paste it again to use it.`)) {
      void run(() => apiJson('/api/gemini-keys/' + item.id, 'DELETE'), 'Key deleted.');
    }
  };

  const keys = list?.keys ?? [];
  const input = 'studio-step-input mt-2 block p-3 text-sm';
  const renderForm = (isNew: boolean) => (
    <form onSubmit={event => void save(event)} className="mt-4 space-y-4 rounded-xl border border-white/10 bg-black/15 p-4">
      <label className="block text-xs text-slate-300">Name
        <input value={form.label} maxLength={80} required autoComplete="off" onChange={event => setForm({ ...form, label: event.target.value })}
          placeholder="My Google account" className={input} />
      </label>
      <label className="block text-xs text-slate-300">Project ID (optional)
        <input value={form.projectId} maxLength={120} autoComplete="off" spellCheck={false} onChange={event => setForm({ ...form, projectId: event.target.value })}
          placeholder="gen-lang-client-0123456789" className={input} />
        <span className="mt-1 block text-[11px] leading-5 text-slate-500">Give keys of the same Google project the same ID, because they share one quota.</span>
      </label>
      <label className="block text-xs text-slate-300">{isNew ? 'Gemini API key' : 'New API key (leave empty to keep the saved one)'}
        <input type="password" value={form.key} required={isNew} autoComplete="off" spellCheck={false} onChange={event => setForm({ ...form, key: event.target.value })}
          placeholder="Paste the key" className={input} />
      </label>
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy || !form.label.trim() || (isNew && !form.key.trim())} className="liquid-btn-primary px-5 py-3 text-sm">{busy ? 'Saving…' : isNew ? 'Save key' : 'Save changes'}</button>
        {keys.length > 0 && <button type="button" onClick={() => show(null)} className={quiet}>Cancel</button>}
      </div>
    </form>
  );

  return (
    <section aria-label="Gemini API keys" className="liquid-glass-panel p-5 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-lg font-semibold text-white">Gemini API keys</h1>
        {list && <span className="text-xs text-slate-400">{keys.length} of {MAX_GEMINI_KEYS}</span>}
      </div>
      <p className="mt-2 text-sm leading-6 text-slate-400">Keys are encrypted on the server and never shown again. The first project in the list does the work. If Google rejects its key, or keeps failing, the next one takes over by itself.</p>
      <p className="mt-2 text-xs leading-5 text-slate-500">When a project reaches its quota, Abekyo cools down every key in that project and automatically tries the next available project. Keys from the same Google project share one quota; separate projects have separate cooldowns. Requests are paced {list ? `${list.gapMs / 1000} seconds apart per project.` : 'per project.'}</p>

      {error && <p role="alert" className="mt-4 rounded-xl border border-rose-400/20 bg-rose-400/[0.06] p-3 text-sm text-rose-200">{error}</p>}
      {message && <p role="status" className="mt-4 rounded-xl border border-emerald-400/20 bg-emerald-400/[0.05] p-3 text-sm text-emerald-200">{message}</p>}
      {!list && !error && <p role="status" className="mt-5 text-sm text-slate-400">Loading…</p>}

      {list?.pauses.map(item => (
        <div key={item.model + ':' + item.projectKey} className="mt-4 rounded-xl border border-amber-300/20 bg-amber-300/[0.05] p-4 text-xs leading-5 text-amber-100">
          <p>{PAUSE_NAMES[item.quotaKind] ?? 'Limit'} reached for {item.model} in project “{item.projectLabel}”.</p>
          <p className="mt-1 text-amber-100/75">This project's keys are resting until {new Date(item.until).toLocaleString()}. Other available projects can continue generating voiceover.</p>
        </div>
      ))}

      <ol className="mt-5 space-y-3">
        {keys.map((item, index) => {
          const [status, color] = statusOf(item);
          return (
            <li key={item.id} className="rounded-xl border border-white/10 bg-black/15 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="min-w-0 break-words text-sm font-semibold text-white">{index + 1}. {item.label}</p>
                <span className={'text-xs ' + color}>{status}</span>
              </div>
              <p className="mt-1 break-all font-mono text-xs text-slate-400">{item.masked}{item.projectId && ` · ${item.projectId}`}</p>
              {item.quotaUntil > Date.now() && <p className="mt-1 text-[11px] text-amber-200">Project quota resets {new Date(item.quotaUntil).toLocaleString()}</p>}
              <p className="mt-2 text-xs text-slate-500">
                {item.totalCalls} requests · {item.okCalls} successful{item.limitedCalls > 0 && ` · ${item.limitedCalls} over a limit`}{item.failedCalls > 0 && ` · ${item.failedCalls} failed`}
              </p>
              {item.lastError && <p className="mt-2 break-words text-xs text-rose-200/80">Last problem: {item.lastError}</p>}
              <div className="mt-3 flex flex-wrap gap-2">
                {keys.length > 1 && <>
                  <button type="button" aria-label={`Move ${item.label} up`} disabled={busy || index === 0} onClick={() => move(index, -1)} className={quiet}>↑</button>
                  <button type="button" aria-label={`Move ${item.label} down`} disabled={busy || index === keys.length - 1} onClick={() => move(index, 1)} className={quiet}>↓</button>
                </>}
                <button type="button" aria-label={`Edit ${item.label}`} disabled={busy} onClick={() => show(item.id, { label: item.label, projectId: item.projectId, key: '' })} className={quiet}>Edit</button>
                <button type="button" aria-label={`Turn ${item.status === 'active' ? 'off' : 'on'} ${item.label}`} disabled={busy} className={quiet}
                  onClick={() => void run(() => apiJson('/api/gemini-keys/' + item.id, 'PATCH', { enabled: item.status !== 'active' }))}>{item.status === 'active' ? 'Turn off' : 'Turn on'}</button>
                <button type="button" aria-label={`Delete ${item.label}`} disabled={busy} onClick={() => remove(item)} className="rounded-lg border border-rose-400/25 px-3 py-2 text-xs font-semibold text-rose-200 hover:bg-rose-400/[0.07] disabled:opacity-40">Delete</button>
              </div>
              {open === item.id && renderForm(false)}
            </li>
          );
        })}
      </ol>
      {list && (open === 'new' || !keys.length ? renderForm(true) : keys.length < MAX_GEMINI_KEYS && (
        <button type="button" disabled={busy} onClick={() => show('new')} className="liquid-btn-primary mt-4 px-5 py-3 text-sm">Add a key</button>
      ))}
    </section>
  );
}
