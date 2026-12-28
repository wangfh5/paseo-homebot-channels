import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const activeTurnBehaviorSchema = z.enum(["steer", "queue", "interrupt"]);
export type ActiveTurnBehavior = z.output<typeof activeTurnBehaviorSchema>;

/** Both platforms' settings for speaking replies; off when unset. */
const voiceShape = {
  voiceReplies: z.boolean().optional(),
  /** `!voice on` and `!voice off`, by conversation (a frame's `thread`); they win over `voiceReplies`. */
  voiceThreads: z.record(z.string(), z.boolean()).optional(),
};

/**
 * One Slack app per bot, keyed by the homebot botId. Stored in this host's plugin settings, which the Paseo apps
 * connected to this host read and write, so the tokens reach those apps too; other hosts never see them.
 */
export const botSlackSchema = z.object({
  enabled: z.boolean().default(true),
  /** How a Slack message behaves while a turn is already running. Stop words always interrupt. */
  activeTurnBehavior: activeTurnBehaviorSchema.default("steer"),
  botToken: z.string().regex(/^xoxb-/),
  appToken: z.string().regex(/^xapp-/),
  teamId: z.string(),
  team: z.string().optional(),
  botUserId: z.string(),
  botName: z.string().optional(),
  /** Parsed from the app token; every event's `api_app_id` must match. */
  appId: z.string(),
  ownerUserId: z.string().regex(/^[UW][A-Z0-9]{2,}$/).optional(),
  /** The owner's DM with the bot, from the "Linked" post. */
  dmChannelId: z.string().regex(/^D[A-Z0-9]+$/).optional(),
  ...voiceShape,
});

export const slackSettings = defineSettings({
  id: "slack",
  scope: "host",
  version: 1,
  schema: z.object({ bots: z.record(z.string(), botSlackSchema).default({}) }),
});

export type SlackSettings = z.output<typeof slackSettings.schema>;
export type BotSlack = z.output<typeof botSlackSchema>;

/**
 * One Feishu app per bot, keyed by the homebot botId; created or chosen by scanning a QR code, so no field is ever typed.
 * Only the server reads and writes these settings: the app secret must not travel in an RPC result to the client.
 */
export const botFeishuSchema = z.object({
  enabled: z.boolean().default(true),
  /** How a Feishu message behaves while a turn is already running. */
  activeTurnBehavior: activeTurnBehaviorSchema.default("steer"),
  appId: z.string(),
  appSecret: z.string(),
  /** Which service the app lives on: feishu.cn or larksuite.com. */
  brand: z.enum(["feishu", "lark"]),
  /** The `open_id` of the person who scanned the code. */
  ownerUserId: z.string(),
  /** The owner's DM with the bot (`chat_id`), from the first message to them. */
  dmChannelId: z.string().optional(),
  ...voiceShape,
});

export const feishuSettings = defineSettings({
  id: "feishu",
  scope: "host",
  version: 1,
  schema: z.object({ bots: z.record(z.string(), botFeishuSchema).default({}) }),
});

export type FeishuSettings = z.output<typeof feishuSettings.schema>;
export type BotFeishu = z.output<typeof botFeishuSchema>;

export const statusSchema = z.object({
  state: z.enum(["off", "connecting", "on", "error"]),
  detail: z.string().optional(),
  warning: z.string().optional(),
});
export type ConnectorStatus = z.output<typeof statusSchema>;

/** The homebot bots live on this host, with their connector state and the latest unclaimed DM. */
export const botsRpc = defineRpc({
  name: "slack.bots",
  input: z.object({}),
  output: z.array(
    z.object({
      botId: z.string(),
      name: z.string(),
      slug: z.string(),
      status: statusSchema,
      claim: z.object({ userId: z.string(), text: z.string() }).nullable(),
    }),
  ),
});

export const verifyRpc = defineRpc({
  name: "slack.verify",
  input: z.object({ botToken: z.string().trim(), appToken: z.string().trim() }),
  output: z.object({
    teamId: z.string(),
    team: z.string(),
    botUserId: z.string(),
    botName: z.string(),
    appId: z.string(),
    missingScopes: z.array(z.string()),
  }),
});

/** Posts "Linked" to the user and returns the DM channel; the client then saves the owner. */
export const linkRpc = defineRpc({
  name: "slack.link",
  input: z.object({ botId: z.string(), userId: z.string().trim().regex(/^[UW][A-Z0-9]{2,}$/) }),
  output: z.object({ dmChannelId: z.string() }),
});

/** The bot's icon.svg, for the "Save icon as PNG" button of both screens. */
export const iconRpc = defineRpc({
  name: "bot.icon",
  input: z.object({ botId: z.string() }),
  output: z.object({ svg: z.string().nullable() }),
});

export const testMessageRpc = defineRpc({
  name: "slack.test-message",
  input: z.object({ botId: z.string() }),
  output: z.object({ ok: z.boolean() }),
});

/** Why replies cannot be spoken on this host, for the "Voice replies" switch; null when they can. */
export const voiceStatusRpc = defineRpc({ name: "voice.status", input: z.object({}), output: z.object({ problem: z.string().nullable() }) });

// --- Feishu

/** The homebot bots live on this host, with their Feishu connection. Never includes the app secret. */
export const feishuBotsRpc = defineRpc({
  name: "feishu.bots",
  input: z.object({}),
  output: z.array(
    z.object({
      botId: z.string(),
      name: z.string(),
      slug: z.string(),
      status: statusSchema,
      /** Null when not connected. */
      settings: botFeishuSchema.pick({ enabled: true, activeTurnBehavior: true, voiceReplies: true, appId: true, brand: true }).nullable(),
      /** A connection being set up; `code` is missing before the QR code arrives and after it was scanned. */
      setup: z.object({ existing: z.boolean(), code: z.object({ url: z.string(), qr: z.string(), expiresInSeconds: z.number() }).optional() }).nullable(),
      error: z.string().optional(),
    }),
  ),
});
export type FeishuBot = z.output<typeof feishuBotsRpc.output>[number];

const botInput = z.object({ botId: z.string() });
const ok = z.object({ ok: z.boolean() });

/** Starts creating the bot's app, or choosing an `existing` one; the QR code, and what became of it, show up in `feishu.bots`. */
export const feishuConnectRpc = defineRpc({ name: "feishu.connect", input: botInput.extend({ existing: z.boolean().default(false) }), output: ok });
export const feishuCancelRpc = defineRpc({ name: "feishu.cancel", input: botInput, output: ok });
export const feishuUpdateRpc = defineRpc({
  name: "feishu.update",
  input: botInput.extend({ enabled: z.boolean().optional(), activeTurnBehavior: activeTurnBehaviorSchema.optional(), voiceReplies: z.boolean().optional() }),
  output: ok,
});
export const feishuDisconnectRpc = defineRpc({ name: "feishu.disconnect", input: botInput, output: ok });
export const feishuTestMessageRpc = defineRpc({ name: "feishu.test-message", input: botInput, output: ok });
