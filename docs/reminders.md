# Reminder DMs

Two optional reminders per campaign, for people who commented but stopped halfway.

| Reminder | Who gets it | Default delay | Contains |
|---|---|---|---|
| Follow reminder | Tapped a button, was asked to follow, still does not follow | 180 min after the tap | Text + the follow button (`followcheck:<automationId>`) |
| Link reminder | Was sent the link after a tap, has not opened it | 1200 min (20 h) after the link was sent | Text + the link button(s) |

## Why the first DM needs a button

Meta allows ONE private reply per comment. Anything after that is allowed only within 24 hours of the person
responding, and a button tap counts as a response. Someone who never taps or replies cannot be reminded, on any tool.
So when a reminder is on, nobody gets the link straight from the comment: the first DM is always a button message.
People who do not follow yet already get one (the follow prompt). Confirmed followers, and everyone on a campaign with no
follow gate, get the default opening button message instead of the direct link. Nobody has to tap twice.

## Flow

```
comment -> not following -> follow prompt [Done, I followed] --tap--> still not following -> prompt again
                                                                      -> follow reminder 3 h after the tap
        -> following     -> opening DM [Send it to me]
either tap, and following -> link DM [link button] -> link reminder 20 h later if the link was not opened
```

## Data contract

`Automation` (new columns; existing rows keep both reminders OFF):

- `followReminderEnabled Boolean @default(false)`, `followReminderMessage String?`, `followReminderDelayMinutes Int @default(180)`
- `linkReminderEnabled Boolean @default(false)`, `linkReminderMessage String?`, `linkReminderDelayMinutes Int @default(1200)`
- `itemName String?` (what the person asked for, e.g. "the Girls' Night 3D workflow"; max 120)

New model `DmRecipient`, one row per (automation, person), `@@unique([automationId, userId])`:

- `id` cuid, `workspaceId`, `automationId`, `userId`, `commenterName?`
- `clickToken String @unique` (random, unguessable, 16+ bytes, url-safe)
- `followReminderDueAt DateTime?`, `linkReminderDueAt DateTime?` (null = nothing scheduled; indexed)
- `lastInteractionAt DateTime?` (last tap or inbound message: opens the 24 h window)
- `linkSentAt?`, `linkClickedAt?`
- `followReminderSentAt?`, `linkReminderSentAt?`, `reminderError String?`
- cascade delete with the automation and workspace

API fields use the same names. Delay limits: integer 5 to 1380 (23 h), so a reminder never lands after the window closes.

## Rules

1. **Create defaults.** On an INSTAGRAM campaign with a tracked link, `linkReminderEnabled` defaults to true, and
   `followReminderEnabled` defaults to true when `requireFollow` is true. On a FACEBOOK Page both default to false, and the
   follow reminder is always false. An explicit value from the caller wins. No tracked link: the link reminder is stored false.
   This must work for callers that do not know the new fields (Postiz sends none of them).
2. **First DM (`processComment`).** A campaign with its own opening DM configured behaves as today. Otherwise, when a reminder
   is on: follow gate and not confirmed following -> follow prompt, as today; everyone else -> the default opening message
   and button (`followcheck:` payload with a gate, `reveal:` without). No stored opening DM fields change. With both
   reminders off, behaviour is exactly as before.
3. **Tracked URL.** Link buttons in a DM sent to a known recipient use `/r/<slug>?u=<clickToken>`. The redirect route logs the
   click as today and also sets `linkClickedAt` (first click only) when the token belongs to that link's automation. An
   unknown token is ignored. The token is never forwarded to the destination. Link-preview crawlers
   (facebookexternalhit, meta-externalagent, Facebot and similar) are redirected but never mark a recipient as clicked.
   A tracking failure never blocks the redirect.
4. **Scheduling lives in Postgres, not Redis.** A real tap (postback, not the read fallback) sets `lastInteractionAt`, and any
   inbound DM updates it on that person's existing rows. A tap that ends in the follow prompt sets `followReminderDueAt` if
   it is empty and the reminder was never sent. Delivering the link inside an open conversation clears
   `followReminderDueAt` and sets `linkReminderDueAt` if it was never sent or clicked. `sweepReminders()` runs on the worker's
   existing poll tick, finds due rows in small batches and sends them. Bookkeeping errors must never fail or re-send a
   DM that was just delivered. Each reminder is sent at most once per person per campaign. Sweeps must not overlap.
5. **Checks at send time** (reload everything): campaign still active, reminder still on, not already
   sent, and the 24 h window still open measured from `lastInteractionAt` (stop at 23 h 55 m).
   - Follow reminder: skip if the link was already sent. Check follow status now: `false` sends the reminder; `true` sends the
     link DM itself (they followed but never came back to tap), then schedules the link reminder only if it would still
     land inside the window; `null` (unknown) skips. A due row that is skipped for good has its due date cleared, so it is never re-read.
   - Link reminder: skip if `linkClickedAt` is set or no tracked link is left.
6. **Claim before send.** Set `*ReminderSentAt` with a conditional update (`where ... null`) before calling Meta, so two workers
   or a retry cannot double-send. If Meta definitely refuses, record `reminderError` and do not retry.
7. Reminders respect the hourly account rate limit and the workspace DM limit like any other send, and release the
   reservation on failure.
8. The existing thank-you follow-up (`followUp*`) is unchanged.

## Wording

`{username}` and `{item}` are replaced in both reminder messages. `{item}` is, in order: `itemName`; the phrase after "Here's" on
the first matching line of `dmMessage`, up to the first emoji or line end ("the full workflow behind the Girls' Night 3D
video"); "the link you asked for". Rendering is one shared pure function used by the worker and the preview.

- Follow reminder: `Hey {username}! Do you still want {item}? 👀\n\nJust follow me, then tap the button below and I'll send it over ⬇️`
- Link reminder: `Hey {username}! I see you haven't opened {item} yet, don't forget it 👇\n\nTap it first and watch it when you're free. After 24 hours I can't send it to you anymore 🙏`

Both are editable per campaign.

## Reporting

`GET /api/agent/campaigns` also returns the new campaign fields, the opening DM fields, and
`analytics.reminders = { followSent, linkSent, opened, openedAfterReminder }` (counts of `DmRecipient`).
