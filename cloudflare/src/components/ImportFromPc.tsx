import { useState, type ChangeEvent } from 'react';
import type { VoiceoverHistoryRecord } from '@/lib/studio/voiceover-history-types';
import { saveToHistory } from '../lib/history';
import { HISTORY_LIMIT } from '../lib/limits';
import { addMissingVoices, pickImports } from '../lib/import';

/** Brings the desktop app's history online: its JSON file plus the WAV files. */
export default function ImportFromPc({ onImported }: { onImported: () => void }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const choose = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (!files.length || busy) return;
    setBusy(true);
    setError('');
    setMessage('Reading your files…');
    let done = 0;
    try {
      const list = files.find(file => file.name.toLowerCase().endsWith('.json'));
      if (!list) throw new Error('Also select voiceover-history.json. It holds the scripts and voices.');
      const records = JSON.parse(await list.text()) as VoiceoverHistoryRecord[];
      if (!Array.isArray(records)) throw new Error('This is not an Abekyo history file.');
      const voices = addMissingVoices(records);
      const { found, missing } = pickImports(records, files);
      for (const { record, audio } of found) {
        setMessage(`Uploading ${done + 1} of ${found.length}. Keep this page open…`);
        await saveToHistory(record, audio);
        done++;
      }
      setMessage(`Imported ${done} voiceover(s) and ${voices} voice(s).` +
        (missing ? ` ${missing} had no matching WAV file, so they were skipped.` : ''));
    } catch (problem) {
      setError((problem instanceof SyntaxError ? 'The history file is damaged.' : problem instanceof Error ? problem.message : 'Import failed.') +
        (done ? ` ${done} were imported before this.` : ''));
      setMessage('');
    } finally {
      setBusy(false);
      if (done) onImported();
    }
  };

  return (
    <details className="mb-5 rounded-xl border border-white/10 bg-white/[0.02] text-sm text-slate-300">
      <summary className="cursor-pointer px-4 py-3 text-xs font-semibold">Import old voiceovers from your PC</summary>
      <div className="space-y-3 border-t border-white/10 p-4 text-xs leading-6 text-slate-400">
        <p>In your <code>abekyo-editor</code> folder, find these files and copy them into one folder:</p>
        <ul className="list-disc pl-5">
          <li><code>.studio-private\voiceover-history.json</code></li>
          <li>the <code>gemini-voiceover-….wav</code> files in <code>public\uploads\audio</code></li>
        </ul>
        <p>Then select them all together. The newest {HISTORY_LIMIT} are imported, along with their voices.</p>
        <label className={'inline-block rounded-lg border border-violet-400/25 px-4 py-3 font-semibold text-violet-200 focus-within:outline-2 focus-within:outline-indigo-300 ' + (busy ? 'opacity-50' : 'cursor-pointer hover:bg-violet-400/10')}>
          {busy ? 'Importing…' : 'Select files'}
          <input type="file" multiple accept=".json,.wav" disabled={busy} onChange={event => void choose(event)} className="sr-only" />
        </label>
        {message && <p role="status" className="text-slate-200">{message}</p>}
        {error && <p role="alert" className="text-rose-200">{error}</p>}
      </div>
    </details>
  );
}
