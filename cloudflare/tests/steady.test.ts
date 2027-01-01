import { describe, expect, it } from 'vitest';
import { planVoiceoverChunks } from '../../lib/studio/voiceover-chunk-planner';
import { parseVoiceoverScript } from '../../lib/studio/voiceover-script';
import { joinSteady, loudness, measure, medianPitch } from '../src/lib/audio';
import { findWarnings } from '../src/lib/checks';
import { DEFAULT_NARRATOR } from '../src/lib/default-voice';
import { makePlan, spokenText, PART_CHARACTERS, splitSentences, type SteadyProfile } from '../src/lib/plan';
import { joinWavs, type Bytes } from '../src/lib/wav';

const voices: SteadyProfile[] = [
  { ...DEFAULT_NARRATOR, steadyStyle: 'warm, slow' },
  { name: 'Noah', model: 'gemini-3.8-flash-tts', voice: 'Puck', style: 'A young boy.' },
  { name: 'Mira', model: 'gemini-3.8-flash-tts', voice: 'Kore', style: '' },
];
const lines = ['The night train left the city at eleven, and nobody waved.', 'Dr. Khan had counted every coin twice!', '"Is it locked?" she asked.', 'By 9 a.m. the whole town knew.', 'He paid $3.50 for it.'];
function story(words: number): string {
  let text = '';
  for (let count = 0, index = 0; count < words; index++) {
    const line = lines[index % lines.length];
    text += line + (index % 7 === 6 ? '\n\n' : index % 23 === 22 ? '\n---\n' : ' ');
    count += line.split(' ').length;
  }
  return text;
}
const steady = (script: string) => makePlan('steady', parseVoiceoverScript(script), voices, 'Narrator');
const letters = (text: string) => text.replace(/<[^<>]*>/g, ' ').replace(/\s+/g, ' ').trim();

const RATE = 24_000;
/** Buzzing voice-like tone: a pitch with overtones, in syllables. */
function voice(pitch: number, seconds: number, volume = 0.2, edgeSilence = 0): Bytes {
  const pad = Math.round(edgeSilence * RATE);
  const audio = new Float32Array(Math.round(seconds * RATE) + pad * 2);
  for (let index = pad; index < audio.length - pad; index++) {
    const time = (index - pad) / RATE;
    let value = 0;
    for (let part = 1; part <= 12; part++) value += Math.sin(2 * Math.PI * pitch * part * time + part) / part;
    audio[index] = value * volume * (0.35 + 0.65 * Math.abs(Math.sin(Math.PI * 3 * time)));
  }
  return wavOf(audio);
}
function wavOf(audio: Float32Array): Bytes {
  const bytes = new Uint8Array(44 + audio.length * 2);
  const view = new DataView(bytes.buffer);
  const text = (at: number, value: string) => bytes.set([...value].map(char => char.charCodeAt(0)), at);
  text(0, 'RIFF'); view.setUint32(4, 36 + audio.length * 2, true); text(8, 'WAVEfmt '); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, RATE, true); view.setUint32(28, RATE * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data'); view.setUint32(40, audio.length * 2, true);
  audio.forEach((value, index) => view.setInt16(44 + index * 2, Math.round(Math.max(-1, Math.min(1, value)) * 32767), true));
  return bytes;
}

describe('classic mode', () => {
  it('sends exactly what the desktop app sends', () => {
    for (const script of [story(40), story(3_000), '[VOICE: Noah]\nHi.\n[STYLE: scared]\n*Who is it?*\n[VOICE: Mira]\nMe... <sigh>\n---\n[VOICE: Narrator]\nSilence.']) {
      const parsed = parseVoiceoverScript(script);
      const desktop = planVoiceoverChunks(parsed, voices, 'Narrator');
      const mine = makePlan('classic', parsed, voices, 'Narrator');
      expect(mine.chunks.map(({ gapMs, ...chunk }) => { expect(gapMs).toBeNull(); return chunk; })).toEqual(desktop.chunks);
    }
  });
});

describe('steady mode', () => {
  it('keeps every word in order, in short parts that end with a sentence', () => {
    for (const words of [5, 260, 1_500, 3_000]) {
      const script = story(words);
      const plan = steady(script);
      expect(plan.chunks.map(spokenText).join(' ')).toBe(letters(parseVoiceoverScript(script).spokenText));
      for (const chunk of plan.chunks) {
        expect(spokenText(chunk).length).toBeLessThanOrEqual(PART_CHARACTERS.steady);
        expect(spokenText(chunk)).toMatch(/[.!?]["”]?$/);
        expect(spokenText(chunk)).not.toMatch(/(Dr|a\.m)\.$/);
      }
      expect(plan.chunks.map(chunk => chunk.index)).toEqual(plan.chunks.map((_, index) => index + 1));
      if (words === 1_500) expect(plan.chunks.length).toBeLessThanOrEqual(7);
    }
  });

  it('needs about two requests for ten minutes in long narration', () => {
    for (const [words, most] of [[1_300, 2], [1_500, 2], [1_650, 2], [3_000, 4]]) {
      const script = story(words);
      const plan = makePlan('saver', parseVoiceoverScript(script), voices, 'Narrator');
      expect(plan.chunks.length).toBeLessThanOrEqual(most);
      expect(plan.chunks.map(spokenText).join(' ')).toBe(letters(parseVoiceoverScript(script).spokenText));
      const sizes = plan.chunks.map(chunk => spokenText(chunk).split(' ').length);
      // 100 words a minute is slower than any narrator, and must still fit in 11 minutes.
      expect(Math.max(...sizes) / 100).toBeLessThan(10.5);
      if (words === 1_500) expect(Math.min(...sizes)).toBeGreaterThan(500);
      expect(plan.chunks[0].turns[0].style).toBe('warm, slow');
    }
  });

  it('uses the short style, adds directions, and drops the warning sentence', () => {
    const plan = steady('Hello there.\n[STYLE: afraid]\n*Who is it?*\n[VOICE: Noah]\nMe.');
    const styles = plan.chunks.flatMap(chunk => chunk.turns.map(turn => turn.style));
    expect(styles).toEqual(['warm, slow', 'warm, slow, afraid, softer, more intimate', 'A young boy.']);
  });

  it('turns a scene break at a cut into real silence, and keeps others as cues', () => {
    const block = story(200).replace(/---/g, '').trim();
    const plan = steady(`${block}\n---\n${block}\n[SILENCE: 3 seconds]\n${block}`);
    expect(plan.chunks.map(chunk => chunk.gapMs)).toEqual([0, 1_200, 3_000]);
    expect(JSON.stringify(plan.chunks)).not.toContain('<long pause>');
    expect(JSON.stringify(steady('One.\n---\nTwo.').chunks)).toContain('<short pause>'.replace('short', 'long'));
  });

  it('handles several speakers, italics inside a sentence, and one endless sentence', () => {
    const many = steady(Array.from({ length: 30 }, (_, index) => `[VOICE: ${['Narrator', 'Noah', 'Mira'][index % 3]}]\nLine ${index} is spoken here.`).join('\n'));
    for (const chunk of many.chunks) expect(chunk.speakers.length).toBeLessThanOrEqual(2);
    expect(many.chunks.map(spokenText).join(' ').match(/Line \d+/g)).toHaveLength(30);
    const italics = steady((story(215).trim() + ' She was *really* not sure about it. ').repeat(4));
    for (const chunk of italics.chunks) expect(spokenText(chunk)).toMatch(/[.!?]["”]?$/);
    const endless = 'word '.repeat(900).trim();
    expect(steady(endless).chunks.map(spokenText).join(' ')).toBe(endless);
    expect(() => steady('[SFX: wind]')).toThrow('spoken narration');
    expect(splitSentences('Mr. Ali met J. Smith. یہ کیا ہے؟ ہاں۔ Yes.')).toEqual(['Mr. Ali met J. Smith.', 'یہ کیا ہے؟', 'ہاں۔', 'Yes.']);
  });
});

describe('audio', () => {
  it('measures loudness by the broadcast standard', () => {
    const sine = Float32Array.from({ length: RATE * 5 }, (_, index) => 0.1 * Math.sin(2 * Math.PI * 997 * index / RATE));
    // BS.1770: a full-scale 997 Hz tone in one channel reads -3.01 LUFS.
    expect(loudness(sine, RATE)).toBeCloseTo(-23.01, 1);
  });
  it('finds the pitch of low and high voices', () => {
    for (const pitch of [85, 120, 210, 300]) {
      const found = medianPitch(Float32Array.from(new Int16Array(voice(pitch, 4).slice(44).buffer), value => value / 32768), RATE);
      expect(Math.abs(12 * Math.log2(found! / pitch))).toBeLessThan(0.5);
    }
  });
  it('matches volume gently, trims ends and adds exact pauses', () => {
    const parts = [voice(110, 3, 0.1, 0.5), voice(110, 3, 0.125, 0.5), voice(110, 3, 0.1, 0.5)];
    const { blob, durationSeconds } = joinSteady(parts.map((wav, index) => ({ wav, gapMs: index * 1_000 })));
    expect(durationSeconds).toBeGreaterThan(12);
    expect(durationSeconds).toBeLessThan(12.7);
    expect(blob.size).toBe(44 + Math.round(durationSeconds * RATE) * 2);
  });
  it('reaches the same level, but never flattens a whisper', async () => {
    const levels = async (volumes: number[]) => {
      const { blob } = joinSteady(volumes.map((volume, index) => ({ wav: voice(110, 3, volume), gapMs: index ? 2_000 : 0 })));
      const all = new Uint8Array(await blob.arrayBuffer());
      const size = (all.length - 44 - (volumes.length - 1) * 96_000) / volumes.length;
      return volumes.map((_, index) => measure(wavOf(Float32Array.from(new Int16Array(all.slice(44 + index * (size + 96_000), 44 + index * (size + 96_000) + size).buffer), value => value / 32768))).loudness);
    };
    const close = await levels([0.1, 0.13, 0.1]);
    expect(Math.abs(close[0] - close[1])).toBeLessThan(0.2);
    const whisper = await levels([0.1, 0.01, 0.1]);
    expect(whisper[0] - whisper[1]).toBeCloseTo(17, 0);
  });
  it('does not clip loud parts or lose silent ones', async () => {
    const { blob } = joinSteady([{ wav: voice(110, 2, 0.3), gapMs: 0 }, { wav: wavOf(new Float32Array(RATE)), gapMs: 100 }]);
    expect(blob.size).toBeGreaterThan(44 + RATE * 2);
    expect(() => joinWavs([])).toThrow();
  });
});

describe('checks', () => {
  const part = (wav: Bytes, words = 20, speakers = ['Narrator']) => ({ words, speakers, measured: measure(wav) });
  it('stays quiet about good audio', () => {
    expect(findWarnings([110, 114, 108, 112].map(pitch => part(voice(pitch, 8, 0.2, 0.3)))).flat()).toEqual([]);
  });
  it('points out a different voice, missing words, long silence and the 11-minute limit', () => {
    const odd = findWarnings([110, 111, 140, 109].map(pitch => part(voice(pitch, 8, 0.2, 0.3))));
    expect(odd.map(list => list.length)).toEqual([0, 0, 1, 0]);
    expect(odd[2][0]).toContain('higher');
    expect(findWarnings([part(voice(110, 8, 0.2, 0.3), 200)])[0][0]).toContain('too short');
    expect(findWarnings([part(voice(110, 8, 0.2, 5))])[0].join()).toContain('silence');
    expect(findWarnings([part(voice(110, 8.16, 0.2, 0))])[0].join()).toContain('ending may be cut');
    const limit = { ...measure(voice(110, 2, 0.2, 0.3)), seconds: 655 };
    expect(findWarnings([{ words: 2_500, speakers: ['Narrator'], measured: limit }])[0][0]).toContain('11 minutes');
  });
});
