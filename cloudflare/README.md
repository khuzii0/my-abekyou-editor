# Abekyo Voiceover, online

The voiceover studio as a private website on Cloudflare's free plan. The video editor stays in the desktop app.

- **Browser** (`src/`): the pages, joining the audio, and resuming unfinished work.
- **Worker** (`worker/`): login, the encrypted Gemini keys, and storage. It passes Gemini's audio through without decoding it, to stay within the free plan's 10 ms of CPU time.
- **D1** holds sessions, settings and history details. **KV** holds the audio, in 4 MB parts.
- The script parser and chunk planner are shared with the desktop app, from `../lib/studio`.

## Secrets

Set in Cloudflare under the Worker's **Settings > Variables and Secrets**. Never commit them: this repository is public.

| Name | What it is |
|---|---|
| `OWNER_EMAIL` | The only Google account that can sign in |
| `VAULT_KEY` | 32 random bytes, base64. Changing it makes the saved Gemini keys unreadable and the password stop working |
| `GOOGLE_CLIENT_ID` | From Google Cloud, for Google sign-in. This is also the way back in if the password is forgotten |

## Gemini keys

Up to 30, in `worker/keys/`. Each file has one job:

| File | Job |
|---|---|
| `store.ts` | Saves, edits and encrypts keys, and lends one out per request |
| `select.ts` | Chooses the key: first project in the list, and in it the longest-rested key |
| `errors.ts` | Names the problem: per-minute, daily or unclear limit, rejected key, billing, restricted project, server error |
| `policy.ts` | Decides what each problem leads to |

A rejected key, or one that fails twice, is replaced by the next. A used-up quota pauses that voice model for the whole app until it resets, because Google's API terms (section 2(d)) do not allow getting around documented limits.

The time between requests is `GEMINI_INTERVAL_MS` in `wrangler.jsonc`. The minimum is 20,500.

## Working on it

```bash
npm ci
npm run check   # types, build, then tests with a fake Google and a fake Gemini
```

Cloudflare runs these and deploys on every push to the connected branch. New files in `migrations/` are not applied automatically: run `npx wrangler d1 migrations apply DB --remote`.
