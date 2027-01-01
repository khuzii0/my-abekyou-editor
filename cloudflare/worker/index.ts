import { MAX_SETTING_LENGTH, SETTING_NAMES } from '../src/lib/limits';
import {
  deletePassword, getSession, isSignedIn, requireSameOrigin, savePassword, signIn, signInWithPassword, signOut,
} from './auth';
import { forgetTake, speak } from './gemini';
import { deleteHistory, finishHistory, getAudio, getHistory, listHistory, putPart, startHistory } from './history';
import { HttpError, json, readJson, UUID } from './http';
import { addKey, editKey, listKeys, orderKeys, removeKey, retryPaused } from './keys/store';

async function getSettings(env: Env): Promise<Response> {
  const rows = await env.DB.prepare('SELECT name, value FROM settings').all<{ name: string; value: string }>();
  return json({ settings: Object.fromEntries(rows.results.map(row => [row.name, row.value])) });
}
async function putSetting(name: string, request: Request, env: Env): Promise<Response> {
  const body = await readJson(request, MAX_SETTING_LENGTH * 4);
  if (typeof body.value !== 'string' || body.value.length > MAX_SETTING_LENGTH) throw new HttpError(400, 'This setting is too long.');
  await env.DB.prepare('INSERT OR REPLACE INTO settings (name, value, updated_at) VALUES (?, ?, ?)').bind(name, body.value, Date.now()).run();
  return json({ saved: name });
}

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  requireSameOrigin(request);
  const { method } = request;
  const path = new URL(request.url).pathname;
  const call = method + ' ' + path;

  // The only calls that work without a session.
  if (call === 'GET /api/session') return getSession(request, env);
  if (call === 'POST /api/session') return signIn(request, env);
  if (call === 'POST /api/session/password') return signInWithPassword(request, env);

  if (!await isSignedIn(request, env)) throw new HttpError(401, 'Sign in first.', { code: 'SIGNED_OUT' });

  switch (call) {
    case 'DELETE /api/session': return signOut(request, env, false);
    case 'DELETE /api/sessions': return signOut(request, env, true);
    case 'PUT /api/password': return savePassword(request, env);
    case 'DELETE /api/password': return deletePassword(request, env);
    case 'GET /api/settings': return getSettings(env);
    case 'GET /api/gemini-keys': return listKeys(env);
    case 'POST /api/gemini-keys': return addKey(request, env);
    case 'PUT /api/gemini-keys/order': return orderKeys(request, env);
    case 'POST /api/gemini-keys/retry': return retryPaused(request, env);
    case 'POST /api/speech': return speak(request, env, ctx);
    case 'GET /api/history': return listHistory(env);
    case 'POST /api/history': return startHistory(request, env);
  }

  const setting = /^\/api\/settings\/([a-z]+)$/.exec(path);
  if (setting && method === 'PUT' && SETTING_NAMES.some(name => name === setting[1])) return putSetting(setting[1], request, env);

  const key = /^\/api\/gemini-keys\/([0-9a-f-]{36})$/.exec(path);
  if (key && UUID.test(key[1])) {
    if (method === 'PATCH') return editKey(key[1], request, env);
    if (method === 'DELETE') return removeKey(key[1], env);
  }

  const item = /^\/api\/history\/([0-9a-f-]{36})(?:\/(finish|parts\/(\d{1,3})))?$/.exec(path);
  if (item && UUID.test(item[1])) {
    const [, id, action, part] = item;
    if (!action && method === 'GET') return getHistory(id, env);
    if (!action && method === 'DELETE') return deleteHistory(id, env);
    if (action === 'finish' && method === 'POST') return finishHistory(id, new URL(request.url).searchParams.get('replaces'), env);
    if (part !== undefined && method === 'PUT') return putPart(id, Number(part), request, env);
  }
  const take = /^\/api\/speech\/([0-9a-f-]{36})$/.exec(path);
  if (take && UUID.test(take[1]) && method === 'DELETE') return forgetTake(take[1], env);
  const audio = /^\/api\/audio\/([0-9a-f-]{36})\.wav$/.exec(path);
  if (audio && method === 'GET') return getAudio(audio[1], request, env);

  throw new HttpError(404, 'Not found.');
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    try {
      return await route(request, env, ctx);
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message, ...error.extra }, error.status);
      console.error(JSON.stringify({
        message: 'request failed', path: new URL(request.url).pathname,
        error: error instanceof Error ? error.message : String(error),
      }));
      return json({ error: 'Something went wrong on the server. Try again.' }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
