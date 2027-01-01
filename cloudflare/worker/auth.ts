import { randomToken, sha256 } from './crypto';
import { HttpError, json, readJson } from './http';

const SESSION_COOKIE = '__Host-abekyo_session';
const NONCE_COOKIE = '__Host-abekyo_nonce';
const SESSION_SECONDS = 30 * 24 * 60 * 60;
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

export async function isSignedIn(request: Request, env: Env): Promise<boolean> {
  const token = cookie(request, SESSION_COOKIE);
  if (!token) return false;
  const row = await env.DB.prepare('SELECT 1 FROM sessions WHERE token_hash = ? AND expires_at > ?')
    .bind(await sha256(token), Date.now()).first();
  return row !== null;
}

/** Tells the page whether to show the app or the sign-in button. */
export async function getSession(request: Request, env: Env): Promise<Response> {
  if (await isSignedIn(request, env)) return json({ signedIn: true });
  const clientId = env.GOOGLE_CLIENT_ID?.trim() ?? '';
  if (!clientId) return json({ signedIn: false, clientId: '' });
  const nonce = randomToken();
  return json({ signedIn: false, clientId, nonce: await sha256(nonce) }, 200, {
    'Set-Cookie': setCookie(NONCE_COOKIE, nonce, NONCE_SECONDS),
  });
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

export async function signOut(request: Request, env: Env, everywhere: boolean): Promise<Response> {
  if (everywhere) await env.DB.prepare('DELETE FROM sessions').run();
  else await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(cookie(request, SESSION_COOKIE))).run();
  return json({ signedIn: false }, 200, { 'Set-Cookie': setCookie(SESSION_COOKIE, '', 0) });
}
