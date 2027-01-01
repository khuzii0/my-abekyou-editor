import { parseVoiceoverScript } from '@/lib/studio/voiceover-script';
import type { VoiceoverHistoryRecord } from '@/lib/studio/voiceover-history-types';
import { api, ApiError } from './api';
import { joinSteady, measure, type Measurement } from './audio';
import { findWarnings } from './checks';
import { chunkId, dropChunks, loadChunk, saveChunk } from './chunk-store';
import { saveToHistory } from './history';
import { makePlan, spokenText, type Mode, type Plan, type PlannedChunk, type SteadyProfile } from './plan';
import { joinWavs, readGeminiAudio, type Bytes } from './wav';

export type Phase = 'preparing' | 'waiting' | 'generating' | 'assembling' | 'saving' | 'completed' | 'failed';
export interface Progress {
  status: Phase; completedChunks: number; chunkCount: number; currentChunkIndex: number; message: string;
}
export interface SpeechRequest {
  model: string;
  speakers: Array<{ speaker: string; voice: string }>;
  turns: Array<{ speaker: string; text: string; style?: string }>;
}
export interface GenerationResult {
  url: string; durationSeconds: number; speechRequests: number; chunksReused: number;
  historyId: string | null; historyError: string;
  /** Classic mode: what the checks found, in words. */
  notes: string[];
  /** Steady mode only: the parts, to listen to and make again. */
  session: SteadySession | null;
}
export interface SteadyPart {
  chunk: PlannedChunk; id: string; text: string; words: number; speakers: string[];
  wav: Bytes; measured: Measurement; previous: { wav: Bytes; measured: Measurement } | null;
}
export interface SteadySession { parts: SteadyPart[]; record: VoiceoverHistoryRecord; historyId: string | null }
interface GenerationInput {
  id: string; mode: Mode; script: string; profiles: SteadyProfile[]; selectedProfileName: string;
  onProgress: (progress: Progress) => void;
}

const MAX_AUTOMATIC_WAIT_MS = 2 * 60 * 1000;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function requestOnce(request: SpeechRequest, takeId: string, retry: boolean): Promise<{ wav: Uint8Array<ArrayBuffer>; blocks: number }> {
  const response = await api('/api/speech', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...request, takeId, retry }),
  });
  let body: { failure?: { code: string; message: string; retryAfterMs: number } };
  try {
    body = JSON.parse(await response.text());
  } catch {
    throw new ApiError(0, 'The connection dropped while the audio was arriving.', 'TRANSIENT', 15_000);
  }
  if (body.failure) throw new ApiError(502, body.failure.message, body.failure.code, body.failure.retryAfterMs);
  const blocks = readGeminiAudio(body);
  if (!blocks.length) throw new ApiError(502, 'Gemini returned no audio for this part.', 'NO_AUDIO');
  const { blob } = joinWavs(blocks);
  return { wav: new Uint8Array(await blob.arrayBuffer()), blocks: blocks.length };
}

/**
 * Remembers which takes were asked for but never arrived, even if the tab was
 * closed. Asking again under the same id returns the copy the server kept,
 * instead of spending another Gemini request.
 */
const PENDING_KEY = 'abekyo.voiceover.pending-takes.v1';
function pendingTakes(): Record<string, string> {
  try { return JSON.parse(localStorage.getItem(PENDING_KEY) ?? '{}') as Record<string, string>; } catch { return {}; }
}
function setPending(name: string, takeId: string | null): void {
  const takes = pendingTakes();
  if (takeId) takes[name] = takeId; else delete takes[name];
  try { localStorage.setItem(PENDING_KEY, JSON.stringify(takes)); } catch { /* only a safety net */ }
}

/**
 * How often each short problem may be repeated. Google may count a request that
 * failed halfway, so those are kept few. SERVER_ERROR gets two: one with the
 * same key and one with a backup, if the server says there is one.
 */
const REPEATS: Record<string, number> = { RATE_LIMITED: 3, OFFLINE: 3, SERVER_ERROR: 2, TRANSIENT: 1 };

/** Waits for the next slot and repeats short problems. */
export async function requestSpeech(request: SpeechRequest, onWait: (message: string) => void = () => {}, name = '') {
  let attempts = 0;
  let problems = 0;
  let retry = name in pendingTakes();
  const takeId = pendingTakes()[name] ?? crypto.randomUUID();
  if (name) setPending(name, takeId);
  for (;;) {
    try {
      const result = await requestOnce(request, takeId, retry);
      if (name) setPending(name, null);
      void api('/api/speech/' + takeId, { method: 'DELETE' }).catch(() => {});
      return { ...result, attempts: attempts + 1 };
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      const pause = Math.max(1_000, error.retryAfterMs) + 250;
      if (error.code === 'SPACING') {
        onWait(`Waiting ${Math.ceil(pause / 1000)} s for the next Gemini slot…`);
        await wait(pause);
        continue;
      }
      attempts++;
      retry = true;
      // The rejected key is switched off by now, so this cannot go round in circles.
      if (error.code === 'KEY_SWITCHED') {
        onWait(error.message);
        continue;
      }
      const allowed = REPEATS[error.code] ?? (error.status === 500 ? 1 : 0);
      if (++problems > allowed || pause > MAX_AUTOMATIC_WAIT_MS) {
        if (error.code !== 'DAILY_QUOTA' && error.code !== 'RATE_LIMITED') throw error;
        const ready = new Date(Date.now() + pause).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
        throw new ApiError(error.status, `${error.message} Finished parts are kept. Try again after ${ready}.`, error.code, error.retryAfterMs);
      }
      onWait(`${error.message} Trying again in ${Math.ceil(pause / 1000)} s…`);
      await wait(pause);
    }
  }
}

function toRequest(chunk: PlannedChunk): SpeechRequest {
  return {
    model: chunk.model,
    speakers: chunk.speakers.map(({ speaker, voice }) => ({ speaker, voice })),
    turns: chunk.turns.map(turn => ({ speaker: turn.speaker, text: turn.text, ...(turn.style ? { style: turn.style } : {}) })),
  };
}

function makeRecord(input: GenerationInput, plan: Plan, wordCount: number, counts: {
  chunksReused: number; providerAttempts: number; audioBlocks: number;
}): VoiceoverHistoryRecord {
  return {
    id: input.id, createdAt: new Date().toISOString(), script: input.script,
    selectedProfileName: input.selectedProfileName,
    voiceProfiles: input.profiles.map(({ id, name, model, voice, style, steadyStyle }) =>
      ({ ...(id ? { id } : {}), name, model, voice, style, ...(steadyStyle ? { steadyStyle } : {}) })),
    outputUrl: '', durationSeconds: 0, size: 0, wordCount,
    speechRequests: plan.chunks.length, speechParts: plan.turnCount,
    estimatedInputTokens: plan.totalEstimatedTokens, maxChunkEstimatedInputTokens: plan.maxChunkEstimatedTokens,
    chunkPlan: plan.chunks.map(chunk => ({
      index: chunk.index, speakers: chunk.speakers.map(item => item.speaker), model: chunk.model,
      turns: chunk.turns.length, estimatedTokens: chunk.estimatedTokens, promptCharacters: chunk.promptCharacters,
    })),
    provider: 'gemini', ...counts,
  };
}

/** Remembers which set of takes is already online, so reopening it adds no copy. */
const SAVED_KEY = 'abekyo.voiceover.steady-saved.v1';
const signature = (parts: SteadyPart[]) => chunkId(0, parts.map(part => [part.id, part.wav.length, part.measured.loudness]));
function findSaved(key: string): string | null {
  try {
    const saved = JSON.parse(localStorage.getItem(SAVED_KEY) ?? 'null') as { key?: string; historyId?: string } | null;
    return saved?.key === key ? saved.historyId ?? null : null;
  } catch {
    return null;
  }
}

export function joinSession(session: SteadySession): { url: string; durationSeconds: number } {
  const { blob, durationSeconds } = joinSteady(session.parts.map(part => ({ wav: part.wav, gapMs: part.chunk.gapMs })));
  return { url: URL.createObjectURL(blob), durationSeconds };
}
/** Saves the current takes. A newer version takes the place of the older one. */
export async function saveSession(session: SteadySession, onProgress: (fraction: number) => void = () => {}): Promise<string> {
  const { blob, durationSeconds } = joinSteady(session.parts.map(part => ({ wav: part.wav, gapMs: part.chunk.gapMs })));
  const id = session.historyId === null ? session.record.id : crypto.randomUUID();
  const record = { ...session.record, id, createdAt: new Date().toISOString(), durationSeconds, size: blob.size };
  await saveToHistory(record, blob, onProgress, session.historyId);
  localStorage.setItem(SAVED_KEY, JSON.stringify({ key: await signature(session.parts), historyId: id }));
  return id;
}
/** Asks Gemini for one part again and keeps the old take to go back to. */
export async function redoPart(part: SteadyPart, onWait: (message: string) => void): Promise<SteadyPart> {
  const { wav } = await requestSpeech(toRequest(part.chunk), onWait, 'redo:' + part.id);
  await saveChunk(part.id, wav);
  return { ...part, wav, measured: measure(wav), previous: { wav: part.wav, measured: part.measured } };
}
export async function swapTake(part: SteadyPart): Promise<SteadyPart> {
  if (!part.previous) return part;
  await saveChunk(part.id, part.previous.wav);
  return { ...part, ...part.previous, previous: { wav: part.wav, measured: part.measured } };
}
export const forgetSession = (session: SteadySession) => dropChunks(session.parts.map(part => part.id));

/** Makes only the first part. The full voiceover then reuses it. */
export async function tryFirstPart(
  input: Omit<GenerationInput, 'id' | 'onProgress'>, onWait: (message: string) => void,
): Promise<{ url: string; seconds: number; reused: boolean }> {
  const plan = makePlan(input.mode, parseVoiceoverScript(input.script), input.profiles, input.selectedProfileName);
  const request = toRequest(plan.chunks[0]);
  const id = await chunkId(plan.chunks[0].index, request);
  const saved = await loadChunk(id);
  const wav = saved ?? (await requestSpeech(request, onWait, id)).wav;
  if (!saved) await saveChunk(id, wav);
  return { url: URL.createObjectURL(new Blob([wav], { type: 'audio/wav' })), seconds: measure(wav).seconds, reused: saved !== null };
}

export async function generateVoiceover(input: GenerationInput): Promise<GenerationResult> {
  const parsed = parseVoiceoverScript(input.script);
  const plan = makePlan(input.mode, parsed, input.profiles, input.selectedProfileName);
  const total = plan.chunks.length;
  let completed = 0;
  const report = (status: Phase, currentChunkIndex: number, message: string) =>
    input.onProgress({ status, completedChunks: completed, chunkCount: total, currentChunkIndex, message });
  const savingProgress = (fraction: number) => report('saving', total, `Saving to your online history… ${Math.round(fraction * 100)}%`);

  // Keep a phone's screen awake: browsers stop pages on a locked phone.
  const screen = await navigator.wakeLock?.request('screen').catch(() => null);
  try {
    const wavs: Bytes[] = [];
    const ids: string[] = [];
    const counts = { chunksReused: 0, providerAttempts: 0, audioBlocks: 0 };
    for (const chunk of plan.chunks) {
      const request = toRequest(chunk);
      const id = await chunkId(chunk.index, request);
      ids.push(id);
      const saved = await loadChunk(id);
      if (saved) {
        counts.chunksReused++;
        wavs.push(saved);
      } else {
        report('generating', chunk.index, `Gemini is generating audio chunk ${chunk.index} of ${total}…`);
        const result = await requestSpeech(request, message => report('waiting', chunk.index, message), id);
        counts.providerAttempts += result.attempts;
        counts.audioBlocks += result.blocks;
        wavs.push(result.wav);
        await saveChunk(id, result.wav);
      }
      completed++;
      report('preparing', chunk.index, `Audio chunk ${chunk.index} of ${total} is ready.`);
    }

    report('assembling', total, 'Checking and joining the audio…');
    const parts = plan.chunks.map((chunk, index): SteadyPart => {
      const text = spokenText(chunk);
      return {
        chunk, id: ids[index], text, words: text.split(' ').filter(Boolean).length,
        speakers: chunk.speakers.map(item => item.speaker), wav: wavs[index], measured: measure(wavs[index]), previous: null,
      };
    });
    const record = makeRecord(input, plan, parsed.wordCount, counts);
    const common = { speechRequests: total, chunksReused: counts.chunksReused };
    report('saving', total, 'Saving to your online history…');
    let historyError = '';

    if (input.mode !== 'classic') {
      const session: SteadySession = { parts, record, historyId: null };
      const joined = joinSession(session);
      session.historyId = findSaved(await signature(parts));
      try {
        session.historyId ??= await saveSession(session, savingProgress);
      } catch (error) {
        historyError = error instanceof Error ? error.message : 'Unknown error.';
      }
      return { ...common, ...joined, historyId: session.historyId, historyError, notes: [], session };
    }

    const { blob, durationSeconds } = joinWavs(wavs);
    try {
      await saveToHistory({ ...record, durationSeconds, size: blob.size }, blob, savingProgress);
      await dropChunks(ids);
    } catch (error) {
      historyError = error instanceof Error ? error.message : 'Unknown error.';
    }
    const notes = findWarnings(parts).flatMap((warnings, index) =>
      warnings.map(warning => (total > 1 ? `Chunk ${index + 1}: ` : '') + warning));
    return {
      ...common, url: URL.createObjectURL(blob), durationSeconds,
      historyId: historyError ? null : input.id, historyError, notes, session: null,
    };
  } finally {
    await screen?.release().catch(() => {});
  }
}
