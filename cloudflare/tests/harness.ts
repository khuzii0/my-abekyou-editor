import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, createSign, randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { convertV4MiniflareOptions, Miniflare, Response as MfResponse } from 'miniflare';

export const ORIGIN = 'https://voice.test';
export const OWNER = 'owner@example.com';
export const CLIENT_ID = 'client.apps.googleusercontent.com';
export const GEMINI_KEY = 'AIza-test-key-000000000000000000';
const root = path.resolve(import.meta.dirname, '..');
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

export function idToken(claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}, key = privateKey): string {
  const now = Math.floor(Date.now() / 1000);
  const body = b64({ alg: 'RS256', kid: 'test', ...header }) + '.' + b64({
    iss: 'https://accounts.google.com', aud: CLIENT_ID, iat: now, exp: now + 3600, email: OWNER, email_verified: true, ...claims,
  });
  return body + '.' + createSign('RSA-SHA256').update(body).sign(key).toString('base64url');
}

export function wav(seconds: number, value = 7): Buffer {
  const data = Buffer.alloc(Math.round(seconds * 24_000) * 2, value);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(24_000, 24); head.writeUInt32LE(48_000, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}
export const geminiAnswer = (seconds: number) => JSON.stringify({
  steps: [{ type: 'model_output', content: [{ type: 'audio', data: wav(seconds).toString('base64') }] }],
});

type Fake = (request: { key: string; body: any }) => { status: number; body: string } | Promise<{ status: number; body: string }>;

export async function startStudio(options: { clientId?: string } = {}) {
  const out = mkdtempSync(path.join(tmpdir(), 'abekyo-worker-'));
  execFileSync('npx', ['wrangler', 'deploy', '--dry-run', '--outdir', out], { cwd: root, stdio: 'pipe', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  const calls: Array<{ key: string; body: any }> = [];
  const state: { gemini: Fake } = { gemini: () => ({ status: 200, body: geminiAnswer(1) }) };
  const mf = new Miniflare(convertV4MiniflareOptions({
    name: 'studio', modules: true, script: readFileSync(path.join(out, 'index.js'), 'utf8'),
    compatibilityDate: '2026-12-01', compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'], kvNamespaces: ['AUDIO'],
    bindings: { VAULT_KEY: randomBytes(32).toString('base64'), OWNER_EMAIL: OWNER, GOOGLE_CLIENT_ID: options.clientId ?? CLIENT_ID, GEMINI_INTERVAL_MS: '20500' },
    async outboundService(request: any) {
      if (request.url.startsWith('https://www.googleapis.com/oauth2/v3/certs')) {
        return MfResponse.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test' }] }) as any;
      }
      const call = { key: request.headers.get('x-goog-api-key') ?? '', body: await request.json() };
      calls.push(call);
      const answer = await state.gemini(call);
      return new MfResponse(answer.body, { status: answer.status, headers: { 'content-type': 'application/json' } }) as any;
    },
  } as any));
  const db = await mf.getD1Database('DB');
  const sql = readdirSync(path.join(root, 'migrations')).sort()
    .map(file => readFileSync(path.join(root, 'migrations', file), 'utf8')).join('\n').replace(/--.*$/gm, '');
  for (const statement of sql.split(';')) if (statement.trim()) await db.prepare(statement).run();

  let cookies = '';
  const call = async (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) => {
    const raw = body instanceof Uint8Array;
    return await mf.dispatchFetch(ORIGIN + route, {
      method, headers: { origin: ORIGIN, cookie: cookies, ...(body && !raw ? { 'content-type': 'application/json' } : {}), ...headers },
      ...(body === undefined ? {} : { body: (raw ? body : JSON.stringify(body)) as any }),
    }) as unknown as Response;
  };
  return {
    mf, db, calls, state, call,
    setCookies: (value: string) => { cookies = value; },
    async nonce() {
      cookies = '';
      const response = await call('GET', '/api/session');
      cookies = response.headers.get('set-cookie')!.split(';')[0];
      return (await response.json() as { nonce: string }).nonce;
    },
    async signIn() {
      const response = await call('POST', '/api/session', { credential: idToken({ nonce: await this.nonce() }) });
      const session = response.headers.getSetCookie().find(item => item.startsWith('__Host-abekyo_session='))!;
      cookies = session.split(';')[0];
      return { response, session };
    },
  };
}
