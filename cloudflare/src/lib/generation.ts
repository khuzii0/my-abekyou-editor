import { parseVoiceoverScript } from '@/lib/studio/voiceover-script';
import {
  planVoiceoverChunks, type VoiceoverCharacterProfile, type VoiceoverPlannedChunk,
} from '@/lib/studio/voiceover-chunk-planner';
import type { VoiceoverHistoryRecord } from '@/lib/studio/voiceover-history-types';
import { api, ApiError } from './api';
import { chunkId, dropChunks, loadChunk, saveChunk } from './chunk-store';
import { saveToHistory } from './history';
import { joinWavs, readGeminiAudio } from './wav';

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
  historySaved: boolean; historyError: string;
}

const MAX_AUTOMATIC_WAIT_MS = 2 * 60 * 1000;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function requestOnce(request: SpeechRequest): Promise<{ wav: Uint8Array<ArrayBuffer>; blocks: number }> {
  const response = await api('/api/speech', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request),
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

/** Waits for the next slot and retries short problems. Long waits are reported. */
export async function requestSpeech(request: SpeechRequest, onWait: (message: string) => void = () => {}) {
  let attempts = 0;
  let problems = 0;
  for (;;) {
    try {
      const result = await requestOnce(request);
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
      const temporary = ['RATE_LIMITED', 'TRANSIENT', 'OFFLINE'].includes(error.code) || error.status === 500;
      if (!temporary || ++problems > 3 || pause > MAX_AUTOMATIC_WAIT_MS) {
        if (error.code !== 'DAILY_QUOTA' && error.code !== 'RATE_LIMITED') throw error;
        const ready = new Date(Date.now() + pause).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
        throw new ApiError(error.status, `${error.message} Try again after ${ready}.`, error.code, error.retryAfterMs);
      }
      onWait(`${error.message} Trying again in ${Math.ceil(pause / 1000)} s…`);
      await wait(pause);
    }
  }
}

function toRequest(chunk: VoiceoverPlannedChunk): SpeechRequest {
  return {
    model: chunk.model,
    speakers: chunk.speakers.map(({ speaker, voice }) => ({ speaker, voice })),
    turns: chunk.turns.map(turn => ({ speaker: turn.speaker, text: turn.text, ...(turn.style ? { style: turn.style } : {}) })),
  };
}

export async function generateVoiceover(input: {
  id: string; script: string; profiles: VoiceoverCharacterProfile[]; selectedProfileName: string;
  onProgress: (progress: Progress) => void;
}): Promise<GenerationResult> {
  const parsed = parseVoiceoverScript(input.script);
  const plan = planVoiceoverChunks(parsed, input.profiles, input.selectedProfileName);
  const total = plan.chunks.length;
  let completed = 0;
  const report = (status: Phase, currentChunkIndex: number, message: string) =>
    input.onProgress({ status, completedChunks: completed, chunkCount: total, currentChunkIndex, message });

  // Keep a phone's screen awake: browsers stop pages on a locked phone.
  const screen = await navigator.wakeLock?.request('screen').catch(() => null);
  try {
    const wavs: Uint8Array<ArrayBuffer>[] = [];
    const ids: string[] = [];
    let chunksReused = 0;
    let providerAttempts = 0;
    let audioBlocks = 0;
    for (const chunk of plan.chunks) {
      const request = toRequest(chunk);
      const id = await chunkId(chunk.index, request);
      ids.push(id);
      const saved = await loadChunk(id);
      if (saved) {
        chunksReused++;
        wavs.push(saved);
      } else {
        report('generating', chunk.index, `Gemini is generating audio chunk ${chunk.index} of ${total}…`);
        const result = await requestSpeech(request, message => report('waiting', chunk.index, message));
        providerAttempts += result.attempts;
        audioBlocks += result.blocks;
        wavs.push(result.wav);
        await saveChunk(id, result.wav);
      }
      completed++;
      report('preparing', chunk.index, `Audio chunk ${chunk.index} of ${total} is ready.`);
    }

    report('assembling', total, 'Joining the chunks into one WAV…');
    const { blob, durationSeconds } = joinWavs(wavs);
    const record: VoiceoverHistoryRecord = {
      id: input.id, createdAt: new Date().toISOString(), script: input.script,
      selectedProfileName: input.selectedProfileName,
      voiceProfiles: input.profiles.map(({ id, name, model, voice, style }) => ({ ...(id ? { id } : {}), name, model, voice, style })),
      outputUrl: '', durationSeconds, size: blob.size, wordCount: parsed.wordCount,
      speechRequests: total, speechParts: plan.turnCount, audioBlocks,
      estimatedInputTokens: plan.totalEstimatedTokens, maxChunkEstimatedInputTokens: plan.maxChunkEstimatedTokens,
      providerAttempts, chunksReused,
      chunkPlan: plan.chunks.map(chunk => ({
        index: chunk.index, speakers: chunk.speakers.map(item => item.speaker), model: chunk.model,
        turns: chunk.turns.length, estimatedTokens: chunk.estimatedTokens, promptCharacters: chunk.promptCharacters,
      })),
      provider: 'gemini',
    };
    report('saving', total, 'Saving to your online history…');
    let historyError = '';
    try {
      await saveToHistory(record, blob, fraction => report('saving', total, `Saving to your online history… ${Math.round(fraction * 100)}%`));
      await dropChunks(ids);
    } catch (error) {
      historyError = error instanceof Error ? error.message : 'Unknown error.';
    }
    return {
      url: URL.createObjectURL(blob), durationSeconds, speechRequests: total, chunksReused,
      historySaved: !historyError, historyError,
    };
  } finally {
    await screen?.release().catch(() => {});
  }
}
