import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastAssistantText, userTexts } from "./bots";
import { type PaseoApi, callPlugin } from "./handle";
import type { ConnectionSettings, Platform } from "./platform";
import { framesIn, isSilent, splitThread } from "./text";

// Voice replies: speech comes from the owner's MiniMax speech plugin, which is optional and keeps its API key to
// itself. replies.ts decides what is spoken by itself, and router.ts handles `!voice`.

const SPEECH_PLUGIN = "paseo-minimax-tts";
/** What one call to that plugin takes. */
export const MAX_SPEECH = 10_000;

/** A daemon error without the request around it. */
export const plainReason = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).split("\n")[0]!.replace(/^Request failed: /, "").replace(/ requestType=.*$/, "").slice(0, 200);

/** Why there can be no speech right now, for the settings cards and `!voice`; null when there can. */
export async function voiceProblem(): Promise<string | null> {
  try {
    const { hasKey, speaksText } = (await callPlugin(SPEECH_PLUGIN, "settings.get", {})) as { hasKey?: boolean; speaksText?: boolean };
    if (!speaksText) return "The MiniMax speech plugin is too old for this. Update it.";
    return hasKey ? null : "The MiniMax speech plugin has no API key. Save one in its settings.";
  } catch (error) {
    const why = plainReason(error);
    return /^Plugin is not available/.test(why) ? `Needs the MiniMax speech plugin (${SPEECH_PLUGIN}), installed and enabled on this computer.` : why;
  }
}

/** Whether replies in a conversation (a frame's `thread`) are spoken: its own `!voice on` or `off`, else the bot's switch. */
export const voiceOn = (cfg: ConnectionSettings, thread: string) => cfg.voiceThreads?.[thread] ?? cfg.voiceReplies ?? false;

/** `text` as an MP3. */
export async function speech(text: string): Promise<Buffer> {
  const end = Date.now() + 10 * 60_000;
  while (Date.now() < end) {
    // Paseo ends an RPC after 30 seconds, so the plugin answers null while it is still working and is asked again.
    const { audio } = (await callPlugin(SPEECH_PLUGIN, "speech.speak-text", { text })) as { audio: { base64: string } | null };
    if (audio) return Buffer.from(audio.base64, "base64");
  }
  throw new Error("the speech was not ready after 10 minutes");
}

export async function sendVoice(platform: Platform, thread: string, mp3: Buffer) {
  const { channel, threadId } = splitThread(thread);
  const dir = await mkdtemp(join(tmpdir(), "homebot-voice-"));
  try {
    const path = join(dir, "voice-reply.mp3");
    await writeFile(path, mp3);
    await platform.sendVoice(channel, path, threadId);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The last reply a chat gave in its conversation: not `NO_REPLY`, an answer to something typed in Paseo, or a turn still running. */
export async function lastReply(paseo: PaseoApi, agentId: string): Promise<string | null> {
  const agent = paseo.agents.ref(agentId);
  const running = (await agent.refresh())?.agent.status === "running";
  const { entries } = await agent.timeline.refetch({ direction: "tail", limit: 200, wholeTurns: true });
  const turns = [...new Set(entries.flatMap((e) => e.turnId ?? []))];
  if (running) turns.pop();
  for (const turnId of turns.reverse()) {
    const items = entries.filter((e) => e.turnId === turnId);
    const asked = userTexts(items);
    const text = lastAssistantText(items);
    if (text?.trim() && !isSilent(text) && (!asked.length || framesIn(asked).length)) return text;
  }
  return null;
}
