import type { IncomingMessage } from "../platform";

// Feishu's message formats, in and out. Only type imports from other files, so `node --test` loads it.

export const FEISHU = { source: "feishu", name: "Feishu" } as const;

interface Mention {
  /** `@_user_1`: how the text refers to them. */
  key: string;
  name: string;
}

/** What each part of a message that is not text shows as, by message type or rich-text tag. */
const PLACEHOLDERS: Record<string, string> = { img: "[image]", interactive: "[card]", media: "[video]", merge_forward: "[forwarded messages]" };
const placeholder = (type: string) => PLACEHOLDERS[type] ?? `[${type.replaceAll("_", " ")}]`;

/** One element of a rich-text (`post`) message. `md` is Markdown as the sender typed it. */
function postElement(e: { tag: string; text?: string; href?: string; user_id?: string; user_name?: string; emoji_type?: string }) {
  switch (e.tag) {
    case "text":
      return e.text ?? "";
    case "md":
      return (e.text ?? "").replace(/<at [^>]*>(.*?)<\/at>/g, "@$1").replace(/!\[[^\]]*\]\([^)]*\)/g, "[image]");
    case "a":
      return e.text && e.text !== e.href ? `${e.text} (${e.href})` : (e.href ?? "");
    case "at":
      return `@${e.user_name || e.user_id}`;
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

/** Every `content` in a card's JSON, in order: for the bot's own cards, their Markdown. */
function cardTexts(node: unknown): string[] {
  if (!node || typeof node !== "object") return [];
  return Object.entries(node).flatMap(([key, value]) => (key === "content" && typeof value === "string" ? [value] : cardTexts(value)));
}

/** A message as plain text. Files and other types Feishu has show as a placeholder such as `[image]`. */
export function messageText(type: string, content: string, mentions: Mention[] = []): string {
  let body;
  try {
    body = JSON.parse(content);
  } catch {
    // A recalled message's content is a plain sentence that says so.
    return content;
  }
  const named = (text: string) => mentions.reduce((t, m) => t.replaceAll(new RegExp(`${m.key}(?!\\d)`, "g"), () => `@${m.name}`), text);
  if (type === "text") return named(body.text ?? "").trim();
  if (type === "post") {
    // `content_v2` keeps lists and quotes that `content` flattens.
    const lines: Parameters<typeof postElement>[0][][] = body.content_v2 ?? body.content ?? [];
    return named([body.title, ...lines.map((line) => line.map(postElement).join(""))].filter(Boolean).join("\n")).trim();
  }
  if (type === "interactive") return cardTexts(body).join("\n").trim() || placeholder(type);
  return body.file_name ? `[${type}: ${body.file_name}]` : placeholder(type);
}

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

/** A person's direct message to the bot; null for anything else. */
export function parseEvent({ sender, message: m }: MessageEvent): IncomingMessage | null {
  const user = sender.sender_id?.open_id;
  if (m.chat_type !== "p2p" || sender.sender_type !== "user" || !user) return null;
  const text = messageText(m.message_type, m.content, m.mentions);
  return {
    channel: m.chat_id,
    dm: true,
    user,
    id: m.message_id,
    ts: String(Number(m.create_time) / 1000),
    // A quote reply has a root and a parent too: only `thread_id` tells a thread.
    threadId: m.thread_id ? (m.root_id ?? m.message_id) : undefined,
    quoteId: m.thread_id ? undefined : m.parent_id,
    text,
    mentioned: false,
    underBotPost: false,
    files: [],
    unsupported: !(m.message_type === "text" || m.message_type === "post") || !text.replace(/\[(image|video)\]/g, "").trim(),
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
