import { type PluginSurfaceProps, type PluginWorkspacePanelProps, type SettingsState, useRpc, useSettings, useWorkspace } from "@getpaseo/plugin/client";
import { ExternalLink, SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch, copyText } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Platform, ScrollView, Text, View } from "react-native";
import type { z } from "zod";
import { type ActiveTurnBehavior, type BotSlack, botsRpc, iconRpc, linkRpc, slackSettings, testMessageRpc, verifyRpc } from "../shared/contract";
import { EVENTS, FIX_SNIPPET, createAppUrl, manifestFor } from "../shared/manifest";
import { downloadPng } from "./web";

type Colors = PluginSurfaceProps["theme"]["colors"];
type Schema = typeof slackSettings.schema;
type Ready = Extract<SettingsState<Schema>, { status: "ready" }>;
type BotsOutput = typeof botsRpc.output;
type Bot = z.output<BotsOutput>[number];
type Done = void | boolean | object;
type Task = () => Promise<Done>;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Settings › Plugins › Homebot channels › Slack: one card per bot that is live on this host. */
export function SlackScreen({ theme }: PluginSurfaceProps) {
  return <SlackCards colors={theme.colors} />;
}

/** The "Slack" tab in a bot workspace's Explorer: the same card, for this workspace's bot only. */
export function SlackPanel({ theme, layout, workspaceId }: PluginWorkspacePanelProps) {
  const botId = useWorkspace(workspaceId, (ws) => {
    const hb = ws.metadata.homebot;
    return hb && typeof hb === "object" && !Array.isArray(hb) && typeof hb.botId === "string" ? hb.botId : null;
  });
  const c = theme.colors;
  return (
    <ScrollView style={{ flex: 1, backgroundColor: c.surface0 }} contentContainerStyle={{ padding: layout.compact ? 12 : 16 }}>
      {botId ? (
        <SlackCards colors={c} botId={botId} />
      ) : (
        <Text style={{ color: c.foregroundMuted, fontSize: 13 }}>This workspace is not a bot.</Text>
      )}
    </ScrollView>
  );
}

/** One card per live bot on this host, or only `botId`'s card. */
function SlackCards({ colors: c, botId }: { colors: Colors; botId?: string }) {
  const state = useSettings(slackSettings);
  const bots = useRpc(botsRpc);
  const query = useQuery({ queryKey: ["homebot-channels.bots"], queryFn: () => bots({}), refetchInterval: 3000 });
  const muted = { color: c.foregroundMuted, fontSize: 13 };
  if (state.status === "loading" || query.isPending) return <Text style={muted}>Loading…</Text>;
  if (state.status !== "ready") {
    return (
      <SettingsSection title="Slack">
        <SettingsCard>
          <SettingsAction label="Settings could not be read" hint={state.error} actionLabel="Reset" onPress={() => void state.reset()} />
        </SettingsCard>
      </SettingsSection>
    );
  }
  if (query.isError) return <Text style={{ ...muted, color: c.statusDanger }}>{message(query.error)}</Text>;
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
        <BotCard key={bot.botId} bot={bot} state={state} colors={c} />
      ))}
      {state.saveError ? <Text style={{ ...muted, color: c.statusDanger }}>{state.saveError}</Text> : null}
    </View>
  );
}

function Note({ children, colors, tone }: { children: ReactNode; colors: Colors; tone?: "danger" | "warning" }) {
  const color = tone === "danger" ? colors.statusDanger : tone === "warning" ? colors.statusWarning : colors.foregroundMuted;
  return <Text style={{ color, fontSize: 13, lineHeight: 18, paddingHorizontal: 16, paddingVertical: 6 }}>{children}</Text>;
}

function statusLine(bot: Bot, saved: BotSlack | undefined) {
  if (!saved) return "Not connected";
  if (!saved.enabled) return "Off";
  const who = `${saved.botName ? `@${saved.botName}` : "Bot"}${saved.team ? ` in ${saved.team}` : ""}`;
  const owner = saved.ownerUserId ? ` · owner ${saved.ownerUserId}` : " · no owner yet";
  if (bot.status.state === "on") return `● On · ${who}${owner}`;
  if (bot.status.state === "error") return "⚠ Error";
  return "○ Connecting…";
}

function BotCard({ bot, state, colors }: { bot: Bot; state: Ready; colors: Colors }) {
  const saved = state.values.bots[bot.botId];
  const [error, setError] = useState("");
  const store = (next: BotSlack | undefined) => {
    const all = { ...state.values.bots };
    if (next) all[bot.botId] = next;
    else delete all[bot.botId];
    return state.save({ ...state.values, bots: all }, state.revision);
  };
  const run = (fn: Task) => () => {
    setError("");
    fn().catch((e) => setError(message(e)));
  };
  const props = { bot, saved: saved!, state, store, run, colors };
  return (
    <SettingsSection title={bot.name}>
      <SettingsCard>
        <SettingsRow label={statusLine(bot, saved)} hint={bot.status.detail} />
        {bot.status.warning ? <Note colors={colors} tone="warning">{bot.status.warning}</Note> : null}
        {!saved ? <Connect {...props} /> : !saved.ownerUserId ? <Claim {...props} /> : <Manage {...props} />}
        {error ? <Note colors={colors} tone="danger">{error}</Note> : null}
      </SettingsCard>
    </SettingsSection>
  );
}

/** Slack wants the app icon as a square PNG or JPG of 512-2000 px; the bot's icon.svg is neither. Web only. */
function IconAction({ bot, run }: Pick<StepProps, "bot" | "run">) {
  const icon = useRpc(iconRpc);
  if (Platform.OS !== "web") return null;
  const save = run(async () => {
    const { svg } = await icon({ botId: bot.botId });
    if (!svg) throw new Error("This bot has no icon.svg");
    await downloadPng(svg, `${bot.slug}-icon-1024.png`);
  });
  return (
    <SettingsAction
      label="App icon for Slack (optional)"
      hint="Then in the app's left menu: Basic Information › Display Information › App icon › Add App Icon"
      actionLabel="Save icon as PNG"
      onPress={save}
    />
  );
}

interface StepProps {
  bot: Bot;
  saved: BotSlack;
  state: Ready;
  store: (next: BotSlack | undefined) => ReturnType<Ready["save"]>;
  run: (fn: Task) => () => void;
  colors: Colors;
}

function Connect({ bot, store, run, colors }: StepProps) {
  const verify = useRpc(verifyRpc);
  const [botToken, setBotToken] = useState("");
  const [appToken, setAppToken] = useState("");
  const [missing, setMissing] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const save = run(async () => {
    setBusy(true);
    try {
      const r = await verify({ botToken, appToken });
      setMissing(r.missingScopes);
      if (r.missingScopes.length) return;
      const { missingScopes: _, ...ids } = r;
      await store({ enabled: true, activeTurnBehavior: "steer", botToken: botToken.trim(), appToken: appToken.trim(), ...ids });
    } finally {
      setBusy(false);
    }
  });
  const prefix = (value: string, want: string) => (value && !value.trim().startsWith(want) ? `Starts with ${want}` : null);
  return (
    <>
      <Note colors={colors}>1. Create the Slack app (once per bot, in the browser):</Note>
      <View style={{ paddingHorizontal: 16, paddingBottom: 6 }}>
        <ExternalLink href={createAppUrl(bot.name, bot.slug)}>{`Open Slack with ${bot.name}'s app`}</ExternalLink>
      </View>
      <Note colors={colors}>
        {"   a. In \"Create an app\", pick your workspace › Next › Create. The settings are already filled in.\n" +
          "   b. In the app's left menu: Install App › Install to [your workspace] › Allow."}
      </Note>
      <IconAction bot={bot} run={run} />
      <SettingsAction
        label="Signed in to the wrong workspace?"
        hint="Copy the manifest and paste it under Create New App › From a manifest"
        actionLabel="Copy manifest"
        onPress={run(() => copyText(JSON.stringify(manifestFor(bot.name, bot.slug), null, 2)))}
      />
      <Note colors={colors}>
        Reusing an app made elsewhere, for example by Orca? Skip step 1 and paste its tokens. Turning on Socket Mode for that app moves its events away from
        Orca.
      </Note>
      <Note colors={colors}>
        {"2. Copy two tokens from the same app page and paste them below:\n" +
          "   a. Left menu: OAuth & Permissions › OAuth Tokens › Bot User OAuth Token › Copy (starts with xoxb-).\n" +
          "   b. Left menu: Basic Information › App-Level Tokens › Generate Token and Scopes › any Token Name › Add Scope: connections:write › Generate › Copy (starts with xapp-)."}
      </Note>
      <View style={{ paddingHorizontal: 16, paddingBottom: 6 }}>
        <ExternalLink href="https://api.slack.com/apps">Your Slack apps (to get back to the app page)</ExternalLink>
      </View>
      <SettingsInput
        label="Bot User OAuth Token"
        hint="OAuth & Permissions › OAuth Tokens"
        placeholder="xoxb-…"
        secureTextEntry
        onChangeText={setBotToken}
        error={prefix(botToken, "xoxb-")}
      />
      <SettingsInput
        label="App-Level Token"
        hint="Basic Information › App-Level Tokens, scope connections:write"
        placeholder="xapp-…"
        secureTextEntry
        onChangeText={setAppToken}
        error={prefix(appToken, "xapp-")}
      />
      <SettingsAction label="3. Check the tokens and the app's permissions" actionLabel="Verify & save" disabled={busy || !botToken || !appToken} onPress={save} />
      {missing.length ? (
        <>
          <Note colors={colors} tone="danger">
            {`The app lacks these permissions: ${missing.join(", ")}. On the app's App Manifest page, merge in the keys below, save, reinstall the app, then verify again. The app must also subscribe to the bot events ${EVENTS.join(", ")}.`}
          </Note>
          <Note colors={colors}>{FIX_SNIPPET}</Note>
          <SettingsAction label="Manifest keys to add" actionLabel="Copy" onPress={run(() => copyText(FIX_SNIPPET))} />
        </>
      ) : null}
    </>
  );
}

function Claim({ bot, saved, state, store, run, colors }: StepProps) {
  const link = useRpc(linkRpc);
  const [pasted, setPasted] = useState("");
  const known = Object.values(state.values.bots).find((b) => b.teamId === saved.teamId && b.ownerUserId)?.ownerUserId;
  const claim = (userId: string) =>
    run(async () => {
      const { dmChannelId } = await link({ botId: bot.botId, userId });
      await store({ ...saved, ownerUserId: userId, dmChannelId });
    });
  // You already own another bot in this Slack workspace: link the same owner without asking, once the connector runs.
  const autoLinked = useRef(false);
  const live = bot.status.state !== "off";
  useEffect(() => {
    if (!known || !live || autoLinked.current) return;
    autoLinked.current = true;
    claim(known)();
  }, [known, live]);
  return (
    <>
      {known ? (
        <Note colors={colors}>{`You own other bots in this Slack workspace, so ${known} is linked as the owner here too…`}</Note>
      ) : (
        <Note colors={colors}>
          {`4. Link yourself as the owner: in Slack, open @${saved.botName || bot.slug} (sidebar › Apps, or search its name), send anything, then press "That's me" below. Until then the bot passes nothing on and replies with these steps.`}
        </Note>
      )}
      {bot.claim ? <SettingsAction label={`Received "${bot.claim.text}" from ${bot.claim.userId}`} actionLabel="That's me" onPress={claim(bot.claim.userId)} /> : null}
      {known ? <SettingsAction label={`You own other bots in this workspace (${known})`} actionLabel="Link" onPress={claim(known)} /> : null}
      <SettingsInput label="Or your Slack member ID" hint="Profile › ⋯ › Copy member ID" placeholder="U…" onChangeText={setPasted} />
      <SettingsAction label="Link that member ID" actionLabel="Link" disabled={!pasted.trim()} onPress={claim(pasted.trim())} />
      <Note colors={colors}>{`Nothing arriving? Check that Event Subscriptions lists ${EVENTS.join(", ")} and Socket Mode is on, then reinstall the app.`}</Note>
      <SettingsAction label="Start over with other tokens" actionLabel="Forget" onPress={run(() => store(undefined))} />
    </>
  );
}

const ACTIVE_TURN_OPTIONS: readonly { label: string; value: ActiveTurnBehavior }[] = [
  { label: "Steer (default)", value: "steer" },
  { label: "Queue", value: "queue" },
  { label: "Interrupt", value: "interrupt" },
];

function Manage({ bot, saved, store, run, colors }: StepProps) {
  const test = useRpc(testMessageRpc);
  return (
    <>
      <SettingsSwitch label="Connected" value={saved.enabled} onValueChange={(enabled) => void store({ ...saved, enabled })} />
      <SettingsSelect
        label="While busy"
        hint="How new Slack messages behave mid-turn (harnesses without steer interrupt instead). stop / 停 always interrupts."
        value={saved.activeTurnBehavior ?? "steer"}
        options={ACTIVE_TURN_OPTIONS}
        onValueChange={(activeTurnBehavior) => void store({ ...saved, activeTurnBehavior })}
      />
      <SettingsAction label="DM the owner from the bot" actionLabel="Send test message" disabled={bot.status.state !== "on"} onPress={run(() => test({ botId: bot.botId }))} />
      <IconAction bot={bot} run={run} />
      <SettingsAction label="Delete the tokens from this host" actionLabel="Forget" onPress={run(() => store(undefined))} />
      <Note colors={colors}>
        {`Run /invite @${saved.botName || bot.slug} in each channel the bot should post to or listen in. If @mentions there get no answer, the app's Event Subscriptions must list ${EVENTS.join(", ")}. Revoking the tokens in Slack is the real kill switch.`}
      </Note>
    </>
  );
}
