import type { PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { sep } from "node:path";
import { type TurnEntry, homebotOf, isNotice, lastAssistantText, readTurn, setDelivered, steeredBefore, userText, userTexts } from "./bots";
import type { PaseoApi } from "./handle";
import { FEISHU, feishuTarget } from "./feishu/text";
import type { PlatformName } from "./platform";
import { type Running, firstTime, inOrder, log, notifyOnce, runsFor } from "./router";
import { SLACK, slackTarget } from "./slack/text";
import { type FrameHeader, byPlatform, framesIn, isSilent, splitThread, spokenLength } from "./text";
import { MAX_SPEECH, plainReason, sendVoice, speech, voiceOn } from "./voice";

// Which turns post to the chat platform and where, read from the turn itself: frames reply to their conversation,
// a scheduled run to its prompt's target lines, a worker result to the conversation that asked for it. A bot
// can be on several platforms: a frame says which one it came from, and all of its replies go there.

async function postEach(run: Running, threads: Iterable<string>, text: string) {
  for (const thread of new Set(threads)) {
    const { channel, threadId } = splitThread(thread);
    await run.platform.post(channel, text, threadId);
  }
}

/** Longer replies are spoken only when asked: at this length speech takes about five minutes to hear. */
const MAX_AUTO_SPEECH = 1500;
const hintedAt = new Map<string, number>();

/**
 * Speaks a reply that was just posted, where the owner wants that. Never awaited, and a failure reaches the owner only as
 * a notification in Paseo. Voices of one conversation come in the order of their texts, also when a new turn overtakes one.
 */
function speakReply(run: Running, threads: Iterable<string>, text: string) {
  const { platform, bot } = run;
  const length = spokenLength(text);
  for (const thread of length ? new Set(threads) : []) {
    const wanted = () => voiceOn(platform.cfg, thread);
    if (!wanted()) continue;
    inOrder(`voice:${bot.botId}:${thread}`, async () => {
      try {
        if (length > MAX_AUTO_SPEECH || text.length > MAX_SPEECH) {
          // At most once a day per conversation: the owner knows by then.
          if (Date.now() - (hintedAt.get(thread) ?? 0) < 86_400_000) return;
          hintedAt.set(thread, Date.now());
          return await postEach(run, [thread], `🔇 Long replies are not spoken by themselves. Send \`${platform.commandPrefix}voice last\` to hear this one.`);
        }
        // Asked again each time: `!voice off` also stops what is still waiting.
        const mp3 = wanted() && (await speech(text));
        if (mp3 && wanted()) await sendVoice(platform, thread, mp3);
      } catch (error) {
        console.error("[channels] voice reply not sent:", plainReason(error));
        notifyOnce(run, "voice", `No voice reply from ${bot.name}: ${plainReason(error)}`);
      }
    });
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

/** Where a scheduled run posts on one platform: a channel, "dm" or "none". */
interface Target extends PlatformName {
  to: string;
}

/** The target lines of a run's prompt (the first user message, not the turn that just ended), connected or not. */
async function scheduleTargets(paseo: PaseoApi, agent: PluginHookAgent): Promise<Target[]> {
  const prompt = (await userText(paseo, agent.id, "first")) ?? "";
  const lines: (PlatformName & { to: string | null })[] = [
    { ...SLACK, to: slackTarget(prompt) },
    { ...FEISHU, to: feishuTarget(prompt) },
  ];
  return lines.filter((t): t is Target => t.to !== null);
}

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
    delivered = await deliverScheduled(runs, agent, items, outcome, await scheduleTargets(paseo, agent));
  } else {
    // A worker's result, or a late answer to steered messages, follows the conversation that asked, unless the
    // owner has typed in Paseo since.
    const asked = items.some(isNotice) ? await userText(paseo, agent.id, "last") : turnId && !userTexts(items).length ? await steeredText(paseo, agent.id, turnId) : null;
    const last = framesIn([asked ?? ""]).at(-1);
    const run = last && runs.find((r) => r.platform.source === last.source);
    const text = outcome.kind === "completed" ? lastAssistantText(items) : outcome.kind === "failed" ? `❌ Couldn't finish: ${failure(outcome)}` : null;
    if (run && Date.now() - Number(last.ts) * 1000 <= 86_400_000 && text) {
      if (!isSilent(text)) {
        await postEach(run, [last.thread], text);
        if (outcome.kind === "completed") speakReply(run, [last.thread], text);
      }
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
      if (text && !isSilent(text)) {
        await postEach(run, threads, text);
        speakReply(run, threads, text);
      }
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

const runTitle = (agent: PluginHookAgent) => agent.title || "scheduled run";

/** The owner's DM on Slack, or on Feishu when only that is connected (Slack comes first in `runs`). */
const defaultDm = ([run]: Running[]): Target[] => (run ? [{ source: run.platform.source, name: run.platform.name, to: "dm" }] : []);

/** A finished run posts to its targets; a problem goes only to the DM. False when no platform has the outcome. */
async function deliverScheduled(runs: Running[], agent: PluginHookAgent, items: TurnEntry[], outcome: PluginTurnOutcome, targets: Target[]) {
  if (outcome.kind !== "completed") {
    const why = outcome.kind === "failed" ? `failed: ${failure(outcome)}` : "stopped before finishing";
    return postNotice(runs, agent, targets, `⚠️ Scheduled run '${runTitle(agent)}' ${why}`);
  }
  const wanted = targets.length ? targets.filter((t) => t.to !== "none") : defaultDm(runs);
  if (!wanted.length) return false;
  const text = lastAssistantText(items);
  if (!text || isSilent(text)) return true;
  const hint = !targets.length && runs.length > 1 ? '\n\n_This schedule names no target. End its prompt with the line "Slack: dm" or "Feishu: dm"._' : "";
  return postTo(runs, runTitle(agent), wanted, text + hint);
}

/** A problem with a run goes to the owner's DM on the platforms its prompt names. */
function postNotice(runs: Running[], agent: PluginHookAgent, targets: Target[], text: string) {
  const named = targets.filter((t) => t.to !== "none").map((t) => ({ ...t, to: "dm" }));
  return postTo(runs, runTitle(agent), named.length ? named : defaultDm(runs), text);
}

/**
 * Posts top-level to each target. What a platform cannot take goes to the owner's DM on the other one, with the
 * reason. True when any platform has the text.
 */
async function postTo(runs: Running[], title: string, targets: Target[], text: string) {
  const missed: { target: Target; why: string }[] = [];
  for (const target of targets) {
    const why = await postOne(runs.find((r) => r.platform.source === target.source), title, target, text).catch((error) => String(error instanceof Error ? error.message : error));
    if (why) missed.push({ target, why });
  }
  let delivered = missed.length < targets.length;
  for (const { target, why } of missed) {
    log(`'${title}' not posted to ${target.name}: ${why}`);
    const other = runs.find((r) => r.platform.source !== target.source)?.platform;
    if (!other?.cfg.dmChannelId) continue;
    const there = targets.some((t) => t.source === other.source && t.to === "dm") && !missed.some((m) => m.target.source === other.source);
    try {
      await other.post(other.cfg.dmChannelId, `Couldn't post '${title}' to ${target.name}: ${why}.${there ? "" : `\n\n${text}`}`);
      delivered = true;
    } catch (error) {
      log(`'${title}' not posted to ${other.name} either:`, String(error));
    }
  }
  return delivered;
}

/** Posts to one target, or to the DM beside it when the bot cannot post there. Returns why it could not, or null. */
async function postOne(run: Running | undefined, title: string, { name, to }: Target, text: string): Promise<string | null> {
  if (!run) return `${name} is not connected for this bot`;
  const { platform } = run;
  const dm = platform.cfg.dmChannelId;
  const channel = to === "dm" ? dm : to;
  if (!channel) return "no owner is linked there";
  try {
    await platform.post(channel, text);
  } catch (error) {
    const hint = platform.cannotPostHint(error);
    if (!dm || channel === dm || !hint) throw error;
    await platform.post(dm, `Couldn't post '${title}' to ${to}: ${hint}.\n\n${text}`);
  }
  return null;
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
  if (await isScheduled(paseo, agent)) {
    await postNotice(runs, agent, await scheduleTargets(paseo, agent), `⏸ Scheduled run '${runTitle(agent)}' is waiting for approval in Paseo: ${tool}`);
  }
}

/** "here": the conversation of the current turn; for a scheduled run, its target on this platform; else the owner's DM. "dm": that DM. */
export async function destination(paseo: PaseoApi, agent: PluginHookAgent, run: Running, to: "here" | "dm"): Promise<{ channel: string; threadId?: string }> {
  if (to === "here") {
    const frame = framesIn(userTexts((await readTurn(paseo, agent.id, null)) ?? [])).findLast((f) => f.source === run.platform.source);
    if (frame) return splitThread(frame.thread);
    const target = (await isScheduled(paseo, agent)) && (await scheduleTargets(paseo, agent)).find((t) => t.source === run.platform.source)?.to;
    if (target && target !== "dm" && target !== "none") return { channel: target };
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
