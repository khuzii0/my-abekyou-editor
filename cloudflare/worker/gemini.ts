import { speechRequestFromDialogueTurns } from '../../lib/studio/gemini-voice';
import { GEMINI_PREBUILT_VOICES, GEMINI_VOICE_MODELS, type GeminiVoiceModel } from '../../lib/studio/gemini-voice-constants';
import { diagnoseGeminiResponse } from '../../lib/studio/gemini-quota-diagnostics';
import { GEMINI_INTERVAL_MS } from '../src/lib/limits';
import { seal, unseal } from './crypto';
import { HttpError, json, readJson, UUID } from './http';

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

interface KeyRow {
  label: string; masked: string; iv: string; ciphertext: string; status: string; created_at: number;
  last_used_at: number; total_calls: number; ok_calls: number; last_error: string | null;
}

export async function getKey(env: Env): Promise<Response> {
  const [key, cooldowns] = await Promise.all([
    env.DB.prepare('SELECT label, masked, status, created_at, last_used_at, total_calls, ok_calls, last_error FROM gemini_key WHERE id = 1').first<KeyRow>(),
    env.DB.prepare('SELECT model, quota_kind, until FROM gemini_cooldowns WHERE until > ?').bind(Date.now())
      .all<{ model: string; quota_kind: string; until: number }>(),
  ]);
  return json({
    key: key && {
      label: key.label, masked: key.masked, status: key.status, createdAt: key.created_at,
      lastUsedAt: key.last_used_at, totalCalls: key.total_calls, okCalls: key.ok_calls, lastError: key.last_error,
      cooldowns: cooldowns.results.map(item => ({ model: item.model, quotaKind: item.quota_kind, until: item.until })),
    },
  });
}

export async function saveKey(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request, 3_000);
  const value = typeof body.key === 'string' ? body.key.trim() : '';
  const label = typeof body.label === 'string' ? body.label.trim() : '';
  if (!/^[\x21-\x7e]{20,512}$/.test(value)) throw new HttpError(400, 'Paste the complete Gemini API key, with no spaces.');
  if (!label || label.length > 80) throw new HttpError(400, 'The account name must be 1–80 characters.');
  const { iv, ciphertext } = await seal(env.VAULT_KEY, value);
  await env.DB.batch([
    env.DB.prepare(`INSERT OR REPLACE INTO gemini_key (id, label, masked, iv, ciphertext, created_at) VALUES (1, ?, ?, ?, ?, ?)`)
      .bind(label, '••••••' + value.slice(-4), iv, ciphertext, Date.now()),
    env.DB.prepare('DELETE FROM gemini_cooldowns'),
  ]);
  return getKey(env);
}

export async function deleteKey(env: Env): Promise<Response> {
  await env.DB.batch([env.DB.prepare('DELETE FROM gemini_key'), env.DB.prepare('DELETE FROM gemini_cooldowns')]);
  return json({ key: null });
}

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

  const now = Date.now();
  const cooldown = await env.DB.prepare('SELECT quota_kind, until, message FROM gemini_cooldowns WHERE model = ? AND until > ?')
    .bind(input.model, now).first<{ quota_kind: string; until: number; message: string }>();
  if (cooldown) {
    throw new HttpError(429, cooldown.message, {
      code: cooldown.quota_kind === 'daily' ? 'DAILY_QUOTA' : 'RATE_LIMITED', retryAfterMs: cooldown.until - now,
    });
  }
  // One atomic statement, so two open tabs cannot both take the same slot.
  const key = await env.DB.prepare(`UPDATE gemini_key SET last_used_at = ?1, total_calls = total_calls + 1
      WHERE id = 1 AND status = 'active' AND last_used_at <= ?1 - ?2 RETURNING iv, ciphertext`)
    .bind(now, GEMINI_INTERVAL_MS).first<{ iv: string; ciphertext: string }>();
  if (!key) {
    const row = await env.DB.prepare('SELECT status, last_used_at FROM gemini_key WHERE id = 1')
      .first<{ status: string; last_used_at: number }>();
    if (!row) throw new HttpError(409, 'Add your Gemini API key first, on the Key & login page.', { code: 'NO_KEY' });
    if (row.status !== 'active') {
      throw new HttpError(409, 'Google rejected your saved Gemini key. Replace it on the Key & login page.', { code: 'INVALID_KEY' });
    }
    throw new HttpError(429, 'Waiting for the next free Gemini slot.', {
      code: 'SPACING', retryAfterMs: Math.max(500, row.last_used_at + GEMINI_INTERVAL_MS - now),
    });
  }
  const apiKey = await unseal(env.VAULT_KEY, key.iv, key.ciphertext);

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  ctx.waitUntil(relay(writable, apiKey, payload, input.model, takeId, env));
  return new Response(readable, { headers: AUDIO_HEADERS });
}

/** The browser has the take, so the spare copy can go. */
export async function forgetTake(id: string, env: Env): Promise<Response> {
  await env.AUDIO.delete(takeKey(id));
  return json({ forgotten: true });
}

async function relay(
  writable: WritableStream<Uint8Array>, apiKey: string, payload: string, model: string, takeId: string | null, env: Env,
): Promise<void> {
  const writer = writable.getWriter();
  const space = new TextEncoder().encode(' ');
  let lastBeat: Promise<void> = Promise.resolve();
  const timer = setInterval(() => { lastBeat = writer.write(space).catch(() => {}); }, HEARTBEAT_MS);
  const fail = async (failure: Record<string, unknown>) => {
    clearInterval(timer);
    await lastBeat;
    await writer.write(new TextEncoder().encode(JSON.stringify({ failure })));
    await writer.close();
  };
  const giveUp = new AbortController();
  const deadline = setTimeout(() => giveUp.abort(new DOMException('No answer', 'TimeoutError')), TIMEOUT_MS);
  try {
    const response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: payload,
      signal: giveUp.signal,
    });
    clearTimeout(deadline);
    if (response.ok && response.body) {
      await env.DB.prepare('UPDATE gemini_key SET ok_calls = ok_calls + 1, last_error = NULL WHERE id = 1').run();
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

    const diagnostic = await diagnoseGeminiResponse(response, model, Date.now(), apiKey);
    const rejected = response.status === 401 || response.status === 403 || /api key not valid|api_key_invalid/i.test(diagnostic.message);
    const limitMessage = diagnostic.quotaKind === 'daily'
      ? 'Today\'s Gemini quota for this voice model is used up.' : 'Gemini\'s short-term limit was reached.';
    await env.DB.batch([
      env.DB.prepare('UPDATE gemini_key SET last_error = ?, status = CASE WHEN ? THEN \'invalid\' ELSE status END WHERE id = 1')
        .bind(diagnostic.message, rejected ? 1 : 0),
      ...(response.status === 429 ? [
        env.DB.prepare('INSERT OR REPLACE INTO gemini_cooldowns (model, quota_kind, until, message) VALUES (?, ?, ?, ?)')
          .bind(model, diagnostic.quotaKind, diagnostic.cooldownUntil, limitMessage),
      ] : []),
    ]);
    console.warn(JSON.stringify({ message: 'gemini refused', status: response.status, quotaKind: diagnostic.quotaKind }));
    await fail({
      code: response.status === 429 ? (diagnostic.quotaKind === 'daily' ? 'DAILY_QUOTA' : 'RATE_LIMITED')
        : rejected ? 'INVALID_KEY' : response.status >= 500 ? 'TRANSIENT' : 'REFUSED',
      message: response.status === 429 ? limitMessage : diagnostic.message,
      retryAfterMs: diagnostic.retryAfterMs,
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : 'unknown';
    console.warn(JSON.stringify({ message: 'gemini relay failed', error: name }));
    // The browser may already be gone; then there is nobody left to tell.
    await fail({
      code: 'TRANSIENT', retryAfterMs: 15_000,
      message: name === 'TimeoutError' ? 'Gemini took too long to answer.' : 'The connection to Gemini failed.',
    }).catch(() => {});
  } finally {
    clearTimeout(deadline);
    clearInterval(timer);
  }
}
