import type { PluginHookAgent, PluginNotifications } from "@getpaseo/plugin/server";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BotFeishu, BotSlack, ConnectorStatus, FeishuSettings, SlackSettings } from "../shared/contract";
import { type LiveBot, createSideChat, homebotOf, liveBots, setDelivered, sideChatFor } from "./bots";
import { FeishuPlatform } from "./feishu/platform";
import { type PaseoApi, currentHandle } from "./handle";
import type { ConnectionSettings, EarlierMessage, IncomingMessage, Platform } from "./platform";
import { saveBot } from "./settings";
import { SlackPlatform } from "./slack/platform";
import { type SessionCommand, lateness, resolveActiveTurnBehavior, safeName, sessionCommand, sideTitle, size, splitThread, threadHistory, uuidv5, welcome, wrap } from "./text";
import { MAX_SPEECH, lastReply, plainReason, sendVoice, speech, voiceOn, voiceProblem } from "./voice";

// Which connectors run, the owner gate, and routing: top-level DMs go to their own DM chat (never the main chat),
// each thread (in the DM or a channel) to its own side chat. `sync` runs both platforms' connections; the
// RPCs here are Slack's (Feishu's are in feishu/setup.ts). From "inbound" on, everything goes through `Platform`.

export interface Running<P extends Platform = Platform> {
  bot: LiveBot;
  /** The connection, with its settings in `platform.cfg`. */
  platform: P;
  /** Restart the connection only when these change; the owner fields update in place. */
  cfgKey: string;
  /** The latest DM while no owner is set, for "That's me". */
  claim: { userId: string; text: string } | null;
}

/** Null until read, or when invalid. */
const settings: { slack: SlackSettings | null; feishu: FeishuSettings | null } = { slack: null, feishu: null };
let notifications: PluginNotifications | null = null;
/** The connections, by platform and bot: a bot may have one on each. */
const running = { slack: new Map<string, Running<SlackPlatform>>(), feishu: new Map<string, Running<FeishuPlatform>>() };

export const log = (...args: unknown[]) => console.log("[channels]", ...args);

export function setNotifications(n: PluginNotifications) {
  notifications = n;
}

const lastNotified = new Map<string, number>();
/** At most one Paseo notification per connection and subject per hour (the SDK key dedupes for 60 s only). */
export function notifyOnce(run: Running, subject: string, body: string) {
  const key = `${run.platform.source}:${run.bot.botId}:${subject}`;
  if (Date.now() - (lastNotified.get(key) ?? 0) < 3_600_000) return;
  lastNotified.set(key, Date.now());
  notifications?.send({ title: run.platform.name, body: body.slice(0, 200) }).catch((error) => log("notify failed:", String(error)));
}

export function setSettings(next: Partial<typeof settings>) {
  Object.assign(settings, next);
  void sync();
}

export const anyConfigured = () => [settings.slack, settings.feishu].some((s) => Object.values(s?.bots ?? {}).some((b) => b.enabled));

export const feishuConfig = (botId: string): BotFeishu | undefined => settings.feishu?.bots[botId];
/** For the card, which shows a warning when something else is connected to the app. */
export function feishuStatus(botId: string): ConnectorStatus {
  const platform = running.feishu.get(botId)?.platform;
  platform?.checkConnections();
  return platform?.status ?? { state: "off" };
}

const slackKey = (cfg: BotSlack) => JSON.stringify([cfg.enabled, cfg.botToken, cfg.appToken, cfg.appId, cfg.botUserId]);
const feishuKey = (cfg: BotFeishu) => JSON.stringify([cfg.appId, cfg.appSecret, cfg.brand]);

/**
 * A connector runs for a bot with enabled settings for that platform whose workspace is live on this daemon: tokens
 * belong to one host and a retired or moved bot keeps nothing open. Runs on settings and workspace changes.
 */
export function sync() {
  inOrder("sync", async () => {
    const paseo = currentHandle();
    if (!paseo) return;
    const live = new Map((await liveBots(paseo)).map((b) => [b.botId, b]));
    const fatal = (run: Running) => (detail: string) => notifyOnce(run, "fatal", `${run.bot.name}: ${detail}`);
    syncPlatform("Slack", running.slack, settings.slack?.bots ?? {}, live, slackKey, (cfg, run) => new SlackPlatform(cfg, (message) => inbound(run, message), fatal(run)));
    syncPlatform("Feishu", running.feishu, settings.feishu?.bots ?? {}, live, feishuKey, (cfg, run) => new FeishuPlatform(cfg, (message) => inbound(run, message), fatal(run)));
  });
}

function syncPlatform<Cfg extends ConnectionSettings & { enabled: boolean }, P extends Platform>(
  name: string,
  running: Map<string, Running<P>>,
  bots: Record<string, Cfg>,
  live: Map<string, LiveBot>,
  keyOf: (cfg: Cfg) => string,
  create: (cfg: Cfg, run: Running<P>) => P,
) {
  for (const [botId, run] of running) {
    const cfg = bots[botId];
    if (!cfg?.enabled || !live.has(botId) || keyOf(cfg) !== run.cfgKey) {
      run.platform.stop();
      running.delete(botId);
      log(`stopped ${name} for ${botId}`);
    } else {
      run.platform.cfg = cfg;
      run.bot = live.get(botId)!;
    }
  }
  for (const [botId, bot] of live) {
    const cfg = bots[botId];
    if (!cfg?.enabled || running.has(botId)) continue;
    const run = { bot, cfgKey: keyOf(cfg), claim: null } as unknown as Running<P>;
    run.platform = create(cfg, run);
    running.set(botId, run);
    run.platform.start();
    log(`started ${name} for ${botId}`);
  }
}

export function stopAll() {
  for (const runs of [running.slack, running.feishu]) {
    for (const run of runs.values()) run.platform.stop();
    runs.clear();
  }
}

export async function botList(paseo: PaseoApi) {
  return (await liveBots(paseo)).map((b) => {
    const run = running.slack.get(b.botId);
    const status: ConnectorStatus = run?.platform.status ?? { state: "off" };
    return { botId: b.botId, name: b.name, slug: b.slug, status, claim: run?.claim ?? null };
  });
}

/** The platforms set up and on for this bot on this host: its chats get their notes. */
export const configuredOn = (botId: string) => ({ slack: !!settings.slack?.bots[botId]?.enabled, feishu: !!settings.feishu?.bots[botId]?.enabled });

function mustRun(botId: string) {
  const run = running.slack.get(botId);
  if (!run) throw new Error("Slack is not connected for this bot on this host");
  return run;
}

/** "That's me": posts to the user, which opens the DM, and returns its channel for the settings. */
export async function link(botId: string, userId: string) {
  const run = mustRun(botId);
  const dmChannelId = await run.platform.openDm(userId, `Linked. ${welcome(run.platform, run.bot.name)}`);
  run.claim = null;
  return { dmChannelId };
}

export async function testMessage(botId: string) {
  const run = mustRun(botId);
  const { dmChannelId } = run.platform.cfg;
  if (!dmChannelId) throw new Error("No owner linked yet");
  await run.platform.post(dmChannelId, `Test message from ${run.bot.name} on Paseo.`);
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

/** Platforms retry events, and rotation overlaps Slack's sockets: each message is handled once. */
const seen = new Set<string>();

const hinted = new Map<string, number>();
/** Before an owner is linked, a DM gets one reply that says how to link, at most every 10 minutes per sender. */
function hintUnlinked(run: Running, e: IncomingMessage) {
  const key = `${run.bot.botId}:${e.user}`;
  if (Date.now() - (hinted.get(key) ?? 0) < 600_000) return;
  hinted.set(key, Date.now());
  const text = `Not linked yet, so this message stays here. In Paseo, open ${run.bot.name}'s workspace › Bot tab › ${run.platform.name}…, then press "That's me" (or paste your member ID \`${e.user}\` there).`;
  run.platform.post(e.channel, text).catch((error) => log("link hint failed:", String(error)));
}

/** Work under one key (a conversation, or "sync") runs in arrival order; different keys run in parallel. */
const queues = new Map<string, Promise<unknown>>();
export function inOrder(key: string, fn: () => Promise<void>) {
  const next = (queues.get(key) ?? Promise.resolve()).then(fn).catch((error) => console.error(`[channels] ${key === "sync" ? "sync" : "delivery"} failed:`, String(error)));
  queues.set(key, next);
  void next.then(() => queues.get(key) === next && queues.delete(key));
}

/** The owner gate, before any download, agent call or reply; the platform has dropped what no person wrote. */
function inbound(run: Running, e: IncomingMessage) {
  const { cfg, name } = run.platform;
  if (!cfg.ownerUserId) {
    if (e.dm) {
      run.claim = { userId: e.user, text: e.text.slice(0, 40) };
      hintUnlinked(run, e);
    }
    return;
  }
  if (e.user !== cfg.ownerUserId) return log(`dropped a message from ${e.user}, who is not the owner`);
  if (!firstTime(seen, `${run.bot.botId}:${e.channel}:${e.id}`)) return log(`duplicate ${name} event ignored`);
  inOrder(`${run.bot.botId}:${e.channel}:${e.threadId ?? (e.dm ? "" : e.id)}`, () => deliver(run, e));
}

async function deliver(run: Running, e: IncomingMessage) {
  const paseo = currentHandle();
  if (!paseo) return log("no Paseo connection yet; message dropped");
  const { platform } = run;
  const { source, name, account } = platform;
  const { dm, mentioned, text } = e;
  const rootId = e.threadId ?? e.id;
  const inThread = rootId !== e.id;
  let target: string | null;
  let earlier: EarlierMessage[] = [];
  let create: { key: string; title: string } | null = null;
  let key: string;

  const command = sessionCommand(text);
  if (dm && !inThread) {
    // Top-level DMs have their own chat, apart from the main chat. Once archived (idle, or !new) it stays in
    // History, and the next DM opens a fresh one.
    key = `${source}:${account}:${run.bot.botId}:${e.channel}:dm`;
    target = await sideChatFor(paseo, key, false);
    if (!target && !command) create = { key, title: sideTitle(name, "DM", text) };
  } else {
    // A thread, in the DM or a channel: its bound side chat, else a new one. In a channel only when the bot is
    // mentioned or the thread is under its post; every thread in the DM is the owner talking to the bot.
    if (!dm && !inThread && !mentioned) return;
    key = `${source}:${account}:${run.bot.botId}:${e.channel}:${rootId}`;
    target = await sideChatFor(paseo, key);
    if (!target && !dm && !mentioned && !e.underBotPost) return;
    if (!target && !command) {
      if (inThread) earlier = await platform.earlier(e.channel, rootId, e.id).catch((error) => (log("thread not read:", String(error)), []));
      create = { key, title: sideTitle(name, dm ? "DM thread" : `#${await platform.channelName(e.channel)}`, text) };
    }
  }
  if (command) return runCommand(run, e, command, target, dm && !inThread, key);

  if (e.unsupported) {
    await platform.post(e.channel, `I can't read this kind of message in ${name} yet. Text, pictures and files work.`, dm ? e.threadId : rootId);
    return;
  }
  // 👀 first: a fast turn's ✅ must not land before it. A message without its mark still goes through.
  await platform.mark(e.channel, e.id, "seen").catch((error) => log("reaction failed:", String(error)));
  const quoted = e.quoteId ? await platform.quoted?.(e.quoteId).catch((error) => log("quoted message not read:", String(error))) : undefined;
  // What the message is about, the one it quotes or a new chat's thread starts with, brings its files too.
  const [about, files] = await Promise.all([saveFiles(run, quoted ?? earlier[0]), saveFiles(run, e)]);
  // A quoted message is there whole, up to 20,000 characters: it may be a long list.
  const before = quoted ? threadHistory([quoted], 1, 20_000, 20_000) : e.quoteId ? "(this message could not be read)" : threadHistory(earlier);
  const context = [before, ...about.lines].filter(Boolean).join("\n");
  const images = [...about.images, ...files.images];
  const frame = wrap(platform, {
    place: dm ? "dm" : "channel",
    // Where the reply goes: a top-level DM stays top-level; a channel message always gets a thread.
    thread: `${e.channel}:${dm ? (e.threadId ?? "") : rootId}`,
    id: e.id,
    ts: e.ts,
    late: lateness(e.ts),
    text: [text, ...files.lines].filter(Boolean).join("\n"),
    [e.quoteId ? "quote" : "context"]: context,
  });
  const messageId = uuidv5(`${source}:${account}:${e.channel}:${e.id}`);
  try {
    if (create) target = await createSideChat(paseo, run.bot, { source, ...create, frame, messageId, images });
    else
      await paseo.agents.ref(target!).send(frame, {
        messageId,
        // `stop` / `停` always interrupts; other messages follow the bot's configured behavior (default: steer).
        activeTurnBehavior: resolveActiveTurnBehavior(text, platform.cfg.activeTurnBehavior),
        ...(images.length ? { images } : {}),
      });
    // Before the turn ends, so the Bots row never flashes this chat's finish as unread.
    await setDelivered(paseo, target!, true).catch((error) => log("delivered mark failed:", String(error)));
  } catch (error) {
    if (/agent_request_key_conflict/.test(String(error))) return log(`duplicate ${name} message refused by Paseo`);
    console.error("[channels] delivery to the chat failed:", String(error));
    await platform.post(e.channel, "Not delivered; see the Paseo plugin log.", dm ? e.threadId : rootId).catch(() => {});
    await platform.mark(e.channel, e.id, "failed");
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

/** `!voice` (its state here), `!voice on`, `off` and `last`: the answer to post, and for `last` the text to speak after it. Throws what is in the way. */
async function voiceCommand(run: Running, command: SessionCommand, target: string | null, thread: string): Promise<{ text: string; say?: string }> {
  const { platform, bot } = run;
  const say = command === "voice last" && target ? await lastReply(currentHandle()!, target) : null;
  if (command === "voice last" && !say) return { text: "Nothing to speak here yet." };
  if (say && say.length > MAX_SPEECH) throw new Error(`this reply is longer than ${MAX_SPEECH} characters`);
  const place = splitThread(thread).threadId ? "this thread" : "this DM";
  const problem = command === "voice off" ? null : await voiceProblem();
  if (command === "voice") {
    if (problem) return { text: `⚠️ No voice replies right now. ${problem}` };
    const on = voiceOn(platform.cfg, thread);
    const why = platform.cfg.voiceThreads?.[thread] === undefined ? `following the bot's ${platform.name} switch` : "by its own setting";
    const p = platform.commandPrefix;
    return { text: `${on ? "🔊" : "🔇"} Voice replies are ${on ? "on" : "off"} in ${place}, ${why}.\n\`${p}voice on\` or \`${p}voice off\` changes that here; \`${p}voice last\` speaks the last reply.` };
  }
  if (problem) throw new Error(problem);
  if (say) return { text: "🔊 Coming up.", say };
  const on = command === "voice on";
  const set = <C extends ConnectionSettings>(cfg: C | undefined) => cfg && { ...cfg, voiceThreads: { ...cfg.voiceThreads, [thread]: on } };
  await (platform instanceof SlackPlatform ? saveBot("slack", bot.botId, set) : saveBot("feishu", bot.botId, set));
  return { text: on ? `🔊 Voice replies are on in ${place}. \`${platform.commandPrefix}voice off\` stops them.` : `🔇 Voice replies are off in ${place}.` };
}

/**
 * `!new`, `!compact` and `!voice` for the chat behind this conversation (never the main chat), answered in place.
 * `!new` works like Paseo's own /clear on every harness: the chat is archived and a fresh one takes its place (a
 * top-level DM's next message opens it; a thread gets a new empty chat bound to it, and the newest bound chat wins).
 * `!compact` sends the harness's own /compact. These turns carry no frame, so nothing else posts from them.
 */
async function runCommand(run: Running, e: IncomingMessage, command: SessionCommand, target: string | null, dmChat: boolean, key: string) {
  const paseo = currentHandle()!;
  const { platform } = run;
  const threadId = e.threadId ?? (dmChat ? undefined : e.id);
  const verb = command === "new" ? "start over" : command === "compact" ? "compact" : command === "voice last" ? "speak" : `turn ${command}`;
  const thread = `${e.channel}:${threadId ?? ""}`;
  let say: string | undefined;
  await platform.mark(e.channel, e.id, "seen").catch((error) => log("reaction failed:", String(error)));
  let text: string;
  let mark: "done" | "failed" = "done";
  try {
    const agent = target ? paseo.agents.ref(target) : null;
    if (command.startsWith("voice")) ({ text, say } = await voiceCommand(run, command, target, thread));
    else if (!agent) text = `Nothing to ${verb} here yet.`;
    else if (command === "new" && dmChat) {
      await agent.archive();
      text = `✨ Started over: your next message opens a fresh "[${platform.name}] DM" chat. The old one stays in Paseo's History.`;
    } else if (command === "new") {
      const old = await agent.refresh();
      await createSideChat(paseo, run.bot, { source: platform.source, key, title: old?.agent.title ?? sideTitle(platform.name, "DM thread", "") });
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
    text = `❌ Couldn't ${verb}: ${plainReason(error)}`;
    mark = "failed";
  }
  await platform.post(e.channel, text, threadId).catch((error) => log("command reply failed:", String(error)));
  await platform.mark(e.channel, e.id, mark).catch((error) => log("reaction failed:", String(error)));
  if (!say) return;
  const reply = say;
  inOrder(`voice:${run.bot.botId}:${thread}`, async () => {
    try {
      await sendVoice(platform, thread, await speech(reply));
    } catch (error) {
      console.error("[channels] !voice last failed:", plainReason(error));
      await platform.post(e.channel, `❌ Couldn't speak: ${plainReason(error)}`, threadId);
    }
  });
}

const MAX_FILE = 20 * 1024 * 1024;
const MAX_IMAGE = 5 * 1024 * 1024;

/** Saves up to 8 files under `<home>/inbox/<source>/`; pictures also go to the model inline. */
async function saveFiles(run: Running, { ts, files = [] }: Partial<EarlierMessage> = {}) {
  const lines: string[] = [];
  const images: { data: string; mimeType: string }[] = [];
  if (!files.length) return { lines, images };
  const dir = join(run.bot.home, "inbox", run.platform.source);
  mkdirSync(dir, { recursive: true });
  if (!existsSync(join(dir, "..", ".gitignore"))) writeFileSync(join(dir, "..", ".gitignore"), "*\n");
  for (const f of files.slice(0, 8)) {
    let name = safeName(f.name ?? "file");
    try {
      if (!f.download || (f.size ?? 0) > MAX_FILE) throw new Error("no download address, or larger than 20 MB");
      const { bytes, ...found } = await f.download(MAX_FILE);
      name = safeName(found.name ?? name);
      const mime = found.mimetype ?? f.mimetype ?? "application/octet-stream";
      const path = join(dir, `${ts}-${name}`);
      if (!existsSync(path)) writeFileSync(path, bytes);
      lines.push(`[file: ${path}, ${mime}, ${size(bytes.length)}]`);
      if (/^image\/(png|jpeg|gif|webp)$/.test(mime) && bytes.length <= MAX_IMAGE) images.push({ data: bytes.toString("base64"), mimeType: mime });
    } catch (error) {
      log(`file ${name} not downloaded:`, error instanceof Error ? error.message : String(error));
      lines.push(`[file: ${name} could not be downloaded]`);
    }
  }
  if (files.length > 8) lines.push(`[${files.length - 8} more files were not downloaded]`);
  return { lines, images };
}

/** The connections of the bot an agent belongs to; none for workers (an agent with a parent), which never post. */
export function runsFor(agent: PluginHookAgent): Running[] {
  const hb = homebotOf(agent.metadata);
  if (!hb || agent.parentAgentId) return [];
  return [running.slack.get(hb.botId), running.feishu.get(hb.botId)].filter((run) => !!run);
}
