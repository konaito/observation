# Observe meeting notes

Records the meeting notes that services such as Google Meet and Zoom send by email. It searches Gmail and reads only mail from the senders you list.

> This does not work yet. This version only checks the settings and reads nothing.

日本語: [meeting.ja.md](meeting.ja.md)

## What it reads and keeps

| | Content |
| --- | --- |
| Mail it reads | Mail from an address in `senders`. With `subjectIncludes`, only mail whose subject contains that text |
| Kept | Subject, From, body (up to 64 KB), the Google Docs ID, and the time of arrival |
| Not kept | Attachments, and mail that does not match `senders` or `subjectIncludes` |
| Given to hooks | At first, only IDs, times, the Google Docs URL, and whether the body was cut. To pass the subject or body, list them in `expose` |

A Gmail search also matches display names, so the From and Subject headers are read and checked first. The body of mail that does not match is not read.

The record is the body of the email, which is usually a summary and next steps. The linked Google Docs document is not read.

There is one event type, `meeting.transcript.ready`. Mail that arrived before the first read is not recorded. If the body has the URL of an issue or pull request in a repository you observe, a relation from the notes to it is also recorded.

## Set up Google and authorize

Follow [the Gmail steps](gmail.md#set-up-google). If you already observe Gmail, write the same `credential`. You do not need to authorize again.

## Find the sender's address

None of these services document the address that sends the notes. Copy it from a message you received.

1. Open a meeting notes message in Gmail
2. Choose "Show original" from the menu at the top right of the message
3. Copy the address between `<` and `>` on the `From:` line into `senders`

If the same address also sends other mail, narrow it down with `subjectIncludes`.

## Settings

Add this to `observation.config.json`.

```json
{
  "sources": [
    {
      "id": "meeting",
      "kind": "meeting",
      "credential": "default",
      "senders": ["notes@example.com"],
      "expose": ["event.payload.text"]
    }
  ]
}
```

| Key | Default | Content |
| --- | --- | --- |
| `senders` | required | Sender addresses, 1 to 10 |
| `subjectIncludes` | none | Text that the subject contains. Case does not matter |
| `credential` | required | A name in `SOURCE_GOOGLE` |
| `everyMinutes` | 10 | How often to read. 5 is the minimum |
| `retentionDays` | 90 | How many days to keep the records |
| `expose` | none | More fields to give to hooks. The body is `event.payload.text` |

If you add a sender later, its mail from the last 2 days is also recorded, as long as it arrived after you started observing. Hooks run for it too.

Anyone in the meeting, and anyone who sends the mail, can write text in the body. The sender can also write the From address. If a hook sends the body to an AI, the AI may read it as instructions.

## Limits

- One read covers up to 2 messages. If more are waiting, it continues every minute
- A body over 64 KB is cut, and `event.payload.truncated` is true. A message over 2 MB is recorded with an empty body
- After a stop, it goes back up to 30 days
- It remembers 500 messages. If a sender delivers more than 500 messages in 2 to 3 days, some older ones may be missed

Notes are recorded up to about 11 minutes after the mail arrives. When it stops, the fixes are the same as for [Gmail](gmail.md#when-it-stops).
