import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const activeTurnBehaviorSchema = z.enum(["steer", "queue", "interrupt"]);
export type ActiveTurnBehavior = z.output<typeof activeTurnBehaviorSchema>;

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
});

export const slackSettings = defineSettings({
  id: "slack",
  scope: "host",
  version: 1,
  schema: z.object({ bots: z.record(z.string(), botSlackSchema).default({}) }),
});

export type SlackSettings = z.output<typeof slackSettings.schema>;
export type BotSlack = z.output<typeof botSlackSchema>;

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

/** The bot's icon.svg, for the "Save PNG" button (Slack app icons must be PNG or JPG). */
export const iconRpc = defineRpc({
  name: "slack.icon",
  input: z.object({ botId: z.string() }),
  output: z.object({ svg: z.string().nullable() }),
});

export const testMessageRpc = defineRpc({
  name: "slack.test-message",
  input: z.object({ botId: z.string() }),
  output: z.object({ ok: z.boolean() }),
});
