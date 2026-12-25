import type * as Lark from "@larksuiteoapi/node-sdk";
import type { BotFeishu } from "../../shared/contract";

// The official SDK, loaded on first use, and what every API call needs. Only type imports from other files, so
// `node --test` loads it.

let sdk: typeof Lark | null = null;

/** Paseo bundles the SDK into a scope without `__dirname`, which it reads while loading (for its User-Agent), so that comes first. */
export function lark() {
  if (!sdk) {
    (globalThis as { __dirname?: string }).__dirname ??= "/";
    sdk = require("@larksuiteoapi/node-sdk") as typeof Lark;
    // It has no timeout of its own, and a request that hangs would hold up its conversation.
    sdk.defaultHttpInstance.defaults.timeout = 30_000;
    // Test only: a fake Feishu's address, which production daemons never set. Not a `domain`: the SDK takes its port for a path parameter.
    const fake = process.env.HOMEBOT_CHANNELS_FEISHU_API;
    if (fake) sdk.defaultHttpInstance.interceptors.request.use((req) => ({ ...req, url: req.url?.replace(/^https:\/\/(open|accounts)\.feishu\.cn/, fake) }) as typeof req);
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

type Refusal = { code?: number; msg?: string };

/** What Feishu answered to a failed request; a download's answer comes as bytes. */
function refusal(error: unknown): Refusal | undefined {
  const data = (error as { response?: { data?: Refusal | Buffer } } | null)?.response?.data;
  if (!Buffer.isBuffer(data)) return data;
  try {
    return JSON.parse(data.toString()) as Refusal;
  } catch {
    return undefined;
  }
}

/** An SDK failure in one line. Never pass the error object on: a failed request carries the app secret. */
export function plainError(error: unknown): string {
  const e = error as { message?: string; description?: string } | null;
  const data = refusal(error);
  return data?.msg ? `${data.msg} (${data.code})` : e?.description || e?.message || "unknown error";
}

/** How many long connections an app has right now, on any computer and from any program. Needs no permission. */
export const connectionCount = async (client: Lark.Client) =>
  (await call<{ online_instance_cnt: number }>(() => client.request({ method: "GET", url: "/open-apis/event/v1/connection" }))).online_instance_cnt;

/** Why `registerApp` failed. */
export function setupError(error: unknown) {
  const code = (error as { code?: string } | null)?.code;
  if (code === "expired_token") return "The QR code expired before it was used. Get a new one.";
  if (code === "access_denied") return "The app was not approved in Feishu.";
  return plainError(error);
}

/** A failed call, without the request. `code` is Feishu's own, or null when it did not answer. */
export class FeishuError extends Error {
  readonly code: number | null;
  constructor(code: number | null, detail: string) {
    super(`Feishu: ${detail}`);
    this.code = code;
  }
}

/** Too many requests: for the app, or for one chat (5 messages a second). */
const RATE_LIMITS = [99991400, 230020];

/** Runs one SDK call and returns its data. A rate limit is retried twice. */
export async function call<T>(request: () => Promise<{ code?: number; msg?: string; data?: T }>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const res = await request().catch((error) => ({ code: refusal(error)?.code ?? null, msg: plainError(error), data: undefined }));
    if (res.code === 0) return res.data as T;
    if (attempt === 3 || !RATE_LIMITS.includes(res.code ?? 0)) throw new FeishuError(res.code ?? null, res.msg ?? "unknown error");
    await new Promise((r) => setTimeout(r, attempt * 1000));
  }
}
