export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly code = '', readonly retryAfterMs = 0) {
    super(message);
  }
}
export const SIGNED_OUT_EVENT = 'abekyo:signed-out';

/** Every call to the Worker goes through here, so an expired login is handled once. */
export async function api(path: string, init: RequestInit = {}): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(path, { cache: 'no-store', credentials: 'same-origin', ...init });
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new ApiError(0, 'No internet connection. Check it and try again.', 'OFFLINE', 15_000);
  }
  if (response.ok) return response;
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (response.status === 401 && body.code === 'SIGNED_OUT') window.dispatchEvent(new Event(SIGNED_OUT_EVENT));
  throw new ApiError(
    response.status,
    typeof body.error === 'string' ? body.error : `The server answered with an error (${response.status}).`,
    typeof body.code === 'string' ? body.code : '',
    typeof body.retryAfterMs === 'number' ? body.retryAfterMs : 0,
  );
}
export async function apiJson<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await api(path, {
    method,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  return await response.json() as T;
}
