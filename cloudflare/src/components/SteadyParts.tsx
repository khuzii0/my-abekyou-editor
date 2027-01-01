import { useEffect, useMemo, useRef, useState } from 'react';
import { findWarnings } from '../lib/checks';
import { forgetSession, joinSession, redoPart, saveSession, swapTake, type SteadyPart, type SteadySession } from '../lib/generation';

interface Props {
  session: SteadySession;
  disabled: boolean;
  onBusy: (busy: boolean) => void;
  onChange: (session: SteadySession, result: { url: string; durationSeconds: number; saved: boolean }) => void;
  onStartOver: () => void;
}
const clock = (seconds: number) => Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2, '0');
const quiet = 'rounded-lg border border-white/10 px-3 py-2 text-xs font-semibold text-slate-300 hover:bg-white/[0.06] disabled:cursor-not-allowed disabled:opacity-40';

export default function SteadyParts({ session, disabled, onBusy, onChange, onStartOver }: Props) {
  const [working, setWorking] = useState<number | null>(null);
  const [playing, setPlaying] = useState<number | null>(null);
  const [changed, setChanged] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const audio = useRef<HTMLAudioElement | null>(null);
  const warnings = useMemo(() => findWarnings(session.parts), [session.parts]);
  const flagged = warnings.filter(list => list.length).length;
  const locked = disabled || working !== null;

  const stop = () => {
    audio.current?.pause();
    if (audio.current) URL.revokeObjectURL(audio.current.src);
    audio.current = null;
    setPlaying(null);
  };
  useEffect(() => () => {
    audio.current?.pause();
    if (audio.current) URL.revokeObjectURL(audio.current.src);
  }, []);

  const play = (part: SteadyPart) => {
    const again = playing === part.chunk.index;
    stop();
    if (again) return;
    const player = new Audio(URL.createObjectURL(new Blob([part.wav], { type: 'audio/wav' })));
    player.onended = stop;
    audio.current = player;
    setPlaying(part.chunk.index);
    player.play().catch(() => { stop(); setError('This part could not be played.'); });
  };

  const run = async (index: number, action: () => Promise<void>) => {
    stop();
    setWorking(index);
    onBusy(true);
    setError('');
    try { await action(); } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'That did not work. Your audio is unchanged.');
      setMessage('');
    } finally { setWorking(null); onBusy(false); }
  };
  const replace = (next: SteadyPart) => {
    const updated = { ...session, parts: session.parts.map(part => part.chunk.index === next.chunk.index ? next : part) };
    setChanged(true);
    onChange(updated, { ...joinSession(updated), saved: false });
  };
  const redo = (part: SteadyPart) => run(part.chunk.index, async () => {
    setMessage(`Making part ${part.chunk.index} again…`);
    replace(await redoPart(part, setMessage));
    setMessage(`Part ${part.chunk.index} has a new take. Listen to it, then save.`);
  });
  const swap = (part: SteadyPart) => run(part.chunk.index, async () => {
    replace(await swapTake(part));
    setMessage(`Part ${part.chunk.index} now uses the other take.`);
  });
  const save = () => run(0, async () => {
    setMessage('Saving to your online history…');
    const historyId = await saveSession(session, fraction => setMessage(`Saving to your online history… ${Math.round(fraction * 100)}%`));
    setChanged(false);
    onChange({ ...session, historyId }, { ...joinSession(session), saved: true });
    setMessage('Saved. The older version was replaced.');
  });
  const startOver = () => {
    if (!window.confirm(`Make all ${session.parts.length} parts again? This uses ${session.parts.length} Gemini requests.`)) return;
    void run(0, async () => { await forgetSession(session); onStartOver(); });
  };

  return (
    <section className="mt-4 rounded-xl border border-white/10 bg-black/15 p-4" aria-label="Voiceover parts">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-white">Parts</h3>
        <span className={'text-xs ' + (flagged ? 'text-amber-200' : 'text-slate-400')}>
          {flagged ? `${flagged} to check` : 'Nothing flagged automatically'}
        </span>
      </div>
      <p className="mt-1 text-xs leading-5 text-slate-400">Listen to the joins. If one part sounds different, make only that part again. Each redo uses one Gemini request.</p>

      <ol className="mt-3 space-y-2">
        {session.parts.map((part, position) => {
          const { index } = part.chunk;
          return (
            <li key={index} className={'rounded-lg border p-3 ' + (warnings[position].length ? 'border-amber-400/25 bg-amber-400/[0.04]' : 'border-white/10')}>
              <div className="flex items-baseline justify-between gap-3 text-[11px] text-slate-400">
                <span>Part {index} · {part.speakers.join(' + ')}</span>
                <span className="tabular-nums">{clock(part.measured.seconds)}</span>
              </div>
              <p className="mt-1 line-clamp-2 break-words text-xs leading-5 text-slate-200">{part.text}</p>
              {warnings[position].map(text => <p key={text} className="mt-1 text-xs leading-5 text-amber-200">{text}</p>)}
              <div className="mt-2 flex flex-wrap gap-2">
                <button type="button" onClick={() => play(part)} disabled={locked} className={quiet} aria-label={`${playing === index ? 'Stop' : 'Play'} part ${index}`}>{playing === index ? 'Stop' : 'Play'}</button>
                <button type="button" onClick={() => void redo(part)} disabled={locked} className={quiet} aria-label={`Redo part ${index}`}>{working === index ? 'Working…' : 'Redo'}</button>
                {part.previous && <button type="button" onClick={() => void swap(part)} disabled={locked} className={quiet} aria-label={`Use the other take of part ${index}`}>Use other take</button>}
              </div>
            </li>
          );
        })}
      </ol>

      {message && <p role="status" className="mt-3 text-xs text-slate-300">{message}</p>}
      {error && <p role="alert" className="mt-3 text-xs text-rose-200">{error}</p>}
      <div className="mt-3 flex flex-wrap gap-2">
        {(changed || session.historyId === null) && (
          <button type="button" onClick={() => void save()} disabled={locked} className="liquid-btn-primary px-4 py-2 text-xs">Save to History</button>
        )}
        <button type="button" onClick={startOver} disabled={locked} className={quiet}>Make all parts again</button>
      </div>
    </section>
  );
}
