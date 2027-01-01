import { useState } from 'react';
import VoiceoverWorkspaceNav from '../components/VoiceoverWorkspaceNav';
import KeysPanel from '../components/KeysPanel';
import PasswordPanel from '../components/PasswordPanel';

const errorText = (error: unknown) => error instanceof Error ? error.message : 'Something went wrong. Try again.';

export default function AccountPage({ onSignOut }: { onSignOut: (everywhere: boolean) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try { await action(); } catch (problem) { setError(errorText(problem)); } finally { setBusy(false); }
  };
  const quiet = 'rounded-lg border border-white/10 px-4 py-3 text-xs font-semibold text-slate-300 hover:bg-white/[0.06] disabled:opacity-50';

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
        <KeysPanel />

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
