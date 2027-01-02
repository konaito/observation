# observation

observation started as a copy of [issue-observatory](https://github.com/konaito/issue-observatory). It is being extended to observe any external system, not only GitHub, and to start work when its state changes. This README describes only what works today. The requirements for what comes next are in [docs/requirements.md](docs/requirements.md), and they include features you cannot use yet.

See the issues and pull requests of all your repositories, across your GitHub accounts, in one place. A GitHub App you create sends their webhooks to a Worker in your own Cloudflare account, and the Worker keeps them in a D1 database.

- **You need** a GitHub account, a Cloudflare account with a domain in it, and [Bun](https://bun.sh). [Full list](#what-you-need)
- **It costs** what Cloudflare charges for Workers and D1. Both have a free plan, which we have not tested. Workers Paid starts at $5 a month. [Details](#cost)
- **The pages are in Japanese only** for now. So are the output of the scripts and most API error messages
- **One installation is for one person.** It is not a multi-user service

observation is an unofficial tool. It is not affiliated with, endorsed by, or supported by GitHub, Cloudflare, or Void.

日本語: [README.ja.md](README.ja.md)

## What it does

- Lists open issues and pull requests from every repository the App is installed on, most recently updated first
- Shows the history of one issue or pull request: each event, who caused it, and when it arrived
- Shows [statistics](#pages): opened and closed per day, time to close, and counts by repository and by person or bot
- Returns the same data as JSON from [`/api/items`](#apiitems), filtered by repository, state, label or assignee
- Answers which pull requests mention an issue, and which issues a pull request mentions, from [`/api/links`](#apilinks)
- Optionally, asks [action](https://github.com/konaito/action) for a pull request when you put the label `action` on an issue. [Setup](#asking-action-for-a-pull-request)
- Optionally, sends an HTTP request to a place you choose when an event arrives, when the content of a URL changes, or at a set time. It can follow the work it asked for until it ends, and wait for a person to approve or answer. [Hooks](#hooks)
- Optionally, observes Gmail, Google Calendar, meeting notes, Slack and freee. [Sources](#sources)

It only reads from GitHub and the other services. The App gets no write permission.

## What you need

| What | Notes |
| --- | --- |
| GitHub account | You create [your own GitHub App](#5-create-your-github-app). To install it on an organization, you need the right to install apps there |
| Cloudflare account | Workers and D1 |
| A domain in that Cloudflare account | The site gets a hostname in it, such as `observation.example.com`. The hostname must not have a CNAME record yet |
| Cloudflare Zero Trust | The free plan covers up to 50 users |
| [Bun](https://bun.sh) and Git | |

**Installing someone else's App does not work.** A GitHub App sends its webhooks to the one URL its owner set. If you install an App made by another person, your events go to their Worker and never reach yours. That is why you create your own.

## How it fits together

```mermaid
flowchart LR
  G[GitHub<br>your own App] -->|"POST /webhook/github<br>signed"| W[Worker<br>checks the signature]
  B[Your browser] --> A[Cloudflare Access<br>login]
  S[Your scripts<br>service token] --> A
  A --> P[Worker<br>checks the login again]
  W --> D[(D1)]
  P --> D
  W -.->|"label action, optional"| Y[action]
```

It is a [Void](https://void.cloud) app. `lib/settings.ts` turns `observation.config.json` into the Worker configuration. `POST /webhook/github` is the only path outside Cloudflare Access, and it accepts only requests signed with your webhook secret.

## Install

The order matters: Cloudflare Access comes before the first deployment, so that the login exists before the address does.

The examples use `observation.example.com`. Replace it with your hostname. Do not open or look up the hostname until the first deployment in step 4 has finished. If you do, your own DNS may remember that the name does not exist, and the deployment can time out.

### 1. Get the code

```sh
git clone https://github.com/konaito/observation.git
cd observation
bun install
```

### 2. Put Cloudflare Access in front

Open **Zero Trust** in the [Cloudflare dashboard](https://dash.cloudflare.com/). The first time, it asks for a team name and a plan. Cloudflare asks for payment details even for the free plan, and says you will not be charged.

1. **Choose how you log in.** Under **Integrations** > **Identity providers**, check that there is a login method you can use. New teams start with Cloudflare's own login. For a code by email, choose **Add new identity provider** > **One-time PIN**
2. **Create a service token for deploying.** Under **Access controls** > **Service credentials** > **Service Tokens**, choose **Create Service Token**. Save the Client ID and the Client Secret. The secret is shown only once. `void deploy` uses it to check that the new version answers behind Access
3. **Protect the whole hostname.** Under **Access controls** > **Applications**, choose **Create new application** > **Self-hosted and private** > **Add public hostname**. Enter `observation.example.com` and leave the path empty. Give it two policies:

   | Action | Include | For |
   | --- | --- | --- |
   | **Allow** | **Emails**: your address | You |
   | **Service Auth** | **Service Token**: the token from step 2 | `void deploy` |

4. **Copy the AUD tag.** Open the application with **Edit**. The **Application Audience (AUD) Tag** is under **Additional settings**
5. **Let the webhook through.** Create a second self-hosted application for the same hostname with the path `webhook/github`. Give it one policy: action **Bypass**, include **Everyone**. Access uses the more specific path first, so only this path skips the login

Access does not check or log requests to the bypassed path. The Worker does the checking there: it refuses anything without a valid signature, and every method other than `POST`.

### 3. Write your settings

Create `observation.config.json` next to `package.json`:

```json
{
  "name": "observation",
  "accountId": "00000000000000000000000000000000",
  "domain": "observation.example.com",
  "access": {
    "teamDomain": "https://example.cloudflareaccess.com",
    "aud": "0000000000000000000000000000000000000000000000000000000000000000"
  },
  "allowedAccounts": ["example"]
}
```

- `name` becomes the name of the Worker and of the D1 database. If you change it later, you get a second Worker
- `domain` is the hostname you protected in step 2
- `accountId` is your Cloudflare account ID. [Cloudflare's docs](https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/) show where to find it, and `bunx void cloudflare status` lists it if you are already signed in
- `access.teamDomain` is `https://`, your team name, and `.cloudflareaccess.com`. The team name is shown in **Zero Trust** > **Settings**
- `access.aud` is the AUD tag of the first application, not the webhook one
- `allowedAccounts` lists the GitHub users and organizations to record. Events from any other account are dropped

The file holds no secrets, and Git ignores it. `observation.config.example.json` shows every key, and [Settings](#settings) explains them.

### 4. Deploy

Sign in to Cloudflare, then create a webhook secret and store it in the Worker. Keep the printed value for the next step.

```sh
bunx void connect --platform cloudflare
WEBHOOK_SECRET=$(openssl rand -hex 32)
echo "$WEBHOOK_SECRET"
printf %s "$WEBHOOK_SECRET" | bunx void secret put GITHUB_WEBHOOK_SECRET
```

Then deploy with the service token from step 2:

```sh
export CF_ACCESS_CLIENT_ID='your Client ID'
export CF_ACCESS_CLIENT_SECRET='your Client Secret'
export CF_ACCESS_READINESS_ORIGIN=https://observation.example.com
bunx void deploy --platform cloudflare
```

This creates the D1 database, applies the migrations in `db/migrations/`, uploads the Worker and connects the hostname. At the end it checks that the new Worker answers at the hostname. If that check times out:

- Run `dig @1.1.1.1 observation.example.com`. If it returns an address, the name exists, and your own DNS may still remember that it did not. Wait about 30 minutes and run the last command again. The 30 minutes is an estimate from the zone's SOA record, not a measured time
- If it returns no address, Cloudflare may not have finished setting up the hostname. Wait and run the last command again
- Do not run the `void db restore` that the error message suggests. [Roll back](#roll-back-to-the-previous-version) explains why

**Keep `void.lock.json` and `observation.config.json`.** `bunx void connect` creates `void.lock.json`, and the deployment writes the ID of your database to it. Git ignores both files here, so make your own copy. You need them to update.

Check from outside that the login is in place and the webhook path is open:

```sh
curl -i https://observation.example.com/
# 302 to your Access login page
curl -i -X POST https://observation.example.com/webhook/github
# 401 {"error":"bad signature"}
```

If the second one also gives 302, the bypass application does not match. Check its path.

### 5. Create your GitHub App

On GitHub, open **Settings** > **Developer settings** > **GitHub Apps** > **New GitHub App**. For an App owned by an organization, start from the organization's settings. GitHub may first ask you to confirm your identity on a **Confirm access** page.

| Field | Value |
| --- | --- |
| GitHub App name | Any name not yet taken on GitHub, up to 34 characters |
| Homepage URL | `https://observation.example.com` |
| Webhook | **Active** |
| Webhook URL | `https://observation.example.com/webhook/github` |
| Secret | The value printed in step 4 |
| Repository permissions | **Issues**, **Metadata** and **Pull requests**, all **Read-only** |
| Subscribe to events | **Issues**, **Issue comment**, **Pull request**, **Pull request review**, **Pull request review comment**, **Pull request review thread** |
| Where can this GitHub App be installed? | **Only on this account** for one account. **Any account** for several |

A private App can be installed only on the account that owns it, so choose **Any account** if you want your own account and your organizations together. Anyone on GitHub can then install it, but only events from `allowedAccounts` are recorded. For another account, the Worker keeps just its name and installation ID, and only when it installs, changes or removes the App.

Press **Create GitHub App**. You can ignore the message "You must generate a private key in order to install your GitHub App": the App installs without a key, and you create one in step 7. Then open **Install App** in the App's settings, choose **Install** next to each account, and select **All repositories** or the ones you want.

### 6. Check that events arrive

In the App's settings, open **Advanced**. **Recent deliveries** lists what GitHub sent and what the Worker answered. To see an answer, press **…** on the delivery and open **Response**.

| Response | Meaning |
| --- | --- |
| 200, `"stored":true` | Recorded |
| 200, `"reason":"duplicate delivery"` | Already recorded. Nothing was added |
| 202, `"reason":"account not allowed"` | The account is not in `allowedAccounts`. Add it and deploy again |
| 302 | Access stopped it. Check the bypass application |
| 401, `"error":"bad signature"` | The webhook secret differs between GitHub and the Worker |
| 413 | The body is larger than 5 MB |
| 503 | `GITHUB_WEBHOOK_SECRET` is not set |

Then open an issue in one of the repositories and look at `https://observation.example.com/`. It should be in the list.

GitHub keeps deliveries for 3 days and does not resend failed ones by itself. After fixing a problem, open the delivery and press **Redeliver**.

### 7. Add the issues you already had

The App only reports what happens after you install it. To add the issues that were open before, run `scripts/backfill-items.ts` once. It needs:

- A private key of your App, to read the issues from GitHub. In the App's settings, create one under **Credentials** > **Key pairs** > **New key**. GitHub downloads a PEM file. If your browser asks whether to keep it, keep it
- The App ID, shown in the App's settings
- [`cf`](https://github.com/cloudflare/cf), Cloudflare's command line tool, to reach the deployed database

```sh
npm install -g cf
cf auth login

export GITHUB_APP_ID='your App ID'
export GITHUB_APP_PRIVATE_KEY_PATH='path to the PEM file'
bun scripts/backfill-items.ts --remote
bun scripts/backfill-items.ts --remote --apply
```

The first run writes nothing to the database. It prints the counts and saves the SQL under `artifacts/backfill-items/`. With `--apply` it also runs the SQL. It only inserts rows that are missing, so you can run it again safely.

| Option | Meaning |
| --- | --- |
| `--remote` | Use the deployed database. Without it, the local one |
| `--state all` | Also add closed issues and all pull requests. The default is `--state open`, open issues only |
| `--apply` | Write to the database |
| `--out <dir>` | Where to save the counts and the SQL |

It skips repositories where issues are turned off. It does not correct rows that differ from GitHub. It only reports them.

The Worker never needs the private key. You can delete the key file when you are done.

Last, copy the added issues into the shared tables. Until you do, they are missing from `resources`. [Copy old rows into the shared tables](#copy-old-rows-into-the-shared-tables) explains the script.

```sh
bun scripts/backfill-core.ts --remote --apply
```

## Pages

| Address | What it shows |
| --- | --- |
| `/` | Open issues and pull requests, up to 300. `/?state=all` includes the rest |
| `/item?repo=example/app&number=12` | One issue or pull request, with its last 500 events |
| `/stats` | The last 30 days. Counts of events cover the last 7 days. `/stats?repo=example/app` limits it to one repository |
| `/inbox` | Your turn: what is [waiting for a person](#waiting-for-a-person). Open one to see the request it is about to send and what your answer will do, then answer |
| `/overview` | Hooks and sources that have stopped, recent failures, and how many requests are in each state. If you set up the AI judgment and it is not running, it shows why |
| `/hooks` | Your [hooks](#hooks). Create one from a sample, check it against past events, and turn it on. You can also stop, change and delete hooks |
| `/executions` | The requests your hooks sent. Open one to see the request and the answer. The request is headed "送る要求" (request to send) or "送った要求" (request sent), and the [design](docs/design/phase-6-dashboard.md) (in Japanese, 3.3) has the rule. You can retry one that failed |
| `/events` | The events that arrived. You can filter them by `source` and `type`. Open one to see its contents and the hooks it set off. You can also start a new hook from it |
| `/resources` | The things you observe (issues, mail, calendar events and so on) in their current state. You can search them by title. Open one to see what it is linked to and its recent events. You can add and remove links yourself |
| `/settings` | Which settings and secrets are missing, and how to fix that. It also shows your sources, targets, AI judgment and Access settings. For the AI judgment, it shows whether it is running, and the calls and cost of the last 24 hours. It only reads, and for a secret it shows only whether it is there |

Times on the pages are in Japan time (UTC+9).

These rules apply to the pages from `/inbox` down:

- **Whatever holds your login cookie can do what you can do.** If you give a logged-in browser to an AI or a script, it can read everything on the pages and press approve. Give an AI [`/mcp`](#mcp-server) instead, or a token in `apiClientIds`, which can only read
- They accept writes only from themselves. A form on another site gets 403, and so does a request that does not say where it came from, even from a browser where you are logged in. They do not open inside a frame on another site
- They use no JavaScript, and block all scripts and outside images. If your Cloudflare zone uses Web Analytics, the script that Cloudflare adds is blocked too, and the browser console shows one error. The pages work the same
- A notice that it is your turn can open the page for your answer. A hook made from the sample "人の番を知らせる" (tell me when it is my turn) in `/hooks/new` sends the URL of that page in its body
- On the page of one resource, you can link it to another. This is for links that the data itself does not hold, such as a meeting and the project it was about. Only a person on this page can add or remove a link. Service tokens and `/mcp` cannot. You can remove only the links that a person added. Each change is kept as a `manual.relation.added` or `manual.relation.removed` event with the email of the person who made it, and a hook can act on those events
- They have been tested in Chrome only. For phones, that was Chrome at a width of 390. They have not been tested in Safari on an iPhone

## API

Both endpoints are behind Access like the pages. In a browser where you are logged in, you can open them directly. For scripts, use a service token.

### Reading it from a script

1. Create another service token, as in [step 2](#2-put-cloudflare-access-in-front), and add it to the **Service Auth** policy of the application for the whole hostname
2. Add its Client ID to `access.apiClientIds` in `observation.config.json`
3. [Deploy again](#update)

```sh
curl "https://observation.example.com/api/items?repo=example/app&label=bug" \
  -H "CF-Access-Client-Id: $CLIENT_ID" -H "CF-Access-Client-Secret: $CLIENT_SECRET"
```

A service token listed in `apiClientIds` can read `/api/` and nothing else. The Worker refuses it on the pages.

### /api/items

`GET /api/items` returns issues and pull requests in their current state, most recently updated first.

| Parameter | Default | Meaning |
| --- | --- | --- |
| `repo` | all | `owner/repo`. Separate several with commas |
| `state` | `open` | `open`, `closed`, `merged`, `deleted`, `transferred` or `all` |
| `kind` | `issue` | `issue`, `pr` or `all` |
| `label` | none | A label name. Repeat it to require all of them: `label=bug&label=urgent` |
| `assignee` | none | A GitHub user name. Repeat it to require all of them |
| `body` | off | `body=1` also returns the text |
| `limit` | `2000` | 1 to 2000 |

```json
{
  "items": [
    {
      "repo": "example/app",
      "number": 12,
      "kind": "issue",
      "title": "Login fails on Safari",
      "state": "open",
      "url": "https://github.com/example/app/issues/12",
      "author": "example",
      "labels": ["bug"],
      "assignees": [],
      "created_at": "2026-12-01T00:00:00Z",
      "updated_at": "2026-12-02T00:00:00Z",
      "closed_at": null
    }
  ],
  "count": 1,
  "truncated": false
}
```

There are no further pages. When more rows match than `limit`, `truncated` is `true`, so narrow the filter. `labels` and `assignees` are `null` when their content has not arrived yet.

### /api/links

`GET /api/links` returns how pull requests and issues are connected. It reads the text of each pull request.

| Request | Returns |
| --- | --- |
| `/api/links?issue=12&repo=example/app` | The pull requests that mention this issue |
| `/api/links?pr=example/app%2334` | The issues this pull request mentions. `%23` is `#` |

`repo` can be left out if you set `links.defaultIssueRepo`. Otherwise the answer is 400.

```json
{
  "issue": { "repo": "example/app", "number": 12 },
  "prs": [
    {
      "repo": "example/app",
      "number": 34,
      "kind": "closes",
      "title": "Fix login on Safari",
      "state": "merged",
      "url": "https://github.com/example/app/pull/34",
      "updated_at": "2026-12-03T00:00:00Z"
    }
  ]
}
```

| `kind` | When |
| --- | --- |
| `closes` | After a word such as `Closes`, `Fixes` or `Resolves` |
| `refs` | After `Refs` or `Ref`, or alone on a line |
| `mention` | Anywhere else in the text |

`owner/repo#12` and issue URLs count everywhere. A bare `#12` counts only after one of those words, because elsewhere it is often a pull request number. To count it in the rest of the text too, add the repository to `links.bareRefRepos`. A number right after `PR` or `pull request` is still skipped.

Only pull requests whose webhook has arrived are included. The backfill script does not add links.

## Asking action for a pull request

[action](https://github.com/konaito/action) runs Claude Code in your own Cloudflare account and can turn an issue into a pull request. With this connection, you put the label `action` on an issue, from your phone for example, and action starts. Skip this section if you do not use it.

1. In action, follow [Fixing an issue through the API](https://github.com/konaito/action#fixing-an-issue-through-the-api). You get an API token, and the Client ID and Client Secret of a service token
2. Add your action and the people who may start it to `observation.config.json`:

   ```json
   "action": { "url": "https://action.example.com", "senders": ["example"] }
   ```

3. Store the three values in the Worker. Each command asks for the value:

   ```sh
   bunx void secret put ACTION_ACCESS_CLIENT_ID
   bunx void secret put ACTION_ACCESS_CLIENT_SECRET
   bunx void secret put ACTION_API_TOKEN
   ```

   To use a model other than action's default, also set `ACTION_MODEL`, for example to `claude-haiku-5-5`
4. [Deploy again](#update)
5. Create the label in each repository. This uses your own login of the [GitHub CLI](https://cli.github.com), because the App cannot write:

   ```sh
   bun scripts/action-label.ts example/app
   ```

   `bun scripts/action-label.ts --list` shows the repositories the App can see and whether they have the label. It needs the App ID and the private key from [step 7](#7-add-the-issues-you-already-had). `--limit N` changes how many it shows from 30

A run starts only when someone in `senders` adds the label to an open issue. Other labels, pull requests and closed issues do not start one. To ask again, remove the label and add it again.

The label is named `action` unless you choose another name. To use another name, add `label` to `action` and [deploy again](#update):

```json
"action": { "url": "https://action.example.com", "senders": ["example"], "label": "acme-bot" }
```

Upper and lower case are not told apart. `scripts/action-label.ts` reads the name from `observation.config.json`, so write the name before you create the label. With another name, a label named `action` starts nothing.

The result appears on the issue's page: whether action accepted it, the reason if not, the run and the pull request. When action cannot be reached or answers with a 5xx error, the Worker tries up to 3 times. It does not retry other errors.

### Handing the label to a hook

With the setup above, the Worker calls action as soon as the webhook for the label arrives. A [hook](#hooks) can do the same. If the setup above works for you, you do not have to move. Moving gives you these:

- When action refuses with 429, the hook waits and sends again. You do not have to add the label again
- The Worker follows the run until it ends. Results such as a pull request, a failure or a question become events, and they can start other hooks
- A person can approve each request before it is sent

In return, the time from the label to the request grows from a few seconds to about a minute.

While you move, both ways run at once. Both send the ID of the webhook delivery as `Idempotency-Key`. action answers the second request with the same key with the same run, so there is one run. If you follow the steps in this order, there is no time when a label is ignored.

Before you start, go through [Your first hook](#your-first-hook). You need the token and the `api` function from there.

1. **Add the targets.** In `targets` in `observation.config.json`, add your action and a place that receives notices. Leave the `action` key as it is. `notify` is a place of your own that takes its key in a header

   ```json
   "targets": {
     "action": { "origin": "https://action.example.com" },
     "notify": { "origin": "https://notify.example.com" }
   }
   ```

2. **Store the keys and deploy again.** Run `bunx void secret put HOOK_SECRETS` and enter the following. The three values of `action` are the ones you stored in `ACTION_ACCESS_CLIENT_ID`, `ACTION_ACCESS_CLIENT_SECRET` and `ACTION_API_TOKEN`. If you already have values for other targets, include them. Then [deploy again](#update)

   ```json
   {
     "action": { "clientId": "your Client ID", "clientSecret": "your Client Secret", "token": "your action API token" },
     "notify": { "token": "your token" }
   }
   ```

   Enter it as one line. Keep the three values that start with `ACTION_` even after you move. The issue's page uses them to read the run and the pull request, and you need them to move back
3. **Create the hooks that tell you about failures.** Create and turn on the [hook that tells you when a hook stops](#when-a-hook-stops-and-how-to-hear-about-it) and the [hook that tells you when it is your turn](#hearing-that-it-is-your-turn). With them, you hear about a failed request without opening a page
4. **Write the hook that takes over the label.** Make `action.json` with this content

   ```json
   {
     "definition": {
       "name": "Ask action for a pull request",
       "trigger": { "event": "github.issue.labeled" },
       "conditions": [
         { "path": "event.payload.label.name", "op": "eq", "value": "action", "ignoreCase": true },
         { "path": "event.payload.sender.login", "op": "in", "value": ["example"], "ignoreCase": true },
         { "path": "event.payload.issue.state", "op": "eq", "value": "open" },
         { "path": "event.payload.issue.pull_request", "op": "exists", "not": true }
       ],
       "action": {
         "type": "http",
         "target": "action",
         "method": "POST",
         "path": "/api/runs",
         "headers": {
           "cf-access-client-id": "{{secret.clientId}}",
           "cf-access-client-secret": "{{secret.clientSecret}}",
           "authorization": "Bearer {{secret.token}}",
           "accept-language": "en",
           "idempotency-key": "{{event.deduplicationKey}}"
         },
         "body": {
           "repo": "{{event.payload.repository.full_name}}",
           "issue": "{{event.payload.issue.number}}",
           "source": "observation"
         },
         "acceptStatus": [403, 404, 409, 422],
         "track": {
           "id": "run.id",
           "path": "/api/runs/{{run.id}}",
           "state": ["run.error.kind", "run.state"],
           "states": {
             "queued": ["queued"],
             "running": ["starting", "running"],
             "needs_input": ["needs-input", "needs-env"],
             "succeeded": ["done"],
             "failed": ["failed"],
             "cancelled": ["cancelled"]
           },
           "url": "run.threadUrl",
           "artifactUrls": ["run.prUrl"],
           "question": "run.error.message",
           "error": "run.error.message",
           "errorCode": "run.error.code",
           "retryAt": "run.error.resetAt"
         }
       },
       "policy": { "maxPerHour": 20 }
     }
   }
   ```

   - `["example"]` is the same list as `action.senders` in the settings
   - If you set `action.label` in the settings, write the same name in `value` of the condition on `event.payload.label.name`. If the two names differ, the hook does not ask for your label, and after step 7 the table on the issue's page shows "Hook の条件に合わなかった" (did not match the hook's conditions). A label named `action` asks action without a row in the table
   - If you use `ACTION_MODEL`, add it to `body`, for example `"model": "claude-haiku-5-5"`
   - The four values in `acceptStatus` come back for a closed issue, or for a repository action has no token for. They count as a failure of that one issue and do not stop the hook. 401, which means a wrong token, is not in the list, so three in a row stop the hook
   - Make `maxPerHour` larger than the number of labels you add in an hour. Beyond it the hook stops, and the rest of the labels are not asked for
5. **Create it stopped and test it on past labels.** The conditions are right if `"matched"` is `true` for open issues you labeled yourself, and `false` for closed issues and labels from others. Nothing is sent yet

   ```sh
   api hooks --data @action.json
   HOOK=h_0123456789ab   # the id in the answer
   api "hooks/$HOOK/test" --data '{}'
   ```

6. **Turn it on.** From here, action gets two requests for each label

   ```sh
   api "hooks/$HOOK" -X PATCH --data '{"version":1,"enabled":true}'
   ```

   Add the label to a small issue, wait about two minutes, and look at these three

   | Where | What you should see |
   | --- | --- |
   | `api "executions?hook=$HOOK"` | `status` is `sent`, `responseStatus` is 200, and there is a `runId` |
   | The issue's page | 受け付けた (accepted). The run has the same ID as the `runId` above |
   | action | One run for the issue |

7. **Leave it to the hook alone.** Add `hook` to `action` in the settings and [deploy again](#update). The Worker stops calling action when the webhook arrives, and only the hook asks. Try one more label, and `responseStatus` is 202

   ```json
   "action": { "url": "https://action.example.com", "senders": ["example"], "hook": "h_0123456789ab" }
   ```

After the move, the results still appear on the same issue's page. Until the hook has sent the request, the result is "Hook に任せた" (left to the hook), and the reason column says why, such as "Hook の判定を待っている" (waiting for the hook to check it) or "承認待ち" (waiting for approval).

To go back, follow this order.

1. Leave the hook on, remove `action.hook` from the settings, and [deploy again](#update). From here, both ask again
2. Wait about two minutes. Then check that no request is left to send

   ```sh
   api hooks                                    # lastRunAt of tick is later than your deploy
   api "executions?hook=$HOOK&status=pending"   # {"executions":[]}
   api "executions?hook=$HOOK&status=waiting"   # {"executions":[]}
   ```

   `lastRunAt` is in UTC. If something is left, wait until both are empty. Answer the ones that wait for your approval. If you stop the hook without checking, a label you added just before you deployed is never asked for by either way
3. Stop the hook. `version` is its current version

   ```sh
   api "hooks/$HOOK" -X PATCH --data '{"version":1,"enabled":false}'
   ```

If you added a label while only the hook was asking, and never opened that issue's page, its table stays at "送信中" (sending) after you go back. action already has the request, so do not add the label again. `api "executions?hook=$HOOK"` shows the real result. To have the table right too, open each of those pages once before you go back. If you notice it only later, put `action.hook` back in the settings, deploy, open the pages, and go back in the same order. Turn the hook on before you do this, so that labels are still asked for.

## Hooks

A hook sends an HTTP request to a place you choose when an event you chose arrives. For example, it can post to your chat when an issue gets the label `bug`, or call your own tool when the status of an outside service changes. It can also send at a set time.

- A job that runs every minute does the sending, so a request leaves about a minute after its event arrives
- Hooks can send only to the hosts in `targets` in `observation.config.json`
- A new hook is stopped. You test it on past events, then turn it on
- You can use hooks from the [page](#pages) `/hooks` or from the API. The steps below use the API

### Your first hook

This hook comments on an issue when the issue gets the label `hook-test`. It sends to GitHub's own API. Once it works, point it at something of yours.

First, choose one repository that has the App. Create a label named `hook-test` and an issue to try it on.

1. **Create a GitHub token.** On GitHub, open **Settings** > **Developer settings** > **Personal access tokens** > **Fine-grained tokens** > **Generate new token**. For **Repository access**, choose **Only select repositories** and pick that repository. Under **Permissions**, set the repository permission **Issues** to **Read and write**
2. **Create a service token that may change hooks.** Create one more Access service token as in [step 2](#2-put-cloudflare-access-in-front), and add it to the **Service Auth** policy of the application for the whole hostname
3. **Add to your settings.** In `observation.config.json`, add `hookClientIds` inside `access`, and `targets` at the top level:

   ```json
   "access": {
     "teamDomain": "https://example.cloudflareaccess.com",
     "aud": "0000000000000000000000000000000000000000000000000000000000000000",
     "hookClientIds": ["the Client ID of the token from step 2"]
   },
   "targets": { "github": { "origin": "https://api.github.com" } }
   ```

4. **Put the GitHub token in the Worker.** The command asks for a value. Enter `{"github":{"token":"the token from step 1"}}`. The outer `github` is the name you gave in `targets`

   ```sh
   bunx void secret put HOOK_SECRETS
   ```

5. [Deploy again](#update)
6. **Write the hook.** Save this as `hook.json`:

   ```json
   {
     "definition": {
       "name": "Comment when an issue gets hook-test",
       "trigger": { "event": "github.issue.labeled" },
       "conditions": [
         { "path": "event.payload.label.name", "op": "eq", "value": "hook-test" }
       ],
       "action": {
         "type": "http",
         "target": "github",
         "method": "POST",
         "path": "/repos/{{event.payload.repository.owner.login}}/{{event.payload.repository.name}}/issues/{{event.payload.issue.number}}/comments",
         "headers": {
           "authorization": "Bearer {{secret.token}}",
           "accept": "application/vnd.github+json"
         },
         "body": { "body": "Sent by an observation hook." }
       }
     }
   }
   ```

7. **Create the hook.** The first five lines only make the later commands shorter

   ```sh
   export OBSERVATION=https://observation.example.com
   export HOOK_CLIENT_ID='the Client ID from step 2'
   export HOOK_CLIENT_SECRET='the Client Secret from step 2'
   api() { curl -sS "$OBSERVATION/api/$1" -H "CF-Access-Client-Id: $HOOK_CLIENT_ID" \
     -H "CF-Access-Client-Secret: $HOOK_CLIENT_SECRET" -H 'content-type: application/json' "${@:2}"; echo; }

   api hooks --data @hook.json
   ```

   The answer is `{"hook":{"id":"h_0123456789ab","version":1,"enabled":false, ...}}`. If something is wrong, `details` lists each place and reason. Keep the `id`:

   ```sh
   HOOK=h_0123456789ab
   ```

8. **Test it.** On GitHub, put the label `hook-test` on your issue. Then run this. It sends nothing

   ```sh
   api "hooks/$HOOK/test" --data '{}'
   ```

   `results` lists recent events that fit the `trigger` of this hook, newest first. `"matched":true` means the conditions hold. `request` is what would be sent. The secret stays as `{{secret.token}}`. If `results` is empty, either `trigger.event` is misspelled or the event has not arrived
9. **Turn it on.** It acts only on events that arrive from now on

   ```sh
   api "hooks/$HOOK" -X PATCH --data '{"version":1,"enabled":true}'
   ```

10. **Put the label on again.** Remove `hook-test` from the issue, add it back, and wait a minute or two. When the comment appears, the hook works. This shows what was sent:

    ```sh
    api "executions?hook=$HOOK"
    ```

If no comment appears, look at these:

| Look at | Meaning |
| --- | --- |
| `tick` in `api hooks` is `null` | The every-minute job has not started yet. Cloudflare's documentation says it can take up to 15 minutes after a deploy. When we tried on 2026-12-17, it took 9 to 11.5 minutes |
| `tick.lastError` in `api hooks` | Why the last run of the job failed. `null` means it did not |
| `api "executions?hook=$HOOK"` is empty | No event has arrived since you turned the hook on, or its conditions did not hold. Use `test` |
| `status` is `failed` | `api executions/<execution id>` has the answer in `responseStatus` and `responseExcerpt` |

When you are done, stop the hook or delete it:

```sh
api "hooks/$HOOK" -X PATCH --data '{"version":1,"enabled":false}'
api "hooks/$HOOK" -X DELETE
```

### Telling Discord without writing the request

Set a default place to tell once, and a hook can leave out its request. The only `kind` today is `discord`, for a Discord webhook.

1. **Make a Discord webhook.** In the settings of a Discord channel, open **Integrations** > **Webhooks**, create a webhook and copy its URL. The URL looks like `https://discord.com/api/webhooks/<number>/<key>`
2. **Add to your settings.** In `observation.config.json`, add Discord to `targets`, and add `notify` at the top level:

   ```json
   "targets": { "discord": { "origin": "https://discord.com" } },
   "notify": { "kind": "discord", "target": "discord" }
   ```

3. **Put the two parts of the URL in the Worker.** Run `bunx void secret put HOOK_SECRETS` and enter the whole JSON again, with the values of your other targets. The names must be `webhookId` and `webhookToken`:

   ```json
   { "discord": { "webhookId": "the number in the URL", "webhookToken": "the last part of the URL" } }
   ```

4. [Deploy again](#update)

Now a hook can leave out `action`. This one tells you when an issue gets the label `bug`:

```json
{
  "definition": {
    "name": "A bug came in",
    "trigger": { "event": "github.issue.labeled" },
    "conditions": [{ "path": "event.payload.label.name", "op": "eq", "value": "bug" }]
  }
}
```

The message is the name of the hook and the event type, like `A bug came in: github.issue.labeled`, with the URL of the issue or pull request on the next line. To write the message yourself, use `{ "type": "notify", "content": ... }`:

```json
{
  "definition": {
    "name": "A bug came in",
    "trigger": { "event": "github.issue.labeled" },
    "conditions": [{ "path": "event.payload.label.name", "op": "eq", "value": "bug" }],
    "action": { "type": "notify", "content": "Bug: {{event.after.title}}\n{{resource.url}}" }
  }
}
```

- `content` takes the same `{{...}}` as `body`. `{{secret.<name>}}` cannot be used in it
- An event without a URL of its own, such as `schedule.triggered` or `hook.stopped`, gets the message without the URL line
- observation adds what Discord asks for. It sends to `/api/webhooks/{{secret.webhookId}}/{{secret.webhookToken}}?wait=true`, sets `allowed_mentions` to `{"parse": []}` so an `@everyone` in the text pings nobody, and sends the `user-agent` `DiscordBot (<your URL>, 1.0)`. Your URL is `https://` and `domain`, or your workers.dev address
- A message longer than 2,000 characters is cut and ends with `…`
- If `notify` is missing from your settings, or its `target` is not in `targets`, a hook without `action` or with `type` `notify` is refused when you create it. Such a hook made earlier fails when it sends
- `GET /api/hooks` returns the hook as you wrote it. `test` and `executions` show the request that is sent
- When `notify` is set, `/hooks/new` fills its examples with this short form

### Writing a hook

| Key | Default | Meaning |
| --- | --- | --- |
| `name` | required | A name you choose |
| `trigger` | required | What starts the hook: `{ "event": "github.issue.labeled" }` or `{ "schedule": { "cron": "0 9 * * 1-5", "timezone": "Asia/Tokyo" } }`. `event` can also be a list of up to 10. A `schedule` must be at least 5 minutes apart |
| `trigger.delayMinutes` | no wait | With `event`, waits this long before sending, up to 30 days. Conditions on `resource.` are checked after the wait. Use it for things like "tell me if the issue is still open after three days" |
| `conditions` | required | A list. The hook sends when all of them hold. Use `[]` for none. In `{ "any": [ ... ] }`, one is enough |
| `action` | `{ "type": "notify" }` | The request. `type` is `http` or `notify`. `notify` tells your default place, as in [Telling Discord without writing the request](#telling-discord-without-writing-the-request). With `http`, `target`, `method` and `path` are required, and `headers`, `body`, `acceptStatus` and `track` are optional. `headers` cannot contain `x-observation-untrusted`. `acceptStatus` lists responses that count as success besides 2xx |
| `policy.maxPerHour` | `20` | How many requests may start in an hour. At most 300 |
| `policy.maxAttempts` | `3` | How many times one request is tried |
| `action.track` | not followed | Reads the state from the receiver's API until the work you asked for ends. See [Following the work you asked for](#following-the-work-you-asked-for) |
| `policy.approval` | `false` | With `true`, a person has to approve before the request is sent. See [Waiting for a person](#waiting-for-a-person) |
| `policy.review` | `false` | With `true`, waits for a person to check the work after it succeeded. Needs `action.track` |
| `policy.stopOnRunFailures` | `false` | With `true`, the hook also stops when the work it asked for failed three times in a row. Needs `action.track`. See [Stopping when the work fails](#stopping-when-the-work-fails) |
| `policy.cooldownMinutes` | none | Minutes, from 1 to 1440. After this hook acted on something, such as an issue, it does not send for later events on the same thing within this time. Those end as `skipped`. It does not apply to `run`, which you call yourself |

For a hook with an [AI judgment](#ai-judgments) condition, `policy.cooldownMinutes` is counted like this:

- Executions waiting for a judgment are not counted. It looks for an earlier execution in the window before the judgment, and again after the answer is true
- The window compares the times the executions were created. If a later execution was sent first, the earlier one can become `cooldown`
- When sending is delayed by calls made again or by a busy AI, the times they were sent can be closer than the window

Events have these names:

| `event` | When |
| --- | --- |
| `github.issue.created`, `github.pr.created` | It was opened |
| `github.issue.labeled`, `github.pr.closed`, `github.pr.synchronize` and so on | The last part is the [action](https://docs.github.com/en/webhooks/webhook-events-and-payloads) of GitHub's `issues` and `pull_request` events |
| `github.pr.merged` | It was merged. One closed without merging is `github.pr.closed` |
| `github.issue.comment_created`, `github.pr.comment_created`, `github.pr.review_submitted` and so on | Comments and reviews |
| `watch.changed` | The content of a URL in [`watches`](#keys-for-hooks) changed |
| `hook.stopped` | A hook [stopped by itself](#when-a-hook-stops-and-how-to-hear-about-it) |
| `execution.succeeded`, `execution.failed`, `execution.cancelled`, `execution.needs_input`, `execution.unknown` | [Work a hook asked for](#following-the-work-you-asked-for) ended or stopped. Only for hooks with `track` |
| `execution.expired` | A request of a hook without `track` ran out of time while waiting to be sent (on a 429, a retry, an approval or an AI judgment), or it was for an event that was [already more than 24 hours old](#hearing-about-requests-that-ran-out-of-time) when it arrived. For hooks with `track`, this is `execution.failed` |
| `intervention.requested`, `intervention.resolved`, `intervention.expired` | It became [a person's turn](#waiting-for-a-person), the person answered, or 7 days passed without an answer |
| A name you choose | You sent it to [`/api/events`](#sending-events-from-your-own-tools) |

A condition is `{ "path": ..., "op": ..., "value": ... }`.

- `op` is one of `eq`, `in`, `contains`, `gt`, `gte`, `lt`, `lte`, `exists` and `empty`. `"not": true` reverses it, and `"ignoreCase": true` ignores upper and lower case
- `event.payload` is the body GitHub sent. Take list items by number, as in `event.payload.issue.labels.0.name`
- `event.after.title` and `event.after.state` are the title and state when the event arrived. `event.actor` is who did it
- `resource.state`, `resource.title` and `resource.url` are the values at the time of the check. So are the labels and assignees in `resource.detail.labels` and `resource.detail.assignees`

In `path`, `headers` and `body` you can insert the same names, written like `{{event.after.title}}`. `{{hook.id}}`, `{{hook.name}}` and `{{execution.id}}` work too. `{{secret.<name>}}` works only in `path` and `headers`. For `path`, see [Sending to a URL that holds the key](#sending-to-a-url-that-holds-the-key).

- If a value does not exist, the request is not sent and counts as failed
- If the built request, or a value inserted as text, is nested more than 1,000 levels deep, the request is not sent and counts as failed
- A value in `path` is escaped to fit between two slashes. Even the `/` in `example/app` becomes `%2F`, so insert the owner and the name separately

### Following the work you asked for

A receiver may only say that it accepted the request, and finish the work later. For that, write `track` in `action`. The every-minute job reads the state from the receiver's API, and writes an event when the work ends. Without `track`, it ends when the receiver accepts the request.

This example is for a receiver that answers `POST /jobs` with `{"job":{"id":"42"}}` and gives the state at `GET /jobs/42`. The one for action (the app that makes the pull requests) is in [Handing the label to a hook](#handing-the-label-to-a-hook).

```json
"track": {
  "id": "job.id",
  "path": "/jobs/{{run.id}}",
  "state": "job.status",
  "states": { "running": ["queued", "running"], "succeeded": ["success"], "failed": ["failure", "error"] },
  "url": "job.url",
  "error": "job.message"
}
```

| Key | Meaning |
| --- | --- |
| `id` | Required. Where the ID of the work is in the answer to the request |
| `path` | Required. The path to read the state from. `{{run.id}}` becomes the ID read above. It is a `GET` to the same target with the same headers |
| `state` | Required. Where the state is in the answer to that `GET`. With a list of up to 5, the first one whose value is in `states` is used |
| `states` | Required. On the left, `queued`, `running`, `needs_input`, `succeeded`, `failed` or `cancelled`. On the right, the values the receiver uses. `succeeded` and `failed` must be there |
| `url` | Where the URL for a person to open is |
| `artifactUrls` | A list of up to 10 places with the URL of something the work made |
| `question` | Where the question is, for `needs_input` |
| `error` | Where the reason for a failure is |
| `errorCode` | Where the code for the kind of failure is, a value that does not change with the wording. A string of up to 200 characters or a number |
| `retryAt` | Where the time is when the work can be tried again, for example after a usage limit. Only a number of milliseconds since 1970 (UTC) is read. A time written as text is not |

- The first read is about 1 minute after the receiver accepted the request. After that, it waits a tenth of the time since then, between 1 and 60 minutes. For work that takes 30 minutes, you know about 3 minutes after it ends
- If the work has not ended after 24 hours, it stops reading, and the state is `execution.unknown`. The same happens when the receiver answers 404 or 410
- When the work ends, one event that starts with `execution.` is written. A request that could not be sent also becomes `execution.failed`. The event belongs to the same issue or other thing as the first event, so the next hook can use `resource.url` and so on
- `event.after` has `hookId`, `hookName`, `runState`, `runId`, `url`, `artifactUrls`, `error` and more. `event.payload` is the last answer that was read
- If the receiver sends an event to `POST /api/events` with `causedBy`, the state is read in the next run of the every-minute job, without waiting

`GET /api/executions` also shows the result in `runState`, `runUrl`, `artifactUrls`, `runError`, `runErrorCode` and `retryAt`. If the state could not be read, `checkError` says why.

The result can start the next hook. This one tells you when the action hook above made a pull request. Replace `h_0123456789ab` with the `id` of the hook that asked for the work.

```json
{
  "definition": {
    "name": "Tell me about a new pull request",
    "trigger": { "event": "execution.succeeded" },
    "conditions": [
      { "path": "event.after.hookId", "op": "eq", "value": "h_0123456789ab" },
      { "path": "event.after.artifactUrls", "op": "empty", "not": true }
    ],
    "action": {
      "type": "http",
      "target": "notify",
      "method": "POST",
      "path": "/messages",
      "headers": { "authorization": "Bearer {{secret.token}}" },
      "body": { "text": "New pull request: {{event.after.artifactUrls.0}}", "issue": "{{resource.url}}" }
    },
    "policy": { "maxPerHour": 50 }
  },
  "enabled": true
}
```

### Waiting for a person

A hook waits for a person in three cases. Each one expires after 7 days without an answer.

| `kind` | When | Answer (`decision`) |
| --- | --- | --- |
| `approval` | Before a request is sent, when `policy.approval` or `approval` in `targets` is `true` | `approve` sends it in the next run of the every-minute job. `reject` does not send it |
| `review` | After the work succeeded, when `policy.review` is `true` | `approve` or `reject` |
| `question` | When the work stopped at `needs_input`. Always made | `answer` or `dismiss`. `answer` needs `text` |

The answer to a `review` or a `question` only becomes the event `intervention.resolved`. What happens next is up to another hook. Set its `trigger` to `intervention.resolved`, and narrow it with conditions on `event.after.kind` and `event.after.decision`.

**If a target must always have approval, write `approval` in `targets`.** Every hook that sends to it then waits, and only someone who changes the settings and deploys can remove that. `policy.approval` is a mark on one hook. A token that can write hooks can still make another hook for the same target without it.

```json
"targets": { "deploy": { "origin": "https://deploy.example.com", "approval": true } }
```

#### Answering from a terminal

Only a person who is logged in can answer. A service token gets 403. Usually you answer on the [page](#pages) `/inbox`. To answer from a terminal, log in as yourself with [`cloudflared`](https://developers.cloudflare.com/cloudflare-one/tutorials/cli/). `login` opens your browser.

```sh
export OBSERVATION=https://observation.example.com
cloudflared access login "$OBSERVATION"
me() { curl -sS "$OBSERVATION/api/$1" -H "cf-access-token: $(cloudflared access token --app="$OBSERVATION")" \
  -H 'content-type: application/json' "${@:2}"; echo; }

me interventions
me "interventions/h_0123456789ab:123:approval/respond" --data '{"decision":"approve"}'
```

The first command lists what waits for an answer. Look at `title`, `resource.url` and `request`, which is the request it is about to send. In the second, replace `h_0123456789ab:123:approval` with an `id` from the list. If you approve, the request you saw is sent as it is. If someone else answered first, you get 409 and their answer.

Do not let an AI use a terminal or a browser that is logged in. Its answer looks the same as yours.

#### Hearing that it is your turn

Turn on this hook to hear when it is a person's turn, and when work failed.

```json
{
  "definition": {
    "name": "Tell me when it is my turn",
    "trigger": { "event": ["intervention.requested", "intervention.expired", "execution.failed", "execution.unknown"] },
    "conditions": [],
    "action": {
      "type": "http",
      "target": "notify",
      "method": "POST",
      "path": "/messages",
      "headers": { "authorization": "Bearer {{secret.token}}" },
      "body": { "text": "{{event.type}}: {{event.after.hookName}} ({{event.resourceId}})", "detail": "{{event.after}}" }
    },
    "policy": { "maxPerHour": 50 }
  },
  "enabled": true
}
```

- Do not put `approval` on the target that receives this. The notice that asks for approval would need approval too, and never arrive
- Do not write `track` in this hook
- If the receiver takes its key in the URL, write the key as `{{secret.<name>}}`, as in the next section. If you put the key itself into `path`, it stays in the database and in `GET /api/hooks`

#### Sending to a URL that holds the key

Some receivers, such as a Discord webhook, take the key in the URL. Write the key in `path` as `{{secret.<name>}}`. The value goes in just before the request is sent. The database, the API, the pages and the logs keep only the name. A Discord webhook address looks like `https://discord.com/api/webhooks/<number>/<key>`, so first add Discord to `targets`. To tell Discord without writing this request, use [`notify`](#telling-discord-without-writing-the-request).

```json
"targets": { "discord": { "origin": "https://discord.com" } }
```

Put the number and the key of the address into `HOOK_SECRETS` as two values. Enter the whole JSON again, with the values of your other targets.

```json
{ "discord": { "discord_id": "the number in the address", "discord_token": "the last part of the address" } }
```

Then write the hook like this.

```json
{
  "definition": {
    "name": "Tell Discord when it is my turn",
    "trigger": { "event": ["intervention.requested", "intervention.expired", "execution.failed", "execution.unknown"] },
    "conditions": [],
    "action": {
      "type": "http",
      "target": "discord",
      "method": "POST",
      "path": "/api/webhooks/{{secret.discord_id}}/{{secret.discord_token}}?wait=true",
      "headers": { "user-agent": "DiscordBot (https://observation.example.com, 1.0)" },
      "body": { "content": "{{event.type}}: {{event.after.hookName}} ({{event.resourceId}})", "allowed_mentions": { "parse": [] } }
    },
    "policy": { "maxPerHour": 50 }
  },
  "enabled": true
}
```

- A value in `path` may contain only letters, digits, `.`, `_`, `~`, `:` and `-`, and not `..`. If it contains anything else, the request is not sent and fails. Give each part of an address its own name where `/` separates them. For a Slack incoming webhook, that is `/services/{{secret.slack_workspace}}/{{secret.slack_hook}}/{{secret.slack_token}}`
- You can also write it after `?`. The same characters are allowed
- With `?wait=true`, Discord returns the message it saved. Without it, Discord returns no error even for a message it did not save
- `content` holds up to 2,000 characters. All of `{{event.after}}` can be longer, and three refusals in a row stop the hook
- The `after` of `hook.stopped` has no `hookName`. To hear about stopped hooks too, make another hook with `{{event.after.name}} ({{event.after.reason}})`, as in [the hook for stopped hooks](#when-a-hook-stops-and-how-to-hear-about-it). If you add it to the `trigger` of this hook, the value is missing, nothing is sent, and the hook stops after three tries
- `allowed_mentions` set to `{"parse": []}` keeps an `@everyone` in the inserted text from pinging anyone
- Discord's documentation asks HTTP API clients to send a `user-agent` like `DiscordBot (<URL>, <version>)`, and says requests without one may be refused. Put your own URL in it
- When the sent URL shows up in `error` or `responseExcerpt`, the values in `path` are put back as `{{secret.<name>}}`. Values in headers become `***`

#### Answering a question to continue

When an action run stops with a question, one `question` is made. Send the answer to action, and the work continues in the same thread. First add another target to `targets`, with the same `origin` as `action`.

```json
"targets": { "action-answer": { "origin": "https://action.example.com" } }
```

Then create a hook with this content.

```json
{
  "definition": {
    "name": "Continue with my answer",
    "trigger": { "event": "intervention.resolved" },
    "conditions": [
      { "path": "event.after.kind", "op": "eq", "value": "question" },
      { "path": "event.after.decision", "op": "eq", "value": "answer" }
    ],
    "action": {
      "type": "http",
      "target": "action-answer",
      "method": "POST",
      "path": "/api/runs/{{event.after.runId}}/messages",
      "headers": {
        "cf-access-client-id": "{{secret.clientId}}",
        "cf-access-client-secret": "{{secret.clientSecret}}",
        "authorization": "Bearer {{secret.token}}",
        "accept-language": "en"
      },
      "body": { "text": "{{event.after.text}}" },
      "acceptStatus": [403, 404, 409, 422],
      "track": {
        "id": "run.id",
        "path": "/api/runs/{{run.id}}",
        "state": ["run.error.kind", "run.state"],
        "states": {
          "queued": ["queued"],
          "running": ["starting", "running"],
          "needs_input": ["needs-input", "needs-env"],
          "succeeded": ["done"],
          "failed": ["failed"],
          "cancelled": ["cancelled"]
        },
        "url": "run.threadUrl",
        "artifactUrls": ["run.prUrl"],
        "question": "run.error.message",
        "error": "run.error.message",
        "errorCode": "run.error.code",
        "retryAt": "run.error.resetAt"
      }
    },
    "policy": { "maxPerHour": 20 }
  },
  "enabled": true
}
```

- In `HOOK_SECRETS`, `action-answer` gets an API token that action allows to send text. Do not allow that for the token of the label hook. Anyone with a token that can write hooks can send any text to this target
- When the continued run ends, events such as `execution.succeeded` are written as the result of this hook. If it stops with a question again, another `question` is made
- If you follow work of other receivers with `track` too, add a condition on `event.after.hookId`
- If you answered directly in the thread, close the question with `dismiss`

### The hooks API

| Request | What it does |
| --- | --- |
| `GET /api/hooks` | Lists all hooks. `tick` is the every-minute job: `lastRunAt` is its last run, and `lastCompletedAt` its last run in which no step failed. `polls` are your `watches` |
| `POST /api/hooks` | Creates one from `{"definition": {...}}`. Add `"enabled": true` to start it at once |
| `GET /api/hooks/<id>` | One hook, with every version of its definition |
| `PATCH /api/hooks/<id>` | Changes it. The body is `{"version": 1, "definition": {...}, "enabled": true}`. You can leave out either `definition` or `enabled` |
| `DELETE /api/hooks/<id>` | Deletes it. Waiting requests are cancelled, and the records of past ones stay |
| `POST /api/hooks/<id>/test` | Tests it without sending. `{"eventId": 12}` picks one event |
| `POST /api/hooks/<id>/run` | Sends once for the event in `{"eventId": 12}`, without checking the conditions |
| `GET /api/executions` | Lists requests, newest first. Filter with `hook`, `status`, `runState` and `limit` (50 by default, 200 at most) |
| `GET /api/executions/<id>` | One request, with what was sent and the start of the response |
| `POST /api/executions/<id>/retry` | Sends the same request again, if it is `failed`, `cancelled` or `expired` |
| `GET /api/interventions` | What waits for a person, the one that expires first at the top. Filter with `status` (`pending`, `resolved`, `expired`, `cancelled` or `all`) and `limit`. All but `pending` come newest first |
| `GET /api/interventions/<id>` | One of them |
| `POST /api/interventions/<id>/respond` | [Answers it](#answering-from-a-terminal). The body is `{"decision": "approve", "text": "optional"}` |

- `version` is the version you read. If someone else changed the hook first, the answer is 409. Read it again before changing it. Only a new `definition` raises the version
- The `cancelled` in the `PATCH` answer is the number of executions not sent yet that were cancelled when `enabled` changed. Stopping a hook turns them into `cancelled`. It is 0 when `enabled` does not change
- With `status` or `runState`, only the latest 1,000 requests are searched
- Each request has `resource` (`id`, `title`, `url` and `repo`), the issue or other thing it was sent for, and `hookName`, the name the hook had when it ran. To see if two requests are for the same issue, compare `resource.id`. `resource` is `null` for a hook that ran on a schedule, and when the event was deleted at the end of its retention
- `runErrorCode` and `retryAt` are filled in only for hooks with [`errorCode` and `retryAt`](#following-the-work-you-asked-for) in `track`. They are `null` for work that ended before you added them, and when the receiver gave no value. `retryAt` can be in the past
- `run` and `retry` also wait for the next run of the every-minute job. They answer 409 for a stopped hook. If the hook needs approval, both wait for a person
- A token in `apiClientIds` can only read. You, logged in, and tokens in `hookClientIds` can change things. Only you, logged in, can answer what waits for a person and take `policy.approval` off a hook

### When a hook stops, and how to hear about it

| Answer | What happens |
| --- | --- |
| 2xx | Success |
| 429, or 403 with `Retry-After` | The hook sends nothing until the time in `Retry-After`, or for an hour without one. Then it sends only the refused request first. Once that goes through, it sends the waiting ones, up to 6 each minute. It does not count as failed |
| No connection, no full answer in 10 seconds, 408, 5xx | It is sent again after 1 minute, and again 5 minutes after that |
| 3xx, any other 4xx | It fails and is not sent again |

In three cases a hook stops by itself and its waiting requests are cancelled:

- Three requests in a row failed. `stoppedReason` is `consecutive_failures`
- In a hook with `policy.stopOnRunFailures` set to `true`, the work it asked for failed three times in a row. `stoppedReason` is `consecutive_run_failures`. See [Stopping when the work fails](#stopping-when-the-work-fails)
- It tried to send more than its hourly limit. `stoppedReason` is `hourly_limit`

After fixing the cause, turn it on again with `{"version": ..., "enabled": true}`. It does not act on events that arrived while it was stopped. Use `retry` or `run` for the ones you need.

When a hook stops, an event `hook.stopped` is written. Another hook like this one can tell you. `notify` is a target of your own that you add to `targets`.

```json
{
  "definition": {
    "name": "Tell me when a hook stops",
    "trigger": { "event": "hook.stopped" },
    "conditions": [],
    "action": {
      "type": "http",
      "target": "notify",
      "method": "POST",
      "path": "/messages",
      "headers": { "authorization": "Bearer {{secret.token}}" },
      "body": { "text": "Hook stopped: {{event.after.name}} ({{event.after.reason}})", "hookId": "{{event.after.hookId}}" }
    },
    "policy": { "maxPerHour": 50 }
  },
  "enabled": true
}
```

If `HOOK_SECRETS` is malformed, the whole every-minute job stops, and this hook with it. `tick.lastError` in `GET /api/hooks` shows that. No hook can tell you about it. [The monitor](#hearing-when-the-every-minute-job-stops) can.

#### Stopping when the work fails

In a hook with `track`, once the receiver accepts the request, the work failing later does not count as a failure above. If the receiver accepts every time and the work fails every time, the hook does not stop, and you only get an `execution.failed` each time. With `policy.stopOnRunFailures` set to `true`, the result of the work counts too.

- `execution.failed` and `execution.unknown` add one, and `execution.succeeded` sets it back to 0. `execution.cancelled` and `execution.needs_input` leave it as it is
- A request that failed to be sent still adds one, as before. A request that was only accepted does not set it back to 0
- A request whose 24 hours ran out before it was sent does not count, in the same way that waiting on a 429 does not count
- When two requests read the same work, it counts once. This happens when `acceptStatus` has 409 and the receiver answers with the work that is already running

This example asks the receiver's `POST /api/runs` for a fixed job at 10:00 and 20:00 every day, and stops when the job fails three times in a row. Add the target to `targets` in your settings.

```json
"targets": { "jobs": { "origin": "https://jobs.example.com" } }
```

```json
{
  "definition": {
    "name": "Daily report",
    "trigger": { "schedule": { "cron": "0 10,20 * * *", "timezone": "Asia/Tokyo" } },
    "conditions": [],
    "action": {
      "type": "http",
      "target": "jobs",
      "method": "POST",
      "path": "/api/runs",
      "headers": { "authorization": "Bearer {{secret.token}}" },
      "body": { "task": "report" },
      "acceptStatus": [409],
      "track": {
        "id": "run.id",
        "path": "/api/runs/{{run.id}}",
        "state": "run.state",
        "states": { "queued": ["queued"], "running": ["running"], "succeeded": ["done"], "failed": ["failed"], "cancelled": ["cancelled"] },
        "error": "run.error.message"
      }
    },
    "policy": { "maxPerHour": 2, "stopOnRunFailures": true }
  },
  "enabled": true
}
```

#### Hearing about requests that ran out of time

When the every-minute job has been stopped for more than 24 hours, it finds many events that are already too old when it starts again. Their requests are not sent and become `expired`. You hear about them like this.

| Hook | Events |
| --- | --- |
| With `track` | One `execution.failed` for each request. `event.after.status` is `expired` |
| Without `track` | One `execution.expired` for each hook, covering the whole run of old events |

- `event.after.count` of `execution.expired` is the number of requests. A request whose time ran out while it waited to be sent gets its own event, and `count` is 1
- In an event that covers several requests, `event.after.executionId` is the id of the last one. When `count` is 2 or more, `event.resourceId` is empty, because there is no single resource. A hook that inserts a `resource.` value cannot send for it, and that counts as a failure. Three in a row, one from each of three hooks, stop it
- The event is written when the last of the old events has been read. The job reads 50 events a minute, so 3,000 events take about an hour. If the job stops again on the way, you hear about them after it starts again
- There are as many events as hooks. When 21 or more hooks without `track` run out of time together, the hook that tells you goes over the default `policy.maxPerHour` (20) and stops. Raise `policy.maxPerHour` if you use it that way

To stop hooks yourself:

- To stop one, `PATCH` it with `"enabled": false`. Its waiting requests are cancelled. A request that is already being sent is not stopped
- To stop all, set `targets` to `{}`, and `watches` to `[]` if you have any, and [deploy again](#update). The every-minute job then ends without doing anything. When you put `targets` back, it continues from where it was, leaving out events older than 24 hours

### Sending events from your own tools

Send to `POST /api/events` to turn what happens in your CI or scripts into events. A service token in `access.eventClients` can do this, and so can you when logged in.

```sh
curl "$OBSERVATION/api/events" -H 'content-type: application/json' \
  -H "CF-Access-Client-Id: $EVENT_CLIENT_ID" -H "CF-Access-Client-Secret: $EVENT_CLIENT_SECRET" \
  --data '{"type":"ci.run.failed","deduplicationKey":"run-1234","after":{"state":"failed"}}'
```

| Key | Meaning |
| --- | --- |
| `type` | Required. The name of the event. It cannot start with `github`, `schedule`, `watch`, `hook`, `execution`, `intervention`, `judgment`, `source`, or the kind of a [source](#sources) (`gmail`, `gcal`, `meeting`, `slack`, `freee`). It cannot start with `manual.relation.` either |
| `deduplicationKey` | Required. The same value from the same token is one event, however often you send it. If sending fails, send the same value again |
| `occurredAt`, `actor`, `resource`, `after`, `payload` | Optional. Hooks can use them in conditions and requests |
| `causedBy` | For a tool that a hook called, when it reports its result. The value is the `x-observation-execution` header it received |

The body can be up to 256 KB.

### Before you turn a hook on

- **Watch out for loops.** If what your hook calls changes an issue, that change can start the same hook again. Choose a `trigger` and `conditions` that such changes do not fit. The comment in the example above starts nothing, because a comment is not `labeled`. If a loop happens anyway, the hook stops at its hourly limit. If your tools send `causedBy` to `/api/events`, it also stops at the fifth step
- **Inserted values are written by other people.** Anyone can write the title and text of an issue in a public repository. If the receiver is an AI, put them under a different key from your instructions, so that they are not read as instructions. For example, `{"instruction": "Summarize this", "untrusted_title": "{{event.after.title}}"}`. You can also add a condition that `event.payload.sender.login` is you
- **The header `x-observation-untrusted` shows where those values are.** It lists the places in `body` where you inserted a value that someone else could have written, separated by commas, like `/untrusted_title,/context/log`. Each place is a JSON Pointer (RFC 6901), with every part passed through `encodeURIComponent`. An empty value means the whole `body`. If the receiver is an AI, keep the values at these places apart from your instructions. A request without such values does not have this header. Values inserted in `path` and `headers` are not listed. For GitHub, the list covers titles, labels, and everything in `event.payload` except numbers, IDs, `action`, `repository.full_name`, `sender.login` and the like. It covers every value that came from `watches` or `/api/events`
- **The same request can arrive twice.** This happens when the receiver got it but took more than 10 seconds to answer, or when the result could not be saved here. The header `idempotency-key` stays the same when a request is sent again, so the receiver can tell. If twice is not acceptable, set `policy.maxAttempts` to 1
- **Requests more than 24 hours after their event are not sent.** This keeps old requests from going out together after a long stop. A request whose time ran out while it waited to be sent becomes an `execution.failed` event (`event.after.status` is `expired`) for a hook with `track`, and an `execution.expired` event for a hook without it. Requests for events that were already more than 24 hours old when they arrived become events with the same names, but for a hook without `track` they are [put into one](#hearing-about-requests-that-ran-out-of-time)
- **Running `scripts/backfill-core.ts` can start hooks.** If it copies an event that arrived in the last 24 hours and was missing from the shared tables, active hooks act on it. If you do not want that, stop the hooks first. The issues that `scripts/backfill-items.ts` adds start nothing

## Hearing when the every-minute job stops

The notices that a hook stopped or failed are sent by the every-minute job itself. When that job stops, every hook stops and nothing tells you. The code in `monitor/` is a second, small Worker in your Cloudflare account that watches it from outside and posts to Discord. It is optional.

Every 2 minutes it reads `GET /api/hooks`. When it has not seen a completed run for 10 minutes, it posts one message. When runs complete again, it posts one more. The messages are in Japanese. It counts all of these:

- Cron no longer calls the job
- The job is called but fails partway every time, for example because `HOOK_SECRETS` is malformed. `tick.lastRunAt` still advances then, so the monitor reads `tick.lastCompletedAt`
- `GET /api/hooks` cannot be reached, answers something other than 200, or answers something it cannot read

To set it up:

1. In Zero Trust, create another service token, and add a **Service Auth** policy for it to the application that protects the whole hostname
2. Add its Client ID to `access.apiClientIds` in `observation.config.json`, and deploy observation as in [Update](#update). A token in that list can only read, but it can read everything under `/api/`, including the content of your events
3. Deploy the monitor:

```sh
cd monitor
bunx void connect --platform cloudflare
printf %s 'https://observation.example.com' | bunx void secret put OBSERVATION_URL
printf %s 'Client ID of the new token' | bunx void secret put CF_ACCESS_CLIENT_ID
printf %s 'its Client Secret' | bunx void secret put CF_ACCESS_CLIENT_SECRET
printf %s 'your Discord webhook URL' | bunx void secret put DISCORD_WEBHOOK_URL
env -u CF_ACCESS_CLIENT_ID -u CF_ACCESS_CLIENT_SECRET -u CF_ACCESS_READINESS_ORIGIN bunx void deploy --platform cloudflare
```

The deployment creates a Worker named `observation-monitor` and a KV namespace. The Worker gets a `workers.dev` address, because `void deploy` needs an address to check the new version. Nothing of yours is served there. Keep `monitor/void.lock.json`. After `git pull`, deploy the monitor again only when `monitor/` has changed.

Deploy observation first. An older observation has no `lastCompletedAt`, and the monitor reports it as stopped.

Until all four secrets are set, the monitor does nothing. It reads nothing, posts nothing, and writes the missing names to its Worker log every 2 minutes. Missing secrets do not stop `void deploy`, so you can deploy first and set them later.

To deploy the monitor from CI, install dependencies at the root of the repository and then run `cd monitor && bunx void deploy --platform cloudflare`. `monitor/` has no `package.json` of its own. In Cloudflare Workers Builds, that is root directory `/` with this as the deploy command.

- With `--platform cloudflare`, you do not need `void connect` in CI. Give the job `CLOUDFLARE_API_TOKEN`, and `CLOUDFLARE_ACCOUNT_ID` if the token can use more than one account
- You do not need `void.lock.json` in the repository. Without it, the deployment creates the KV namespace `observation-monitor-kv`, and later runs reuse the namespace with that name
- Do not put `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` or `CF_ACCESS_READINESS_ORIGIN` in the build variables of this Worker. `void deploy` reads the same names as credentials for its own check, and the token of the monitor is not for that
- Set `CLOUDFLARE_WORKERS_SUBDOMAIN` to your account subdomain. Without it, Void looks up the `workers.dev` address after publishing, and if it cannot, the command fails although the Worker is already published

We read this in the code of Void 1.14.0 and built `monitor/` locally. We have not run it on Workers Builds or any other CI, and we have not checked whether Workers Builds can create the Worker the first time.

What it does not cover:

- It runs on Cloudflare too. If Cron Triggers fail across your account or Cloudflare, the monitor stops with the job, and nothing is posted
- Nothing watches the monitor. If one of the four secrets is missing, nothing is posted
- While KV cannot be written, for example after the daily limit of the free plan, nothing is posted, so that the same message does not repeat every 2 minutes. The error is in the Worker log. If only the record after a message fails to be written, the message is posted again every 2 minutes
- While Discord does not accept a message, the monitor writes to KV every 2 minutes, about 720 times a day. The free plan allows 1,000 writes a day for the whole account
- With `targets` and `sources` both empty, the job records nothing, so the monitor reports it as stopped. Delete the monitor, or ignore the message
- A failing source or `watches` entry does not count. The job itself still completes
- It uses one more Cron Trigger. The free plan allows five for the whole account

## Sources

Besides GitHub, observation can read five other services. Each one writes the same kind of rows (`observation_events`, `resources`, `resource_relations`), so hooks can act on them. Nothing is read until you add the service to `sources` in the settings.

| Kind | What it records | How | Guide |
| --- | --- | --- | --- |
| `gmail` | Mail you receive in the labels you choose, and your replies to it | Reads every 5 minutes | [gmail.md](docs/sources/gmail.md) |
| `gcal` | Events added, changed or cancelled, and when events start and end | Reads every 5 minutes | [gcal.md](docs/sources/gcal.md) |
| `meeting` | Meeting notes sent by email from the senders you list | Reads every 10 minutes | [meeting.md](docs/sources/meeting.md) |
| `slack` | Messages posted, edited and deleted in the channels you choose | Slack sends them to the Worker | [slack.md](docs/sources/slack.md) |
| `freee` | Income deals registered, settled or deleted, and money arriving in your accounts | Reads every 15 minutes | [freee.md](docs/sources/freee.md) |

None of them writes to the service. To add a service of your own, see [docs/adding-a-source.md](docs/adding-a-source.md).

### Turning one on

1. Follow the guide of the service. It shows the settings, how to authorize, and the secret to store with `bunx void secret put` (`SOURCE_GOOGLE`, `SOURCE_SLACK` or `SOURCE_FREEE`)
2. Add the entry to `sources` in `observation.config.json`. The key that decides what is read (`labels`, `calendars`, `senders`, `channels`, `companyId`) is required, so nothing is read by default
3. [Deploy again](#update)

The job that runs every minute reads the services that are due. It runs even without `targets`, so you can observe without any hooks.

### Letting Slack through Access

Slack sends its events to `POST /webhook/<id>`, where `<id>` is the `id` of the entry in `sources`. Like the GitHub webhook in [step 2](#2-put-cloudflare-access-in-front), this path must skip the login. Create another self-hosted application for the same hostname with the path `webhook/<id>`, for example `webhook/slack`, and give it one policy: action **Bypass**, include **Everyone**.

The Worker lets a request past its own login check only when the path is exactly `/webhook/<id>` and `<id>` is a Slack entry in `sources`. It refuses other methods, and records a request only when its Slack signature is valid. A request larger than 1 MB is refused.

### What hooks can see

Each kind decides which of its values a hook may insert into a request. By default, subjects, addresses, message texts and amounts are kept but not given to hooks. Hook conditions can still read all kept values. To give a value to hooks, list its path in `expose` of the entry, for example `"expose": ["event.payload.subject"]`. The guide of each service has the paths you can list. Values that someone else could have written are marked in the header `x-observation-untrusted`, as described in [Before you turn a hook on](#before-you-turn-a-hook-on).

### How long rows are kept

Rows of an entry in `sources` are deleted after `retentionDays` (default 90, from 1 to 3650). The job deletes up to 200 events and 100 resources of each source an hour, so a large backlog takes several hours. Rows from GitHub, `watches` and `/api/events` are never deleted this way.

### How long webhook bodies are kept

Without `githubPayloadRetentionDays`, the bodies of GitHub webhooks (`events.payload`) are kept forever. With it, the body of a delivery is emptied once it is older than that many days. The row stays, with the delivery ID, the size and the other columns, so redelivery is still recognized and the history on `/item` and the statistics do not change. The value is from 31 to 3650. A hook may wait up to 30 days with `delayMinutes` and then has one more day to send, and it reads the body during that time.

The job that runs every minute empties up to 100 rows at a time. It runs once an hour, and again on the next minute while more rows are due, so the first run after you add the key takes a while. It starts from the oldest row and does not read the rows it has finished. A failure shows up as `lastError` of `payload:github` in `polls` of `GET /api/hooks`.

After a body is emptied:

- `event.payload` is `null` on the event page, in `/api/events/:id` and in the MCP tool `get_event`
- A trial or a manual run of a hook on such an event sees no payload. Conditions on `event.payload` then do not give the result they gave when the event arrived, and a request that inserts a value from it is not built. Retrying an execution still works, because the request was saved
- `scripts/backfill-links.ts` cannot read the pull request text. Links that are already stored stay
- The bodies cannot be restored. Values already copied to `items`, `item_meta`, `links` and `executions` stay

SQLite reuses the emptied space for later writes. We have not checked whether the database size that D1 reports, which counts toward the limit, goes down.

A version that does not know this key refuses to build with it (`unknown key`). Add the key after updating, and remove it before going back.

Removing an entry from `sources` stops reading it, but keeps its rows. To delete them, run the script below. Without `--apply` it only counts. `--credential` also deletes the stored freee tokens of that credential, and is refused while another entry still uses them.

```sh
bun scripts/purge-source.ts --source <id> [--credential <kind>:<name>] [--remote] [--apply]
```

### When a source stops

If a token is revoked or a secret is missing, the source stops and writes one `source.stopped` event. A hook with `"trigger": {"event": "source.stopped"}` can tell you. Other sources and hooks keep running. Fix the secret or the settings and deploy again: the source starts again by itself on the next minute. The guide of each service lists the reasons and the fixes.

`GET /api/sources` shows each source: how it is read, what it reads, whether it is `active`, `failing` or `stopped`, the last error, and when the last event arrived. Addresses in it are shortened, like `o***@example.com`. People and the tokens in `apiClientIds` and `hookClientIds` can read it.

## AI judgments

A hook can ask an AI to answer one of its conditions with true or false. For example, the AI decides whether the text of an issue asks for a quote, and the hook tells you if it does.

- The AI is asked only when every other condition holds. It is called once for each pair of a hook and an event, and called again when there is no answer
- The run every minute that picks up the event does not judge it. The next run asks the AI, and the run after that sends the request. So a hook with a judgment sends about two minutes later than one without
- One run judges at most two. When more are waiting, they take longer
- Until both `ai` in the settings and the secret `AI_API_KEY` are set, AI judgments do not run

### Key and settings

1. Add `ai` to `observation.config.json`. `provider`, `model` and `price` are required, and `limits` is optional. `price` is in US dollars per million tokens. The cost is calculated from it, so write the real price of your model

   ```json
   "ai": {
     "provider": "anthropic",
     "model": "claude-haiku-5-5",
     "price": { "inputPerMTok": 0.1, "outputPerMTok": 0.5 },
     "limits": { "usdPerCall": 0.01, "usdPerDay": 0.5, "callsPerDay": 300, "callsPerHookPerDay": 50, "testCallsPerDay": 20 }
   }
   ```

2. Store the API key from your AI provider in the Worker with `bunx void secret put AI_API_KEY`
3. [Deploy again](#update)

- Until both `ai` and `AI_API_KEY` are set, a request to create or change a hook with a judgment condition gets 400
- `provider` can only be `anthropic` for now
- The AI is called with thinking set to `disabled`, so a model that refuses this cannot be used. `claude-opus-5-5` and `claude-sonnet-5-5` return 400, and all judgments stop. The settings check does not look at whether a model accepts `disabled`. `claude-haiku-5-5` accepts `disabled` at effort `high` or below, and judgments are called with effort `low`. The [extended thinking documentation](https://platform.claude.com/docs/en/build-with-claude/thinking) lists what each model accepts

### Writing a judgment condition

A judgment condition is one item in `conditions`. When an issue is created, the example below asks the AI whether its title and text ask for a quote, and tells `notify` if they do. `notify` is your own receiver in `targets`. The example keeps the Japanese name from README.ja.md, `見積もりの依頼を知らせる` (tell me about requests for a quote).

```json
{
  "definition": {
    "name": "見積もりの依頼を知らせる",
    "trigger": { "event": "github.issue.created" },
    "conditions": [
      {
        "path": "judgment.match",
        "op": "eq",
        "value": true,
        "judge": {
          "question": "Is the customer asking for another proposal or a quote?",
          "fields": ["event.after.title", "event.payload.issue.body"]
        }
      }
    ],
    "action": {
      "type": "http",
      "target": "notify",
      "method": "POST",
      "path": "/messages",
      "body": { "text": "Quote request: {{event.after.title}}", "issue": "{{resource.url}}" }
    }
  },
  "enabled": true
}
```

| Key | Rule |
| --- | --- |
| `path`, `op`, `value` | Always `judgment.match`, `eq` and `true` |
| `judge.question` | The question for the AI, 1 to 500 characters |
| `judge.fields` | The paths of the values sent to the AI: 1 to 8 paths that start with `event.` or `resource.`, at most 1,024 bytes together |

- A hook can have only one judgment condition. It cannot be inside `any`, and it cannot have `not` or `ignoreCase`
- Paths that start with `judgment.` cannot be used in other conditions or inserted into a request. The reason the AI gives never goes into a request
- Only the values in `fields` are sent to the AI. Together they can be up to 8,192 bytes. Beyond that, the longest values are cut from the end, and the cut paths are listed in `truncated` in the record of the judgment
- `event.after.title` and `event.payload.issue.body` in the example are values that the GitHub source rules let out. Other people can write them, so they are listed in `untrusted` in the record
- A judgment uses the `question` and `fields` of the version the hook had when the execution was created. If you change the hook while it waits, the request of that version is still sent

### Trying a judgment

`POST /api/hooks/<id>/test` does not call the AI by default. Each result has `judgment.state` set to `unjudged`, and `evaluation` shows the judgment condition as not holding. `request` holds the request that would be sent if the answer were true.

With `{"judge": true}` in the body, the AI is called once, for the first event where the other conditions hold and the request can be built. `{"eventId": 12, "judge": true}` chooses the event.

- These calls count against the limits: `testCallsPerDay`, which is only for `/test`, and also the total calls and cost, and the calls of the hook
- The result is not kept in the records of judgments and executions, only in `ai_calls`, the ledger of calls to the AI

| `judgment.state` | Meaning |
| --- | --- |
| `unjudged` | The AI was not called |
| `judged` | The AI answered. `outcome` is `yes`, `no`, `refused`, `malformed` or `failed`, with `reason` and `costUsd` |
| `withheld` | `fields` has a value that the source rules do not let out. The AI was not called |
| `unavailable` | `ai` or the key is missing, judgments are stopped, or the AI is busy and it is waiting |
| `limited` | A limit was reached |

### Reading the result

To see why nothing was sent, look at `errorCode` in `GET /api/executions?hook=<id>&status=skipped`.

| `errorCode` | Meaning |
| --- | --- |
| `judged_no` | The AI answered false |
| `judge_refused` | The AI refused to answer |
| `judge_malformed` | The answer was not in the expected form: not JSON, wrong keys, or cut off |
| `judge_failed` | No answer in three calls, because of time-outs or errors on the other side |
| `judge_unavailable` | `ai` or the key was missing, or judgments were stopped because the key or the settings were wrong. The AI was not called |
| `judge_limited` | A limit was reached. The AI was not called |
| `judge_withheld` | `fields` had a value that the source rules do not let out. The AI was not called |

In `GET /api/executions/<id>`, `execution` has `judgment` and `untrusted` only for an execution of a hook with a judgment condition.

| Key in `judgment` | Content |
| --- | --- |
| `outcome` | `yes`, `no`, `refused`, `malformed`, `failed`, `unavailable`, `limited`, `withheld` or `cancelled`. null until the judgment ends. `cancelled` means the execution was cancelled or expired before it was judged |
| `reason` | The reason the AI wrote, up to 300 characters |
| `question`, `fields` | The question and paths of the version the execution was created with |
| `input` | The values sent to the AI, with `data`, `untrusted` and `truncated` |
| `model`, `attempts`, `costUsd` | The model, how many calls were made, and the cost in US dollars including calls made again |
| `decidedAt` | When the judgment ended. null until then |

- `untrusted` is `["judgment.reason", "judgment.input.data"]`. The AI wrote `reason` after reading text that other people wrote. Do not treat it as an instruction
- `input` and `reason` become null about 30 days after they were created

### When there is no answer

If there is no clear answer, nothing is sent.

| What happened | What it does |
| --- | --- |
| The AI refused, or the answer had the wrong form | Closes it without calling again. The same input tends to get the same answer |
| No answer in 15 seconds, no connection, 408, 409, or a 5xx other than 501, 505 and 529 | Calls again after 1 minute, and again 5 minutes after that. If all three calls fail, `judge_failed` |
| 429, or 529 for overload | Stops calling the AI for every judgment until the time in `retry-after`, or for 5 minutes without it. If it stops again right after, it waits at least 5, 10, 20 and then 30 minutes, even with a short `retry-after`, and makes only one call when the wait ends. Waiting executions go on waiting, and become `expired` after 24 hours. These calls do not count against the limits |
| 401, 403 | Stops calling the AI for every judgment until you change the key. Waiting executions become `judge_unavailable` |
| Another 4xx, such as 400 or 404, or 501 or 505 | Stops calling the AI for every judgment until you change `ai` in the settings. Waiting executions become `judge_unavailable` |
| A limit was reached | Does not call, and sets `judge_limited` |

- After you change the key or `ai` and deploy again, the stop is lifted the next time a judgment is due. Executions that became `judge_unavailable` while it was stopped are not judged again
- A call made again counts as one call against the limits. A call that got 429 or 529 counts against neither the calls nor the cost, and is not kept in the ledger. When the AI answers again, judgments go on from the end of the current wait
- Even if the 429s go on without a break for 24 hours, the every-minute job calls the AI at most 52 times. Calls from `/test` are not part of these 52. When answers and 429s come in turns, there are at most 3 calls with 429 for each call that counts against the limits

### Limits and cost

| Limit | Key | Default |
| --- | --- | --- |
| The worst cost of one call | `ai.limits.usdPerCall` | $0.01 |
| Total cost | `ai.limits.usdPerDay` | $0.50 |
| Total calls | `ai.limits.callsPerDay` | 300 |
| Calls for one hook | `ai.limits.callsPerHookPerDay` | 50 |
| Calls from `/test` | `ai.limits.testCallsPerDay` | 20 |

- Cost and calls are counted over the last 24 hours from now. They do not start again when the day changes
- `usdPerCall` is not checked at each call. The settings check refuses your settings if the worst cost of one call, calculated from `price`, is more than `usdPerCall`. The worst cost is the cost for a `question` of 500 characters and 8,192 bytes of values
- Before calling the AI, it reserves the worst cost. When the answer comes, the reservation is changed to the real cost. A call that gets no answer, such as a timeout, a 5xx or a 401, stays in the ledger at the worst cost and is included in the judgment's `costUsd`. A call that got 429 or 529 is not kept
- When a limit is reached, only judgments stop. Hooks without a judgment condition work as before
- `GET /api/ai` shows whether the settings and the key are there (`settings`, `key`, `configured`), the model, the limits, and the calls and cost of the last 24 hours (`last24h`). It also shows why and since when judgments are stopped (`stopped`), and until when it waits because the AI is busy (`pausedUntil`). Times are ISO 8601 strings, as in the other APIs. People and the tokens in `apiClientIds` and `hookClientIds` can read it

When judgments stop, a `judgment.stopped` event is written. The reason is in `event.after.reason`.

| `reason` | When |
| --- | --- |
| `usdPerDay`, `callsPerDay` | The total cost or calls reached the limit |
| `callsPerHookPerDay` | One hook reached its limit. `event.after.hookId` has the id of the hook |
| `auth` | The key was not accepted (401, 403) |
| `config` | The settings were wrong, and a status such as 400, 404 or 501 came back |
| `unconfigured` | Judgments are waiting, but `ai` or the key is missing |
| `rate_limited` | Waiting because of 429 or 529. `event.after.until` has the time to call again |

- There is at most one such event for each reason on each UTC day. For `callsPerHookPerDay`, there is at most one for each hook
- A hook with `"trigger": {"event": "judgment.stopped"}` can tell you. Insert values such as `{{event.after.reason}}` in its body

In a prototype for the design, `claude-haiku-5-5` was called 66 times. One call cost $0.0000874 at the median and $0.00104 at most. At the median, 300 calls a day cost about $0.026. The reservation uses the worst cost, about $0.0024, so with the daily limit of $0.50, it stops after about 200 calls if every input is the worst.

Prices per million tokens, as read on the [pricing page](https://platform.claude.com/docs/en/about-claude/pricing) on 2026-12-17:

| Model | Input | Output | Worst cost of one call | For judgments |
| --- | --- | --- | --- | --- |
| `claude-haiku-5-5` | $0.1 | $0.5 | about $0.0024 | Works. This is the model in the settings example |
| `claude-sonnet-5-5` | $2 | $10 | about $0.049 | Does not work. It refuses thinking set to `disabled` with 400. With the default `usdPerCall`, the settings check refuses it too |
| `claude-opus-5-5` | $4 | $20 | about $0.097 | Does not work, for the same reasons as `claude-sonnet-5-5` |

### Before you send values to an AI

- **Only the values in `fields` that the source rules let out go to the AI.** The subject and text of Gmail messages are not sent until you add their paths to `expose` of the source in `sources`. Sources of the kinds `gmail`, `gcal` and `meeting` send nothing until you set `aiAccess` to `true`. If `fields` has a value that is not let out, the AI is not called and the execution becomes `judge_withheld`
- **An instruction hidden in the text can change only whether this event is sent.** Where the request goes, the approval and what is sent come from the hook and the settings. Only true or false is used from the answer, and `reason` never goes into a request
- **Values sent for a judgment stay after the event is gone.** Even for a source whose `retentionDays` is less than 30 days, the values stay in `input` of the judgment for about 30 days. While `targets` is `{}`, they are not deleted even after 30 days
- **The read API does not look at `aiAccess`.** `/api/events` and the others return what the source rules let out, also for sources whose `aiAccess` is `false`. Whether to give a token in `apiClientIds` or `hookClientIds` to an outside AI is up to you
- **Even for a source whose `aiAccess` is `false`, the [MCP server](#mcp-server) shows that it stopped.** That is its `source.stopped` event
- **Every read from an MCP client adds to the rows D1 reads.** One list looks at about the latest 1,000 rows. Calculated from single local measurements, 200 reads a day take about 400,000 rows, about 8% of the 5 million rows a day of the free plan. If all the rows it looks at are events made from the results of hooks six steps deep, it is about 4.4 million rows (about 88%). How often it reads is up to the outside AI

## MCP server

An AI client can read what Observation saw and draft hooks at `https://observation.example.com/mcp`. It never turns a hook on, answers an approval, runs or retries anything. Those stay with you and your tokens.

| Tools | Who can call them |
| --- | --- |
| `list_events`, `get_event`, `search_resources`, `get_resource`, `list_relations`, `list_executions`, `get_execution`, `list_interventions`, `list_hooks`, `get_hook`, `describe` | Every client that passes the `/mcp` application |
| `create_hook`, `update_hook`, `test_hook`, `pause_hook` | Only the email addresses and client IDs in `access.mcp.proposers` |

- A hook the client creates is off. `update_hook` changes only a hook that is off, so stop it first with `pause_hook`. After reading it, turn it on yourself with "有効にする" (turn on) on the [page](#pages) `/hooks/<id>`. You can also use [`PATCH /api/hooks/<id>`](#the-hooks-api) with `"enabled": true`. The author is recorded as `mcp:<email or client ID>`
- The contents of a source with `aiAccess` set to `false` are never shown. Its events and resources are left out, and an execution or a question that started from it comes back with only its id, state and times. The names of the values left out are in `withheld`. When such a source stops, its `source.stopped` event is still shown, with the ID of the source, why it stopped and the error Observation wrote
- `untrusted` lists the values that came from outside, such as the text of a message. The tool descriptions tell the client not to follow instructions found in them
- `test_hook` refuses a hook that reads or inserts a value the client may not see. A match or a miss would tell it that value

### Set it up

1. **Create a service token** for the clients that can send headers (Claude Code, Codex), as in [step 2](#2-put-cloudflare-access-in-front). Do not add it to the application for the whole hostname
2. **Protect `/mcp` with its own application.** Create another self-hosted application for `observation.example.com` with the path `mcp`. Give it two policies:

   | Action | Include | For |
   | --- | --- | --- |
   | **Allow** | **Emails**: your address | ChatGPT and claude.ai, through Managed OAuth |
   | **Service Auth** | **Service Token**: the token from step 1 | Claude Code and Codex |

3. **Turn on Managed OAuth** on this application only, for ChatGPT and claude.ai: **Edit** > **Advanced settings** > **Managed OAuth**. Allow localhost and loopback clients, and add `https://chatgpt.com/connector/oauth/*` and `https://claude.ai/api/mcp/auth_callback` to the allowed redirect URIs. Leave Managed OAuth off on the application for the whole hostname
4. **Copy the AUD tag** of this application, and add it to the settings with the callers that may draft hooks:

   ```json
   "access": {
     "teamDomain": "https://example.cloudflareaccess.com",
     "aud": "0000000000000000000000000000000000000000000000000000000000000000",
     "mcp": { "aud": "1111111111111111111111111111111111111111111111111111111111111111", "proposers": ["you@example.com", "11111111111111111111111111111111.access"] }
   }
   ```

5. [Deploy again](#update). Without `access.mcp`, `/mcp` is handled like a path that does not exist. People and the local development server get 404

The Worker accepts the login token of the `/mcp` application only at `/mcp`, and treats it as an AI client even when it carries your email. A token from that application does not open the pages or `/api/`. A test with two throwaway applications showed the same at Access: both the service token and an OAuth token of the `/mcp` application were sent to the login page at `/` and `/api/hooks`.

### Connect a client

Claude Code:

```sh
claude mcp add --transport http observation https://observation.example.com/mcp \
  --header "CF-Access-Client-Id: $CLIENT_ID" --header "CF-Access-Client-Secret: $CLIENT_SECRET"
```

Codex, in `~/.codex/config.toml`. The values are read from the environment variables named here:

```toml
[mcp_servers.observation]
url = "https://observation.example.com/mcp"
env_http_headers = { "CF-Access-Client-Id" = "OBSERVATION_CLIENT_ID", "CF-Access-Client-Secret" = "OBSERVATION_CLIENT_SECRET" }
```

ChatGPT and claude.ai: add a custom connector with the URL `https://observation.example.com/mcp`, and log in with Access when the browser opens. Whether these two connect when only `/mcp` has Managed OAuth has not been tested. Check once after setting it up.

## Settings

Edit `observation.config.json`, then [deploy again](#update). An unknown key or a wrong value stops the deployment with an error.

| Key | Default | Meaning |
| --- | --- | --- |
| `name` | required | Worker name. If you change it after installing, you get a second Worker |
| `allowedAccounts` | required | GitHub users and organizations to record |
| `githubPayloadRetentionDays` | none | Days to keep the bodies of GitHub webhooks, from 31 to 3650. Without it they are kept forever. See [How long webhook bodies are kept](#how-long-webhook-bodies-are-kept). `observation.config.example.json` has 90, so remove the line to keep everything |
| `accountId` | none | Cloudflare account ID |
| `domain` | none | Your hostname. Without it, the Worker uses workers.dev, which we have not tested |
| `workersSubdomain` | none | The part before `.workers.dev` in your account. Not needed with `domain` |
| `database` | same as `name` | D1 database name |
| `access.teamDomain`, `access.aud` | none | Your Access team and application. Without `access`, the Worker gets no public address at all |
| `access.apiClientIds` | none | Client IDs of the service tokens that may read `/api/` |
| `access.hookClientIds`, `access.eventClients`, `targets`, `notify`, `watches` | none | For [hooks](#hooks). See [Keys for hooks](#keys-for-hooks) |
| `action.url` | none | Address of your action |
| `action.senders` | none | GitHub users whose label starts a run. Required with `action.url` |
| `action.label` | `action` | Name of the label that starts a run. Upper and lower case are not told apart. 1 to 50 characters, with no space at either end and no line break |
| `action.hook` | none | ID of the hook that takes over the label. With it, the webhook no longer calls action, and the table on `/item` shows the result of the hook's execution. See [Handing the label to a hook](#handing-the-label-to-a-hook) for the steps to move |
| `yonabe` | none | The former name of `action`, with the same keys inside. Write one of the two, not both. With `yonabe`, the names of the Worker variables start with `YONABE_` instead of `ACTION_`. [Update](#updating-to-the-version-that-renames-yonabe-to-action) has the steps to move |
| `repoAliases` | none | Repositories you renamed. Each entry has `stored`, the name already in the database, and `shown`, the new name |
| `links.defaultIssueRepo` | none | Repository used by `/api/links?issue=` when `repo` is missing |
| `links.bareRefRepos` | none | Repositories where a bare `#12` in a pull request counts as an issue. See [/api/links](#apilinks) |
| `links.ignoredPrefixes` | none | Words that stop the next `#12` from counting, for example the name of another tracker |
| `sources` | none | Services to observe besides GitHub. See [Sources](#sources) and the guide of each service. Keep `retentionDays` longer than the `delayMinutes` of your hooks. If it is shorter, the event is deleted while the hook waits, and the request ends as `expired` without being sent |
| `ai` | none | For hook conditions judged by an AI. With this and the secret `AI_API_KEY` set, the AI is called for events that reach such a condition and for trials that ask for it, and your AI provider charges you for each call. `limits` caps the calls and the cost over the past 24 hours. Left out, the caps are 300 calls, 50 per hook, and 0.50 US dollars. Past a cap, the AI is not called and the hook sends nothing for that event. The cost is worked out from `price` (US dollars per million tokens), so write the real price. `provider`, `model` and `price` are required. The [design](docs/design/phase-5-ai.md) (in Japanese, 5.1 and 6.1) has the format |
| `access.mcp` | none | Turns on the [MCP server](#mcp-server). `aud` is the AUD tag of the application for `/mcp`, and must differ from `access.aud`. `proposers` lists the email addresses or service token client IDs that may draft hooks. Tokens in `apiClientIds`, `hookClientIds` or `eventClients` are refused |
| `aiAccess` in `sources` | `false` for `gmail`, `gcal` and `meeting`, otherwise `true` | Whether the contents of that source may go to the AI judgment and the MCP server. Both follow it |

When you rename a repository on GitHub, events arrive under the new name and no longer join the old rows. Add an entry to `repoAliases` to keep them together. Both names then work in addresses and in the API.

Secrets are not in this file. They are stored in the Worker with `bunx void secret put`:

| Name | Needed |
| --- | --- |
| `GITHUB_WEBHOOK_SECRET` | Always |
| `ACTION_ACCESS_CLIENT_ID`, `ACTION_ACCESS_CLIENT_SECRET`, `ACTION_API_TOKEN` | For action |
| `ACTION_MODEL` | Optional, for action |
| `YONABE_ACCESS_CLIENT_ID`, `YONABE_ACCESS_CLIENT_SECRET`, `YONABE_API_TOKEN`, `YONABE_MODEL` | The former names of the four above. The Worker reads the names that start with `ACTION_` first, and reads these only when those are empty. The values are the same |
| `HOOK_SECRETS` | For hooks that send a token or a key. See [Keys for hooks](#keys-for-hooks) |
| `AI_API_KEY` | For `ai`. The AI is not called until both are set |

### Keys for hooks

These keys decide where [hooks](#hooks) may send requests, and which tokens may change them. If you leave them all out, hooks send nothing.

```json
"access": {
  "teamDomain": "https://example.cloudflareaccess.com",
  "aud": "0000000000000000000000000000000000000000000000000000000000000000",
  "apiClientIds": [],
  "hookClientIds": ["00000000000000000000000000000000.access"],
  "eventClients": [{ "clientId": "00000000000000000000000000000000.access", "source": "ci" }]
},
"targets": { "notify": { "origin": "https://notify.example.com" } },
"watches": [{ "id": "status", "target": "notify", "path": "/status.json" }]
```

| Key | Meaning |
| --- | --- |
| `access.hookClientIds` | Client IDs of the service tokens that may read and change hooks |
| `access.eventClients` | Service tokens that may send events to `/api/events`. `source` is written on every event from that token. It cannot be `github`, start with `github-`, or be `schedule`, `watch`, `manual`, `hook`, `source`, `execution`, `intervention` or `judgment` |
| `targets` | The only places hooks and watches may send requests to. Each has a name you choose and an `origin`: `https://` and a hostname. A path, a port, an IP address, `localhost` and your own `domain` are refused. With `approval: true`, no hook sends a request to that target until a person approves it through `POST /api/interventions/:id/respond`. Watches still read from it without approval. Service tokens cannot approve, and no hook can turn this off |
| `notify` | The default place to tell. `kind` is `discord`, and `target` is a name in `targets`. See [Telling Discord without writing the request](#telling-discord-without-writing-the-request) |
| `globalFetchStrictlyPublic` | `false` by default. With `true`, the Worker gets the compatibility flag [`global_fetch_strictly_public`](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#global-fetch-strictly-public), and every request it sends takes the same way as a request from outside. See the notes below |
| `watches` | URLs to read regularly. A change becomes an event |

- Without `hookClientIds` and `eventClients`, only you can change hooks and send events, from a browser where you are logged in
- A token in `apiClientIds` can read hooks but cannot change them. The tokens you already gave out get no new right to write
- If a target is in the same Cloudflare zone as this Worker, requests reach it without passing through its Access login or its WAF rules. With `globalFetchStrictlyPublic: true`, they pass through both
- A target on a `workers.dev` address of your own account cannot be reached by default. The answer is 404 with `error code: 1042`. Set `globalFetchStrictlyPublic` to `true` to reach it
- `globalFetchStrictlyPublic` applies to every request the Worker sends, not only to one target. Before you turn it on, check that the hooks and `action.url` that send to your own zone carry the headers that Access asks for

Each entry of `watches` has these keys:

| Key | Default | Meaning |
| --- | --- | --- |
| `id` | required | A name you choose |
| `target` | required | A name in `targets` |
| `path` | required | The path to read, starting with `/` |
| `everyMinutes` | `15` | How often to read it. At least 5 |
| `select` | all of it | The part of the JSON to compare, such as `incidents` or `page.status`. Use it to leave out values that change every time, such as a clock |
| `headers` | none | Headers to send. Write a secret as `{{secret.<name>}}`, not the value itself |

The secrets go into one Worker secret, `HOOK_SECRETS`, as JSON on one line. The outer key is the name in `targets`, and the inner key is the name used in `{{secret.<name>}}`. A request gets only the secrets of its own target.

```sh
bunx void secret put HOOK_SECRETS
```

The command asks for the value. Enter, for example, `{"notify":{"token":"your token"}}`. Headers can then use `"authorization": "Bearer {{secret.token}}"`. The `path` of a hook can use it too, as in `/hooks/{{secret.token}}`.

- Each value must be printable ASCII text. The whole JSON can be up to 5 KB
- A value used in `path` may contain only letters, digits, `.`, `_`, `~`, `:` and `-`
- Running the command again replaces all of it, and Cloudflare does not show the old value. Keep your own copy in a safe place, and enter the whole JSON when you add one

## What is stored

Everything is in one D1 database in your Cloudflare account.

| Table | Content |
| --- | --- |
| `events` | Every delivery from your accounts, one row each, with its full body up to 900 KB. [`githubPayloadRetentionDays`](#how-long-webhook-bodies-are-kept) empties old bodies |
| `items` | The current state of each issue and pull request |
| `item_meta` | Labels, assignees and text |
| `links` | Which pull request mentions which issue |
| `action_requests` | What was asked of action, and the result. The table was named `yonabe_requests` before; the migration renames it and keeps its rows |
| `foreign_installations` | Name and installation ID of other accounts that installed the App |
| `resources` | The current state of each observed item, in the [shared form](#copy-old-rows-into-the-shared-tables). These are your issues and pull requests, the URLs in `watches`, and the resources sent to `/api/events` |
| `observation_events` | Every observed change, one row each, in the shared form. For GitHub the body stays only in `events` |
| `resource_relations` | Links between observed items, in the shared form. It holds the issues that GitHub pull requests mention, the links that other sources find, and the links that a person adds on the pages |
| `hooks`, `hook_versions` | The current state of each hook, and every version of its definition |
| `executions` | Each request a hook sent, its result, the first 2,000 characters of the response, and the state of the work it asked for. One row each |
| `interventions` | Each approval, review and question for a person, the answer, and the email address of who answered |
| `judgments` | Records of [AI judgments](#ai-judgments), one row for each execution: the values sent to the AI (`input`), the answer, the reason (`reason`), the model and the cost. `input` and `reason` are deleted after 30 days |
| `ai_calls` | A ledger with one row for each call to the AI: the model, the tokens, the cost and how long it took. Rows older than 35 days are deleted |
| `jobs` | How far the job that runs every minute has got. If you delete rows by hand, changes of a watched URL can be missed |

- This includes titles, texts and comments from your private repositories. Values a hook puts in a request stay in `executions` too
- Rows of [sources](#sources) are deleted after `retentionDays`. `input` and `reason` in `judgments`, and the rows of `ai_calls`, are deleted after the days in the table above. The AI judgment step of the job that runs every minute deletes them, and that step does not run while `targets` is `{}`. If `targets` has a target, they are deleted even after you stop using the AI judgment. With [`githubPayloadRetentionDays`](#how-long-webhook-bodies-are-kept), the bodies of old GitHub webhooks are emptied. Nothing else is deleted automatically. Deleting an issue on GitHub marks it `deleted` here, but its content stays. The same goes for uninstalling the App
- `events` keeps growing. A D1 database can hold 500 MB on the free plan and 10 GB on Workers Paid

## Cost

From Cloudflare's pages for [Workers](https://developers.cloudflare.com/workers/platform/pricing/), [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/), [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) and [Zero Trust](https://www.cloudflare.com/plans/zero-trust-services/), as of December 2026:

| | Free | Workers Paid |
| --- | --- | --- |
| Base price | $0 | From $5 a month |
| Worker requests | 100,000 a day | 10 million a month included |
| Worker CPU time | 10 ms for each request | 30 million ms a month included |
| D1 rows read | 5 million a day | 25 billion a month included |
| D1 rows written | 100,000 a day | 50 million a month included |
| D1 storage | 5 GB in total, 500 MB for each database | 5 GB included, 10 GB for each database |
| Zero Trust | $0 for up to 50 users | The same |

- One delivery is one Worker request. It writes several rows, because D1 counts index entries too
- The Worker starts every minute, even if you use no hooks. That is about 43,200 Worker requests a month. Without `targets` and `sources` it ends without reading D1
- This uses one Cron Trigger. The free plan allows five for the whole account
- With `targets`, we estimate about 53,000 rows read and 5,100 rows written a day, for 5,000 events, 3 active hooks and 50 requests sent a day. This is calculated from row counts measured on a local database, not from a Cloudflare bill. Whatever your hooks call may charge you separately
- On the free plan, D1 refuses queries after the daily limit until 00:00 UTC. Deliveries that fail in that time are not resent by themselves
- We have not measured whether the free plan is enough, in particular its 10 ms of CPU time for large deliveries
- [AI judgments](#ai-judgments) cost money with your AI provider, separately. See [Limits and cost](#limits-and-cost) for an estimate
- The domain itself and action are separate

## Security

- **The default is closed.** Without `access` in the settings, the Worker gets no public address. If the login token is missing, expired or for another application, the Worker refuses the request, even if Access let it through
- **The webhook path is open to the internet.** It records only requests with a valid `X-Hub-Signature-256`. Anyone who knows your webhook secret can write false events, so treat it like a password
- **`/webhook/<id>` is open to the internet too** when you add Slack to `sources`. It records only requests with a valid Slack signature. Anyone who knows the Signing Secret can write false messages
- **The App can only read** issues, pull requests and metadata. Its private key can read all of them in every account that installed the App. Keep it off the server and out of the repository
- **Hooks can send only to the hosts in `targets`.** Nobody who can write hooks, person or token, can send anywhere else. Whoever has a token in `hookClientIds` can send the content of your events, and the values in `HOOK_SECRETS`, to those hosts
- **Workers traces are off.** A trace keeps the URL of each outgoing request, so it would keep the secrets in the `path` of a hook. If you turn traces on, for example in the Cloudflare dashboard, do not use hooks that put a secret in `path`
- **Who can log in** is decided by the Access policy, not by this app. Everyone it lets in sees everything, including private repositories
- A service token that is in none of `apiClientIds`, `hookClientIds` and `eventClients` reaches only Void's health check under `/__void/`
- **The MCP server only reads and drafts.** A client can read the values the source rules let out, for every source whose `aiAccess` is `true`, and the callers in `proposers` can write hooks that are off. Turning a hook on, answering and retrying stay with people and the tokens in `hookClientIds`
- **AI judgments send only the values in `fields` that the source rules let out.** Secrets are never sent. The answer of the AI can change only whether this event is sent. It does not change where the request goes, what is sent or the approval

## Update

```sh
git pull
bun install
export CF_ACCESS_CLIENT_ID='your Client ID'
export CF_ACCESS_CLIENT_SECRET='your Client Secret'
export CF_ACCESS_READINESS_ORIGIN=https://observation.example.com
bunx void deploy --platform cloudflare
```

Run the same commands, without `git pull`, after changing the settings. New migrations are applied during the deployment. If the new version does not answer, Void puts the previous one back, but it does not undo migrations.

To update from another computer, copy `observation.config.json` and `void.lock.json` there first.

Before updating to the version that adds two indexes for the screens, count rows with the command below. Its migration (`20261216221149_curly_thunderbolt.sql`) writes one row to D1 for each existing row: every execution, and every event an execution wrote. D1 on the free plan writes up to 100,000 rows a day. If the count is over 90,000, switch to the Workers paid plan before updating, or stay on the previous version. 90,000 leaves the rest of the day's limit for webhooks and Hooks.

```sh
bunx void db execute --remote "SELECT (SELECT count(*) FROM executions) + (SELECT count(*) FROM observation_events WHERE cause_execution_id IS NOT NULL) AS n"
```

### Updating to the version that renames Yonabe to action

The app that makes the pull requests changed its name from Yonabe to action. The names on the observation side changed with it:

| Where | Former name | New name |
| --- | --- | --- |
| Section in the settings | `yonabe` | `action` |
| Worker variables | `YONABE_URL`, `YONABE_SENDERS`, `YONABE_LABEL`, `YONABE_HOOK` | `ACTION_URL`, `ACTION_SENDERS`, `ACTION_LABEL`, `ACTION_HOOK` |
| Secrets | `YONABE_ACCESS_CLIENT_ID`, `YONABE_ACCESS_CLIENT_SECRET`, `YONABE_API_TOKEN`, `YONABE_MODEL` | `ACTION_ACCESS_CLIENT_ID`, `ACTION_ACCESS_CLIENT_SECRET`, `ACTION_API_TOKEN`, `ACTION_MODEL` |
| D1 table | `yonabe_requests` | `action_requests` |
| Default name of the label | `yonabe` | `action` |
| Script that creates the label | `scripts/yonabe-label.ts` | `scripts/action-label.ts` |

The section, the variables and the secrets still work under their former names. The migration in the update renames the table to `action_requests` and keeps its rows. Only an installation that relied on the default name of the label has something to do when it updates.

If you did not set `label` and asked with a label named `yonabe`, add `"label": "yonabe"` to the settings when you update. The default is `action` even when the section is still named `yonabe`. Without it, a label named `yonabe` starts nothing.

```json
"yonabe": { "url": "https://action.example.com", "senders": ["example"], "label": "yonabe" }
```

Move the names in these two steps. Either can come first, and everything works with only one of them done.

1. Rename the section in the settings from `yonabe` to `action` and deploy again. The keys inside are the same. The names of the Worker variables then start with `ACTION_`. The build stops if you write both sections
2. Store the secrets again under the new names, with the same values. If you used `YONABE_MODEL`, store `ACTION_MODEL` too

   ```sh
   bunx void secret put ACTION_ACCESS_CLIENT_ID
   bunx void secret put ACTION_ACCESS_CLIENT_SECRET
   bunx void secret put ACTION_API_TOKEN
   ```

The Worker reads the new name first, and reads the former name only when the new one is empty. `/settings` marks a secret that is still stored under its former name.

The names of hook targets are your own. They are in three places: the keys of `targets`, the outer keys of `HOOK_SECRETS`, and `target` in the hook's definition. The examples in this README now use `action` and `action-answer`, but an installation that runs with `yonabe` or `yonabe-answer` keeps working as it is. To rename a target, add the new name with the same values to `targets` and `HOOK_SECRETS`, deploy again, change `target` in the hook's definition, and then remove the former name.

### Copy old rows into the shared tables

`resources`, `observation_events` and `resource_relations` are shared tables, meant for sources other than GitHub too. The new Worker writes each delivery both to the old tables and to these three. After updating from a version without them, copy the rows you already have with `scripts/backfill-core.ts`:

```sh
bun scripts/backfill-core.ts --remote
bun scripts/backfill-core.ts --remote --apply
```

The first run writes nothing to the database. It counts the rows each statement would copy, prints the totals and saves them under `artifacts/backfill-core/`. With `--apply` it counts and then copies. It only reads the old tables and never changes them. Rows already copied are skipped, so you can run it again safely. A second run copies 0 rows.

Also run it:

- after you run `scripts/backfill-items.ts` or `scripts/backfill-links.ts` with `--apply`
- after you roll back to the previous version and then deploy the new one again
- when the Worker log shows that writing to the shared tables failed

| Option | Meaning |
| --- | --- |
| `--remote` | Use the deployed database. Without it, the local one |
| `--apply` | Write to the database |
| `--out <dir>` | Where to save the counts and the SQL that ran |

`--remote` needs `cf`. Step 7 of the installation shows how to get it.

### Roll back to the previous version

- To put back only the Worker, run `bunx void project rollback --platform cloudflare` in a terminal. The database is not rolled back. If the two versions have different migrations, it lists them and asks whether to go on, so it cannot run without a terminal
- You can also revert only the code to an earlier commit and deploy again. Keep the migration SQL, `db/migrations/meta/` and the tables in `db/schema.ts` together
- When you roll back from a version that has a Cron Trigger, look for `This rollback keeps the current domains, routes, and schedules.` in the output of `void project rollback`
  - Without that line, Void sets the Cron Triggers of the version you go back to. If that version has none, they are removed
  - With that line, the Cron Triggers stay. This happens when one of the two versions has no Void record of its triggers. A version that `void secret put` made has no such record
  - Deploying code without the Cron Trigger as in the item above removes them in both cases
- For a few minutes after the Cron Triggers are removed, Cloudflare still calls the Worker on schedule. Cloudflare says this can take up to 15 minutes. The version without them does nothing and ends without an error. In three tries with Void 1.14.0 on 2026-12-17, it went on for 3.5 to 8 minutes. If the Cron Triggers stay, it goes on until you remove them
- While the previous version runs, deliveries go only to the old tables. After you deploy the new version again, run `scripts/backfill-core.ts` again
- Before you go back to a version without `policy.approval`, stop the hooks that need approval. That version sends requests for new events without approval, and `retry` sends even a request a person rejected
- When you go back to a version without AI judgments (before commit `89e69c0` on main), hooks with a judgment condition behave like this
  - The judgment condition never holds, so the hook sends nothing
  - Executions that were waiting for a judgment are never picked up, and become `expired` after 24 hours
  - Executions that were waiting for a judgment, and those judged false, have no request to send. `retry` refuses them
  - You cannot change their definitions. You can read them, and stop them by setting `enabled` to `false`
  - `input` and `reason` in `judgments`, and the rows of `ai_calls`, are not deleted while the previous version runs
- Do not use `void db restore`. It removes every row received after the point you restore to

## Remove

`void project delete` does not remove anything from Cloudflare, so do it by hand, in this order:

1. On GitHub, open the App's settings > **Advanced** > **Delete GitHub App**. This also uninstalls it from every account. GitHub asks you to type the App's name, and the deletion takes a few minutes
2. In the Cloudflare dashboard, delete the Worker, then the D1 database. Both have the name from your settings. The collected data is gone after that
3. In Zero Trust, delete the two Access applications. Then, under **Access controls** > **Policies**, delete the three policies from step 2 if they are still there. Delete the service tokens last, because Cloudflare refuses to delete a token that a policy still uses
4. On your computer, delete the folder and the App's private key. `artifacts/` can contain texts from your issues

If you set up [the monitor](#hearing-when-the-every-minute-job-stops), delete the Worker `observation-monitor`, its KV namespace, and its service token and policy. If you used action, delete its API token and service token there too.

## Limits

- Deliveries larger than 5 MB are refused. For those over 900 KB, the state is updated but the body is not kept
- Deliveries that fail are lost unless you press **Redeliver** within 3 days
- The pages are in Japanese and in Japan time. There is no setting for either
- Not tested: answering an approval on a deployed Worker from a terminal logged in with `cloudflared`, a new Cloudflare account, Workers Free, workers.dev instead of your own domain, and the Cloudflare dashboard for step 2 and for [Remove](#remove). On 2026-12-16 and 17, on an account that already used Workers and Zero Trust, we followed [Install](#install) from start to end, deployed again as in [Update](#update), and followed [Remove](#remove). We did the Cloudflare parts of step 2 and of Remove with `cf` instead of the dashboard

## Development

You need neither a Cloudflare account nor a GitHub App to run it on your computer.

```sh
bun install
printf 'DEV_NO_AUTH=1\nGITHUB_WEBHOOK_SECRET=local-test-secret\n' > .env
bunx void db migrate
bun run dev    # http://127.0.0.1:5317
```

In another terminal, send a sample event and reload the page:

```sh
WEBHOOK_SECRET=local-test-secret bun scripts/send-webhook.ts \
  http://127.0.0.1:5317/webhook/github issues test/fixtures/issues-opened.json
```

On your computer, you run the every-minute job yourself. With the server running, in another terminal:

```sh
curl -X POST http://127.0.0.1:5317/__void/scheduled -H 'content-type: application/json' \
  -H "x-void-dev-trigger: $(cat .void/dev-trigger-token)" --data '{"cron":"* * * * *"}'
```

To try [hooks](#hooks) here, add the targets and the secrets to `.env`, one line each. Targets may start with `http://` on your computer. For example, `HOOK_TARGETS='{"notify":{"origin":"http://127.0.0.1:5400"}}'` and `HOOK_SECRETS='{"notify":{"token":"test"}}'`.

The samples come from the account `example`. If you already have an `observation.config.json` without it, the answer is 202 and nothing is recorded.

```sh
bun test
bun run typecheck
```

`DEV_NO_AUTH` works only on localhost, and `.env` is never deployed. With `access.mcp` in the settings, `/mcp` on localhost acts as a client in `proposers`. After changing `db/schema.ts`, run `bunx void db generate` and commit the new migration. Do not edit existing ones.

## License

[MIT](LICENSE)
