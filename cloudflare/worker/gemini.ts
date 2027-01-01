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

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  ctx.waitUntil(relay(writable, payload, input.model, takeId, env));
  return new Response(readable, { headers: AUDIO_HEADERS });
}

/** The browser has the take, so the spare copy can go. */
export async function forgetTake(id: string, env: Env): Promise<Response> {
  await env.AUDIO.delete(takeKey(id));
  return json({ forgotten: true });
}

async function relay(
  writable: WritableStream<Uint8Array>, payload: string, model: string, takeId: string | null, env: Env,
): Promise<void> {
  const writer = writable.getWriter();
  const space = new TextEncoder().encode(' ');
  let lastBeat: Promise<void> = Promise.resolve();
  const timer = setInterval(() => { lastBeat = writer.write(space).catch(() => {}); }, HEARTBEAT_MS);
  const sendFailure = async (code: string, message: string, retryAfterMs = 0) => {
    clearInterval(timer);
    await lastBeat;
    await writer.write(new TextEncoder().encode(JSON.stringify({ failure: { code, message, retryAfterMs } })));
    await writer.close();
  };
  const attemptedProjects = new Set<string>();
  try {
    // A quota response cools the whole Google project. Try one key from each
    // other available project before returning a failure to the browser.
    for (let attempt = 0; attempt < 31; attempt++) {
      let lease: Lease;
      try {
        lease = await leaseKey(model, env, attemptedProjects);
      } catch (error) {
        if (error instanceof HttpError) {
          const code = typeof error.extra.code === 'string' ? error.extra.code : 'SERVER_ERROR';
          const retryAfterMs = typeof error.extra.retryAfterMs === 'number' ? error.extra.retryAfterMs : 0;
          await sendFailure(code, error.message, retryAfterMs);
          return;
        }
        throw error;
      }
      attemptedProjects.add(lease.projectKey);
      const giveUp = new AbortController();
      const deadline = setTimeout(() => giveUp.abort(new DOMException('No answer', 'TimeoutError')), TIMEOUT_MS);
      let answered = false;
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
          // Bookkeeping must never prevent delivery of a completed voice take.
          await lease.succeeded().catch(error => console.error(JSON.stringify({ message: 'call not counted', error: String(error) })));
          clearInterval(timer);
          await lastBeat;
          writer.releaseLock();
          if (!takeId) {
            await response.body.pipeTo(writable);
            return;
          }
          const [toBrowser, toKeep] = response.body.tee();
          const keep = env.AUDIO.put(takeKey(takeId), toKeep, { expirationTtl: KEEP_TAKE_SECONDS }).catch(async error => {
            console.warn(JSON.stringify({ message: 'take not kept', error: String(error) }));
            await toKeep.cancel().catch(() => {});
          });
          await Promise.all([toBrowser.pipeTo(writable).catch(() => toBrowser.cancel().catch(() => {})), keep]);
          return;
        }

        const problem = await readFailure(response, model, lease.apiKey);
        const decision = await lease.failed(problem);
        console.warn(JSON.stringify({ message: 'gemini failed', kind: problem.kind, code: decision.code, project: lease.projectKey }));
        if (decision.pause || decision.reject || problem.kind === 'server') {
          continue;
        }
        await sendFailure(decision.code, decision.message, decision.retryAfterMs);
        return;
      } catch (error) {
        const name = error instanceof Error ? error.name : 'unknown';
        console.warn(JSON.stringify({ message: 'gemini relay failed', error: name, project: lease.projectKey }));
        if (answered) {
          await writer.abort(error).catch(() => {});
          return;
        }
        await lease.failed({
          kind: 'server', until: Date.now() + 15_000,
          message: name === 'TimeoutError' ? 'Gemini took too long to answer.' : 'The connection to Gemini failed.',
        }).catch(() => {});
      } finally {
        clearTimeout(deadline);
      }
    }
    await sendFailure('RATE_LIMITED', 'No additional Gemini project is currently available. Retry this voiceover after a project quota or request slot resets.', 60_000);
  } catch (error) {
    console.error(JSON.stringify({ message: 'Gemini failover ended unexpectedly', error: error instanceof Error ? error.message : String(error) }));
    await sendFailure('SERVER_ERROR', 'Gemini voice generation could not finish. Retry the voiceover; completed parts are kept.', 15_000).catch(() => {});
  } finally {
    clearInterval(timer);
  }
}
