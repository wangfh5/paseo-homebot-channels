import type { PluginClientContext } from "@getpaseo/plugin/client";
import { z } from "zod";
import { FeishuPanel, FeishuScreen } from "./client/feishu-screen";
import { SlackPanel, SlackScreen } from "./client/slack-screen";

export default function contribute(client: PluginClientContext) {
  const removers = [
    client.addSettingsScreen({ id: "slack", title: "Slack", icon: "MessageSquare", Component: SlackScreen }),
    // homebot's Bot tab opens this as `homebot-channels/slack`. The panel reads its bot from the workspace; the param
    // is required only because Paseo lists every panel that opens without params in every workspace's "+" menu.
    client.addWorkspacePanel({ id: "slack", title: "Slack", icon: "MessageSquare", locations: ["explorer"], params: z.object({ botId: z.string() }), Component: SlackPanel }),
    client.addSettingsScreen({ id: "feishu", title: "Feishu", icon: "Send", Component: FeishuScreen }),
    client.addWorkspacePanel({ id: "feishu", title: "Feishu", icon: "Send", locations: ["explorer"], params: z.object({ botId: z.string() }), Component: FeishuPanel }),
  ];
  return () => removers.forEach((remove) => remove());
}
