/** What choosing a key depends on. No secrets and no database in here. */
export interface KeyState {
  id: string;
  projectId: string;
  position: number;
  status: 'active' | 'off' | 'rejected';
  lastUsedAt: number;
  /** Server errors in a row. */
  strikes: number;
  /** After repeated server errors a key rests, and the next one is preferred. */
  restUntil: number;
}
export type NoKey = 'NO_KEY' | 'ALL_REJECTED' | 'ALL_OFF';

/** A key without a project ID counts as its own project. */
export const projectOf = (key: Pick<KeyState, 'id' | 'projectId'>) =>
  key.projectId ? 'project:' + key.projectId : 'key:' + key.id;

const STRIKE_MEMORY_MS = 10 * 60_000;
export const hasRecentStrike = (key: KeyState, now: number) =>
  key.strikes > 0 && now - key.lastUsedAt < STRIKE_MEMORY_MS;

/**
 * Projects are tried in the owner's order. Inside one project, where all keys
 * share the same quota, the longest-rested key goes next.
 */
export function chooseKey<T extends KeyState>(keys: T[], now: number): T | NoKey {
  const active = keys.filter(key => key.status === 'active').sort((a, b) => a.position - b.position);
  if (!active.length) {
    return !keys.length ? 'NO_KEY' : keys.some(key => key.status === 'rejected') ? 'ALL_REJECTED' : 'ALL_OFF';
  }
  const rested = active.filter(key => key.restUntil <= now);
  // If every key is resting, trying one is still better than refusing to work.
  const pool = rested.length ? rested : active;
  const project = projectOf(pool[0]);
  const members = pool.filter(key => projectOf(key) === project);
  // One server error means: the same key gets one more try.
  return members.find(key => hasRecentStrike(key, now))
    ?? members.reduce((best, key) => key.lastUsedAt < best.lastUsedAt ? key : best);
}
