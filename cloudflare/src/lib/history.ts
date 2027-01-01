import type { VoiceoverHistoryRecord } from '@/lib/studio/voiceover-history-types';
import { api, apiJson, ApiError } from './api';
import { AUDIO_PART_SIZE } from './limits';

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Uploads a finished voiceover in small parts and adds it to the history. */
export async function saveToHistory(
  record: VoiceoverHistoryRecord, audio: Blob, onProgress: (fraction: number) => void = () => {},
  /** An older version of the same voiceover that this one replaces. */
  replaces: string | null = null,
): Promise<void> {
  const started = await apiJson<{ parts: number; complete: boolean }>('/api/history', 'POST', { record, size: audio.size });
  if (started.complete) return;
  for (let part = 0; part < started.parts; part++) {
    const bytes = audio.slice(part * AUDIO_PART_SIZE, (part + 1) * AUDIO_PART_SIZE, 'application/octet-stream');
    for (let attempt = 1; ; attempt++) {
      try {
        await api(`/api/history/${record.id}/parts/${part}`, { method: 'PUT', body: bytes });
        break;
      } catch (error) {
        const temporary = error instanceof ApiError && (error.status === 0 || error.status >= 500);
        if (!temporary || attempt === 3) throw error;
        await wait(attempt * 2_000);
      }
    }
    onProgress((part + 1) / started.parts);
  }
  await apiJson(`/api/history/${record.id}/finish` + (replaces ? '?replaces=' + replaces : ''), 'POST');
}
