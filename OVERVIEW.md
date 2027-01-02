# Homebot channels

Homebot Channels connects Slack and Feishu to native Paseo side chats. Each bot uses its existing Homebot memory, permissions and schedules. A DM gets its own chat, and so does each thread. Scheduled runs can post their results to either. The next section describes Slack; [Feishu](#feishu) says what differs there.

## How it works

- Each bot gets its own Slack app, connected over Socket Mode, so the computer needs no public address. DMing the app means talking to that bot.
- Only one Slack user, the owner, is listened to. You claim the bot by DMing it once and tapping "That's me" in Paseo; until then a DM gets one reply (at most every 10 minutes per sender) saying so. A second bot in a workspace where you already own a bot on this host links you by itself. Messages from anyone else are dropped before any work is done.
- **DMs** go to one "[Slack] DM - first words" chat in the bot's workspace, never the main chat. Messages keep going to it until it has been idle for the configured interval (three days by default) or you send `!new`; then it is archived (History finds it) and the next DM opens a fresh one.
- **DM threads**: replying in a thread under any DM message (yours, the bot's answer, or a scheduled post) opens a "[Slack] DM thread - first words" chat of its own that already holds the thread so far; the bot answers in that thread, and later replies there reach the same chat.
- **Channels**: an @mention starts a thread with its own side chat, never the main chat. An @mention inside an existing thread also forwards that thread's earlier messages (the first message plus the latest 50, up to about 20,000 characters, with a note on what was left out). Later replies in the thread reach the same side chat without another @mention. Replying under the bot's own channel post (for example a scheduled push) opens a side chat that already holds the post.
- **Side chats** (channel and DM threads) are titled "[Slack] #channel - first words" or "[Slack] DM thread - first words". Set the idle interval in **Bot → Auto-archive channel chats** (default three days, with an Off option). After archiving, Paseo's History still finds them by title. A later reply in that thread reopens the same chat with its history. The main chat is never archived by this plugin.
- Messages sent while the bot is busy steer into the running turn by default (or interrupt on harnesses without steer), and can be switched per bot in **Slack → While busy** to Queue or Interrupt. The final reply is posted back as Markdown, split into parts when it is long. A reply of exactly `NO_REPLY` posts nothing.
- Reactions show progress: 👀 when Paseo accepts the message, then ✅ (answered or deliberately silent), ❌ (failed, with a one-line reason) or ⏹ (stopped).
- A message that is exactly `stop` or `停` (also `!stop`) interrupts the running turn. Paseo's own stop button works too.
- **Session commands**, typed as a whole message (in a channel thread after an @mention if the bot is not in the thread yet), act only on the chat behind that DM or thread: `!new` (also `!clear`, `!reset`) starts over: the top-level DM chat is archived and your next DM opens a fresh one, while a thread's chat is archived and a new empty one takes over the thread, like Paseo's own `/clear`. `!compact` runs the harness's own compaction (`/compact` on Claude Code, Codex, pi and Antigravity) and replies when it is done, with the size before where the harness reports it. Both work on any of these harnesses. `!voice` (in Feishu `/voice`) is described under [Voice replies](#voice-replies). Slack treats a leading `/` as its own command and blocks slash commands in threads, hence `!`.
- When a turn started from Slack waits for a permission, the bot posts one "⏸ Waiting for approval in Paseo: <tool>" line. Approve it in Paseo; there are no Approve or Deny buttons in Slack.
- **Files**: pictures you send are shown to the model; every file is saved under the bot folder's `inbox/slack/` (up to 8 files of 20 MB each per message) and listed for the chat.
- **Workers**: when a chat hands work to a worker, the result is posted later in the same DM or thread, unless you typed in the Paseo app since.
- **Sending**: bot chats get a `slack_send` tool to post a message or a file to the current conversation, the owner's DM, or a channel the bot was invited to. Only files inside the bot folder or the system temp folder can be sent; that guards against accidental uploads, not against a chat that can read a file and post its text.

## Feishu

You can talk to a bot in its Feishu DM and @mention it in groups, and send files and pictures both ways. It works as on Slack, except for the following.

- Each bot gets its own Feishu app, created (or chosen, if you have one) by scanning a QR code; whoever scans is the owner. It connects over a long connection, so the computer needs no public address.
- DMs, threads in the DM, `stop`, `/new`, `/compact` (`!` works too), While busy, "⏸ Waiting for approval", worker results and the idle archive work as on Slack, in chats titled "[Feishu] DM - …" and "[Feishu] DM thread - …".
- A quote reply stays in the DM's chat and brings the quoted message along; only a reply in a thread opens a chat of its own.
- **Groups**: when the owner @mentions the bot, it answers in a thread under that message, from a chat titled "[Feishu] #group name - …". Each further message needs an @mention too, also inside the thread, because Feishu passes on nothing else. Of what others wrote, the bot gets at most the message you reply to or the first message of a thread; reading more takes a sensitive permission that the plugin does not ask for.
- Answers are Markdown cards. The bot's marks are a typing face, a green check, a red cross and a grey crossed-out bell, for working, answered, failed and stopped.
- Pictures and files you send work as on Slack, saved under `inbox/feishu/`; so do voice messages and videos, as files. The bot sends pictures (up to 10 MB), other files (up to 25 MB) and extra messages with a `feishu_send` tool. In a group, put a picture in the message that @mentions the bot; send a file first, then reply to it with an @mention.
- A bot can be on Slack and Feishu at once, with separate chats. Answers go back to the platform you asked on.

## Voice replies

Off by default. With **Voice replies** on for a bot on Slack or Feishu, each answer is posted as text and then also sent as speech, made by the MiniMax speech plugin (`paseo-minimax-tts`, 0.5.0 or later) on the same computer and billed to your MiniMax account. That plugin is optional: without it, or without its API key, the switch is disabled and says why.

- `/voice on` and `/voice off` change it for one conversation (the DM, or one thread) and are remembered. `/voice last` speaks the last reply, also with voice off. `/voice` alone says how it is set here. On Slack they start with `!`.
- Replies over about 1,500 characters are not spoken by themselves; a hint about `/voice last` comes at most once a day per conversation.
- Errors, approval notices, `NO_REPLY`, answers to commands and scheduled runs are not spoken. The text never waits for the voice; when speech fails, Paseo shows a notification.
- Slack gets an MP3. Feishu gets a native voice message, or the MP3 as a file when `ffmpeg` is missing.

## Scheduled runs

The plugin does not create schedules; use Paseo's own, or ask the bot to make one. A scheduled run of a bot posts its final reply where the last line of the schedule prompt says:

- `Slack: dm` or `Feishu: dm`: your DM with the bot there
- `Slack: C0123ABCD` (a channel ID; works for private channels and files), or `Slack: #public-name` (text only)
- `Feishu: oc_…`: a group the bot is in; ask the bot in that group for its ID
- `Slack: none` or `Feishu: none`: nowhere

With a line for each platform it posts to both. Without a line it goes to your DM; when both platforms are connected that is the Slack DM, with a reminder to add a line. Put the line last, because Paseo names each run after the prompt's first line.

A run that replies `NO_REPLY` posts nothing. A run that fails or stops sends a one-line ⚠️ to your DM on the platform its line names, and one that waits for approval a "⏸ Scheduled run … is waiting for approval in Paseo". A result for a channel or group the bot is not in comes to your DM with a hint. When the platform itself is off or cannot be reached, the result comes to your DM on the other one with the reason.

Create bot schedules with a mode that does not stop for approval (`--mode auto` for Claude Code, `auto` or `full-access` for Codex): otherwise a run waits in Paseo at every permission prompt.

## Setup

Feishu: press Feishu › Open in homebot's Bot tab, or open Settings › Plugins › Homebot channels › Feishu, press Get QR code on the bot's card, scan it with Feishu and confirm the new app. The bot then sends you a message. To use it in a group, add it there. **Use existing app** connects an app you already have, unless something else is connected to it. **Save icon as PNG** saves the bot's icon for the app, which you add in Feishu's developer console.

Slack:

1. Settings › Plugins › Homebot channels › Slack lists the homebot bots on this host. The same card, for one bot, is the "Slack" tab of that bot's Explorer (homebot's Bot tab opens it with Slack › Open).
2. Create the app from the prefilled manifest link (or copy the manifest), install it to your workspace, and paste two tokens: the Bot User OAuth Token (`xoxb-…`) and an App-Level Token (`xapp-…`) with `connections:write`.
3. Verify & save checks both tokens and the app's permissions. Missing permissions are named, with the events to subscribe to and the manifest keys that add them.
4. DM the bot in Slack, then tap "That's me" (skipped for a second bot in the same workspace).
5. Run `/invite @bot` in each channel the bot should listen in or post to.

A Slack app created elsewhere, for example by Orca, can be reused by pasting its tokens. Turning on Socket Mode for that app moves its events away from Orca.

The Slack app asks for `chat:write`, `im:history`, `channels:history`, `groups:history`, `channels:read`, `groups:read`, `reactions:write`, `files:read` and `files:write`, and subscribes to `message.im`, `message.channels` and `message.groups`. It has no slash commands, no interactivity and no permission to post in channels it was not invited to.

Requires Paseo 0.20.0 or later, the homebot plugin, and `npm` on the computer that hosts the bot: Paseo uses it to install the Feishu SDK. The plugin runs on that computer.

## Data and limits

- Slack tokens and the Feishu app secret are stored in this host's Paseo plugin settings only, never in the bot folder, logs or replies. Paseo apps connected to this host read and write the Slack settings, so the tokens reach those apps too; the Feishu card never receives the secret. Revoking the tokens in Slack, or deleting the app in Feishu's developer console, is the real kill switch.
- Owner messages, the history of threads the owner brings the bot into, owner files and the chats' replies pass between Slack or Feishu and the bot's chats. Files are saved in the bot folder (`inbox/` is git-ignored). The bot's chats run on the harness its main chat uses (Claude Code, Codex, pi or Antigravity), so that harness's model provider receives these messages, pictures and thread history as part of the chat. The plugin itself talks only to Slack, Feishu and the local Paseo daemon; for voice replies, the MiniMax speech plugin sends the text of the reply to MiniMax.
- Give each bot one host. A second computer connected to the same app gets a share of the messages; the Slack and Feishu screens warn when there is another connection.
- On Slack, messages sent while the computer is off for more than about five minutes are lost. A missing 👀 means "send it again".
- Known limits: Slack message links are not read, and the DM chat's context is its own: it does not see what you discussed in the main chat beyond the bot's memory files. A Slack message redelivered after the plugin restarts is not answered twice, but can get its 👀 back. Voice clips are saved as files; the model cannot listen to them.
