import type { BotFeishu, BotSlack } from "../shared/contract";
import { callPlugin } from "./handle";

// Changing this plugin's own settings from server code, which the SDK only lets read: through the daemon, like an app.

interface Bots {
  slack: BotSlack;
  feishu: BotFeishu;
}

export async function readSettings<S extends keyof Bots>(source: S) {
  const state = (await callPlugin("homebot-channels", `settings.${source}.read`, {})) as { status: string; error?: string; revision: string; values: { bots: Record<string, Bots[S]> } };
  if (state.status !== "ready") throw new Error(`the ${source === "slack" ? "Slack" : "Feishu"} settings could not be read: ${state.error}`);
  return state;
}

let writes: Promise<unknown> = Promise.resolve();
/** Replaces one bot's settings, or removes them when `change` returns undefined. One write at a time: each needs the revision before it. */
export function saveBot<S extends keyof Bots>(source: S, botId: string, change: (cfg: Bots[S] | undefined) => Bots[S] | undefined) {
  const write = writes.then(async () => {
    const { revision, values } = await readSettings(source);
    const { [botId]: old, ...bots } = values.bots;
    const cfg = change(old);
    if (cfg) bots[botId] = cfg;
    const result = (await callPlugin("homebot-channels", `settings.${source}.write`, { revision, values: { bots } })) as { status: string; error?: string };
    if (result.status !== "saved") throw new Error(result.error ?? `the settings were not saved (${result.status})`);
  });
  writes = write.catch(() => {});
  return write;
}
