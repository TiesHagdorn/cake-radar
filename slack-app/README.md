# Cake Radar — Run on Slack

A version of Cake Radar that runs on Slack's own infrastructure, so Slack
messages are not sent to a self-hosted server. Only messages that match a cake
word are sent to OpenAI.

## How it works

1. `triggers/message_posted_trigger.ts` fires on every new top-level human
   message in channels the app has been invited to. Its filter drops app
   messages and thread replies.
2. `functions/detect_treat_function.ts` skips the alert channel, private
   channels, DMs and duplicates, then looks for words from
   `functions/keywords.json`.
3. On a match it asks the OpenAI classifier, with the first image if there is
   one. A confident "yes" goes to the four-judge panel, which only blocks the
   alert when at least three judges overturn it. A "no" gets a second look from
   the rescue judge.
4. Alerts are posted to `ALERT_CHANNEL_ID`.

The prompts live in `functions/prompts.ts`.

## Summoning Cake Radar

If Cake Radar missed a treat, tag `@Cake Radar` in the thread, or in the
channel right after the post. `triggers/app_mentioned_trigger.ts` runs
`functions/summon_function.ts`, which:

- looks at the whole thread, or the last 10 top-level messages from today;
- checks up to 5 of them that contain a cake word or an image. The tag is a
  strong hint, so the bar is lower (`SUMMON_CERTAINTY_THRESHOLD`, default 60)
  and the judge panel is skipped;
- reacts :cake-radar: when the treat is on the alert channel (new or already
  posted), and :x: when it checked messages but found no treat. It stays silent
  when there is nothing treat-like nearby, or in private channels and DMs.

Cake Radar must already be in the channel. Messages that tag it are left out of
live detection, so they are never posted twice.

Not supported yet, compared with the earlier Python bot: re-checking edited
messages (Run on Slack has no edit event), picking up tags sent before Cake
Radar was invited, forwarding a treat by DM, and HEIC images (they are
skipped). Logs do not contain message text or user names.

## Setup

Requires the Slack CLI, Deno, and admin approval to install the app.

```bash
slack login
slack deploy
slack env add OPENAI_API_KEY <key>
slack trigger create --trigger-def triggers/message_posted_trigger.ts
slack trigger create --trigger-def triggers/app_mentioned_trigger.ts
```

Invite the app to every channel it should watch.

Optional env vars (defaults in `functions/config.ts`): `ALERT_CHANNEL_ID`,
`OPERATIONAL_ALERT_CHANNEL_ID`, `OPERATIONAL_ALERT_SUPPORT_MENTION`,
`IGNORED_CHANNEL_IDS` (comma-separated), `OPENAI_MODEL`, `JUDGE_MODEL`,
`CERTAINTY_THRESHOLD`, `SUMMON_CERTAINTY_THRESHOLD`, `SUMMON_LOOKBACK_MESSAGES`,
`SUMMON_MAX_EVALUATIONS`, `SUMMON_SUCCESS_REACTION`, `SUMMON_FAILURE_REACTION`.

Logs: `slack activity --tail`.

## Development

```bash
deno task test
deno check manifest.ts triggers/*.ts functions/*.ts workflows/*.ts
```

`slack run` runs a local dev version and reads `.env` in this folder. Slack
gives a local function 15 seconds and a deployed one 60 seconds. The classifier
plus judge panel often takes longer than 15 seconds, so local runs may log
`event_dispatch_failed` even though the alert is still posted.
