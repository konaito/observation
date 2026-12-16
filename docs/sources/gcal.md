# Observe Google Calendar

Records events that are added, changed, or cancelled, and when events start and end. It never writes to your calendar.

> This does not work yet. This version only checks the settings and reads nothing.

日本語: [gcal.ja.md](gcal.ja.md)

## What it reads and keeps

| | Content |
| --- | --- |
| Events it reads | Events in the calendars listed in `calendars` |
| Kept | Title, times, status, location, organizer, attendee addresses and responses (up to 50), meeting links, and the names and IDs of attachments |
| Not kept | Descriptions. They are not requested from Google, so they never arrive |
| Given to hooks | At first, only IDs, times, the status, your own response, the number of attendees, and the event URL. To pass the title, location, attendees, or meeting links, list them in `expose` |

The first read records the events you already have, but creates no observation events, so existing events never start a hook. Events that ended more than 30 days ago are not recorded at all.

There are six event types.

- `gcal.event.created`: an event was added
- `gcal.event.updated`: an event changed. `before` and `after` hold what changed among the title, start, end, status, and number of attendees. Both are empty when only other fields changed
- `gcal.event.cancelled`: an event was cancelled
- `gcal.event.started`, `gcal.event.ended`: an event started or ended. All-day events and events you declined are left out
- `gcal.sync.reset`: Google refused to continue from the last position, so everything is read again. Changes made in between still become one event each

### Recurring events

Changing the whole series creates one event. Changing a single occurrence creates `gcal.event.updated` for that occurrence. Starts and ends are recorded for each occurrence.

## Set up Google

Create the OAuth client as described in the [Gmail guide](gmail.md). The only difference is that you enable the **Google Calendar API** in the [API library](https://console.cloud.google.com/apis/library). One client and one authorization can cover Gmail, meeting notes, and calendars.

## Settings

Add this to `observation.config.json`.

```json
{
  "sources": [
    { "id": "gcal", "kind": "gcal", "credential": "default", "calendars": ["owner@example.com"] }
  ]
}
```

| Key | Default | Content |
| --- | --- | --- |
| `calendars` | required | IDs of the calendars to read, 1 to 5. The ID of your own calendar is usually your email address. For others, see "Integrate calendar" in the Google Calendar settings. `primary` is not accepted |
| `minutesSource` | none | The `id` of your [meeting notes](meeting.md) source. Google Docs attached to an event are then linked to the notes for the same document |
| `credential` | required | A name in `SOURCE_GOOGLE` |
| `everyMinutes` | 5 | How often to read. 5 is the minimum |
| `retentionDays` | 90 | How many days to keep the records |
| `expose` | none | More fields to give to hooks, for example `["event.payload.summary"]` |

The person who sends an invitation writes the title, location, and attendees. If a hook sends them to an AI, the AI may read them as instructions.

For someone else's calendar you need permission to see event details. With free/busy permission only, the read fails, and the other calendars are not read either.

## Authorize

Write the settings first, then run the commands under "Authorize" in the [Gmail guide](gmail.md). For calendars it asks for `calendar.readonly`, which can read events but cannot create or change them.

If you authorized only Gmail before, add the calendar source to the settings and authorize again.

## When it stops

| Reason in `source.stopped` | What happened | How to fix it |
| --- | --- | --- |
| `auth` | You revoked access, changed your password, did not use it for 6 months, or authorized without `calendar.readonly` | Authorize again and replace `SOURCE_GOOGLE` |
| `config` | `SOURCE_GOOGLE` has no entry named by `credential`, or a calendar in `calendars` does not exist or cannot be read | Fix the value or the settings, then deploy |

After the fix it continues from where it stopped. Starts and ends are created only for the last 24 hours.

Fixing the sharing of a calendar on Google's side is not enough to continue. Change something in the settings of this source, for example raise `everyMinutes` by one, and deploy.

If the Google Calendar API is not enabled, it does not stop. It keeps trying at longer and longer intervals. `calendars[0]` in an error message means the first entry of `calendars`.

It takes up to about 6 minutes from a change until it is recorded.
