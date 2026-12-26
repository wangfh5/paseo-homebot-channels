import { type PluginSurfaceProps, type PluginWorkspacePanelProps, useRpc, useWorkspace } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsSelect } from "@getpaseo/plugin/client/ui";
import type { ComponentType, ReactNode } from "react";
import { Platform, ScrollView, Text } from "react-native";
import { type ActiveTurnBehavior, iconRpc } from "../shared/contract";
import { downloadPng } from "./web";

// What the Slack and Feishu screens share.

export type Colors = PluginSurfaceProps["theme"]["colors"];

export const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A tab in a bot workspace's Explorer: a platform's card for this workspace's bot only. */
export function BotPanel({ theme, layout, workspaceId, Cards }: PluginWorkspacePanelProps & { Cards: ComponentType<{ colors: Colors; botId?: string }> }) {
  const botId = useWorkspace(workspaceId, (ws) => {
    const hb = ws.metadata.homebot;
    return hb && typeof hb === "object" && !Array.isArray(hb) && typeof hb.botId === "string" ? hb.botId : null;
  });
  const c = theme.colors;
  return (
    <ScrollView style={{ flex: 1, backgroundColor: c.surface0 }} contentContainerStyle={{ padding: layout.compact ? 12 : 16 }}>
      {botId ? <Cards colors={c} botId={botId} /> : <Text style={{ color: c.foregroundMuted, fontSize: 13 }}>This workspace is not a bot.</Text>}
    </ScrollView>
  );
}

export function Note({ children, colors, tone }: { children: ReactNode; colors: Colors; tone?: "danger" | "warning" }) {
  const color = tone === "danger" ? colors.statusDanger : tone === "warning" ? colors.statusWarning : colors.foregroundMuted;
  return <Text style={{ color, fontSize: 13, lineHeight: 18, paddingHorizontal: 16, paddingVertical: 6 }}>{children}</Text>;
}

/** Saves the bot's icon.svg as a square 1024 px PNG, which both platforms take as an app icon. Web only. */
export function IconAction({ bot, run, label, hint }: {
  bot: { botId: string; slug: string };
  run: (action: () => Promise<void>) => () => void;
  label: string;
  hint: string;
}) {
  const icon = useRpc(iconRpc);
  if (Platform.OS !== "web") return null;
  const save = run(async () => {
    const { svg } = await icon({ botId: bot.botId });
    if (!svg) throw new Error("This bot has no icon.svg");
    await downloadPng(svg, `${bot.slug}-icon-1024.png`);
  });
  return <SettingsAction label={label} hint={hint} actionLabel="Save icon as PNG" onPress={save} />;
}

const ACTIVE_TURN_OPTIONS: readonly { label: string; value: ActiveTurnBehavior }[] = [
  { label: "Steer (default)", value: "steer" },
  { label: "Queue", value: "queue" },
  { label: "Interrupt", value: "interrupt" },
];

export function WhileBusy({ platform, value, onChange }: { platform: string; value: ActiveTurnBehavior; onChange: (value: ActiveTurnBehavior) => void }) {
  return (
    <SettingsSelect
      label="While busy"
      hint={`How new ${platform} messages behave mid-turn (harnesses without steer interrupt instead). stop / 停 always interrupts.`}
      value={value}
      options={ACTIVE_TURN_OPTIONS}
      onValueChange={onChange}
    />
  );
}
