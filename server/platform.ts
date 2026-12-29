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
  activeTurnBehavior: ActiveTurnBehavior;
  ownerUserId?: string | undefined;
  dmChannelId?: string | undefined;
  /** See `voiceOn`. */
  voiceReplies?: boolean | undefined;
  voiceThreads?: Record<string, boolean> | undefined;
}

/** A message a person wrote; the platform has already dropped everything else (bots, edits, other events). */
export interface IncomingMessage {
  channel: string;
  dm: boolean;
  user: string;
  /** The message's ID in its channel. */
  id: string;
  /** The time it was sent, in seconds. On Slack that is also its ID. */
  ts: string;
  /** The ID of the root of the thread it was sent in. */
  threadId?: string | undefined;
  /** The ID of the message it quotes, when quoting does not make a thread. */
  quoteId?: string | undefined;
  /** Plain text, without the mention of this bot. */
  text: string;
  mentioned: boolean;
  /** In a thread under this bot's own post. */
  underBotPost: boolean;
  files: IncomingFile[];
  /** Nothing in it can reach the chat, such as a sticker: the owner is told so. */
  unsupported?: boolean | undefined;
}

/** `from`: "owner", "bot" (this one), or who else. */
export interface EarlierMessage {
  from: string;
  text: string;
  /** As in `IncomingMessage`; missing when the platform does not bring earlier files. */
  ts?: string | undefined;
  files?: IncomingFile[] | undefined;
}

export interface IncomingFile {
  name?: string | undefined;
  mimetype?: string | undefined;
  size?: number | undefined;
  /** Its content, at most `max` bytes; missing when the platform gave no way to fetch it. */
  download?: ((max: number) => Promise<Download>) | undefined;
}

/** `name` and `mimetype` when only the download tells them. */
export interface Download {
  bytes: Buffer;
  name?: string | undefined;
  mimetype?: string | undefined;
}

export type Mark = "seen" | "done" | "failed" | "stopped";

/** One bot's connection to a platform, which chats are routed through. */
export interface Platform extends PlatformName {
  /** Replaced in place when only the owner fields change; see `sync`. */
  cfg: ConnectionSettings;
  /** Slack's team or Feishu's app: part of the keys that bind chats to conversations. */
  readonly account: string;
  /** How messages to the owner write the session commands; both "!" and "/" are understood everywhere. */
  readonly commandPrefix: "!" | "/";
  readonly status: ConnectorStatus;
  start(): void;
  stop(): void;
  /** Posts Markdown, top-level or in a thread. */
  post(channel: string, markdown: string, threadId?: string): Promise<unknown>;
  /** Sends a local file, with a comment. */
  upload(channel: string, path: string, threadId?: string, comment?: string): Promise<void>;
  /** Sends an MP3 as a voice message, or as a file where that is not possible. */
  sendVoice(channel: string, path: string, threadId?: string): Promise<void>;
  /** Sets a message's status reaction; the final marks replace "seen". */
  mark(channel: string, id: string, mark: Mark): Promise<void>;
  /** The messages of a thread before `beforeId`, oldest first. */
  earlier(channel: string, rootId: string, beforeId: string): Promise<EarlierMessage[]>;
  /** The message with that `quoteId`. */
  quoted?(id: string): Promise<EarlierMessage>;
  /** A channel's name for titles; its ID when the platform will not say. */
  channelName(channel: string): Promise<string>;
  /** When `error` means the bot cannot post in that channel: what the owner can do about it. Else null. */
  cannotPostHint(error: unknown): string | null;
}
