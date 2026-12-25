import type { PluginServerContext } from "@getpaseo/plugin/server";
import { homebotOf } from "./bots";
import { capture } from "./handle";
import { FEISHU_NOTE, feishuSend, scheduleNote } from "./feishu/agent";
import { permissionBefore, turnAfter } from "./replies";
import { configuredOn, sync } from "./router";
import { SLACK_NOTE, slackSend } from "./slack/agent";

/** A failing hook body is logged and changes nothing; a bot chat must never fail to open because of a chat platform. */
function safe<A extends unknown[], R>(name: string, fn: (...args: A) => Promise<R>) {
  return async (...args: A): Promise<R | undefined> => {
    try {
      return await fn(...args);
    } catch (error) {
      console.error(`[channels] ${name} failed:`, error instanceof Error ? error.message : String(error));
      return undefined;
    }
  };
}

export function registerHooks(server: PluginServerContext) {
  server.addHook(
    "agent.open.before",
    safe("agent.open.before", async ({ request }, { paseo }) => {
      capture(paseo);
      const hb = homebotOf(request.metadata);
      if (!hb || request.purpose === "history" || request.labels["paseo.parent-agent-id"]) return;
      const { slack, feishu } = configuredOn(hb.botId);
      if (!slack && !feishu) return;
      return {
        ...request,
        appendSystemPrompt: [...(request.appendSystemPrompt ?? []), ...(slack ? [SLACK_NOTE] : []), ...(feishu ? [FEISHU_NOTE, scheduleNote(slack)] : [])],
        tools: [...(request.tools ?? []), ...(slack ? [slackSend] : []), ...(feishu ? [feishuSend] : [])],
      };
    }),
  );

  // Hooks run in the daemon's order; chat platform I/O is never awaited inside them.
  server.addHook(
    "agent.turn.after",
    safe("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
      capture(paseo);
      void turnAfter(paseo, agent, turnId, outcome).catch((error) => console.error("[channels] reply failed:", String(error)));
    }),
  );

  server.addHook(
    "agent.permission.before",
    safe("agent.permission.before", async ({ agent, request }, { paseo }) => {
      capture(paseo);
      void permissionBefore(paseo, agent, request).catch((error) => console.error("[channels] permission notice failed:", String(error)));
    }),
  );

  // A bot created, adopted, retired or moved: connectors follow the live bot workspaces.
  for (const name of ["workspace.create.after", "workspace.archive.after"] as const) {
    server.addHook(
      name,
      safe(name, async ({ workspace }, { paseo }) => {
        capture(paseo);
        if (homebotOf(workspace.metadata)) void sync();
      }),
    );
  }
}
