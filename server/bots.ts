import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { PaseoApi } from "./handle";

// Views of homebot's data (bot workspaces, turns) and the side chats in a bot's workspace.

export interface HomebotMeta {
  botId: string;
  home: string;
  mainAgentId?: string | null;
  role?: string;
}

/** `metadata.homebot` when it has homebot's shape; anything else is "not a bot". */
export function homebotOf(metadata: unknown): HomebotMeta | null {
  const hb = (metadata as { homebot?: Record<string, unknown> } | null | undefined)?.homebot;
  return hb && typeof hb.botId === "string" && typeof hb.home === "string" ? (hb as unknown as HomebotMeta) : null;
}

interface Marker {
  name?: unknown;
  emoji?: unknown;
  main?: { provider?: unknown; model?: unknown; modeId?: unknown; thinkingOptionId?: unknown };
  channels?: { archiveAfterHours?: unknown };
}

/** `homebot.json`; empty when it cannot be read. */
function marker(home: string): Marker {
  try {
    return JSON.parse(readFileSync(join(home, "homebot.json"), "utf8"));
  } catch {
    return {};
  }
}

/** `homebot.json`'s emoji and name; the folder name when it has none. */
function botName(home: string) {
  const { name, emoji } = marker(home);
  return typeof name === "string" && name ? `${typeof emoji === "string" ? `${emoji} ` : ""}${name}` : basename(home);
}

export interface LiveBot {
  botId: string;
  workspaceId: string;
  home: string;
  name: string;
  slug: string;
}

/** The bots whose workspace is live on this daemon. */
export async function liveBots(paseo: PaseoApi): Promise<LiveBot[]> {
  const out: LiveBot[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const res = await paseo.workspaces.list({ page: { limit: 200, ...(cursor ? { cursor } : {}) } });
    for (const w of res.entries) {
      const hb = homebotOf(w.metadata);
      if (!hb || w.archivingAt) continue;
      // The slug becomes the Slack @name, which must be ASCII.
      const slug = basename(hb.home).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "homebot";
      out.push({ botId: hb.botId, workspaceId: w.id, home: hb.home, name: botName(hb.home), slug });
    }
    cursor = res.pageInfo.nextCursor ?? undefined;
    if (!cursor) break;
  }
  return out;
}

/** The bot's icon.svg, or null when it has none. */
export async function botIcon(paseo: PaseoApi, botId: string) {
  const bot = (await liveBots(paseo)).find((b) => b.botId === botId);
  if (!bot) throw new Error("This bot is not live on this host");
  try {
    return readFileSync(join(bot.home, "icon.svg"), "utf8");
  } catch {
    return null;
  }
}

// --- side chats, bound by a label: one per channel thread, and one for the DM (apart from the main chat)

export const THREAD_LABEL = "homebot-channels.thread";
/**
 * Agent metadata homebot's Bots row reads: true while the chat's last reply reached the owner in their chat app, so
 * its unread finish in Paseo is not news; false after a reply that stayed in Paseo.
 */
const DELIVERED_KEY = "homebotDelivered";

export async function setDelivered(paseo: PaseoApi, agentId: string, delivered: boolean, metadata?: Readonly<Record<string, unknown>>) {
  if (metadata && (metadata[DELIVERED_KEY] === true) === delivered) return;
  await paseo.agents.ref(agentId).setMetadata({ [DELIVERED_KEY]: delivered });
}
const SOURCE_LABEL = "homebot-channels.source";

/** The chat bound to `key`, archived ones included unless `includeArchived` is false (a send unarchives it). */
export async function sideChatFor(paseo: PaseoApi, key: string, includeArchived = true) {
  const { entries } = await paseo.agents.list({ filter: { labels: { [THREAD_LABEL]: key }, includeArchived } });
  return entries.map((e) => e.agent).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.id ?? null;
}

/**
 * A new side chat in the bot's workspace, with the main chat's provider, model and mode from `homebot.json`
 * (homebot's rules: provider unset = claude, model unset = the provider's default, mode unset = `auto` for
 * claude, and no mode for a provider without modes). homebot stamps it `side`, so it gets the bot's rules.
 * Not a background agent: History must list it once archived.
 */
export async function createSideChat(
  paseo: PaseoApi,
  bot: LiveBot,
  // No frame: an empty chat bound to the thread, for `!new` on a harness without /clear.
  o: { source: string; key: string; title: string; frame?: string; messageId?: string; images?: { data: string; mimeType: string }[] },
) {
  const main = marker(bot.home).main ?? {};
  const provider = typeof main.provider === "string" && main.provider ? main.provider : "claude";
  const want = typeof main.model === "string" ? main.model : null;
  const { models } = await paseo.providers.listModels(provider);
  const pick = want ? models?.find((m) => m.id === want) : (models?.find((m) => m.isDefault) ?? models?.[0]);
  if (!pick) throw new Error(want ? `${provider} has no model ${want} on this host` : `no ${provider} model on this host`);
  const model = pick.id;
  // The main's thinking option when this model has it; homebot checked it when it was saved.
  const thinking = typeof main.thinkingOptionId === "string" ? main.thinkingOptionId : undefined;
  const thinkingOptionId = thinking && pick.thinkingOptions?.some((t) => t.id === thinking) ? thinking : undefined;
  let modeId = typeof main.modeId === "string" ? main.modeId : provider === "claude" ? "auto" : undefined;
  if (modeId && provider !== "claude" && !(await paseo.providers.listModes(provider)).modes?.length) modeId = undefined;
  const agent = await paseo.workspaces.ref(bot.workspaceId).agents.create({
    config: { provider: `${provider}/${model}`, ...(modeId ? { modeId } : {}), ...(thinkingOptionId ? { thinkingOptionId } : {}) },
    title: o.title,
    labels: { [THREAD_LABEL]: o.key, [SOURCE_LABEL]: o.source },
    ...(o.frame ? { prompt: o.frame, clientMessageId: o.messageId } : {}),
    ...(o.images?.length ? { images: o.images } : {}),
  });
  return agent.id;
}

/** Channel side-chat idle archive threshold from `homebot.json` in ms, or `null` when turned off. */
export function channelArchiveMs(home: string, fallbackMs: number): number | null {
  const raw = marker(home).channels?.archiveAfterHours;
  if (raw === undefined) return fallbackMs;
  if (raw === null) return null;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw > 0 ? raw * 3_600_000 : null;
  return fallbackMs;
}

/**
 * Archives one platform's side chats untouched for longer than their bot's `channels.archiveAfterHours` (falling
 * back to `defaultIdleMs`, or `overrideMs` in tests), oldest first. Not running includes "closed": Paseo closes an idle
 * runtime after an hour and every agent at a daemon stop. History still finds them; a reply unarchives.
 */
export async function archiveIdle(paseo: PaseoApi, source: string, defaultIdleMs: number, overrideMs?: number) {
  const { entries } = await paseo.agents.list({
    filter: { labels: { [SOURCE_LABEL]: source }, statuses: ["idle", "closed", "error"] },
    sort: [{ key: "updated_at", direction: "asc" }],
  });
  for (const { agent } of entries) {
    const home = homebotOf(agent.metadata)?.home;
    const limitMs = overrideMs ?? (home ? channelArchiveMs(home, defaultIdleMs) : defaultIdleMs);
    if (limitMs === null || Date.now() - Date.parse(agent.updatedAt) < limitMs) continue;
    await paseo.agents.ref(agent.id).archive();
    console.log(`[channels] archived idle side chat ${agent.id}`);
  }
}

type Page = Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["timeline"]["refetch"]>>;
export type TurnEntry = Page["entries"][number];

/**
 * The timeline entries of one turn, or of the latest turn when `turnId` is null. A tail read is empty when a
 * newer turn started before it, so up to five older pages are read too. Null if not found.
 */
export async function readTurn(paseo: PaseoApi, agentId: string, turnId: string | null): Promise<TurnEntry[] | null> {
  const timeline = paseo.agents.ref(agentId).timeline;
  let page = await timeline.refetch({ direction: "tail", limit: 50, wholeTurns: true });
  const want = turnId ?? page.entries.findLast((e) => e.turnId)?.turnId;
  if (!want) return null;
  for (let i = 1; ; i++) {
    const items = page.entries.filter((e) => e.turnId === want);
    if (items.length) return items;
    if (i >= 5 || !page.hasOlder || !page.startCursor) return null;
    page = await timeline.refetch({ direction: "before", cursor: page.startCursor, limit: 50, wholeTurns: true });
  }
}

/** A worker's finished, errored, closed or needs-permission notice (not a message from another agent). */
export const isNotice = (e: TurnEntry) => e.item.type === "tool_call" && e.item.callId.startsWith("paseo-agent-message:") && e.item.name !== "agent_message";

export const userTexts = (items: TurnEntry[]) => items.flatMap((e) => (e.item.type === "user_message" ? [e.item.text] : []));

/** An agent's first user message (its prompt) or its latest one, read at most six pages back; null if none. */
export async function userText(paseo: PaseoApi, agentId: string, which: "first" | "last") {
  const timeline = paseo.agents.ref(agentId).timeline;
  let page = await timeline.refetch({ direction: "tail", limit: 100 });
  let found: string | null = null;
  for (let i = 0; ; i++) {
    const texts = userTexts(page.entries);
    found = (which === "first" ? texts[0] : texts.at(-1)) ?? found;
    if ((which === "last" && found) || i >= 5 || !page.hasOlder || !page.startCursor) return found;
    page = await timeline.refetch({ direction: "before", cursor: page.startCursor, limit: 100 });
  }
}

/**
 * The last message steered into the turn right before `turnId`, or null. Claude can answer messages sent into a running
 * turn in a new turn of its own, which holds no user message. A turn after a single-message turn is something else, such
 * as a background task waking the chat.
 */
export function steeredBefore(entries: TurnEntry[], turnId: string) {
  const at = entries.findIndex((e) => e.turnId === turnId);
  const before = at > 0 ? entries[at - 1]!.turnId : null;
  const texts = before ? userTexts(entries.filter((e) => e.turnId === before)) : [];
  return texts.length > 1 ? texts.at(-1)! : null;
}

/** The last assistant message. One that a steered-in message cut in two is in the timeline as two entries with the same id. */
export function lastAssistantText(items: TurnEntry[]) {
  const said = items.flatMap((e) => (e.item.type === "assistant_message" ? [e.item] : []));
  const last = said.at(-1);
  if (!last?.messageId) return last?.text ?? null;
  return said.filter((m) => m.messageId === last.messageId).map((m) => m.text).join("");
}
