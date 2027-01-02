// Integration test: an isolated Paseo daemon (homes under <tmp>/hbc-it-*) with homebot and this plugin,
// driven through the fake Slack. Never touches ~/.paseo or slack.com. Usage: node test/it.mjs
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { APP_ID, BOT_USER, CHAN, DM, NOT_IN, TEAM, startFakeSlack } from "./fake-slack.mjs";
import { png } from "./png.mjs";
import { tone } from "./tone.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = resolve(HERE, "..");
// homebot checked out beside this repo, unless HOMEBOT_DIR says otherwise.
const HOMEBOT = resolve(process.env.HOMEBOT_DIR || resolve(PLUGIN, "../paseo-homebot"));
// The client this repo pins as a dev dependency; it must match the installed paseo CLI and daemon.
const CLIENT = join(PLUGIN, "node_modules/@getpaseo/client/dist");
// macOS's /tmp is a link to /private/tmp, and Paseo reports real paths.
const TMP = process.platform === "darwin" ? "/private/tmp" : "/tmp";
const ROOT = `${TMP}/hbc-it-${process.pid}`;
const PH = `${ROOT}/ph`;
const PH2 = `${ROOT}/ph2`;
const MODEL = process.env.IT_MODEL || "claude-haiku-4-5-20251001";
const OWNER = "U0OWNER1";
const BOT_TOKEN = "xoxb-1-test-bot";
const APP_TOKEN = `xapp-1-${APP_ID}-1-secret`;

const freePort = () =>
  new Promise((r) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => r(port));
    });
  });
const port = await freePort();
const fake = await startFakeSlack();
// env -i style: the daemon must not see this session's Paseo variables.
const baseEnv = Object.fromEntries(["HOME", "PATH", "USER", "LANG", "TMPDIR"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
// Test only: the fake Slack's address, and the idle archive: off at first (1 h), then 45 s from the daemon restart
// in I12 on, so I21 archives side chats that the restart left "closed", not "idle".
const daemonEnv = { ...baseEnv, HOMEBOT_CHANNELS_SLACK_API: fake.api, HOMEBOT_CHANNELS_IDLE_MS: "3600000" };
const restartEnv = { ...daemonEnv, HOMEBOT_CHANNELS_IDLE_MS: "45000" };
const cli = (args, env = baseEnv, home = PH) => execFileSync("paseo", [...args, "--home", home], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const cli2 = (args, env = baseEnv) => cli(args, env, PH2);
// Dictation is on by default and makes a daemon with a fresh home download a 482 MB speech model. It is set here because
// `paseo daemon start` drops PASEO_DICTATION_ENABLED.
const daemonConfig = (port) => JSON.stringify({ pluginsEnabled: true, daemon: { listen: `127.0.0.1:${port}` }, features: { dictation: { enabled: false } } });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 90_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(300);
  }
}
const results = [];
// IT_PART=1 or 2 runs half of the checks, so that both halves can run at once; the setup is in both.
const SETUP = /^I[0-3] /;
const PART_2 = /^I(16|17|18|19|20|23) /;
const { IT_PART } = process.env;
async function check(name, fn) {
  if (IT_PART && !SETUP.test(name) && PART_2.test(name) !== (IT_PART === "2")) return;
  const t = Date.now();
  try {
    await fn();
    results.push(`PASS ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
    console.log(results.at(-1));
  } catch (error) {
    results.push(`FAIL ${name}: ${error.message}`);
    console.log(results.at(-1));
    throw error;
  }
}
const assert = (ok, msg) => {
  if (!ok) throw new Error(msg);
};

let client;
let paseo;
async function connect() {
  const { DaemonClient } = await import(`${CLIENT}/daemon-client.js`);
  const { createPaseoApi } = await import(`${CLIENT}/index.js`);
  client = new DaemonClient({ url: `ws://127.0.0.1:${port}/ws`, clientId: `hbc-it-${Date.now()}`, clientType: "cli" });
  await client.connect();
  paseo = createPaseoApi(client);
}
const rpc = (plugin, method, input = {}) => client.invokePluginRpc(plugin, method, input);
const slackBots = () => rpc("homebot-channels", "slack.bots");
async function saveSettings(mutate) {
  const cur = await rpc("homebot-channels", "settings.slack.read");
  const values = structuredClone(cur.values ?? { bots: {} });
  mutate(values);
  const res = await rpc("homebot-channels", "settings.slack.write", { revision: cur.revision, values });
  assert(res.status === "saved", `settings not saved: ${JSON.stringify(res)}`);
}
const status = async () => (await slackBots())[0]?.status;
const userMessages = async (agentId) =>
  (await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 200 })).entries.filter((e) => e.item.type === "user_message").map((e) => e.item.text);
const replyAfter = (since, test = () => true) => until("a reply post", () => fake.posts(since).find((p) => p.channel === DM && test(p)));
const marked = (ts, mark, channel = DM, ms = 120_000) => until(`${mark} on ${ts}`, () => fake.marks(ts, channel).includes(mark) && !fake.marks(ts, channel).includes("eyes"), ms);
const chanPosts = (since, thread) => fake.posts(since).filter((p) => p.channel === CHAN && (thread === undefined || p.thread_ts === thread));
const dmPosts = (since) => fake.posts(since).filter((p) => p.channel === DM && !p.markdown_text.startsWith("⏸"));
const threadKey = (rootTs) => `slack:${TEAM}:${bot.botId}:${CHAN}:${rootTs}`;
const sideChats = async (rootTs) =>
  (await paseo.agents.list({ filter: { labels: { "homebot-channels.thread": threadKey(rootTs) }, includeArchived: true } })).entries.map((e) => e.agent);
/** Allows every pending permission (the test model runs in Always Ask) until `done()` holds. */
async function approveUntil(what, done, ms = 180_000) {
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
let bot;
let home;
const main = async () => (await paseo.workspaces.ref(bot.workspaceId).refresh()).metadata.homebot.mainAgentId;
/** The live [Slack] DM chat (archived ones excluded, as the plugin looks it up), or null. */
/** The chat bound to a thread under the DM message `rootTs` (archived ones included). */
const dmThreadChats = async (rootTs) =>
  (await paseo.agents.list({ filter: { labels: { "homebot-channels.thread": `slack:${TEAM}:${bot.botId}:${DM}:${rootTs}` }, includeArchived: true } })).entries.map((e) => e.agent);
const dmChat = async () =>
  (await paseo.agents.list({ filter: { labels: { "homebot-channels.thread": `slack:${TEAM}:${bot.botId}:${DM}:dm` } } })).entries[0]?.agent.id ?? null;

try {
  mkdirSync(PH, { recursive: true });
  writeFileSync(`${PH}/config.json`, daemonConfig(port));
  cli(["daemon", "start"], daemonEnv);
  cli(["plugin", "install", HOMEBOT]);
  cli(["plugin", "install", PLUGIN]);
  await connect();

  await check("I0 setup: both plugins running, bot created on the test model", async () => {
    const ls = JSON.parse(cli(["plugin", "ls", "--json"]));
    const plugins = Array.isArray(ls) ? ls : (ls.plugins ?? ls.entries ?? []);
    for (const id of ["homebot", "homebot-channels"]) assert(JSON.stringify(plugins.find((p) => p.id === id) ?? {}).includes("running"), `${id} not running: ${JSON.stringify(ls)}`);
    bot = await rpc("homebot", "bot.create", { name: "IT Bot", parent: `${ROOT}/bots` });
    home = (await paseo.workspaces.ref(bot.workspaceId).refresh()).metadata.homebot.home;
    const marker = JSON.parse(readFileSync(`${home}/homebot.json`, "utf8"));
    writeFileSync(`${home}/homebot.json`, JSON.stringify({ ...marker, main: { ...marker.main, model: MODEL } }, null, 2));
    // Also the /newmain path: the plugin must follow the new main without being told.
    await rpc("homebot", "bot.new-main", { botId: bot.botId, flush: false });
    await until("the rotated main", async () => (await main()) !== bot.mainAgentId, 30_000);
    assert((await slackBots()).length === 1, "slack.bots should list the bot");
  });

  await check("I1 verify: scopes, token errors in plain words, then connect", async () => {
    const missing = await rpc("homebot-channels", "slack.verify", { botToken: "xoxb-missing", appToken: APP_TOKEN });
    assert(missing.missingScopes.join() === "channels:history,groups:history,channels:read,groups:read,reactions:write,files:read,files:write", `missing ${missing.missingScopes}`);
    await rpc("homebot-channels", "slack.verify", { botToken: "xoxb-bad", appToken: APP_TOKEN }).then(
      () => assert(false, "bad bot token accepted"),
      (e) => assert(/Bot token rejected/.test(e.message), e.message),
    );
    await rpc("homebot-channels", "slack.verify", { botToken: BOT_TOKEN, appToken: "xapp-1-A0X-1-bad" }).then(
      () => assert(false, "bad app token accepted"),
      (e) => assert(/App-level token rejected/.test(e.message), e.message),
    );
    const ok = await rpc("homebot-channels", "slack.verify", { botToken: BOT_TOKEN, appToken: APP_TOKEN });
    assert(ok.missingScopes.length === 0 && ok.appId === APP_ID && ok.botUserId === BOT_USER, JSON.stringify(ok));
    const { missingScopes, ...ids } = ok;
    await saveSettings((v) => (v.bots[bot.botId] = { enabled: true, botToken: BOT_TOKEN, appToken: APP_TOKEN, ...ids }));
    await until("status on", async () => (await status())?.state === "on", 20_000);
    assert(fake.sockets.size === 1, `sockets ${fake.sockets.size}`);
    assert(!JSON.stringify(await slackBots()).includes("xoxb"), "a token leaked into slack.bots");
  });

  await check("I2 no owner: a DM updates the claim and gets one link hint; link posts Linked and returns the DM", async () => {
    const before = (await userMessages(await main())).length;
    const hintSince = Date.now();
    const ts = fake.dm(OWNER, "hi <@U0BOT> there");
    const claim = await until("claim", async () => (await slackBots())[0].claim, 10_000);
    assert(claim.userId === OWNER && claim.text === "hi  there", JSON.stringify(claim));
    const hints = () => fake.posts(hintSince).filter((p) => /^Not linked yet/.test(p.markdown_text));
    await until("link hint", async () => hints().length === 1, 5_000);
    assert(hints()[0].channel === DM && hints()[0].markdown_text.includes(OWNER), JSON.stringify(hints()[0]));
    fake.dm(OWNER, "hello again");
    await sleep(1500);
    assert(hints().length === 1, `the link hint repeated within 10 minutes: ${hints().length}`);
    assert((await userMessages(await main())).length === before && !(await dmChat()) && fake.marks(ts).length === 0, "an unclaimed DM reached the agent");
    const since = Date.now();
    const { dmChannelId } = await rpc("homebot-channels", "slack.link", { botId: bot.botId, userId: OWNER });
    assert(dmChannelId === DM, dmChannelId);
    assert(fake.posts(since).some((p) => p.channel === OWNER && /^Linked/.test(p.markdown_text)), "no Linked post");
    await saveSettings((v) => Object.assign(v.bots[bot.botId], { ownerUserId: OWNER, dmChannelId }));
    await until("claim cleared", async () => !(await slackBots())[0].claim, 5_000);
  });

  let pongTs;
  await check("I3 owner DM → its own [Slack] DM chat, not main → reply in the DM; 👀 then ✅", async () => {
    const since = Date.now();
    const mainBefore = (await userMessages(await main())).length;
    pongTs = fake.dm(OWNER, "Reply with exactly the word pong and nothing else.");
    await until("👀", () => fake.marks(pongTs).includes("eyes"), 15_000);
    const post = await replyAfter(since);
    assert(/^pong\W*$/i.test(post.markdown_text.trim()) && !post.thread_ts, JSON.stringify(post));
    await marked(pongTs, "white_check_mark");
    const chat = await dmChat();
    assert(chat && chat !== (await main()), "no separate DM chat");
    assert((await paseo.agents.ref(chat).refresh()).agent.title.startsWith("[Slack] DM - "), "DM chat title");
    const frames = (await userMessages(chat)).filter((t) => t.includes(`ts="${pongTs}"`));
    assert(frames.length === 1 && frames[0].startsWith('<channel source="slack" place="dm" thread="D0DM1:"'), frames[0]);
    assert((await userMessages(await main())).length === mainBefore, "the DM reached the main chat");
    assert((await paseo.agents.ref(chat).refresh()).agent.metadata?.homebotDelivered === true, "the DM chat is not marked delivered");
  });

  await check("I3b NO_REPLY → ✅ and nothing posted; a DM thread reply gets its own seeded chat and stays in the thread", async () => {
    const since = Date.now();
    const ts = fake.dm(OWNER, "Reply with exactly NO_REPLY and nothing else.");
    await marked(ts, "white_check_mark");
    assert(fake.posts(since).length === 0, `posted ${JSON.stringify(fake.posts(since))}`);
    const t2 = fake.dm(OWNER, "Reply with exactly the word threaded and nothing else.", { thread_ts: pongTs });
    const post = await replyAfter(since);
    assert(post.thread_ts === pongTs && /threaded/i.test(post.markdown_text), JSON.stringify(post));
    await marked(t2, "white_check_mark");
    const [chat, extra] = await dmThreadChats(pongTs);
    assert(chat && !extra && chat.id !== (await dmChat()) && chat.title.startsWith("[Slack] DM thread - "), JSON.stringify(chat?.title));
    const first = (await userMessages(chat.id))[0];
    assert(first.includes("<context") && first.includes("[owner] Reply with exactly the word pong") && first.includes(`thread="${DM}:${pongTs}"`), first);
    assert(!(await userMessages(await dmChat())).some((t) => t.includes(`ts="${t2}"`)), "the thread reply reached the DM chat");
  });

  await check("I4 gate: non-owner, bot posts, own posts, edits and other apps are dropped", async () => {
    const before = (await userMessages(await dmChat())).length;
    const tss = [
      fake.dm("U0STRANGER", "Reply exactly hacked"),
      fake.dm(OWNER, "bot post", { bot_id: "B0OTHER" }),
      fake.dm(BOT_USER, "own post"),
      fake.dm(OWNER, "edited", { subtype: "message_changed" }),
    ];
    const ts = fake.nextTs();
    fake.event({ type: "message", channel: DM, channel_type: "im", user: OWNER, text: "other app", ts, client_msg_id: "x" }, { appId: "A0OTHER" });
    await sleep(3000);
    assert((await userMessages(await dmChat())).length === before, "a gated message reached the agent");
    assert([...tss, ts].every((t) => fake.marks(t).length === 0), "a gated message got a reaction");
  });

  await check("I5 dedupe: a redelivered event and a reconnect overlap give one turn", async () => {
    const since = Date.now();
    const ts = fake.nextTs();
    const event = { type: "message", channel: DM, channel_type: "im", user: OWNER, text: "Reply with exactly dup-ok and nothing else.", ts, client_msg_id: `c-${ts}` };
    fake.event(event);
    fake.event(event);
    await marked(ts, "white_check_mark");
    fake.event(event, { envelopeId: "retry-1" });
    await sleep(3000);
    assert(fake.posts(since).length === 1, `posts ${fake.posts(since).length}`);
    assert(fake.acks.has("retry-1"), "retry not acked");
  });

  await check("I6 queue: three DMs during a running turn are answered together", async () => {
    const since = Date.now();
    const a = fake.dm(OWNER, "Write a 300-word story about a lighthouse keeper. No tools.");
    await until("👀 on the long turn", () => fake.marks(a).includes("eyes"), 15_000);
    const qs = ["Queued one.", "Queued two.", "Queued three. After the story, answer these three queued notes with exactly: merged"].map((t) => fake.dm(OWNER, t));
    for (const q of qs) await until("👀 on queued", () => fake.marks(q).includes("eyes"), 15_000);
    await marked(a, "white_check_mark");
    const afterStory = Date.now();
    for (const q of qs) await marked(q, "white_check_mark");
    // Claude may answer the queued notes in a turn of its own, after their ✅.
    await until("the merged reply", () => fake.posts(since).length >= 2, 30_000);
    await sleep(2000);
    const posts = fake.posts(since);
    assert(posts.length === 2, `expected story + one merged reply, got ${posts.length}: ${posts.map((p) => p.markdown_text.slice(0, 40)).join(" | ")}`);
    assert(fake.posts(afterStory).length <= 1, "more than one reply for the queued messages");
  });

  await check("I7 stop interrupts the running turn: ⏹ on it, the stop message is answered", async () => {
    const since = Date.now();
    const a = fake.dm(OWNER, "Write a 1500-word essay on the history of tea. No tools.");
    await until("👀", () => fake.marks(a).includes("eyes"), 15_000);
    await sleep(2500);
    const s = fake.dm(OWNER, "stop");
    await marked(a, "black_square_for_stop");
    await marked(s, "white_check_mark");
    const posts = fake.posts(since);
    assert(posts.length === 1 && posts[0].markdown_text.length < 1500, `posts: ${posts.map((p) => p.markdown_text.slice(0, 60)).join(" | ")}`);
  });

  await check("I8 a Slack turn waiting on a permission posts one ⏸ line", async () => {
    const since = Date.now();
    const ts = fake.dm(OWNER, `Use the Bash tool to run exactly: touch ${ROOT}/perm.txt — then reply done.`);
    const wait = await replyAfter(since, (p) => p.markdown_text.startsWith("⏸"));
    assert(/^⏸ Waiting for approval in Paseo: /.test(wait.markdown_text), wait.markdown_text);
    const ref = paseo.agents.ref(await dmChat());
    const pending = await until("pending permission", async () => (await ref.refresh())?.agent.pendingPermissions?.[0], 10_000);
    await ref.respondToPermission({ requestId: pending.id, response: { behavior: "deny", message: "Denied by the test." } });
    await marked(ts, "white_check_mark");
  });

  let lastTs;
  await check("I8b /newmain leaves Slack alone: the next DM goes to the same DM chat, not the new main", async () => {
    const old = await main();
    const chat = await dmChat();
    await rpc("homebot", "bot.new-main", { botId: bot.botId, flush: false });
    const fresh = await until("the new main", async () => ((await main()) !== old ? main() : null), 30_000);
    const ts = (lastTs = fake.dm(OWNER, "Reply with exactly newmain-ok and nothing else."));
    await marked(ts, "white_check_mark");
    assert((await dmChat()) === chat && (await userMessages(chat)).some((t) => t.includes(`ts="${ts}"`)), "the DM left its DM chat");
    assert(!(await userMessages(fresh)).some((t) => t.includes(`ts="${ts}"`)), "the DM reached the new main");
  });

  await check("I26 voice: nothing changes without the speech plugin; its state is told; then an MP3 follows the text", async () => {
    const say = async (text, extra) => {
      const since = Date.now();
      const ts = fake.dm(OWNER, text, extra);
      await marked(ts, "white_check_mark");
      return since;
    };
    const uploads = (since) => fake.uploads.filter((u) => u.at >= since);
    const voice = (since) => until("the voice", () => uploads(since)[0]);
    const silent = async (since, posts) => {
      await sleep(3000);
      assert(!uploads(since).length && dmPosts(since).length === posts, `uploads ${uploads(since).length}, posts ${JSON.stringify(dmPosts(since).map((p) => p.markdown_text.slice(0, 80)))}`);
    };
    const problem = async () => (await rpc("homebot-channels", "voice.status")).problem;
    const globalVoice = (on) => saveSettings((v) => (v.bots[bot.botId].voiceReplies = on));
    const speech = (change = {}) => rpc("paseo-minimax-tts", "test.set", change);

    // Without the plugin, even with the switch still on from before.
    assert(/^Needs the MiniMax speech plugin/.test(await problem()), await problem());
    await globalVoice(true);
    await silent(await say("Reply with exactly no-plugin and nothing else."), 1);
    let since = Date.now();
    await marked(fake.dm(OWNER, "!voice on"), "x");
    assert(/^❌ Couldn't turn voice on: Needs the MiniMax/.test(dmPosts(since)[0].markdown_text), dmPosts(since)[0].markdown_text);

    /** What a bare `!voice` answers, which the model must not see. */
    const told = async (text = "!voice", extra) => dmPosts(await say(text, extra))[0].markdown_text;
    const usage = "\n`!voice on` or `!voice off` changes that here; `!voice last` speaks the last reply.";
    assert(/^⚠️ No voice replies right now\. Needs the MiniMax/.test(await told()), "the missing plugin is not named");

    cli(["plugin", "install", `${PLUGIN}/test/fake-tts`]);
    const mp3 = tone(3);
    await speech({ mp3, old: true, hasKey: true });
    assert(/too old/.test(await problem()), await problem());
    await speech({ old: false, hasKey: false });
    assert(/no API key/.test(await problem()), await problem());
    assert(/^⚠️ No voice replies right now\. .*no API key/.test(await told()), "the missing key is not named");
    await silent(await say("Reply with exactly no-key and nothing else."), 1);
    await speech({ hasKey: true });
    assert((await problem()) === null, await problem());
    const before = (await userMessages(await dmChat())).length;
    for (const text of ["!voice", "!voice onn"]) {
      const answer = await told(text);
      assert(answer === `🔊 Voice replies are on in this DM, following the bot's Slack switch.${usage}`, answer);
    }
    assert((await userMessages(await dmChat())).length === before, "a voice command reached the model");

    since = await say("Reply with exactly spoken-one and nothing else.");
    const first = await voice(since);
    assert(first.channel_id === DM && !first.thread_ts && first.filename === "voice-reply.mp3" && first.bytes.toString("base64") === mp3, JSON.stringify({ ...first, bytes: first.bytes.length }));
    await silent(await say("Reply with exactly NO_REPLY and nothing else."), 0);
    await silent(await say("Reply with exactly voice-fails and nothing else."), 1);

    // Too long: one hint, and only the first time; the owner can still ask for it.
    const long = "Write the numbers from 1 to 600, separated by spaces, all of them. No tools, nothing else.";
    since = await say(long);
    await until("the hint", () => dmPosts(since).length === 2);
    assert(/Send `!voice last`/.test(dmPosts(since)[1].markdown_text), dmPosts(since)[1].markdown_text);
    await silent(await say(long), 1);
    since = await say("!voice last");
    await voice(since);
    assert((await speech()).texts.at(-1).includes("598 599 600"), "something else was spoken");

    // Off for the DM only, also after a reload; the switch still holds elsewhere, and `last` always works.
    since = await say("!voice off");
    assert(/^🔇 Voice replies are off in this DM/.test(dmPosts(since)[0].markdown_text), dmPosts(since)[0].markdown_text);
    cli(["plugin", "reload", "homebot-channels"]);
    await until("reconnected after reload", async () => fake.sockets.size === 1 && (await status())?.state === "on", 30_000);
    const off = await told();
    assert(off === `🔇 Voice replies are off in this DM, by its own setting.${usage}`, off);
    await silent(await say("Reply with exactly quiet-two and nothing else."), 1);
    since = await say("!voice last");
    await voice(since);
    assert(/quiet-two/.test((await speech()).texts.at(-1)), "not the last reply");
    since = await say("Reply with exactly in-thread and nothing else.", { thread_ts: pongTs });
    assert((await voice(since)).thread_ts === pongTs, "the voice left the thread");
    // On for one thread only.
    await globalVoice(false);
    since = await say("Reply with exactly silent-thread and nothing else.", { thread_ts: pongTs });
    await silent(since, 1);
    since = await say("!voice on", { thread_ts: pongTs });
    assert(/on in this thread\. `!voice off` stops them/.test(dmPosts(since)[0].markdown_text), dmPosts(since)[0].markdown_text);
    since = await say("Reply with exactly loud-thread and nothing else.", { thread_ts: pongTs });
    assert((await voice(since)).thread_ts === pongTs, "no voice in the thread");
    await silent(await say("Reply with exactly still-quiet and nothing else."), 1);
  });

  await check("I22 a long reply is split into two posts at a newline, nothing lost", async () => {
    const since = Date.now();
    const ts = fake.dm(OWNER, "Output the lines 'row 1' to 'row 1500' (for example 'row 7'), one per line, all 1500 of them, nothing else. Never abbreviate. No tools.");
    await marked(ts, "white_check_mark", DM, 240_000); // 1500 lines take the model a while
    const posts = dmPosts(since);
    assert(posts.length === 2, `expected 2 posts, got ${posts.length}: ${posts.map((p) => p.markdown_text.length).join(", ")}`);
    const [a, b] = posts.map((p) => p.markdown_text);
    assert(a.length <= 11_000 && /row \d+$/.test(a) && /^row \d+/.test(b), `bad cut: …${a.slice(-20)} | ${b.slice(0, 20)}…`);
    const rows = `${a}\n${b}`.split("\n").filter((l) => /^row \d+$/.test(l.trim()));
    assert(rows.length >= 1400 && new Set(rows).size === rows.length && !b.includes("cut here"), `rows ${rows.length}`);
  });

  let sideA;
  let threadA;
  await check("I14 channel @mention → its own [Slack] side chat, replies in the thread; later replies need no @", async () => {
    const since = Date.now();
    const mainBefore = (await userMessages(await main())).length;
    const ignored = fake.msg(OWNER, "Reply with exactly ignored and nothing else.");
    // Another app's post (CI, another bot): a reply under it without a mention is not this bot's business.
    const ciRoot = fake.seed(CHAN, "U0CIBOT", "Build 42 passed", undefined, { bot_id: "B0CI" });
    const underCi = fake.msg(OWNER, "LGTM", { thread_ts: ciRoot });
    threadA = fake.msg(OWNER, `<@${BOT_USER}> Reply with exactly side-one and nothing else.`);
    await marked(threadA, "white_check_mark", CHAN);
    const [chat, extra] = await sideChats(threadA);
    assert(chat && !extra, "expected exactly one side chat bound to the thread");
    sideA = chat.id;
    assert(chat.title.startsWith("[Slack] #general - Reply with exactly side-one"), chat.title);
    assert(chat.labels["homebot-channels.source"] === "slack" && chat.metadata?.homebot?.role === "side" && !chat.background, JSON.stringify(chat.metadata));
    assert(/side-one/i.test((await until("threaded reply", () => chanPosts(since, threadA)[0])).markdown_text), "wrong reply");
    const t2 = fake.msg(OWNER, "Reply with exactly side-two and nothing else.", { thread_ts: threadA });
    await marked(t2, "white_check_mark", CHAN);
    assert(chanPosts(since, threadA).some((p) => /side-two/i.test(p.markdown_text)), "no reply to the follow-up");
    assert((await sideChats(threadA)).length === 1 && (await userMessages(sideA)).length === 2, "the follow-up did not reach the same side chat");
    assert(fake.marks(ignored, CHAN).length === 0 && chanPosts(since).every((p) => p.thread_ts === threadA), "an unmentioned top-level message was answered");
    assert(fake.marks(underCi, CHAN).length === 0 && (await sideChats(ciRoot)).length === 0, "a reply under another app's post opened a side chat");
    assert((await userMessages(await main())).length === mainBefore, "a channel message reached the main chat");
  });

  await check("I15 @mention inside someone else's thread → a side chat seeded with the thread's earlier messages", async () => {
    const root = fake.seed(CHAN, "U0OTHER", "Thread root by someone else: the codeword is PLUM.");
    for (let i = 1; i <= 59; i++) fake.seed(CHAN, "U0OTHER", `filler ${i}`, root);
    const since = Date.now();
    const ts = fake.msg(OWNER, `<@${BOT_USER}> What is the codeword in this thread's first message? Reply with just the codeword.`, { thread_ts: root });
    await marked(ts, "white_check_mark", CHAN);
    const [chat] = await sideChats(root);
    const first = (await userMessages(chat.id))[0];
    for (const want of ["<context", "[U0OTHER] Thread root by someone else: the codeword is PLUM.", "[10 earlier messages left out]", "[U0OTHER] filler 59"]) assert(first.includes(want), `seed lacks ${want}`);
    assert(/PLUM/.test(chanPosts(since, root)[0]?.markdown_text), "the reply did not use the thread history");
  });

  await check("I25 !compact and !new: answered in place, scoped to the conversation's own chat; strangers' threads stay ignored", async () => {
    let since = Date.now();
    const dmBefore = await dmChat();
    const c = fake.dm(OWNER, "!compact");
    await marked(c, "white_check_mark");
    const compacted = dmPosts(since).find((p) => !p.thread_ts);
    assert(compacted && /^🗜️ Compacted \(was about \d+k tokens\)/.test(compacted.markdown_text), JSON.stringify(dmPosts(since)));
    assert((await userMessages(dmBefore)).at(-1) === "/compact", "no /compact in the DM chat");

    since = Date.now();
    const n = fake.msg(OWNER, "!new", { thread_ts: threadA });
    await marked(n, "white_check_mark", CHAN);
    assert(/^✨ Started over: this thread/.test(chanPosts(since, threadA)[0]?.markdown_text), JSON.stringify(chanPosts(since)));
    const live = async () => (await sideChats(threadA)).filter((a) => !a.archivedAt).map((a) => a.id);
    const [sideNew, ...more] = await live();
    assert(sideNew && sideNew !== sideA && !more.length, "the thread did not get one new chat in place of the old one");
    const t = fake.msg(OWNER, "Reply with exactly fresh and nothing else.", { thread_ts: threadA });
    await marked(t, "white_check_mark", CHAN);
    assert(chanPosts(since, threadA).some((p) => /fresh/i.test(p.markdown_text)) && (await live()).join() === sideNew, "the thread did not go on in its new chat");
    sideA = sideNew; // I21 follows the thread's current chat.

    since = Date.now();
    const d = fake.dm(OWNER, "!new");
    await marked(d, "white_check_mark");
    assert(/^✨ Started over: your next message opens a fresh/.test(dmPosts(since)[0]?.markdown_text) && (await dmChat()) === null, "the DM chat was not archived");
    const p = fake.dm(OWNER, "Reply with exactly the word anew and nothing else.");
    await marked(p, "white_check_mark");
    const fresh = await dmChat();
    assert(fresh && fresh !== dmBefore && (await userMessages(fresh)).length === 1, "the next DM did not open a fresh DM chat");
    lastTs = p; // I11 redelivers it: it must live in the current DM chat.

    since = Date.now();
    const stranger = fake.seed(CHAN, "U0OTHER", "Unrelated thread");
    const ignored = fake.msg(OWNER, "!new", { thread_ts: stranger });
    const none = fake.msg(OWNER, `<@${BOT_USER}> !compact`);
    await marked(none, "white_check_mark", CHAN);
    assert(chanPosts(since, none)[0]?.markdown_text === "Nothing to compact here yet." && (await sideChats(none)).length === 0, JSON.stringify(chanPosts(since)));
    assert(fake.marks(ignored, CHAN).length === 0 && chanPosts(since, stranger).length === 0, "!new in a stranger's thread was answered");
  });

  await check("I16 files: saved under inbox/slack, pictures shown to the model, too-large files named", async () => {
    const since = Date.now();
    const files = [
      fake.file("red.png", "image/png", png(64, 64, [255, 0, 0])),
      fake.file("notes.txt", "text/plain", Buffer.from("hello file")),
      fake.file("huge.bin", "application/octet-stream", Buffer.from("x"), 25 * 1024 * 1024),
    ];
    const ts = fake.dm(OWNER, "What single color fills the attached picture? Reply with just the color name.", { subtype: "file_share", files });
    await marked(ts, "white_check_mark");
    assert(/red/i.test(dmPosts(since)[0]?.markdown_text), `reply: ${dmPosts(since)[0]?.markdown_text}`);
    const frame = (await userMessages(await dmChat())).find((t) => t.includes(`ts="${ts}"`)) ?? "";
    for (const want of [`[file: ${home}/inbox/slack/${ts}-red.png, image/png,`, `${ts}-notes.txt, text/plain`, "[file: huge.bin could not be downloaded]"]) assert(frame.includes(want), `frame lacks ${want}: ${frame}`);
    assert(readFileSync(`${home}/inbox/slack/${ts}-notes.txt`, "utf8") === "hello file", "file not saved");
    assert(readFileSync(`${home}/inbox/.gitignore`, "utf8").trim() === "*", "no inbox/.gitignore");
  });

  await check("I17 slack_send: a file outside the bot home is refused; the DM chat sends one from home to the DM, then stays silent", async () => {
    // Neither in the bot home nor in the temp folder (on Linux ROOT is inside it).
    const outside = join(PLUGIN, `test/.outside-${process.pid}.txt`);
    writeFileSync(outside, "outside body");
    const path = `${home}/report.txt`;
    writeFileSync(path, "report body");
    const since = Date.now();
    const ts = fake.dm(
      OWNER,
      `First call the slack_send tool with to="dm" and file="${outside}"; it will return an error, do not retry or copy it. Then call slack_send once with to="dm", file="${path}" and text="here it is". After that succeeds, reply with exactly NO_REPLY.`,
    );
    await approveUntil("the upload", () => fake.uploads.some((u) => u.at >= since));
    await marked(ts, "white_check_mark");
    assert(fake.uploads.filter((u) => u.at >= since).length === 1, "more than one upload: the outside file was sent");
    const up = fake.uploads.find((u) => u.at >= since);
    assert(up.channel_id === DM && up.filename === "report.txt" && up.bytes.toString() === "report body" && up.initial_comment === "here it is", JSON.stringify({ ...up, bytes: undefined }));
    await marked(ts, "white_check_mark");
    assert(dmPosts(since).length === 0, `posted: ${dmPosts(since).map((p) => p.markdown_text).join(" | ")}`);
  });

  let chanPush;
  let dmPush;
  await check("I18 scheduled runs: Slack: line, DM by default, not-in-channel hint, NO_REPLY, ⏸ DM, slack_send 'here'", async () => {
    const digest = `${home}/digest.txt`;
    writeFileSync(digest, "digest body");
    const since = Date.now();
    const sched = (name, prompt) => {
      const out = JSON.parse(cli(["schedule", "create", "--name", name, "--cwd", home, "--provider", `claude/${MODEL}`, "--mode", "auto", "--every", "24h", "--run-now", "--json", prompt]));
      return out.id ?? out.schedule?.id;
    };
    const ids = [
      sched("it-chan", `Call the slack_send tool once with file="${digest}" and no "to". After it succeeds, reply with exactly sched-chan and nothing else.\nSlack: ${CHAN}`),
      sched("it-dm", "Reply with exactly sched-dm and nothing else."),
      sched("it-notin", `Reply with exactly sched-notin and nothing else.\nSlack: ${NOT_IN}`),
      sched("it-silent", "Reply with exactly NO_REPLY and nothing else."),
      sched("it-none", "Reply with exactly sched-none and nothing else.\nSlack: none"),
    ];
    // homebot's Bots row skips unread finishes Slack already showed: a run posted (or NO_REPLY) is marked, Slack: none is not.
    const runOf = async (id) => (await paseo.agents.list({ filter: { labels: { "paseo.schedule-id": id }, includeArchived: true } })).entries[0]?.agent;
    const deliveredOf = async (id) => {
      const run = await runOf(id);
      return run ? (await paseo.agents.ref(run.id).refresh()).agent.metadata?.homebotDelivered : undefined;
    };
    try {
      await approveUntil("the channel post", () => chanPosts(since).some((p) => /sched-chan/.test(p.markdown_text)), 240_000);
      chanPush = chanPosts(since).find((p) => /sched-chan/.test(p.markdown_text));
      assert(!chanPush.thread_ts, "a scheduled post went into a thread");
      const up = fake.uploads.find((u) => u.at >= since);
      assert(up?.channel_id === CHAN && !up.thread_ts && up.bytes.toString() === "digest body", "slack_send 'here' did not upload to the Slack: target");
      dmPush = await until("the DM post", () => dmPosts(since).find((p) => /sched-dm/.test(p.markdown_text)), 120_000);
      assert(!dmPush.thread_ts, "the DM post went into a thread");
      const hint = await until("the not-in-channel hint", () => dmPosts(since).find((p) => /sched-notin/.test(p.markdown_text)), 120_000);
      assert(new RegExp(`^Couldn't post '.*' to ${NOT_IN}: run /invite @testbot there`).test(hint.markdown_text), hint.markdown_text);
      const wait = fake.posts(since).find((p) => p.channel === DM && p.markdown_text.startsWith("⏸"));
      assert(/^⏸ Scheduled run '.+' is waiting for approval in Paseo: /.test(wait?.markdown_text), `no ⏸ DM: ${wait?.markdown_text}`);
      await sleep(8000);
      assert(!fake.posts(since).some((p) => /NO_REPLY/.test(p.markdown_text)), "NO_REPLY was posted");
      assert(dmPosts(since).length === 2 && chanPosts(since).length === 1, `extra posts: ${fake.posts(since).map((p) => `${p.channel}:${p.markdown_text.slice(0, 40)}`).join(" | ")}`);
      assert((await status())?.state === "on" && fake.sockets.size === 1, "a scheduled run's workspace archive stopped the connector");
      for (const i of [1, 3]) await until(`run ${i} marked delivered`, async () => (await deliveredOf(ids[i])) === true, 30_000);
      // Unset means not delivered; it is written only when it changes.
      const none = await until("the Slack: none run's reply", async () => {
        const run = await runOf(ids[4]);
        return run && run.status !== "running" && (await userMessages(run.id)).length && run;
      }, 120_000);
      await sleep(5000);
      assert((await deliveredOf(ids[4])) !== true, `a Slack: none run is marked delivered (${none.status})`);
      assert(!fake.posts(since).some((p) => /sched-none/.test(p.markdown_text)), "a Slack: none run was posted");
    } finally {
      for (const id of ids) if (id) cli(["schedule", "delete", id]);
    }
    const stored = (channel, text) => fake.messages.get(channel).find((m) => m.user === BOT_USER && m.text === text);
    chanPush = stored(CHAN, chanPush.markdown_text);
    dmPush = stored(DM, dmPush.markdown_text);
  });

  await check("I23 a scheduled run that is stopped before finishing DMs a ⚠️ line", async () => {
    const since = Date.now();
    const out = JSON.parse(cli(["schedule", "create", "--name", "it-stopped", "--cwd", home, "--provider", `claude/${MODEL}`, "--mode", "auto", "--every", "24h", "--run-now", "--json", "Write a 2000-word essay about rivers. No tools."]));
    const id = out.id ?? out.schedule?.id;
    try {
      const run = await until("the scheduled run", async () => (await paseo.agents.list()).entries.map((e) => e.agent).find((a) => a.labels?.["paseo.schedule-id"] === id && a.status === "running"), 60_000);
      await sleep(3000);
      await client.cancelAgent(run.id);
      const warn = await until("the ⚠️ DM", () => dmPosts(since).find((p) => p.markdown_text.startsWith("⚠️")), 60_000);
      assert(/^⚠️ Scheduled run '.+' (stopped before finishing|failed: )/.test(warn.markdown_text), warn.markdown_text);
      await sleep(3000);
      assert(dmPosts(since).length === 1 && chanPosts(since).length === 0, `extra posts: ${fake.posts(since).map((p) => p.markdown_text.slice(0, 40)).join(" | ")}`);
    } finally {
      if (id) cli(["schedule", "delete", id]);
    }
  });

  await check("I19 replying under the bot's own posts: a channel or DM push opens a side chat seeded with it", async () => {
    const since = Date.now();
    const t = fake.msg(OWNER, "Quote, word for word, the bot message shown in the thread context.", { thread_ts: chanPush.ts });
    await marked(t, "white_check_mark", CHAN);
    const [chat] = await sideChats(chanPush.ts);
    assert(chat && (await userMessages(chat.id))[0].includes("[bot] sched-chan"), "the side chat was not seeded with the push");
    assert(/sched-chan/.test(chanPosts(since, chanPush.ts)[0]?.markdown_text), `no threaded reply under the push: ${JSON.stringify(chanPosts(since))}`);
    const t2 = fake.dm(OWNER, "Quote, word for word, the bot message shown in the thread context.", { thread_ts: dmPush.ts });
    await marked(t2, "white_check_mark");
    const [dmThread] = await dmThreadChats(dmPush.ts);
    const frame = dmThread ? (await userMessages(dmThread.id))[0] : "";
    assert(frame.includes("<context") && frame.includes("[bot] sched-dm"), frame);
    const reply = dmPosts(since)[0];
    assert(reply?.thread_ts === dmPush.ts && /sched-dm/.test(reply.markdown_text), JSON.stringify(reply));
  });

  await check("I20 a worker's result comes back to the Slack conversation that asked", async () => {
    const since = Date.now();
    const ts = fake.dm(
      OWNER,
      "Delegate this with the Paseo create_agent tool: the worker's only task is to reply with exactly the word worker-pong. Say in one sentence that you started it, then end your turn. When its result arrives, tell me the exact word it replied.",
    );
    await approveUntil("the worker result", () => dmPosts(since).length >= 2 && /worker-pong/.test(dmPosts(since).at(-1).markdown_text), 300_000);
    await marked(ts, "white_check_mark");
    const tail = (await paseo.agents.ref(await dmChat()).timeline.refetch({ direction: "tail", limit: 100 })).entries;
    assert(tail.some((e) => e.item.type === "tool_call" && e.item.name === "agent_finished"), "no agent_finished notice in the DM chat");
    assert(dmPosts(since).every((p) => !p.thread_ts), "the result left the top-level DM");
  });

  await check("I9 socket: refresh_requested rotates without loss; a split app warns", async () => {
    const connects = fake.connects;
    fake.numConnections = 3;
    fake.frame({ type: "disconnect", reason: "refresh_requested" });
    await until("rotation", () => fake.connects === connects + 1 && fake.sockets.size === 1, 15_000);
    await until("warning", async () => /Another computer/.test((await status())?.warning ?? ""), 5_000);
    fake.numConnections = null;
    fake.frame({ type: "disconnect", reason: "warning" });
    await until("warning cleared", async () => fake.sockets.size === 1 && !(await status())?.warning, 15_000);
    const since = Date.now();
    const ts = fake.dm(OWNER, "Reply with exactly rotated and nothing else.");
    await marked(ts, "white_check_mark");
    assert(fake.posts(since).length === 1, "lost or duplicated after rotation");
  });

  await check("I10 socket: a dropped socket reconnects; invalid_auth and link_disabled stop with plain words", async () => {
    let connects = fake.connects;
    for (const ws of fake.sockets) ws.terminate();
    await until("reconnect", () => fake.connects > connects && fake.sockets.size === 1, 15_000);
    fake.openError = "invalid_auth";
    for (const ws of fake.sockets) ws.terminate();
    const st = await until("error state", async () => ((await status())?.state === "error" ? await status() : null), 20_000);
    assert(/App-level token rejected/.test(st.detail), st.detail);
    connects = fake.connects;
    fake.openError = null;
    await sleep(2500);
    assert(fake.connects === connects, "retried after a permanent error");
    const toggle = async () => {
      await saveSettings((v) => (v.bots[bot.botId].enabled = false));
      await saveSettings((v) => (v.bots[bot.botId].enabled = true));
      await until("on again", async () => (await status())?.state === "on", 15_000);
    };
    await toggle();
    fake.frame({ type: "disconnect", reason: "link_disabled" });
    const off = await until("link_disabled error", async () => ((await status())?.state === "error" ? await status() : null), 10_000);
    assert(/Socket Mode was turned off/.test(off.detail), off.detail);
    await toggle();
  });

  await check("I11 plugin reload: a redelivered message is refused by Paseo's messageId", async () => {
    cli(["plugin", "reload", "homebot-channels"]);
    await until("reconnected after reload", async () => fake.sockets.size === 1 && (await status())?.state === "on", 30_000);
    const chat = await dmChat();
    const before = (await userMessages(chat)).length;
    // Same DM chat, same message: the in-memory dedupe is gone, Paseo's receipt for (chat, messageId) is not.
    fake.dm(OWNER, "Reply with exactly newmain-ok and nothing else.", { ts: lastTs });
    await sleep(5000);
    assert((await userMessages(chat)).length === before, "a redelivery after reload made a new turn");
    // Paseo accepts an identical retry silently, so the plugin cannot tell and adds 👀 again (a known, cosmetic limit).
  });

  await check("I12 daemon restart with no client: self-connects and answers a DM", async () => {
    await client.close();
    cli(["daemon", "stop"]);
    for (const ws of fake.sockets) ws.terminate();
    const connects = fake.connects;
    cli(["daemon", "start"], restartEnv);
    await until("socket after restart", () => fake.connects > connects && fake.sockets.size === 1, 30_000);
    const since = Date.now();
    const ts = fake.dm(OWNER, "Reply with exactly restart-ok and nothing else.");
    await marked(ts, "white_check_mark");
    assert(fake.posts(since).some((p) => /restart-ok/.test(p.markdown_text)), "no reply after restart");
    assert(cli(["plugin", "logs", "homebot-channels"]).includes("self-connected"), "connected without self-connect?");
    await connect();
  });

  await check("I21 idle side chats are archived, found in History by title, and a later reply reopens the same chat; the DM chat starts fresh", async () => {
    const oldDm = await dmChat();
    const ref = paseo.agents.ref(sideA);
    console.log(`  side chat status after the restart: ${(await ref.refresh())?.agent.status}`);
    await until("the idle side chat archived", async () => (await ref.refresh())?.agent.archivedAt, 150_000);
    const history = await client.fetchAgentHistory({ search: "[Slack] #general" });
    assert(JSON.stringify(history.entries).includes(sideA), `History search missed it: ${JSON.stringify(history.entries).slice(0, 300)}`);
    assert(!(await paseo.agents.ref(await main()).refresh()).agent.archivedAt, "the main chat was archived");
    // The DM chat idles out the same way; the next DM opens a fresh one and the old one stays in History.
    await until("the idle DM chat archived", async () => (await paseo.agents.ref(oldDm).refresh())?.agent.archivedAt, 150_000);
    const dmTs = fake.dm(OWNER, "Reply with exactly fresh-dm and nothing else.");
    await marked(dmTs, "white_check_mark");
    const newDm = await dmChat();
    assert(newDm && newDm !== oldDm && (await userMessages(newDm)).length === 1, "the next DM did not open a fresh DM chat");
    assert(JSON.stringify((await client.fetchAgentHistory({ search: "[Slack] DM" })).entries).includes(oldDm), "the archived DM chat is not in History");
    const since = Date.now();
    const ts = fake.msg(OWNER, "Reply with exactly side-three and nothing else.", { thread_ts: threadA });
    await marked(ts, "white_check_mark", CHAN);
    assert(chanPosts(since, threadA).some((p) => /side-three/i.test(p.markdown_text)), "no reply after unarchive");
    assert(!(await ref.refresh()).agent.archivedAt && (await sideChats(threadA)).length === 2, "not the same, unarchived chat");
    // fresh (I25), side-three.
    assert((await userMessages(sideA)).length === 2, "the earlier conversation is not intact");
  });

  await check("I24 two daemons on one app: no connector without the bot live there; with it, both warn about the split", async () => {
    const port2 = await freePort();
    mkdirSync(PH2, { recursive: true });
    writeFileSync(`${PH2}/config.json`, daemonConfig(port2));
    cli2(["daemon", "start"], daemonEnv);
    cli2(["plugin", "install", HOMEBOT]);
    cli2(["plugin", "install", PLUGIN]);
    const { DaemonClient } = await import(`${CLIENT}/daemon-client.js`);
    const c2 = new DaemonClient({ url: `ws://127.0.0.1:${port2}/ws`, clientId: `hbc-it2-${Date.now()}`, clientType: "cli" });
    await c2.connect();
    try {
      const rpc2 = (plugin, method, input = {}) => c2.invokePluginRpc(plugin, method, input);
      const save2 = async (mutate) => {
        const cur = await rpc2("homebot-channels", "settings.slack.read");
        const values = structuredClone(cur.values ?? { bots: {} });
        mutate(values);
        assert((await rpc2("homebot-channels", "settings.slack.write", { revision: cur.revision, values })).status === "saved", "daemon 2 settings not saved");
      };
      const cfg = (await rpc("homebot-channels", "settings.slack.read")).values.bots[bot.botId];
      // Tokens for a bot that is not live on daemon 2 (e.g. copied settings): nothing connects there.
      await save2((v) => (v.bots[bot.botId] = cfg));
      await sleep(4000);
      assert(fake.sockets.size === 1, `daemon 2 connected without the bot: ${fake.sockets.size} sockets`);
      const bot2 = await rpc2("homebot", "bot.create", { name: "IT Bot Two", parent: `${ROOT}/bots2` });
      await save2((v) => (v.bots[bot2.botId] = cfg));
      const warned2 = async () => /Another computer/.test((await rpc2("homebot-channels", "slack.bots"))[0]?.status.warning ?? "");
      await until("daemon 2 connected and warned", async () => fake.sockets.size === 2 && (await warned2()), 20_000);
      // Daemon 1 learns at its next socket rotation (every 15 minutes, or when Slack asks).
      fake.frame({ type: "disconnect", reason: "refresh_requested" }, [...fake.sockets][0]);
      await until("daemon 1 warned", async () => /Another computer/.test((await status())?.warning ?? ""), 15_000);
      cli2(["daemon", "stop"]);
      await until("daemon 2 gone", () => fake.sockets.size === 1, 15_000);
      fake.frame({ type: "disconnect", reason: "refresh_requested" });
      await until("warning cleared", async () => fake.sockets.size === 1 && !(await status())?.warning, 15_000);
    } finally {
      await c2.close().catch(() => {});
      try {
        cli2(["daemon", "stop"]);
      } catch {}
    }
  });

  await check("I13 retiring the bot stops its connector", async () => {
    await rpc("homebot", "bot.retire", { botId: bot.botId });
    await until("socket closed", () => fake.sockets.size === 0, 15_000);
    assert((await slackBots()).length === 0, "retired bot still listed");
    const logs = cli(["plugin", "logs", "homebot-channels"]);
    assert(![BOT_TOKEN, APP_TOKEN, "secret"].some((t) => logs.includes(t)), "a token appears in the plugin log");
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
  await fake.close();
  rmSync(ROOT, { recursive: true, force: true });
  rmSync(join(PLUGIN, `test/.outside-${process.pid}.txt`), { force: true });
  // Claude Code names project and temp folders after the cwd with / and . turned into -.
  const slugged = `${ROOT.replace(/[/.]/g, "-")}-`;
  for (const dir of [join(homedir(), ".claude/projects"), `${TMP}/claude-${process.getuid?.() ?? ""}`]) {
    try {
      for (const name of readdirSync(dir)) if (name.startsWith(slugged)) rmSync(join(dir, name), { recursive: true, force: true });
    } catch {}
  }
  console.log(`\n${results.join("\n")}\n${process.exitCode ? "FAILED" : "ALL PASSED"}`);
}
