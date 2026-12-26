import { defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { PlatformName } from "./platform";
import { destination, sendableFile } from "./replies";
import { runsFor } from "./router";

// `slack_send` and `feishu_send`: the same tool, with each platform's own description and channel IDs.

export const sendTool = (platform: PlatformName, { description, channel: channelId, destinations }: { description: string; channel: RegExp; destinations: string }) =>
  defineAgentTool({
    name: `${platform.source}_send`,
    description,
    input: z.object({ to: z.string().default("here"), text: z.string().optional(), file: z.string().optional() }),
    async execute({ to, text, file }, { agent, paseo }) {
      const run = runsFor(agent).find((r) => r.platform.source === platform.source);
      if (!run) return { text: `${platform.name} is not connected for this bot on this host.`, isError: true };
      if (!text && !file) return { text: "Give text, a file, or both.", isError: true };
      try {
        const place = to.trim();
        if (place !== "here" && place !== "dm" && !channelId.test(place)) throw new Error(`Unknown destination ${place}: use ${destinations}`);
        const { channel, threadId } = place === "here" || place === "dm" ? await destination(paseo, agent, run, place) : { channel: place };
        if (file) await run.platform.upload(channel, await sendableFile(run, file), threadId, text);
        else await run.platform.post(channel, text!, threadId);
        return { text: `Posted to ${to === "here" ? channel : to}.` };
      } catch (error) {
        return { text: error instanceof Error ? error.message : String(error), isError: true };
      }
    },
  });
