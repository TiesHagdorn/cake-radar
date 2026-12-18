import { DefineFunction, Schema, SlackFunction } from "deno-slack-sdk/mod.ts";
import type { SlackAPIClient } from "deno-slack-sdk/types.ts";
import {
  assessCertainty,
  type ChatCompletion,
  findCakeWords,
  formatVotes,
  isClassifierYes,
  judgePanel,
  openAIChatCompletion,
  rescueJudge,
} from "./classifier.ts";
import { loadSettings, type Settings } from "./config.ts";
import {
  botUserId,
  claimMessage,
  downloadFirstImage,
  mentionsUser,
  operationalAlerter,
  sendTreatAlert,
  type SlackMessage,
} from "./slack_helpers.ts";

export const DetectTreatFunctionDefinition = DefineFunction({
  callback_id: "detect_treat_function",
  title: "Detect treat",
  description: "Classify a message as a treat offering and alert if it is one",
  source_file: "functions/detect_treat_function.ts",
  input_parameters: {
    properties: {
      channel_id: { type: Schema.slack.types.channel_id },
      message_ts: { type: Schema.types.string },
      channel_type: { type: Schema.types.string },
      text: { type: Schema.types.string },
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

async function fetchTopLevelMessage(
  client: SlackAPIClient,
  channelId: string,
  ts: string,
): Promise<SlackMessage | undefined> {
  const history = await client.conversations.history({
    channel: channelId,
    latest: ts,
    inclusive: true,
    limit: 1,
  });
  const message = history.ok ? history.messages?.[0] : undefined;
  return message?.ts === ts ? message : undefined;
}

export type DetectTreatInputs = {
  channel_id: string;
  channel_type: string;
  message_ts: string;
  text?: string;
  user_id?: string;
};

export type DetectTreatDeps = {
  client: SlackAPIClient;
  token: string;
  settings: Settings;
  chat: ChatCompletion;
};

export async function detectTreat(
  inputs: DetectTreatInputs,
  { client, token, settings, chat }: DetectTreatDeps,
): Promise<string> {
  const { channel_id: channelId, message_ts: ts } = inputs;
  const text = inputs.text ?? "";

  if (settings.ignoredChannelIds.has(channelId)) return "skipped_channel";
  if (inputs.channel_type !== "public") return "skipped_private_source";

  const matchedKeywords = findCakeWords(text);
  if (matchedKeywords.length === 0) return "no_keywords";

  // A message that tags Cake Radar is handled by the summon workflow
  if (text.includes("<@") && mentionsUser(text, await botUserId(client))) {
    return "skipped_summon";
  }

  const message = await fetchTopLevelMessage(client, channelId, ts);
  if (message && message.text !== text) return "skipped_thread_reply";

  if (!await claimMessage(client, `${channelId}:${ts}`)) return "duplicate";

  const alert = operationalAlerter(client, settings);
  const images = await downloadFirstImage(message?.files ?? [], token);
  const assessment = await assessCertainty(
    chat,
    settings,
    text.toLowerCase(),
    images,
    alert,
  );

  const classifierYes = isClassifierYes(
    assessment,
    settings.certaintyThreshold,
  );
  const panel = classifierYes
    ? await judgePanel(chat, settings, text, assessment.reason, images, alert)
    : undefined;
  const rescue = !classifierYes && assessment.decision !== "error"
    ? await rescueJudge(chat, settings, text, assessment.reason, images, alert)
    : undefined;
  const rescued = rescue?.verdict === "rescue";
  const forwarded = (classifierYes && panel?.verdict !== "overturn") ||
    rescued;

  console.log(
    [
      "EVALUATED",
      forwarded ? "FORWARDED" : "NOT_FORWARDED",
      `AI=${assessment.decision} ${assessment.certainty}%`,
      assessment.reason && `reason=${assessment.reason}`,
      panel && `judge_panel=${panel.verdict}`,
      panel && `judge_votes=[${formatVotes(panel.votes)}]`,
      rescue && `rescue_judge=${rescue.verdict}`,
      rescue && `judge_reason=${rescue.reason}`,
      `keywords=${JSON.stringify(matchedKeywords)}`,
      `images=${images.length}`,
      channelId,
    ].filter(Boolean).join(" | "),
  );

  if (!forwarded) return "not_forwarded";
  await sendTreatAlert(
    client,
    settings,
    channelId,
    ts,
    rescued ? "caught on second look" : `${assessment.certainty}% certainty`,
  );
  return rescued ? "rescued" : "forwarded";
}

export default SlackFunction(
  DetectTreatFunctionDefinition,
  async ({ inputs, client, env, token }) => {
    const settings = loadSettings(env);
    const outcome = await detectTreat(inputs, {
      client,
      token,
      settings,
      chat: openAIChatCompletion(settings.openaiApiKey),
    });
    console.log(`OUTCOME | ${outcome} | ${inputs.channel_id}`);
    return { outputs: { outcome } };
  },
);
