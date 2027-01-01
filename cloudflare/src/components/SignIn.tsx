import { useEffect, useRef, useState, type FormEvent } from 'react';
import { apiJson } from '../lib/api';
import { stretchPassword } from '../lib/password';

export interface SessionInfo { signedIn: boolean; clientId?: string; nonce?: string; passwordSalt?: string }
interface GoogleIdentity {
  accounts: { id: {
    initialize(options: { client_id: string; nonce: string; callback: (result: { credential: string }) => void }): void;
    renderButton(parent: HTMLElement, options: Record<string, unknown>): void;
  } };
}

export default function SignIn({ session, onSignedIn }: { session: SessionInfo; onSignedIn: () => void }) {
  const button = useRef<HTMLDivElement>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const { clientId, nonce, passwordSalt } = session;
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');

  useEffect(() => {
    if (!clientId || !nonce) return;
    let live = true;
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.onerror = () => { if (live) setError('Could not load Google sign-in. Check your connection or ad blocker, then reload.'); };
    script.onload = () => {
      const google = (window as unknown as { google?: GoogleIdentity }).google;
      if (!live || !google || !button.current) return;
      google.accounts.id.initialize({
        client_id: clientId, nonce,
        callback: ({ credential }) => {
          setBusy(true);
          setError('');
          apiJson('/api/session', 'POST', { credential })
            .then(onSignedIn)
            .catch(problem => { if (live) setError(problem instanceof Error ? problem.message : 'Sign-in failed.'); })
            .finally(() => { if (live) setBusy(false); });
        },
      });
      google.accounts.id.renderButton(button.current, { theme: 'filled_black', size: 'large', shape: 'pill', text: 'signin_with', width: 260 });
    };
    document.head.append(script);
    return () => { live = false; script.remove(); };
  }, [clientId, nonce, onSignedIn]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!passwordSalt || busy) return;
    setBusy(true);
    setError('');
    try {
      await apiJson('/api/session/password', 'POST', { email, password: await stretchPassword(password, passwordSalt) });
      onSignedIn();
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'Sign-in failed.');
      setBusy(false);
    }
  };

  return (
    <main className="studio-ui grid min-h-screen place-items-center px-4 text-slate-100">
      <section className="liquid-glass-panel w-full max-w-sm p-8 text-center">
        <h1 className="text-2xl font-bold tracking-tight text-white">Abekyo <span className="text-violet-300">Voiceover</span></h1>
        {passwordSalt && (
          <form onSubmit={event => void submit(event)} className="mt-6 space-y-4 text-left">
            <label className="block text-xs text-slate-300">Email
              <input type="email" name="email" value={email} required autoComplete="username" onChange={event => setEmail(event.target.value)}
                className="studio-step-input mt-2 block w-full p-3 text-sm" />
            </label>
            <label className="block text-xs text-slate-300">Password
              <input type="password" name="password" value={password} required autoComplete="current-password" onChange={event => setPassword(event.target.value)}
                className="studio-step-input mt-2 block w-full p-3 text-sm" />
            </label>
            <button type="submit" disabled={busy} className="liquid-btn-primary w-full px-5 py-3 text-sm">{busy ? 'Signing in…' : 'Sign in'}</button>
          </form>
        )}
        {passwordSalt && clientId && <p className="my-5 text-xs text-slate-500">or</p>}
        {clientId ? (
          <>
            {!passwordSalt && <p className="mb-6 mt-3 text-sm leading-6 text-slate-400">This is a private studio. Sign in with the owner’s Google account.</p>}
            {/* Google's frame is light; a dark color scheme here would paint a white box behind it. */}
            <div ref={button} style={{ colorScheme: 'light' }} className="flex min-h-11 justify-center" />
            {busy && !passwordSalt && <p role="status" className="mt-4 text-xs text-slate-400">Signing in…</p>}
          </>
        ) : !passwordSalt && (
          <p className="mt-3 text-sm leading-6 text-slate-400">Sign-in is not set up yet, so the studio is locked. Add the Google client ID to open it.</p>
        )}
        {error && <p role="alert" className="mt-5 rounded-lg border border-rose-400/20 bg-rose-400/[0.06] p-3 text-xs leading-5 text-rose-200">{error}</p>}
      </section>
    </main>
  );
}
