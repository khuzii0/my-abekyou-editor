import { expect, it } from 'vitest';
import { assembleVoiceoverWav } from '../../lib/studio/voiceover-production';
import { joinWavs, readGeminiAudio } from '../src/lib/wav';
import { geminiAnswer, wav } from './harness';

it('joins audio exactly like the desktop app', async () => {
  const parts = [wav(1, 3), wav(2.5, 9)];
  const mine = joinWavs(parts.map(part => new Uint8Array(part)));
  const theirs = assembleVoiceoverWav(parts.map(part => ({ kind: 'audio' as const, wav: part })));
  expect(Buffer.from(await mine.blob.arrayBuffer()).equals(theirs.wav)).toBe(true);
  expect(mine.durationSeconds).toBe(3.5);
});
it('reads Gemini audio and rejects broken files', () => {
  expect(readGeminiAudio(JSON.parse(geminiAnswer(1)))).toHaveLength(1);
  expect(readGeminiAudio({ steps: [] })).toEqual([]);
  expect(() => joinWavs([new Uint8Array(100)])).toThrow('invalid WAV');
});
