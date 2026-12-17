Cake Radar is a lightweight Slack bot that helps colleagues find shared treats before they disappear.

- Watches Slack for messages about cake, snacks, drinks, and other office treats
- Posts likely treat sightings to a dedicated alert channel
- Uses a small judge panel so one overly strict check does not block a real treat

## How It Works

Cake Radar first looks for messages that mention treat-related words. When a message looks promising, it asks an AI classifier whether this is likely about food or drink that colleagues can actually get.

If the classifier is confident, four judges review the candidate from different angles:

- Is the treat available now or very soon?
- Is this clearly a false alarm, like a metaphor, future event, private lunch, or non-food item?
- Does the message read like someone is alerting colleagues to shared office food?
- Would a hungry colleague reasonably want to know about this sighting?

Cake Radar only suppresses an alert when at least three judges agree it is a false alarm. Informal sightings still count, so "cake at the entrance" should be enough.

If the classifier rejects a message that matched a treat word, a rescue judge takes a second look. It can still send the alert, for example when a long work update says there is cake at every location today. These alerts say "caught on second look" instead of a certainty.

Cake Radar runs on Slack's own infrastructure ("Run on Slack"), so Slack messages are not sent to a self-hosted server. Only messages in public channels that match a treat word are sent to OpenAI, without the author's name.

Cake Radar only sees public channels it has been invited to. Type `/invite @Cake Radar` in a channel to add it.

## Code

Everything lives in [`slack-app/`](slack-app/). See its [README](slack-app/README.md) for setup, deployment and logs.

- `triggers/message_posted_trigger.ts`: starts the workflow for every new top-level message.
- `functions/detect_treat_function.ts`: the complete decision path for a Slack message.
- `functions/classifier.ts`: OpenAI classifier, judge panel and rescue judge.
- `functions/prompts.ts`: the prompts.
- `functions/config.ts`: settings and their defaults.
- `functions/keywords.json`: the cake and snack words Cake Radar recognises.
