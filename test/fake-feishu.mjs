// Dev-only fake Feishu: the API calls the plugin makes plus the long connection, whose frames are protobuf. The plugin
// reaches it through the test-only HOMEBOT_CHANNELS_FEISHU_API variable. Never talks to feishu.cn. What it refuses, and
// the shape of its messages, was copied from the real API.
import { createServer } from "node:http";
import protobuf from "protobufjs";
import { WebSocketServer } from "ws";

export const APP_ID = "cli_0123456789abcdef";
export const APP_SECRET = "feishu-app-secret";
export const CHAT = "oc_dm1";
export const OWNER = "ou_owner";
export const BOT = "ou_bot";
export const GROUP = "oc_group";
/** A group that does not support threads. */
export const PLAIN_GROUP = "oc_plain";
/** A group the bot is not in. */
export const NOT_IN = "oc_notin";

const Frame = protobuf.parse(`syntax = "proto2";
message Header { required string key = 1; required string value = 2; }
message Frame { required uint64 SeqID = 1; required uint64 LogID = 2; required int32 service = 3; required int32 method = 4; repeated Header headers = 5; optional bytes payload = 8; }`).root.lookupType("Frame");

const ClientConfig = { PingInterval: 120, ReconnectCount: -1, ReconnectInterval: 1, ReconnectNonce: 1 };

export async function startFakeFeishu() {
  let seq = 0;
  const fake = {
    /** Every message, the owner's and the bot's, oldest first. */
    messages: new Map(),
    /** Cards that were refused. */
    refused: [],
    /** Uploaded pictures and files, and those in messages, by key. */
    files: new Map(),
    /** Events the plugin acknowledged, by message ID, with the milliseconds it took. */
    acks: new Map(),
    sockets: new Set(),
    /** What the connection count says. */
    online: 1,
    /** The app and owner that a scanned QR code gives; null until it is scanned. */
    scan: null,
  };
  const store = (m) => {
    const id = `om_${String(++seq).padStart(6, "0")}`;
    const now = Date.now();
    fake.messages.set(id, { message_id: id, chat_id: CHAT, create_time: String(now), reactions: new Map(), at: now, ...m });
    return fake.messages.get(id);
  };
  const threadUnder = (root) => (root.thread_id ??= `omt_${root.message_id}`);
  const item = ({ reactions, at, content, sender, ...m }) => ({ ...m, body: { content }, sender });

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    // Read by hand: the SDK sends the bytes without a file name, which FormData would decode as text.
    const boundary = /^multipart\/form-data; boundary=(.*)$/.exec(req.headers["content-type"] ?? "")?.[1];
    const form = boundary && new Map(raw.toString("latin1").split(`--${boundary}`).slice(1, -1).map((part) => {
      const at = part.indexOf("\r\n\r\n");
      return [/name="([^"]*)"/.exec(part.slice(0, at))[1], Buffer.from(part.slice(at + 4, -2), "latin1")];
    }));
    const urlencoded = /urlencoded/.test(req.headers["content-type"]);
    const body = urlencoded ? Object.fromEntries(new URLSearchParams(raw.toString())) : raw.length && !form ? JSON.parse(raw.toString()) : {};
    const url = new URL(req.url, "http://fake");
    const path = url.pathname.replace("/open-apis/", "");
    const send = (data, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    const ok = (data = {}) => send({ code: 0, msg: "success", data });
    const refuse = (code, msg) => send({ code, msg }, 400);
    if (path === "/oauth/v1/app/registration") {
      if (body.action === "begin") return send({ device_code: "d1", verification_uri_complete: "https://open.feishu.cn/page/launcher?user_code=U1", expires_in: 600, interval: 0.2 });
      return fake.scan ? send(fake.scan) : send({ error: "authorization_pending" }, 400);
    }
    if (path === "auth/v3/tenant_access_token/internal") return send({ code: 0, msg: "ok", tenant_access_token: "t-fake", expire: 7200 });
    if (path === "/callback/ws/endpoint") {
      if (body.AppSecret !== APP_SECRET) return send({ code: 10014, msg: "app secret invalid", data: {} });
      return ok({ URL: `ws://127.0.0.1:${server.address().port}/ws?device_id=1&service_id=1`, ClientConfig });
    }
    if (req.headers.authorization !== "Bearer t-fake") return refuse(99991663, "Invalid access token");
    if (form) {
      const kind = path === "im/v1/images" ? "image" : "file";
      const bytes = form.get(kind);
      if (!bytes.length) return refuse(234010, "File's size can't be 0.");
      if (kind === "image" && !/^(\x89PNG|\xff\xd8|GIF8)/.test(bytes.toString("latin1", 0, 4))) return refuse(234011, "Can't regonnize the image format.");
      const key = `${kind}_up${++seq}`;
      const [type, duration] = ["file_type", "duration"].map((field) => form.get(field)?.toString());
      fake.files.set(key, { kind, bytes, name: form.get("file_name")?.toString(), type, duration });
      return ok({ [`${kind}_key`]: key });
    }
    if (path === "event/v1/connection") return ok({ online_instance_cnt: fake.online });
    if (path === "bot/v3/info") return send({ code: 0, msg: "ok", bot: { open_id: BOT, app_name: "IT Bot" } });
    if (path.startsWith("im/v1/chats/")) return path.endsWith(GROUP) ? ok({ name: "Lab" }) : refuse(232011, "Operator can NOT be out of the chat.");
    const [, , , id, what, reactionId] = path.split("/");
    if (!id && req.method === "GET") {
      const all = [...fake.messages.values()].filter((m) => m.thread_id === url.searchParams.get("container_id"));
      if (all.some((m) => m.chat_id !== CHAT)) return refuse(230027, "Lack of necessary permissions, ext=need scope: im:message.group_msg");
      const from = Number(url.searchParams.get("page_token") ?? 0);
      const to = from + Number(url.searchParams.get("page_size"));
      return ok({ items: all.slice(from, to).map(item), has_more: to < all.length, page_token: String(to) });
    }
    if (id && !fake.messages.has(id)) return refuse(230011, "The message was withdrawn.");
    if (id && !what) {
      const m = fake.messages.get(id);
      return ok({ items: [item({ ...m, mentions: m.mentions?.map((x) => ({ ...x, id: x.id.open_id })) })] });
    }
    if (what === "resources") {
      const { kind, bytes, mime } = fake.messages.get(id).content.includes(reactionId) ? (fake.files.get(reactionId) ?? {}) : {};
      if (!bytes || kind !== url.searchParams.get("type")) return refuse(234003, "File not in msg.");
      res.writeHead(200, { "content-type": kind === "image" ? mime : "application/octet-stream" });
      return res.end(bytes);
    }
    if (what === "reactions") {
      const { reactions } = fake.messages.get(id);
      if (req.method === "DELETE") {
        for (const [type, r] of reactions) if (r === reactionId) reactions.delete(type);
        return ok();
      }
      const type = body.reaction_type.emoji_type;
      if (!reactions.has(type)) reactions.set(type, `r${++seq}`);
      return ok({ reaction_id: reactions.get(type) });
    }
    // Sending, or replying to a message.
    if (body.receive_id === NOT_IN) return refuse(230002, "Bot/User can NOT be out of the chat.");
    if (body.msg_type === "interactive") {
      const text = JSON.parse(body.content).body.elements[0].content;
      const why =
        Buffer.byteLength(body.content) > 30_000 ? "ErrCode: 200800; ErrMsg: create universal card fail"
        : text.includes("REFUSE-CARD") ? "ErrCode: 200570; ErrMsg: card contains invalid image keys"
        : null;
      if (why) {
        fake.refused.push(text);
        return refuse(230099, `Failed to create card content, ext=${why}`);
      }
    }
    // As in Feishu, the message gets a key of its own, and the uploaded one does not download.
    for (const [field, key] of Object.entries(JSON.parse(body.content))) {
      if (!["image_key", "file_key"].includes(field)) continue;
      const file = fake.files.get(key);
      // An Opus file goes as `audio`, and only as that.
      if ((file?.type === "opus" ? "audio" : file?.kind) !== body.msg_type) return refuse(230055, "The type of file upload does not match the type of message being sent.");
      const own = `${file.kind}_msg${++seq}`;
      fake.files.set(own, file);
      body.content = JSON.stringify({ [field]: own, ...(file.name ? { file_name: file.name } : {}) });
    }
    const root = id && fake.messages.get(id);
    if (body.reply_in_thread && root.chat_id === PLAIN_GROUP) return refuse(230071, "The group to which the message belongs does not support reply in thread.");
    const sent = store({ chat_id: root?.chat_id ?? (body.receive_id === GROUP ? GROUP : CHAT), msg_type: body.msg_type, content: body.content, sender: { id: APP_ID, id_type: "app_id", sender_type: "app" } });
    if (root) Object.assign(sent, { root_id: id, parent_id: id, ...(body.reply_in_thread ? { thread_id: threadUnder(root) } : {}) });
    return ok(item(sent));
  });
  const wss = new WebSocketServer({ server, path: "/ws" });
  wss.on("connection", (ws) => {
    fake.sockets.add(ws);
    ws.on("close", () => fake.sockets.delete(ws));
    ws.on("message", (data) => {
      const { headers, ...frame } = Frame.decode(data);
      const { type, message_id: id, sent } = Object.fromEntries(headers.map((h) => [h.key, h.value]));
      // Unanswered, the SDK would reconnect every two minutes.
      if (type === "ping") ws.send(Frame.encode({ ...frame, headers: [{ key: "type", value: "pong" }], payload: Buffer.from(JSON.stringify(ClientConfig)) }).finish());
      if (id) fake.acks.set(id, Date.now() - Number(sent));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));

  Object.assign(fake, {
    api: `http://127.0.0.1:${server.address().port}`,
    /** Delivers a stored message as an event; again for a duplicate. */
    deliver(m, { chat_type = m.chat_id === CHAT ? "p2p" : "group" } = {}) {
      const event = {
        schema: "2.0",
        header: { event_id: `ev_${++seq}`, event_type: "im.message.receive_v1", create_time: String(Date.now()), token: "", app_id: APP_ID, tenant_key: "t" },
        event: {
          sender: { sender_id: { open_id: m.sender.id }, sender_type: "user", tenant_key: "t" },
          message: { message_id: m.message_id, root_id: m.root_id, parent_id: m.parent_id, thread_id: m.thread_id, create_time: m.create_time, chat_id: m.chat_id, chat_type, message_type: m.msg_type, content: m.content, mentions: m.mentions },
        },
      };
      const headers = Object.entries({ type: "event", message_id: m.message_id, sum: "1", seq: "0", trace_id: "t", sent: String(Date.now()) }).map(([key, value]) => ({ key, value }));
      const frame = Frame.encode({ SeqID: 1, LogID: 1, service: 1, method: 1, headers, payload: Buffer.from(JSON.stringify(event)) }).finish();
      const [ws] = fake.sockets;
      if (!ws) throw new Error("no long connection");
      ws.send(frame);
      return m;
    },
    /** A direct message from the owner. `thread` or `quote`: the message ID it replies to; `extra` overrides fields. */
    dm(text, { thread, quote, chat_type, ...extra } = {}) {
      const root = fake.messages.get(thread ?? quote);
      const m = store({
        msg_type: "text",
        content: JSON.stringify({ text }),
        sender: { id: OWNER, id_type: "open_id", sender_type: "user" },
        ...(root ? { root_id: root.message_id, parent_id: root.message_id } : {}),
        ...(thread ? { thread_id: threadUnder(root) } : {}),
        ...extra,
      });
      return fake.deliver(m, { chat_type });
    },
    /** A picture or file to put in an owner's message; returns its key. `mime`: what a picture downloads as. */
    addFile(kind, bytes, mime) {
      const key = `${kind === "image" ? "img" : kind}_${++seq}`;
      fake.files.set(key, { kind, bytes, mime });
      return key;
    },
    /** The owner @mentions the bot in a group. */
    at: (text, { chat_id = GROUP, ...options } = {}) =>
      fake.dm(`@_user_1 ${text}`, { chat_id, mentions: [{ key: "@_user_1", id: { open_id: BOT }, name: "IT Bot" }], ...options }),
    /** What the bot sent since then: { id, chat, type, text, file, thread, reply } (`thread`: the message it hangs from; `reply`: that, or the message it quotes). */
    posts: (since = 0) =>
      [...fake.messages.values()]
        .filter((m) => m.at >= since && m.sender.id === APP_ID)
        .map((m) => {
          const content = JSON.parse(m.content);
          return {
            id: m.message_id, chat: m.chat_id, reply: m.root_id, type: m.msg_type, thread: m.thread_id && m.root_id,
            text: content.text ?? content.body?.elements[0].content ?? "", file: fake.files.get(content.image_key ?? content.file_key),
          };
        }),
    marks: (m) => [...m.reactions.keys()],
    close: async () => {
      for (const ws of fake.sockets) ws.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  });
  return fake;
}
