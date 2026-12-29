import type { Client, WSClient } from "@larksuiteoapi/node-sdk";
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { promisify } from "node:util";
import type { BotFeishu, ConnectorStatus } from "../../shared/contract";
import type { IncomingMessage, Mark, Platform } from "../platform";
import { chunk, size } from "../text";
import { FeishuError, call, clientOptions, connectionCount, lark } from "./api";
import { FEISHU, type Resource, cardMarkdown, isPicture, messageText, neutralize, opusDuration, parseEvent, pictureType, resources } from "./text";

const MARKS: Record<Mark, string> = { seen: "Typing", done: "CheckMark", failed: "CrossMark", stopped: "GeneralDoNotDisturb" };

/** A card holds about 30 KB: this many Chinese characters, with room for the JSON around them. */
const MAX_CARD = 9000;

/** In MB. Feishu's documents say 30, but its API answers files above about 26 with "Internal Error". */
const MAX_UPLOAD = 25;
const SPLIT_WARNING = "Another program or computer is connected to this Feishu app too, so each gets only some of your messages. Stop it there, or connect this bot to an app of its own.";
const COUNT_EVERY_MS = 30_000;
/** The group does not support threads. */
const NO_THREADS = 230071;
/** Among others, reading group messages that do not mention the bot: that takes `im:message.group_msg`, which the app does not ask for. */
const NO_PERMISSION = 230027;

type Item = NonNullable<NonNullable<Awaited<ReturnType<Client["im"]["message"]["list"]>>["data"]>["items"]>[number];

/** Where a message goes: a chat, a person's DM, or the thread under a message. */
type Target = { chat: string } | { user: string } | { thread: string };

/** Sends one message of any type; a group without threads gets a normal reply. */
function sendMessage(client: Client, to: Target, msg_type: string, content: object) {
  const data = { msg_type, content: JSON.stringify(content) };
  if ("thread" in to) {
    const reply = (reply_in_thread: boolean) => call<{ chat_id?: string }>(() => client.im.message.reply({ path: { message_id: to.thread }, data: { ...data, reply_in_thread } }));
    return reply(true).catch((error: FeishuError) => {
      if (error.code !== NO_THREADS) throw error;
      return reply(false);
    });
  }
  return call<{ chat_id?: string }>(() =>
    client.im.message.create({ params: { receive_id_type: "chat" in to ? "chat_id" : "open_id" }, data: { ...data, receive_id: "chat" in to ? to.chat : to.user } }),
  );
}

/** Sends one Markdown card, or `markdown` as plain text when Feishu refuses the card. Returns the `chat_id` it went to. */
export async function send(client: Client, to: Target, markdown: string): Promise<string> {
  const sent = await sendMessage(client, to, "interactive", { schema: "2.0", body: { elements: [{ tag: "markdown", content: cardMarkdown(markdown) }] } }).catch((error: FeishuError) => {
    // No answer: the card may have arrived.
    if (error.code === null) throw error;
    console.log("[channels:feishu] card refused, sending plain text:", error.message);
    return sendMessage(client, to, "text", { text: markdown });
  });
  return sent.chat_id!;
}

/** The format Feishu's documents ask for. */
export async function toOpus(mp3: string) {
  const opus = `${mp3}.opus`;
  await promisify(execFile)("ffmpeg", ["-nostdin", "-loglevel", "error", "-y", "-i", mp3, "-c:a", "libopus", "-ac", "1", "-ar", "16000", opus], { timeout: 120_000 });
  return readFile(opus);
}

/** One bot's Feishu app: its long connection and the API calls the shared code needs. */
export class FeishuPlatform implements Platform {
  readonly source = FEISHU.source;
  readonly name = FEISHU.name;
  readonly commandPrefix = FEISHU.commandPrefix;
  private readonly client: Client;
  private socket: WSClient | null = null;
  private failure: string | null = null;
  private self: Promise<string> | null = null;
  private warning: string | undefined;
  private countedAt = 0;

  constructor(
    public cfg: BotFeishu,
    private readonly onMessage: (message: IncomingMessage) => void,
    private readonly onFatal: (detail: string) => void,
  ) {
    this.client = new (lark().Client)(clientOptions(cfg));
  }

  get account() {
    return this.cfg.appId;
  }

  get status(): ConnectorStatus {
    if (this.failure) return { state: "error", detail: this.failure };
    if (!this.socket) return { state: "off" };
    return this.socket.getConnectionStatus().state === "connected" ? { state: "on", warning: this.warning } : { state: "connecting" };
  }

  /**
   * Looks for another program on the same app, at most every 30 s. Only while the card is open, which asks again and
   * again: Feishu limits API calls per month. After this computer slept, its own old connection counts for a minute.
   */
  checkConnections() {
    if (this.status.state !== "on" || Date.now() - this.countedAt < COUNT_EVERY_MS) return;
    this.countedAt = Date.now();
    connectionCount(this.client).then(
      (count) => (this.warning = count > 1 ? SPLIT_WARNING : undefined),
      (error) => console.log("[channels:feishu] connections not counted:", String(error)),
    );
  }

  start() {
    const options = clientOptions(this.cfg);
    this.socket = new (lark().WSClient)({
      ...options,
      handshakeTimeoutMs: 15_000,
      // Seconds to wait for the answer to a ping: a socket that died while the computer slept is replaced.
      wsConfig: { pingTimeout: 10 },
      // The SDK reconnects by itself; this is a refusal, such as a deleted app.
      onError: (error) => {
        const detail = `Feishu refused the connection: ${error.message.replace(/^pullConnectConfig failed: code=(\d+), msg=(.*)$/, "$2 ($1)")}`;
        this.failure = detail;
        this.onFatal(detail);
      },
    });
    const eventDispatcher = new (lark().EventDispatcher)({ logger: options.logger }).register({
      // Returns at once: Feishu sends an event again when it is not acknowledged within 3 seconds.
      "im.message.receive_v1": (event) => {
        const { message_id, message_type, chat_type, chat_id } = event.message;
        const dropped = (why = "") => console.log(`[channels:feishu] dropped message ${message_id} (${message_type}, ${chat_type} ${chat_id})${why}`);
        const receive = (self?: string) => {
          const message = parseEvent(event, (messageId, file, max) => this.download(messageId, file, max), self);
          if (message) this.onMessage(message);
          else dropped();
        };
        if (chat_type === "p2p") receive();
        else void this.openId().then(receive).catch((error: Error) => dropped(`: ${error.message}`));
      },
    });
    void this.socket.start({ eventDispatcher });
  }

  stop() {
    // An open socket would keep the plugin process from ending.
    this.socket?.close({ force: true });
    this.socket = null;
  }

  /** The bot's own `open_id`, which tells its mentions; asked for once. */
  private openId() {
    this.self ??= call(async () => {
      const { code, msg, bot } = await this.client.request<{ code?: number; msg?: string; bot?: { open_id: string } }>({ method: "GET", url: "/open-apis/bot/v3/info" });
      return { code, msg, data: bot };
    }).then((bot) => bot.open_id);
    this.self.catch(() => (this.self = null));
    return this.self;
  }

  async post(channel: string, markdown: string, threadId?: string) {
    for (const part of chunk(neutralize(markdown), MAX_CARD)) await send(this.client, threadId ? { thread: threadId } : { chat: channel }, part);
  }

  /** Uploads before posting the comment, so that a refused file leaves nothing behind. */
  async upload(channel: string, path: string, threadId?: string, comment?: string) {
    const name = basename(path);
    const picture = isPicture(path);
    const limit = picture ? 10 : MAX_UPLOAD;
    const info = await stat(path);
    if (!info.isFile() || !info.size) throw new Error(`${path} is not a regular file with content`);
    if (info.size > limit * 1024 * 1024) throw new Error(`${name} is ${size(info.size)}; Feishu takes ${picture ? "pictures" : "files"} of at most ${limit} MB`);
    const bytes = await readFile(path);
    // "stream" takes any file; `sendVoice` sends speech.
    const key = await this.store(picture ? "images" : "files", picture ? { image_type: "message", image: bytes } : { file_type: "stream", file_name: name, file: bytes });
    if (comment) await this.post(channel, comment, threadId);
    await sendMessage(this.client, threadId ? { thread: threadId } : { chat: channel }, picture ? "image" : "file", key);
  }

  private store(kind: "images" | "files", data: object) {
    return call(() =>
      this.client.request<{ code?: number; msg?: string; data?: { image_key?: string; file_key?: string } }>({
        method: "POST",
        url: `/open-apis/im/v1/${kind}`,
        headers: { "Content-Type": "multipart/form-data" },
        data,
        timeout: 300_000,
      }),
    );
  }

  /** A native voice message, which takes Opus; the MP3 as a file when `ffmpeg` is missing or fails. */
  async sendVoice(channel: string, path: string, threadId?: string) {
    const opus = await toOpus(path).catch((error: Error) => console.log("[channels:feishu] no voice message, sending the MP3 as a file:", error.message.split("\n")[0]));
    if (!opus) return this.upload(channel, path, threadId);
    const key = await this.store("files", { file_type: "opus", file_name: "voice-reply.opus", duration: opusDuration(opus), file: opus });
    await sendMessage(this.client, threadId ? { thread: threadId } : { chat: channel }, "audio", key);
  }

  private async download(messageId: string, { key, type, name }: Resource, max: number) {
    const { data: bytes, headers } = await call(async () => {
      const res = await this.client.request<{ data: Buffer; headers: Record<string, string> }>({
        method: "GET",
        url: `/open-apis/im/v1/messages/${messageId}/resources/${key}`,
        params: { type },
        responseType: "arraybuffer",
        maxContentLength: max,
        timeout: 120_000,
        // The SDK's own switch: the headers too, not only the content.
        ...{ $return_headers: true },
      });
      return { code: 0, data: res };
    });
    const mimetype = pictureType(bytes) ?? headers["content-type"]?.split(";")[0];
    const format = type === "image" && /^image\/(\w+)/.exec(mimetype ?? "")?.[1];
    return { bytes, mimetype, name: format ? `${name}.${format.replace("jpeg", "jpg")}` : name };
  }

  async mark(_channel: string, id: string, mark: Mark) {
    const { messageReaction } = this.client.im;
    const add = (emoji_type: string) => call(() => messageReaction.create({ path: { message_id: id }, data: { reaction_type: { emoji_type } } }));
    if (mark !== "seen") {
      // Removing takes the reaction's ID, which adding the same one again returns.
      await add(MARKS.seen)
        .then((seen) => call(() => messageReaction.delete({ path: { message_id: id, reaction_id: seen.reaction_id! } })))
        .catch(() => {});
    }
    await add(MARKS[mark]);
  }

  async earlier(_channel: string, rootId: string, beforeId: string) {
    const root = await this.get(rootId);
    const thread = root?.thread_id;
    if (!thread) return [];
    const items: Item[] = [];
    let page_token: string | undefined;
    // At most 1,000 messages, as on Slack.
    for (let page = 0; page < 20; page++) {
      const res = await call(() =>
        this.client.im.message.list({
          params: { container_id_type: "thread", container_id: thread, sort_type: "ByCreateTimeAsc", page_size: 50, page_token, card_msg_content_type: "user_card_content" },
        }),
      ).catch((error: FeishuError) => {
        // In a group: only the thread's first message can be read.
        if (error.code !== NO_PERMISSION) throw error;
        return { items: [root], has_more: false, page_token: undefined };
      });
      for (const item of res.items ?? []) {
        if (item.message_id === beforeId) return items.map((m) => this.read(m));
        items.push(item);
      }
      page_token = res.has_more ? res.page_token : undefined;
      if (!page_token) break;
    }
    return items.map((m) => this.read(m));
  }

  async quoted(id: string) {
    const item = await this.get(id);
    if (!item) throw new Error("no such message");
    return this.read(item);
  }

  async channelName(channel: string) {
    const chat = await call(() => this.client.im.chat.get({ path: { chat_id: channel } })).catch(() => null);
    return chat?.name || channel;
  }

  /** Any refusal: Feishu has many codes for a group (unknown ID, bot not in it, muted), and its message says which. */
  cannotPostHint(error: unknown) {
    if (!(error instanceof FeishuError) || error.code === null) return null;
    return `add the bot to that group, or check the group ID (${error.message})`;
  }

  /** `user_card_content`: the bot's own replies are cards, and only this returns their Markdown. */
  private async get(id: string): Promise<Item | undefined> {
    return (await call(() => this.client.im.message.get({ path: { message_id: id }, params: { card_msg_content_type: "user_card_content" } }))).items?.[0];
  }

  /** `from`: this bot ("bot"), the owner, another app, or a person's `open_id`. */
  private read({ message_id, create_time, sender, msg_type, body, mentions }: Item) {
    const id = sender?.id ?? "someone";
    const from = id === this.cfg.appId ? "bot" : id === this.cfg.ownerUserId ? "owner" : sender?.sender_type === "app" ? `app ${id}` : id;
    const type = msg_type ?? "";
    const content = body?.content ?? "";
    const files = resources(type, content).map((file) => ({ name: file.name, download: (max: number) => this.download(message_id!, file, max) }));
    return { from, text: messageText(type, content, mentions), ts: String(Number(create_time) / 1000), files };
  }
}
