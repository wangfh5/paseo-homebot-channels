// Integration test for Feishu DMs, groups and scheduled runs, with one bot on Feishu and Slack at once: an isolated Paseo
// daemon (homes under
// <tmp>/hbc-itf-*) with homebot and this plugin, driven through the two fakes. Never touches ~/.paseo, feishu.cn or
// slack.com. Usage: node test/it-feishu.mjs, or both halves at once with IT_PART=1 and IT_PART=2
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { APP_ID, APP_SECRET, CHAT, GROUP, NOT_IN, OWNER, PLAIN_GROUP, startFakeFeishu } from "./fake-feishu.mjs";
import * as slackIds from "./fake-slack.mjs";
import { png } from "./png.mjs";
import { tone } from "./tone.mjs";

const PLUGIN = resolve(import.meta.dirname, "..");
const HOMEBOT = resolve(process.env.HOMEBOT_DIR || resolve(PLUGIN, "../paseo-homebot"));
const CLIENT = join(PLUGIN, "node_modules/@getpaseo/client/dist");
const TMP = process.platform === "darwin" ? "/private/tmp" : "/tmp";
const ROOT = `${TMP}/hbc-itf-${process.pid}`;
const PH = `${ROOT}/ph`;
const MODEL = process.env.IT_MODEL || "claude-haiku-4-5-20251001";

const port = await new Promise((r) => {
  const s = createServer().listen(0, "127.0.0.1", () => {
    const { port } = s.address();
    s.close(() => r(port));
  });
});
const feishu = await startFakeFeishu();
const slack = await slackIds.startFakeSlack();
// The daemon must not see this session's Paseo variables.
const baseEnv = Object.fromEntries(["HOME", "PATH", "USER", "LANG", "TMPDIR"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
const daemonEnv = { ...baseEnv, HOMEBOT_CHANNELS_FEISHU_API: feishu.api, HOMEBOT_CHANNELS_SLACK_API: slack.api, HOMEBOT_CHANNELS_IDLE_MS: "3600000" };
const cli = (args, env = baseEnv) => execFileSync("paseo", [...args, "--home", PH], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 120_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(300);
  }
}
const assert = (ok, msg) => {
  if (!ok) throw new Error(msg);
};
const results = [];
// IT_PART=1 or 2 runs a part of the checks, so that both can run at once: 2 has Slack too and the scheduled runs.
const PART_2 = /^F(9|10|17|18|19|20|23) /;
const { IT_PART } = process.env;
async function check(name, fn) {
  if (IT_PART && !name.startsWith("F0 ") && PART_2.test(name) !== (IT_PART === "2")) return;
  const t = Date.now();
  try {
    await fn();
    results.push(`PASS ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
  } catch (error) {
    results.push(`FAIL ${name}: ${error.message}`);
    throw error;
  } finally {
    console.log(results.at(-1));
  }
}

let client;
let paseo;
let bot;
async function connect() {
  const { DaemonClient } = await import(`${CLIENT}/daemon-client.js`);
  const { createPaseoApi } = await import(`${CLIENT}/index.js`);
  client = new DaemonClient({ url: `ws://127.0.0.1:${port}/ws`, clientId: `hbc-itf-${Date.now()}`, clientType: "cli" });
  await client.connect();
  paseo = createPaseoApi(client);
}
const rpc = (plugin, method, input = {}) => client.invokePluginRpc(plugin, method, input);
const feishuCfg = { enabled: true, activeTurnBehavior: "steer", appId: APP_ID, appSecret: APP_SECRET, brand: "feishu", ownerUserId: OWNER, dmChannelId: CHAT };
/** Installs the stand-in for the MiniMax speech plugin, once; every text sounds like a 3-second tone. */
async function fakeSpeech(change = {}) {
  if (!cli(["plugin", "ls", "--json"]).includes("paseo-minimax-tts")) cli(["plugin", "install", `${PLUGIN}/test/fake-tts`]);
  return rpc("paseo-minimax-tts", "test.set", { hasKey: true, mp3: tone(3), ...change });
}
async function saveBot(platform, cfg, state = "on") {
  const cur = await rpc("homebot-channels", `settings.${platform}.read`);
  const res = await rpc("homebot-channels", `settings.${platform}.write`, { revision: cur.revision, values: { bots: { [bot.botId]: cfg } } });
  assert(res.status === "saved", `settings not saved: ${JSON.stringify(res)}`);
  await until(`${platform} ${state}`, async () => (await rpc("homebot-channels", `${platform}.bots`))[0]?.status.state === state, 20_000);
}
/** The chats bound to a conversation of the DM, or of a group, newest first; live ones only unless `archived`. */
const chats = async (end, archived = false, channel = CHAT) =>
  (await paseo.agents.list({ filter: { labels: { "homebot-channels.thread": `feishu:${APP_ID}:${bot.botId}:${channel}:${end}` }, includeArchived: archived } })).entries.map((e) => e.agent);
const userMessages = async (agentId) =>
  (await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 200 })).entries.filter((e) => e.item.type === "user_message").map((e) => e.item.text);
const delivered = async (agentId) => (await paseo.agents.ref(agentId).refresh()).agent.metadata?.homebotDelivered === true;
const marked = (m, mark) => until(`${mark} on "${m.content.slice(0, 40)}"`, () => feishu.marks(m).join() === mark);
async function approveUntil(what, done, ms = 300_000) {
  return until(
    what,
    async () => {
      for (const { agent } of (await paseo.agents.list()).entries) {
        for (const p of agent.pendingPermissions ?? []) await paseo.agents.ref(agent.id).respondToPermission({ requestId: p.id, response: { behavior: "allow" } }).catch(() => {});
      }
      return done();
    },
    ms,
  );
}

try {
  mkdirSync(PH, { recursive: true });
  // Dictation is on by default and makes a daemon with a fresh home download a 482 MB speech model. It is set here because
  // `paseo daemon start` drops PASEO_DICTATION_ENABLED.
  writeFileSync(`${PH}/config.json`, JSON.stringify({ pluginsEnabled: true, daemon: { listen: `127.0.0.1:${port}` }, features: { dictation: { enabled: false } } }));
  cli(["daemon", "start"], daemonEnv);
  cli(["plugin", "install", HOMEBOT]);
  cli(["plugin", "install", PLUGIN]);
  await connect();

  await check("F0 setup: one bot on the test model, connected to Feishu", async () => {
    bot = await rpc("homebot", "bot.create", { name: "IT Bot", parent: `${ROOT}/bots` });
    const { home } = (await paseo.workspaces.ref(bot.workspaceId).refresh()).metadata.homebot;
    const marker = JSON.parse(readFileSync(`${home}/homebot.json`, "utf8"));
    writeFileSync(`${home}/homebot.json`, JSON.stringify({ ...marker, main: { ...marker.main, model: MODEL } }, null, 2));
    writeFileSync(`${home}/笔记.txt`, "notes body");
    await saveBot("feishu", feishuCfg);
  });

  let pong;
  await check("F1 DM: its own chat, a card in the DM, one mark at a time, acknowledged at once", async () => {
    const since = Date.now();
    const m = feishu.dm("Reply with exactly the word pong and nothing else.");
    await until("the first mark", () => feishu.marks(m).join() === "Typing", 20_000);
    await marked(m, "CheckMark");
    const posts = feishu.posts(since);
    assert(posts.length === 1 && posts[0].type === "interactive" && !posts[0].thread && /^pong\W*$/i.test(posts[0].text), JSON.stringify(posts));
    pong = posts[0].id;
    assert(feishu.acks.get(m.message_id) < 1000, `acknowledged after ${feishu.acks.get(m.message_id)} ms`);
    const [chat] = await chats("dm");
    assert(chat?.title.startsWith("[Feishu] DM - Reply with"), chat?.title);
    const [frame] = await userMessages(chat.id);
    const ts = String(Number(m.create_time) / 1000);
    assert(frame.startsWith(`<channel source="feishu" place="dm" thread="${CHAT}:" ts="${ts}" id="${m.message_id}" sender="owner">\nReply`), frame);
    assert(await delivered(chat.id), "not marked delivered");
  });

  await check("F2 a duplicate event gives one turn; strangers, group messages without an @ and stickers start none", async () => {
    const [chat] = await chats("dm");
    const since = Date.now();
    const m = feishu.dm("Reply with exactly once and nothing else.");
    feishu.deliver(m);
    await marked(m, "CheckMark");
    feishu.deliver(m);
    const dropped = [
      feishu.dm("Reply exactly hacked", { sender: { id: "ou_stranger", id_type: "open_id", sender_type: "user" } }),
      feishu.dm("Reply exactly group", { chat_id: GROUP }),
      feishu.dm("@_user_1 Reply exactly other", { chat_id: GROUP, mentions: [{ key: "@_user_1", id: { open_id: "ou_other" }, name: "Other" }] }),
      feishu.at("Reply exactly hacked", { sender: { id: "ou_stranger", id_type: "open_id", sender_type: "user" } }),
      feishu.dm("", { msg_type: "sticker", content: '{"file_key":"s_1"}' }),
    ];
    await sleep(5000);
    assert((await userMessages(chat.id)).length === 2, "not exactly one new message in the chat");
    assert(dropped.every((d) => !feishu.marks(d).length), "a dropped message got a mark");
    const posts = feishu.posts(since).map((p) => p.text);
    assert(posts.length === 2 && /once/i.test(posts[0]) && /can't read this kind of message in Feishu/.test(posts[1]), JSON.stringify(posts));
  });

  await check("F3 a quote stays in the DM's chat and brings the quoted card along", async () => {
    const [chat] = await chats("dm");
    const since = Date.now();
    const m = feishu.dm("Quote, word for word, the message this one replies to.", { quote: pong });
    await marked(m, "CheckMark");
    const frame = (await userMessages(chat.id)).at(-1);
    assert(/^<channel [^\n]*>\n<context note="the message this one replies to: [^\n]*>\n\[bot\] pong\W*\n<\/context>\n/i.test(frame), frame);
    const [post, more] = feishu.posts(since);
    assert(!more && !post.thread && /pong/i.test(post.text), JSON.stringify(post));
  });

  await check("F4 a thread gets its own chat, seeded with the thread, and is answered there", async () => {
    const since = Date.now();
    const m = feishu.dm("Reply with exactly threaded and nothing else.", { thread: pong });
    await marked(m, "CheckMark");
    const [chat, extra] = await chats(pong);
    assert(chat && !extra && chat.title.startsWith("[Feishu] DM thread - "), chat?.title);
    const [frame] = await userMessages(chat.id);
    assert(frame.includes(`thread="${CHAT}:${pong}"`) && /<context note="earlier messages in this Feishu thread[^\n]*\n\[bot\] pong\W*\n<\/context>/i.test(frame), frame);
    const posts = feishu.posts(since);
    assert(posts.length === 1 && posts[0].thread === pong && /threaded/i.test(posts[0].text), JSON.stringify(posts));
    const again = feishu.dm("Reply with exactly again and nothing else.", { thread: pong });
    await marked(again, "CheckMark");
    assert((await userMessages(chat.id)).length === 2, "the second thread reply went elsewhere");
  });

  await check("F5 stop ends the running turn", async () => {
    const m = feishu.dm("Write a 1500-word essay on the history of tea. No tools.");
    await until("the first mark", () => feishu.marks(m).length, 20_000);
    await sleep(2500);
    const stop = feishu.dm("停");
    await marked(m, "GeneralDoNotDisturb");
    await marked(stop, "CheckMark");
  });

  await check("F6 a refused card is sent as plain text; a long reply is split", async () => {
    const since = Date.now();
    const m = feishu.dm("Reply with exactly REFUSE-CARD and nothing else.");
    await marked(m, "CheckMark");
    const posts = feishu.posts(since);
    assert(feishu.refused.length === 1 && posts.length === 1 && posts[0].type === "text" && /REFUSE-CARD/.test(posts[0].text), JSON.stringify(posts));
    const long = feishu.dm("Write the whole numbers from 1 to 2600, each on its own line, as plain text. No tools, no abbreviation, nothing else.");
    await marked(long, "CheckMark");
    const parts = feishu.posts(since).slice(1);
    assert(parts.length === 2 && parts.every((p) => p.type === "interactive"), `parts: ${parts.map((p) => `${p.type} ${p.text.length}`).join()}`);
    assert(parts[0].text.length > 4500 && parts[0].text.length <= 9000, `first part ${parts[0].text.length}`);
  });

  await check("F22 voice: a native voice message after the text, in its conversation and in order; an MP3 file when it cannot be converted", async () => {
    const audio = (since) => feishu.posts(since).filter((p) => p.type === "audio");
    await fakeSpeech({ slowMs: 12_000 });
    await saveBot("feishu", { ...feishuCfg, voiceReplies: true });
    let since = Date.now();
    const slow = feishu.dm("Reply with exactly slowly-one and nothing else.");
    await marked(slow, "CheckMark");
    // The next turn overtakes the speech; its own waits, so that both voices come in the order of their texts.
    const next = feishu.dm("Reply with exactly quick-two and nothing else.");
    await marked(next, "CheckMark");
    assert(!audio(since).length && feishu.posts(since).length === 2, `the texts waited for the voice: ${JSON.stringify(feishu.posts(since).map((p) => p.type))}`);
    await until("both voices", () => audio(since).length === 2);
    const { texts } = await fakeSpeech();
    assert(/slowly-one/.test(texts.at(-2)) && /quick-two/.test(texts.at(-1)), JSON.stringify(texts));
    for (const { file, thread } of audio(since)) {
      assert(!thread && file.bytes.toString("latin1", 0, 4) === "OggS" && file.type === "opus", "not an Opus file in the DM");
      assert(Number(file.duration) > 2900 && Number(file.duration) < 3200, `duration ${file.duration}`);
    }
    // `/voice off` for the DM only: a thread there still has the bot's switch.
    since = Date.now();
    await marked(feishu.dm("/voice off"), "CheckMark");
    const quiet = feishu.dm("Reply with exactly quiet-three and nothing else.");
    await marked(quiet, "CheckMark");
    const threaded = feishu.dm("Reply with exactly loud-four and nothing else.", { thread: pong });
    await until("the voice in the thread", () => audio(since).length);
    await sleep(2000);
    assert(audio(since).length === 1 && audio(since)[0].thread === pong, `voices: ${JSON.stringify(audio(since).map((p) => p.thread))}`);
    await marked(threaded, "CheckMark");
    since = Date.now();
    await marked(feishu.dm("/voice"), "CheckMark");
    await marked(feishu.dm("/voice", { thread: pong }), "CheckMark");
    const usage = "\n`/voice on` or `/voice off` changes that here; `/voice last` speaks the last reply.";
    const states = feishu.posts(since).map((p) => p.text);
    assert(states[0] === `🔇 Voice replies are off in this DM, by its own setting.${usage}` && states[1] === `🔊 Voice replies are on in this thread, following the bot's Feishu switch.${usage}`, JSON.stringify(states));
    // The bot writes commands with "/" here; "!" is understood as well.
    since = Date.now();
    await marked(feishu.dm("!voice on"), "CheckMark");
    assert(/on in this DM\. `\/voice off` stops them/.test(feishu.posts(since)[0].text), feishu.posts(since)[0].text);
    await marked(feishu.dm("Write the numbers from 1 to 600, separated by spaces, all of them. No tools, nothing else."), "CheckMark");
    await until("the hint", () => feishu.posts(since).some((p) => /Send `\/voice last` to hear/.test(p.text)));
    // Not an MP3: ffmpeg refuses it, as it would be missing on another computer.
    await fakeSpeech({ mp3: Buffer.from("no sound").toString("base64") });
    since = Date.now();
    await marked(feishu.dm("/voice last"), "CheckMark");
    const [said, file] = await until("the MP3 file", () => (feishu.posts(since).length === 2 ? feishu.posts(since) : null));
    assert(/Coming up/.test(said.text) && file.type === "file" && file.file.name === "voice-reply.mp3", JSON.stringify([said, file.type]));
    await saveBot("feishu", feishuCfg);
  });

  await check("F7 a worker's result comes back to the DM; ⏸ says when a turn waits", async () => {
    const since = Date.now();
    const m = feishu.dm(
      "Delegate this with the Paseo create_agent tool: the worker's only task is to reply with exactly the word worker-pong. Say in one sentence that you started it, then end your turn. When its result arrives, tell me the exact word it replied.",
    );
    const answers = () => feishu.posts(since).filter((p) => !p.text.startsWith("⏸"));
    await approveUntil("the worker's result", () => answers().length >= 2 && /worker-pong/.test(answers().at(-1).text));
    await marked(m, "CheckMark");
    assert(feishu.posts(since).some((p) => /^⏸ Waiting for approval in Paseo: /.test(p.text)), "no ⏸ line");
    assert(feishu.posts(since).every((p) => !p.thread), "something left the top-level DM");
  });

  await check("F8 !compact answers in place; /new archives the chat and the next DM opens another", async () => {
    const since = Date.now();
    const [old] = await chats("dm");
    const c = feishu.dm("!compact");
    await marked(c, "CheckMark");
    assert(/^🗜️ Compacted/.test(feishu.posts(since)[0].text), feishu.posts(since)[0].text);
    const n = feishu.dm("/new");
    await marked(n, "CheckMark");
    assert(/^✨ Started over: .*"\[Feishu\] DM" chat/.test(feishu.posts(since)[1].text), feishu.posts(since)[1].text);
    assert(!(await chats("dm")).length, "the DM chat is still live");
    const m = feishu.dm("Reply with exactly fresh and nothing else.", { create_time: String(Date.now() - 12.5 * 60_000) });
    await marked(m, "CheckMark");
    const [chat] = await chats("dm");
    const messages = chat && chat.id !== old.id ? await userMessages(chat.id) : [];
    assert(messages.length === 1 && messages[0].split("\n")[0].endsWith('sender="owner" late="12m">'), `no fresh chat, or not marked late: ${messages}`);
  });

  const slackCfg = {
    enabled: true, botToken: "xoxb-1-test-bot", appToken: `xapp-1-${slackIds.APP_ID}-1-secret`,
    teamId: slackIds.TEAM, botUserId: slackIds.BOT_USER, appId: slackIds.APP_ID, ownerUserId: "U0OWNER1", dmChannelId: slackIds.DM,
  };
  await check("F9 on Slack too: each platform's messages, replies and marks stay with it", async () => {
    await saveBot("slack", slackCfg);
    const since = Date.now();
    const f = feishu.dm("Reply with exactly from-feishu and nothing else.");
    const s = slack.dm("U0OWNER1", "Reply with exactly from-slack and nothing else.");
    await marked(f, "CheckMark");
    await until("✅ on Slack", () => slack.marks(s).join() === "white_check_mark");
    const inFeishu = feishu.posts(since).map((p) => p.text);
    const inSlack = slack.posts(since).map((p) => p.markdown_text);
    assert(inFeishu.length === 1 && /from-feishu/.test(inFeishu[0]), `Feishu got ${JSON.stringify(inFeishu)}`);
    assert(inSlack.length === 1 && /from-slack/.test(inSlack[0]), `Slack got ${JSON.stringify(inSlack)}`);
    const [chat] = await chats("dm");
    // The other connection sees every turn of this bot too, and must leave the mark alone.
    await sleep(2000);
    assert(await delivered(chat.id), "Slack cleared the Feishu chat's delivered mark");
    // Typed in Paseo: nobody gets it, and it is news in Paseo.
    await paseo.agents.ref(chat.id).send("Reply with exactly typed and nothing else.");
    await until("the mark cleared", async () => !(await delivered(chat.id)));
    assert(feishu.posts(since).length === 1 && slack.posts(since).length === 1, "a turn typed in Paseo was posted");
  });

  /** Starts one run per prompt, and deletes the schedules when `fn` is done. `fn` gets a function that finds a run by its key. */
  async function withRuns(prompts, fn) {
    const { home } = (await paseo.workspaces.ref(bot.workspaceId).refresh()).metadata.homebot;
    const ids = {};
    const runOf = async (key) => (await paseo.agents.list({ filter: { labels: { "paseo.schedule-id": ids[key] }, includeArchived: true } })).entries[0]?.agent;
    try {
      for (const [key, prompt] of Object.entries(prompts)) {
        const out = JSON.parse(cli(["schedule", "create", "--name", key, "--cwd", home, "--provider", `claude/${MODEL}`, "--mode", "auto", "--every", "24h", "--run-now", "--json", prompt]));
        ids[key] = out.id ?? out.schedule?.id;
      }
      await fn(runOf);
    } catch (error) {
      for (const key of Object.keys(ids)) {
        const run = await runOf(key);
        const said = run && (await paseo.agents.ref(run.id).timeline.refetch({ direction: "tail", limit: 200 })).entries.filter((e) => e.item.type === "assistant_message").map((e) => e.item.text.slice(0, 200));
        console.log(`run ${key}: ${run?.status ?? "none"} ${JSON.stringify(said)}`);
      }
      console.log("posts:", JSON.stringify(allPosts(0).slice(-12).map((p) => p.slice(0, 200))));
      throw error;
    } finally {
      for (const id of Object.values(ids)) cli(["schedule", "delete", id]);
    }
  }
  const say = (word, ...lines) => [`Reply with exactly ${word} and nothing else.`, ...lines].join("\n");
  /** Every post on both platforms, as "<channel> <text>". The fake Slack also lists the ones it refused. */
  const allPosts = (since) => [...feishu.posts(since).map((p) => `${p.chat} ${p.text}`), ...slack.posts(since).filter((p) => p.channel !== slackIds.NOT_IN).map((p) => `${p.channel} ${p.markdown_text}`)];
  const only = (since, word, expected) => {
    const got = allPosts(since).filter((p) => p.includes(word));
    assert(got.length === expected.length && expected.every((re) => got.some((p) => re.test(p))), `${word}: ${JSON.stringify(got)}`);
  };

  const ended = (key, runOf) =>
    until(`the end of ${key}`, async () => {
      const run = await runOf(key);
      return run && run.status !== "running" && (await userMessages(run.id)).length;
    });

  await check("F10 Slack: lines with Feishu connected too work as with Slack alone, and nothing reaches Feishu", async () => {
    const since = Date.now();
    const runs = {
      dm: say("slack-dm", "Slack: dm"),
      chan: say("slack-chan", `Slack: ${slackIds.CHAN}`),
      notin: say("slack-notin", `Slack: ${slackIds.NOT_IN}`),
      none: say("slack-none", "Slack: none"),
      stopped: `Write a 2000-word essay about rivers. No tools.\nSlack: ${slackIds.CHAN}`,
    };
    await withRuns(runs, async (runOf) => {
      const long = await until("the long run", async () => ((await runOf("stopped"))?.status === "running" ? runOf("stopped") : null));
      await sleep(3000);
      await client.cancelAgent(long.id);
      await until("the posts", () => allPosts(since).length >= 4, 180_000);
      await ended("none", runOf);
      await sleep(3000);
      only(since, "slack-dm", [new RegExp(`^${slackIds.DM} slack-dm\\W*$`)]);
      only(since, "slack-chan", [new RegExp(`^${slackIds.CHAN} slack-chan\\W*$`)]);
      only(since, "slack-notin", [new RegExp(`^${slackIds.DM} Couldn't post '.+' to ${slackIds.NOT_IN}: run /invite @.+ there, or use the channel ID\\.\\n\\nslack-notin\\W*$`)]);
      only(since, "⚠️", [new RegExp(`^${slackIds.DM} ⚠️ Scheduled run '.+' (stopped before finishing|failed: )`)]);
      assert(allPosts(since).length === 4 && !feishu.posts(since).length, JSON.stringify(allPosts(since)));
      for (const key of ["dm", "chan", "notin", "stopped"]) assert(await delivered((await runOf(key)).id), `${key} is not marked delivered`);
      assert(!(await delivered((await runOf("none")).id)), "a Slack: none run is marked delivered");
    });
  });

  await check("F11 group: an @mention starts a thread with its own chat; the next one there reaches the same chat", async () => {
    const since = Date.now();
    const m = feishu.at("Reply with exactly grouped and nothing else.");
    await marked(m, "CheckMark");
    const [chat, extra] = await chats(m.message_id, false, GROUP);
    assert(chat && !extra && chat.title.startsWith("[Feishu] #Lab - Reply with"), chat?.title);
    const [frame] = await userMessages(chat.id);
    assert(frame.includes(`place="channel" thread="${GROUP}:${m.message_id}"`) && frame.includes('sender="owner">\nReply with'), frame);
    const more = feishu.at("Reply with exactly again and nothing else.", { thread: m.message_id });
    await marked(more, "CheckMark");
    assert((await userMessages(chat.id)).length === 2, "the @mention in the thread went elsewhere");
    feishu.dm("Reply with exactly silent", { chat_id: GROUP, thread: m.message_id });
    await sleep(3000);
    const posts = feishu.posts(since);
    assert(posts.length === 2 && posts.every((p) => p.chat === GROUP && p.thread === m.message_id) && /grouped/i.test(posts[0].text) && /again/i.test(posts[1].text), JSON.stringify(posts));
  });

  await check("F12 group: someone else's thread brings what can be read of it; no threads, a plain reply", async () => {
    const stranger = { id: "ou_stranger", id_type: "open_id", sender_type: "user" };
    const readable = feishu.at("the code is blue-42", { sender: stranger });
    const m = feishu.at("Which code does the first message of this thread give? Reply with the code only.", { thread: readable.message_id });
    await marked(m, "CheckMark");
    const [chat] = await chats(readable.message_id, false, GROUP);
    const [frame] = await userMessages(chat.id);
    assert(/<context note="earlier messages in this Feishu thread[^\n]*\n\[ou_stranger\] @IT Bot the code is blue-42\n<\/context>/.test(frame), frame);
    assert(/blue-42/.test(feishu.posts().at(-1).text), feishu.posts().at(-1).text);
    const hidden = feishu.dm("not for the bot", { chat_id: GROUP, sender: stranger });
    const n = feishu.at("Reply with exactly unseen and nothing else.", { thread: hidden.message_id });
    await marked(n, "CheckMark");
    assert(feishu.posts().at(-1).thread === hidden.message_id, JSON.stringify(feishu.posts().at(-1)));
    const plain = feishu.at("Reply with exactly plain and nothing else.", { chat_id: PLAIN_GROUP });
    await marked(plain, "CheckMark");
    const post = feishu.posts().at(-1);
    assert(post.chat === PLAIN_GROUP && !post.thread && post.reply === plain.message_id && post.type === "interactive" && /plain/i.test(post.text), JSON.stringify(post));
  });

  const home = async () => (await paseo.workspaces.ref(bot.workspaceId).refresh()).metadata.homebot.home;
  await check("F13 files in: a picture in rich text and one sent as a file are saved and shown to the model; a lost one is named", async () => {
    const red = feishu.addFile("image", png(64, 64, [220, 20, 20]), "image/png");
    const content_v2 = [[{ tag: "text", text: "What single color fills the attached picture? Reply with just the color name." }], [{ tag: "img", image_key: red }]];
    const m = feishu.dm("", { msg_type: "post", content: JSON.stringify({ title: "", content: content_v2, content_v2 }) });
    const since = m.at;
    await marked(m, "CheckMark");
    assert(/red/i.test(feishu.posts(since)[0]?.text), JSON.stringify(feishu.posts(since)));
    const [chat] = await chats("dm");
    const path = `${await home()}/inbox/feishu/${Number(m.create_time) / 1000}-image-1.png`;
    const frame = (await userMessages(chat.id)).at(-1);
    assert(frame.includes(`\n[image]\n[file: ${path}, image/png, `), frame);
    assert(readFileSync(path).equals(feishu.files.get(red).bytes), "the saved picture differs");

    const file = (bytes, name) => feishu.dm("", { msg_type: "file", content: JSON.stringify({ file_key: bytes ? feishu.addFile("file", bytes) : "file_gone", file_name: name }) });
    const later = Date.now();
    const blue = file(png(64, 64, [20, 20, 220]), "颜色.png");
    await marked(blue, "CheckMark");
    const gone = file(null, "gone.pdf");
    await marked(gone, "CheckMark");
    const [a, b] = (await userMessages(chat.id)).slice(-2);
    assert(/\[file: \/[^\n]*-颜色\.png, image\/png, /.test(a) && /\[file: gone\.pdf could not be downloaded\]/.test(b), `${a}\n${b}`);
    assert(/blue/i.test(feishu.posts(later).map((p) => p.text).join()), JSON.stringify(feishu.posts(later)));
  });

  await check("F14 feishu_send: a file outside the bot home is refused; a picture and a file reach the DM and a thread, and NO_REPLY stays silent", async () => {
    const dir = await home();
    writeFileSync(`${dir}/chart.png`, png(64, 64, [20, 200, 20]));
    writeFileSync(`${ROOT}/outside.txt`, "secret");
    const since = Date.now();
    const m = feishu.dm(
      `First call the feishu_send tool with file="${ROOT}/outside.txt"; it will return an error, do not retry or copy it. Then call feishu_send once with file="${dir}/chart.png" and text="here it is". After that succeeds, reply with exactly NO_REPLY.`,
    );
    await approveUntil("the picture", () => feishu.marks(m).join() === "CheckMark");
    const posts = feishu.posts(since).filter((p) => !p.text.startsWith("⏸"));
    assert(posts.length === 2 && posts[0].text === "here it is" && posts[1].type === "image" && !posts[1].thread, JSON.stringify(posts));
    assert(posts[1].file.bytes.equals(readFileSync(`${dir}/chart.png`)), "the sent picture differs");

    const later = Date.now();
    const t = feishu.dm(`Call the feishu_send tool once with only file="${dir}/笔记.txt". After it succeeds, reply with exactly NO_REPLY.`, { thread: pong });
    await approveUntil("the file", () => feishu.marks(t).join() === "CheckMark");
    const [file, extra] = feishu.posts(later).filter((p) => !p.text.startsWith("⏸"));
    assert(!extra && file?.type === "file" && file.thread === pong && file.file.name === "笔记.txt" && String(file.file.bytes) === "notes body", JSON.stringify([file, extra]));
    assert(!slack.posts(since).length, "something went to Slack");
  });

  await check("F15 group files: a picture and an attachment beside the @mention are saved, the picture is seen and answered in the thread; a file asked about by a quote or in its thread comes along; feishu_send posts there, also in a group without threads", async () => {
    const since = Date.now();
    const red = feishu.addFile("image", png(64, 64, [220, 20, 20]), "image/png");
    const notes = feishu.addFile("file", Buffer.from("attached"));
    const content = [[{ tag: "at", user_id: "@_user_1", user_name: "IT Bot" }, { tag: "text", text: " What single color fills the attached picture? Reply with just the color name." }], [{ tag: "img", image_key: red }]];
    const m = feishu.at("", { msg_type: "post", content: JSON.stringify({ title: "", content, content_v2: content, files: [{ file_key: notes, file_name: "a.txt", is_folder: false }] }) });
    await marked(m, "CheckMark");
    const [chat] = await chats(m.message_id, false, GROUP);
    const [frame] = await userMessages(chat.id);
    const path = `${await home()}/inbox/feishu/${Number(m.create_time) / 1000}-image-1.png`;
    assert(frame.includes('place="channel"') && frame.includes(`\n[image]\n[file: a.txt]\n[file: ${path}, image/png, `) && readFileSync(path).equals(feishu.files.get(red).bytes), frame);
    assert(readFileSync(path.replace("image-1.png", "a.txt"), "utf8") === "attached", "the attachment was not saved");
    const [answer, extra] = feishu.posts(since);
    assert(!extra && answer?.chat === GROUP && answer.thread === m.message_id && /red/i.test(answer.text), JSON.stringify([answer, extra]));

    // A file cannot carry an @mention: the message or thread that asks about it brings it.
    const report = () => feishu.dm("", { chat_id: GROUP, msg_type: "file", content: JSON.stringify({ file_key: feishu.addFile("file", Buffer.from("the code is teal-77")), file_name: "report.txt" }) });
    for (const about of ["quote", "thread"]) {
      const file = report();
      const ask = feishu.at("Which code does the attached file give? Read it and reply with the code only.", { [about]: file.message_id });
      await marked(ask, "CheckMark");
      const [opened] = await chats(about === "quote" ? ask.message_id : file.message_id, false, GROUP);
      const [asked] = await userMessages(opened.id);
      const saved = `${await home()}/inbox/feishu/${Number(file.create_time) / 1000}-report.txt`;
      assert(asked.includes(`[owner] [file: report.txt]\n[file: ${saved}, `) && asked.indexOf(saved) < asked.indexOf("</context>"), asked);
      assert(/teal-77/.test(feishu.posts(ask.at).at(-1)?.text), JSON.stringify(feishu.posts(ask.at)));
    }

    const send = `Call the feishu_send tool once with only file="${await home()}/笔记.txt". After it succeeds, reply with exactly NO_REPLY.`;
    const sent = async (message) => {
      await approveUntil("the file", () => feishu.marks(message).join() === "CheckMark");
      const [file, more] = feishu.posts(message.at).filter((p) => !p.text.startsWith("⏸"));
      assert(!more && file?.type === "file" && file.chat === message.chat_id && String(file.file.bytes) === "notes body", JSON.stringify([file, more]));
      return file;
    };
    assert((await sent(feishu.at(send, { thread: m.message_id }))).thread === m.message_id, "the file left the thread");
    const plain = feishu.at(send, { chat_id: PLAIN_GROUP });
    const file = await sent(plain);
    assert(!file.thread && file.reply === plain.message_id, JSON.stringify(file));
  });

  await check("F17 scheduled runs with both connected: each follows its lines, feishu_send 'here' too; a refused group post and a run without a line reach the owner's DM", async () => {
    const since = Date.now();
    const runs = {
      noline: say("sched-noline"),
      both: say("sched-both", `Slack: ${slackIds.CHAN}`, `Feishu: ${GROUP}`),
      feishudm: say("sched-feishudm", "Feishu: dm"),
      notin: say("sched-notin", `Feishu: ${NOT_IN}`),
      none: say("sched-none", "Feishu: none"),
      here: `Call the feishu_send tool once with only file="${await home()}/笔记.txt".\nAfter it succeeds, reply with exactly NO_REPLY.\nFeishu: ${GROUP}`,
    };
    await withRuns(runs, async (runOf) => {
      await approveUntil("the posts", () => feishu.posts(since).some((p) => p.file) && ["noline", "feishudm", "notin"].every((k) => allPosts(since).some((p) => p.includes(`sched-${k}`))) && allPosts(since).filter((p) => p.includes("sched-both")).length === 2, 180_000);
      await ended("none", runOf);
      await ended("here", runOf);
      await sleep(3000);
      only(since, "sched-noline", [new RegExp(`^${slackIds.DM} sched-noline\\W*\\n\\n_This schedule names no target\\. .*"Feishu: dm"`)]);
      only(since, "sched-both", [new RegExp(`^${slackIds.CHAN} sched-both\\W*$`), new RegExp(`^${GROUP} sched-both\\W*$`)]);
      only(since, "sched-feishudm", [new RegExp(`^${CHAT} sched-feishudm\\W*$`)]);
      only(since, "sched-notin", [new RegExp(`^${CHAT} Couldn't post '.+' to ${NOT_IN}: add the bot to that group, or check the group ID \\(.*230002\\)\\)\\.\\n\\nsched-notin`)]);
      only(since, "sched-none", []);
      const [sent, extra] = feishu.posts(since).filter((p) => p.file);
      assert(!extra && sent.chat === GROUP && !sent.thread && String(sent.file.bytes) === "notes body", JSON.stringify([sent, extra]));
      for (const key of ["noline", "both", "feishudm", "notin", "here"]) assert(await delivered((await runOf(key)).id), `${key} is not marked delivered`);
      assert(!(await delivered((await runOf("none")).id)), "a Feishu: none run is marked delivered");
    });
  });

  await check("F23 voice on both platforms: each speaks its own replies, and a scheduled run is not spoken", async () => {
    // The stand-in keeps every text it was asked for, F22's too.
    const before = (await fakeSpeech()).texts.length;
    await saveBot("feishu", { ...feishuCfg, voiceReplies: true });
    await saveBot("slack", { ...slackCfg, voiceReplies: true });
    const since = Date.now();
    await withRuns({ silent: say("sched-voice", "Slack: dm", "Feishu: dm") }, async () => {
      await until("the posts", () => allPosts(since).filter((p) => p.includes("sched-voice")).length === 2, 180_000);
      const f = feishu.dm("Reply with exactly from-feishu and nothing else.");
      await marked(f, "CheckMark");
      await until("the voice", () => feishu.posts(since).some((p) => p.type === "audio"));
      await sleep(3000);
      const texts = (await fakeSpeech()).texts.slice(before);
      assert(texts.length === 1 && /from-feishu/.test(texts[0]) && !slack.uploads.length, JSON.stringify([texts, slack.uploads.length]));
    });
    await saveBot("feishu", feishuCfg);
    await saveBot("slack", slackCfg);
  });

  await check("F18 a scheduled run's problems go to the DM on its platform: ⏸ and ⚠️", async () => {
    const since = Date.now();
    await withRuns({ waits: `Use the Write tool to create the file ${ROOT}/waits.txt with the content x, then reply with exactly sched-waits.\nFeishu: ${GROUP}` }, async (runOf) => {
      await until("the ⏸ line", () => feishu.posts(since).some((p) => p.text.startsWith("⏸")));
      await client.cancelAgent((await runOf("waits")).id);
      await until("the ⚠️ line", () => feishu.posts(since).some((p) => p.text.startsWith("⚠️")), 60_000);
      await sleep(2000);
      const [wait, warn, ...more] = allPosts(since);
      assert(new RegExp(`^${CHAT} ⏸ Scheduled run '.+' is waiting for approval in Paseo: `).test(wait), wait);
      assert(new RegExp(`^${CHAT} ⚠️ Scheduled run '.+' (stopped before finishing|failed: )`).test(warn) && !more.length, JSON.stringify([warn, more]));
    });
  });

  await check("F19 an agent asked for a schedule in the Feishu DM ends its prompt with Feishu: dm", async () => {
    const m = feishu.dm("Create a Paseo schedule with the create_schedule tool: every day at 09:00 Asia/Tokyo, send me a one-line joke. Do not run it now.");
    const list = () => [JSON.parse(cli(["schedule", "ls", "--json"]))].flat();
    const [made] = await approveUntil("the schedule", () => list().length && list());
    try {
      await approveUntil("the answer", () => feishu.marks(m).join() === "CheckMark");
      const { prompt } = JSON.parse(cli(["schedule", "inspect", made.id, "--json"]));
      assert(new RegExp(`\\nFeishu: (dm|${CHAT}:?)\\s*$`).test(prompt), prompt);
    } finally {
      cli(["schedule", "delete", made.id]);
    }
  });

  await check("F20 with Slack off, what was meant for it comes to the Feishu DM with the reason; no line means the Feishu DM", async () => {
    await saveBot("slack", { ...slackCfg, enabled: false }, "off");
    const since = Date.now();
    await withRuns({ off: say("sched-off", `Slack: ${slackIds.CHAN}`), twice: say("sched-twice", "Slack: dm", "Feishu: dm"), alone: say("sched-alone") }, async (runOf) => {
      await until("the posts", () => ["sched-off", "sched-alone", "sched-twice"].every((w) => allPosts(since).some((p) => p.includes(w))) && feishu.posts(since).length === 4, 180_000);
      await sleep(3000);
      only(since, "sched-off", [new RegExp(`^${CHAT} Couldn't post '.+' to Slack: Slack is not connected for this bot\\.\\n\\nsched-off`)]);
      only(since, "sched-alone", [new RegExp(`^${CHAT} sched-alone\\W*$`)]);
      const notes = feishu.posts(since).filter((p) => /to Slack: Slack is not connected for this bot\.$/.test(p.text));
      assert(feishu.posts(since).length === 4 && notes.length === 1, JSON.stringify(allPosts(since)));
      for (const key of ["off", "twice", "alone"]) assert(await delivered((await runOf(key)).id), `${key} is not marked delivered`);
    });
  });

  await check("F21 setup: a new app by QR code; an existing one unless another bot or program is on it, which the card also reports later", async () => {
    // Made like a real one: the SDK does not connect with an ID of another form.
    const SECOND_APP = "cli_fedcba9876543210";
    const { botId } = await rpc("homebot", "bot.create", { name: "IT Second", parent: `${ROOT}/bots` });
    const card = async () => (await rpc("homebot-channels", "feishu.bots")).find((b) => b.botId === botId);
    const scan = async (existing, client_id) => {
      const since = Date.now();
      feishu.scan = null;
      await rpc("homebot-channels", "feishu.connect", { botId, existing });
      const { url } = await until("the QR code", async () => (await card()).setup?.code, 10_000);
      const asked = new URL(url).searchParams;
      assert(asked.get("createOnly") === (existing ? null : "true") && asked.get("name") === (existing ? null : "IT Second") && asked.get("addons"), url);
      feishu.scan = { client_id, client_secret: APP_SECRET, user_info: { open_id: OWNER, tenant_brand: "feishu" } };
      await until("the setup's end", async () => !(await card()).setup, 20_000);
      return { ...(await card()), posts: feishu.posts(since).map((p) => p.text) };
    };
    const refused = async (client_id, why) => {
      const { settings, error, posts } = await scan(true, client_id);
      assert(!settings && why.test(error) && !posts.length, JSON.stringify([settings, error, posts]));
    };
    await refused(APP_ID, /already connected to IT Bot/);
    await refused(SECOND_APP, /Another program or computer is connected/);
    for (const existing of [false, true]) {
      feishu.online = existing ? 0 : 1;
      const { settings, error, posts } = await scan(existing, SECOND_APP);
      assert(settings?.appId === SECOND_APP && !error && posts.length === 1 && /You are its owner.* Send \/new to start over/.test(posts[0]), JSON.stringify([settings, error, posts]));
      await until("the second bot on", () => feishu.sockets.size === 2, 10_000);
      feishu.online = 2;
      if (existing) await until("the warning", async () => /Another program/.test((await card()).status.warning), 45_000);
      await rpc("homebot-channels", "feishu.disconnect", { botId });
      await until("the second bot off", () => feishu.sockets.size === 1, 10_000);
    }
  });
  await check("F16 daemon restart with no client: connects by itself, a redelivered message is not answered again, idle chats are archived", async () => {
    const m = feishu.dm("Reply with exactly before and nothing else.");
    await marked(m, "CheckMark");
    await client.close();
    cli(["daemon", "stop"]);
    await until("socket closed", () => !feishu.sockets.size, 15_000);
    cli(["daemon", "start"], { ...daemonEnv, HOMEBOT_CHANNELS_IDLE_MS: "30000" });
    await until("socket after the restart", () => feishu.sockets.size === 1, 40_000);
    const since = Date.now();
    feishu.deliver(m);
    const next = feishu.dm("Reply with exactly after and nothing else.");
    await marked(next, "CheckMark");
    const posts = feishu.posts(since).map((p) => p.text);
    assert(posts.length === 1 && /after/i.test(posts[0]), JSON.stringify(posts));
    assert(!cli(["plugin", "logs", "homebot-channels"]).includes(APP_SECRET), "the app secret is in the plugin log");
    await connect();
    const [chat] = await chats("dm");
    await until("the idle DM chat archived", async () => (await paseo.agents.ref(chat.id).refresh()).agent.archivedAt, 90_000);
  });
} catch (error) {
  console.log(String(error?.stack ?? error));
  try {
    console.log(cli(["plugin", "logs", "homebot-channels"]).split("\n").slice(-60).join("\n"));
  } catch {}
  process.exitCode = 1;
} finally {
  await client?.close().catch(() => {});
  try {
    cli(["daemon", "stop"]);
  } catch (error) {
    console.log("daemon stop:", error.message);
  }
  await feishu.close();
  await slack.close();
  rmSync(ROOT, { recursive: true, force: true });
  const slugged = `${ROOT.replace(/[/.]/g, "-")}-`;
  for (const dir of [join(homedir(), ".claude/projects"), `${TMP}/claude-${process.getuid?.() ?? ""}`]) {
    try {
      for (const name of readdirSync(dir)) if (name.startsWith(slugged)) rmSync(join(dir, name), { recursive: true, force: true });
    } catch {}
  }
  console.log(`\n${results.join("\n")}\n${process.exitCode ? "FAILED" : "ALL PASSED"}`);
}
