import { assertEquals } from "@std/assert";
import type { SlackAPIClient } from "deno-slack-sdk/types.ts";
import type { ChatCompletion } from "./classifier.ts";
import { loadSettings } from "./config.ts";
import { SUMMON_PROMPT_HINT } from "./prompts.ts";
import { detectTreat } from "./detect_treat_function.ts";
import { startOfTodayAmsterdam, summon } from "./summon_function.ts";

const BOT = "UBOT";
const CHANNEL = "C123";
const settings = loadSettings({ OPENAI_API_KEY: "test" });

type Message = {
  ts: string;
  text?: string;
  user?: string;
  bot_id?: string;
  thread_ts?: string;
};

type World = {
  thread?: Message[];
  history?: Message[];
  alerts?: Message[];
  stored?: Set<string>;
  postOk?: boolean;
};

function fakeClient(world: World) {
  const stored = world.stored ?? new Set<string>();
  const posted: { channel: string; text: string }[] = [];
  const reactions: string[] = [];
  const client = {
    auth: { test: () => Promise.resolve({ ok: true, user_id: BOT }) },
    apps: {
      datastore: {
        get: ({ id }: { id: string }) =>
          Promise.resolve({ ok: true, item: stored.has(id) ? { id } : {} }),
        put: ({ item }: { item: { id: string } }) => {
          stored.add(item.id);
          return Promise.resolve({ ok: true });
        },
      },
    },
    conversations: {
      // Like Slack: asked with a reply, return only that reply
      replies: ({ ts }: { ts: string }) => {
        const thread = world.thread;
        if (!thread) {
          return Promise.resolve({
            ok: true,
            messages: [{ ts, text: `<@${BOT}>`, user: "U1" }],
          });
        }
        const reply = thread.find((message) =>
          message.ts === ts && message.ts !== thread[0].ts
        );
        return Promise.resolve({
          ok: true,
          messages: reply ? [{ ...reply, thread_ts: thread[0].ts }] : thread,
        });
      },
      history: ({ channel }: { channel: string }) =>
        Promise.resolve({
          ok: true,
          messages: channel === settings.alertChannelId
            ? world.alerts ?? []
            : world.history ?? [],
        }),
    },
    chat: {
      getPermalink: ({ message_ts }: { message_ts: string }) =>
        Promise.resolve({
          ok: true,
          permalink: `https://x.slack.com/archives/${CHANNEL}/p${
            message_ts.replace(".", "")
          }`,
        }),
      postMessage: (args: { channel: string; text: string }) => {
        posted.push(args);
        return Promise.resolve({ ok: world.postOk ?? true });
      },
    },
    reactions: {
      add: ({ name }: { name: string }) => {
        reactions.push(name);
        return Promise.resolve({ ok: true });
      },
    },
  } as unknown as SlackAPIClient;
  return { client, posted, reactions, stored };
}

const fakeChat = (byText: Record<string, object>) => {
  const seen: string[] = [];
  const chat: ChatCompletion = (_model, _system, content) => {
    const prompt = String(content);
    seen.push(prompt);
    const hit = Object.entries(byText).find(([text]) =>
      prompt.includes(text.toLowerCase())
    );
    return Promise.resolve(
      JSON.stringify(hit?.[1] ?? { decision: "no", certainty: 90 }),
    );
  };
  return { chat, seen };
};

const tag = (ts = "1700000100.000100") => ({
  channel_id: CHANNEL,
  channel_type: "public",
  message_ts: ts,
  user_id: "U2",
});

const parent = {
  ts: "1700000000.000100",
  text: "Salvo cookies in front of 2.3",
  user: "U1",
};
const mention = { ts: "1700000100.000100", text: `<@${BOT}>`, user: "U2" };
const yes70 = { decision: "yes", certainty: 70, reason: "cookies offered" };

const run = (world: World, replies: Record<string, object>, inputs = tag()) => {
  const fake = fakeClient(world);
  const { chat, seen } = fakeChat(replies);
  return summon(inputs, {
    client: fake.client,
    token: "xoxb-test",
    settings,
    chat,
  }).then((outcome) => ({ outcome, seen, ...fake }));
};

Deno.test("a tag in a thread cross-posts the thread's treat post", async () => {
  const { outcome, posted, reactions, seen } = await run(
    { thread: [parent, mention] },
    { "Salvo cookies": yes70 },
  );
  assertEquals(outcome, "forwarded");
  assertEquals(posted, [{
    channel: settings.alertChannelId,
    text:
      `:cake-radar: *<https://x.slack.com/archives/${CHANNEL}/p1700000000000100|Cake detected!>* (70% certainty)`,
  }]);
  assertEquals(reactions, ["cake-radar"]);
  assertEquals(seen.length, 1);
  assertEquals(seen[0].endsWith(SUMMON_PROMPT_HINT), true);
});

Deno.test("a top-level tag looks at today's recent channel messages", async () => {
  const { outcome, posted } = await run(
    { history: [mention, parent] },
    { "Salvo cookies": yes70 },
  );
  assertEquals(outcome, "forwarded");
  assertEquals(posted.length, 1);
});

Deno.test("uses a lower bar than live alerts, but still has one", async () => {
  const { outcome, posted, reactions } = await run(
    { thread: [parent, mention] },
    { "Salvo cookies": { decision: "yes", certainty: 60, reason: "maybe" } },
  );
  assertEquals(outcome, "not_forwarded");
  assertEquals(posted, []);
  assertEquals(reactions, ["cake-where"]);
});

Deno.test("reacts without posting when the treat is already alerted", async () => {
  const stored = new Set([`forwarded:${CHANNEL}:${parent.ts}`]);
  const { outcome, posted, reactions, seen } = await run(
    { thread: [parent, mention], stored },
    { "Salvo cookies": yes70 },
  );
  assertEquals(outcome, "already_forwarded");
  assertEquals(posted, []);
  assertEquals(reactions, ["cake-radar"]);
  assertEquals(seen, []);
});

Deno.test("finds older alerts by their link on the alert channel", async () => {
  const alerts = [{
    ts: "1700000050.000100",
    text:
      `:cake-radar: *<https://x.slack.com/archives/${CHANNEL}/p1700000000000100|Cake detected!>*`,
  }];
  const { outcome, posted } = await run(
    { thread: [parent, mention], alerts },
    { "Salvo cookies": yes70 },
  );
  assertEquals(outcome, "already_forwarded");
  assertEquals(posted, []);
});

Deno.test("reacts :cake-where: when nothing nearby looks like a treat", async () => {
  const { outcome, reactions, seen } = await run(
    { thread: [{ ...parent, text: "Standup moved" }, mention] },
    {},
  );
  assertEquals(outcome, "no_candidates");
  assertEquals(reactions, ["cake-where"]);
  assertEquals(seen, []);
});

Deno.test("ignores bot messages and its own tag message", async () => {
  const { outcome, seen } = await run(
    {
      thread: [
        { ts: "1", text: "cake", bot_id: "B1" },
        { ts: "2", text: "cake", user: BOT },
        mention,
      ],
    },
    {},
  );
  assertEquals(outcome, "no_candidates");
  assertEquals(seen, []);
});

Deno.test("stays silent in private channels, DMs and the alert channel", async () => {
  for (const channel_type of ["private", "im", "mpdm"]) {
    const { outcome, reactions } = await run({}, {}, {
      ...tag(),
      channel_type,
    });
    assertEquals(outcome, "skipped_private_source");
    assertEquals(reactions, []);
  }
  const { outcome } = await run({}, {}, {
    ...tag(),
    channel_id: settings.alertChannelId,
  });
  assertEquals(outcome, "skipped_channel");
});

Deno.test("handles each tag once", async () => {
  const stored = new Set([`summon:${CHANNEL}:${mention.ts}`]);
  const { outcome, posted } = await run(
    { thread: [parent, mention], stored },
    { "Salvo cookies": yes70 },
  );
  assertEquals(outcome, "duplicate");
  assertEquals(posted, []);
});

Deno.test("live detection leaves messages that tag Cake Radar to summon", async () => {
  const { client, posted } = fakeClient({});
  const { chat, seen } = fakeChat({});
  const outcome = await detectTreat({
    channel_id: CHANNEL,
    channel_type: "public",
    message_ts: "1700000000.000100",
    text: `Cake at 2.3 <@${BOT}>`,
  }, { client, token: "xoxb-test", settings, chat });
  assertEquals(outcome, "skipped_summon");
  assertEquals(posted, []);
  assertEquals(seen, []);
});

Deno.test("start of today follows Amsterdam time", () => {
  // 2026-07-01 10:30:15 UTC is 12:30:15 in Amsterdam (CEST)
  const now = new Date(Date.UTC(2026, 6, 1, 10, 30, 15));
  assertEquals(
    startOfTodayAmsterdam(now),
    Date.UTC(2026, 5, 30, 22, 0, 0) / 1000,
  );
});
