import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SlackPanel, SlackScreen } from "./client/slack-screen";

export default function contribute(client: PluginClientContext) {
  const removers = [
    client.addSettingsScreen({ id: "slack", title: "Slack", icon: "MessageSquare", Component: SlackScreen }),
    // homebot's Bot tab opens this as `homebot-channels/slack`.
    client.addWorkspacePanel({ id: "slack", title: "Slack", icon: "MessageSquare", locations: ["explorer"], Component: SlackPanel }),
  ];
  return () => removers.forEach((remove) => remove());
}
