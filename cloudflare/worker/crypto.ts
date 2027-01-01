const encoder = new TextEncoder();

export function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}
export function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(Buffer.from(value, 'base64'));
}
export function randomToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
}
export async function sha256(value: string): Promise<string> {
  return Buffer.from(await crypto.subtle.digest('SHA-256', encoder.encode(value))).toString('hex');
}

async function vaultKey(secret: string): Promise<CryptoKey> {
  const raw = fromBase64(secret);
  if (raw.length !== 32) throw new Error('VAULT_KEY must be 32 bytes, base64 encoded.');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
// Binds the ciphertext to its purpose, so it cannot be reused for another field.
const CONTEXT = encoder.encode('abekyo-voice/gemini-key/v1');

export async function seal(secret: string, plain: string): Promise<{ iv: string; ciphertext: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: CONTEXT }, await vaultKey(secret), encoder.encode(plain),
  );
  return { iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(data)) };
}
export async function unseal(secret: string, iv: string, ciphertext: string): Promise<string> {
  const data = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64(iv), additionalData: CONTEXT }, await vaultKey(secret), fromBase64(ciphertext),
  );
  return new TextDecoder().decode(data);
}
