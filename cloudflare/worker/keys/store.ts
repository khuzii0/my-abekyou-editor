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
interface ProjectCooldownRow {
  model: string; project_key: string; project_id: string; quota_kind: string; until: number; message: string; key_id: string;
}
interface ProjectPaceRow { project_key: string; last_request_at: number }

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
    env.DB.prepare('SELECT model, project_key, project_id, quota_kind, until, message, key_id FROM gemini_project_cooldowns WHERE until > ? ORDER BY until')
      .bind(now).all<ProjectCooldownRow>(),
  ]);
  const cooldownByProject = new Map<string, ProjectCooldownRow>();
  for (const item of pauses.results) {
    const previous = cooldownByProject.get(item.project_key);
    if (!previous || item.until > previous.until) cooldownByProject.set(item.project_key, item);
  }
  const next = chooseKey(rows.filter(row => row.status === 'active').map(stateOf), now);
  const inUse = typeof next === 'string' ? null : projectOf(next);
  return json({
    gapMs: requestGapMs(env),
    keys: rows.map(row => {
      const cooldown = cooldownByProject.get(projectOf(stateOf(row)));
      return {
        id: row.id, label: row.label, projectId: row.project_id, masked: row.masked, status: row.status,
        inUse: row.status === 'active' && projectOf(stateOf(row)) === inUse,
        restUntil: row.rest_until > now ? row.rest_until : 0,
        quotaUntil: cooldown?.until ?? 0, quotaKind: cooldown?.quota_kind ?? '',
        lastUsedAt: row.last_used_at, totalCalls: row.total_calls, okCalls: row.ok_calls,
        limitedCalls: row.limited_calls, failedCalls: row.failed_calls, lastError: row.last_error,
      };
    }),
    pauses: pauses.results.map(item => ({
      model: item.model, quotaKind: item.quota_kind, until: item.until, projectId: item.project_id, projectKey: item.project_key,
      projectLabel: item.project_id || rows.find(row => projectOf(stateOf(row)) === item.project_key)?.label || 'Unnamed project',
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
  if ('projectId' in body) {
    const projectId = cleanProject(body.projectId);
    const projectKey = projectId ? 'project:' + projectId : 'key:' + id;
    steps.push(
      env.DB.prepare('UPDATE gemini_keys SET project_id = ? WHERE id = ?').bind(projectId, id),
      env.DB.prepare('INSERT OR IGNORE INTO gemini_project_pace (project_key, last_request_at) SELECT ?, COALESCE(MAX(last_used_at), 0) FROM gemini_keys WHERE CASE WHEN project_id <> \'\' THEN \'project:\' || project_id ELSE \'key:\' || id END = ?')
        .bind(projectKey, projectKey),
    );
  }
  if ('key' in body) {
    const key = cleanKey(body.key);
    await refuseDuplicate(env, key, id);
    const { iv, ciphertext } = await seal(env.VAULT_KEY, key);
    steps.push(
      env.DB.prepare(`UPDATE gemini_keys SET masked = ?, iv = ?, ciphertext = ?, status = 'active', strikes = 0, rest_until = 0, last_error = NULL WHERE id = ?`)
        .bind(mask(key), iv, ciphertext, id),
      // Project-level quota cooldowns remain in force when a key is replaced.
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


// ---------------------------------------------------------------- using keys

export interface Lease {
  id: string;
  label: string;
  projectKey: string;
  apiKey: string;
  succeeded(): Promise<void>;
  /** Records a provider outcome and shares quota cooldowns across this whole project. */
  failed(failure: Failure): Promise<Decision>;
}

function nextProjectReadyAt(members: Row[], cooldown: ProjectCooldownRow | undefined, lastRequestAt: number, gap: number): number {
  const earliestRest = Math.min(...members.map(row => row.rest_until));
  return Math.max(cooldown?.until ?? 0, lastRequestAt ? lastRequestAt + gap : 0, earliestRest);
}

/** Hands out a key from the next available project. Keys in one project share one quota and one pace. */
export async function leaseKey(model: string, env: Env, excludedProjects: ReadonlySet<string> = new Set()): Promise<Lease> {
  const now = Date.now();
  const gap = requestGapMs(env);
  const [rows, cooldownResult, paceResult] = await Promise.all([
    readRows(env),
    env.DB.prepare('SELECT model, project_key, project_id, quota_kind, until, message, key_id FROM gemini_project_cooldowns WHERE model = ? AND until > ?')
      .bind(model, now).all<ProjectCooldownRow>(),
    env.DB.prepare('SELECT project_key, last_request_at FROM gemini_project_pace').all<ProjectPaceRow>(),
  ]);
  if (!rows.length) throw new HttpError(409, 'Add your Gemini API key first, on the Key & login page.', { code: 'NO_KEY' });
  const active = rows.filter(row => row.status === 'active');
  if (!active.length) {
    const rejected = rows.some(row => row.status === 'rejected');
    throw new HttpError(409, rejected
      ? 'Google rejected your saved Gemini keys. Replace a key on the Key & login page.'
      : 'All your Gemini keys are turned off. Turn one on, on the Key & login page.',
      { code: rejected ? 'INVALID_KEY' : 'NO_KEY' });
  }

  const cooldowns = new Map(cooldownResult.results.map(item => [item.project_key, item]));
  const paces = new Map(paceResult.results.map(item => [item.project_key, item.last_request_at]));
  const groups = Array.from(new Set(active.map(row => projectOf(stateOf(row)))));
  const options = groups.map(projectKey => {
    const members = active.filter(row => projectOf(stateOf(row)) === projectKey);
    const cooldown = cooldowns.get(projectKey);
    const lastRequestAt = paces.get(projectKey) ?? 0;
    const readyAt = nextProjectReadyAt(members, cooldown, lastRequestAt, gap);
    return { projectKey, members, cooldown, lastRequestAt, readyAt,
      oldestUse: Math.min(...members.map(row => row.last_used_at)),
      position: Math.min(...members.map(row => row.position)) };
  });
  const ready = options.filter(item => !excludedProjects.has(item.projectKey) && item.readyAt <= now)
    .sort((a, b) => a.oldestUse - b.oldestUse || a.position - b.position);
  const selectedGroup = ready[0];

  if (!selectedGroup) {
    const soonest = options.sort((a, b) => a.readyAt - b.readyAt || a.position - b.position)[0];
    const retryAfterMs = Math.max(500, (soonest?.readyAt ?? now + 60_000) - now);
    const quota = soonest?.cooldown;
    if (quota && quota.until > now) {
      throw new HttpError(429, quota.message + ' No other Google project is ready. The voiceover will resume when a project becomes available.', {
        code: quota.quota_kind === 'daily' ? 'DAILY_QUOTA' : 'RATE_LIMITED', retryAfterMs,
      });
    }
    throw new HttpError(429, 'Waiting for the next available Gemini project request slot.', { code: 'SPACING', retryAfterMs });
  }

  const chosen = selectedGroup.members.filter(row => row.rest_until <= now)
    .sort((a, b) => a.last_used_at - b.last_used_at || a.position - b.position)[0];
  if (!chosen) {
    throw new HttpError(429, 'The Gemini keys for this project are temporarily resting.', {
      code: 'SPACING', retryAfterMs: Math.max(500, selectedGroup.readyAt - now),
    });
  }

  await env.DB.prepare('INSERT OR IGNORE INTO gemini_project_pace (project_key, last_request_at) VALUES (?, 0)')
    .bind(selectedGroup.projectKey).run();
  const slot = await env.DB.prepare('UPDATE gemini_project_pace SET last_request_at = ?1 WHERE project_key = ?2 AND last_request_at <= ?1 - ?3 RETURNING project_key')
    .bind(now, selectedGroup.projectKey, gap).first();
  if (!slot) {
    const last = await env.DB.prepare('SELECT last_request_at FROM gemini_project_pace WHERE project_key = ?')
      .bind(selectedGroup.projectKey).first<number>('last_request_at');
    throw new HttpError(429, 'Waiting for the next free Gemini project slot.', { code: 'SPACING', retryAfterMs: Math.max(500, (last ?? 0) + gap - now) });
  }

  const secret = await env.DB.prepare('UPDATE gemini_keys SET last_used_at = ?, total_calls = total_calls + 1 WHERE id = ? AND status = \'active\' RETURNING iv, ciphertext')
    .bind(now, chosen.id).first<{ iv: string; ciphertext: string }>();
  if (!secret) throw new HttpError(429, 'The keys were just changed.', { code: 'SPACING', retryAfterMs: gap });
  const projectId = chosen.project_id;
  const projectKey = selectedGroup.projectKey;

  return {
    id: chosen.id, label: chosen.label, projectKey,
    apiKey: await unseal(env.VAULT_KEY, secret.iv, secret.ciphertext),
    async succeeded() {
      await env.DB.prepare('UPDATE gemini_keys SET ok_calls = ok_calls + 1, strikes = 0, rest_until = 0, last_error = NULL WHERE id = ?').bind(chosen.id).run();
    },
    async failed(failure) {
      const at = Date.now();
      const others = active.filter(row => projectOf(stateOf(row)) !== projectKey);
      const decision = decide(failure, at, {
        label: chosen.label, struckBefore: hasRecentStrike(stateOf(chosen), now),
        otherActive: others.length > 0, otherRested: others.some(row => row.rest_until <= at),
      });
      const count = decision.pause ? 'limited_calls' : 'failed_calls';
      const statements: D1PreparedStatement[] = [
        env.DB.prepare('UPDATE gemini_keys SET ' + count + ' = ' + count + ' + 1, last_error = ?, strikes = ?, rest_until = ?, status = CASE WHEN ? THEN \'rejected\' ELSE status END WHERE id = ?')
          .bind(failure.message, decision.strikes, decision.restMs ? at + decision.restMs : 0, decision.reject ? 1 : 0, chosen.id),
      ];
      if (decision.pause) {
        const until = Math.max(failure.until, at + 5_000);
        statements.push(env.DB.prepare('INSERT INTO gemini_project_cooldowns (model, project_key, project_id, quota_kind, until, message, key_id) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(model, project_key) DO UPDATE SET project_id = excluded.project_id, quota_kind = excluded.quota_kind, until = MAX(gemini_project_cooldowns.until, excluded.until), message = excluded.message, key_id = excluded.key_id')
          .bind(model, projectKey, projectId, decision.pause, until, decision.message, chosen.id));
      }
      await env.DB.batch(statements);
      return decision;
    },
  };
}