import { speechRequestFromDialogueTurns } from '../../lib/studio/gemini-voice';
import { GEMINI_PREBUILT_VOICES, GEMINI_VOICE_MODELS, type GeminiVoiceModel } from '../../lib/studio/gemini-voice-constants';
import { HttpError, json, readJson, UUID } from './http';
import { readFailure, type Failure } from './keys/errors';
import { leaseKey, type Lease } from './keys/store';

const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const HEARTBEAT_MS = 10_000;
/** Only until Google starts to answer. A slow download is never cut off. */
const TIMEOUT_MS = 600_000;
/** A finished take is kept this long, in case it never reached the browser. */
const KEEP_TAKE_SECONDS = 6 * 60 * 60;
const takeKey = (id: string) => 'speech/' + id.toLowerCase();

const AUDIO_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store, private, no-transform',
  'X-Content-Type-Options': 'nosniff',
};

interface SpeechInput {
  model: GeminiVoiceModel;
  speakers: Array<{ speaker: string; voice: string }>;
  turns: Array<{ speaker: string; text: string; style?: string }>;
}

export function parseSpeechInput(body: Record<string, unknown>): SpeechInput {
  const invalid = () => new HttpError(400, 'Invalid voice request.');
  const { model, speakers, turns } = body;
  if (typeof model !== 'string' || !GEMINI_VOICE_MODELS.some(item => item === model)) throw invalid();
  if (!Array.isArray(speakers) || speakers.length < 1 || speakers.length > 2) throw invalid();
  if (!Array.isArray(turns) || turns.length < 1 || turns.length > 2_000) throw invalid();
  return {
    model: model as GeminiVoiceModel,
    speakers: speakers.map(item => {
      if (typeof item?.speaker !== 'string' || !item.speaker.trim() || item.speaker.length > 60 ||
          !GEMINI_PREBUILT_VOICES.some(voice => voice === item.voice)) throw invalid();
      return { speaker: item.speaker, voice: item.voice as string };
    }),
    turns: turns.map(item => {
      if (typeof item?.speaker !== 'string' || typeof item.text !== 'string' || !item.text.trim() ||
          (item.style !== undefined && typeof item.style !== 'string')) throw invalid();
      return { speaker: item.speaker, text: item.text, ...(item.style ? { style: item.style as string } : {}) };
    }),
  };
}

/**
 * Sends one request to Gemini with the stored key and streams the answer back
 * untouched, so the free plan's 10 ms CPU limit is not spent decoding audio.
 *
 * Speech can take minutes. Until Google answers, a space is sent every few
 * seconds to keep the connection open; JSON ignores leading spaces. Because the
 * status line has gone out by then, failures arrive as { failure: {...} }.
 */
export async function speak(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const body = await readJson(request, 300_000);
  const input = parseSpeechInput(body);
  const takeId = typeof body.takeId === 'string' && UUID.test(body.takeId) ? body.takeId : null;
  if (takeId && body.retry === true) {
    const kept = await env.AUDIO.get(takeKey(takeId), 'stream');
    if (kept) return new Response(kept, { headers: AUDIO_HEADERS });
  }
  let payload: string;
  try {
    payload = JSON.stringify(speechRequestFromDialogueTurns(input.model, input.turns, input.speakers));
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : 'Invalid voice request.');
  }

  const lease = await leaseKey(input.model, env);
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  ctx.waitUntil(relay(writable, lease, payload, input.model, takeId, env));
  return new Response(readable, { headers: AUDIO_HEADERS });
}

/** The browser has the take, so the spare copy can go. */
export async function forgetTake(id: string, env: Env): Promise<Response> {
  await env.AUDIO.delete(takeKey(id));
  return json({ forgotten: true });
}

async function relay(
  writable: WritableStream<Uint8Array>, lease: Lease, payload: string, model: string, takeId: string | null, env: Env,
): Promise<void> {
  const writer = writable.getWriter();
  const space = new TextEncoder().encode(' ');
  let lastBeat: Promise<void> = Promise.resolve();
  const timer = setInterval(() => { lastBeat = writer.write(space).catch(() => {}); }, HEARTBEAT_MS);
  const fail = async (problem: Failure) => {
    const { code, message, retryAfterMs } = await lease.failed(problem);
    console.warn(JSON.stringify({ message: 'gemini failed', kind: problem.kind, code }));
    clearInterval(timer);
    await lastBeat;
    await writer.write(new TextEncoder().encode(JSON.stringify({ failure: { code, message, retryAfterMs } })));
    await writer.close();
  };
  let answered = false;
  const giveUp = new AbortController();
  const deadline = setTimeout(() => giveUp.abort(new DOMException('No answer', 'TimeoutError')), TIMEOUT_MS);
  try {
    const response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': lease.apiKey },
      body: payload,
      signal: giveUp.signal,
    });
    clearTimeout(deadline);
    answered = true;
    if (response.ok && response.body) {
      // Only bookkeeping: never lose finished audio over it.
      await lease.succeeded().catch(error => console.error(JSON.stringify({ message: 'call not counted', error: String(error) })));
      clearInterval(timer);
      await lastBeat;
      writer.releaseLock();
      if (!takeId) {
        await response.body.pipeTo(writable);
        return;
      }
      const [toBrowser, toKeep] = response.body.tee();
      // KV refuses values over 25 MB. Then there is simply no spare copy.
      const keep = env.AUDIO.put(takeKey(takeId), toKeep, { expirationTtl: KEEP_TAKE_SECONDS }).catch(async error => {
        console.warn(JSON.stringify({ message: 'take not kept', error: String(error) }));
        await toKeep.cancel().catch(() => {});
      });
      // If the browser goes away, still finish keeping the take.
      await Promise.all([toBrowser.pipeTo(writable).catch(() => toBrowser.cancel().catch(() => {})), keep]);
      return;
    }

    await fail(await readFailure(response, model, lease.apiKey));
  } catch (error) {
    const name = error instanceof Error ? error.name : 'unknown';
    console.warn(JSON.stringify({ message: 'gemini relay failed', error: name }));
    // Once Google has answered, a broken stream is not the key's fault.
    if (answered) {
      await writer.abort(error).catch(() => {});
      return;
    }
    // The browser may already be gone; then there is nobody left to tell.
    await fail({
      kind: 'server', until: 0,
      message: name === 'TimeoutError' ? 'Gemini took too long to answer.' : 'The connection to Gemini failed.',
    }).catch(() => {});
  } finally {
    clearTimeout(deadline);
    clearInterval(timer);
  }
}
