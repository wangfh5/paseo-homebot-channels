import type { BotSlack } from "../../shared/contract";
import type { IncomingMessage, Mark, Platform } from "../platform";
import { SlackError, channelName, download, finish, post, react, replies, upload } from "./api";
import { SlackSocket } from "./socket";
import { SLACK, normalize } from "./text";

type SlackEvent = Partial<Record<"type" | "subtype" | "channel" | "channel_type" | "user" | "text" | "ts" | "thread_ts" | "parent_user_id" | "bot_id" | "app_id" | "client_msg_id", string>> & {
  files?: { name?: string; mimetype?: string; size?: number; url_private_download?: string }[];
};

/** One bot's Slack app: its Socket Mode connection and the Web API calls the shared code needs. */
export class SlackPlatform implements Platform {
  readonly source = SLACK.source;
  readonly name = SLACK.name;
  readonly commandPrefix = SLACK.commandPrefix;
  private readonly socket: SlackSocket;

  constructor(
    public cfg: BotSlack,
    onMessage: (message: IncomingMessage) => void,
    onFatal: (detail: string) => void,
  ) {
    this.socket = new SlackSocket(
      cfg.appToken,
      (payload) => {
        const message = this.parse(payload);
        if (message) onMessage(message);
      },
      onFatal,
    );
  }

  get account() {
    return this.cfg.teamId;
  }

  get status() {
    return this.socket.status;
  }

  start() {
    this.socket.start();
  }

  stop() {
    this.socket.stop();
  }

  /** Only messages people wrote, to this app: no bot posts, edits or other events. */
  private parse(payload: Record<string, unknown>): IncomingMessage | null {
    const { appId, botUserId, botToken } = this.cfg;
    const e = payload.event as SlackEvent | undefined;
    if (payload.api_app_id !== appId || e?.type !== "message") return null;
    if (e.bot_id || e.user === botUserId || (e.app_id && !e.client_msg_id)) return null;
    if (e.subtype && e.subtype !== "file_share" && e.subtype !== "thread_broadcast") return null;
    if (!e.user || !e.ts || !e.channel || !["im", "channel", "group"].includes(e.channel_type ?? "")) return null;
    return {
      channel: e.channel,
      dm: e.channel_type === "im",
      user: e.user,
      id: e.ts,
      ts: e.ts,
      threadId: e.thread_ts,
      text: normalize(e.text ?? "", botUserId),
      mentioned: (e.text ?? "").includes(`<@${botUserId}>`),
      underBotPost: e.parent_user_id === botUserId,
      files: (e.files ?? []).map(({ name, mimetype, size, url_private_download: url }) => ({
        name,
        mimetype,
        size,
        download: url ? async (max) => ({ bytes: await download(botToken, url, max) }) : undefined,
      })),
    };
  }

  post(channel: string, markdown: string, threadTs?: string) {
    return post(this.cfg.botToken, channel, markdown, threadTs);
  }

  /** For "That's me": posts to a user directly and returns the DM's channel. */
  async openDm(userId: string, markdown: string) {
    const channel = await this.post(userId, markdown);
    if (!channel.startsWith("D")) throw new Error(`Slack opened ${channel}, not a DM`);
    return channel;
  }

  mark(channel: string, ts: string, mark: Mark) {
    const { botToken } = this.cfg;
    return mark === "seen" ? react(botToken, channel, ts, mark) : finish(botToken, channel, ts, mark);
  }

  /** `from`: this bot ("bot"), the owner, another app, or a member ID. */
  async earlier(channel: string, rootTs: string, beforeTs: string) {
    const { botToken, botUserId, ownerUserId } = this.cfg;
    const messages = (await replies(botToken, channel, rootTs)).filter((m) => Number(m.ts) < Number(beforeTs));
    return messages.map((m) => ({
      from: m.user === botUserId ? "bot" : m.bot_id ? `app ${m.bot_id}` : m.user === ownerUserId ? "owner" : (m.user ?? "someone"),
      text: [normalize(m.text ?? "", botUserId), ...(m.files ?? []).map((f) => `[file: ${f.name ?? "unnamed"}]`)].filter(Boolean).join(" "),
    }));
  }

  channelName(channel: string) {
    return channelName(this.cfg.botToken, channel);
  }

  async upload(channel: string, path: string, threadTs?: string, comment?: string) {
    if (channel.startsWith("#")) throw new Error("Use the channel ID (C…) to post files.");
    return upload(this.cfg.botToken, channel, path, threadTs, comment);
  }

  /** Slack plays an MP3 in place; apps cannot send its own kind of voice clip. */
  sendVoice(channel: string, path: string, threadTs?: string) {
    return this.upload(channel, path, threadTs);
  }

  cannotPostHint(error: unknown) {
    if (!(error instanceof SlackError && /not_in_channel|channel_not_found|is_archived/.test(error.code))) return null;
    return `run /invite @${this.cfg.botName || "the bot"} there, or use the channel ID`;
  }
}
