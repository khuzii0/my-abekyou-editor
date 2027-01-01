import { MAX_GEMINI_KEYS, MAX_GEMINI_INTERVAL_MS, MIN_GEMINI_INTERVAL_MS } from '../../src/lib/limits';
import { seal, unseal } from '../crypto';
import { HttpError, json, readJson, UUID } from '../http';
import type { Failure } from './errors';
import { decide, type Decision } from './policy';
import { chooseKey, hasRecentStrike, projectOf, type KeyState } from './select';

interface Row {
  id: string; position: number; label: string; project_id: string; masked: string; status: KeyState['status'];
  strikes: number; rest_until: number; created_at: number; last_used_at: number;
  total_calls: number; ok_calls: number; limited_calls: number; failed_calls: number; last_error: string | null;
}
interface PauseRow { model: string; quota_kind: string; until: number; message: string; key_id: string; probe: number }

const COLUMNS = 'id, position, label, project_id, masked, status, strikes, rest_until, created_at, last_used_at, total_calls, ok_calls, limited_calls, failed_calls, last_error';
const readRows = async (env: Env) => (await env.DB.prepare(`SELECT ${COLUMNS} FROM gemini_keys ORDER BY position, created_at`).all<Row>()).results;
const stateOf = (row: Row): KeyState & { label: string } => ({
  id: row.id, label: row.label, projectId: row.project_id, position: row.position, status: row.status,
  lastUsedAt: row.last_used_at, strikes: row.strikes, restUntil: row.rest_until,
});

/** The one place that sets the pace. Change GEMINI_INTERVAL_MS in wrangler.jsonc. */
export function requestGapMs(env: Env): number {
  const value = Math.floor(Number(env.GEMINI_INTERVAL_MS));
  return Number.isFinite(value) && value > 0
    ? Math.min(MAX_GEMINI_INTERVAL_MS, Math.max(MIN_GEMINI_INTERVAL_MS, value)) : MIN_GEMINI_INTERVAL_MS;
}

// ---------------------------------------------------------------- managing keys

function cleanKey(input: unknown): string {
  let key = typeof input === 'string' ? input.trim() : '';
  key = key.replace(/^(?:export\s+)?(?:GEMINI_API_KEY|GOOGLE_API_KEY)\s*=\s*/, '').replace(/^(["'])(.*)\1$/, '$2').trim();
  if (!/^[\x21-\x7e]{20,512}$/.test(key)) throw new HttpError(400, 'Paste the complete Gemini API key, with no spaces.');
  return key;
}
function cleanLabel(input: unknown): string {
  const label = typeof input === 'string' ? input.trim() : '';
  if (!label || label.length > 80 || /[\r\n]/.test(label)) throw new HttpError(400, 'The name must be 1–80 characters.');
  return label;
}
function cleanProject(input: unknown): string {
  const project = typeof input === 'string' ? input.trim() : '';
  if (project.length > 120 || /[\r\n]/.test(project)) throw new HttpError(400, 'The project ID must be at most 120 characters.');
  return project;
}
const mask = (key: string) => '••••••' + key.slice(-4);

async function refuseDuplicate(env: Env, key: string, exceptId = ''): Promise<void> {
  const twins = await env.DB.prepare('SELECT id, label, iv, ciphertext FROM gemini_keys WHERE masked = ? AND id <> ?')
    .bind(mask(key), exceptId).all<{ id: string; label: string; iv: string; ciphertext: string }>();
  for (const twin of twins.results) {
    if (await unseal(env.VAULT_KEY, twin.iv, twin.ciphertext) === key) throw new HttpError(409, `This key is already saved as “${twin.label}”.`);
  }
}

export async function listKeys(env: Env): Promise<Response> {
  const now = Date.now();
  const [rows, pauses] = await Promise.all([
    readRows(env),
    env.DB.prepare('SELECT model, quota_kind, until, key_id, probe FROM gemini_cooldowns WHERE until > ?').bind(now).all<PauseRow>(),
  ]);
  const next = chooseKey(rows.map(stateOf), now);
  const inUse = typeof next === 'string' ? null : projectOf(next);
  return json({
    gapMs: requestGapMs(env),
    keys: rows.map(row => ({
      id: row.id, label: row.label, projectId: row.project_id, masked: row.masked, status: row.status,
      inUse: row.status === 'active' && projectOf(stateOf(row)) === inUse, restUntil: row.rest_until > now ? row.rest_until : 0,
      lastUsedAt: row.last_used_at, totalCalls: row.total_calls, okCalls: row.ok_calls,
      limitedCalls: row.limited_calls, failedCalls: row.failed_calls, lastError: row.last_error,
    })),
    pauses: pauses.results.map(item => ({
      model: item.model, quotaKind: item.quota_kind, until: item.until, retrying: item.probe === 1,
      keyLabel: rows.find(row => row.id === item.key_id && row.status === 'active')?.label ?? null,
    })),
  });
}

export async function addKey(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request, 4_000);
  const key = cleanKey(body.key);
  const label = cleanLabel(body.label);
  const project = cleanProject(body.projectId);
  await refuseDuplicate(env, key);
  const { iv, ciphertext } = await seal(env.VAULT_KEY, key);
  const added = await env.DB.prepare(`INSERT INTO gemini_keys (id, position, label, project_id, masked, iv, ciphertext, created_at)
      SELECT ?, (SELECT COALESCE(MAX(position), -1) + 1 FROM gemini_keys), ?, ?, ?, ?, ?, ?
      WHERE (SELECT COUNT(*) FROM gemini_keys) < ?`)
    .bind(crypto.randomUUID(), label, project, mask(key), iv, ciphertext, Date.now(), MAX_GEMINI_KEYS).run();
  if (!added.meta.changes) throw new HttpError(409, `You can save at most ${MAX_GEMINI_KEYS} keys.`);
  return listKeys(env);
}

/** Changes only the fields that are sent. */
export async function editKey(id: string, request: Request, env: Env): Promise<Response> {
  const body = await readJson(request, 4_000);
  const steps: D1PreparedStatement[] = [];
  if ('label' in body) steps.push(env.DB.prepare('UPDATE gemini_keys SET label = ? WHERE id = ?').bind(cleanLabel(body.label), id));
  if ('projectId' in body) steps.push(env.DB.prepare('UPDATE gemini_keys SET project_id = ? WHERE id = ?').bind(cleanProject(body.projectId), id));
  if ('key' in body) {
    const key = cleanKey(body.key);
    await refuseDuplicate(env, key, id);
    const { iv, ciphertext } = await seal(env.VAULT_KEY, key);
    steps.push(
      env.DB.prepare(`UPDATE gemini_keys SET masked = ?, iv = ?, ciphertext = ?, status = 'active', strikes = 0, rest_until = 0, last_error = NULL WHERE id = ?`)
        .bind(mask(key), iv, ciphertext, id),
      // "Try again" belongs to the key that met the limit, not to its replacement.
      env.DB.prepare(`UPDATE gemini_cooldowns SET key_id = '', probe = 0 WHERE key_id = ?`).bind(id),
    );
  } else if (typeof body.enabled === 'boolean') {
    steps.push(env.DB.prepare('UPDATE gemini_keys SET status = ?, strikes = 0, rest_until = 0 WHERE id = ?').bind(body.enabled ? 'active' : 'off', id));
  }
  if (!steps.length) throw new HttpError(400, 'Nothing to change.');
  const [first] = await env.DB.batch(steps);
  if (!first.meta.changes) throw new HttpError(404, 'This key no longer exists.');
  return listKeys(env);
}

export async function removeKey(id: string, env: Env): Promise<Response> {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM gemini_keys WHERE id = ?').bind(id),
    // Also from the table that older versions used, so a deleted key is really gone.
    ...(id === LEGACY_ID ? [env.DB.prepare('DELETE FROM gemini_key')] : []),
  ]);
  return listKeys(env);
}
const LEGACY_ID = '00000000-0000-4000-8000-000000000001';

export async function orderKeys(request: Request, env: Env): Promise<Response> {
  const { ids } = await readJson(request, 4_000);
  if (!Array.isArray(ids) || ids.length > MAX_GEMINI_KEYS || new Set(ids).size !== ids.length ||
      !ids.every(id => typeof id === 'string' && UUID.test(id))) throw new HttpError(400, 'Invalid order.');
  await env.DB.prepare(`UPDATE gemini_keys SET position = COALESCE((SELECT item.key FROM json_each(?1) AS item WHERE item.value = gemini_keys.id), 1000 + position)`)
    .bind(JSON.stringify(ids)).run();
  return listKeys(env);
}

/** For a limit that was lifted early, for example by turning on billing. Only the same key may try. */
export async function retryPaused(request: Request, env: Env): Promise<Response> {
  const { model } = await readJson(request, 1_000);
  const changed = await env.DB.prepare(`UPDATE gemini_cooldowns SET probe = 1 WHERE model = ? AND until > ?
      AND key_id IN (SELECT id FROM gemini_keys WHERE status = 'active')`).bind(String(model), Date.now()).run();
  if (!changed.meta.changes) throw new HttpError(409, 'The key that reached this limit is no longer in use, so the pause stays until it ends.');
  return listKeys(env);
}

// ---------------------------------------------------------------- using keys

export interface Lease {
  apiKey: string;
  succeeded(): Promise<void>;
  /** Records the problem and says what to do next. */
  failed(failure: Failure): Promise<Decision>;
}

/** Hands out one key for one request, or explains why not. */
export async function leaseKey(model: string, env: Env): Promise<Lease> {
  const now = Date.now();
  const gap = requestGapMs(env);
  const [rows, pause] = await Promise.all([
    readRows(env),
    env.DB.prepare('SELECT model, quota_kind, until, message, key_id, probe FROM gemini_cooldowns WHERE model = ? AND until > ?')
      .bind(model, now).first<PauseRow>(),
  ]);
  const keys = rows.map(stateOf);
  const probed = pause?.probe ? keys.find(key => key.id === pause.key_id && key.status === 'active') : undefined;
  const chosen = probed ?? chooseKey(keys, now);
  if (chosen === 'NO_KEY') throw new HttpError(409, 'Add your Gemini API key first, on the Key & login page.', { code: 'NO_KEY' });
  if (chosen === 'ALL_REJECTED') throw new HttpError(409, 'Google rejected your saved Gemini keys. Replace one on the Key & login page.', { code: 'INVALID_KEY' });
  if (chosen === 'ALL_OFF') throw new HttpError(409, 'All your Gemini keys are turned off. Turn one on, on the Key & login page.', { code: 'NO_KEY' });
  if (pause && !probed) {
    throw new HttpError(429, pause.message, {
      code: pause.quota_kind === 'daily' ? 'DAILY_QUOTA' : 'RATE_LIMITED', retryAfterMs: pause.until - now,
    });
  }

  // One atomic statement, so two open tabs cannot both take the same slot.
  const slot = await env.DB.prepare('UPDATE gemini_pace SET last_request_at = ?1 WHERE id = 1 AND last_request_at <= ?1 - ?2 RETURNING id')
    .bind(now, gap).first();
  if (!slot) {
    const last = await env.DB.prepare('SELECT last_request_at FROM gemini_pace WHERE id = 1').first<number>('last_request_at');
    throw new HttpError(429, 'Waiting for the next free Gemini slot.', {
      code: 'SPACING', retryAfterMs: Math.max(500, (last ?? 0) + gap - now),
    });
  }
  const secret = await env.DB.prepare(`UPDATE gemini_keys SET last_used_at = ?, total_calls = total_calls + 1
      WHERE id = ? AND status = 'active' RETURNING iv, ciphertext`).bind(now, chosen.id).first<{ iv: string; ciphertext: string }>();
  if (!secret) throw new HttpError(429, 'The keys were just changed.', { code: 'SPACING', retryAfterMs: gap });
  const { id } = chosen;

  return {
    apiKey: await unseal(env.VAULT_KEY, secret.iv, secret.ciphertext),
    async succeeded() {
      await env.DB.batch([
        env.DB.prepare('UPDATE gemini_keys SET ok_calls = ok_calls + 1, strikes = 0, rest_until = 0, last_error = NULL WHERE id = ?').bind(id),
        env.DB.prepare('DELETE FROM gemini_cooldowns WHERE model = ? AND key_id = ? AND probe = 1').bind(model, id),
      ]);
    },
    async failed(failure) {
      const at = Date.now();
      const others = (await readRows(env)).filter(row => row.id !== id && row.status === 'active');
      const decision = decide(failure, at, {
        label: chosen.label, struckBefore: hasRecentStrike(chosen, now),
        otherActive: others.length > 0, otherRested: others.some(row => row.rest_until <= at),
      });
      const count = decision.pause ? 'limited_calls' : 'failed_calls';
      await env.DB.batch([
        env.DB.prepare(`UPDATE gemini_keys SET ${count} = ${count} + 1, last_error = ?, strikes = ?, rest_until = ?,
            status = CASE WHEN ? THEN 'rejected' ELSE status END WHERE id = ?`)
          .bind(failure.message, decision.strikes, decision.restMs ? at + decision.restMs : 0, decision.reject ? 1 : 0, id),
        ...(decision.pause ? [
          env.DB.prepare('INSERT OR REPLACE INTO gemini_cooldowns (model, quota_kind, until, message, key_id, probe) VALUES (?, ?, ?, ?, ?, 0)')
            .bind(model, decision.pause, failure.until, decision.message, id),
        ] : []),
        // A rejected key never reached the voice model, so the next key need not wait.
        ...(decision.code === 'KEY_SWITCHED' ? [
          env.DB.prepare('UPDATE gemini_pace SET last_request_at = 0 WHERE id = 1 AND last_request_at = ?').bind(now),
        ] : []),
      ]);
      return decision;
    },
  };
}
