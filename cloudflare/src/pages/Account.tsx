import { useEffect, useState, type FormEvent } from 'react';
import VoiceoverWorkspaceNav from '../components/VoiceoverWorkspaceNav';
import PasswordPanel from '../components/PasswordPanel';
import { apiJson } from '../lib/api';

interface KeyInfo {
  label: string; masked: string; status: 'active' | 'invalid'; totalCalls: number; okCalls: number; lastError: string | null;
  cooldowns: Array<{ model: string; quotaKind: string; until: number }>;
}
const errorText = (error: unknown) => error instanceof Error ? error.message : 'Something went wrong. Try again.';

export default function AccountPage({ onSignOut }: { onSignOut: (everywhere: boolean) => Promise<void> }) {
  const [saved, setSaved] = useState<KeyInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [label, setLabel] = useState('');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    apiJson<{ key: KeyInfo | null }>('/api/gemini-key')
      .then(({ key }) => { if (live) setSaved(key); })
      .catch(problem => { if (live) setError(errorText(problem)); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, []);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError('');
    setMessage('');
    try { await action(); } catch (problem) { setError(errorText(problem)); } finally { setBusy(false); }
  };
  const save = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      const { key } = await apiJson<{ key: KeyInfo }>('/api/gemini-key', 'PUT', { key: secret, label });
      setSaved(key);
      setSecret('');
      setEditing(false);
      setMessage('Key saved and encrypted. Make a voice sample to check that it works.');
    });
  };
  const remove = () => {
    if (!window.confirm('Delete the saved Gemini key? You will need to paste it again to make voiceovers.')) return;
    void run(async () => {
      await apiJson('/api/gemini-key', 'DELETE');
      setSaved(null);
      setMessage('Key deleted.');
    });
  };
  const quiet = 'rounded-lg border border-white/10 px-4 py-3 text-xs font-semibold text-slate-300 hover:bg-white/[0.06] disabled:opacity-50';
  const showForm = !loading && (editing || !saved);

  return (
    <main className="studio-ui min-h-screen px-4 pb-20 text-slate-100 sm:px-6">
      <header className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-4 border-b border-white/10 py-5">
        <div>
          <div className="text-base font-bold tracking-tight text-white">Abekyo <span className="text-violet-300">Voiceover</span></div>
          <div className="text-[11px] uppercase tracking-[0.14em] text-slate-500">Key and sign-in</div>
        </div>
        <VoiceoverWorkspaceNav active="account" />
      </header>

      <div className="mx-auto max-w-2xl space-y-5 pt-8">
        {error && <p role="alert" className="rounded-xl border border-rose-400/20 bg-rose-400/[0.06] p-4 text-sm text-rose-200">{error}</p>}
        {message && <p role="status" className="rounded-xl border border-emerald-400/20 bg-emerald-400/[0.05] p-4 text-sm text-emerald-200">{message}</p>}

        <section className="liquid-glass-panel p-5 sm:p-6">
          <h1 className="text-lg font-semibold text-white">Gemini API key</h1>
          <p className="mt-2 text-sm leading-6 text-slate-400">Your key is encrypted on the server. After you save it, nobody can see it again here, not even you. You can only replace or delete it.</p>

          {loading && <p role="status" className="mt-5 text-sm text-slate-400">Loading…</p>}
          {saved && !editing && (
            <div className="mt-5 rounded-xl border border-white/10 bg-black/15 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-semibold text-white">{saved.label}</p>
                <span className={'text-xs ' + (saved.status === 'active' ? 'text-emerald-300' : 'text-rose-300')}>
                  {saved.status === 'active' ? 'Ready' : 'Rejected by Google'}
                </span>
              </div>
              <p className="mt-1 font-mono text-xs text-slate-400">{saved.masked}</p>
              <p className="mt-2 text-xs text-slate-500">{saved.totalCalls} requests · {saved.okCalls} successful</p>
              {saved.cooldowns.map(item => (
                <p key={item.model} className="mt-2 text-xs text-amber-200">
                  {item.quotaKind === 'daily' ? 'Daily limit reached' : 'Limit reached'} for {item.model}. Ready again {new Date(item.until).toLocaleString()}.
                </p>
              ))}
              {saved.lastError && <p className="mt-2 break-words text-xs text-rose-200/80">Last problem: {saved.lastError}</p>}
              <div className="mt-4 flex flex-wrap gap-2">
                <button type="button" disabled={busy} onClick={() => { setLabel(saved.label); setEditing(true); setMessage(''); }} className={quiet}>Replace key</button>
                <button type="button" disabled={busy} onClick={remove} className="rounded-lg border border-rose-400/25 px-4 py-3 text-xs font-semibold text-rose-200 hover:bg-rose-400/[0.07] disabled:opacity-50">Delete key</button>
              </div>
            </div>
          )}
          {showForm && (
            <form onSubmit={save} className="mt-5 space-y-4">
              <label className="block text-xs text-slate-300">Account name
                <input value={label} maxLength={80} required autoComplete="off" onChange={event => setLabel(event.target.value)}
                  placeholder="My Google account" className="studio-step-input mt-2 block p-3 text-sm" />
              </label>
              <label className="block text-xs text-slate-300">Gemini API key
                <input type="password" value={secret} required autoComplete="off" spellCheck={false} onChange={event => setSecret(event.target.value)}
                  placeholder="Paste your key" className="studio-step-input mt-2 block p-3 text-sm" />
              </label>
              <div className="flex flex-wrap gap-2">
                <button type="submit" disabled={busy || !label.trim() || !secret.trim()} className="liquid-btn-primary px-5 py-3 text-sm">{busy ? 'Saving…' : 'Save key'}</button>
                {saved && <button type="button" onClick={() => { setEditing(false); setSecret(''); }} className={quiet}>Cancel</button>}
              </div>
            </form>
          )}
        </section>

        <PasswordPanel />

        <section className="liquid-glass-panel p-5 sm:p-6">
          <h2 className="text-lg font-semibold text-white">Your devices</h2>
          <p className="mt-2 text-sm leading-6 text-slate-400">You stay signed in on each device until you sign out. If you lose a device, or used a shared computer, sign out everywhere.</p>
          <div className="mt-4 flex flex-wrap gap-2">
            <button type="button" disabled={busy} onClick={() => void run(() => onSignOut(false))} className={quiet}>Sign out here</button>
            <button type="button" disabled={busy} onClick={() => void run(() => onSignOut(true))} className={quiet}>Sign out everywhere</button>
          </div>
        </section>
      </div>
    </main>
  );
}
