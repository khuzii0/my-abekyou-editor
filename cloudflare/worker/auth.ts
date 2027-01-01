import { checkPassword, randomToken, sha256, signPassword } from './crypto';
import { HttpError, json, readJson } from './http';

const SESSION_COOKIE = '__Host-abekyo_session';
const NONCE_COOKIE = '__Host-abekyo_nonce';
/**
 * 400 days is the longest any browser keeps a cookie. Every visit starts it
 * again, so a device that is used stays signed in until it is signed out.
 */
const SESSION_SECONDS = 400 * 24 * 60 * 60;
const RENEW_AFTER_MS = 24 * 60 * 60 * 1000;
/** Changing the password needs a fresh login, not just an unlocked computer. */
const FRESH_LOGIN_MS = 15 * 60 * 1000;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const ATTEMPTS_PER_ADDRESS = 5;
const ATTEMPTS_IN_TOTAL = 30;
const NONCE_SECONDS = 60 * 60;
const GOOGLE_CERTS = 'https://www.googleapis.com/oauth2/v3/certs';

function cookie(request: Request, name: string): string {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return value.join('=');
  }
  return '';
}
function setCookie(name: string, value: string, maxAge: number): string {
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;
}

/** Changing requests must come from this site's own pages. */
export function requireSameOrigin(request: Request): void {
  if (request.method === 'GET' || request.method === 'HEAD') return;
  if (request.headers.get('origin') !== new URL(request.url).origin) {
    throw new HttpError(403, 'Cross-site requests are not allowed.');
  }
}

interface SessionRow { token_hash: string; created_at: number; expires_at: number }

async function findSession(request: Request, env: Env): Promise<SessionRow | null> {
  const token = cookie(request, SESSION_COOKIE);
  if (!token) return null;
  return env.DB.prepare('SELECT token_hash, created_at, expires_at FROM sessions WHERE token_hash = ? AND expires_at > ?')
    .bind(await sha256(token), Date.now()).first<SessionRow>();
}
export async function isSignedIn(request: Request, env: Env): Promise<boolean> {
  return await findSession(request, env) !== null;
}

/** Tells the page whether to show the app or the sign-in form. */
export async function getSession(request: Request, env: Env): Promise<Response> {
  const [session, password] = await Promise.all([
    findSession(request, env),
    env.DB.prepare('SELECT salt FROM password WHERE id = 1').first<{ salt: string }>(),
  ]);
  if (session) {
    const now = Date.now();
    const response = json({
      signedIn: true, email: env.OWNER_EMAIL, passwordSet: password !== null,
      freshLogin: session.created_at > now - FRESH_LOGIN_MS,
    });
    const expires = now + SESSION_SECONDS * 1000;
    if (session.expires_at < expires - RENEW_AFTER_MS) {
      await env.DB.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').bind(expires, session.token_hash).run();
      response.headers.append('Set-Cookie', setCookie(SESSION_COOKIE, cookie(request, SESSION_COOKIE), SESSION_SECONDS));
    }
    return response;
  }
  const clientId = env.GOOGLE_CLIENT_ID?.trim() ?? '';
  const passwordSalt = password?.salt ?? '';
  if (!clientId) return json({ signedIn: false, clientId: '', passwordSalt });
  const nonce = randomToken();
  return json({ signedIn: false, clientId, passwordSalt, nonce: await sha256(nonce) }, 200, {
    'Set-Cookie': setCookie(NONCE_COOKIE, nonce, NONCE_SECONDS),
  });
}

async function startSession(env: Env): Promise<Response> {
  const token = randomToken();
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now),
    env.DB.prepare('INSERT INTO sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)')
      .bind(await sha256(token), now, now + SESSION_SECONDS * 1000),
  ]);
  const response = json({ signedIn: true });
  response.headers.append('Set-Cookie', setCookie(SESSION_COOKIE, token, SESSION_SECONDS));
  response.headers.append('Set-Cookie', setCookie(NONCE_COOKIE, '', 0));
  return response;
}

const STRETCHED = /^[0-9a-f]{64}$/;

export async function signInWithPassword(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request, 2_000);
  const { email, password } = body;
  if (typeof email !== 'string' || typeof password !== 'string' || !STRETCHED.test(password)) {
    throw new HttpError(400, 'Enter your email and password.');
  }
  const now = Date.now();
  const address = await sha256(request.headers.get('cf-connecting-ip') ?? 'unknown');
  const blocked = async (limitReached: (count: number, limit: number) => boolean) => {
    const row = await env.DB.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(ip_hash = ?), 0) AS mine
      FROM login_attempts WHERE at > ?`).bind(address, now - ATTEMPT_WINDOW_MS).first<{ total: number; mine: number }>();
    if (row && (limitReached(row.mine, ATTEMPTS_PER_ADDRESS) || limitReached(row.total, ATTEMPTS_IN_TOTAL))) {
      throw new HttpError(429, 'Too many wrong tries. Wait 15 minutes, or sign in with Google.', { code: 'LOCKED' });
    }
  };
  await blocked((count, limit) => count >= limit);
  // Count the try before checking it, so many at once cannot slip through.
  const attempt = await env.DB.prepare('INSERT INTO login_attempts (ip_hash, at) VALUES (?, ?)').bind(address, now).run();
  await blocked((count, limit) => count > limit);

  const saved = await env.DB.prepare('SELECT verifier FROM password WHERE id = 1').first<{ verifier: string }>();
  const correct = saved !== null && await checkPassword(env.VAULT_KEY, password, saved.verifier);
  if (!correct || email.trim().toLowerCase() !== env.OWNER_EMAIL.trim().toLowerCase()) {
    console.warn(JSON.stringify({ message: 'password sign-in refused' }));
    throw new HttpError(401, 'Wrong email or password.');
  }
  await env.DB.prepare('DELETE FROM login_attempts WHERE rowid = ? OR at <= ?')
    .bind(attempt.meta.last_row_id, now - ATTEMPT_WINDOW_MS).run();
  return startSession(env);
}

async function requireFreshLogin(request: Request, env: Env): Promise<SessionRow> {
  const session = await findSession(request, env);
  if (!session || session.created_at <= Date.now() - FRESH_LOGIN_MS) {
    throw new HttpError(403, 'For safety, sign out and sign in again, then change the password within 15 minutes.', { code: 'FRESH_LOGIN' });
  }
  return session;
}
/** A new password signs out every other device. */
export async function savePassword(request: Request, env: Env): Promise<Response> {
  const session = await requireFreshLogin(request, env);
  const { salt, password } = await readJson(request, 2_000);
  if (typeof salt !== 'string' || !/^[0-9a-f]{32}$/.test(salt) || typeof password !== 'string' || !STRETCHED.test(password)) {
    throw new HttpError(400, 'Invalid password request.');
  }
  await env.DB.batch([
    env.DB.prepare('INSERT OR REPLACE INTO password (id, salt, verifier, updated_at) VALUES (1, ?, ?, ?)')
      .bind(salt, await signPassword(env.VAULT_KEY, password), Date.now()),
    env.DB.prepare('DELETE FROM sessions WHERE token_hash <> ?').bind(session.token_hash),
  ]);
  return json({ passwordSet: true });
}
export async function deletePassword(request: Request, env: Env): Promise<Response> {
  await requireFreshLogin(request, env);
  await env.DB.prepare('DELETE FROM password').run();
  return json({ passwordSet: false });
}

interface GoogleClaims {
  iss: string; aud: string; exp: number; iat: number;
  email?: string; email_verified?: boolean; nonce?: string;
}

function decodePart<T>(part: string): T {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as T;
}

/** Checks Google's signature and every claim. Returns null for anything wrong. */
export async function verifyGoogleToken(
  token: string,
  expected: { clientId: string; nonce: string; now?: number },
  loadKeys: () => Promise<Array<JsonWebKey & { kid?: string }>>,
): Promise<GoogleClaims | null> {
  const parts = token.split('.');
  if (parts.length !== 3 || token.length > 8_000) return null;
  let claims: GoogleClaims;
  let header: { alg?: string; kid?: string };
  try {
    header = decodePart(parts[0]);
    claims = decodePart(parts[1]);
  } catch {
    return null;
  }
  if (header.alg !== 'RS256' || !header.kid) return null;
  const jwk = (await loadKeys()).find(key => key.kid === header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey(
    'jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'],
  );
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5', key,
    new Uint8Array(Buffer.from(parts[2], 'base64url')), new TextEncoder().encode(parts[0] + '.' + parts[1]),
  );
  const now = (expected.now ?? Date.now()) / 1000;
  const ok = valid &&
    (claims.iss === 'https://accounts.google.com' || claims.iss === 'accounts.google.com') &&
    claims.aud === expected.clientId &&
    typeof claims.exp === 'number' && claims.exp > now - 30 &&
    claims.nonce === expected.nonce &&
    claims.email_verified === true;
  return ok ? claims : null;
}

export async function signIn(request: Request, env: Env): Promise<Response> {
  const clientId = env.GOOGLE_CLIENT_ID?.trim() ?? '';
  const owner = env.OWNER_EMAIL?.trim().toLowerCase() ?? '';
  if (!clientId || !owner) throw new HttpError(503, 'Sign-in is not set up yet.');
  const nonce = cookie(request, NONCE_COOKIE);
  const body = await readJson(request, 10_000);
  if (!nonce || typeof body.credential !== 'string') {
    throw new HttpError(400, 'This sign-in page expired. Reload it and try again.');
  }
  const claims = await verifyGoogleToken(body.credential, { clientId, nonce: await sha256(nonce) }, async () => {
    const response = await fetch(GOOGLE_CERTS, { cf: { cacheTtl: 3600, cacheEverything: true } });
    if (!response.ok) throw new HttpError(503, 'Google sign-in is unavailable right now. Try again in a minute.');
    return (await response.json<{ keys: Array<JsonWebKey & { kid?: string }> }>()).keys;
  });
  if (!claims) throw new HttpError(401, 'Google sign-in could not be verified. Reload the page and try again.');
  if (claims.email?.toLowerCase() !== owner) {
    console.warn(JSON.stringify({ message: 'sign-in refused: not the owner' }));
    throw new HttpError(403, 'This Google account does not have access to this studio.');
  }
  return startSession(env);
}

export async function signOut(request: Request, env: Env, everywhere: boolean): Promise<Response> {
  if (everywhere) await env.DB.prepare('DELETE FROM sessions').run();
  else await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(cookie(request, SESSION_COOKIE))).run();
  return json({ signedIn: false }, 200, { 'Set-Cookie': setCookie(SESSION_COOKIE, '', 0) });
}
