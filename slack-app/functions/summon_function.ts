import { DefineFunction, Schema, SlackFunction } from "deno-slack-sdk/mod.ts";
import type { SlackAPIClient } from "deno-slack-sdk/types.ts";
import {
  assessCertainty,
  type Assessment,
  type ChatCompletion,
  findCakeWords,
  openAIChatCompletion,
} from "./classifier.ts";
import { loadSettings, type Settings } from "./config.ts";
import { SUMMON_PROMPT_HINT } from "./prompts.ts";
import {
  botUserId,
  claimMessage,
  downloadFirstImage,
  hasImage,
  operationalAlerter,
  sendTreatAlert,
  type SlackMessage,
  wasForwarded,
} from "./slack_helpers.ts";

export const SummonFunctionDefinition = DefineFunction({
  callback_id: "summon_function",
  title: "Summon Cake Radar",
  description:
    "Look for a missed treat around a message that tags Cake Radar and cross-post it",
  source_file: "functions/summon_function.ts",
  input_parameters: {
    properties: {
      channel_id: { type: Schema.slack.types.channel_id },
      channel_type: { type: Schema.types.string },
      message_ts: { type: Schema.types.string },
      user_id: { type: Schema.slack.types.user_id },
    },
    required: ["channel_id", "channel_type", "message_ts"],
  },
  output_parameters: {
    properties: {
      outcome: { type: Schema.types.string },
    },
    required: ["outcome"],
  },
});

const MENTION_RE = /<[@!#][^>]*>/g;
const ALERT_HISTORY_PAGES = 5;

/** Unix seconds of today's midnight in Amsterdam. */
export function startOfTodayAmsterdam(now = new Date()): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Amsterdam",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now).map((part) => [part.type, part.value]),
  );
  const sinceMidnight = Number(parts.hour) * 3600 +
    Number(parts.minute) * 60 + Number(parts.second);
  return Math.floor(now.getTime() / 1000) - sinceMidnight;
}

function isCandidate(message: SlackMessage, botId: string): boolean {
  if (message.bot_id || message.user === botId) return false;
  if (
    !["file_share", "thread_broadcast", undefined].includes(message.subtype)
  ) {
    return false;
  }
  const remaining = (message.text ?? "").replace(MENTION_RE, "").trim();
  return Boolean(remaining || message.files?.length);
}

/** The whole thread around a tag, or today's recent top-level messages up to it. */
async function collectCandidates(
  client: SlackAPIClient,
  settings: Settings,
  channelId: string,
  mentionTs: string,
): Promise<SlackMessage[]> {
  const readThread = async (ts: string) => {
    const thread = await client.conversations.replies({
      channel: channelId,
      ts,
      limit: 200,
    });
    if (!thread.ok) throw new Error(`conversations.replies: ${thread.error}`);
    return (thread.messages ?? []) as SlackMessage[];
  };
  // Asked with a reply, conversations.replies returns only that reply. Its
  // thread_ts points at the thread's first message, which returns them all.
  let messages = await readThread(mentionTs);
  const parentTs = messages[0]?.thread_ts;
  if (messages.length <= 1 && parentTs && parentTs !== mentionTs) {
    messages = await readThread(parentTs);
  }
  if (messages.length <= 1) {
    const history = await client.conversations.history({
      channel: channelId,
      latest: mentionTs,
      oldest: String(startOfTodayAmsterdam()),
      inclusive: true,
      limit: settings.summonLookbackMessages + 1,
    });
    if (!history.ok) {
      throw new Error(`conversations.history: ${history.error}`);
    }
    messages = history.messages ?? [];
  }
  const botId = await botUserId(client);
  return messages.filter((message) => isCandidate(message, botId));
}

/** A candidate that is already on the alert channel, if any. */
async function findAlreadyAlerted(
  client: SlackAPIClient,
  settings: Settings,
  channelId: string,
  candidates: SlackMessage[],
): Promise<SlackMessage | undefined> {
  for (const message of candidates) {
    if (await wasForwarded(client, channelId, message.ts)) return message;
  }
  if (candidates.length === 0) return undefined;

  // Alerts sent before forwarded messages were recorded: look for their links
  const needles = candidates.map((message) => ({
    needle: `/archives/${channelId}/p${message.ts.replace(".", "")}`,
    message,
  }));
  const oldest = candidates.map((message) => message.ts).reduce((a, b) =>
    Number(a) < Number(b) ? a : b
  );
  let cursor: string | undefined;
  for (let page = 0; page < ALERT_HISTORY_PAGES; page++) {
    const history = await client.conversations.history({
      channel: settings.alertChannelId,
      oldest,
      limit: 200,
      ...(cursor ? { cursor } : {}),
    });
    if (!history.ok) {
      console.warn(
        `Could not read alert channel, assuming not alerted: ${history.error}`,
      );
      return undefined;
    }
    for (const alert of history.messages ?? []) {
      const hit = needles.find(({ needle }) =>
        String(alert.text ?? "").includes(needle)
      );
      if (hit) return hit.message;
    }
    cursor = history.response_metadata?.next_cursor;
    if (!cursor) break;
  }
  return undefined;
}

async function react(
  client: SlackAPIClient,
  channelId: string,
  ts: string,
  name: string,
) {
  const response = await client.reactions.add({
    channel: channelId,
    timestamp: ts,
    name,
  });
  if (!response.ok && response.error !== "already_reacted") {
    console.warn(`Could not add :${name}: reaction: ${response.error}`);
  }
}

export type SummonInputs = {
  channel_id: string;
  channel_type: string;
  message_ts: string;
  user_id?: string;
};

export type SummonDeps = {
  client: SlackAPIClient;
  token: string;
  settings: Settings;
  chat: ChatCompletion;
};

export async function summon(
  inputs: SummonInputs,
  { client, token, settings, chat }: SummonDeps,
): Promise<string> {
  const { channel_id: channelId, message_ts: mentionTs } = inputs;

  // Stay silent where Cake Radar must not look: a stray tag in the alert
  // channel, a private channel or a DM shouldn't get a confusing :cake-where:
  if (settings.ignoredChannelIds.has(channelId)) return "skipped_channel";
  if (inputs.channel_type !== "public") return "skipped_private_source";
  if (!await claimMessage(client, `summon:${channelId}:${mentionTs}`)) {
    return "duplicate";
  }

  let candidates: SlackMessage[];
  try {
    candidates = await collectCandidates(
      client,
      settings,
      channelId,
      mentionTs,
    );
  } catch (error) {
    console.error(`Could not read messages around the tag: ${error}`);
    return "error";
  }

  const already = await findAlreadyAlerted(
    client,
    settings,
    channelId,
    candidates,
  );
  if (already) {
    await react(client, channelId, mentionTs, settings.summonSuccessReaction);
    return "already_forwarded";
  }

  const toEvaluate = candidates
    .filter((message) =>
      findCakeWords(message.text ?? "").length > 0 || hasImage(message)
    )
    // Thread replies come oldest first, so the post that started the thread
    // is checked first; channel history comes newest first, nearest the tag
    .slice(0, settings.summonMaxEvaluations);
  // Nothing treat-like nearby: no cake, so no need to ask OpenAI
  if (toEvaluate.length === 0) {
    await react(client, channelId, mentionTs, settings.summonFailureReaction);
    return "no_candidates";
  }

  const alert = operationalAlerter(client, settings);
  const results = await Promise.all(toEvaluate.map(async (message) => {
    const images = await downloadFirstImage(message.files ?? [], token);
    const assessment = await assessCertainty(
      chat,
      settings,
      (message.text ?? "").toLowerCase(),
      images,
      alert,
      SUMMON_PROMPT_HINT,
    );
    return { message, assessment };
  }));

  let best: { message: SlackMessage; assessment: Assessment } | undefined;
  for (const result of results) {
    const { decision, certainty } = result.assessment;
    if (decision !== "yes" || certainty <= settings.summonCertaintyThreshold) {
      continue;
    }
    if (!best || certainty > best.assessment.certainty) best = result;
  }

  console.log(
    [
      "SUMMON",
      best ? "FORWARDED" : "NOT_FORWARDED",
      `candidates=${candidates.length}`,
      `evaluated=[${
        results.map(({ assessment }) =>
          `${assessment.decision} ${assessment.certainty}% (${assessment.reason})`
        ).join("; ")
      }]`,
      channelId,
    ].join(" | "),
  );

  if (!best) {
    // An OpenAI outage already sent an operational alert; don't blame the post
    if (results.some(({ assessment }) => assessment.decision === "error")) {
      return "error";
    }
    await react(client, channelId, mentionTs, settings.summonFailureReaction);
    return "not_forwarded";
  }

  const posted = await sendTreatAlert(
    client,
    settings,
    channelId,
    best.message.ts,
    `${best.assessment.certainty}% certainty`,
  );
  await react(
    client,
    channelId,
    mentionTs,
    posted ? settings.summonSuccessReaction : settings.summonFailureReaction,
  );
  return posted ? "forwarded" : "error";
}

export default SlackFunction(
  SummonFunctionDefinition,
  async ({ inputs, client, env, token }) => {
    const settings = loadSettings(env);
    const outcome = await summon(inputs, {
      client,
      token,
      settings,
      chat: openAIChatCompletion(settings.openaiApiKey),
    });
    console.log(`SUMMON_OUTCOME | ${outcome} | ${inputs.channel_id}`);
    return { outputs: { outcome } };
  },
);
