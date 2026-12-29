import { type PluginSurfaceProps, type PluginWorkspacePanelProps, useRpc } from "@getpaseo/plugin/client";
import { ExternalLink, SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Image, Text, View } from "react-native";
import { type FeishuBot, feishuBotsRpc, feishuCancelRpc, feishuConnectRpc, feishuDisconnectRpc, feishuTestMessageRpc, feishuUpdateRpc } from "../shared/contract";
import { BotPanel, type Colors, IconAction, Note, VoiceReplies, WhileBusy, message } from "./common";

/** Settings › Plugins › Homebot channels › Feishu: one card per bot that is live on this host. */
export function FeishuScreen({ theme }: PluginSurfaceProps) {
  return <FeishuCards colors={theme.colors} />;
}

/** The "Feishu" tab in a bot workspace's Explorer: the same card, for this workspace's bot only. */
export function FeishuPanel(props: PluginWorkspacePanelProps) {
  return <BotPanel {...props} Cards={FeishuCards} />;
}

/** One card per live bot on this host, or only `botId`'s card. */
function FeishuCards({ colors, botId }: { colors: Colors; botId?: string }) {
  const bots = useRpc(feishuBotsRpc);
  const query = useQuery({ queryKey: ["homebot-channels.feishu-bots"], queryFn: () => bots({}), refetchInterval: 2000 });
  const muted = { color: colors.foregroundMuted, fontSize: 13 };
  if (query.isPending) return <Text style={muted}>Loading…</Text>;
  if (query.isError) return <Text style={{ ...muted, color: colors.statusDanger }}>{message(query.error)}</Text>;
  const shown = botId ? query.data.filter((bot) => bot.botId === botId) : query.data;
  if (!shown.length) {
    return (
      <Text style={muted}>
        {botId ? "This bot is not live on this host." : "No homebot bots on this host yet. Create a bot first, then connect it here."}
      </Text>
    );
  }
  return (
    <View style={{ gap: 16 }}>
      {shown.map((bot) => (
        <BotCard key={bot.botId} bot={bot} refresh={query.refetch} colors={colors} />
      ))}
    </View>
  );
}

function statusLine({ settings, setup, status }: FeishuBot) {
  if (!settings) return !setup ? "Not connected" : setup.code ? "Waiting for you to scan" : "Connecting…";
  if (!settings.enabled) return "Off";
  if (status.state === "on") return `● On · app ${settings.appId}`;
  if (status.state === "error") return "⚠ Error";
  return "○ Connecting…";
}

type Done = unknown;

interface StepProps {
  bot: FeishuBot;
  busy: boolean;
  /** Runs an action, shows its error, and reloads the card. */
  run: (action: () => Promise<Done>) => () => void;
  colors: Colors;
}

function BotCard({ bot, refresh, colors }: { bot: FeishuBot; refresh: () => Promise<Done>; colors: Colors }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const run: StepProps["run"] = (action) => async () => {
    setError("");
    setBusy(true);
    try {
      await action();
    } catch (e) {
      setError(message(e));
    }
    await refresh();
    setBusy(false);
  };
  const shown = error || bot.error;
  const props = { bot, busy, run, colors };
  return (
    <SettingsSection title={bot.name}>
      <SettingsCard>
        <SettingsRow label={statusLine(bot)} hint={bot.status.detail} />
        {bot.status.warning ? <Note colors={colors} tone="warning">{bot.status.warning}</Note> : null}
        {bot.settings ? <Manage {...props} settings={bot.settings} /> : bot.setup ? <Scan {...props} setup={bot.setup} /> : <Connect {...props} />}
        {shown ? <Note colors={colors} tone="danger">{shown}</Note> : null}
      </SettingsCard>
    </SettingsSection>
  );
}

function Connect({ bot, busy, run, colors }: StepProps) {
  const connect = useRpc(feishuConnectRpc);
  return (
    <>
      <SettingsAction label="Connect to Feishu" hint="Scan a QR code with Feishu on your phone" actionLabel="Get QR code" disabled={busy} onPress={run(() => connect({ botId: bot.botId }))} />
      <Note colors={colors}>{`This creates a new Feishu app for ${bot.name}, already set up. Whoever scans the code becomes the bot's owner.`}</Note>
      <SettingsAction
        label="Already have a Feishu app for this bot?"
        hint="Choose it after scanning. Do not take one that another program or computer uses: messages would get lost."
        actionLabel="Use existing app"
        disabled={busy}
        onPress={run(() => connect({ botId: bot.botId, existing: true }))}
      />
      <IconAction bot={bot} run={run} label="App icon for Feishu (optional)" hint="Feishu does not take it over by itself. Add it in the developer console once the bot is connected." />
    </>
  );
}

function Scan({ bot, busy, run, colors, setup: { code, existing } }: StepProps & { setup: NonNullable<FeishuBot["setup"]> }) {
  const cancel = useRpc(feishuCancelRpc);
  const left = code?.expiresInSeconds ?? 0;
  return (
    <>
      {code ? (
        <>
          <Note colors={colors}>{`Scan this with Feishu on your phone and ${existing ? "choose your app" : "confirm the new app"}. The bot then sends you a message.`}</Note>
          <View style={{ paddingHorizontal: 16, paddingVertical: 6, gap: 10, alignItems: "flex-start" }}>
            <Image source={{ uri: code.qr }} style={{ width: 264, height: 264, borderRadius: 8 }} accessibilityLabel="QR code that connects the Feishu app" />
            <ExternalLink href={code.url}>Or open this link, for example on the phone itself</ExternalLink>
          </View>
        </>
      ) : (
        <Note colors={colors}>Waiting for Feishu…</Note>
      )}
      <SettingsAction
        label={code ? `Expires in ${left >= 60 ? `${Math.ceil(left / 60)} min` : `${left} s`}` : "Stop connecting"}
        actionLabel="Cancel"
        disabled={busy}
        onPress={run(() => cancel({ botId: bot.botId }))}
      />
    </>
  );
}

function Manage({ bot, busy, run, colors, settings }: StepProps & { settings: NonNullable<FeishuBot["settings"]> }) {
  const update = useRpc(feishuUpdateRpc);
  const test = useRpc(feishuTestMessageRpc);
  const disconnect = useRpc(feishuDisconnectRpc);
  const { botId } = bot;
  const consoleUrl = `https://open.${settings.brand === "lark" ? "larksuite.com" : "feishu.cn"}/app/${settings.appId}`;
  return (
    <>
      <SettingsSwitch label="Connected" value={settings.enabled} disabled={busy} onValueChange={(enabled) => run(() => update({ botId, enabled }))()} />
      <WhileBusy platform="Feishu" value={settings.activeTurnBehavior} onChange={(activeTurnBehavior) => run(() => update({ botId, activeTurnBehavior }))()} />
      <VoiceReplies commandPrefix="/" value={settings.voiceReplies ?? false} disabled={busy} onChange={(voiceReplies) => run(() => update({ botId, voiceReplies }))()} />
      <SettingsAction label="Message the owner from the bot" actionLabel="Send test message" disabled={busy || bot.status.state !== "on"} onPress={run(() => test({ botId }))} />
      <SettingsAction
        label="Delete the app's credentials from this host"
        hint="The app itself stays in Feishu, and you can connect it again."
        actionLabel="Disconnect"
        disabled={busy}
        onPress={run(() => disconnect({ botId }))}
      />
      <IconAction bot={bot} run={run} label="App icon for Feishu (optional)" hint="Then in the developer console, linked below: Credentials & Basic Info › App icon" />
      <Note colors={colors}>
        {`DM ${bot.name} in Feishu to talk to it, or add it to a group and @mention it there. A schedule whose prompt ends with "Feishu: dm" posts its results to your DM.`}
      </Note>
      <Note colors={colors}>
        Do not connect this app anywhere else: Feishu gives each message to only one of an app's connections.
      </Note>
      <View style={{ paddingHorizontal: 16, paddingBottom: 6 }}>
        <ExternalLink href={consoleUrl}>Open the app in Feishu's developer console</ExternalLink>
      </View>
    </>
  );
}
