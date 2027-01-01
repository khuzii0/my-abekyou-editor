import type { VoiceoverHistoryProfile, VoiceoverHistoryRecord } from '@/lib/studio/voiceover-history-types';
import { DEFAULT_NARRATOR } from './default-voice';
import { HISTORY_LIMIT } from './limits';
import { LOCAL_KEYS, saveSetting } from './sync';

export function pickImports(records: VoiceoverHistoryRecord[], files: File[]) {
  const audio = new Map(files.map(file => [file.name.toLowerCase(), file]));
  const newest = [...records].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, HISTORY_LIMIT);
  const found = newest.flatMap(record => {
    const file = audio.get(String(record.outputUrl).split('/').pop()!.toLowerCase());
    return file ? [{ record, audio: file }] : [];
  });
  return { found, missing: newest.length - found.length };
}

/** Old voices live in the desktop browser; history holds a copy of each one used. */
export function addMissingVoices(records: VoiceoverHistoryRecord[]): number {
  const stored = JSON.parse(localStorage.getItem(LOCAL_KEYS.profiles) ?? '[]') as Array<VoiceoverHistoryProfile & { id: string }>;
  // An untouched starter Narrator gives way to the one you tuned on the PC.
  const voices = stored.filter(voice => voice.style !== DEFAULT_NARRATOR.style || voice.voice !== DEFAULT_NARRATOR.voice);
  const key = (name: string) => name.trim().toLowerCase();
  const names = new Set(voices.map(voice => key(voice.name)));
  let added = 0;
  for (const record of [...records].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))) {
    for (const voice of record.voiceProfiles ?? []) {
      if (names.has(key(voice.name)) || voices.length >= 30) continue;
      names.add(key(voice.name));
      voices.push({ ...voice, id: voices.some(item => item.id === voice.id) || !voice.id ? crypto.randomUUID() : voice.id });
      added++;
    }
  }
  if (added) saveSetting('profiles', JSON.stringify(voices));
  return added;
}
