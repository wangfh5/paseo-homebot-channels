import type { PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { sep } from "node:path";
import { type TurnEntry, homebotOf, isNotice, lastAssistantText, readTurn, setDelivered, steeredBefore, userText, userTexts } from "./bots";
import type { PaseoApi } from "./handle";
import type { FullPlatform } from "./platform";
import { type Running, firstTime, log, notifyOnce, runsFor, slackRunFor } from "./router";
import { type FrameHeader, byPlatform, framesIn, isSilent, splitThread } from "./text";

// Which turns post to the chat platform and where, read from the turn itself: frames reply to their conversation,
// a scheduled run to its prompt's target line (Slack only), a worker result to the conversation that asked for it. A bot
// can be on several platforms: a frame says which one it came from, and all of its replies go there.

async function postEach(run: Running, threads: Iterable<string>, text: string) {
  for (const thread of new Set(threads)) {
    const { channel, threadId } = splitThread(thread);
    await run.platform.post(channel, text, threadId);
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

/** A run's target, read from its prompt (the first user message), not from the turn that just ended. */
const scheduledTarget = async (run: Running<FullPlatform>, paseo: PaseoApi, agent: PluginHookAgent) => run.platform.scheduleTarget((await userText(paseo, agent.id, "first")) ?? "");

const steeredText = async (paseo: PaseoApi, agentId: string, turnId: string) =>
  steeredBefore((await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 50, wholeTurns: true })).entries, turnId);

export async function turnAfter(paseo: PaseoApi, agent: PluginHookAgent, turnId: string | null, outcome: PluginTurnOutcome) {
  waiting.delete(agent.id);
  const runs = runsFor(agent);
  if (!runs.length || (turnId && !firstTime(done, `${agent.id}:${turnId}`))) return;
  const items = await readTurn(paseo, agent.id, turnId);
  if (!items) return log(`turn ${agent.id}:${turnId} could not be read; no reply posted`);
  const asking = byPlatform(runs, framesIn(userTexts(items)));
  if (asking.length) {
    // Already set when the message came in, unless a Paseo turn queued ahead of it cleared it.
    await setDelivered(paseo, agent.id, true, agent.metadata);
    await Promise.all(asking.map(({ run, frames }) => replyToFrames(run, items, frames, outcome)));
    return;
  }
  let delivered = false;
  if (await isScheduled(paseo, agent)) {
    const run = slackRunFor(agent);
    if (run) delivered = await deliverScheduled(run, agent, items, outcome, await scheduledTarget(run, paseo, agent));
  } else {
    // A worker's result, or a late answer to steered messages, follows the conversation that asked, unless the
    // owner has typed in Paseo since.
    const asked = items.some(isNotice) ? await userText(paseo, agent.id, "last") : turnId && !userTexts(items).length ? await steeredText(paseo, agent.id, turnId) : null;
    const last = framesIn([asked ?? ""]).at(-1);
    const run = last && runs.find((r) => r.platform.source === last.source);
    const text = outcome.kind === "completed" ? lastAssistantText(items) : outcome.kind === "failed" ? `❌ Couldn't finish: ${failure(outcome)}` : null;
    if (run && Date.now() - Number(last.ts) * 1000 <= 86_400_000 && text) {
      if (!isSilent(text)) await postEach(run, [last.thread], text);
      delivered = true;
    }
  }
  // A turn typed in Paseo, or a result the platform never saw, is news in Paseo again.
  await setDelivered(paseo, agent.id, delivered, agent.metadata);
}

async function replyToFrames(run: Running, items: TurnEntry[], frames: FrameHeader[], outcome: PluginTurnOutcome) {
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
    notifyOnce(run, "reply", `${run.platform.name} reply not delivered for ${run.bot.name}`);
    mark = "failed";
  }
  for (const f of frames) await run.platform.mark(splitThread(f.thread).channel, f.id, mark).catch((error) => log("reaction failed:", String(error)));
}

/**
 * Posts top-level to the prompt's target (default: the owner's DM). Problems go only to the DM.
 * True when the platform has the outcome, NO_REPLY included; false for the target "none" or no linked owner.
 */
async function deliverScheduled(run: Running<FullPlatform>, agent: PluginHookAgent, items: TurnEntry[], outcome: PluginTurnOutcome, target: string) {
  const { platform } = run;
  const dm = platform.cfg.dmChannelId;
  const title = agent.title || "scheduled run";
  if (outcome.kind !== "completed") {
    const why = outcome.kind === "failed" ? `failed: ${failure(outcome)}` : "stopped before finishing";
    if (!dm) return false;
    await platform.post(dm, `⚠️ Scheduled run '${title}' ${why}`);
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
    await platform.post(channel, text);
  } catch (error) {
    const hint = platform.cannotPostHint(error);
    if (!dm || channel === dm || !hint) throw error;
    await platform.post(dm, `Couldn't post '${title}' to ${target}: ${hint}.\n\n${text}`);
  }
  return true;
}

/** A turn started from the platform, or a scheduled run, that waits for a permission says so once per turn. */
export async function permissionBefore(paseo: PaseoApi, agent: PluginHookAgent, request: { name: string; title?: string }) {
  const runs = runsFor(agent);
  if (!runs.length || waiting.has(agent.id)) return;
  waiting.add(agent.id);
  const tool = request.title || request.name;
  const asking = byPlatform(runs, framesIn(userTexts((await readTurn(paseo, agent.id, null)) ?? [])));
  if (asking.length) {
    await Promise.all(asking.map(({ run, frames }) => postEach(run, frames.map((f) => f.thread), `⏸ Waiting for approval in Paseo: ${tool}`)));
    return;
  }
  const run = slackRunFor(agent);
  const dm = run?.platform.cfg.dmChannelId;
  if (dm && (await isScheduled(paseo, agent))) {
    await run.platform.post(dm, `⏸ Scheduled run '${agent.title || "scheduled run"}' is waiting for approval in Paseo: ${tool}`);
  }
}

/** "here": the conversation of the current turn; for a scheduled run, its target; else the owner's DM. "dm": that DM. */
export async function destination(paseo: PaseoApi, agent: PluginHookAgent, run: Running<FullPlatform>, to: "here" | "dm"): Promise<{ channel: string; threadId?: string }> {
  if (to === "here") {
    const frame = framesIn(userTexts((await readTurn(paseo, agent.id, null)) ?? [])).findLast((f) => f.source === run.platform.source);
    if (frame) return splitThread(frame.thread);
    const target = (await isScheduled(paseo, agent)) ? await scheduledTarget(run, paseo, agent) : "dm";
    if (target !== "dm" && target !== "none") return { channel: target };
  }
  const dm = run.platform.cfg.dmChannelId;
  if (!dm) throw new Error("No owner DM is linked yet");
  return { channel: dm };
}

/** Channel threads reach the model as context: only files under the bot home or the temp folder may leave. */
export async function sendableFile(run: Running, file: string) {
  const [real, ...roots] = await Promise.all([file, run.bot.home, tmpdir()].map((p) => realpath(p).catch(() => p)));
  if (!roots.some((root) => real!.startsWith(root + sep))) throw new Error(`Only files in the bot's home or ${tmpdir()} can be sent.`);
  return real!;
}
