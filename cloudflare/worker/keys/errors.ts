import { diagnoseGeminiResponse } from '../../../lib/studio/gemini-quota-diagnostics';

/**
 * minute, daily, limit: a quota is used up (limit: Google did not say which)
 * rejected: this key does not work; billing: the project must pay or set up
 * payment; restricted: Google blocked the project; server: a fault on Google's
 * side or on the way there; request: this text or model was refused.
 */
export type FailureKind = 'minute' | 'daily' | 'limit' | 'rejected' | 'billing' | 'restricted' | 'server' | 'request';
export interface Failure { kind: FailureKind; message: string; until: number }

const BILLING = /billing|pre-?pay|prepayment|credit balance|credits? (?:are|is) depleted|past[- ]due|outstanding balance|payment/i;
const SPENDING = /spend(?:ing)? (?:cap|limit)|pre-?pay|credit balance|credits? (?:are|is) depleted/i;
const NO_FREE_QUOTA = /\blimit:\s*0(?![\d.])/i;
const BAD_KEY = /api[ _]key[ _](?:not[ _]valid|invalid|expired|not[ _]found)|reported as leaked/i;
const RESTRICTED = /denied access|suspended|violat(?:ed|ion of)/i;

/** Names the problem. What to do about it is decided in policy.ts. */
export function kindOf(status: number, body: string, message: string, quota: 'minute' | 'daily' | 'unknown'): FailureKind {
  if (status === 402) return 'billing';
  // Google's ordinary quota message also says "check your plan and billing", so 429 has its own rules.
  if (status === 429) {
    if (SPENDING.test(message) || NO_FREE_QUOTA.test(message)) return 'billing';
    return quota === 'unknown' ? 'limit' : quota;
  }
  if (BAD_KEY.test(body)) return 'rejected';
  if (status === 401) return 'rejected';
  if (status === 403) return BILLING.test(message) ? 'billing' : RESTRICTED.test(body) ? 'restricted' : 'rejected';
  if (status === 400 && /failed_precondition/i.test(body) && BILLING.test(message)) return 'billing';
  if (status >= 500 || status === 408) return 'server';
  return 'request';
}

export async function readFailure(response: Response, model: string, apiKey: string, now = Date.now()): Promise<Failure> {
  const body = await response.clone().text();
  const found = await diagnoseGeminiResponse(response, model, now, apiKey);
  return { kind: kindOf(response.status, body, found.message, found.quotaKind), message: found.message, until: found.cooldownUntil };
}
