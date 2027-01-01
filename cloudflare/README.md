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

A rejected key is disabled and the next available project is tried. After a per-minute or daily quota response, the affected **project and voice model** are put on cooldown. Every key with the same Project ID shares that cooldown; keys without a Project ID are treated as separate projects. The Worker then tries the next available project automatically. If all saved projects are cooling down, it returns the earliest retry time so the browser can resume the unfinished part later.

Each Google project has its own request clock. The minimum time between requests to the same project is `GEMINI_INTERVAL_MS` in `wrangler.jsonc` (20,500 ms by default).

## Working on it

```bash
npm ci
npm run check   # Worker and browser type checks, build, and tests with fake Google/Gemini responses
```

Cloudflare deploys on pushes to the connected production branch. D1 migrations are separate from the code deployment. After this update is deployed, apply the new migration once from this directory:

```bash
npx wrangler d1 migrations apply DB --remote
```
