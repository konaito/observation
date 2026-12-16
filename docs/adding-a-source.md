# Adding a source

A source kind reads one outside service, such as Slack or freee, and writes what changed as events and resources. Each kind lives in `src/sources/<kind>/` and uses only the shared code in `src/core/`. You do not need to change `src/core/` to add one.

日本語: [adding-a-source.ja.md](adding-a-source.ja.md)

## Samples to copy

Two sample kinds live under `test/fixtures/example-source/`. They are kept out of `src/` so that they never ship in a Worker. They import nothing but `src/core/` and each other.

| File | What it shows |
| --- | --- |
| [`tracker.ts`](../test/fixtures/example-source/tracker.ts) | A poller for an issue tracker. It sends requests only through `ctx.fetch`, compares with the stored state through `ctx.previous`, turns 429 into `PollError("limited")` and 401 into `PollError("auth")`, declares `cost`, reads the next page with `more`, creates no events on the first read, and links a ticket to its parent with `relationSets` |
| [`chat.ts`](../test/fixtures/example-source/chat.ts) | A webhook adapter for a chat service. `accept` checks an HMAC signature over the raw body before it parses anything, and `normalize` links a message to the tickets whose URLs it contains |
| [`boundary.ts`](../test/fixtures/example-source/boundary.ts) | The field rules of both kinds: what hooks get by default, and which values outsiders can write |
| [`example.test.ts`](../test/sources/example.test.ts) | Runs both samples against a fake service written as a plain `fetch` function. It uses `runPollers` and `ingest` on a local SQLite copy of the database |

The real kinds show what the samples leave out. For a poller, read `src/sources/freee/`. For a webhook, read `src/sources/slack/`.

## Decide these first

Write the answers down before you write code. Several of them cannot change once a deployment has stored rows.

1. **The kind name.** It becomes the start of every event type and relation origin, for example `tracker.ticket.updated` and `tracker.parent`. Once the kind is in `KINDS`, `POST /api/events` refuses event types that start with it, so outside tools cannot pose as the source.
2. **Webhook or polling.** A kind is one or the other. Use a webhook when the service pushes the full change and the history API misses some of it, as with deleted Slack messages. Use polling when the service has no webhook, when its notices carry no body, or when it needs a connection that a Cron cannot hold.
3. **The settings keys, and the keys that limit what is read.** Make the scope keys required, such as `channels` or `companyId`, so that a source never reads everything by default. The checks go in `src/sources/<kind>/settings.ts`.
4. **The secret.** Each kind reads one secret, `SOURCE_<KIND>`, holding JSON of the form `{"<credential>": {"<key>": "<value>"}}`. Decide the keys.
5. **Resource type, external ID, event types, and deduplication keys.** Event types take the form `<kind>.<resource type>.<action>`. Build the deduplication key from IDs the service never changes, plus a value for the change, such as a version or an update time. The same change must give the same key whether it arrives by webhook, by a poll, or by a later backfill. Never change these forms after release: the old and new forms of one change would become two events, and hooks would run twice.
6. **What to keep, what hooks get by default, and what outsiders can write.** Write it as a table, then as `boundary.ts`. Keep only what you need. Give hooks only IDs, states, and dates by default. Mark every value that someone other than the owner can write as untrusted, such as titles, message text, and descriptions.
7. **Which `PollError` each failure becomes.** Use `limited` for 429 and quota errors, with `retryAt` when the service says when to retry. Use `auth` and `config` only when the fix changes the settings or the secret. A stopped poller resumes when the fingerprint of its settings and secret changes. A failure fixed in the service's own screens leaves the fingerprint as it was, so throw a plain `Error` for it. The poller then retries at longer and longer intervals.
8. **`cost`.** All pollers share 8 database batches and 30 outside requests per tick. Two batches go to the shared reads, and each poller uses 2 batches plus `cost.queries`, so `cost.queries` can be at most 4. A poll that goes over its `cost` throws.
9. **Relations.** Link two resources only when both carry the same ID, such as a URL, a file ID, or a thread ID. Never link by similar titles or times. The side that holds the ID is the `from` side, and the origin is `<kind>.<name>`.

## Steps

### 1. Settings

Write `src/sources/<kind>/settings.ts`. It exports the source type and a `KindSettings` value: the polling interval and its minimum (`null` for a webhook), the secret name and keys, the scope keys, the other keys, the defaults, the field rules, and a `check` function. Copy `src/sources/freee/settings.ts` for a poller, or `src/sources/slack/settings.ts` for a webhook.

Then add the kind to `src/sources/kinds.ts`: one entry in `KINDS`, and the source and setting types to the `Source` and `SourceSetting` unions. `lib/settings.ts` reads `KINDS`, so it needs no change.

If you add a settings key that every kind shares, update `lib/settings.ts`, `observation.config.example.json`, `test/settings.test.ts`, and both READMEs together.

### 2. The secret

Add `SOURCE_<KIND>: string().optional(),` to `env.ts`. Keep it optional so that a deployment without this source still deploys. `test/sources/kinds.test.ts` checks this line for every kind in `KINDS`.

### 3. The field rules

Write `src/sources/<kind>/boundary.ts` from the table in decision 6. The helpers `exposed`, `withheld`, and `withheldUntrusted` in `src/sources/rules.ts` build the rules. The samples cannot import `src/sources/`, so [their `boundary.ts`](../test/fixtures/example-source/boundary.ts) writes the same rules with a local function.

### 4. The adapter

Write `src/sources/<kind>/adapter.ts`. Import from `src/core/`, your own folder, and the shared files directly under `src/sources/`, such as `rules.ts`, `settings.ts`, and `credentials.ts`. Kinds that share one login share a folder, as the Google kinds share `src/sources/google/`. Take helpers that another kind owns as arguments from the registry instead of importing them. Slack, for example, gets `resourceIdFromUrl` instead of importing `src/sources/github/`.

For a poller, start from [`tracker.ts`](../test/fixtures/example-source/tracker.ts).

- Send every request through `ctx.fetch`. It counts requests against `cost`, does not follow redirects, and gives up after 10 seconds. `test/sources/kinds.test.ts` fails if a file in `src/sources/<kind>/` calls `fetch(` directly
- Read the stored resources with `ctx.previous` to build `before` and to tell what changed. It takes up to 100 external IDs and counts as one batch
- On the first read, write resources but no events, so that what already exists does not start hooks
- When one poll cannot read everything, return `more: true`. The next tick continues at once instead of waiting `everyMinutes`
- Keep secrets out of `position`, and keep response bodies and tokens out of error messages. `GET /api/hooks` and `GET /api/sources` return both

For a webhook, start from [`chat.ts`](../test/fixtures/example-source/chat.ts).

- In `accept`, check the signature over the body exactly as received, before parsing it. Refuse with 503 when the secret is not set, and with 401 when the signature or its timestamp is wrong
- Do not put the body into error messages. `JSON.parse` errors include parts of the body
- `normalize` returns the events and resources. `ingest` writes them, and does nothing for a refused request

### 5. Registration

`src/sources/registry.ts` turns each configured source into a poller or a webhook adapter.

- For a poller, add one line to the `POLLING` table: `<kind>: (source, credential, shared) => Poller`. The registry adds `fingerprint`, so the adapter does not set it
- For a webhook, add one line to the `WEBHOOKS` table: `<kind>: (source, credential, shared) => SourceAdapter`

`credential` is the result of `readCredential(env, KINDS[kind].secret, source.credential)`. It is either `{ ok: true, value }` or `{ ok: false, error }`. `shared` is `{ resourceIdFromUrl, now }`. `resourceIdFromUrl` turns a GitHub issue or pull request URL into the ID of its resource.

A webhook source receives requests at `POST /webhook/<id>`, outside Cloudflare Access. Each deployment adds one more Access application for the path `webhook/<id>` with a **Bypass** policy, in the same way as `webhook/github` in the README.

### 6. Documentation

Write `docs/sources/<kind>.md` and `docs/sources/<kind>.ja.md`: what to set up in the service, the shape of the secret, an example of the settings, what is kept, and what hooks get by default. Link them from both READMEs.

## Tests

Put the tests in `test/sources/<kind>/`. [`example.test.ts`](../test/sources/example.test.ts) shows each of these except the second.

- `normalize` or `poll` maps the service's data to the events and resources you decided on
- The table from decision 6 and `boundary.ts` agree, and every value the adapter writes has a rule. The existing kinds keep their tables in chapter 7 of `docs/design/phase-4-sources.md`, with the columns `path`, kept, given by default, and untrusted. `designRules` in `test/sources/gmail/fake.ts` reads a table, and `test/sources/freee/adapter.test.ts` compares it with `freeeRules`. The sample test checks only that every written value has a rule
- A poll stays within its `cost`
- Each failure becomes the `PollError` you decided on in decision 7
- The first read creates no events
- No file in `src/sources/<kind>/` calls `fetch(` directly. `test/sources/kinds.test.ts` already checks every kind in `KINDS`
- For a webhook, a request with a wrong signature writes nothing

Also add a script that runs the kind against a fake service on the local development server to `.claude/skills/verify-observation/`. It covers the first read, a change, no change, 429, a revoked secret and recovery after it is entered again, and the path that fills in missed changes. The skill's `SKILL.md` lists the scripts.

Before you open a pull request, run `bun run typecheck`, `bun test`, `bun run build`, and `bun scripts/private-values.ts .`.

## Deleting the rows of a removed source

The retention poller deletes old rows only for sources that are still in the settings. After you remove a source from the settings and deploy, delete its rows with `scripts/purge-source.ts`.

```sh
bun scripts/purge-source.ts --source <id>                    # count only
bun scripts/purge-source.ts --source <id> --apply            # delete
bun scripts/purge-source.ts --source <id> --remote --apply   # delete from the deployed database
```

It deletes the source's events, resources, the relations that start from those resources, and the poller's row in `jobs`. Relations from other sources that point at the deleted resources stay. Add `--credential <kind>:<name>` to also delete the stored tokens in `source_credentials`. It refuses when a source in the current settings still uses them.

It refuses `github` and names starting with `github-`, the names the Worker writes itself, and the IDs in the current `sources` and `access.eventClients`. With `--remote`, it needs `observation.config.json`.
