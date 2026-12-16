# Observe freee

Records when income deals in freee Accounting are registered as unpaid, settled, or deleted, and when money arrives in your accounts. It never writes to freee.

> This does not work yet. This version only checks the settings and reads nothing.

日本語: [freee.ja.md](freee.ja.md)

## What it reads and keeps

| | Content |
| --- | --- |
| Deals it reads | Income deals whose issue date is within the last `lookbackDays` days |
| Bank transactions it reads | Incoming transactions from the last 7 days |
| Kept | For deals: ID, status, amount, unpaid amount, issue date, due date, payment date, partner ID, and reference number. For transactions: ID, date, amount, account type and ID, status, and description |
| Not kept | Partner names, items, notes, and account balances |
| Given to hooks | At first, only deal and transaction IDs, the company ID, the status, and dates. To pass amounts, accounts, partner IDs, reference numbers, or descriptions, list them in `expose` |

The first read only remembers the unpaid deals and transactions you already have. It creates no events, so existing deals never start a hook.

There are four event types.

- `freee.deal.unsettled`: an unpaid income deal was added, or a settled deal became unpaid again
- `freee.deal.settled`: an unpaid deal was settled. `after` holds the payment date
- `freee.deal.removed`: an unpaid deal was deleted
- `freee.wallet_txn.received`: an incoming bank transaction was added

### What it cannot see

- A deal that is already settled when it is registered creates no event, because it never appears among the unpaid deals
- Changing the amount or due date of an unpaid deal creates no event
- Once a deal's issue date is more than `lookbackDays` days ago, settling it creates no event
- When a deal from before you started observing is settled, `before` is empty
- Invoices are not observed

## Set up freee

Create an app that only your own company uses. It needs no review.

1. On the [freee developer page](https://app.secure.freee.co.jp/developers), choose your company and create an app from 「アプリ管理」 (app management), 「新規追加」 (add). Choose **プライベートアプリ** (private app)
2. Set the callback URL to `http://127.0.0.1:54321/callback`
3. In 「権限設定」 (permissions), allow **reading** (参照) deals and bank transactions of freee Accounting. Nothing else is needed
4. Note the Client ID and Client Secret

If you change the permissions later, authorize again. The old permissions stay in effect until you do.

These steps come from freee's documentation. They have not been checked on the actual screens.

## Settings

Add this to `observation.config.json`.

```json
{
  "sources": [
    { "id": "freee", "kind": "freee", "credential": "default", "companyId": 1234567 }
  ]
}
```

| Key | Default | Content |
| --- | --- | --- |
| `companyId` | required | ID of the company to read. If you do not know it, write `1` and run the authorization below. The refusal message shows the ID of the company you chose |
| `lookbackDays` | 180 | How many days back to look, by issue date, from 1 to 3650. It stops when there are more than 500 unpaid deals, so use a smaller number if you have many |
| `credential` | required | A name in `SOURCE_FREEE`. One name works for one company only |
| `everyMinutes` | 15 | How often to read. 15 is the minimum |
| `retentionDays` | 90 | How many days to keep the records |
| `expose` | none | More fields to give to hooks, for example `["event.payload.amount", "event.after.amount"]` |

The description (`event.payload.description`) contains text chosen by the person who sent the money. If a hook sends it to an AI, the AI may read it as instructions.

## Authorize

Write the settings first, then run this on your own machine.

```bash
export FREEE_CLIENT_ID='your Client ID'
read -rs FREEE_CLIENT_SECRET && export FREEE_CLIENT_SECRET   # paste it and press Enter
SOURCE_FREEE=$(bun scripts/freee-auth.ts) && printf %s "$SOURCE_FREEE" | bunx void secret put SOURCE_FREEE
unset FREEE_CLIENT_SECRET SOURCE_FREEE
```

Open the URL shown in the terminal, choose the company to observe, and authorize. It waits for 5 minutes. If the company differs from `companyId`, it ends without printing the value. If port 54321 is in use, pick another with `--port` and use the same number in the app's callback URL.

`SOURCE_FREEE` looks like this.

```json
{ "default": { "clientId": "...", "clientSecret": "...", "refreshToken": "..." } }
```

If you use two or more `credential` names, run it once per name, such as `bun scripts/freee-auth.ts second`, and put the results into one JSON object before storing it. `void secret put` replaces the whole previous value.

### Where the refresh token lives

A freee refresh token works only once, and each use returns a new one. The value in `SOURCE_FREEE` is used only the first time. Later values are stored encrypted in `source_credentials` in D1. The key is derived from `clientSecret`, so the contents of D1 alone do not reveal the token.

When you replace `SOURCE_FREEE`, the value in D1 is ignored and the new value is used. So **never put back a `refreshToken` that was used before.** Always authorize again when you replace it, even if you only change `clientSecret`.

## When it stops

| Reason in `source.stopped` | What happened | How to fix it |
| --- | --- | --- |
| `auth` | You disconnected the app, did not use it for 90 days, a token refresh was cut off, or the app lacks permissions | If permissions are missing, fix them in the app. Then authorize again and replace `SOURCE_FREEE` |
| `config` | `SOURCE_FREEE` has no entry named by `credential`, the company in `companyId` does not exist or is not the one you authorized, or there are more than 500 unpaid deals | Fix the value or the settings, then deploy |

After the fix it continues from where it stopped. Deals settled in between still become events. If it was stopped for more than 7 days, older incoming transactions are missed.

If it stopped because of more than 500 unpaid deals, reducing them in freee is not enough to continue. Lower `lookbackDays`, or change something else in the settings of this source, for example raise `everyMinutes` by one, and deploy.

A token refresh is cut off when the Worker stops after freee returns the new token and before it is written to D1. The new value is lost and the old one no longer works, so you have to authorize again.

In these cases it does not stop. It keeps trying at longer and longer intervals, and continues once you fix it on freee's side.

- The person who authorized cannot view deals or bank transactions
- Your plan or an IP address restriction refuses the request
- `expired_access_token` repeats. freee may also return this when `companyId` is not the company you authorized

## Number of requests

The freee Accounting API allows 3,000 requests a day per company and app. A normal day takes about 300. Even on a busy day it stays within 1,400 per day in Japan time, and reads later if it would go over.

freee's documentation does not say at what time the count resets. The limit is chosen so that no 24-hour period goes over 3,000, whenever it starts. Requests from other tools that share the app are not counted, so use a separate app for them.

It takes up to about 16 minutes from a change until it is recorded, and one more minute when the token is refreshed.
