import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { kindOf } from '../worker/keys/errors';
import { chooseKey, type KeyState } from '../worker/keys/select';
import { geminiAnswer, startStudio } from './harness';

const NOW = 1_800_000_000_000;
const key = (id: string, more: Partial<KeyState> = {}): KeyState =>
  ({ id, projectId: '', position: 0, status: 'active', lastUsedAt: 0, strikes: 0, restUntil: 0, ...more });
const pick = (keys: KeyState[]) => { const found = chooseKey(keys, NOW); return typeof found === 'string' ? found : found.id; };

describe('choosing a key', () => {
  it('uses the longest-rested key of the first project only', () => {
    const keys = [
      key('a', { projectId: 'one', position: 0, lastUsedAt: 50 }), key('b', { projectId: 'one', position: 2, lastUsedAt: 20 }),
      key('c', { projectId: 'two', position: 1, lastUsedAt: 0 }),
    ];
    expect(pick(keys)).toBe('b');
  });
  it('moves on when a key is off, rejected or resting', () => {
    expect(pick([key('a', { status: 'off' }), key('b', { position: 1 })])).toBe('b');
    expect(pick([key('a', { status: 'rejected' }), key('b', { position: 1 })])).toBe('b');
    expect(pick([key('a', { restUntil: NOW + 1 }), key('b', { position: 1 })])).toBe('b');
    expect(pick([key('a', { restUntil: NOW + 1 })])).toBe('a');
  });
  it('gives the same key one more try after a server error', () => {
    const keys = [key('a', { projectId: 'one', strikes: 1, lastUsedAt: NOW - 1_000 }), key('b', { projectId: 'one' })];
    expect(pick(keys)).toBe('a');
  });
  it('says why there is no key', () => {
    expect(pick([])).toBe('NO_KEY');
    expect(pick([key('a', { status: 'off' })])).toBe('ALL_OFF');
    expect(pick([key('a', { status: 'rejected' })])).toBe('ALL_REJECTED');
  });
});

describe('naming a problem', () => {
  it.each([
    [429, 'You exceeded your current quota, please check your plan and billing details.', '', 'daily', 'daily'],
    [429, 'You exceeded your current quota, please check your plan and billing details.', '', 'minute', 'minute'],
    [429, 'Resource has been exhausted (e.g. check quota).', '', 'unknown', 'limit'],
    [429, 'Quota exceeded for metric: free_tier_requests, limit: 0, model: tts', '', 'daily', 'billing'],
    [429, 'Quota exceeded for metric: free_tier_requests, limit: 10, model: tts', '', 'daily', 'daily'],
    [429, 'Your project has exceeded its monthly spending cap.', '', 'unknown', 'billing'],
    [402, 'Your Prepay credit balance is depleted.', '', 'unknown', 'billing'],
    [403, 'Your billing account has an outstanding balance.', '', 'unknown', 'billing'],
    [400, 'The free tier is not available in your country. Please enable billing.', 'FAILED_PRECONDITION', 'unknown', 'billing'],
    [400, 'User location is not supported for the API use.', 'FAILED_PRECONDITION', 'unknown', 'request'],
    [403, 'Your project has been denied access.', 'PERMISSION_DENIED', 'unknown', 'restricted'],
    [403, 'Consumer has been suspended.', 'CONSUMER_SUSPENDED', 'unknown', 'restricted'],
    [403, 'Your API key was reported as leaked. Please use another API key.', '', 'unknown', 'rejected'],
    [401, 'Invalid credentials.', '', 'unknown', 'rejected'],
    [400, 'API key not valid. Please pass a valid API key.', 'API_KEY_INVALID', 'unknown', 'rejected'],
    [400, 'Request contains an invalid argument.', 'INVALID_ARGUMENT', 'unknown', 'request'],
    [500, 'Internal error.', '', 'unknown', 'server'], [503, 'The model is overloaded.', '', 'unknown', 'server'], [504, 'Deadline.', '', 'unknown', 'server'],
  ] as const)('%i %s', (status, message, reason, quota, kind) => {
    expect(kindOf(status, JSON.stringify({ error: { message, reason } }), message, quota)).toBe(kind);
  });
});

describe('the upgrade from one key', () => {
  it('carries the saved key over unchanged', () => {
    const db = new DatabaseSync(':memory:');
    const run = (file: string) => db.exec(readFileSync(new URL('../migrations/' + file, import.meta.url), 'utf8'));
    run('0001_init.sql');
    run('0002_password_login.sql');
    db.exec(`INSERT INTO gemini_key (id, label, masked, iv, ciphertext, created_at, total_calls) VALUES (1, 'Mine', '••••••abcd', 'iv', 'secret', 5, 7)`);
    run('0003_gemini_keys.sql');
    expect({ ...db.prepare('SELECT id, label, masked, iv, ciphertext, status, created_at, total_calls FROM gemini_keys').get() }).toEqual({
      id: '00000000-0000-4000-8000-000000000001', label: 'Mine', masked: '••••••abcd', iv: 'iv', ciphertext: 'secret', status: 'active', created_at: 5, total_calls: 7,
    });
    expect(db.prepare('SELECT COUNT(*) AS n FROM gemini_key').get()).toMatchObject({ n: 1 });
  });
});

describe('keys in the Worker', () => {
  let studio: Awaited<ReturnType<typeof startStudio>>;
  const speech = (model = 'gemini-3.8-flash-tts') =>
    ({ model, speakers: [{ speaker: 'Narrator', voice: 'Charon' }], turns: [{ speaker: 'Narrator', text: 'Hello.' }] });
  const secret = (name: string) => 'AIza-' + name.padEnd(25, '0');
  const list = async () => await (await studio.call('GET', '/api/gemini-keys')).json() as any;
  const add = (name: string, projectId = '') => studio.call('POST', '/api/gemini-keys', { key: secret(name), label: name, projectId });
  const change = async (name: string, body: object) =>
    studio.call('PATCH', '/api/gemini-keys/' + (await list()).keys.find((item: any) => item.label === name).id, body);
  const freeSlot = () => studio.db.prepare('UPDATE gemini_project_pace SET last_request_at = 0').run();
  /** One request after the pace has passed: what the browser would see, and which key Google saw. */
  const ask = async (free = true, model?: string) => {
    if (free) await freeSlot();
    const before = studio.calls.length;
    const body = JSON.parse(await (await studio.call('POST', '/api/speech', speech(model))).text());
    const used = studio.calls.slice(before).map(call => call.key.slice(5).replace(/0+$/, ''));
    return { code: body.failure?.code ?? body.code ?? 'OK', used: used.join(','), message: body.failure?.message ?? body.error ?? '', retry: body.failure?.retryAfterMs ?? body.retryAfterMs };
  };
  const google = (answers: Record<string, [number, unknown]>) => {
    studio.state.gemini = ({ key: used }) => {
      const answer = answers[used.slice(5).replace(/0+$/, '')];
      return answer ? { status: answer[0], body: JSON.stringify({ error: answer[1] }) } : { status: 200, body: geminiAnswer(0.1) };
    };
  };
  const DAILY: [number, unknown] = [429, { status: 'RESOURCE_EXHAUSTED', message: 'Quota', details: [{ quotaId: 'RequestsPerDayPerProject' }] }];
  const MINUTE: [number, unknown] = [429, { message: 'Quota', details: [{ quotaId: 'RequestsPerMinutePerProject' }, { retryDelay: '30s' }] }];

  beforeAll(async () => { studio = await startStudio(); await studio.signIn(); });
  afterAll(async () => { await studio.mf.dispose(); });
  beforeEach(async () => {
    await studio.db.batch([
      studio.db.prepare('DELETE FROM gemini_keys'),
      studio.db.prepare('DELETE FROM gemini_cooldowns'),
      studio.db.prepare('DELETE FROM gemini_project_cooldowns'),
      studio.db.prepare('DELETE FROM gemini_project_pace'),
    ]);
    google({});
  });

  it('adds, edits, orders, switches off and deletes keys', async () => {
    for (const name of ['a', 'b', 'c']) expect((await add(name)).status).toBe(200);
    expect((await add('a')).status).toBe(409);
    expect((await studio.call('POST', '/api/gemini-keys', { key: 'short', label: 'x' })).status).toBe(400);
    expect((await studio.call('POST', '/api/gemini-keys', { key: `GEMINI_API_KEY="${secret('d')}"`, label: 'd' })).status).toBe(200);
    let { keys } = await list();
    expect(keys.map((item: any) => [item.label, item.inUse])).toEqual([['a', true], ['b', false], ['c', false], ['d', false]]);
    await studio.call('PUT', '/api/gemini-keys/order', { ids: [3, 0, 2, 1].map(index => keys[index].id) });
    ({ keys } = await list());
    expect(keys.map((item: any) => item.label)).toEqual(['d', 'a', 'c', 'b']);
    await change('a', { label: 'main', projectId: 'p1' });
    await change('d', { enabled: false });
    await studio.call('DELETE', '/api/gemini-keys/' + keys[2].id);
    ({ keys } = await list());
    expect(keys.map((item: any) => [item.label, item.projectId, item.status, item.inUse]))
      .toEqual([['d', '', 'off', false], ['main', 'p1', 'active', true], ['b', '', 'active', false]]);
    expect(JSON.stringify(await list())).not.toContain('AIza');
    expect((await studio.call('PATCH', '/api/gemini-keys/' + crypto.randomUUID(), { label: 'x' })).status).toBe(404);
  });

  it('stops at 30 keys', async () => {
    for (let index = 0; index < 30; index++) expect((await add('k' + String.fromCharCode(65 + index) + 'x')).status).toBe(200);
    expect((await add('toomany')).status).toBe(409);
    expect((await list()).keys).toHaveLength(30);
  });

  it('takes turns within a project while keeping a separate project slot', async () => {
    await add('a', 'one'); await add('b', 'one'); await add('c', 'two');
    expect(await ask()).toMatchObject({ code: 'OK', used: 'a' });
    expect(await ask(false)).toMatchObject({ code: 'OK', used: 'c' });
    expect(await ask(false)).toMatchObject({ code: 'SPACING', used: '' });
    await freeSlot();
    expect(await ask(false)).toMatchObject({ code: 'OK', used: 'b' });
  });

  it('keeps a separate request pace for each Google project', async () => {
    await add('a', 'one'); await add('b', 'two');
    expect(await ask()).toMatchObject({ code: 'OK', used: 'a' });
    expect(await ask(false)).toMatchObject({ code: 'OK', used: 'b' });
    expect(await ask(false)).toMatchObject({ code: 'SPACING', used: '' });
  });

  it('replaces a rejected key at once, without waiting', async () => {
    await add('a'); await add('b');
    google({ a: [400, { message: 'API key not valid. Please pass a valid API key.' }] });
    expect(await ask()).toMatchObject({ code: 'OK', used: 'a,b' });
    expect((await list()).keys.map((item: any) => item.status)).toEqual(['rejected', 'active']);
    google({ b: [401, { message: 'Invalid credentials' }] });
    expect(await ask()).toMatchObject({ code: 'INVALID_KEY', used: 'b' });
    expect(await ask()).toMatchObject({ code: 'INVALID_KEY', used: '' });
    google({});
    await change('a', { key: secret('fresh') });
    expect(await ask()).toMatchObject({ code: 'OK', used: 'fresh' });
  });

  it('fails over to another project after a server error', async () => {
    await add('a'); await add('b');
    google({ a: [503, { message: 'Overloaded' }] });
    expect(await ask()).toMatchObject({ code: 'OK', used: 'a,b' });
    google({});
    expect(await ask()).toMatchObject({ code: 'OK', used: 'a' });
  });

  it('returns a retryable slot when a single project has no backup', async () => {
    await add('a');
    google({ a: [500, { message: 'Internal' }] });
    expect(await ask()).toMatchObject({ code: 'SPACING', used: 'a' });
    google({});
    await freeSlot();
    expect(await ask()).toMatchObject({ code: 'OK', used: 'a' });
  });

  it.each([['daily', DAILY, 'DAILY_QUOTA'], ['minute', MINUTE, 'RATE_LIMITED'], ['unclear', [429, { message: 'Exhausted' }] as [number, unknown], 'RATE_LIMITED']])(
    'switches to another project after a %s quota limit and cools every sibling key', async (_name, answer, code) => {
      await add('a', 'project-one');
      await add('b', 'project-one');
      await add('c', 'project-two');
      google({ a: answer });
      const first = await ask();
      expect(first).toMatchObject({ code: 'OK', used: 'a,c' });
      const { keys, pauses } = await list();
      expect(keys.map((item: any) => [item.label, item.quotaUntil > Date.now()])).toEqual([
        ['a', true], ['b', true], ['c', false],
      ]);
      expect(pauses).toHaveLength(1);
      expect(pauses[0]).toMatchObject({ projectId: 'project-one', quotaKind: code === 'DAILY_QUOTA' ? 'daily' : expect.any(String) });
      // Ordering or adding another key cannot clear the project's cooldown.
      await studio.call('PUT', '/api/gemini-keys/order', { ids: keys.map((item: any) => item.id).reverse() });
      await add('d', 'project-one');
      expect((await list()).keys.find((item: any) => item.label === 'd').quotaUntil).toBeGreaterThan(Date.now());
    });

  it('keeps quota cooldowns separate for each TTS model', async () => {
    await add('a', 'project-one');
    await add('b', 'project-two');
    google({ a: DAILY });
    expect(await ask(true, 'gemini-3.8-flash-tts')).toMatchObject({ code: 'OK', used: 'a,b' });
    google({});
    expect(await ask(true, 'gemini-3.8-flash-lite-tts')).toMatchObject({ code: 'OK', used: 'a' });
  });

  it('tries each available project once, then reports the earliest project reset', async () => {
    await add('a', 'project-one'); await add('b', 'project-two');
    google({ a: DAILY, b: MINUTE });
    const first = await ask();
    expect(first.used).toBe('a,b');
    expect(['DAILY_QUOTA', 'RATE_LIMITED']).toContain(first.code);
    expect(first.retry).toBeGreaterThan(20_000);
    expect((await list()).pauses).toHaveLength(2);
    google({});
    expect(await ask()).toMatchObject({ code: 'RATE_LIMITED', used: '' });
  });



  it('stops on billing and restrictions, and keeps the key', async () => {
    await add('a'); await add('b');
    google({ a: [402, { message: 'Your Prepay credit balance is depleted.' }] });
    expect(await ask()).toMatchObject({ code: 'BILLING', used: 'a' });
    await studio.db.prepare('UPDATE gemini_keys SET last_used_at = 0').run();
    await freeSlot();
    google({ a: [403, { message: 'Your project has been denied access.' }] });
    expect(await ask()).toMatchObject({ code: 'RESTRICTED', used: 'a' });
    expect((await list()).keys.map((item: any) => item.status)).toEqual(['active', 'active']);
    google({});
    expect(await ask()).toMatchObject({ code: 'OK', used: 'a' });
  });
});
