# Running on Workers Free

This fork runs one WhatsApp account on a free Cloudflare account. Workers Free allows 100,000 written database rows a day per account. Past that limit every write fails until 00:00 UTC, including the WhatsApp session keys. The server is built to stay well under it.

## How history is stored

When you link your phone, it sends your recent history in batches during the first hour. Writing each message into the searchable archive costs about 9 rows. Instead, the server keeps each chat's share of a batch as one row in a `staged` table: up to 200 messages, their text, and the original WhatsApp data.

Staged messages move into the archive in three ways:

- In the background: each time the server wakes (every 30 seconds while connected, and at each visit otherwise), it imports one staged row, up to `IMPORT_PER_DAY` messages a day. The order is: recent messages (last 14 days) in deep chats, then recent messages in every chat, then older history in deep chats, then the rest, newest first.
- When something needs them: reading a chat imports the staged messages that page shows. Opening a message in context imports it and its neighbours. Replying, reacting, viewing media, and edits, deletions or reactions that arrive from WhatsApp all import their target message first. These draw on `TOUCH_PER_DAY`.
- When you ask the phone for more: messages from `load_older_messages` are written straight away.

`search_messages` searches the archive first. If that returns fewer results than asked for, it also scans staged text, imports the hits and returns them. The scan matches word beginnings and ignores accents and case. It doesn't rank results the way the archive's search does.

`get_status` shows how many messages are still staged and how much of today's allowance is used.

## Deep chats

`set_deep_chat` marks a chat as deep. A deep chat's history imports before other chats'. Its voice messages are also transcribed in the background, one each time the server wakes while connected to WhatsApp, up to `DEEP_TRANSCRIBE_MINUTES` of audio a day, so search reaches what was said in them. Other chats' voice messages are transcribed when a read returns them.

Old voice messages can only be transcribed while your phone is online and still has the file. WhatsApp's servers drop media after a few weeks, and the server then asks the phone to upload it again. A voice message that fails is retried after six hours.

## What's waiting on you

`get_pending` returns the chats waiting on you, with the unanswered messages and their voice transcripts:

- direct chats whose last message is someone else's
- group messages since you last wrote in that group that mention you or reply to you

It works from who spoke last, not from unread counts, because opening a chat on your phone clears the count without answering it. Muted and archived chats are left out unless you ask for them.

## Settings

| Variable                  | Default | What it limits                                                          |
| ------------------------- | ------- | ----------------------------------------------------------------------- |
| `IMPORT_PER_DAY`          | 4000    | Staged messages imported in the background per day                      |
| `TOUCH_PER_DAY`           | 1500    | Staged messages imported because a read, search or action needed them   |
| `DEEP_TRANSCRIBE_MINUTES` | 120     | Minutes of deep-chat voice messages transcribed in the background a day |

At about 9 rows per message, the defaults spend up to about 50,000 rows a day on history. That leaves room for live messages, the visits to WhatsApp and the session keys. Free Workers AI covers about 200 minutes of Whisper transcription a day. Image descriptions and on-read transcription share that allowance.

The server connects to WhatsApp only for short visits and while it is used (see ADR 0006), so one account uses a small part of the free Durable Object time. Run one account anyway: the 100,000-row daily write limit is shared by everything in your Cloudflare account, and the import budgets apply per account.

## Deploying

1. Sign wrangler in to the Cloudflare account you want to deploy to, and check it before every deploy:

   ```sh
   npx wrangler login
   npx wrangler whoami
   ```

2. Set the server password once:

   ```sh
   npx wrangler secret put SECRET
   ```

3. Deploy:

   ```sh
   npx wrangler deploy
   ```

Then follow the README from step 2: link your phone at `/accounts/personal`, and add `/accounts/personal/mcp` to your MCP client.
