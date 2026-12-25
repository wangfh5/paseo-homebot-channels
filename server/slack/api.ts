import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { SCOPES } from "../../shared/manifest";
import { chunk } from "../text";
import { appIdOf, neutralize } from "./text";

/** Test only: a fake Slack's Web API base. Production daemons never set it. */
const base = () => process.env.HOMEBOT_CHANNELS_SLACK_API || "https://slack.com/api";

export class SlackError extends Error {
  constructor(
    readonly code: string,
    method: string,
  ) {
    super(`Slack ${method}: ${code}`);
  }
}

/** Errors that no retry fixes; the connector stops until the settings change. */
export const PERMANENT = new Set(["invalid_auth", "not_authed", "token_revoked", "account_inactive", "not_allowed_token_type", "missing_scope"]);

type Result = Record<string, unknown> & { scopes: string | null };

/** An abort signal that fires after `ms`; its timer does not keep the process alive. */
function deadline(ms: number) {
  const abort = new AbortController();
  setTimeout(() => abort.abort(), ms).unref();
  return abort.signal;
}

/** One Web API call, form-encoded (every method accepts it). A 429 is retried twice after `Retry-After`. */
export async function call(token: string, method: string, args: Record<string, unknown> = {}): Promise<Result> {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(args)) if (v !== undefined) body.set(k, typeof v === "string" ? v : JSON.stringify(v));
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${base()}/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: deadline(30_000),
    });
    if (res.status === 429 && attempt < 2) {
      await new Promise((r) => setTimeout(r, Math.min(60, Number(res.headers.get("retry-after")) || 1) * 1000));
      continue;
    }
    const data = (await res.json().catch(() => ({ ok: false, error: `http_${res.status}` }))) as Record<string, unknown>;
    if (data.ok !== true) throw new SlackError(String(data.error ?? `http_${res.status}`), method);
    return { ...data, scopes: res.headers.get("x-oauth-scopes") };
  }
}

/** Posts Markdown in chunks; returns the channel Slack posted to (a `D…` id when `channel` was a user). */
export async function post(token: string, channel: string, markdown: string, threadTs?: string) {
  let posted = channel;
  for (const part of chunk(neutralize(markdown))) {
    const res = await call(token, "chat.postMessage", {
      channel,
      thread_ts: threadTs,
      markdown_text: part,
      unfurl_links: false,
      unfurl_media: false,
    });
    posted = String(res.channel ?? channel);
  }
  return posted;
}

export const MARKS = { seen: "eyes", done: "white_check_mark", failed: "x", stopped: "black_square_for_stop" } as const;

export async function react(token: string, channel: string, ts: string, mark: keyof typeof MARKS, remove = false) {
  try {
    await call(token, remove ? "reactions.remove" : "reactions.add", { channel, timestamp: ts, name: MARKS[mark] });
  } catch (error) {
    if (!(error instanceof SlackError && /already_reacted|no_reaction/.test(error.code))) throw error;
  }
}

/** Swaps 👀 for the final mark. */
export async function finish(token: string, channel: string, ts: string, mark: "done" | "failed" | "stopped") {
  await react(token, channel, ts, "seen", true).catch(() => {});
  await react(token, channel, ts, mark);
}

export interface SlackMessage {
  ts: string;
  user?: string;
  bot_id?: string;
  text?: string;
  files?: { name?: string }[];
}

/** A thread's first `max` messages (at most 1,000), oldest first, root included. */
export async function replies(token: string, channel: string, rootTs: string, max = 1000) {
  const out: SlackMessage[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 5; page++) {
    const res = await call(token, "conversations.replies", { channel, ts: rootTs, limit: Math.min(max, 200), cursor });
    out.push(...((res.messages as SlackMessage[] | undefined) ?? []));
    cursor = (res.response_metadata as { next_cursor?: string } | undefined)?.next_cursor || undefined;
    if (!cursor || out.length >= max) break;
  }
  return out;
}

const names = new Map<string, string>();
/** A channel's name for titles; its ID when Slack will not say. */
export async function channelName(token: string, channel: string) {
  if (!names.has(channel)) {
    const res = await call(token, "conversations.info", { channel }).catch(() => null);
    const name = (res?.channel as { name?: string } | undefined)?.name;
    if (!name) return channel;
    names.set(channel, name);
  }
  return names.get(channel)!;
}

/** Only Slack's own hosts get the bot token (and the fake Slack in tests). */
function slackHost(url: URL) {
  if (url.protocol === "https:" && (url.hostname === "slack.com" || url.hostname.endsWith(".slack.com"))) return true;
  return !!process.env.HOMEBOT_CHANNELS_SLACK_API && url.origin === new URL(base()).origin;
}

/** A file the owner sent, at most `max` bytes, following redirects only within Slack. */
export async function download(token: string, href: string, max: number) {
  let url = new URL(href);
  for (let hop = 0; hop < 3; hop++) {
    if (!slackHost(url)) throw new Error(`not a Slack file address (${url.hostname})`);
    const res = await fetch(url, { headers: { authorization: `Bearer ${token}` }, redirect: "manual", signal: deadline(120_000) });
    const next = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (next) {
      url = new URL(next, url);
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (Number(res.headers.get("content-length") ?? 0) > max) throw new Error("too large");
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > max) throw new Error("too large");
    return bytes;
  }
  throw new Error("too many redirects");
}

/** Uploads a local file (upload v2) to a conversation ID, optionally in a thread with a comment. */
export async function upload(token: string, channel: string, path: string, threadTs?: string, comment?: string) {
  const info = await stat(path);
  if (!info.isFile() || info.size > 100 * 1024 * 1024) throw new Error(`${path} is not a regular file of at most 100 MB`);
  const bytes = await readFile(path);
  const filename = basename(path);
  const { upload_url, file_id } = await call(token, "files.getUploadURLExternal", { filename, length: String(bytes.length) });
  const res = await fetch(String(upload_url), { method: "POST", body: bytes, signal: deadline(300_000) });
  if (!res.ok) throw new Error(`Slack upload failed: HTTP ${res.status}`);
  await call(token, "files.completeUploadExternal", { files: [{ id: file_id, title: filename }], channel_id: channel, thread_ts: threadTs, initial_comment: comment });
}

const BOT_TOKEN_TEXT: Record<string, string> = {
  invalid_auth: "Bot token rejected: reinstall the app and copy the Bot User OAuth Token again",
  token_revoked: "That bot token was revoked: reinstall the app and copy the new one",
  account_inactive: "That bot token belongs to an app that was removed or deactivated",
  not_allowed_token_type: "That's not a bot token (xoxb-…)",
};
const APP_TOKEN_TEXT: Record<string, string> = {
  invalid_auth: "App-level token rejected: generate a new one under Basic Information › App-Level Tokens",
  token_revoked: "That app-level token was revoked: generate a new one",
  not_allowed_token_type: "That's not an app-level token (xapp-…)",
  missing_scope: "Generate the app-level token with the connections:write scope",
};

/** Plain words for a Slack error, for the status line and Verify. */
export function plainError(error: unknown, token: "bot" | "app") {
  const code = error instanceof SlackError ? error.code.replace("not_authed", "invalid_auth") : null;
  const text = code && (token === "bot" ? BOT_TOKEN_TEXT : APP_TOKEN_TEXT)[code];
  return text || (code ? `Slack said ${code}` : `Slack could not be reached (${error instanceof Error ? error.message : String(error)})`);
}

/** Checks both tokens and the granted scopes before anything is saved. Throws plain words. */
export async function verify(botToken: string, appToken: string) {
  if (!botToken.startsWith("xoxb-")) throw new Error("The Bot User OAuth Token starts with xoxb-");
  const appId = appIdOf(appToken);
  if (!appId) throw new Error("The App-Level Token starts with xapp- (Basic Information › App-Level Tokens)");
  const auth = await call(botToken, "auth.test").catch((error) => {
    throw new Error(plainError(error, "bot"));
  });
  await call(appToken, "apps.connections.open").catch((error) => {
    throw new Error(plainError(error, "app"));
  });
  const granted = new Set((auth.scopes ?? "").split(",").map((s) => s.trim()));
  return {
    teamId: String(auth.team_id),
    team: String(auth.team ?? auth.team_id),
    botUserId: String(auth.user_id),
    botName: String(auth.user ?? ""),
    appId,
    missingScopes: SCOPES.filter((s) => !granted.has(s)),
  };
}
