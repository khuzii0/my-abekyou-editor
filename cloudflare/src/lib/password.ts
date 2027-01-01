/** OWASP's recommended work factor for PBKDF2 with SHA-256. */
const ITERATIONS = 600_000;
export const MIN_PASSWORD_LENGTH = 12;

const hex = (bytes: Uint8Array) => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
export const newSalt = () => hex(crypto.getRandomValues(new Uint8Array(16)));

/**
 * Turns the password into the value the server checks. The slow part runs here
 * because the free plan gives the Worker only 10 ms of CPU time per request.
 */
export async function stretchPassword(password: string, salt: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(password.normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: encoder.encode('abekyo-voice:' + salt), iterations: ITERATIONS }, key, 256,
  );
  return hex(new Uint8Array(bits));
}
