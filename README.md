# Night-shift handover

Turns a hotel's front-desk events and free-text night logs into a morning handover: what to act on first, what is pending, and what is only for information. Every item links to its original source text.

- **Browser view:** https://handover.helmifauzi.my.id
- **API:** `POST https://handover.helmifauzi.my.id/handover`
- **Health check:** `GET https://handover.helmifauzi.my.id/health`

[DECISIONS.md](DECISIONS.md) explains the design, its limits and what was skipped. [BRIEF.md](BRIEF.md) is the original task. [AGENTS.md](AGENTS.md) holds the rules for AI agents working on this repo.

## Try the API

The commands are for Bash.

**Quick check with an empty feed.** It returns a warning, not an all-clear:

```sh
curl -sS -X POST https://handover.helmifauzi.my.id/handover \
  -H 'Content-Type: application/json' \
  -d '{"hotel":{"id":"lumen-sg","name":"Lumen Boutique Hotel","timezone":"+08:00"},"events":[],"proseText":"","morningDate":"2026-05-30"}'
```

**Full handover from the sample data.** Run it from the repo root with Node installed. It calls Claude and usually takes 30 to 45 seconds:

```sh
node -p 'const { readFileSync } = require("fs"); JSON.stringify({ ...JSON.parse(readFileSync("data/events.json", "utf8")), proseText: readFileSync("data/night-logs.md", "utf8"), morningDate: "2026-05-30" })' |
  curl -sS -X POST https://handover.helmifauzi.my.id/handover \
    -H 'Content-Type: application/json' --data-binary @-
```

Change `morningDate` for another morning.

| Status | Meaning |
|---|---|
| `200` | A handover. Read `warnings` too. |
| `400` | Malformed JSON, or an invalid date, timestamp, timezone or field type |
| `502` | The handover could not be generated. Try again. |

## Run it locally

You need Node 26 and an Anthropic API key.

```sh
npm install
cp .env.example .env.local   # then add your ANTHROPIC_API_KEY
npx vercel dev               # needs a Vercel login and a linked project
```

There is no build step: Node runs the TypeScript directly.

## Test it

```sh
npm run typecheck
npm test             # offline, uses a fake model
npm run eval         # real, paid Claude calls for 29 and 30 May, compared with eval/golden/
```

`npm run eval` prints both handovers and exits with an error if any expected item differs. Claude's grouping and sources vary a little between runs, so read the differences. DECISIONS.md lists the known ones.

## Debug a bad handover

Each request writes one JSON log line with the hotel ID, morning, status, duration, number of attempts and the reasons for any rejection. `decisions` shows how each item got its place: what Claude said each entry does, the category it chose, whether a deadline has passed, and the state and priority that code worked out. The response header `x-request-id` matches `requestId` in the log. Logs name entry IDs, never entry text or guest names.
