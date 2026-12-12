import type { PluginHookAgent, PluginNotifications } from "@getpaseo/plugin/server";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BotSlack, ConnectorStatus, SlackSettings } from "../shared/contract";
import { type LiveBot, createSideChat, homebotOf, liveBots, setDelivered, sideChatFor } from "./bots";
import { type PaseoApi, currentHandle } from "./handle";
import { type SlackMessage, channelName, download, finish, post, react, replies } from "./slack/api";
import { SlackSocket } from "./slack/socket";
import { type SessionCommand, lateness, normalize, resolveActiveTurnBehavior, safeName, sessionCommand, sideTitle, size, threadHistory, uuidv5, wrap } from "./text";

// Which connectors run, the owner gate, and routing: top-level DMs go to their own [Slack] DM chat (never the main
// chat), each thread (in the DM or a channel) to its own side chat.

export interface Running {
  bot: LiveBot;
  cfg: BotSlack;
  /** Restart the socket only when these change; the owner fields update in place. */
  cfgKey: string;
  socket: SlackSocket;
  /** The latest DM while no owner is set, for "That's me". */
  claim: { userId: string; text: string } | null;
}

let settings: SlackSettings | null = null;
let notifications: PluginNotifications | null = null;
const running = new Map<string, Running>();

export const log = (...args: unknown[]) => console.log("[channels]", ...args);

export function setNotifications(n: PluginNotifications) {
  notifications = n;
}

const lastNotified = new Map<string, number>();
/** At most one Paseo notification per bot and subject per hour (the SDK key dedupes for 60 s only). */
export function notifyOnce(botId: string, subject: string, body: string) {
  const key = `${botId}:${subject}`;
  if (Date.now() - (lastNotified.get(key) ?? 0) < 3_600_000) return;
  lastNotified.set(key, Date.now());
  notifications?.send({ title: "Slack", body: body.slice(0, 200) }).catch((error) => log("notify failed:", String(error)));
}

export function setSettings(next: SlackSettings | null) {
  settings = next;
  void sync();
}

export const anyConfigured = () => Object.values(settings?.bots ?? {}).some((b) => b.enabled);

const keyOf = (cfg: BotSlack) => JSON.stringify([cfg.enabled, cfg.botToken, cfg.appToken, cfg.appId, cfg.botUserId]);

/**
 * A connector runs for a bot with enabled Slack settings whose workspace is live on this daemon: tokens are
 * pasted per host and a retired or moved bot keeps nothing open. Runs on settings and workspace changes.
 */
export function sync() {
  inOrder("sync", async () => {
    const paseo = currentHandle();
    if (!paseo) return;
    const bots = settings?.bots ?? {};
    const live = new Map((await liveBots(paseo)).map((b) => [b.botId, b]));
    for (const [botId, run] of running) {
      const cfg = bots[botId];
      if (!cfg?.enabled || !live.has(botId) || keyOf(cfg) !== run.cfgKey) {
        run.socket.stop();
        running.delete(botId);
        log(`stopped Slack for ${botId}`);
      } else {
        run.cfg = cfg;
        run.bot = live.get(botId)!;
      }
    }
    for (const [botId, bot] of live) {
      const cfg = bots[botId];
      if (!cfg?.enabled || running.has(botId)) continue;
      const run = { bot, cfg, cfgKey: keyOf(cfg), claim: null } as Running;
      run.socket = new SlackSocket(
        cfg.appToken,
        (payload) => inbound(run, payload),
        (detail) => notifyOnce(botId, "fatal", `${bot.name}: ${detail}`),
      );
      running.set(botId, run);
      run.socket.start();
      log(`started Slack for ${botId}`);
    }
  });
}

export function stopAll() {
  for (const run of running.values()) run.socket.stop();
  running.clear();
}

export async function botList(paseo: PaseoApi) {
  return (await liveBots(paseo)).map((b) => {
    const run = running.get(b.botId);
    const status: ConnectorStatus = run?.socket.status ?? { state: "off" };
    return { botId: b.botId, name: b.name, slug: b.slug, status, claim: run?.claim ?? null };
  });
}

/** Slack is set up and on for this bot on this host: its chats get the Slack note. */
export const isConfigured = (botId: string) => !!settings?.bots[botId]?.enabled;

function mustRun(botId: string) {
  const run = running.get(botId);
  if (!run) throw new Error("Slack is not connected for this bot on this host");
  return run;
}

/** "That's me": posts to the user, which opens the DM, and returns its channel for the settings. */
export async function link(botId: string, userId: string) {
  const run = mustRun(botId);
  const dmChannelId = await post(run.cfg.botToken, userId, `Linked. DM me anytime; I answer from a "[Slack] DM" chat in ${run.bot.name}'s workspace in Paseo, and a thread gets a chat of its own. Send !new to start over, !compact to shrink a long chat, stop to end a reply.`);
  if (!dmChannelId.startsWith("D")) throw new Error(`Slack opened ${dmChannelId}, not a DM`);
  run.claim = null;
  return { dmChannelId };
}

export async function testMessage(botId: string) {
  const run = mustRun(botId);
  if (!run.cfg.dmChannelId) throw new Error("No owner linked yet");
  await post(run.cfg.botToken, run.cfg.dmChannelId, `Test message from ${run.bot.name} on Paseo.`);
  return { ok: true };
}

// --- inbound

/** True the first time `key` is seen; remembers the latest 2,000 keys. */
export function firstTime(set: Set<string>, key: string) {
  if (set.has(key)) return false;
  set.add(key);
  if (set.size > 2000) set.delete(set.values().next().value!);
  return true;
}

/** Slack retries un-acked events and rotation overlaps sockets: each message is handled once. */
const seen = new Set<string>();

const hinted = new Map<string, number>();
/** Before an owner is linked, a DM gets one reply that says how to link, at most every 10 minutes per sender. */
function hintUnlinked(run: Running, e: SlackEvent & { channel: string; user: string }) {
  const key = `${run.bot.botId}:${e.user}`;
  if (Date.now() - (hinted.get(key) ?? 0) < 600_000) return;
  hinted.set(key, Date.now());
  const text = `Not linked yet, so this message stays here. In Paseo, open ${run.bot.name}'s workspace › Bot tab › Slack…, then press "That's me" (or paste your member ID \`${e.user}\` there).`;
  post(run.cfg.botToken, e.channel, text).catch((error) => log("link hint failed:", String(error)));
}

type SlackEvent = Partial<Record<"type" | "subtype" | "channel" | "channel_type" | "user" | "text" | "ts" | "thread_ts" | "parent_user_id" | "bot_id" | "app_id" | "client_msg_id", string>> & {
  files?: { name?: string; mimetype?: string; size?: number; url_private_download?: string }[];
};
type Message = SlackEvent & { channel: string; ts: string; user: string };

/** Work under one key (a conversation, or "sync") runs in arrival order; different keys run in parallel. */
const queues = new Map<string, Promise<unknown>>();
function inOrder(key: string, fn: () => Promise<void>) {
  const next = (queues.get(key) ?? Promise.resolve()).then(fn).catch((error) => console.error(`[channels] ${key === "sync" ? "sync" : "delivery"} failed:`, String(error)));
  queues.set(key, next);
  void next.then(() => queues.get(key) === next && queues.delete(key));
}

/** The gate, in a fixed order before any download, agent call or reply. Only the owner passes. */
function inbound(run: Running, payload: Record<string, unknown>) {
  const e = payload.event as SlackEvent | undefined;
  if (payload.api_app_id !== run.cfg.appId || e?.type !== "message") return;
  if (e.bot_id || e.user === run.cfg.botUserId || (e.app_id && !e.client_msg_id)) return;
  if (e.subtype && e.subtype !== "file_share" && e.subtype !== "thread_broadcast") return;
  if (!e.user || !e.ts || !e.channel || !["im", "channel", "group"].includes(e.channel_type ?? "")) return;
  const dm = e.channel_type === "im";
  if (!run.cfg.ownerUserId) {
    if (dm) {
      run.claim = { userId: e.user, text: normalize(e.text ?? "", run.cfg.botUserId).slice(0, 40) };
      hintUnlinked(run, { ...e, channel: e.channel, user: e.user });
    }
    return;
  }
  if (e.user !== run.cfg.ownerUserId) return log(`dropped a message from ${e.user}, who is not the owner`);
  if (!firstTime(seen, `${run.bot.botId}:${e.channel}:${e.ts}`)) return log("duplicate Slack event ignored");
  inOrder(`${run.bot.botId}:${e.channel}:${dm ? (e.thread_ts ?? "") : (e.thread_ts ?? e.ts)}`, () => deliver(run, e as Message));
}

/** Who wrote a thread message: this bot ("bot"), the owner, another app, or a member ID. */
const from = (run: Running, m: SlackMessage) =>
  m.user === run.cfg.botUserId ? "bot" : m.bot_id ? `app ${m.bot_id}` : m.user === run.cfg.ownerUserId ? "owner" : (m.user ?? "someone");
const asText = (run: Running, m: SlackMessage) =>
  [normalize(m.text ?? "", run.cfg.botUserId), ...(m.files ?? []).map((f) => `[file: ${f.name ?? "unnamed"}]`)].filter(Boolean).join(" ");

async function deliver(run: Running, e: Message) {
  const paseo = currentHandle();
  if (!paseo) return log("no Paseo connection yet; message dropped");
  const { botToken, botUserId, teamId } = run.cfg;
  const dm = e.channel_type === "im";
  const rootTs = e.thread_ts ?? e.ts;
  const inThread = rootTs !== e.ts;
  const text = normalize(e.text ?? "", botUserId);
  let target: string | null;
  let context: string | undefined;
  let create: { key: string; title: string } | null = null;
  let key: string;

  const command = sessionCommand(text);
  if (dm && !inThread) {
    // Top-level DMs have their own chat, apart from the main chat. Once archived (idle, or !new) it stays in
    // History, and the next DM opens a fresh one.
    key = `slack:${teamId}:${run.bot.botId}:${e.channel}:dm`;
    target = await sideChatFor(paseo, key, false);
    if (!target && !command) create = { key, title: sideTitle("DM", text) };
  } else {
    // A thread, in the DM or a channel: its bound side chat, else a new one. In a channel only when the bot is
    // mentioned or the thread is under its post; every thread in the DM is the owner talking to the bot.
    const mentioned = (e.text ?? "").includes(`<@${botUserId}>`);
    if (!dm && !inThread && !mentioned) return;
    key = `slack:${teamId}:${run.bot.botId}:${e.channel}:${rootTs}`;
    target = await sideChatFor(paseo, key);
    if (!target && !dm && !mentioned && e.parent_user_id !== botUserId) return;
    if (!target && !command) {
      const earlier = inThread ? (await replies(botToken, e.channel, rootTs)).filter((m) => Number(m.ts) < Number(e.ts)) : [];
      if (earlier.length) context = threadHistory(earlier.map((m) => ({ from: from(run, m), text: asText(run, m) })));
      create = { key, title: sideTitle(dm ? "DM thread" : `#${await channelName(botToken, e.channel)}`, text) };
    }
  }
  if (command) return runCommand(run, e, command, target, dm && !inThread, key);

  // 👀 first: a fast turn's ✅ must not land before it.
  await react(botToken, e.channel, e.ts, "seen");
  const files = await saveFiles(run, e);
  const frame = wrap({
    place: dm ? "dm" : "channel",
    // Where the reply goes: a top-level DM stays top-level; a channel message always gets a thread.
    thread: `${e.channel}:${dm ? (e.thread_ts ?? "") : rootTs}`,
    ts: e.ts,
    late: lateness(e.ts),
    text: [text, ...files.lines].filter(Boolean).join("\n"),
    context,
  });
  const messageId = uuidv5(`slack:${teamId}:${e.channel}:${e.ts}`);
  try {
    if (create) target = await createSideChat(paseo, run.bot, { ...create, frame, messageId, images: files.images });
    else
      await paseo.agents.ref(target!).send(frame, {
        messageId,
        // `stop` / `停` always interrupts; other messages follow the bot's configured behavior (default: steer).
        activeTurnBehavior: resolveActiveTurnBehavior(text, run.cfg.activeTurnBehavior),
        ...(files.images.length ? { images: files.images } : {}),
      });
    // Before the turn ends, so the Bots row never flashes this chat's finish as unread.
    await setDelivered(paseo, target!, true).catch((error) => log("delivered mark failed:", String(error)));
  } catch (error) {
    if (/agent_request_key_conflict/.test(String(error))) return log("duplicate Slack message refused by Paseo");
    console.error("[channels] delivery to the chat failed:", String(error));
    await post(botToken, e.channel, "Not delivered; see the Paseo plugin log.", dm ? e.thread_ts : rootTs).catch(() => {});
    await finish(botToken, e.channel, e.ts, "failed");
  }
}

/** Whether the chat's harness offers a slash command (`compact` on Claude Code, Codex, pi and Antigravity). */
async function hasCommand(agentId: string, name: string) {
  const { commands } = await currentHandle()!.agents.ref(agentId).commands();
  return commands.some((c) => c.name === name);
}

/**
 * The outcome of the chat's latest /compact. Harnesses report it differently: Claude Code in the same turn, Codex a
 * few seconds later in a turn of its own, pi as an "[Error] ..." reply when it refuses, so this polls the items after it.
 */
async function compactionAfter(agentId: string): Promise<{ preTokens?: number }> {
  const timeline = currentHandle()!.agents.ref(agentId).timeline;
  for (let i = 0; i < 60; i++) {
    const { entries } = await timeline.refetch({ direction: "tail", limit: 30 });
    const at = entries.findLastIndex((e) => e.item.type === "user_message" && e.item.text.trim() === "/compact");
    for (const { item } of at < 0 ? [] : entries.slice(at + 1)) {
      if (item.type === "compaction" && item.status === "completed") return item;
      if (item.type === "assistant_message" && /^\s*\[Error\]/.test(item.text)) throw new Error(item.text.trim().replace(/^\[Error\]\s*/, ""));
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error("no compaction happened");
}

/**
 * `!new` and `!compact` for the chat behind this Slack conversation (never the main chat), answered in place.
 * `!new` works like Paseo's own /clear on every harness: the chat is archived and a fresh one takes its place (a
 * top-level DM's next message opens it; a thread gets a new empty chat bound to it, and the newest bound chat wins).
 * `!compact` sends the harness's own /compact. These turns carry no Slack frame, so nothing else posts from them.
 */
async function runCommand(run: Running, e: Message, command: SessionCommand, target: string | null, dmChat: boolean, key: string) {
  const paseo = currentHandle()!;
  const { botToken } = run.cfg;
  const threadTs = e.thread_ts ?? (dmChat ? undefined : e.ts);
  const verb = command === "new" ? "start over" : "compact";
  await react(botToken, e.channel, e.ts, "seen");
  let text: string;
  let mark: "done" | "failed" = "done";
  try {
    const agent = target ? paseo.agents.ref(target) : null;
    if (!agent) text = `Nothing to ${verb} here yet.`;
    else if (command === "new" && dmChat) {
      await agent.archive();
      text = `✨ Started over: your next message opens a fresh "[Slack] DM" chat. The old one stays in Paseo's History.`;
    } else if (command === "new") {
      const old = await agent.refresh();
      await createSideChat(paseo, run.bot, { key, title: old?.agent.title ?? sideTitle("DM thread", "") });
      await agent.archive();
      text = "✨ Started over: this thread goes on in a fresh chat. The old one stays in Paseo's History.";
    } else if (command === "compact" && !(await hasCommand(target!, "compact"))) {
      throw new Error("this chat's harness has no compaction command");
    } else {
      const result = await agent.run("/compact", { activeTurnBehavior: "queue", timeoutMs: 600_000 });
      if (result.status !== "idle") throw new Error(result.error || result.status);
      const done = await compactionAfter(target!);
      const before = done.preTokens ? ` (was about ${Math.round(done.preTokens / 1000)}k tokens)` : "";
      text = `🗜️ Compacted${before}. The chat goes on with a summary of what came before.`;
    }
  } catch (error) {
    console.error(`[channels] !${command} failed:`, String(error));
    text = `❌ Couldn't ${verb}: ${String(error instanceof Error ? error.message : error).split("\n")[0]!.slice(0, 200)}`;
    mark = "failed";
  }
  await post(botToken, e.channel, text, threadTs).catch((error) => log("command reply failed:", String(error)));
  await finish(botToken, e.channel, e.ts, mark).catch((error) => log("reaction failed:", String(error)));
}

const MAX_FILE = 20 * 1024 * 1024;
const MAX_IMAGE = 5 * 1024 * 1024;

/** Saves up to 8 files under `<home>/inbox/slack/`; pictures also go to the model inline. */
async function saveFiles(run: Running, e: Message) {
  const lines: string[] = [];
  const images: { data: string; mimeType: string }[] = [];
  if (!e.files?.length) return { lines, images };
  const dir = join(run.bot.home, "inbox", "slack");
  mkdirSync(dir, { recursive: true });
  if (!existsSync(join(dir, "..", ".gitignore"))) writeFileSync(join(dir, "..", ".gitignore"), "*\n");
  for (const f of e.files.slice(0, 8)) {
    const name = safeName(f.name ?? "file");
    const mime = f.mimetype ?? "application/octet-stream";
    try {
      if (!f.url_private_download || (f.size ?? 0) > MAX_FILE) throw new Error("no download address, or larger than 20 MB");
      const bytes = await download(run.cfg.botToken, f.url_private_download, MAX_FILE);
      const path = join(dir, `${e.ts}-${name}`);
      if (!existsSync(path)) writeFileSync(path, bytes);
      lines.push(`[file: ${path}, ${mime}, ${size(bytes.length)}]`);
      if (/^image\/(png|jpeg|gif|webp)$/.test(mime) && bytes.length <= MAX_IMAGE) images.push({ data: bytes.toString("base64"), mimeType: mime });
    } catch (error) {
      log(`file ${name} not downloaded:`, error instanceof Error ? error.message : String(error));
      lines.push(`[file: ${name} could not be downloaded]`);
    }
  }
  if (e.files.length > 8) lines.push(`[${e.files.length - 8} more files were not downloaded]`);
  return { lines, images };
}

/** The connected bot an agent belongs to; workers (an agent with a parent) never post. */
export function runFor(agent: PluginHookAgent) {
  const hb = homebotOf(agent.metadata);
  return hb && !agent.parentAgentId ? running.get(hb.botId) : undefined;
}
