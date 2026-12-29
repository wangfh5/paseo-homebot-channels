import type { Download, IncomingFile, IncomingMessage } from "../platform";

// Feishu's message formats, in and out. Only type imports from other files, so `node --test` loads it.

export const FEISHU = { source: "feishu", name: "Feishu", commandPrefix: "/" } as const;

interface Mention {
  /** `@_user_1`: how the text refers to them. */
  key: string;
  name: string;
  /** Their `open_id`: an event wraps it, a message read by ID does not. */
  id?: string | { open_id?: string };
}
const openId = ({ id }: Mention) => (typeof id === "string" ? id : id?.open_id);

/** What each part of a message that is not text shows as, by message type or rich-text tag. */
const PLACEHOLDERS: Record<string, string> = { img: "[image]", interactive: "[card]", media: "[video]", merge_forward: "[forwarded messages]" };
const placeholder = (type: string) => PLACEHOLDERS[type] ?? `[${type.replaceAll("_", " ")}]`;

/** One element of a rich-text (`post`) message. `md` is Markdown as the sender typed it. `at` writes a mention. */
function postElement(e: { tag: string; text?: string; href?: string; user_id?: string; user_name?: string; emoji_type?: string }, at: (id?: string, name?: string) => string) {
  switch (e.tag) {
    case "text":
      return e.text ?? "";
    case "md":
      return (e.text ?? "").replace(/<at user_id="([^"]*)"[^>]*>(.*?)<\/at>/g, (_, id: string, name: string) => at(id, name)).replace(/!\[[^\]]*\]\([^)]*\)/g, "[image]");
    case "a":
      return e.text && e.text !== e.href ? `${e.text} (${e.href})` : (e.href ?? "");
    case "at":
      return at(e.user_id, e.user_name);
    case "emotion":
      return `:${e.emoji_type}:`;
    case "code_block":
      return `\`\`\`\n${(e.text ?? "").trimEnd()}\n\`\`\``;
    case "hr":
      return "---";
    default:
      return placeholder(e.tag);
  }
}

/** What is attached below a rich-text message: Feishu lists it beside the text, in `files`. */
const attached = (body: { files?: { file_key: string; file_name: string; is_folder?: boolean }[] }) => (body.files ?? []).map((f) => ({ ...f, tag: f.is_folder ? "folder" : "file" }));

/** Every `content` in a card's JSON, in order: for the bot's own cards, their Markdown. */
function cardTexts(node: unknown): string[] {
  if (!node || typeof node !== "object") return [];
  return Object.entries(node).flatMap(([key, value]) => (key === "content" && typeof value === "string" ? [value] : cardTexts(value)));
}

/** A message as plain text, without mentions of `self`. Files and other types Feishu has show as a placeholder such as `[image]`. */
export function messageText(type: string, content: string, mentions: Mention[] = [], self?: string): string {
  let body;
  try {
    body = JSON.parse(content);
  } catch {
    // A recalled message's content is a plain sentence that says so.
    return content;
  }
  const at = (id?: string, name?: string) => {
    const mention = mentions.find((m) => m.key === id || openId(m) === id);
    return self && (id === self || (mention && openId(mention) === self)) ? "" : `@${mention?.name || name || id}`;
  };
  const named = (text: string) => mentions.reduce((t, m) => t.replaceAll(new RegExp(`${m.key}(?!\\d)`, "g"), () => at(m.key)), text);
  if (type === "text") return named(body.text ?? "").trim();
  if (type === "post") {
    // `content_v2` keeps lists and quotes that `content` flattens.
    const lines: Parameters<typeof postElement>[0][][] = body.content_v2 ?? body.content ?? [];
    return named([body.title, ...lines.map((line) => line.map((e) => postElement(e, at)).join("")), ...attached(body).map((f) => `[${f.tag}: ${f.file_name}]`)].filter(Boolean).join("\n")).trim();
  }
  if (type === "interactive") return cardTexts(body).join("\n").trim() || placeholder(type);
  return body.file_name ? `[${type}: ${body.file_name}]` : placeholder(type);
}

/** A file in a message: its key, and the `type` the download API wants for it. */
export interface Resource {
  key: string;
  type: "image" | "file";
  /** Without an ending when only the download tells the picture's format. */
  name: string;
}

/** The pictures and files in a message, in order. Stickers, folders and forwarded messages cannot be downloaded. */
export function resources(type: string, content: string): Resource[] {
  if (!["image", "file", "audio", "media", "post"].includes(type)) return [];
  let body;
  try {
    body = JSON.parse(content);
  } catch {
    // Recalled, as in `messageText`.
    return [];
  }
  const elements = type === "post" ? [...(body.content_v2 ?? body.content ?? []).flat(), ...attached(body).filter((f) => f.tag === "file")] : [{ ...body, tag: type }];
  const found: Resource[] = [];
  const picture = (key: string) => found.push({ key, type: "image", name: `image-${found.length + 1}` });
  for (const e of elements) {
    if (e.tag === "md") for (const m of (e.text ?? "").matchAll(/!\[[^\]]*\]\((img_[^)\s]+)[^)]*\)/g)) picture(m[1]);
    else if (e.file_key) found.push({ key: e.file_key, type: "file", name: e.file_name || (e.tag === "audio" ? "audio.opus" : `video-${found.length + 1}.mp4`) });
    else if (e.image_key) picture(e.image_key);
  }
  return found;
}

/** A picture's type by its first bytes, for the types a model reads: Feishu serves a picture sent as a file as plain bytes. */
export function pictureType(bytes: Buffer) {
  const start = bytes.toString("latin1", 0, 12);
  if (start.startsWith("\x89PNG")) return "image/png";
  if (start.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (start.startsWith("GIF8")) return "image/gif";
  return /^RIFF[^]{4}WEBP/.test(start) ? "image/webp" : undefined;
}

/** What Feishu shows as a picture when sent as one. */
export const isPicture = (path: string) => /\.(png|jpe?g|gif|webp|bmp|ico|tiff?|heic)$/i.test(path);

/** `im.message.receive_v1`, as far as it is read. */
export interface MessageEvent {
  sender: { sender_type: string; sender_id?: { open_id?: string } };
  message: {
    message_id: string;
    root_id?: string;
    parent_id?: string;
    thread_id?: string;
    /** Milliseconds. */
    create_time: string;
    chat_id: string;
    chat_type: string;
    message_type: string;
    content: string;
    mentions?: Mention[];
  };
}

/** A person's direct message to the bot, or a group message that mentions it (`self`, its `open_id`); null for anything else. */
export function parseEvent(
  { sender, message: m }: MessageEvent,
  download: (messageId: string, file: Resource, max: number) => Promise<Download>,
  self?: string,
): IncomingMessage | null {
  const user = sender.sender_id?.open_id;
  const dm = m.chat_type === "p2p";
  const mentioned = !dm && !!self && !!m.mentions?.some((mention) => openId(mention) === self);
  if (!(dm || mentioned) || sender.sender_type !== "user" || !user) return null;
  const text = messageText(m.message_type, m.content, m.mentions, self);
  const files = resources(m.message_type, m.content).map((file): IncomingFile => ({ name: file.name, download: (max) => download(m.message_id, file, max) }));
  // A mention alone is fine: it may be about the message it replies to.
  const empty = !(mentioned && !text) && !text.replace(/\[(image|video)\]/g, "").trim();
  return {
    channel: m.chat_id,
    dm,
    user,
    id: m.message_id,
    ts: String(Number(m.create_time) / 1000),
    // A quote reply has a root and a parent too: only `thread_id` tells a thread.
    threadId: m.thread_id ? (m.root_id ?? m.message_id) : undefined,
    quoteId: m.thread_id ? undefined : m.parent_id,
    text,
    mentioned,
    underBotPost: false,
    files,
    unsupported: !files.length && (!(m.message_type === "text" || m.message_type === "post") || empty),
  };
}

/**
 * Where a scheduled run's reply goes: the line `Feishu: oc_… | dm | none` in the schedule prompt, or null without one.
 * A frame's whole `thread` (`oc_…:`, `oc_…:om_…`) counts as its chat: agents copy it.
 */
export const feishuTarget = (prompt: string) => /^Feishu:[ \t]*(oc_[a-z0-9]+|dm|none)(?::\S*)?[ \t]*$/im.exec(prompt)?.[1]?.toLowerCase() ?? null;

/** Feishu refuses a card with more tables than this. */
const MAX_TABLES = 5;
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

/**
 * Markdown that a card accepts: Feishu refuses the whole card for a sixth table (shown as a code block instead) or a
 * picture that was not uploaded to it (shown as a link).
 */
export function cardMarkdown(markdown: string) {
  const lines = markdown.split("\n");
  const out: string[] = [];
  let fence = "";
  let tables = 0;
  let inExtraTable = false;
  lines.forEach((line, i) => {
    if (inExtraTable && !line.trim()) {
      out.push("```");
      inExtraTable = false;
    }
    const ticks = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (ticks && !inExtraTable && (!fence || ticks.startsWith(fence))) {
      fence = fence ? "" : ticks;
      return out.push(line);
    }
    if (fence || inExtraTable) return out.push(line);
    const rule = lines[i + 1] ?? "";
    if (line.includes("|") && rule.includes("|") && TABLE_RULE.test(rule) && ++tables > MAX_TABLES) {
      out.push("```", line);
      inExtraTable = true;
      return;
    }
    out.push(line.replace(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (_, alt: string, url: string) => `[${alt || "image"}](${url})`));
  });
  if (inExtraTable) out.push("```");
  return out.join("\n");
}

/** `<at id=all>` would ping people, and an unknown ID makes Feishu refuse the message; a zero-width space after `<` defuses both. */
export const neutralize = (text: string) => text.replace(/<(?=(at|person)\b)/gi, "<\u200b");

/** An Ogg Opus file's length in ms: its last page holds the number of samples so far, always at 48 kHz. */
export const opusDuration = (bytes: Buffer) => Math.round(Number(bytes.readBigUInt64LE(bytes.lastIndexOf("OggS") + 6)) / 48);
