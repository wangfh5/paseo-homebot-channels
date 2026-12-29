import { defineRpc } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";

// Test only: the two RPCs of paseo-minimax-tts that voice replies use, and `test.set` to steer them.

const state = z.object({
  hasKey: z.boolean(),
  /** A version from before `speech.speak-text`. */
  old: z.boolean(),
  /** What every text sounds like, in base64. */
  mp3: z.string(),
  /** How long a text takes that contains the word "slowly". */
  slowMs: z.number(),
});
const now: z.output<typeof state> = { hasKey: false, old: false, mp3: "", slowMs: 0 };
/** Each text once, however often it was asked for. */
const texts: string[] = [];

const contracts = {
  set: defineRpc({ name: "test.set", input: state.partial(), output: z.object({ texts: z.array(z.string()) }) }),
  settings: defineRpc({ name: "settings.get", input: z.object({}), output: z.object({ hasKey: z.boolean(), speaksText: z.boolean().optional() }) }),
  speak: defineRpc({ name: "speech.speak-text", input: z.object({ text: z.string().trim().min(1).max(10_000) }), output: z.object({ audio: z.object({ base64: z.string(), mimeType: z.literal("audio/mpeg") }).nullable() }) }),
};

export default function contribute(server: PluginServerContext) {
  server.handle(contracts.set, (change) => (Object.assign(now, change), { texts }));
  server.handle(contracts.settings, () => (now.old ? { hasKey: now.hasKey } : { hasKey: now.hasKey, speaksText: true }));
  server.handle(contracts.speak, async ({ text }) => {
    if (!now.hasKey) throw new Error("Save a MiniMax API key in settings first");
    if (/voice-fails/.test(text)) throw new Error("MiniMax HTTP 500");
    if (!texts.includes(text)) {
      texts.push(text);
      if (/slowly/.test(text)) await new Promise((r) => setTimeout(r, now.slowMs));
      // Not ready yet: the caller has to ask again.
      return { audio: null };
    }
    return { audio: { base64: now.mp3, mimeType: "audio/mpeg" as const } };
  });
  return () => {};
}
