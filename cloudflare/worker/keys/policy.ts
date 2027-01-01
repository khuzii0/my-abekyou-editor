import type { Failure } from './errors';

/** What happens after a failed request. The code tells the browser whether to go on. */
export interface Decision {
  code: 'RATE_LIMITED' | 'DAILY_QUOTA' | 'KEY_SWITCHED' | 'INVALID_KEY' | 'BILLING' | 'RESTRICTED' | 'SERVER_ERROR' | 'SERVER_DOWN' | 'REFUSED';
  message: string;
  retryAfterMs: number;
  /** Cool down this Google project and try another available project for the same voice model. */
  pause: 'minute' | 'daily' | 'unknown' | null;
  /** Stop using this key until its owner replaces it or turns it on again. */
  reject: boolean;
  strikes: number;
  restMs: number;
}
export interface Situation {
  label: string;
  /** The same key already had a server error just before this one. */
  struckBefore: boolean;
  /** Another key is switched on. */
  otherActive: boolean;
  /** Another key is switched on and not resting. */
  otherRested: boolean;
}

const SERVER_RETRY_MS = 15_000;
const SERVER_REST_MS = 5 * 60_000;

/**
 * A used-up project quota is recorded against the whole project. The caller
 * then skips that project and tries another configured project, if available.
 */
export function decide(failure: Failure, now: number, at: Situation): Decision {
  const plain = { pause: null, reject: false, strikes: 0, restMs: 0, retryAfterMs: 0 } as const;
  const retryAfterMs = Math.max(0, failure.until - now);
  switch (failure.kind) {
    case 'daily':
      return { ...plain, code: 'DAILY_QUOTA', message: 'Today\'s Gemini quota for this voice model is used up.', pause: 'daily', retryAfterMs };
    case 'minute':
      return { ...plain, code: 'RATE_LIMITED', message: 'Gemini\'s per-minute limit was reached.', pause: 'minute', retryAfterMs };
    case 'limit':
      return { ...plain, code: 'RATE_LIMITED', message: 'Gemini reported a limit without saying which one.', pause: 'unknown', retryAfterMs };
    case 'rejected':
      return at.otherActive
        ? { ...plain, code: 'KEY_SWITCHED', message: `Google rejected the key “${at.label}”. Using the next key.`, reject: true }
        : { ...plain, code: 'INVALID_KEY', message: `Google rejected the key “${at.label}”. Replace it on the Key & login page.`, reject: true };
    case 'billing':
      return { ...plain, code: 'BILLING', message: `Google needs billing set up or paid for the project of “${at.label}”. Open Billing in Google AI Studio. Google said: ${failure.message}` };
    case 'restricted':
      return { ...plain, code: 'RESTRICTED', message: `Google restricted the project of “${at.label}”. Open it in Google AI Studio to see why. Google said: ${failure.message}` };
    case 'server': {
      const first = !at.struckBefore;
      const goOn = first || at.otherRested;
      return {
        ...plain, code: goOn ? 'SERVER_ERROR' : 'SERVER_DOWN',
        message: first ? 'Gemini had a temporary problem.'
          : goOn ? `Gemini failed twice with “${at.label}”. Using the next key.` : 'Gemini is having problems right now. Try again in a few minutes.',
        strikes: first ? 1 : 0, restMs: first ? 0 : SERVER_REST_MS, retryAfterMs: SERVER_RETRY_MS,
      };
    }
    case 'request':
      return { ...plain, code: 'REFUSED', message: failure.message };
  }
}
