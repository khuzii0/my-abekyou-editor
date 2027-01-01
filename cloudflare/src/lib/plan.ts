import type { ParsedVoiceoverScript, VoiceoverPauseSegment, VoiceoverScriptSegment, VoiceoverSpeechSegment } from '@/lib/studio/voiceover-script';
import {
  planVoiceoverChunks, type VoiceoverCharacterProfile, type VoiceoverPlannedChunk,
} from '@/lib/studio/voiceover-chunk-planner';

/**
 * classic: as few Gemini requests as possible, exactly like the desktop app.
 * steady:  short parts that end where a speaker would pause, so the voice has
 *          less room to change and one bad part can be made again.
 * saver:   the same, with long parts. About two requests for ten minutes.
 */
export type Mode = 'classic' | 'saver' | 'steady';
export const MODES: Mode[] = ['classic', 'saver', 'steady'];
export interface SteadyProfile extends VoiceoverCharacterProfile { steadyStyle?: string }
/** gapMs is the silence placed before the chunk; null joins as Gemini made it. */
export type PlannedChunk = VoiceoverPlannedChunk & { gapMs: number | null };
export interface Plan {
  chunks: PlannedChunk[]; turnCount: number; totalEstimatedTokens: number; maxChunkEstimatedTokens: number;
}

export const PART_CHARACTERS = {
  /** Listeners report a change about every 1,900 characters, so stay well below. */
  steady: 1_500,
  /** About 9 minutes even for a very slow narrator, so under Gemini's 11. */
  saver: 5_000,
};
const GAP = { sentence: 200, line: 350, paragraph: 550, speaker: 250 };
const MAX_GAP_MS = 6_000;

/** A piece of speech that is never divided, and how good a place it is to start a part. */
interface Atom { segment: VoiceoverSpeechSegment; before: VoiceoverPauseSegment[]; cutCost: number; gapMs: number }

const ABBREVIATION = /(?:^|[\s("'“‘])(?:[A-Za-z]|mr|mrs|ms|dr|prof|st|jr|sr|vs|etc|no|inc|ltd|gen|col|capt|lt|sgt|rev|e\.g|i\.e|a\.m|p\.m|u\.s|u\.k)\.$/i;
const SENTENCE_END = /[.!?…۔؟。！？।]["'”’»)\]]*$/;

export function splitSentences(text: string): string[] {
  const result: string[] = [];
  let current = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    current = current ? current + ' ' + word : word;
    if (SENTENCE_END.test(word) && !ABBREVIATION.test(current)) {
      result.push(current);
      current = '';
    }
  }
  if (current) result.push(current);
  return result;
}

function toAtoms(parsed: ParsedVoiceoverScript): { atoms: Atom[]; trailing: VoiceoverPauseSegment[] } {
  const atoms: Atom[] = [];
  let pauses: VoiceoverPauseSegment[] = [];
  for (const segment of parsed.segments) {
    if (segment.kind === 'pause') { pauses.push(segment); continue; }
    if (segment.kind === 'directive') {
      if (segment.directive === 'silence' && segment.durationMs) {
        pauses.push({
          kind: 'pause', pauseType: 'silence', durationMs: segment.durationMs,
          sourceStart: segment.sourceStart, sourceEnd: segment.sourceEnd, sourceLine: segment.sourceLine,
        });
      }
      continue;
    }
    const previous = atoms.at(-1)?.segment;
    splitSentences(segment.text).forEach((text, index) => {
      const atom: Atom = { segment: { ...segment, text }, before: [], cutCost: 300, gapMs: GAP.sentence };
      if (index === 0) {
        const silence = pauses.filter(pause => pause.pauseType === 'silence').reduce((sum, pause) => sum + pause.durationMs, 0);
        const lines = previous ? segment.sourceLine - previous.sourceLine : 0;
        if (silence) { atom.cutCost = 0; atom.gapMs = Math.min(MAX_GAP_MS, silence); }
        else if (lines > 1) { atom.cutCost = 50; atom.gapMs = GAP.paragraph; }
        else if (lines === 1) { atom.cutCost = 150; atom.gapMs = GAP.line; }
        // Italics in the middle of a sentence arrive as their own segment.
        else if (previous && !SENTENCE_END.test(previous.text)) atom.cutCost = Number.POSITIVE_INFINITY;
        atom.before = pauses;
        pauses = [];
      }
      atoms.push(atom);
    });
  }
  return { atoms, trailing: pauses };
}

/** Fewest parts first, then the most natural cuts, then similar lengths. */
function chooseCuts(atoms: Atom[], limit: number): number[] {
  const best = new Array<number>(atoms.length + 1).fill(Number.POSITIVE_INFINITY);
  const next = new Array<number>(atoms.length + 1).fill(atoms.length);
  best[atoms.length] = 0;
  for (let start = atoms.length - 1; start >= 0; start--) {
    let size = 0;
    for (let end = start + 1; end <= atoms.length; end++) {
      size += atoms[end - 1].segment.text.length + 1;
      if (size > limit && end > start + 1) break;
      const cut = end === atoms.length ? 0 : atoms[end].cutCost;
      const unused = Math.max(0, 1 - size / limit);
      const cost = 1_000 + cut + 200 * unused * unused + best[end];
      if (cost < best[start]) { best[start] = cost; next[start] = end; }
    }
    // Only an unbroken passage longer than a whole part gets here.
    if (!Number.isFinite(best[start])) { best[start] = 1e6 + best[start + 1]; next[start] = start + 1; }
  }
  const starts: number[] = [];
  for (let at = 0; at < atoms.length; at = next[at]) starts.push(at);
  return starts;
}

const steadyStyle = (style: string, direction: string, soft: boolean) =>
  [style.trim(), direction.trim(), soft ? 'softer, more intimate' : ''].filter(Boolean).join(', ');

export function makePlan(mode: Mode, parsed: ParsedVoiceoverScript, profiles: SteadyProfile[], selected: string): Plan {
  if (mode === 'classic') {
    const plan = planVoiceoverChunks(parsed, profiles, selected);
    return { ...plan, chunks: plan.chunks.map(chunk => ({ ...chunk, gapMs: null })) };
  }

  const shortProfiles = profiles.map(profile => ({ ...profile, style: profile.steadyStyle?.trim() || profile.style }));
  const { atoms, trailing } = toAtoms(parsed);
  // Lets the shared planner report a script without any speech.
  if (!atoms.length) planVoiceoverChunks(parsed, shortProfiles, selected, steadyStyle);
  const starts = chooseCuts(atoms, PART_CHARACTERS[mode]);
  const chunks: PlannedChunk[] = [];
  let turnCount = 0;
  starts.forEach((start, part) => {
    const end = starts[part + 1] ?? atoms.length;
    const segments: VoiceoverScriptSegment[] = [];
    for (let index = start; index < end; index++) {
      // Silence at a cut becomes real silence; a breath stays with the words before it.
      if (index !== start || part === 0) segments.push(...atoms[index].before);
      segments.push(atoms[index].segment);
    }
    if (end < atoms.length) segments.push(...atoms[end].before.filter(pause => pause.pauseType === 'breath'));
    else segments.push(...trailing);
    const plan = planVoiceoverChunks({ ...parsed, segments }, shortProfiles, selected, steadyStyle);
    plan.chunks.forEach((chunk, index) => chunks.push({
      ...chunk, index: chunks.length + 1,
      startTurn: chunk.startTurn + turnCount, endTurn: chunk.endTurn + turnCount,
      gapMs: chunks.length === 0 ? 0 : index === 0 ? atoms[start].gapMs : GAP.speaker,
    }));
    turnCount += plan.turnCount;
  });
  return {
    chunks, turnCount,
    totalEstimatedTokens: chunks.reduce((sum, chunk) => sum + chunk.estimatedTokens, 0),
    maxChunkEstimatedTokens: Math.max(...chunks.map(chunk => chunk.estimatedTokens)),
  };
}

const TAG = /<[^<>]*>/g;
export function spokenText(chunk: VoiceoverPlannedChunk): string {
  return chunk.turns.map(turn => turn.text.replace(TAG, ' ')).join(' ').replace(/\s+/g, ' ').trim();
}
/** Roughly 150 words a minute. Gemini cannot return more than about 11 minutes at once. */
export const estimateMinutes = (chunk: VoiceoverPlannedChunk) => spokenText(chunk).split(' ').filter(Boolean).length / 150;
