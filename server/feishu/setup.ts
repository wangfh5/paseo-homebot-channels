import { toDataURL } from "qrcode";
import type { BotFeishu, FeishuBot, FeishuSettings } from "../../shared/contract";
import { type LiveBot, liveBots } from "../bots";
import { type PaseoApi, callSelf } from "../handle";
import { feishuConfig, feishuStatus, log } from "../router";
import { welcome } from "../text";
import { clientOptions, connectionCount, lark, plainError, setupError } from "./api";
import { send } from "./platform";

// Connecting a bot by QR code, and the other actions of its Feishu card. The settings hold the app secret, so they
// are written here and never pass through the client.

// All that chatting will need, so that no later version has to ask the owner for more.
const SCOPES = [
  "im:message:send_as_bot",
  "im:message.p2p_msg:readonly",
  "im:message.group_at_msg:readonly",
  "im:message:readonly",
  "im:message.reactions:write_only",
  "im:resource",
  "im:chat:readonly",
];

interface Setup {
  abort: AbortController;
  /** The owner chooses an app they have instead of creating one. */
  existing: boolean;
  /** From when Feishu hands it out until it is scanned. */
  code?: { url: string; qr: string; expiresAt: number };
}
const setups = new Map<string, Setup>();
/** Why the last setup of a bot failed; cleared by its next successful action. */
const errors = new Map<string, string>();

const OK = { ok: true };

export async function botsOf(paseo: PaseoApi): Promise<FeishuBot[]> {
  return (await liveBots(paseo)).map(({ botId, name, slug }) => {
    const cfg = feishuConfig(botId);
    const setup = setups.get(botId);
    const code = setup?.code;
    return {
      botId,
      name,
      slug,
      status: feishuStatus(botId),
      settings: cfg ? { enabled: cfg.enabled, activeTurnBehavior: cfg.activeTurnBehavior, appId: cfg.appId, brand: cfg.brand } : null,
      setup: setup ? { existing: setup.existing, code: code && { url: code.url, qr: code.qr, expiresInSeconds: Math.max(0, Math.round((code.expiresAt - Date.now()) / 1000)) } } : null,
      error: errors.get(botId),
    };
  });
}

// --- settings

async function readSettings() {
  const state = (await callSelf("settings.feishu.read", {})) as { status: string; error?: string; revision: string; values: FeishuSettings };
  if (state.status !== "ready") throw new Error(`the Feishu settings could not be read: ${state.error}`);
  return state;
}

let writes: Promise<unknown> = Promise.resolve();
/** Replaces one bot's settings, or removes them when `change` returns undefined. One write at a time: each needs the revision before it. */
function save(botId: string, change: (cfg: BotFeishu | undefined) => BotFeishu | undefined) {
  const write = writes.then(async () => {
    const { revision, values } = await readSettings();
    const { [botId]: old, ...bots } = values.bots;
    const cfg = change(old);
    if (cfg) bots[botId] = cfg;
    const result = (await callSelf("settings.feishu.write", { revision, values: { bots } })) as { status: string; error?: string };
    if (result.status !== "saved") throw new Error(result.error);
  });
  writes = write.catch(() => {});
  return write;
}

export async function update(botId: string, change: Partial<Pick<BotFeishu, "enabled" | "activeTurnBehavior">>) {
  await save(botId, (cfg) => cfg && { ...cfg, ...change });
  errors.delete(botId);
  return OK;
}

export async function disconnect(botId: string) {
  await save(botId, () => undefined);
  errors.delete(botId);
  return OK;
}

// --- messages to the owner

async function tellOwner(botId: string, markdown: string) {
  const cfg = feishuConfig(botId);
  if (!cfg) throw new Error("Feishu is not connected for this bot on this host");
  const dmChannelId = await send(new (lark().Client)(clientOptions(cfg)), { user: cfg.ownerUserId }, markdown);
  if (dmChannelId !== cfg.dmChannelId) await save(botId, (current) => current && { ...current, dmChannelId });
}

export async function testMessage(botId: string) {
  await tellOwner(botId, "Test message from your bot on Paseo.");
  errors.delete(botId);
  return OK;
}

// --- setup

/** Returns at once; the card follows the setup through `botsOf`. */
export async function startSetup(paseo: PaseoApi, botId: string, existing: boolean) {
  const bot = (await liveBots(paseo)).find((b) => b.botId === botId);
  if (!bot) throw new Error("This bot is not live on this host");
  // Already started, perhaps in another window: that one's code shows here too.
  if (setups.has(botId)) return OK;
  const setup: Setup = { abort: new AbortController(), existing };
  setups.set(botId, setup);
  errors.delete(botId);
  void connect(paseo, bot, setup)
    .catch((error) => {
      if (setup.abort.signal.aborted) return;
      errors.set(botId, setupError(error));
      log(`Feishu setup for ${botId} failed:`, plainError(error));
    })
    .finally(() => setups.get(botId) === setup && setups.delete(botId));
  return OK;
}

export function cancelSetup(botId: string) {
  setups.get(botId)?.abort.abort();
  setups.delete(botId);
  return OK;
}

export function stopSetups() {
  for (const botId of [...setups.keys()]) cancelSetup(botId);
}

async function connect(paseo: PaseoApi, bot: LiveBot, setup: Setup) {
  const { existing, abort: { signal } } = setup;
  // Before an app is created: that the settings can be written, and that there is nothing to overwrite.
  if ((await readSettings()).values.bots[bot.botId]) throw new Error("This bot is already connected");
  if (signal.aborted) return;
  const app = await lark().registerApp({
    // Without it, Feishu's page offers the owner's apps too, and shows what the chosen one gets added.
    createOnly: !existing,
    signal,
    ...(existing ? {} : { appPreset: { name: bot.name, desc: `${bot.name}, a Homebot bot on Paseo` } }),
    addons: { scopes: { tenant: SCOPES }, events: { items: { tenant: ["im.message.receive_v1"] } } },
    onQRCodeReady: ({ url, expireIn }) => {
      const expiresAt = Date.now() + expireIn * 1000;
      toDataURL(url, { errorCorrectionLevel: "L", scale: 6 }).then(
        (qr) => (setup.code = { url, qr, expiresAt }),
        (error) => log("QR code not drawn:", String(error)),
      );
    },
  });
  setup.code = undefined;
  const ownerUserId = app.user_info?.open_id;
  // Never tell the owner to delete an app that may be in use elsewhere.
  const retry = existing ? "Try again." : `Delete the new app ${app.client_id} in Feishu's developer console and try again.`;
  if (!ownerUserId) throw new Error(`Feishu did not say who scanned the code, so the bot would have no owner. Nothing was saved. ${retry}`);
  const cfg: BotFeishu = {
    enabled: true,
    activeTurnBehavior: "steer",
    appId: app.client_id,
    appSecret: app.client_secret,
    brand: app.user_info?.tenant_brand ?? "feishu",
    ownerUserId,
  };
  // Two bots on one app would each get only some of its messages.
  const other = (await liveBots(paseo)).find((b) => feishuConfig(b.botId)?.appId === cfg.appId);
  if (other) throw new Error(`That app is already connected to ${other.name}. Choose another one, or get a new one.`);
  if (existing) {
    const online = await connectionCount(new (lark().Client)(clientOptions(cfg))).catch((error) => (log("connections not counted:", String(error)), 0));
    if (online) throw new Error("Another program or computer is connected to that app right now. Stop it there and try again, or choose another app.");
  }
  await save(bot.botId, () => cfg).catch((error) => {
    throw new Error(`The app could not be saved: ${plainError(error)}. ${retry}`);
  });
  await tellOwner(bot.botId, `Connected to ${bot.name} on Paseo. You are its owner. ${welcome("Feishu", bot.name)}`).catch((error) => {
    throw new Error(`Connected, but the first message to you failed. Try "Send test message". ${plainError(error)}`);
  });
}
