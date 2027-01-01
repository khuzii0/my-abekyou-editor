import type { VoiceoverHistoryProfile } from '@/lib/studio/voiceover-history-types';

/** The voice every new studio starts with. */
export const DEFAULT_NARRATOR: VoiceoverHistoryProfile & { id: string } = {
  id: 'narrator',
  name: 'Narrator',
  model: 'gemini-3.8-flash-tts',
  voice: 'Charon',
  style: 'Deep, warm, grounded, contemplative, slightly melancholic male narrator. Intimate and honest, never an announcer. Speak slowly at 0.85–0.90x with deliberate phrasing, soft breaths before weighty lines, gentle downward clause endings. Close-mic, dry studio sound, no echo.',
};
