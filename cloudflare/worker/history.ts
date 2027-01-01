import type { VoiceoverHistoryRecord } from '../../lib/studio/voiceover-history-types';
import { AUDIO_PART_SIZE, HISTORY_LIMIT, MAX_AUDIO_SIZE, MAX_TOTAL_AUDIO } from '../src/lib/limits';
import { HttpError, json, readJson, UUID } from './http';

const DAY_MS = 24 * 60 * 60 * 1000;
const partKey = (id: string, part: number) => `audio/${id}/${part}`;

interface GenerationRow { id: string; size: number; parts: number }

function readRecord(text: string, id: string): VoiceoverHistoryRecord {
  return { ...(JSON.parse(text) as VoiceoverHistoryRecord), id, outputUrl: `/api/audio/${id}.wav` };
}

export async function listHistory(env: Env): Promise<Response> {
  const rows = await env.DB.prepare('SELECT id, record FROM generations WHERE complete = 1 ORDER BY created_at DESC LIMIT ?')
    .bind(HISTORY_LIMIT).all<{ id: string; record: string }>();
  return json({ records: rows.results.map(row => readRecord(row.record, row.id)) });
}

export async function getHistory(id: string, env: Env): Promise<Response> {
  const row = await env.DB.prepare('SELECT record FROM generations WHERE id = ? AND complete = 1').bind(id).first<{ record: string }>();
  if (!row) throw new HttpError(404, 'This generation is no longer in your history.');
  return json({ record: readRecord(row.record, id) });
}

/** Audio goes first: if this is interrupted, the row is still there to retry. */
async function removeGeneration(env: Env, row: GenerationRow): Promise<void> {
  await Promise.all(Array.from({ length: row.parts }, (_, part) => env.AUDIO.delete(partKey(row.id, part))));
  await env.DB.batch([
    env.DB.prepare('DELETE FROM generation_parts WHERE generation_id = ?').bind(row.id),
    env.DB.prepare('DELETE FROM generations WHERE id = ?').bind(row.id),
  ]);
}

export async function deleteHistory(id: string, env: Env): Promise<Response> {
  const row = await env.DB.prepare('SELECT id, size, parts FROM generations WHERE id = ?').bind(id).first<GenerationRow>();
  if (row) await removeGeneration(env, row);
  return json({ deleted: row !== null });
}

/** Step 1 of saving: describe the recording. Its audio parts follow. */
export async function startHistory(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request, 1_500_000);
  const record = body.record as Partial<VoiceoverHistoryRecord> | undefined;
  const size = body.size;
  if (!record || typeof record !== 'object' || typeof record.id !== 'string' || !UUID.test(record.id) ||
      typeof record.script !== 'string' || typeof record.createdAt !== 'string' ||
      !Array.isArray(record.voiceProfiles) || !Array.isArray(record.chunkPlan) ||
      typeof record.durationSeconds !== 'number' || typeof record.wordCount !== 'number') {
    throw new HttpError(400, 'This history entry is incomplete.');
  }
  if (typeof size !== 'number' || !Number.isInteger(size) || size < 44) throw new HttpError(400, 'The audio size is invalid.');
  if (size > MAX_AUDIO_SIZE) {
    throw new HttpError(413, 'This voiceover is over 100 MB (about 35 minutes), too big for online history. Download it now.');
  }
  const now = Date.now();
  const created = Math.min(now, Date.parse(record.createdAt) || now);
  const id = record.id.toLowerCase();
  const parts = Math.ceil(size / AUDIO_PART_SIZE);

  const existing = await env.DB.prepare('SELECT complete, size FROM generations WHERE id = ?').bind(id)
    .first<{ complete: number; size: number }>();
  if (existing?.complete) return json({ id, parts: 0, complete: true });

  // Clear uploads that were abandoned, and make room before anything is sent.
  const stale = await env.DB.prepare('SELECT id, size, parts FROM generations WHERE complete = 0 AND started_at < ? AND id <> ? LIMIT 1')
    .bind(now - DAY_MS, id).first<GenerationRow>();
  if (stale) await removeGeneration(env, stale);
  const used = await env.DB.prepare('SELECT COALESCE(SUM(size), 0) AS total FROM generations WHERE id <> ?').bind(id)
    .first<{ total: number }>();
  if ((used?.total ?? 0) + size > MAX_TOTAL_AUDIO) {
    const oldest = await env.DB.prepare('SELECT id, size, parts FROM generations WHERE complete = 1 ORDER BY created_at ASC LIMIT 2')
      .all<GenerationRow>();
    for (const row of oldest.results) await removeGeneration(env, row);
  }

  await env.DB.batch([
    env.DB.prepare('DELETE FROM generation_parts WHERE generation_id = ?').bind(id),
    env.DB.prepare(`INSERT OR REPLACE INTO generations (id, created_at, started_at, complete, size, parts, record)
      VALUES (?, ?, ?, 0, ?, ?, ?)`).bind(id, created, now, size, parts, JSON.stringify({ ...record, size })),
  ]);
  return json({ id, parts, complete: false }, 201);
}

/** Step 2: each audio part, at most 4 MB. */
export async function putPart(id: string, part: number, request: Request, env: Env): Promise<Response> {
  const row = await env.DB.prepare('SELECT id, size, parts FROM generations WHERE id = ? AND complete = 0').bind(id).first<GenerationRow>();
  if (!row || part >= row.parts) throw new HttpError(404, 'This upload was not started.');
  const expected = part === row.parts - 1 ? row.size - part * AUDIO_PART_SIZE : AUDIO_PART_SIZE;
  if (Number(request.headers.get('content-length')) !== expected) throw new HttpError(400, 'This audio part has the wrong size.');
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength !== expected) throw new HttpError(400, 'This audio part was cut off.');
  await env.AUDIO.put(partKey(id, part), bytes);
  await env.DB.prepare('INSERT OR IGNORE INTO generation_parts (generation_id, part) VALUES (?, ?)').bind(id, part).run();
  return json({ saved: part });
}

/** Step 3: publish it to history and drop whatever is now past the limit. */
export async function finishHistory(id: string, replaces: string | null, env: Env): Promise<Response> {
  const done = await env.DB.prepare(`UPDATE generations SET complete = 1 WHERE id = ?1
      AND parts = (SELECT COUNT(*) FROM generation_parts WHERE generation_id = ?1)`).bind(id).run();
  if (!done.meta.changes) throw new HttpError(409, 'Some audio parts are missing. Try saving again.');
  // Remove the older version first, so it does not push out a different recording.
  if (replaces && UUID.test(replaces) && replaces !== id) await deleteHistory(replaces, env);
  const extra = await env.DB.prepare('SELECT id, size, parts FROM generations WHERE complete = 1 ORDER BY created_at DESC LIMIT 2 OFFSET ?')
    .bind(HISTORY_LIMIT).all<GenerationRow>();
  for (const row of extra.results) await removeGeneration(env, row);
  return json({ id, complete: true });
}

/** Plays or downloads a recording. Seeking asks for a byte range. */
export async function getAudio(id: string, request: Request, env: Env): Promise<Response> {
  const row = await env.DB.prepare('SELECT id, size, parts FROM generations WHERE id = ? AND complete = 1').bind(id).first<GenerationRow>();
  if (!row) throw new HttpError(404, 'This recording is no longer in your history.');
  const headers = new Headers({
    'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff',
  });

  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') ?? '');
  if (range && (range[1] || range[2])) {
    const start = range[1] ? Number(range[1]) : Math.max(0, row.size - Number(range[2]));
    const wanted = range[1] && range[2] ? Number(range[2]) : row.size - 1;
    if (start >= row.size || wanted < start) {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${row.size}` } });
    }
    // Answer from a single part; players ask for the next range by themselves.
    const part = Math.floor(start / AUDIO_PART_SIZE);
    const offset = part * AUDIO_PART_SIZE;
    const end = Math.min(wanted, row.size - 1, offset + AUDIO_PART_SIZE - 1);
    const bytes = await env.AUDIO.get(partKey(id, part), 'arrayBuffer');
    if (!bytes) throw new HttpError(404, 'The audio for this recording is missing.');
    headers.set('Content-Range', `bytes ${start}-${end}/${row.size}`);
    return new Response(bytes.slice(start - offset, end - offset + 1), { status: 206, headers });
  }

  const { readable, writable } = new FixedLengthStream(row.size);
  const send = async () => {
    for (let part = 0; part < row.parts; part++) {
      const stream = await env.AUDIO.get(partKey(id, part), 'stream');
      if (!stream) throw new Error('missing audio part');
      await stream.pipeTo(writable, { preventClose: true });
    }
    await writable.close();
  };
  send().catch(async error => {
    console.warn(JSON.stringify({ message: 'audio download stopped', error: String(error) }));
    await writable.abort(error).catch(() => {});
  });
  return new Response(readable, { headers });
}
