import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AUDIO_PART_SIZE, HISTORY_LIMIT } from '../src/lib/limits';
import { GEMINI_KEY, geminiAnswer, idToken, OWNER, startStudio, wav } from './harness';

let studio: Awaited<ReturnType<typeof startStudio>>;
beforeAll(async () => { studio = await startStudio(); });
afterAll(async () => { await studio.mf.dispose(); });

const speech = {
  model: 'gemini-3.8-flash-tts', speakers: [{ speaker: 'Narrator', voice: 'Charon' }],
  turns: [{ speaker: 'Narrator', text: 'Hello there.', style: 'calm' }],
};
const record = (id: string, createdAt: string) => ({
  id, createdAt, script: 'Hello', selectedProfileName: 'Narrator', voiceProfiles: [], outputUrl: 'https://evil.example/x.wav',
  durationSeconds: 1, size: 1, wordCount: 1, speechRequests: 1, speechParts: 1, audioBlocks: 1, estimatedInputTokens: 1,
  maxChunkEstimatedInputTokens: 1, providerAttempts: 1, chunksReused: 0, chunkPlan: [], provider: 'gemini',
});
async function save(audio: Buffer, createdAt = new Date().toISOString(), id: string = randomUUID()) {
  const start = await studio.call('POST', '/api/history', { record: record(id, createdAt), size: audio.length });
  expect(start.status).toBe(201);
  const { parts } = await start.json() as { parts: number };
  for (let part = 0; part < parts; part++) {
    const bytes = audio.subarray(part * AUDIO_PART_SIZE, (part + 1) * AUDIO_PART_SIZE);
    expect((await studio.call('PUT', `/api/history/${id}/parts/${part}`, new Uint8Array(bytes))).status).toBe(200);
  }
  expect((await studio.call('POST', `/api/history/${id}/finish`)).status).toBe(200);
  return id;
}

describe('the lock', () => {
  beforeEach(() => studio.setCookies(''));

  it('refuses every private call without a session', async () => {
    const id = randomUUID();
    for (const [method, path] of [
      ['GET', '/api/settings'], ['GET', '/api/gemini-key'], ['PUT', '/api/gemini-key'], ['DELETE', '/api/gemini-key'],
      ['POST', '/api/speech'], ['GET', '/api/history'], ['POST', '/api/history'], ['GET', '/api/history/' + id],
      ['DELETE', '/api/history/' + id], ['PUT', `/api/history/${id}/parts/0`], ['GET', `/api/audio/${id}.wav`],
      ['PUT', '/api/settings/profiles'], ['DELETE', '/api/sessions'], ['PUT', '/api/password'], ['DELETE', '/api/password'], ['GET', '/api/anything'],
    ]) expect((await studio.call(method, path, method === 'PUT' || method === 'POST' ? {} : undefined)).status, method + path).toBe(401);
    studio.setCookies('__Host-abekyo_session=guess');
    expect((await studio.call('GET', '/api/history')).status).toBe(401);
  });

  it('lets in only a genuine Google login of the owner', async () => {
    const stranger = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    const attempts: Array<[string, (nonce: string) => string, number]> = [
      ['another person', nonce => idToken({ nonce, email: 'thief@example.com' }), 403],
      ['unverified email', nonce => idToken({ nonce, email_verified: false }), 401],
      ['forged signature', nonce => idToken({ nonce }, {}, stranger), 401],
      ['token for another site', nonce => idToken({ nonce, aud: 'other' }), 401],
      ['wrong issuer', nonce => idToken({ nonce, iss: 'https://evil.example' }), 401],
      ['expired token', nonce => idToken({ nonce, exp: 1000 }), 401],
      ['replayed token', () => idToken({ nonce: 'old' }), 401],
      ['no algorithm', nonce => idToken({ nonce }, { alg: 'none' }), 401],
      ['garbage', () => 'a.b.c', 401],
    ];
    for (const [name, token, status] of attempts) {
      const response = await studio.call('POST', '/api/session', { credential: token(await studio.nonce()) });
      expect(response.status, name).toBe(status);
      expect(response.headers.get('set-cookie'), name).toBeNull();
    }
    const { response, session } = await studio.signIn();
    expect(response.status).toBe(200);
    for (const flag of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/']) expect(session).toContain(flag);
    expect((await studio.call('GET', '/api/history')).status).toBe(200);
  });

  it('refuses changes sent from other websites', async () => {
    await studio.signIn();
    expect((await studio.call('DELETE', '/api/gemini-key', undefined, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await studio.call('DELETE', '/api/gemini-key', undefined, { origin: '' })).status).toBe(403);
  });

  it('ends sessions on sign-out everywhere', async () => {
    await studio.signIn();
    expect((await studio.call('DELETE', '/api/sessions')).status).toBe(200);
    expect((await studio.call('GET', '/api/history')).status).toBe(401);
  });
});

describe('password login', () => {
  const salt = 'ab'.repeat(16);
  const good = '1'.repeat(64);
  const wrong = '2'.repeat(64);
  const login = (email: string, password: string, ip = '1.1.1.1') =>
    studio.call('POST', '/api/session/password', { email, password }, { 'cf-connecting-ip': ip });
  const sessionCookie = (response: Response) =>
    response.headers.getSetCookie().find(item => item.startsWith('__Host-abekyo_session='))?.split(';')[0] ?? '';
  const reset = () => studio.db.prepare('DELETE FROM login_attempts').run();
  beforeEach(async () => { await reset(); studio.setCookies(''); });

  it('does nothing until the owner sets a password', async () => {
    expect((await login(OWNER, good)).status).toBe(401);
  });

  it('can be set only after a fresh login, and signs out other devices', async () => {
    const { session: other } = await studio.signIn();
    await studio.signIn();
    await studio.db.prepare('UPDATE sessions SET created_at = created_at - 3600000').run();
    expect((await studio.call('PUT', '/api/password', { salt, password: good })).status).toBe(403);
    await studio.signIn();
    expect((await studio.call('PUT', '/api/password', { salt, password: 'plain text' })).status).toBe(400);
    expect((await studio.call('PUT', '/api/password', { salt, password: good })).status).toBe(200);
    expect((await studio.call('GET', '/api/history')).status).toBe(200);
    studio.setCookies(other.split(';')[0]);
    expect((await studio.call('GET', '/api/history')).status).toBe(401);
    expect(JSON.stringify(await studio.db.prepare('SELECT * FROM password').first())).not.toContain(good);
  });

  it('accepts only the right email with the right password', async () => {
    for (const [email, password] of [[OWNER, wrong], ['thief@example.com', good]]) {
      const response = await login(email, password);
      expect([response.status, (await response.json() as any).error, sessionCookie(response as Response)]).toEqual([401, 'Wrong email or password.', '']);
    }
    const response = await login(OWNER.toUpperCase(), good);
    expect(response.status).toBe(200);
    studio.setCookies(sessionCookie(response as Response));
    expect((await studio.call('GET', '/api/history')).status).toBe(200);
  });

  it('locks out guessing, even many at once, but never Google login', async () => {
    const burst = await Promise.all(Array.from({ length: 12 }, () => login(OWNER, wrong)));
    expect(burst.filter(item => item.status === 401).length).toBeLessThanOrEqual(5);
    expect((await login(OWNER, good)).status).toBe(429);
    expect((await login(OWNER, good, '2.2.2.2')).status).toBe(200);
    for (let index = 0; index < 30; index++) await login(OWNER, wrong, '3.3.3.' + index);
    expect((await login(OWNER, good, '4.4.4.4')).status).toBe(429);
    expect((await studio.signIn()).response.status).toBe(200);
  });

  it('keeps a used device signed in with no fixed end', async () => {
    const { session } = await studio.signIn();
    expect(session).toContain('Max-Age=34560000');
    await studio.db.prepare('UPDATE sessions SET expires_at = ?').bind(Date.now() + 86_400_000).run();
    const visit = await studio.call('GET', '/api/session');
    expect(visit.headers.get('set-cookie')).toContain('Max-Age=34560000');
    const row = await studio.db.prepare('SELECT MAX(expires_at) AS until FROM sessions').first<{ until: number }>();
    expect(row!.until).toBeGreaterThan(Date.now() + 399 * 86_400_000);
    expect((await studio.call('GET', '/api/session')).headers.get('set-cookie')).toBeNull();
  });
});

describe('the studio', () => {
  beforeAll(async () => { await studio.signIn(); });
  const freeSlot = () => studio.db.prepare('UPDATE gemini_key SET last_used_at = 0').run();

  it('stores the key encrypted and never returns it', async () => {
    expect((await (await studio.call('POST', '/api/speech', speech)).json() as any).code).toBe('NO_KEY');
    const saved = await studio.call('PUT', '/api/gemini-key', { key: GEMINI_KEY, label: 'Mine' });
    expect(saved.status).toBe(200);
    const shown = await saved.text() + await (await studio.call('GET', '/api/gemini-key')).text();
    expect(shown).not.toContain(GEMINI_KEY);
    const row = JSON.stringify(await studio.db.prepare('SELECT * FROM gemini_key').first());
    expect(row).not.toContain(GEMINI_KEY);
    expect(row).not.toContain(Buffer.from(GEMINI_KEY).toString('base64').slice(0, 20));
  });

  it('relays speech with the real key and keeps the pace', async () => {
    studio.state.gemini = () => ({ status: 200, body: geminiAnswer(120) });
    const first = await studio.call('POST', '/api/speech', speech);
    const body = JSON.parse(await first.text());
    expect(body.steps[0].content[0].data).toBe(wav(120).toString('base64'));
    const sent = studio.calls.at(-1)!;
    expect(sent.key).toBe(GEMINI_KEY);
    expect(sent.body.generation_config.speech_config).toEqual([{ voice: 'Charon' }]);
    const second = await studio.call('POST', '/api/speech', speech);
    const wait = await second.json() as any;
    expect([second.status, wait.code]).toEqual([429, 'SPACING']);
    expect(wait.retryAfterMs).toBeGreaterThan(15_000);
  });

  it('lets only one of two simultaneous requests through', async () => {
    await freeSlot();
    const before = studio.calls.length;
    const both = await Promise.all([studio.call('POST', '/api/speech', speech), studio.call('POST', '/api/speech', speech)]);
    await Promise.all(both.map(item => item.text()));
    expect(both.map(item => item.status).sort()).toEqual([200, 429]);
    expect(studio.calls.length).toBe(before + 1);
  });

  it('keeps a slow answer alive with harmless spaces', async () => {
    await freeSlot();
    studio.state.gemini = async () => { await new Promise(resolve => setTimeout(resolve, 11_000)); return { status: 200, body: geminiAnswer(1) }; };
    const text = await (await studio.call('POST', '/api/speech', speech)).text();
    expect(text.startsWith(' ')).toBe(true);
    expect(JSON.parse(text).steps).toHaveLength(1);
  });

  it('returns a take that got lost on the way without asking Google again', async () => {
    await freeSlot();
    studio.state.gemini = () => ({ status: 200, body: geminiAnswer(300) });
    const takeId = randomUUID();
    const first = await (await studio.call('POST', '/api/speech', { ...speech, takeId, retry: false })).text();
    const before = studio.calls.length;
    const again = await studio.call('POST', '/api/speech', { ...speech, takeId, retry: true });
    expect(JSON.parse(await again.text())).toEqual(JSON.parse(first));
    expect(studio.calls.length).toBe(before);
    expect((await studio.call('DELETE', '/api/speech/' + takeId)).status).toBe(200);
    await freeSlot();
    await (await studio.call('POST', '/api/speech', { ...speech, takeId, retry: true })).text();
    expect(studio.calls.length).toBe(before + 1);
    await studio.call('DELETE', '/api/speech/' + takeId);
  });

  it('keeps the take when the browser disconnects', async () => {
    await freeSlot();
    const takeId = randomUUID();
    const response = await studio.call('POST', '/api/speech', { ...speech, takeId, retry: false });
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();
    const before = studio.calls.length;
    const kv = await studio.mf.getKVNamespace('AUDIO');
    await expect.poll(async () => (await kv.list({ prefix: 'speech/' })).keys.length, { timeout: 10_000 }).toBe(1);
    const again = await studio.call('POST', '/api/speech', { ...speech, takeId, retry: true });
    expect(JSON.parse(await again.text()).steps).toHaveLength(1);
    expect(studio.calls.length).toBe(before);
    await studio.call('DELETE', '/api/speech/' + takeId);
  });

  it('still delivers audio that is too big to keep a copy of', async () => {
    await freeSlot();
    studio.state.gemini = () => ({ status: 200, body: geminiAnswer(600) });
    const text = await (await studio.call('POST', '/api/speech', { ...speech, takeId: randomUUID(), retry: false })).text();
    expect(JSON.parse(text).steps[0].content[0].data.length).toBeGreaterThan(38_000_000);
  });

  it('reports a used-up day and then stops asking Google', async () => {
    await freeSlot();
    studio.state.gemini = () => ({ status: 429, body: JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota for ' + GEMINI_KEY, details: [{ quotaId: 'RequestsPerDayPerProject' }] } }) });
    const text = await (await studio.call('POST', '/api/speech', speech)).text();
    expect(JSON.parse(text).failure.code).toBe('DAILY_QUOTA');
    expect(text).not.toContain(GEMINI_KEY);
    const before = studio.calls.length;
    await freeSlot();
    const next = await (await studio.call('POST', '/api/speech', speech)).json() as any;
    expect(next.code).toBe('DAILY_QUOTA');
    expect(studio.calls.length).toBe(before);
    await studio.db.prepare('DELETE FROM gemini_cooldowns').run();
  });

  it('marks a rejected key and recovers after a new one', async () => {
    await freeSlot();
    studio.state.gemini = () => ({ status: 400, body: JSON.stringify({ error: { message: 'API key not valid. Please pass a valid API key.' } }) });
    expect(JSON.parse(await (await studio.call('POST', '/api/speech', speech)).text()).failure.code).toBe('INVALID_KEY');
    await freeSlot();
    expect((await (await studio.call('POST', '/api/speech', speech)).json() as any).code).toBe('INVALID_KEY');
    await studio.call('PUT', '/api/gemini-key', { key: GEMINI_KEY, label: 'Mine' });
    studio.state.gemini = () => ({ status: 200, body: geminiAnswer(1) });
    expect((await studio.call('POST', '/api/speech', speech)).status).toBe(200);
  });

  it('rejects malformed speech requests', async () => {
    for (const bad of [{}, { ...speech, model: 'gpt' }, { ...speech, turns: [] }, { ...speech, speakers: [{ speaker: 'Narrator', voice: 'Nobody' }] },
      { ...speech, turns: [{ speaker: 'Ghost', text: 'hi' }] }]) expect((await studio.call('POST', '/api/speech', bad)).status).toBe(400);
  });

  it('syncs voices but only known settings', async () => {
    expect((await studio.call('PUT', '/api/settings/profiles', { value: '[1]' })).status).toBe(200);
    expect(await (await studio.call('GET', '/api/settings')).json()).toEqual({ settings: { profiles: '[1]' } });
    expect((await studio.call('PUT', '/api/settings/other', { value: 'x' })).status).toBe(404);
  });

  it('saves, plays, seeks and downloads a 10 MB recording exactly', async () => {
    const audio = wav(218);
    for (let index = 44; index < audio.length; index++) audio[index] = index % 251;
    const id = await save(audio);
    const full = await studio.call('GET', `/api/audio/${id}.wav`);
    expect(Buffer.from(await full.arrayBuffer()).equals(audio)).toBe(true);
    // Play it the way a browser does: keep asking from where the last answer ended.
    const pieces: Buffer[] = [];
    for (let at = 0; at < audio.length;) {
      const piece = await studio.call('GET', `/api/audio/${id}.wav`, undefined, { range: `bytes=${at}-` });
      expect(piece.status).toBe(206);
      pieces.push(Buffer.from(await piece.arrayBuffer()));
      at += pieces.at(-1)!.length;
    }
    expect(Buffer.concat(pieces).equals(audio)).toBe(true);
    const at = AUDIO_PART_SIZE - 5;
    const seek = await studio.call('GET', `/api/audio/${id}.wav`, undefined, { range: `bytes=${at}-${at + 2}` });
    expect(Buffer.from(await seek.arrayBuffer()).equals(audio.subarray(at, at + 3))).toBe(true);
    expect(seek.headers.get('content-range')).toBe(`bytes ${at}-${at + 2}/${audio.length}`);
    expect((await studio.call('GET', `/api/audio/${id}.wav`, undefined, { range: 'bytes=999999999-' })).status).toBe(416);
    const { records } = await (await studio.call('GET', '/api/history')).json() as any;
    expect(records[0].outputUrl).toBe(`/api/audio/${id}.wav`);
    expect((await studio.call('DELETE', '/api/history/' + id)).status).toBe(200);
    expect((await studio.call('GET', `/api/audio/${id}.wav`)).status).toBe(404);
  });

  it('does not publish an unfinished upload, and resumes it', async () => {
    const id = randomUUID();
    const audio = wav(1);
    await studio.call('POST', '/api/history', { record: record(id, new Date().toISOString()), size: audio.length });
    expect((await studio.call('POST', `/api/history/${id}/finish`)).status).toBe(409);
    expect((await studio.call('PUT', `/api/history/${id}/parts/0`, new Uint8Array(10))).status).toBe(400);
    expect((await studio.call('GET', '/api/history/' + id)).status).toBe(404);
    await save(audio, undefined, id);
    await studio.call('DELETE', '/api/history/' + id);
  });

  it('swaps in a newer version without pushing out another recording', async () => {
    const audio = wav(0.1);
    const ids: string[] = [];
    for (let index = 0; index < HISTORY_LIMIT; index++) ids.push(await save(audio, new Date(Date.UTC(2025, 0, 1, 0, index)).toISOString()));
    const newer = randomUUID();
    await studio.call('POST', '/api/history', { record: record(newer, new Date().toISOString()), size: audio.length });
    await studio.call('PUT', `/api/history/${newer}/parts/0`, new Uint8Array(audio));
    expect((await studio.call('POST', `/api/history/${newer}/finish?replaces=${ids[5]}`)).status).toBe(200);
    const { records } = await (await studio.call('GET', '/api/history')).json() as any;
    expect(records.map((item: any) => item.id).sort()).toEqual([newer, ...ids.filter(id => id !== ids[5])].sort());
    for (const item of records) await studio.call('DELETE', '/api/history/' + item.id);
  });

  it(`keeps the newest ${HISTORY_LIMIT} and deletes older audio`, async () => {
    const audio = wav(0.1);
    const ids: string[] = [];
    for (let index = 0; index < HISTORY_LIMIT + 3; index++) ids.push(await save(audio, new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString()));
    const { records } = await (await studio.call('GET', '/api/history')).json() as any;
    expect(records.map((item: any) => item.id)).toEqual(ids.slice(3).reverse());
    const kv = await studio.mf.getKVNamespace('AUDIO');
    expect((await kv.list()).keys).toHaveLength(HISTORY_LIMIT);
    expect((await studio.call('POST', '/api/history', { record: record(randomUUID(), new Date().toISOString()), size: 200 * 1024 * 1024 })).status).toBe(413);
  });
});

describe('before sign-in is set up', () => {
  it('stays locked', async () => {
    const fresh = await startStudio({ clientId: '' });
    expect(await (await fresh.call('GET', '/api/session')).json()).toEqual({ signedIn: false, clientId: '', passwordSalt: '' });
    expect((await fresh.call('POST', '/api/session', { credential: idToken() })).status).toBe(503);
    await fresh.mf.dispose();
  });
});
