import type { ActiveTurnBehavior, ConnectorStatus } from "../shared/contract";

// What routing and replies need from a chat platform. One Platform is one bot's connection to it.

export interface PlatformName {
  /** In frames, labels, message ids and the inbox folder. Stored in existing chats: never change it. */
  readonly source: string;
  /** In titles and messages to the owner. */
  readonly name: string;
}

/** The settings the shared code reads; each platform's own settings add its credentials. */
export interface ConnectionSettings {
  teamId: string;
  activeTurnBehavior: ActiveTurnBehavior;
  ownerUserId?: string | undefined;
  dmChannelId?: string | undefined;
}

/** A message a person wrote; the platform has already dropped everything else (bots, edits, other events). */
export interface IncomingMessage {
  channel: string;
  dm: boolean;
  user: string;
  /** The message's id in its channel, and the time it was sent, in seconds. */
  ts: string;
  /** The root of the thread it was sent in. */
  threadTs?: string | undefined;
  /** Plain text, without the mention of this bot. */
  text: string;
  mentioned: boolean;
  /** In a thread under this bot's own post. */
  underBotPost: boolean;
  files: IncomingFile[];
}

export interface IncomingFile {
  name?: string | undefined;
  mimetype?: string | undefined;
  size?: number | undefined;
  /** Its content, at most `max` bytes; missing when the platform gave no way to fetch it. */
  download?: ((max: number) => Promise<Buffer>) | undefined;
}

export type Mark = "seen" | "done" | "failed" | "stopped";

export interface Platform extends PlatformName {
  /** Replaced in place when only the owner fields change; see `sync`. */
  cfg: ConnectionSettings;
  readonly status: ConnectorStatus;
  start(): void;
  stop(): void;
  /** Posts Markdown, top-level or in a thread. */
  post(channel: string, markdown: string, threadTs?: string): Promise<unknown>;
  /** Posts to a user directly and returns the DM's channel. */
  openDm(userId: string, markdown: string): Promise<string>;
  /** Sets a message's status reaction; the final marks replace "seen". */
  mark(channel: string, ts: string, mark: Mark): Promise<void>;
  /** The messages of a thread before `beforeTs`, oldest first. `from`: "owner", "bot" (this one), or who else. */
  earlier(channel: string, rootTs: string, beforeTs: string): Promise<{ from: string; text: string }[]>;
  /** A channel's name for titles; its ID when the platform will not say. */
  channelName(channel: string): Promise<string>;
  upload(channel: string, path: string, threadTs?: string, comment?: string): Promise<void>;
  /** Where a schedule prompt sends the run's reply: a channel, "dm" (the default) or "none". */
  scheduleTarget(prompt: string): string;
  /** When `error` means the bot cannot post in that channel: what the owner can do about it. Else null. */
  cannotPostHint(error: unknown): string | null;
}
