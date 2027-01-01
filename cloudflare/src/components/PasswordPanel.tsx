import { useEffect, useState, type FormEvent } from 'react';
import { apiJson } from '../lib/api';
import { MIN_PASSWORD_LENGTH, newSalt, stretchPassword } from '../lib/password';

interface Info { email: string; passwordSet: boolean; freshLogin: boolean }
const errorText = (error: unknown) => error instanceof Error ? error.message : 'Something went wrong. Try again.';

export default function PasswordPanel() {
  const [info, setInfo] = useState<Info | null>(null);
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    apiJson<Info>('/api/session')
      .then(next => { if (live) setInfo(next); })
      .catch(problem => { if (live) setError(errorText(problem)); });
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
    if (!info) return;
    if (password.length < MIN_PASSWORD_LENGTH) { setError(`Use at least ${MIN_PASSWORD_LENGTH} characters.`); return; }
    if (password !== repeat) { setError('The two passwords are not the same.'); return; }
    void run(async () => {
      const salt = newSalt();
      await apiJson('/api/password', 'PUT', { salt, password: await stretchPassword(password, salt) });
      setInfo({ ...info, passwordSet: true });
      setPassword('');
      setRepeat('');
      setMessage('Password saved. Your other devices were signed out.');
    });
  };
  const remove = () => {
    if (!info || !window.confirm('Remove the password? You will then sign in with Google only.')) return;
    void run(async () => {
      await apiJson('/api/password', 'DELETE');
      setInfo({ ...info, passwordSet: false });
      setMessage('Password removed.');
    });
  };

  return (
    <section className="liquid-glass-panel p-5 sm:p-6">
      <h2 className="text-lg font-semibold text-white">Email and password</h2>
      <p className="mt-2 text-sm leading-6 text-slate-400">
        {info?.passwordSet ? 'Password login is on.' : 'Set a password to sign in without Google.'} If you forget it, sign in with Google and set a new one.
      </p>
      {info && !info.freshLogin && (
        <p className="mt-4 rounded-lg border border-amber-400/20 bg-amber-400/[0.05] p-3 text-xs leading-5 text-amber-200">
          To {info.passwordSet ? 'change' : 'set'} the password, first use “Sign out here” below and sign in again. You then have 15 minutes. This stops someone else from setting one on your open computer.
        </p>
      )}
      {info?.freshLogin && (
        <form onSubmit={save} className="mt-5 space-y-4">
          <label className="block text-xs text-slate-300">Email
            <input type="email" value={info.email} readOnly autoComplete="username" className="studio-step-input mt-2 block w-full p-3 text-sm opacity-70" />
          </label>
          <label className="block text-xs text-slate-300">New password (at least {MIN_PASSWORD_LENGTH} characters)
            <input type="password" value={password} required maxLength={200} autoComplete="new-password" onChange={event => setPassword(event.target.value)}
              className="studio-step-input mt-2 block w-full p-3 text-sm" />
          </label>
          <label className="block text-xs text-slate-300">Repeat the password
            <input type="password" value={repeat} required maxLength={200} autoComplete="new-password" onChange={event => setRepeat(event.target.value)}
              className="studio-step-input mt-2 block w-full p-3 text-sm" />
          </label>
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={busy || !password || !repeat} className="liquid-btn-primary px-5 py-3 text-sm">
              {busy ? 'Saving…' : info.passwordSet ? 'Change password' : 'Set password'}
            </button>
            {info.passwordSet && (
              <button type="button" disabled={busy} onClick={remove} className="rounded-lg border border-rose-400/25 px-4 py-3 text-xs font-semibold text-rose-200 hover:bg-rose-400/[0.07] disabled:opacity-50">Remove password</button>
            )}
          </div>
        </form>
      )}
      {error && <p role="alert" className="mt-4 text-sm text-rose-200">{error}</p>}
      {message && <p role="status" className="mt-4 text-sm text-emerald-200">{message}</p>}
    </section>
  );
}
