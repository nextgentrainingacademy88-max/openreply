# YouTube, Threads and TikTok comment replies

OpenReply answers comments on YouTube, Threads and TikTok posts the same way it
answers Instagram and Facebook comments, minus the DM: none of these platforms
offers a DM API we can use, so the public reply carries the link or offer.

| | Public reply | Like | DM | How new comments are found |
|---|---|---|---|---|
| YouTube | `comments.insert` (50 quota units) | no API | no API | `commentThreads.list` for the whole channel, every 10 min (1 unit) |
| Threads | `POST /me/threads` with `reply_to_id`, then `/me/threads_publish` | no API | no API | `GET /{post-id}/replies` every worker tick |
| TikTok | Social MCP tool `account_user_comment_reply_create` | `account_user_comment_like_update` | only after the person messages first (Business Messaging API), not used | `account_user_comment_list_get` every worker tick |

Sources (checked 2026-12-21): developers.google.com/youtube/v3/docs,
developers.facebook.com/documentation/threads, business-api.tiktok.com/portal/docs
(TikTok Social MCP Server, Accounts API comment endpoints).

## How it works

- Accounts live in the same `InstagramAccount` table with `platform` =
  `YOUTUBE` / `THREADS` / `TIKTOK`. `instagramId` is prefixed (`yt:`, `threads:`,
  `tiktok:`) so ids never collide. Tokens are encrypted; `refreshToken` holds the
  YouTube / TikTok refresh token.
- Campaigns are ordinary campaigns: one per post (`postId` = YouTube video id,
  Threads post id, TikTok item id) or `matchAnyPost`, `matchAnyWord` or keywords,
  `likeComment`, and `publicReplyMessages` (about 10 lines; one is picked at
  random). `{username}` and `{link}` work; the first tracked link is used.
- No DM, follow gate, opening DM, follow-up, reminders or inbox trigger on these
  platforms. `dmMessage` is optional. `pendingNextReel` is refused.
- The worker (`lib/social/sweep.ts`) polls on the same tick as the Instagram
  reconciler. Per account per pass it answers at most
  `SOCIAL_MAX_REPLIES_PER_SWEEP` (8) comments, oldest first, 4 to 12 s apart,
  only comments from the last `SOCIAL_LOOKBACK_HOURS` (72), never its own, hidden
  ones, or YouTube threads the channel already answered. Each comment is claimed
  in `ProcessedComment` before anything is posted, so it is answered once at most.
  A failed reply is logged in `DmLog` (`FAILED`, `publicReplyError`) and not retried.
- `DmLog.status = SENT` means the public reply went out (`publicReplySentAt`).
  TikTok likes set `commentLikedAt` / `commentLikeError`.
- A login that stops working raises a worker alert "Reconnect needed".
- TikTok hides many near-identical replies sent quickly as spam: keep the reply
  lines varied.

## Connecting an account

Log in to the OpenReply dashboard as the workspace owner, then open:

- `/api/social/threads/connect`
- `/api/social/tiktok/connect`
- `/api/social/youtube/connect`

Sign in on the platform; you land on `/settings?<platform>=connected`.

### Environment (Vercel and the worker)

| Variable | Platform | Notes |
|---|---|---|
| `THREADS_APP_ID`, `THREADS_APP_SECRET` | Threads | Meta app with the Threads use case. Redirect callback `<base>/api/social/threads/callback`. Permissions threads_basic, threads_content_publish, threads_manage_replies, threads_read_replies. The connected profile must be a Threads tester of the app (no App Review then). |
| `TIKTOK_MCP_CLIENT_ID` | TikTok | From `node scripts/register-tiktok-mcp-client.mjs <base>` (Dynamic Client Registration, public PKCE client, not secret). Access token 1 day, refresh token 1 year. |
| `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET` | YouTube | Google OAuth **web** client with redirect `<base>/api/social/youtube/callback`, consent screen in Production (Testing tokens expire in 7 days). Scope youtube.force-ssl. |
| `SOCIAL_LOOKBACK_HOURS` (72), `SOCIAL_MAX_REPLIES_PER_SWEEP` (8), `SOCIAL_YOUTUBE_POLL_MINUTES` (10), `SOCIAL_CATCH_ALL_POSTS` (5), `SOCIAL_REPLY_GAP_MIN_MS` / `_MAX_MS` (4000 / 12000) | all | optional tuning |

Only the worker posts replies; Vercel needs the variables for the connect flow and
`GET /api/agent/posts`.

## Agent API

Unchanged endpoints. `GET /api/agent/accounts` lists the new accounts with their
`platform`; `GET /api/agent/posts?instagramAccountId=<id>` returns that account's
recent videos / posts; `POST /api/agent/campaigns` with that account id creates a
campaign (saved paused). Example body:

```json
{
  "name": "AI Video - Threads 21 Dec",
  "instagramAccountId": "<threads account id>",
  "postId": "<threads post id>",
  "matchAnyWord": true,
  "keywords": [],
  "likeComment": true,
  "publicReplyEnabled": true,
  "publicReplyMessages": ["Here you go {username} 🙌 {link}", "..."],
  "trackedDestinationUrl": "https://wa.me/601119391308?text=...%28AV-TH-1221%29"
}
```

## Scheduled posts

A post has no id until it is live, so a campaign for a scheduled post cannot be made in advance. Set
`SOCIAL_SCHEDULED_FILE` on the worker to a private JSON file and the worker makes each campaign itself, on the
first pass after the post appears (`lib/social/scheduled.ts`). Keep the file out of the repo.

```json
{
  "until": "2027-01-31T23:59:00+08:00",
  "lineSets": { "guide": ["Here you go {username}: {link}"] },
  "entries": [
    {
      "key": "tiktok-example",
      "platform": "TIKTOK",
      "username": "youraccount",
      "notBefore": "2027-01-05T09:00:00+08:00",
      "captionStart": "The first sentence of the caption",
      "name": "Example, TikTok",
      "link": "https://example.com/guide",
      "lines": "guide"
    }
  ]
}
```

- Captions are compared on letters and digits only, from the start of the caption, among the account's 20 newest posts.
- The file is read on every pass. `"enabled": false` skips an entry. Nothing is made after `until`.
- A post that already has a campaign, live or paused, never gets another. Pause a campaign rather than deleting it:
  a deleted one can be made again while its entry is still enabled.
- Logs: `[Scheduled] ... campaign <id> made for post <id>`.
