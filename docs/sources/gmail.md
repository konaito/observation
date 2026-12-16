# Observe Gmail

Records the mail you receive, and your replies to it, one row per Gmail thread. It does not read message bodies.

> This does not work yet. This version only checks the settings and reads nothing.

日本語: [gmail.ja.md](gmail.ja.md)

## What it reads and keeps

| | Content |
| --- | --- |
| Mail it reads | Mail with a label listed in `labels`. Of your sent mail, only replies to recorded threads |
| Kept | Subject, From, To, Cc, Message-ID, In-Reply-To, List-Id, labels, and the time of arrival |
| Not kept | Bodies, snippets, attachments, and drafts |
| Given to hooks | At first, only IDs, labels, times, the direction, and the thread URL. To pass the subject or addresses, list them in `expose` |

Mail that arrived before the first read is not recorded, so old mail never starts a hook.

There are three event types.

- `gmail.thread.received`: mail arrived
- `gmail.thread.sent`: you replied to a recorded thread
- `gmail.sync.reset`: the Gmail history could no longer be followed, for example after a long stop, and a search filled the gap. The search reads the newest 100 messages per label. If `after.truncated` is true, some mail was not recorded

The `state` of a thread is `received` when its last message came from someone else, and `sent` when it is your reply. To find mail you have not answered, add `delayMinutes` to a hook on `gmail.thread.received` and check that `resource.state` is still `received`.

## Set up Google

Create an OAuth client in your own Google account, for your own use. [Meeting notes](meeting.md) can use the same client.

1. Create an OAuth client in [Google Cloud](https://console.cloud.google.com/), in one of these two ways
   - **Personal**: only the account that created it can use it. Follow "Quick setup for personal use" in [Google's instructions](https://support.google.com/cloud/answer/15544987). It does not show the unverified app warning. We have not checked whether a gmail.com account can create one
   - **External**: use this when you cannot create a Personal one. Set the publishing status to **In production**. Google warns that the app is unverified when you authorize it. Check that it is your own app, then continue
2. Choose **Desktop app** or **Web application** as the client type. For a web application, register `http://127.0.0.1:8976` as a redirect URI, without a trailing `/`. Any free port works
3. Enable the **Gmail API** in the [API library](https://console.cloud.google.com/apis/library)

**Do not leave the publishing status at Testing.** In Testing, the refresh token expires after 7 days, and you have to authorize again every week.

A Google Workspace account may also need permission from its administrator.

## Settings

Add this to `observation.config.json`.

```json
{
  "sources": [
    { "id": "gmail", "kind": "gmail", "credential": "default", "labels": ["INBOX"] }
  ]
}
```

| Key | Default | Content |
| --- | --- | --- |
| `labels` | required | IDs of the labels to read, 1 to 3. For built-in labels such as `INBOX`, the name is the ID. Your own labels look like `Label_1`, and [labels.list](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.labels/list) shows them |
| `credential` | required | A name in `SOURCE_GOOGLE` |
| `everyMinutes` | 5 | How often to read. 5 is the minimum |
| `retentionDays` | 90 | How many days to keep the records |
| `expose` | none | More fields to give to hooks, for example `["event.payload.subject"]` |

The sender of a message chooses its subject and addresses. If a hook sends them to an AI, the AI may read them as instructions.

## Authorize

Write the settings first, then run this once on your own machine. It asks only for the permissions that your settings need. For Gmail that is `gmail.readonly`, which can read mail but cannot send or delete it.

```bash
export GOOGLE_CLIENT_ID='your client ID'
read -rs GOOGLE_CLIENT_SECRET && export GOOGLE_CLIENT_SECRET   # paste it, then press Enter
SOURCE_GOOGLE=$(bun scripts/google-auth.ts) && printf %s "$SOURCE_GOOGLE" | bunx void secret put SOURCE_GOOGLE
unset GOOGLE_CLIENT_SECRET SOURCE_GOOGLE
```

Open the URL that appears in the terminal, and authorize with the account you want to observe. The script waits 5 minutes, and its messages are in Japanese. For a web application client, add the port you registered, as in `bun scripts/google-auth.ts --port 8976`.

`SOURCE_GOOGLE` has this format.

```json
{ "default": { "clientId": "...", "clientSecret": "...", "refreshToken": "..." } }
```

If your settings use more than one `credential`, run the script once for each, with the name, as in `bun scripts/google-auth.ts work`. Put the results side by side in one JSON object, then store it. `void secret put` replaces the whole previous value.

## When it stops

| Reason in `source.stopped` | Cause | Fix |
| --- | --- | --- |
| `auth` | You revoked access, changed your password, or did not use it for 6 months, or a permission is missing | Authorize again and store the new `SOURCE_GOOGLE` |
| `config` | `SOURCE_GOOGLE` has no entry for `credential`, or a label in `labels` does not exist | Fix the value or the settings, then deploy |

After the fix, it continues from where it stopped. If the Gmail API is not enabled, it does not stop. It keeps trying, at longer and longer intervals.

A message is recorded up to about 6 minutes after it arrives.
