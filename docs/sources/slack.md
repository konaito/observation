# Observe Slack

Records messages that are posted, edited, or deleted in the channels you choose. It never writes to Slack.

> This does not work yet. This version only checks the settings and receives nothing.

日本語: [slack.ja.md](slack.ja.md)

## What it receives and keeps

| | Content |
| --- | --- |
| Messages it receives | Messages in the channels listed in `channels`. Messages from other channels and DMs are not recorded even if they arrive |
| Kept | The channel ID, the message timestamp (`ts`), the timestamp of the thread parent, the IDs of the user and the bot who posted, and the text |
| Not kept | People's names, files, attachments, blocks, and reactions |
| Given to hooks | At first, only IDs, times, the state, and the message URL. To pass the text, list it in `expose` |

Slack only sends messages posted after the app is created. Older messages are not read.

There are four event types.

- `slack.message.received`: a message was posted. Thread replies and `/me` messages are included
- `slack.message.edited`: the text was edited. The recorded text becomes the edited text. Changes that Slack does not mark as edits, such as link previews, are not recorded
- `slack.message.deleted`: a message was deleted. The recorded text of the message is removed. The text in events recorded earlier stays until the retention period ends
- `slack.delivery.rate_limited`: Slack's delivery limit (30,000 per hour) was exceeded. Messages over the limit may not arrive

Thread replies are linked to their parent message. When the text contains the URL of a GitHub issue or pull request that is observed, the message is linked to it.

### Bot messages and hook loops

By default, messages posted or edited by bots are not recorded. The deletion of a bot message is left out only when Slack sends the deleted message along with it. When a hook writes to Slack, write with a bot token or an incoming webhook and keep `includeBots` set to `false`. If a hook writes with a user token, the message is recorded as a person's message and the same hook may run again.

## Set up Slack

**Install the app in your own workspace only.** The settings do not check the workspace. Only the channel ID decides whether a message is recorded. Do not install the app in other workspaces or distribute it.

1. On [your Slack apps](https://api.slack.com/apps), click **Create New App** and choose to create it from a manifest
2. Paste [slack-manifest.yml](slack-manifest.yml). In `request_url`, replace `observation.example.com` with the host of your Worker and the last `slack` with the `id` in your settings. Pick the workspace, check the summary, and click **Create**
3. Install the app in the workspace under **Install App**
4. Copy the **Signing Secret** from **App Credentials** under **Basic Information**
5. Turn on **Delayed Events** under **Event Subscriptions**. When the Worker does not respond, Slack retries for up to 24 hours. This cannot be set in the manifest
6. Type `/invite @observation` in each channel to observe. Messages from channels without the bot do not arrive

The manifest asks only for `channels:history` and `groups:history`. They let the app read messages but not write them. The manifest does not ask for DM access. If you do not observe private channels, you can remove `groups:history` and `message.groups`.

## Settings

Add this to `observation.config.json`.

```json
{
  "sources": [
    { "id": "slack", "kind": "slack", "workspace": "example", "channels": ["C0123456789"] }
  ]
}
```

| Key | Default | Content |
| --- | --- | --- |
| `channels` | required | IDs of the channels to record, 1 to 50. Click the channel name to open its details. The ID starting with `C` is at the bottom |
| `workspace` | required | The `example` part of `example.slack.com`. Used to build message URLs |
| `includeBots` | `false` | When `true`, messages from bots are recorded too |
| `credential` | `default` | The name inside `SOURCE_SLACK` |
| `retentionDays` | 90 | Days to keep records |
| `expose` | none | Adds fields given to hooks, for example `["event.payload.text"]` |

The text is written by people in the channel. In channels shared through Slack Connect, people in other organizations can write too. If a hook sends it to an AI, it may be read as instructions.

## Store the Signing Secret

```bash
read -rs SIGNING_SECRET   # paste the Signing Secret and press Enter
printf '{"default":{"signingSecret":"%s"}}' "$SIGNING_SECRET" | bunx void secret put SOURCE_SLACK
unset SIGNING_SECRET
```

Deploy after storing it, then verify the Request URL on the **App Manifest** or **Event Subscriptions** page of the Slack app. The Worker answers Slack's verification request only when the signature matches. The endpoint `/webhook/<id>` must be reachable from outside Cloudflare Access.

When the settings use two or more `credential` names, put the values for every name in one JSON and store it once. `void secret put` replaces the whole value.

## When messages stop arriving

The Worker rejects requests whose signature does not match, and requests whose time is more than 5 minutes off, with 401. Slack retries a failed delivery three times. When more than 95% of deliveries fail within an hour, Slack stops the subscription and emails the person who created the app.

| What happened | Fix |
| --- | --- |
| The Signing Secret was regenerated in Slack | Store `SOURCE_SLACK` again |
| `SOURCE_SLACK` or the `credential` name is missing | Store the value. Until then the Worker returns 503 |
| The subscription was stopped | Fix the cause, then turn the subscription back on in the Slack app settings |

A message is recorded a few seconds after it is posted. If the Worker does not respond for about 6 minutes, messages from that time do not arrive unless Delayed Events is on. Missing messages are not filled in from the history later.
