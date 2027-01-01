import { useCallback, useEffect, useState } from 'react';
import SignIn, { type SessionInfo } from './components/SignIn';
import { api, apiJson, SIGNED_OUT_EVENT } from './lib/api';
import { dropOldChunks } from './lib/chunk-store';
import { clearLocalCopies, loadSettings, SYNC_EVENT } from './lib/sync';
import { setLeaveGuard, useLocation } from './lib/router';
import AccountPage from './pages/Account';
import HistoryPage from './pages/History';
import InstructionsPage from './pages/Instructions';
import VoiceoverPage from './pages/Voiceover';

export default function App() {
  const location = useLocation();
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const start = useCallback(async () => {
    setError('');
    try {
      const next = await apiJson<SessionInfo>('/api/session');
      if (next.signedIn) await loadSettings();
      setSession(next);
      if (next.signedIn) void dropOldChunks();
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'Could not open the studio.');
    }
  }, []);

  useEffect(() => {
    void Promise.resolve().then(start);
    const signedOut = () => { setLeaveGuard(null); void start(); };
    const synced = (event: Event) => setNotice((event as CustomEvent<string>).detail);
    window.addEventListener(SIGNED_OUT_EVENT, signedOut);
    window.addEventListener(SYNC_EVENT, synced);
    return () => {
      window.removeEventListener(SIGNED_OUT_EVENT, signedOut);
      window.removeEventListener(SYNC_EVENT, synced);
    };
  }, [start]);

  const signOut = async (everywhere: boolean) => {
    await api(everywhere ? '/api/sessions' : '/api/session', { method: 'DELETE' });
    clearLocalCopies();
    setNotice('');
    await start();
  };

  if (error) {
    return (
      <main className="studio-ui grid min-h-screen place-items-center px-4 text-slate-100">
        <div className="liquid-glass-panel max-w-sm p-8 text-center">
          <p role="alert" className="text-sm leading-6 text-slate-200">{error}</p>
          <button type="button" onClick={() => void start()} className="liquid-btn-primary mt-5 px-5 py-3 text-sm">Try again</button>
        </div>
      </main>
    );
  }
  if (!session) return <main className="studio-ui grid min-h-screen place-items-center text-sm text-slate-400"><p role="status">Opening your studio…</p></main>;
  if (!session.signedIn) return <SignIn session={session} onSignedIn={start} />;

  const path = location.split('?')[0].replace(/\/$/, '');
  return (
    <>
      {notice && <p role="alert" className="fixed inset-x-4 bottom-4 z-50 mx-auto max-w-xl rounded-xl border border-amber-400/30 bg-slate-950 p-3 text-center text-xs text-amber-200">{notice}</p>}
      {path === '/voiceover/history' ? <HistoryPage />
        : path === '/voiceover/instructions' ? <InstructionsPage />
          : path === '/voiceover/account' ? <AccountPage onSignOut={signOut} />
            : <VoiceoverPage key={location} />}
    </>
  );
}
