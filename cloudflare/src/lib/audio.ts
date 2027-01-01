import { buildWav, joinWavs, parseWav, type Bytes, type Pcm } from './wav';

/** What can be measured about one part, to point out which ones need a listen. */
export interface Measurement { seconds: number; loudness: number; pitch: number | null; longestSilence: number; endsAbruptly: boolean }

const decibels = (value: number) => value > 0 ? 20 * Math.log10(value) : -Infinity;
const isPlain = (pcm: Pcm) => pcm.format === 1 && pcm.channels === 1 && pcm.bitsPerSample === 16;

function samples(pcm: Pcm): Float32Array {
  const view = new DataView(pcm.data.buffer, pcm.data.byteOffset, pcm.data.byteLength);
  const result = new Float32Array(pcm.data.length / 2);
  for (let index = 0; index < result.length; index++) result[index] = view.getInt16(index * 2, true) / 32768;
  return result;
}
function level(audio: Float32Array, start: number, end: number): number {
  let sum = 0;
  for (let index = start; index < end; index++) sum += audio[index] * audio[index];
  return decibels(Math.sqrt(sum / Math.max(1, end - start)));
}

function biquad(audio: Float32Array, b: number[], a: number[]): Float32Array {
  const out = new Float32Array(audio.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let index = 0; index < audio.length; index++) {
    const x = audio[index];
    const y = b[0] * x + b[1] * x1 + b[2] * x2 - a[0] * y1 - a[1] * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
    out[index] = y;
  }
  return out;
}
/** Integrated loudness in LUFS (ITU-R BS.1770), which follows how loud it sounds. */
export function loudness(audio: Float32Array, rate: number): number {
  let k = Math.tan(Math.PI * 1681.974450955533 / rate);
  let q = 0.7071752369554196;
  const vh = Math.pow(10, 3.999843853973347 / 20);
  const vb = Math.pow(vh, 0.4996667741545416);
  let d = 1 + k / q + k * k;
  const shelf = biquad(audio,
    [(vh + vb * k / q + k * k) / d, 2 * (k * k - vh) / d, (vh - vb * k / q + k * k) / d],
    [2 * (k * k - 1) / d, (1 - k / q + k * k) / d]);
  k = Math.tan(Math.PI * 38.13547087602444 / rate);
  q = 0.5003270373238773;
  d = 1 + k / q + k * k;
  const weighted = biquad(shelf, [1, -2, 1], [2 * (k * k - 1) / d, (1 - k / q + k * k) / d]);

  const block = Math.round(rate * 0.4);
  const powers: number[] = [];
  for (let start = 0; start + block <= weighted.length; start += block / 4 | 0) {
    let sum = 0;
    for (let index = start; index < start + block; index++) sum += weighted[index] * weighted[index];
    powers.push(sum / block);
  }
  const lufs = (power: number) => -0.691 + 10 * Math.log10(power);
  const mean = (list: number[]) => list.reduce((sum, value) => sum + value, 0) / list.length;
  const audible = powers.filter(power => power > 0 && lufs(power) > -70);
  if (!audible.length) return -Infinity;
  const gate = lufs(mean(audible)) - 10;
  return lufs(mean(audible.filter(power => lufs(power) > gate)));
}

/** Median pitch of the voiced moments in Hz, or null when there are too few. */
export function medianPitch(audio: Float32Array, rate: number): number | null {
  const step = Math.max(1, Math.round(rate / 8_000));
  const low = new Float32Array(Math.floor(audio.length / step));
  for (let index = 0; index < low.length; index++) {
    let sum = 0;
    for (let offset = 0; offset < step; offset++) sum += audio[index * step + offset];
    low[index] = sum / step;
  }
  const lowRate = rate / step;
  const shortest = Math.floor(lowRate / 350);
  const longest = Math.ceil(lowRate / 65);
  const size = Math.round(lowRate * 0.04);
  const found: number[] = [];
  for (let start = 0; start + size + longest < low.length; start += Math.round(lowRate * 0.08)) {
    if (level(low, start, start + size) < -40) continue;
    const scores: number[] = [];
    for (let lag = shortest; lag <= longest; lag++) {
      let product = 0, first = 0, second = 0;
      for (let index = start; index < start + size; index++) {
        product += low[index] * low[index + lag];
        first += low[index] * low[index];
        second += low[index + lag] * low[index + lag];
      }
      scores.push(product / (Math.sqrt(first * second) || 1));
    }
    const top = Math.max(...scores);
    if (top < 0.75) continue;
    // The first strong peak is the pitch; later ones are its multiples.
    const at = scores.findIndex((score, index) => score > top * 0.9 && score >= (scores[index - 1] ?? -1) && score >= (scores[index + 1] ?? -1));
    if (at > 0) found.push(lowRate / (shortest + at));
  }
  if (found.length < 8) return null;
  found.sort((a, b) => a - b);
  return found[found.length >> 1];
}

export function measure(wav: Bytes): Measurement {
  const pcm = parseWav(wav);
  const seconds = pcm.data.length / pcm.byteRate;
  if (!isPlain(pcm)) return { seconds, loudness: NaN, pitch: null, longestSilence: 0, endsAbruptly: false };
  const audio = samples(pcm);
  const frame = Math.round(pcm.sampleRate * 0.02);
  let quiet = 0;
  let longest = 0;
  for (let start = 0; start + frame <= audio.length; start += frame) {
    quiet = level(audio, start, start + frame) < -50 ? quiet + 1 : 0;
    longest = Math.max(longest, quiet);
  }
  return {
    seconds, loudness: loudness(audio, pcm.sampleRate), pitch: medianPitch(audio, pcm.sampleRate),
    longestSilence: longest * 0.02, endsAbruptly: level(audio, Math.max(0, audio.length - frame * 2), audio.length) > -30,
  };
}

/** Removes silence at both ends but keeps soft breaths and word endings. */
function trim(audio: Float32Array, rate: number): Float32Array {
  const frame = Math.round(rate * 0.01);
  const loud = (start: number) => level(audio, start, Math.min(audio.length, start + frame)) > -55;
  let first = 0;
  while (first < audio.length && !loud(first)) first += frame;
  if (first >= audio.length) return audio;
  let last = Math.floor((audio.length - 1) / frame) * frame;
  while (last > first && !loud(last)) last -= frame;
  return audio.slice(Math.max(0, first - frame * 6), Math.min(audio.length, last + frame * 13));
}

/** Largest correction. More than this would flatten whispers and shouts. */
const MAX_GAIN_DB = 3;

/** Joins parts with exact pauses and brings them to the same volume. */
export function joinSteady(parts: Array<{ wav: Bytes; gapMs: number | null }>): { blob: Blob; durationSeconds: number } {
  const pcms = parts.map(part => parseWav(part.wav));
  const first = pcms[0];
  if (!first) throw new Error('There is no audio to join.');
  if (!pcms.every(pcm => isPlain(pcm) && pcm.sampleRate === first.sampleRate)) return joinWavs(parts.map(part => part.wav));
  const rate = first.sampleRate;
  const clips = pcms.map(pcm => trim(samples(pcm), rate));
  const levels = clips.map(clip => loudness(clip, rate));
  const sorted = levels.filter(Number.isFinite).sort((a, b) => a - b);
  const target = sorted[sorted.length >> 1];
  const fade = Math.round(rate * 0.005);
  const data: Bytes[] = [];
  clips.forEach((clip, index) => {
    const gap = Math.round(rate * (parts[index].gapMs ?? 0) / 1000);
    if (gap) data.push(new Uint8Array(gap * 2));
    const wanted = Number.isFinite(levels[index]) ? Math.max(-MAX_GAIN_DB, Math.min(MAX_GAIN_DB, target - levels[index])) : 0;
    let peak = 0;
    for (const value of clip) peak = Math.max(peak, Math.abs(value));
    let gain = Math.pow(10, wanted / 20);
    if (gain > 1) gain = Math.max(1, Math.min(gain, 0.97 / (peak || 1)));
    const bytes = new Uint8Array(clip.length * 2);
    const view = new DataView(bytes.buffer);
    for (let at = 0; at < clip.length; at++) {
      const edge = Math.min(1, (at + 1) / fade, (clip.length - at) / fade);
      view.setInt16(at * 2, Math.max(-32768, Math.min(32767, Math.round(clip[at] * gain * edge * 32768))), true);
    }
    data.push(bytes);
  });
  return buildWav(first, data);
}
