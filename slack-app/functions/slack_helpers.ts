import type { SlackAPIClient } from "deno-slack-sdk/types.ts";
import { ProcessedMessagesDatastore } from "../datastores/processed_messages.ts";
import type { OperationalAlert } from "./classifier.ts";
import type { Settings } from "./config.ts";

const DEDUP_TTL_SECONDS = 7 * 24 * 60 * 60;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const OPENAI_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
]);

export type SlackFile = {
  mimetype?: string;
  size?: number;
  url_private_download?: string;
  url_private?: string;
};

export type SlackMessage = {
  ts: string;
  text?: string;
  files?: SlackFile[];
  user?: string;
  bot_id?: string;
  subtype?: string;
  thread_ts?: string;
};

export const hasImage = (message: SlackMessage) =>
  (message.files ?? []).some((file) =>
    OPENAI_IMAGE_TYPES.has(file.mimetype ?? "")
  );

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export async function downloadFirstImage(
  files: SlackFile[],
  token: string,
): Promise<string[]> {
  for (const file of files) {
    const url = file.url_private_download ?? file.url_private;
    const mimetype = file.mimetype ?? "";
    if (!url || !OPENAI_IMAGE_TYPES.has(mimetype)) continue;
    if ((file.size ?? 0) > MAX_IMAGE_BYTES) continue;
    try {
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const contentType = response.headers.get("content-type") ?? "";
      if (!response.ok || !contentType.startsWith("image/")) {
        console.warn(
          `Image download returned ${response.status} ${contentType}`,
        );
        await response.body?.cancel();
        continue;
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      return [`data:${mimetype};base64,${toBase64(bytes)}`];
    } catch (error) {
      console.error(`Failed to download Slack image: ${error}`);
    }
  }
  return [];
}

async function hasKey(client: SlackAPIClient, id: string): Promise<boolean> {
  const existing = await client.apps.datastore.get<
    typeof ProcessedMessagesDatastore.definition
  >({ datastore: ProcessedMessagesDatastore.name, id });
  return Boolean(existing.ok && existing.item?.id);
}

async function putKey(client: SlackAPIClient, id: string) {
  await client.apps.datastore.put<
    typeof ProcessedMessagesDatastore.definition
  >({
    datastore: ProcessedMessagesDatastore.name,
    item: {
      id,
      expires_at: Math.floor(Date.now() / 1000) + DEDUP_TTL_SECONDS,
    },
  });
}

/** Marks a key as handled; false if it already was. */
export async function claimMessage(
  client: SlackAPIClient,
  id: string,
): Promise<boolean> {
  if (await hasKey(client, id)) return false;
  await putKey(client, id);
  return true;
}

const forwardedKey = (channelId: string, ts: string) =>
  `forwarded:${channelId}:${ts}`;

export const wasForwarded = (
  client: SlackAPIClient,
  channelId: string,
  ts: string,
) => hasKey(client, forwardedKey(channelId, ts));

export function operationalAlerter(
  client: SlackAPIClient,
  settings: Settings,
): OperationalAlert {
  return async (kind, context) => {
    if (!settings.operationalAlertChannelId) {
      console.error(
        "OpenAI operational alert suppressed: no OPERATIONAL_ALERT_CHANNEL_ID configured",
      );
      return;
    }
    const detail = kind === "auth"
      ? "OpenAI authentication failed."
      : "OpenAI quota or billing failed.";
    const response = await client.chat.postMessage({
      channel: settings.operationalAlertChannelId,
      text:
        `Hi ${settings.operationalAlertSupportMention}, I'm broken, please check the logs!\n${detail} Treat alerts may be missed until this is fixed. Context: \`${context}\`.`,
    });
    if (!response.ok) {
      console.error(`Failed to send operational alert: ${response.error}`);
    }
  };
}

/** Posts the alert and records it as forwarded; true when it was posted. */
export async function sendTreatAlert(
  client: SlackAPIClient,
  settings: Settings,
  channelId: string,
  ts: string,
  label: string,
): Promise<boolean> {
  const permalink = await client.chat.getPermalink({
    channel: channelId,
    message_ts: ts,
  });
  const messageUrl = permalink.ok
    ? permalink.permalink
    : `https://slack.com/archives/${channelId}/p${ts.replace(".", "")}`;
  const response = await client.chat.postMessage({
    channel: settings.alertChannelId,
    text: `:cake-radar: *<${messageUrl}|Cake detected!>* (${label})`,
  });
  if (!response.ok) {
    console.error(
      `Error sending alert to ${settings.alertChannelId}: ${response.error}`,
    );
    return false;
  }
  await putKey(client, forwardedKey(channelId, ts));
  return true;
}

let cachedBotUserId = "";

export async function botUserId(client: SlackAPIClient): Promise<string> {
  if (!cachedBotUserId) {
    const auth = await client.auth.test();
    if (auth.ok) cachedBotUserId = auth.user_id ?? "";
    else console.error(`auth.test failed: ${auth.error}`);
  }
  return cachedBotUserId;
}

export const mentionsUser = (text: string, userId: string) =>
  Boolean(userId) && text.includes(`<@${userId}`);
