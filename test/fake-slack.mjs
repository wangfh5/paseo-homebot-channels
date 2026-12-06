// Dev-only fake Slack: the Web API methods the plugin calls plus a Socket Mode endpoint. The plugin reaches it
// through the test-only HOMEBOT_CHANNELS_SLACK_API variable. Never talks to slack.com.
import { createServer } from "node:http";
import { WebSocketServer } from "ws";

export const TEAM = "T0TEST";
export const BOT_USER = "U0BOT";
export const APP_ID = "A0TEST";
export const DM = "D0DM1";
export const CHAN = "C0CHAN";
/** A channel the bot was not invited to. */
export const NOT_IN = "C0NOTIN";
export const ALL_SCOPES = "chat:write,im:history,channels:history,groups:history,channels:read,groups:read,reactions:write,files:read,files:write";

export async function startFakeSlack() {
  const fake = {
    calls: [],
    /** Scopes reported by auth.test, per bot token. */
    scopes: (token) => (token.includes("missing") ? "chat:write,im:history" : ALL_SCOPES),
    /** An error code that apps.connections.open returns instead of a URL, if set. */
    openError: null,
    /** Overrides hello.num_connections (else the number of open sockets). */
    numConnections: null,
    reactions: new Map(),
    sockets: new Set(),
    acks: new Set(),
    connects: 0,
    /** Every message per channel, the owner's and the bot's: conversations.replies reads it. */
    messages: new Map(),
    /** Files the plugin may download, by name: { bytes, mimetype }. */
    files: new Map(),
    /** Completed uploads: { channel_id, thread_ts, initial_comment, bytes, filename }. */
    uploads: [],
  };
  const pending = new Map();
  const store = (channel, m) => {
    const list = fake.messages.get(channel) ?? [];
    fake.messages.set(channel, list);
    list.push(m);
  };
  let seq = 0;
  const nextTs = () => `${Math.floor(Date.now() / 1000)}.${String(++seq).padStart(6, "0")}`;

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (req.url.startsWith("/upload/")) {
      const id = req.url.slice("/upload/".length);
      if (!pending.has(id)) return res.writeHead(404).end();
      pending.get(id).bytes = raw;
      return res.writeHead(200).end("OK");
    }
    if (req.url.startsWith("/files/")) {
      const file = fake.files.get(decodeURIComponent(req.url.slice("/files/".length)));
      if (!token.startsWith("xoxb-") || !file) return res.writeHead(404).end();
      res.writeHead(200, { "content-type": file.mimetype });
      return res.end(file.bytes);
    }
    const args = Object.fromEntries(new URLSearchParams(raw.toString()));
    const method = req.url.replace(/^\/api\//, "").split("?")[0];
    fake.calls.push({ method, args, token, at: Date.now() });
    const send = (body, headers = {}) => {
      res.writeHead(200, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    const isBot = token.startsWith("xoxb-") && !token.includes("bad");
    const isApp = token.startsWith("xapp-") && !token.includes("bad");
    switch (method) {
      case "auth.test":
        if (!isBot) return send({ ok: false, error: "invalid_auth" });
        return send({ ok: true, team_id: TEAM, team: "Test Team", user_id: BOT_USER, user: "testbot", bot_id: "B0BOT" }, { "x-oauth-scopes": fake.scopes(token) });
      case "apps.connections.open":
        if (token.startsWith("xoxb-")) return send({ ok: false, error: "not_allowed_token_type" });
        if (!isApp) return send({ ok: false, error: "invalid_auth" });
        if (fake.openError) return send({ ok: false, error: fake.openError });
        return send({ ok: true, url: `ws://127.0.0.1:${server.address().port}/ws?n=${++fake.connects}` });
      case "chat.postMessage": {
        if (!isBot) return send({ ok: false, error: "invalid_auth" });
        const channel = /^[UW]/.test(args.channel) ? DM : args.channel;
        if (channel === NOT_IN) return send({ ok: false, error: "not_in_channel" });
        const ts = nextTs();
        store(channel, { ts, thread_ts: args.thread_ts, user: BOT_USER, bot_id: "B0BOT", text: args.markdown_text });
        return send({ ok: true, channel, ts });
      }
      case "conversations.replies": {
        const all = (fake.messages.get(args.channel) ?? []).filter((m) => m.ts === args.ts || m.thread_ts === args.ts).sort((a, b) => Number(a.ts) - Number(b.ts));
        const from = Number(args.cursor ?? 0);
        const limit = Number(args.limit ?? 100);
        const more = from + limit < all.length;
        return send({ ok: true, messages: all.slice(from, from + limit), has_more: more, response_metadata: { next_cursor: more ? String(from + limit) : "" } });
      }
      case "conversations.info":
        return send(args.channel === CHAN ? { ok: true, channel: { id: CHAN, name: "general" } } : { ok: false, error: "channel_not_found" });
      case "files.getUploadURLExternal": {
        const id = `F${++seq}`;
        pending.set(id, { filename: args.filename, length: Number(args.length) });
        return send({ ok: true, upload_url: `http://127.0.0.1:${server.address().port}/upload/${id}`, file_id: id });
      }
      case "files.completeUploadExternal": {
        const [{ id }] = JSON.parse(args.files);
        const up = pending.get(id);
        if (!up?.bytes || up.bytes.length !== up.length) return send({ ok: false, error: "file_upload_not_complete" });
        fake.uploads.push({ ...up, channel_id: args.channel_id, thread_ts: args.thread_ts, initial_comment: args.initial_comment, at: Date.now() });
        return send({ ok: true, files: [{ id }] });
      }
      case "reactions.add":
      case "reactions.remove": {
        const key = `${args.channel}:${args.timestamp}`;
        const set = fake.reactions.get(key) ?? new Set();
        fake.reactions.set(key, set);
        if (method === "reactions.add") {
          if (set.has(args.name)) return send({ ok: false, error: "already_reacted" });
          set.add(args.name);
        } else if (!set.delete(args.name)) return send({ ok: false, error: "no_reaction" });
        return send({ ok: true });
      }
      default:
        return send({ ok: false, error: "unknown_method" });
    }
  });
  const wss = new WebSocketServer({ server, path: "/ws" });
  wss.on("connection", (ws) => {
    fake.sockets.add(ws);
    ws.on("close", () => fake.sockets.delete(ws));
    ws.on("message", (data) => {
      const msg = JSON.parse(String(data));
      if (msg.envelope_id) fake.acks.add(msg.envelope_id);
    });
    ws.send(JSON.stringify({ type: "hello", num_connections: fake.numConnections ?? fake.sockets.size, connection_info: { app_id: APP_ID } }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));

  const newest = () => [...fake.sockets].at(-1);
  Object.assign(fake, {
    api: `http://127.0.0.1:${server.address().port}/api`,
    nextTs,
    /** Sends a raw Socket Mode frame on the newest socket. */
    frame(msg, ws = newest()) {
      if (!ws) throw new Error("no Socket Mode connection");
      ws.send(JSON.stringify(msg));
    },
    /** Delivers a message event; returns the envelope id. */
    event(event, { appId = APP_ID, envelopeId = `env-${++seq}`, ws } = {}) {
      fake.frame({ envelope_id: envelopeId, type: "events_api", accepts_response_payload: false, retry_attempt: 0, payload: { type: "event_callback", team_id: TEAM, api_app_id: appId, event } }, ws);
      return envelopeId;
    },
    dm(user, text, extra = {}) {
      return fake.msg(user, text, { channel: DM, channel_type: "im", ...extra });
    },
    /** A message in a channel (default C0CHAN), stored for conversations.replies and delivered as an event. */
    msg(user, text, extra = {}) {
      const ts = extra.ts ?? nextTs();
      const event = { type: "message", channel: CHAN, channel_type: "channel", user, text, ts, client_msg_id: `c-${ts}`, ...extra };
      // Like Slack: a thread reply names the author of the thread's root.
      const root = extra.thread_ts && (fake.messages.get(event.channel) ?? []).find((m) => m.ts === extra.thread_ts);
      if (root) event.parent_user_id = root.user;
      store(event.channel, event);
      fake.event(event);
      return ts;
    },
    /** Stores a message without delivering it (someone else's, from before the bot was involved). */
    seed(channel, user, text, threadTs, extra = {}) {
      const ts = nextTs();
      store(channel, { ts, thread_ts: threadTs, user, text, ...extra });
      return ts;
    },
    /** A file event payload entry the plugin can download from this fake. */
    file(name, mimetype, bytes, size = bytes.length) {
      fake.files.set(name, { bytes, mimetype });
      return { id: `F${++seq}`, name, mimetype, size, url_private_download: `http://127.0.0.1:${server.address().port}/files/${encodeURIComponent(name)}` };
    },
    posts: (since = 0) => fake.calls.filter((c) => c.method === "chat.postMessage" && c.at >= since).map((c) => c.args),
    marks: (ts, channel = DM) => [...(fake.reactions.get(`${channel}:${ts}`) ?? [])].sort(),
    close: async () => {
      for (const ws of fake.sockets) ws.terminate();
      wss.close();
      await new Promise((r) => server.close(r));
    },
  });
  return fake;
}
