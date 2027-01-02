# paseo-homebot-channels

**Slack and Feishu are optional ways into your [Homebot](https://github.com/wangfh5/paseo-homebot) workspace.** Send the bot a DM, or mention it in a Slack channel or a Feishu group. The plugin routes messages to native [Paseo](https://paseo.sh) side chats, so your main chat stays free. Paseo runs the agents and schedules. Homebot supplies the same instructions, skills and memory you use in the workspace.

[Overview](OVERVIEW.md) · [中文概览](OVERVIEW.zh-CN.md) · [Implementation notes](docs/DESIGN.md)

![One bot, in Slack and Feishu: DMs and threads get their own chats in the bot's workspace beside the main chat, schedules can post to either or both, and every chat shares its soul, skills and memory](assets/promo/cover.png)

## Install

Requires Paseo 0.20.0 or later and the [homebot](https://github.com/wangfh5/paseo-homebot) plugin on the same host; install homebot first. Plugins are trusted, unsandboxed code, and must be enabled on the target daemon (`"pluginsEnabled": true` in its `config.json`, then `paseo daemon reload`).

```sh
paseo plugin install git:wangfh5/paseo-homebot                            # if not installed yet
paseo plugin install git:wangfh5/paseo-homebot-channels                   # add --host <host:port> for another host
paseo plugin ls                                                           # homebot-channels: running
```

Paseo installs the runtime dependencies with `npm ci`, so `npm` must be on the daemon's PATH. Install it on the computer that runs the bot; that computer needs only outbound access to Slack (Socket Mode) or Feishu (long connection).

## Connect a bot to Slack

About 3 minutes per bot, on the computer that runs it. For Feishu, go to [Connect a bot to Feishu](#connect-a-bot-to-feishu); a bot can have both.

1. Make sure both `homebot` and this plugin are installed on that computer's Paseo (see Install).
2. In the bot's workspace, press the bot's icon in the header, then **Open** next to **Slack** in the panel. **Settings › Plugins › Homebot channels › Slack** shows the same card for every bot on this computer.
3. **New Slack app (the usual way):** tap **Open Slack with <bot>'s app**. Slack opens with everything filled in. Pick your workspace, then **Create**, **Install to Workspace**, **Allow**. If the browser is signed in to the wrong workspace, use **Copy manifest** and paste it under *Create New App › From a manifest*.
   Optional: **Save icon as PNG** (desktop and web app) saves the bot's icon as a 1024 px PNG for *Basic Information › Display Information › App icon*; Slack does not take SVG.
4. Copy two tokens from the Slack app's pages into the card:
   - **Bot User OAuth Token** (`xoxb-…`) from *OAuth & Permissions*.
   - **App-Level Token** (`xapp-…`) from *Basic Information › App-Level Tokens › Generate*, with the scope `connections:write`.
5. Tap **Verify & save**. If something is wrong it says what in plain words. If the app lacks permissions, it names them and shows the manifest keys to merge in on the app's *App Manifest* page; save there, reinstall the app, and verify again.
6. In Slack, DM the bot "hi". It replies once with what to do (it passes nothing on yet). The card shows *Received "hi" from U…*; tap **That's me**. The bot answers "Linked". For your second bot in the same workspace you skip this step: the card links the owner of your other bots by itself.
7. In each channel where the bot should listen to @mentions or post, run `/invite @<bot>`.

### Reusing a Slack app made elsewhere

Skip step 3 and paste that app's two tokens in step 4. Turning on Socket Mode for an app moves its events away from whatever received them before (for example Orca), which then stops receiving them. Verify checks the app's permissions; such an app may need a few more scopes and the `message.im`, `message.channels` and `message.groups` events, and the card shows the exact manifest keys to add. If the app has no App-Level Token yet, generate one with `connections:write`.

### Using it

- DM the bot: a separate "[Slack] DM" chat in the bot's workspace answers in the DM, so the main chat stays yours in Paseo. Reply in a thread under any DM message for a separate "[Slack] DM thread" chat that starts with that thread. Send `stop` or `停` to interrupt.
- `!new` starts over and `!compact` shrinks a long chat, for the DM or the thread you type it in.
- @mention it in a channel: it answers in a thread from a separate `[Slack] #channel - …` side chat. Keep replying in the thread without @. @mention it inside someone else's thread and it reads the thread first.
- Slack chats are archived after three idle days by default. Change the interval or turn it off in **Bot → Auto-archive channel chats**. Replying in an archived thread reopens its chat.
- **Slack → While busy** controls follow-up messages per bot. **Steer** (default) sends them into the current turn, falling back to interruption if needed. **Queue** waits for the turn to finish. **Interrupt** cancels it and starts a new turn.
- Send pictures or files; they are saved under the bot's `inbox/slack/`.

<p align="center">
  <a href="assets/slack-connected.png"><img src="assets/slack-connected.png" alt="Slack settings for Atlas with While busy set to Steer and Voice replies on" width="480"></a>
</p>

## Connect a bot to Feishu

You can talk to the bot in its Feishu DM and @mention it in groups, and send files and pictures both ways. [Scheduled runs](#schedules) can post their results there. A bot can have Slack and Feishu connected at the same time, each with its own settings, switch and chats; answers go back to where you asked.

1. In the bot's workspace, press the bot's icon in the header, then **Open** next to **Feishu** in the panel, and press **Get QR code**. **Settings › Plugins › Homebot channels › Feishu** shows the same card for every bot on this computer.
2. Scan the code with Feishu on your phone, or open the link under it, and confirm the new app. Its name, permissions and events are filled in; there is nothing to copy or paste. The code expires after the time shown.
3. The bot sends you a message and the card shows **On**. Whoever scanned the code is the bot's owner; messages from anyone else are dropped.
4. Optional: Feishu does not take over the bot's icon. **Save icon as PNG** (desktop and web app) saves it; add it in Feishu's developer console, linked on the card, under *Credentials & Basic Info › App icon*.

<p align="center">
  <a href="assets/feishu-setup.png"><img src="assets/feishu-setup.png" alt="Feishu card for Researcher with the QR code to scan" width="380" align="middle"></a>
  <a href="assets/feishu-connected.png"><img src="assets/feishu-connected.png" alt="Feishu settings for Atlas, connected, with While busy set to Steer and Voice replies on" width="380" align="middle"></a>
</p>

To connect an app you already have, for example after **Disconnect**, press **Use existing app** instead and choose it after scanning; Feishu shows which permissions it adds. Do not take an app that another program or computer uses: one that is connected at that moment is refused, but one that is switched off cannot be told. If the bot sends its first message but never answers yours, open the app in Feishu's developer console and set *Events & Callbacks* to receive events through a long connection.

- DM the bot: a separate "[Feishu] DM" chat in the bot's workspace answers. Reply **in a thread** under any message for a "[Feishu] DM thread" chat of its own that starts with that thread.
- A plain (quote) reply stays in the DM's chat and brings the quoted message along, so "tell me more about number 3" works under a list.
- In a group, add the bot, then @mention it: it answers in a thread under your message, from a "[Feishu] #group name" chat of that thread's own. @mention it **every time**, also inside the thread; without that Feishu does not pass the message on. @mention it in a thread someone else started and it answers there.
- It cannot read what others write in a group: at most the message you reply to, or the first message of a thread. Paste in anything else it should know.
- `stop` or `停`, `/new`, `/compact`, **While busy** and the idle archive work as on Slack. Slack keeps a leading `/` for itself, so there the commands start with `!`; `!` works in Feishu too.
- The bot's mark on your message: typing (working on it), a green check (answered), a red cross (failed) or a grey crossed-out bell (stopped).
- Send text, pictures, files, voice messages and videos; files are saved under the bot's `inbox/feishu/`, and pictures are also shown to the model. A sticker, a card or forwarded messages get a short "can't read this kind of message". Files in a message you quote, or in the first message of a new thread, come along too.
- In a group, put pictures in the same message as the @mention. A file goes out on its own there: reply to it with an @mention, and the bot gets the file, also one that someone else sent.
- The bot can send pictures (up to 10 MB) and other files (up to 25 MB), and post extra messages, with its `feishu_send` tool.

- Do not connect the same app anywhere else, such as on another computer or in another program: Feishu gives each message to only one of an app's connections, at random. The card warns when something else is connected to it as well.
- **Disconnect** deletes the credentials from this computer. The app stays in Feishu until you delete it in the developer console, and you can connect it again.
- Lark (larksuite.com) accounts should work the same way but are untested.

## Voice replies

Optional, off by default: after each answer in text, the bot also sends it as speech. The speech is made by the [MiniMax speech](https://github.com/wangfh5/paseo-minimax-tts) plugin on the same computer, with its voice and its settings, and billed to your MiniMax account. Without that plugin everything else works as before.

1. Install MiniMax speech 0.5.0 or later, the first version that can speak text for other plugins, and save an API key in its settings.
2. Turn on **Voice replies** on the bot's Slack or Feishu card; each platform has its own switch. While something is missing, the switch is disabled and says what.

| Command (Slack: `!voice …`) | Effect |
| --- | --- |
| `/voice on`, `/voice off` | Changes it for this conversation only (the DM, or one thread), whatever the switch says; kept across restarts |
| `/voice` | Says whether voice replies are on here and why, or what is missing; changes nothing |
| `/voice last` | Speaks the last reply, also with voice off or when it is long (up to 10,000 characters) |

In a Slack channel or a Feishu group, @mention the bot as for `!new` and `/new`.

- On Slack the voice is an MP3 that plays in place. In Feishu it is a native voice message, which needs `ffmpeg` with Opus support on the daemon's PATH; without it the MP3 comes as a file.
- Replies over about 1,500 characters are not spoken by themselves; a hint about `/voice last` comes at most once a day per conversation. Web addresses do not count.
- Only answers are spoken, including a worker's result that comes back to the conversation. Not spoken: errors, "Waiting for approval", `NO_REPLY`, answers to commands, scheduled runs, and what the bot posts with its send tools.
- The text never waits for the voice. When speech fails, the text stands, and Paseo shows a notification, at most one an hour per bot and platform.
- Voices of one conversation arrive in the order of their texts, so a voice can come after the text of the next answer.
- When MiniMax speech also reads the same chat aloud in Paseo, both use the same audio, billed once.

## Schedules

The plugin creates no schedules; use Paseo's own, or ask the bot to make one. Choose where the result goes with a `Slack:` or `Feishu:` line at the **end** of the prompt (Paseo titles runs after the first line):

```bash
paseo schedule create --name news-weekday --cwd ~/Bots/my-bot \
  --provider claude/<model> --mode auto --cron "0 9 * * 1-5" --timezone Europe/London \
  $'List what is new in my reading list today. Reply exactly NO_REPLY when there is nothing.\nSlack: C0123ABCD'
```

| Line | The result goes to |
| --- | --- |
| `Slack: dm` or `Feishu: dm` | your DM with the bot there |
| `Slack: C0…` or `G0…`, `Slack: #public-name` | a Slack channel (files need the ID) |
| `Feishu: oc_…` | a Feishu group the bot is in; ask the bot in that group for its ID |
| `Slack: none` or `Feishu: none` | nowhere |
| one line of each | both |
| no line | your DM; with both platforms connected, the Slack DM, with a reminder to add a line |

- Nothing gets lost when the target is missing: if the bot is not in that channel or group, the result comes to your DM on the same platform with a hint; if that platform is off or cannot be reached, to your DM on the other one with the reason.
- A run that waits for approval sends "⏸ Scheduled run … is waiting for approval in Paseo" to your DM, and a failed or stopped run a ⚠️ line, on the platform its line names.
- Reply in a thread under the post to discuss it, in a chat that already holds the post. In a Feishu group, @mention the bot there.
- Use `--mode auto`: without `--mode`, a run uses Claude's default mode (Always Ask) and waits in Paseo at every permission prompt.

## Security

- Only the linked owner's messages start turns. Messages from anyone else in a thread the owner brings the bot into reach the model as context, marked as information rather than instructions; that is still untrusted text.
- Slack and Feishu chats run on the bot's main provider, model and mode (`main` in `homebot.json`; default Claude in Paseo's Auto mode) and can start workers. Anything such a chat can read, it can post to the owner's DM or to any channel or group the bot is in.
- `slack_send` and `feishu_send` send only files inside the bot's home or the system temp folder. That guards against accidental uploads; it is not a boundary against an agent that can copy files.
- Tokens live in this host's Paseo plugin settings; revoking them in Slack is the kill switch. The Feishu app secret lives there too; the Feishu screen never receives it.

## Layout

| Path | Content |
| --- | --- |
| `index.server.ts` | settings, RPCs, hooks, idle-archive timer, cleanup |
| `server/router.ts` | which connectors run, the owner gate, routing (top-level DM → its [Slack] DM chat, any thread → side chat), `!new`/`!compact`/`!voice`, files in; Slack's RPCs |
| `server/replies.ts` | which turns post and where: frames, scheduled runs, worker results; which replies are spoken; ⏸ lines |
| `server/platform.ts` | what the shared code needs from a chat platform: the `Platform` interface and its message type |
| `server/send.ts` | `slack_send` and `feishu_send`: one tool, with each platform's description and channel IDs |
| `server/bots.ts` | homebot's workspaces and `homebot.json`, the current main, side chats, turns |
| `server/voice.ts` | voice replies: whether they can and should be made, speech from the MiniMax speech plugin, the last reply |
| `server/settings.ts` | changing this plugin's own settings from server code |
| `server/text.ts` | pure helpers: frame, thread history, titles, stop words and session commands, chunk, `NO_REPLY`, uuidv5 |
| `server/handle.ts` | the Paseo handle: captured from a hook or RPC, else a self-connection |
| `server/hooks.ts` | `agent.open.before` (the notes and send tools), `turn.after`, `permission.before`, workspace changes |
| `server/feishu/platform.ts` | `FeishuPlatform`, a `Platform`: one long connection; sending cards, files both ways, reactions, threads and quotes |
| `server/feishu/text.ts` | pure helpers: events and message formats in, Markdown a card accepts out, `Feishu:` parser |
| `server/feishu/agent.ts` | what agents get while Feishu is on: the Feishu note, the note on schedules and `feishu_send`'s description |
| `server/feishu/setup.ts` | connecting by QR code, the Feishu settings, the card's other actions |
| `server/feishu/api.ts` | loads the Feishu SDK; calls with rate-limit retries; errors without the secret |
| `server/slack/platform.ts` | `SlackPlatform`, a `Platform`: which events are messages, and Slack's side of each operation |
| `server/slack/agent.ts` | what agents get while Slack is on: the Slack note and `slack_send`'s description |
| `server/slack/text.ts` | pure helpers: Slack markup, `Slack:` parser, app ID, mention defusing |
| `server/slack/api.ts`, `server/slack/socket.ts` | Web API calls (posts, reactions, threads, files, Verify); one Socket Mode connection |
| `shared/contract.ts`, `shared/manifest.ts` | settings schema and RPCs; the app manifest and scopes |
| `client/slack-screen.tsx` | Settings › Plugins › Homebot channels › Slack, and the Explorer "Slack" tab of a bot workspace |
| `client/feishu-screen.tsx` | the same two places for Feishu |
| `client/common.tsx` | what both screens share |
| `client/web.ts` | web only: renders the bot icon to a PNG download |
| `test/` | unit tests, the fake Slack, Feishu and speech plugin, and an integration test for each platform (dev only) |

Runtime dependencies: `@larksuiteoapi/node-sdk` (pinned) for Feishu and `qrcode` for the QR picture. Slack uses only Node's global `WebSocket` and `fetch`; `ws` is a dev dependency of the fake Slack.

## Tests

```bash
npm install
npm run typecheck
npm run test:unit
npm run test:it   # about 10 minutes, real Claude turns on claude-haiku-4-5-20251001 (IT_MODEL overrides)
npm run test:it:feishu   # about 5 minutes, the same for Feishu
# The Slack test in two halves at once, every check in one of them, about 6 minutes:
IT_PART=1 npm run test:it & IT_PART=2 npm run test:it & wait
```

The integration tests need the `paseo` CLI (0.20.0 or later; last run on 0.23.2) and Claude Code signed in on this computer: its turns are real and cost tokens. They also need `ffmpeg`. They install homebot from `../paseo-homebot`, so clone [paseo-homebot](https://github.com/wangfh5/paseo-homebot) beside this repo or set `HOMEBOT_DIR`.

`test:it` starts a fake Slack (Web API, file downloads and uploads, Socket Mode) on a free port and an isolated daemon under `/tmp/hbc-it-<pid>/ph` with `pluginsEnabled` and its own `daemon.listen`. It installs homebot and this plugin from their folders, drives DMs, long replies, channel threads, files, schedules (including a stopped run) and a worker through the fake, briefly starts a second isolated daemon on the same app to check the split warning, and approves the test model's permission prompts itself (`claude-haiku-4-5-20251001` runs in Always Ask even when Auto is requested). It never touches `~/.paseo` or slack.com, stops the daemon, and deletes the test home and its Claude project folders when done.

`test:it:feishu` does the same under `/tmp/hbc-itf-<pid>` with a fake Feishu (API and long connection) and the fake Slack, one bot on both: DMs, groups, threads, quotes, marks, refused cards, files both ways, scheduled runs (also with Slack off), a worker, `!new` and `!compact`, and that nothing crosses from one platform to the other.

Voice replies are tested against `test/fake-tts`, a stand-in for the MiniMax speech plugin that plays a tone, so the tests cost nothing at MiniMax.

Three environment variables are **test only**; production daemons never set them. The daemon passes its environment to the plugin process.

- `HOMEBOT_CHANNELS_SLACK_API` points the plugin's Web API calls (and file downloads) at the fake Slack.
- `HOMEBOT_CHANNELS_FEISHU_API` points the Feishu SDK at the fake Feishu.
- `HOMEBOT_CHANNELS_IDLE_MS` shortens the 3-day idle archive (the Slack test uses 45 s, the Feishu one 30 s).

Client audit (a hit outside `client/web.ts` is a bug):

```bash
rg -n "document\.|window\.|localStorage|navigator\.|<[a-z]+[ >]|className=|onClick=" client/
```

## Known limits

- Reading Slack message links (`slack_read`) was cut from v1.
- `/newmain` does not touch the DM chat; after the configured idle period or `!new` the DM chat is archived (History keeps it) and the next DM opens a fresh one.
- `!new` in a thread clears that thread's chat in place; its Paseo timeline still shows the earlier messages above the session switch.
- The PNG export is web only (desktop and web app); the native apps hide the button.
- Paseo accepts an identical retried message silently, so a Slack event redelivered after a plugin restart is not answered twice but gets 👀 again.
- The Slack and Feishu notes and send tools are added when a bot chat opens. A main that was already open before that platform was set up gets them at its next reopen (a new main, a daemon restart or a plugin reload).
- If a thread's side chat was deleted (not archived) and the thread is not under a bot post, a reply there needs an @mention to open a new chat.
- `slack_send` and `feishu_send` send only files inside the bot's home or the system temp folder.
- Long replies are posted as at most two messages, then "cut here"; the full reply is in Paseo.
- A Feishu card holds at most five tables, and no picture from the web: further tables show as code blocks, pictures as links. A reply Feishu still refuses as a card arrives as plain text.
- Reading the other messages of a Feishu group takes the sensitive permission `im:message.group_msg`, which the plugin does not ask for. Even the message you reply to can be unreadable then; the bot is told so for a quote.
- In a Feishu group without threads the bot answers with a plain reply, and every @mention there gets a chat of its own.
- If the message a Feishu thread hangs from was recalled, the reply there cannot be posted; it is in Paseo.
- Connecting Feishu, and changing its settings, needs the daemon to listen on TCP, like the self-connect below.
- Voice replies and the voice commands need the daemon to listen on TCP as well.
- In a Feishu group without threads every @mention is a conversation of its own, so `/voice on` has no lasting effect there; use the switch.
- Self-connect needs the daemon to listen on TCP; it reads `paseo.pid` and `local-credential` from `PASEO_HOME`.

## License

[MIT](LICENSE)
