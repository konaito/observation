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
- Optionally, asks [Yonabe](https://github.com/konaito/yonabe) for a pull request when you put the label `yonabe` on an issue. [Setup](#asking-yonabe-for-a-pull-request)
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
  W -.->|"label yonabe, optional"| Y[Yonabe]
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
| `/executions` | The requests your hooks sent. Open one to see the request and the answer. You can retry one that failed |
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

## Asking Yonabe for a pull request

[Yonabe](https://github.com/konaito/yonabe) runs Claude Code in your own Cloudflare account and can turn an issue into a pull request. With this connection, you put the label `yonabe` on an issue, from your phone for example, and Yonabe starts. Skip this section if you do not use it.

1. In Yonabe, follow [Fixing an issue through the API](https://github.com/konaito/yonabe#fixing-an-issue-through-the-api). You get an API token, and the Client ID and Client Secret of a service token
2. Add your Yonabe and the people who may start it to `observation.config.json`:

   ```json
   "yonabe": { "url": "https://yonabe.example.com", "senders": ["example"] }
   ```

3. Store the three values in the Worker. Each command asks for the value:

   ```sh
   bunx void secret put YONABE_ACCESS_CLIENT_ID
   bunx void secret put YONABE_ACCESS_CLIENT_SECRET
   bunx void secret put YONABE_API_TOKEN
   ```

   To use a model other than Yonabe's default, also set `YONABE_MODEL`, for example to `claude-haiku-5-5`
4. [Deploy again](#update)
5. Create the label in each repository. This uses your own login of the [GitHub CLI](https://cli.github.com), because the App cannot write:

   ```sh
   bun scripts/yonabe-label.ts example/app
   ```

   `bun scripts/yonabe-label.ts --list` shows the repositories the App can see and whether they have the label. It needs the App ID and the private key from [step 7](#7-add-the-issues-you-already-had). `--limit N` changes how many it shows from 30

A run starts only when someone in `senders` adds the label to an open issue. Other labels, pull requests and closed issues do not start one. To ask again, remove the label and add it again.

The result appears on the issue's page: whether Yonabe accepted it, the reason if not, the run and the pull request. When Yonabe cannot be reached or answers with a 5xx error, the Worker tries up to 3 times. It does not retry other errors.

### Handing the label to a hook

With the setup above, the Worker calls Yonabe as soon as the webhook for the label arrives. A [hook](#hooks) can do the same. If the setup above works for you, you do not have to move. Moving gives you these:

- When Yonabe refuses with 429, the hook waits and sends again. You do not have to add the label again
- The Worker follows the run until it ends. Results such as a pull request, a failure or a question become events, and they can start other hooks
- A person can approve each request before it is sent

In return, the time from the label to the request grows from a few seconds to about a minute.

While you move, both ways run at once. Both send the ID of the webhook delivery as `Idempotency-Key`. Yonabe answers the second request with the same key with the same run, so there is one run. If you follow the steps in this order, there is no time when a label is ignored.

Before you start, go through [Your first hook](#your-first-hook). You need the token and the `api` function from there.

1. **Add the targets.** In `targets` in `observation.config.json`, add your Yonabe and a place that receives notices. Leave the `yonabe` key as it is. `notify` is a place of your own that takes its key in a header

   ```json
   "targets": {
     "yonabe": { "origin": "https://yonabe.example.com" },
     "notify": { "origin": "https://notify.example.com" }
   }
   ```

2. **Store the keys and deploy again.** Run `bunx void secret put HOOK_SECRETS` and enter the following. The three values of `yonabe` are the ones you stored in `YONABE_ACCESS_CLIENT_ID`, `YONABE_ACCESS_CLIENT_SECRET` and `YONABE_API_TOKEN`. If you already have values for other targets, include them. Then [deploy again](#update)

   ```json
   {
     "yonabe": { "clientId": "your Client ID", "clientSecret": "your Client Secret", "token": "your Yonabe API token" },
     "notify": { "token": "your token" }
   }
   ```

   Enter it as one line. Keep the three values that start with `YONABE_` even after you move. The issue's page uses them to read the run and the pull request, and you need them to move back
3. **Create the hooks that tell you about failures.** Create and turn on the [hook that tells you when a hook stops](#when-a-hook-stops-and-how-to-hear-about-it) and the [hook that tells you when it is your turn](#hearing-that-it-is-your-turn). With them, you hear about a failed request without opening a page
4. **Write the hook that takes over the label.** Make `yonabe.json` with this content

   ```json
   {
     "definition": {
       "name": "Ask Yonabe for a pull request",
       "trigger": { "event": "github.issue.labeled" },
       "conditions": [
         { "path": "event.payload.label.name", "op": "eq", "value": "yonabe", "ignoreCase": true },
         { "path": "event.payload.sender.login", "op": "in", "value": ["example"], "ignoreCase": true },
         { "path": "event.payload.issue.state", "op": "eq", "value": "open" },
         { "path": "event.payload.issue.pull_request", "op": "exists", "not": true }
       ],
       "action": {
         "type": "http",
         "target": "yonabe",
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
           "error": "run.error.message"
         }
       },
       "policy": { "maxPerHour": 20 }
     }
   }
   ```

   - `["example"]` is the same list as `yonabe.senders`
   - If you use `YONABE_MODEL`, add it to `body`, for example `"model": "claude-haiku-5-5"`
   - The four values in `acceptStatus` come back for a closed issue, or for a repository Yonabe has no token for. They count as a failure of that one issue and do not stop the hook. 401, which means a wrong token, is not in the list, so three in a row stop the hook
   - Make `maxPerHour` larger than the number of labels you add in an hour. Beyond it the hook stops, and the rest of the labels are not asked for
5. **Create it stopped and test it on past labels.** The conditions are right if `"matched"` is `true` for open issues you labeled yourself, and `false` for closed issues and labels from others. Nothing is sent yet

   ```sh
   api hooks --data @yonabe.json
   HOOK=h_0123456789ab   # the id in the answer
   api "hooks/$HOOK/test" --data '{}'
   ```

6. **Turn it on.** From here, Yonabe gets two requests for each label

   ```sh
   api "hooks/$HOOK" -X PATCH --data '{"version":1,"enabled":true}'
   ```

   Add the label to a small issue, wait about two minutes, and look at these three

   | Where | What you should see |
   | --- | --- |
   | `api "executions?hook=$HOOK"` | `status` is `sent`, `responseStatus` is 200, and there is a `runId` |
   | The issue's page | 受け付けた (accepted). The run has the same ID as the `runId` above |
   | Yonabe | One run for the issue |

7. **Leave it to the hook alone.** Add `hook` to `yonabe` and [deploy again](#update). The Worker stops calling Yonabe when the webhook arrives, and only the hook asks. Try one more label, and `responseStatus` is 202

   ```json
   "yonabe": { "url": "https://yonabe.example.com", "senders": ["example"], "hook": "h_0123456789ab" }
   ```

After the move, the results still appear on the same issue's page. Until the hook has sent the request, the result is "Hook に任せた" (left to the hook), and the reason column says why, such as "Hook の判定を待っている" (waiting for the hook to check it) or "承認待ち" (waiting for approval).

To go back, follow this order.

1. Leave the hook on, remove `yonabe.hook`, and [deploy again](#update). From here, both ask again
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

If you added a label while only the hook was asking, and never opened that issue's page, its table stays at "送信中" (sending) after you go back. Yonabe already has the request, so do not add the label again. `api "executions?hook=$HOOK"` shows the real result. To have the table right too, open each of those pages once before you go back. If you notice it only later, put `yonabe.hook` back, deploy, open the pages, and go back in the same order. Turn the hook on before you do this, so that labels are still asked for.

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

### Writing a hook

| Key | Default | Meaning |
| --- | --- | --- |
| `name` | required | A name you choose |
| `trigger` | required | What starts the hook: `{ "event": "github.issue.labeled" }` or `{ "schedule": { "cron": "0 9 * * 1-5", "timezone": "Asia/Tokyo" } }`. `event` can also be a list of up to 10. A `schedule` must be at least 5 minutes apart |
| `trigger.delayMinutes` | no wait | With `event`, waits this long before sending, up to 30 days. Conditions on `resource.` are checked after the wait. Use it for things like "tell me if the issue is still open after three days" |
| `conditions` | required | A list. The hook sends when all of them hold. Use `[]` for none. In `{ "any": [ ... ] }`, one is enough |
| `action` | required | The request. `type` is always `http`. `target`, `method` and `path` are required. `headers`, `body`, `acceptStatus` and `track` are optional. `headers` cannot contain `x-observation-untrusted`. `acceptStatus` lists responses that count as success besides 2xx |
| `policy.maxPerHour` | `20` | How many requests may start in an hour. At most 300 |
| `policy.maxAttempts` | `3` | How many times one request is tried |
| `action.track` | not followed | Reads the state from the receiver's API until the work you asked for ends. See [Following the work you asked for](#following-the-work-you-asked-for) |
| `policy.approval` | `false` | With `true`, a person has to approve before the request is sent. See [Waiting for a person](#waiting-for-a-person) |
| `policy.review` | `false` | With `true`, waits for a person to check the work after it succeeded. Needs `action.track` |
| `policy.cooldownMinutes` | none | Minutes, from 1 to 1440. After this hook acted on something, such as an issue, it does not send for later events on the same thing within this time. Those end as `skipped`. It does not apply to `run`, which you call yourself |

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
| `intervention.requested`, `intervention.resolved`, `intervention.expired` | It became [a person's turn](#waiting-for-a-person), the person answered, or 7 days passed without an answer |
| A name you choose | You sent it to [`/api/events`](#sending-events-from-your-own-tools) |

A condition is `{ "path": ..., "op": ..., "value": ... }`.

- `op` is one of `eq`, `in`, `contains`, `gt`, `gte`, `lt`, `lte`, `exists` and `empty`. `"not": true` reverses it, and `"ignoreCase": true` ignores upper and lower case
- `event.payload` is the body GitHub sent. Take list items by number, as in `event.payload.issue.labels.0.name`
- `event.after.title` and `event.after.state` are the title and state when the event arrived. `event.actor` is who did it
- `resource.state`, `resource.title` and `resource.url` are the values at the time of the check. So are the labels and assignees in `resource.detail.labels` and `resource.detail.assignees`

In `path`, `headers` and `body` you can insert the same names, written like `{{event.after.title}}`. `{{hook.id}}`, `{{hook.name}}` and `{{execution.id}}` work too. `{{secret.<name>}}` works only in `headers`.

- If a value does not exist, the request is not sent and counts as failed
- A value in `path` is escaped to fit between two slashes. Even the `/` in `example/app` becomes `%2F`, so insert the owner and the name separately

### Following the work you asked for

A receiver may only say that it accepted the request, and finish the work later. For that, write `track` in `action`. The every-minute job reads the state from the receiver's API, and writes an event when the work ends. Without `track`, it ends when the receiver accepts the request.

This example is for a receiver that answers `POST /jobs` with `{"job":{"id":"42"}}` and gives the state at `GET /jobs/42`. The one for Yonabe is in [Handing the label to a hook](#handing-the-label-to-a-hook).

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

- The first read is about 1 minute after the receiver accepted the request. After that, it waits a tenth of the time since then, between 1 and 60 minutes. For work that takes 30 minutes, you know about 3 minutes after it ends
- If the work has not ended after 24 hours, it stops reading, and the state is `execution.unknown`. The same happens when the receiver answers 404 or 410
- When the work ends, one event that starts with `execution.` is written. A request that could not be sent also becomes `execution.failed`. The event belongs to the same issue or other thing as the first event, so the next hook can use `resource.url` and so on
- `event.after` has `hookId`, `hookName`, `runState`, `runId`, `url`, `artifactUrls`, `error` and more. `event.payload` is the last answer that was read
- If the receiver sends an event to `POST /api/events` with `causedBy`, the state is read in the next run of the every-minute job, without waiting

`GET /api/executions` also shows the result in `runState`, `runUrl`, `artifactUrls` and `runError`. If the state could not be read, `checkError` says why.

The result can start the next hook. This one tells you when the Yonabe hook above made a pull request. Replace `h_0123456789ab` with the `id` of the hook that asked for the work.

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
- The target must take its key in a header. If you put a webhook address with a key in the URL into `path`, the key stays in the database and in `GET /api/hooks`

#### Answering a question to continue

When a Yonabe run stops with a question, one `question` is made. Send the answer to Yonabe, and the work continues in the same thread. First add another target to `targets`, with the same `origin` as `yonabe`.

```json
"targets": { "yonabe-answer": { "origin": "https://yonabe.example.com" } }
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
      "target": "yonabe-answer",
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
        "error": "run.error.message"
      }
    },
    "policy": { "maxPerHour": 20 }
  },
  "enabled": true
}
```

- In `HOOK_SECRETS`, `yonabe-answer` gets an API token that Yonabe allows to send text. Do not allow that for the token of the label hook. Anyone with a token that can write hooks can send any text to this target
- When the continued run ends, events such as `execution.succeeded` are written as the result of this hook. If it stops with a question again, another `question` is made
- If you follow work of other receivers with `track` too, add a condition on `event.after.hookId`
- If you answered directly in the thread, close the question with `dismiss`

### The hooks API

| Request | What it does |
| --- | --- |
| `GET /api/hooks` | Lists all hooks. `tick` is the every-minute job, and `polls` are your `watches` |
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
- `run` and `retry` also wait for the next run of the every-minute job. They answer 409 for a stopped hook. If the hook needs approval, both wait for a person
- A token in `apiClientIds` can only read. You, logged in, and tokens in `hookClientIds` can change things. Only you, logged in, can answer what waits for a person and take `policy.approval` off a hook

### When a hook stops, and how to hear about it

| Answer | What happens |
| --- | --- |
| 2xx | Success |
| 429, or 403 with `Retry-After` | The hook sends nothing until the time in `Retry-After`, or for an hour without one. It does not count as failed |
| No connection, no full answer in 10 seconds, 408, 5xx | It is sent again after 1 minute, and again 5 minutes after that |
| 3xx, any other 4xx | It fails and is not sent again |

In two cases a hook stops by itself and its waiting requests are cancelled:

- Three requests in a row failed. `stoppedReason` is `consecutive_failures`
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

If `HOOK_SECRETS` is malformed, the whole every-minute job stops, and this hook with it. `tick.lastError` in `GET /api/hooks` shows that.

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
- **Requests more than 24 hours after their event are not sent.** This keeps old requests from going out together after a long stop
- **Running `scripts/backfill-core.ts` can start hooks.** If it copies an event that arrived in the last 24 hours and was missing from the shared tables, active hooks act on it. If you do not want that, stop the hooks first. The issues that `scripts/backfill-items.ts` adds start nothing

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

Removing an entry from `sources` stops reading it, but keeps its rows. To delete them, run the script below. Without `--apply` it only counts. `--credential` also deletes the stored freee tokens of that credential, and is refused while another entry still uses them.

```sh
bun scripts/purge-source.ts --source <id> [--credential <kind>:<name>] [--remote] [--apply]
```

### When a source stops

If a token is revoked or a secret is missing, the source stops and writes one `source.stopped` event. A hook with `"trigger": {"event": "source.stopped"}` can tell you. Other sources and hooks keep running. Fix the secret or the settings and deploy again: the source starts again by itself on the next minute. The guide of each service lists the reasons and the fixes.

`GET /api/sources` shows each source: how it is read, what it reads, whether it is `active`, `failing` or `stopped`, the last error, and when the last event arrived. Addresses in it are shortened, like `o***@example.com`. People and the tokens in `apiClientIds` and `hookClientIds` can read it.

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

5. [Deploy again](#update). Without `access.mcp`, `/mcp` answers 404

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
| `accountId` | none | Cloudflare account ID |
| `domain` | none | Your hostname. Without it, the Worker uses workers.dev, which we have not tested |
| `workersSubdomain` | none | The part before `.workers.dev` in your account. Not needed with `domain` |
| `database` | same as `name` | D1 database name |
| `access.teamDomain`, `access.aud` | none | Your Access team and application. Without `access`, the Worker gets no public address at all |
| `access.apiClientIds` | none | Client IDs of the service tokens that may read `/api/` |
| `access.hookClientIds`, `access.eventClients`, `targets`, `watches` | none | For [hooks](#hooks). See [Keys for hooks](#keys-for-hooks) |
| `yonabe.url` | none | Address of your Yonabe |
| `yonabe.senders` | none | GitHub users whose `yonabe` label starts a run. Required with `yonabe.url` |
| `yonabe.hook` | none | ID of the hook that takes over the `yonabe` label. With it, the webhook no longer calls Yonabe, and the table on `/item` shows the result of the hook's execution. See [Handing the label to a hook](#handing-the-label-to-a-hook) for the steps to move |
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
| `YONABE_ACCESS_CLIENT_ID`, `YONABE_ACCESS_CLIENT_SECRET`, `YONABE_API_TOKEN` | For Yonabe |
| `YONABE_MODEL` | Optional, for Yonabe |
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
| `watches` | URLs to read regularly. A change becomes an event |

- Without `hookClientIds` and `eventClients`, only you can change hooks and send events, from a browser where you are logged in
- A token in `apiClientIds` can read hooks but cannot change them. The tokens you already gave out get no new right to write
- If a target is in the same Cloudflare zone as this Worker, requests reach it without passing through its Access login or its WAF rules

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

The command asks for the value. Enter, for example, `{"notify":{"token":"your token"}}`. Headers can then use `"authorization": "Bearer {{secret.token}}"`.

- Each value must be printable ASCII text. The whole JSON can be up to 5 KB
- Running the command again replaces all of it, and Cloudflare does not show the old value. Keep your own copy in a safe place, and enter the whole JSON when you add one

## What is stored

Everything is in one D1 database in your Cloudflare account.

| Table | Content |
| --- | --- |
| `events` | Every delivery from your accounts, one row each, with its full body up to 900 KB |
| `items` | The current state of each issue and pull request |
| `item_meta` | Labels, assignees and text |
| `links` | Which pull request mentions which issue |
| `yonabe_requests` | What was asked of Yonabe, and the result |
| `foreign_installations` | Name and installation ID of other accounts that installed the App |
| `resources` | The current state of each observed item, in the [shared form](#copy-old-rows-into-the-shared-tables). These are your issues and pull requests, the URLs in `watches`, and the resources sent to `/api/events` |
| `observation_events` | Every observed change, one row each, in the shared form. For GitHub the body stays only in `events` |
| `resource_relations` | Links between observed items, in the shared form. It holds the issues that GitHub pull requests mention, the links that other sources find, and the links that a person adds on the pages |
| `hooks`, `hook_versions` | The current state of each hook, and every version of its definition |
| `executions` | Each request a hook sent, its result, the first 2,000 characters of the response, and the state of the work it asked for. One row each |
| `interventions` | Each approval, review and question for a person, the answer, and the email address of who answered |
| `jobs` | How far the job that runs every minute has got. If you delete rows by hand, changes of a watched URL can be missed |

- This includes titles, texts and comments from your private repositories. Values a hook puts in a request stay in `executions` too
- Rows of [sources](#sources) are deleted after `retentionDays`. Nothing else is deleted automatically. Deleting an issue on GitHub marks it `deleted` here, but its content stays. The same goes for uninstalling the App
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
- With `targets`, we estimate about 53,000 rows read and 3,700 rows written a day, for 5,000 events, 3 active hooks and 50 requests sent a day. This is calculated from row counts measured on a local database, not from a Cloudflare bill. Whatever your hooks call may charge you separately
- On the free plan, D1 refuses queries after the daily limit until 00:00 UTC. Deliveries that fail in that time are not resent by themselves
- We have not measured whether the free plan is enough, in particular its 10 ms of CPU time for large deliveries
- The domain itself and Yonabe are separate

## Security

- **The default is closed.** Without `access` in the settings, the Worker gets no public address. If the login token is missing, expired or for another application, the Worker refuses the request, even if Access let it through
- **The webhook path is open to the internet.** It records only requests with a valid `X-Hub-Signature-256`. Anyone who knows your webhook secret can write false events, so treat it like a password
- **`/webhook/<id>` is open to the internet too** when you add Slack to `sources`. It records only requests with a valid Slack signature. Anyone who knows the Signing Secret can write false messages
- **The App can only read** issues, pull requests and metadata. Its private key can read all of them in every account that installed the App. Keep it off the server and out of the repository
- **Hooks can send only to the hosts in `targets`.** Nobody who can write hooks, person or token, can send anywhere else. Whoever has a token in `hookClientIds` can send the content of your events, and the values in `HOOK_SECRETS`, to those hosts
- **Who can log in** is decided by the Access policy, not by this app. Everyone it lets in sees everything, including private repositories
- A service token that is in none of `apiClientIds`, `hookClientIds` and `eventClients` reaches only Void's health check under `/__void/`
- **The MCP server only reads and drafts.** A client can read the values the source rules let out, for every source whose `aiAccess` is `true`, and the callers in `proposers` can write hooks that are off. Turning a hook on, answering and retrying stay with people and the tokens in `hookClientIds`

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
- Do not use `void db restore`. It removes every row received after the point you restore to

## Remove

`void project delete` does not remove anything from Cloudflare, so do it by hand, in this order:

1. On GitHub, open the App's settings > **Advanced** > **Delete GitHub App**. This also uninstalls it from every account. GitHub asks you to type the App's name, and the deletion takes a few minutes
2. In the Cloudflare dashboard, delete the Worker, then the D1 database. Both have the name from your settings. The collected data is gone after that
3. In Zero Trust, delete the two Access applications. Then, under **Access controls** > **Policies**, delete the three policies from step 2 if they are still there. Delete the service tokens last, because Cloudflare refuses to delete a token that a policy still uses
4. On your computer, delete the folder and the App's private key. `artifacts/` can contain texts from your issues

If you used Yonabe, delete its API token and service token there too.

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
