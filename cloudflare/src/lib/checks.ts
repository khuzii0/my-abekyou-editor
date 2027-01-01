import type { Measurement } from './audio';

export interface CheckedPart { words: number; speakers: string[]; measured: Measurement }

/** Gemini's output limit: 16,384 tokens at 25 tokens a second, about 655 s. */
const NEAR_LIMIT_SECONDS = 630;
const FASTEST_WORDS_PER_MINUTE = 260;
const PITCH_SEMITONES = 2;

const median = (values: number[]) => [...values].sort((a, b) => a - b)[values.length >> 1];

/** Hints, not verdicts: each one means "listen to this part". */
export function findWarnings(parts: CheckedPart[]): string[][] {
  const voices = new Map<string, number[]>();
  for (const { speakers, measured } of parts) {
    if (speakers.length !== 1 || measured.pitch === null) continue;
    voices.set(speakers[0], [...voices.get(speakers[0]) ?? [], measured.pitch]);
  }
  return parts.map(({ words, speakers, measured }) => {
    const warnings: string[] = [];
    if (measured.seconds >= NEAR_LIMIT_SECONDS) warnings.push('May be cut off: it reached Gemini’s limit of about 11 minutes.');
    else if (words >= 10 && words / (measured.seconds / 60) > FASTEST_WORDS_PER_MINUTE) warnings.push('May be cut off: the audio is too short for this text.');
    else if (measured.endsAbruptly) warnings.push('The ending may be cut.');
    if (measured.longestSilence > 4) warnings.push(`Has a silence of ${Math.round(measured.longestSilence)} seconds.`);
    const same = speakers.length === 1 ? voices.get(speakers[0]) ?? [] : [];
    if (same.length >= 3 && measured.pitch !== null) {
      const difference = 12 * Math.log2(measured.pitch / median(same));
      if (Math.abs(difference) >= PITCH_SEMITONES) warnings.push(`The voice may sound ${difference > 0 ? 'higher' : 'deeper'} than in the other parts.`);
    }
    return warnings;
  });
}
