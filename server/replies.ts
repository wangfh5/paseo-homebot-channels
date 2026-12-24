import { type PluginHookAgent, type PluginTurnOutcome, defineAgentTool } from "@getpaseo/plugin/server";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { sep } from "node:path";
import { z } from "zod";
import { type TurnEntry, homebotOf, isNotice, lastAssistantText, readTurn, setDelivered, steeredBefore, userText, userTexts } from "./bots";
import type { PaseoApi } from "./handle";
import { type Running, firstTime, log, notifyOnce, runFor } from "./router";
import { SlackError, finish, post, upload } from "./slack/api";
import { framesIn, isSilent, slackTarget, splitThread } from "./text";

// Which turns post to Slack and where, read from the turn itself: Slack frames reply to their conversation,
// a scheduled run to its `Slack:` target, a worker result to the Slack conversation that asked for it.

async function postEach(run: Running, threads: Iterable<string>, text: string) {
  for (const thread of new Set(threads)) {
    const { channel, threadTs } = splitThread(thread);
    await post(run.cfg.botToken, channel, text, threadTs);
  }
}

/** A run of a schedule: homebot stamps it `scheduled` shortly after creation; Paseo's label knows at once. */
async function isScheduled(paseo: PaseoApi, agent: PluginHookAgent) {
  const role = homebotOf(agent.metadata)?.role;
  if (role === "scheduled") return true;
  return role === "side" && !!(await paseo.agents.ref(agent.id).refresh())?.agent.labels["paseo.schedule-id"];
}

const failure = (outcome: PluginTurnOutcome) => (outcome.kind === "failed" ? (outcome.error.message || "unknown error").split("\n")[0]!.slice(0, 200) : null);

const done = new Set<string>();
/** Agents whose current turn already posted its ⏸ line. */
const waiting = new Set<string>();

/** A run's `Slack:` target, read from its prompt (the first user message), not from the turn that just ended. */
const scheduledTarget = async (paseo: PaseoApi, agent: PluginHookAgent) => slackTarget((await userText(paseo, agent.id, "first")) ?? "");

const steeredText = async (paseo: PaseoApi, agentId: string, turnId: string) =>
  steeredBefore((await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 50, wholeTurns: true })).entries, turnId);

export async function turnAfter(paseo: PaseoApi, agent: PluginHookAgent, turnId: string | null, outcome: PluginTurnOutcome) {
  waiting.delete(agent.id);
  const run = runFor(agent);
  if (!run || (turnId && !firstTime(done, `${agent.id}:${turnId}`))) return;
  const items = await readTurn(paseo, agent.id, turnId);
  if (!items) return log(`turn ${agent.id}:${turnId} could not be read; no reply posted`);
  const frames = framesIn(userTexts(items));
  if (frames.length) {
    // Already set when the message came in, unless a Paseo turn queued ahead of it cleared it.
    await setDelivered(paseo, agent.id, true, agent.metadata);
    return replyToFrames(run, items, frames, outcome);
  }
  let delivered = false;
  if (await isScheduled(paseo, agent)) delivered = await deliverScheduled(run, agent, items, outcome, await scheduledTarget(paseo, agent));
  else {
    // A worker's result, or a late answer to steered messages, follows the Slack conversation that asked, unless the
    // owner has typed in Paseo since.
    const asked = items.some(isNotice) ? await userText(paseo, agent.id, "last") : turnId && !userTexts(items).length ? await steeredText(paseo, agent.id, turnId) : null;
    const last = framesIn([asked ?? ""]).at(-1);
    const text = outcome.kind === "completed" ? lastAssistantText(items) : outcome.kind === "failed" ? `❌ Couldn't finish: ${failure(outcome)}` : null;
    if (last && Date.now() - Number(last.ts) * 1000 <= 86_400_000 && text) {
      if (!isSilent(text)) await postEach(run, [last.thread], text);
      delivered = true;
    }
  }
  // A turn typed in Paseo, or a result Slack never saw, is news in Paseo again.
  await setDelivered(paseo, agent.id, delivered, agent.metadata);
}

async function replyToFrames(run: Running, items: TurnEntry[], frames: { thread: string; ts: string }[], outcome: PluginTurnOutcome) {
  let mark: "done" | "failed" | "stopped" = outcome.kind === "completed" ? "done" : outcome.kind === "failed" ? "failed" : "stopped";
  try {
    const threads = frames.map((f) => f.thread);
    if (outcome.kind === "completed") {
      const text = lastAssistantText(items);
      if (text && !isSilent(text)) await postEach(run, threads, text);
    } else if (outcome.kind === "failed") {
      await postEach(run, threads, `❌ Couldn't finish: ${failure(outcome)}`);
    }
  } catch (error) {
    console.error("[channels] reply not delivered:", String(error));
    notifyOnce(run.bot.botId, "reply", `Slack reply not delivered for ${run.bot.name}`);
    mark = "failed";
  }
  for (const f of frames) await finish(run.cfg.botToken, splitThread(f.thread).channel, f.ts, mark).catch((error) => log("reaction failed:", String(error)));
}

/**
 * Posts top-level to the prompt's `Slack:` target (default: the owner's DM). Problems go only to the DM.
 * True when Slack has the outcome, NO_REPLY included; false for `Slack: none` or no linked owner.
 */
async function deliverScheduled(run: Running, agent: PluginHookAgent, items: TurnEntry[], outcome: PluginTurnOutcome, target: string) {
  const { botToken, dmChannelId: dm } = run.cfg;
  const title = agent.title || "scheduled run";
  if (outcome.kind !== "completed") {
    const why = outcome.kind === "failed" ? `failed: ${failure(outcome)}` : "stopped before finishing";
    if (!dm) return false;
    await post(botToken, dm, `⚠️ Scheduled run '${title}' ${why}`);
    return true;
  }
  const text = lastAssistantText(items);
  if (target === "none") return false;
  if (!text || isSilent(text)) return true;
  const channel = target === "dm" ? dm : target;
  if (!channel) {
    log("scheduled reply for the DM, but no owner is linked");
    return false;
  }
  try {
    await post(botToken, channel, text);
  } catch (error) {
    if (!dm || channel === dm || !(error instanceof SlackError && /not_in_channel|channel_not_found|is_archived/.test(error.code))) throw error;
    await post(botToken, dm, `Couldn't post '${title}' to ${target}: run /invite @${run.cfg.botName || "the bot"} there, or use the channel ID.\n\n${text}`);
  }
  return true;
}

/** A Slack-started turn, or a scheduled run, that waits for a permission says so once per turn. */
export async function permissionBefore(paseo: PaseoApi, agent: PluginHookAgent, request: { name: string; title?: string }) {
  const run = runFor(agent);
  if (!run || waiting.has(agent.id)) return;
  waiting.add(agent.id);
  const tool = request.title || request.name;
  const frames = framesIn(userTexts((await readTurn(paseo, agent.id, null)) ?? []));
  if (frames.length) return postEach(run, frames.map((f) => f.thread), `⏸ Waiting for approval in Paseo: ${tool}`);
  if (run.cfg.dmChannelId && (await isScheduled(paseo, agent))) {
    await post(run.cfg.botToken, run.cfg.dmChannelId, `⏸ Scheduled run '${agent.title || "scheduled run"}' is waiting for approval in Paseo: ${tool}`);
  }
}

/** "here": the Slack conversation of the current turn; for a scheduled run, its `Slack:` target; else the DM. */
async function resolve(paseo: PaseoApi, agent: PluginHookAgent, run: Running, to: string): Promise<{ channel: string; threadTs?: string }> {
  const dm = run.cfg.dmChannelId;
  if (/^([CG][A-Z0-9]+|#[^\s#]+)$/.test(to)) return { channel: to };
  if (to === "here") {
    const frame = framesIn(userTexts((await readTurn(paseo, agent.id, null)) ?? [])).at(-1);
    if (frame) return splitThread(frame.thread);
    const target = (await isScheduled(paseo, agent)) ? await scheduledTarget(paseo, agent) : "dm";
    if (target !== "dm" && target !== "none") return { channel: target };
  } else if (to !== "dm") throw new Error(`Unknown destination ${to}: use "here", "dm", "#public-channel" or a channel ID (C…)`);
  if (!dm) throw new Error("No owner DM is linked yet");
  return { channel: dm };
}

export const slackSend = defineAgentTool({
  name: "slack_send",
  description:
    'Post a Markdown message and/or a file to Slack. `to`: "here" (default: the Slack conversation this turn came from; for a scheduled run, its Slack: target; otherwise the owner\'s DM), "dm" (the owner\'s DM), "#public-channel" (text only) or a channel ID (C… or G…). The bot can post only in channels it was invited to. `file`: an absolute path to a regular file of at most 100 MB inside the bot\'s home folder or the system temp folder. Your final reply is posted anyway; if this already delivered everything, end with NO_REPLY.',
  input: z.object({ to: z.string().default("here"), text: z.string().optional(), file: z.string().optional() }),
  async execute({ to, text, file }, { agent, paseo }) {
    const run = runFor(agent);
    if (!run) return { text: "Slack is not connected for this bot on this host.", isError: true };
    if (!text && !file) return { text: "Give text, a file, or both.", isError: true };
    try {
      const { channel, threadTs } = await resolve(paseo, agent, run, to.trim());
      if (file && channel.startsWith("#")) throw new Error("Use the channel ID (C…) to post files.");
      // Channel threads reach the model as context: only files under the bot home or the temp folder may leave.
      if (file) {
        const [real, ...roots] = await Promise.all([file, run.bot.home, tmpdir()].map((p) => realpath(p).catch(() => p)));
        if (!roots.some((root) => real!.startsWith(root + sep))) throw new Error(`Only files in the bot's home or ${tmpdir()} can be sent.`);
        await upload(run.cfg.botToken, channel, real!, threadTs, text);
      } else await post(run.cfg.botToken, channel, text!, threadTs);
      return { text: `Posted to ${to === "here" ? channel : to}.` };
    } catch (error) {
      return { text: error instanceof Error ? error.message : String(error), isError: true };
    }
  },
});
