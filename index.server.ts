import type { PluginServerContext } from "@getpaseo/plugin/server";
import { archiveIdle, botIcon } from "./server/bots";
import { botsOf, cancelSetup, disconnect, startSetup, stopSetups, testMessage as feishuTestMessage, update } from "./server/feishu/setup";
import { capture, closeSelfConnection, currentHandle, onFirstHandle, selfConnectSoon } from "./server/handle";
import { FEISHU } from "./server/feishu/text";
import { registerHooks } from "./server/hooks";
import { withLastingPaseo } from "./server/lasting-paseo";
import { anyConfigured, botList, link, setNotifications, setSettings, stopAll, sync, testMessage } from "./server/router";
import { verify } from "./server/slack/api";
import { SLACK } from "./server/slack/text";
import { voiceProblem } from "./server/voice";
import {
  botsRpc,
  feishuBotsRpc,
  feishuCancelRpc,
  feishuConnectRpc,
  feishuDisconnectRpc,
  feishuSettings,
  feishuTestMessageRpc,
  feishuUpdateRpc,
  iconRpc,
  linkRpc,
  slackSettings,
  testMessageRpc,
  verifyRpc,
  voiceStatusRpc,
} from "./shared/contract";

export default function contribute(host: PluginServerContext) {
  const server = withLastingPaseo(host);
  setNotifications(server.notifications);

  // Invalid settings leave every connector off; hooks keep working.
  const settings = server.registerSettings(slackSettings);
  const apply = (state: Awaited<ReturnType<typeof settings.read>>) => {
    if (state.status !== "ready") console.error("[channels] settings invalid; Slack stays off:", state.error);
    setSettings({ slack: state.status === "ready" ? state.values : null });
    selfConnectSoon(anyConfigured);
  };
  const feishu = server.registerSettings(feishuSettings);
  const applyFeishu = (state: Awaited<ReturnType<typeof feishu.read>>) => {
    if (state.status !== "ready") console.error("[channels] settings invalid; Feishu stays off:", state.error);
    setSettings({ feishu: state.status === "ready" ? state.values : null });
    selfConnectSoon(anyConfigured);
  };
  const unsubscribe = [settings.subscribe(apply), feishu.subscribe(applyFeishu)];
  const readFailed = (error: unknown) => console.error("[channels] settings read failed:", String(error));
  void settings.read().then(apply, readFailed);
  void feishu.read().then(applyFeishu, readFailed);
  onFirstHandle(() => void sync());

  server.handle(botsRpc, async (_input, { paseo }) => (capture(paseo), botList(paseo)));
  server.handle(verifyRpc, async ({ botToken, appToken }, { paseo }) => (capture(paseo), verify(botToken, appToken)));
  server.handle(linkRpc, async ({ botId, userId }, { paseo }) => (capture(paseo), link(botId, userId)));
  server.handle(iconRpc, async ({ botId }, { paseo }) => (capture(paseo), { svg: await botIcon(paseo, botId) }));
  server.handle(testMessageRpc, async ({ botId }, { paseo }) => (capture(paseo), testMessage(botId)));
  server.handle(feishuBotsRpc, async (_input, { paseo }) => (capture(paseo), botsOf(paseo)));
  server.handle(feishuConnectRpc, async ({ botId, existing }, { paseo }) => (capture(paseo), startSetup(paseo, botId, existing)));
  server.handle(feishuCancelRpc, ({ botId }) => cancelSetup(botId));
  server.handle(feishuUpdateRpc, ({ botId, ...change }) => update(botId, change));
  server.handle(feishuDisconnectRpc, ({ botId }) => disconnect(botId));
  server.handle(feishuTestMessageRpc, ({ botId }) => feishuTestMessage(botId));
  server.handle(voiceStatusRpc, async () => ({ problem: await voiceProblem() }));
  registerHooks(server);

  // Side chats idle past their bot's channels.archiveAfterHours (default 3 days) are archived (HOMEBOT_CHANNELS_IDLE_MS is test only).
  const overrideMs = Number(process.env.HOMEBOT_CHANNELS_IDLE_MS) || undefined;
  const defaultIdleMs = 3 * 86_400_000;
  const sweep = setInterval(() => {
    const paseo = currentHandle();
    if (!paseo) return;
    for (const { source } of [SLACK, FEISHU]) archiveIdle(paseo, source, defaultIdleMs, overrideMs).catch((error) => console.error("[channels] idle archive failed:", String(error)));
  }, Math.min(3_600_000, (overrideMs ?? defaultIdleMs) / 2));

  return () => {
    clearInterval(sweep);
    unsubscribe.forEach((stop) => stop());
    stopSetups();
    closeSelfConnection();
    stopAll();
  };
}
