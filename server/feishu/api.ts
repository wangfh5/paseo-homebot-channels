import type * as Lark from "@larksuiteoapi/node-sdk";
import type { BotFeishu } from "../../shared/contract";

// The official SDK, loaded on first use, and the API calls made with it.

let sdk: typeof Lark | null = null;

/** Paseo bundles the SDK into a scope without `__dirname`, which it reads while loading (for its User-Agent), so that comes first. */
export function lark() {
  if (!sdk) {
    (globalThis as { __dirname?: string }).__dirname ??= "/";
    sdk = require("@larksuiteoapi/node-sdk") as typeof Lark;
  }
  return sdk;
}

const nothing = () => {};
/** Every SDK object gets this logger: the SDK's own prints whole failed requests, with the app secret, and whole events. */
const silent = { error: nothing, warn: nothing, info: nothing, debug: nothing, trace: nothing };

export const clientOptions = ({ appId, appSecret, brand }: Pick<BotFeishu, "appId" | "appSecret" | "brand">) => ({
  appId,
  appSecret,
  domain: brand === "lark" ? lark().Domain.Lark : lark().Domain.Feishu,
  logger: silent,
});

/** An SDK failure in one line. Never pass the error object on: a failed request carries the app secret. */
export function plainError(error: unknown): string {
  const e = error as { message?: string; description?: string; response?: { data?: { code?: number; msg?: string } } } | null;
  const data = e?.response?.data;
  return data?.msg ? `${data.msg} (${data.code})` : e?.description || e?.message || "unknown error";
}

/** Why `registerApp` failed. */
export function setupError(error: unknown) {
  const code = (error as { code?: string } | null)?.code;
  if (code === "expired_token") return "The QR code expired before it was used. Get a new one.";
  if (code === "access_denied") return "The app was not approved in Feishu.";
  return plainError(error);
}

/** Sends Markdown to a person, which opens their DM with the bot, and returns the DM's `chat_id`. */
export async function sendToUser(cfg: BotFeishu, openId: string, markdown: string): Promise<string> {
  const card = { schema: "2.0", body: { elements: [{ tag: "markdown", content: markdown }] } };
  const client = new (lark().Client)(clientOptions(cfg));
  const res = await client.im.message
    .create({ params: { receive_id_type: "open_id" }, data: { receive_id: openId, msg_type: "interactive", content: JSON.stringify(card) } })
    .catch((error) => {
      throw new Error(`Feishu refused the message: ${plainError(error)}`);
    });
  if (!res.data?.chat_id) throw new Error(`Feishu refused the message: ${res.msg} (${res.code})`);
  return res.data.chat_id;
}
