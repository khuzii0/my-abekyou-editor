/** Browser version of the desktop app's WAV joining (lib/studio/voiceover-production.ts). */
export interface Pcm {
  format: number; channels: number; sampleRate: number; bitsPerSample: number;
  blockAlign: number; byteRate: number; data: Uint8Array<ArrayBuffer>;
}
export type Bytes = Uint8Array<ArrayBuffer>;

const ascii = (bytes: Bytes, start: number) => String.fromCharCode(...bytes.subarray(start, start + 4));

export function parseWav(wav: Bytes): Pcm {
  if (wav.length < 44 || ascii(wav, 0) !== 'RIFF' || ascii(wav, 8) !== 'WAVE') throw new Error('Gemini returned an invalid WAV file.');
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const end = view.getUint32(4, true) + 8;
  if (end > wav.length || end < 44) throw new Error('Gemini returned a cut-off WAV file.');
  let head: Omit<Pcm, 'data'> | null = null;
  let data: Bytes | null = null;
  for (let offset = 12; offset + 8 <= end;) {
    const kind = ascii(wav, offset);
    const length = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (start + length > end) throw new Error('Gemini returned a damaged WAV file.');
    if (kind === 'fmt ' && length >= 16) {
      head = {
        format: view.getUint16(start, true), channels: view.getUint16(start + 2, true),
        sampleRate: view.getUint32(start + 4, true), byteRate: view.getUint32(start + 8, true),
        blockAlign: view.getUint16(start + 12, true), bitsPerSample: view.getUint16(start + 14, true),
      };
    } else if (kind === 'data' && !data) {
      data = wav.subarray(start, start + length);
    }
    offset = start + length + (length % 2);
  }
  if (!head || !data?.length || !(head.format === 1 || (head.format === 3 && head.bitsPerSample === 32)) ||
      ![8, 16, 24, 32].includes(head.bitsPerSample) || ![1, 2].includes(head.channels) ||
      head.sampleRate < 8_000 || head.sampleRate > 192_000 ||
      head.blockAlign !== head.channels * head.bitsPerSample / 8 ||
      head.byteRate !== head.sampleRate * head.blockAlign || data.length % head.blockAlign !== 0) {
    throw new Error('Gemini returned an unsupported WAV format.');
  }
  return { ...head, data };
}

export function joinWavs(wavs: Bytes[]): { blob: Blob; durationSeconds: number } {
  const parts = wavs.map(parseWav);
  const first = parts[0];
  if (!first) throw new Error('There is no audio to join.');
  for (const part of parts) {
    if (part.format !== first.format || part.channels !== first.channels ||
        part.sampleRate !== first.sampleRate || part.bitsPerSample !== first.bitsPerSample) {
      throw new Error('Gemini returned audio parts in different formats.');
    }
  }
  return buildWav(first, parts.map(part => part.data));
}

/** Writes the header for audio data that is already in the given format. */
export function buildWav(first: Omit<Pcm, 'data'>, data: Bytes[]): { blob: Blob; durationSeconds: number } {
  const length = data.reduce((sum, part) => sum + part.length, 0);
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);
  const text = (at: number, value: string) => header.set([...value].map(char => char.charCodeAt(0)), at);
  text(0, 'RIFF'); view.setUint32(4, 36 + length, true);
  text(8, 'WAVEfmt '); view.setUint32(16, 16, true);
  view.setUint16(20, first.format, true); view.setUint16(22, first.channels, true);
  view.setUint32(24, first.sampleRate, true); view.setUint32(28, first.byteRate, true);
  view.setUint16(32, first.blockAlign, true); view.setUint16(34, first.bitsPerSample, true);
  text(36, 'data'); view.setUint32(40, length, true);
  return {
    blob: new Blob([header, ...data], { type: 'audio/wav' }),
    durationSeconds: length / first.byteRate,
  };
}

export function decodeBase64(value: string): Bytes {
  const native = (Uint8Array as unknown as { fromBase64?: (text: string) => Bytes }).fromBase64;
  if (native) return native.call(Uint8Array, value);
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** All audio blocks of a Gemini answer, in order. */
export function readGeminiAudio(body: unknown): Bytes[] {
  const steps = (body as { steps?: unknown } | null)?.steps;
  if (!Array.isArray(steps)) return [];
  const found: Bytes[] = [];
  for (const step of steps) {
    if (step?.type !== 'model_output' || !Array.isArray(step.content)) continue;
    for (const block of step.content) {
      if (block?.type === 'audio' && typeof block.data === 'string' && block.data) found.push(decodeBase64(block.data));
    }
  }
  return found;
}
