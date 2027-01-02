# Homebot 消息渠道

Homebot Channels 把 Slack 和飞书消息转到 Paseo 原生次对话，沿用 bot 的记忆、权限和定时任务。私信和每个话题各有独立对话，主对话留给你在 Paseo 里使用。定时任务也可以把结果发到任意一边。下一节讲 Slack；[飞书](#飞书)一节说明有哪些不同。

## 工作方式

- 每个 bot 有自己的 Slack 应用，通过 Socket Mode 连接，所以电脑不需要公网地址。私信这个应用就是在和这个 bot 说话。
- 只听一个 Slack 用户，也就是主人。你先私信 bot 一次，再在 Paseo 里点"That's me"认领它；在那之前，私信只会收到一条说明（每个发送者最多每 10 分钟一条）。同一个 workspace 里你已经在本机拥有一个 bot 时，第二个 bot 会自动认你。其他人的消息在做任何处理之前就被丢弃。
- **私信**进入 bot 工作区里的一个"[Slack] DM - 开头几个字"对话，绝不进主对话。消息会一直进这个对话，直到它达到闲置期限（默认 3 天）或你发送 `!new`；然后它被归档（History 能找到），下一条私信开一个新的。
- **私信话题**：在任何一条私信消息下面回复成话题（你的、bot 的回答或定时推送），会开一个自己的"[Slack] DM thread - 开头几个字"对话，里面已经带着这个话题到目前为止的内容；bot 在该话题里回答，之后在那里的回复也进同一个对话。
- **频道**：一次 @ 会开一个话题和它自己的次对话，绝不进主对话。在已有话题里 @ 它，还会把该话题之前的消息一起转过来（第一条加最近 50 条，最多约 20,000 个字符，并注明省略了什么）。之后话题里的回复不用再 @ 也会进同一个次对话。在 bot 自己的频道帖子（比如定时推送）下面回复，会开一个已经带着该帖子的次对话。
- **次对话**（频道话题和私信话题）的标题是"[Slack] #频道 - 开头几个字"或"[Slack] DM thread - 开头几个字"。在 **Bot → Auto-archive channel chats** 可设置闲置归档期限（默认 3 天）或关闭自动归档。归档后，Paseo 的 History 仍能按标题找到。之后在那个话题里回复，会重新打开同一个对话并带着历史。本插件从不归档主对话。
- bot 忙的时候发来的消息默认直接 steer 介入当前轮（不支持原生 steer 的 harness 会改为打断重开），也可以在 **Slack → While busy** 里按 bot 切换为 Queue（排队）或 Interrupt（打断）。最终回复以 Markdown 发回，太长会拆成几段。恰好是 `NO_REPLY` 的回复不发任何东西。
- 表情回应显示进度：Paseo 接收消息时 👀，然后 ✅（已回答或有意不回答）、❌（失败，附一行原因）或 ⏹（已停止）。
- 一条恰好是 `stop` 或 `停`（也可以是 `!stop`）的消息会打断正在进行的一轮。Paseo 自己的停止按钮也可以。
- **会话命令**，作为整条消息输入（如果 bot 还不在频道话题里，要在 @ 之后输入），只作用于这条私信或这个话题背后的对话：`!new`（也可以 `!clear`、`!reset`）重新开始：顶层私信对话被归档，你的下一条私信开一个新的；话题的对话则被归档，由一个新的空对话接管这个话题，和 Paseo 自己的 `/clear` 一样。`!compact` 运行 harness 自己的压缩（Claude Code、Codex、pi 和 Antigravity 上都是 `/compact`），完成后回复；harness 报告了压缩前的大小时会一并给出。这两个命令在上述 harness 上都有效。`!voice`（飞书里是 `/voice`）见[语音回复](#语音回复)。Slack 会把开头的 `/` 当作自己的命令，并且禁止在话题里用斜杠命令，所以用 `!`。
- 从 Slack 发起的一轮在等待权限时，bot 会发一行"⏸ Waiting for approval in Paseo: <工具>"。请在 Paseo 里批准；Slack 里没有批准或拒绝按钮。
- **文件**：你发的图片会给模型看；每个文件都保存在 bot 文件夹的 `inbox/slack/` 下（每条消息最多 8 个文件，每个 20 MB），并列给对话。
- **Worker**：对话把活交给 worker 时，结果稍后会发到同一个私信或话题里，除非你在此期间在 Paseo 应用里打过字。
- **发送**：bot 对话有一个 `slack_send` 工具，可以把消息或文件发到当前会话、主人的私信，或 bot 被邀请进的频道。只能发送 bot 文件夹或系统临时文件夹里的文件；这能防止误传，但防不住一个能读取文件、再把内容贴出去的对话。

## 飞书

可以在飞书私信里和 bot 对话，也可以在群里 @ 它，双方都能收发文件和图片。除以下几点外，都和 Slack 上一样。

- 每个 bot 有自己的飞书应用，扫一次二维码就创建好，也可以选一个已有的应用；扫码的人就是主人。通过长连接收消息，电脑不需要公网地址。
- 私信、私信里的话题、`stop`、`/new`、`/compact`（`!` 也可以）、While busy、"⏸ Waiting for approval"、worker 结果和闲置归档都和 Slack 一样，对话标题是"[Feishu] DM - …"和"[Feishu] DM thread - …"。
- 普通回复（引用）留在私信对话里，并带上被引用的消息；只有在话题里回复才会开一个独立对话。
- **群聊**：主人 @ bot 时，它在那条消息下面开话题回答，对话标题是"[Feishu] #群名 - …"。之后每条消息都要再 @ 它，在话题里也一样，因为飞书只转来 @ 它的消息。别人写的内容，bot 最多能看到你回复的那条消息，或话题的第一条消息；读取更多需要一项敏感权限，插件不申请。
- 回答以 Markdown 卡片发回。bot 在你消息上的表情：打字（处理中）、绿勾（已回答）、红叉（失败）、灰色划掉的铃铛（已停止）。
- 你发的图片和文件与 Slack 上一样处理，保存在 `inbox/feishu/`；语音和视频也作为文件保存。bot 用 `feishu_send` 工具发图片（最大 10 MB）、其他文件（最大 25 MB）和额外的消息。在群里，图片放进 @ bot 的那条消息；文件先单独发，再回复它并 @ bot。
- 一个 bot 可以同时接 Slack 和飞书，对话互相独立；在哪边问，就在哪边答。

## 语音回复

默认关闭。在 bot 的 Slack 或飞书卡片上打开 **Voice replies** 后，每条回答先发文字，再补发一条语音。语音由同一台电脑上的 MiniMax 语音插件（`paseo-minimax-tts`，0.5.0 或更高版本）合成，费用计入你的 MiniMax 账户。这个插件不是必需的：没有安装，或没有填 API key 时，开关不可用并说明原因。

- `/voice on` 和 `/voice off` 只改当前会话（私信，或一个话题），并会记住。`/voice last` 朗读上一条回复，语音关闭时也可以用。只发 `/voice` 会说明当前会话的语音状态。在 Slack 里以 `!` 开头。
- 超过约 1,500 字的回复不会自动朗读；关于 `/voice last` 的提示在每个会话里每天最多出现一次。
- 报错、等待批准的提示、`NO_REPLY`、命令的回应和定时任务都不朗读。文字从不等待语音；合成失败时，Paseo 会弹出通知。
- Slack 收到的是 MP3；飞书收到的是原生语音消息，缺少 `ffmpeg` 时改为发送 MP3 文件。

## 定时任务

插件不创建定时任务；请用 Paseo 自己的，或者让 bot 帮你建。bot 的定时任务运行会按提示词的最后一行，把最终回复发到指定的地方：

- `Slack: dm` 或 `Feishu: dm`：你和 bot 在那边的私信
- `Slack: C0123ABCD`（频道 ID；私有频道和文件都可以），或 `Slack: #公开频道名`（仅文本）
- `Feishu: oc_…`：bot 所在的飞书群；群 ID 可以在那个群里问 bot
- `Slack: none` 或 `Feishu: none`：不发

两个平台各写一行，就两边都发。没有这一行时发到你的私信；两个平台都接入时发到 Slack 私信，并提醒你补上这一行。把它放在最后，因为 Paseo 用提示词的第一行给每次运行命名。

回复 `NO_REPLY` 的运行什么都不发。失败或停止的运行会在这一行指定的平台上给你的私信发一条一行的 ⚠️；在等批准的运行会发"⏸ Scheduled run … is waiting for approval in Paseo"。要发到 bot 不在的频道或群的结果，会带着提示改发到你的私信。如果那个平台关掉了或连不上，结果会发到你在另一个平台的私信，并说明原因。

创建 bot 定时任务时请用不会停下来等批准的模式（Claude Code 用 `--mode auto`，Codex 用 `auto` 或 `full-access`）：否则运行会在每个权限提示处停在 Paseo 里等。

## 设置

飞书：在 homebot 的 Bot 页点 Feishu › Open，或打开 Settings › Plugins › Homebot channels › Feishu，在 bot 的卡片上点 Get QR code，用飞书扫码并确认新应用，bot 随后会给你发一条消息。要在群里用，把它加进群即可。已有飞书应用时改点 **Use existing app**，只要没有别的程序连着它。**Save icon as PNG** 会存下 bot 的图标，可以在飞书开发者后台设为应用图标。

Slack：

1. Settings › Plugins › Homebot channels › Slack 列出本机上的 homebot bot。同样的卡片（针对一个 bot）就是该 bot Explorer 里的"Slack"页（homebot 的 Bot 页可以用 Slack › Open 打开它）。
2. 用预填好的 manifest 链接创建应用（或复制 manifest），安装到你的 workspace，然后粘贴两个 token：Bot User OAuth Token（`xoxb-…`）和带 `connections:write` 的 App-Level Token（`xapp-…`）。
3. "Verify & save"会检查两个 token 和应用的权限。缺少的权限会列出来，并给出要订阅的事件和能补上它们的 manifest 键。
4. 在 Slack 里私信 bot，然后点"That's me"（同一个 workspace 的第二个 bot 会跳过这步）。
5. 在 bot 要监听或发帖的每个频道里运行 `/invite @bot`。

在别处创建的 Slack 应用（比如 Orca 创建的）也可以粘贴它的 token 复用。给那个应用打开 Socket Mode 会把它的事件从 Orca 那边转走。

Slack 应用申请 `chat:write`、`im:history`、`channels:history`、`groups:history`、`channels:read`、`groups:read`、`reactions:write`、`files:read` 和 `files:write`，并订阅 `message.im`、`message.channels` 和 `message.groups`。它没有斜杠命令，没有交互组件，也没有在未被邀请的频道发帖的权限。

需要 Paseo 0.20.0 或更高版本和 homebot 插件；运行 bot 的电脑上还要有 `npm`，Paseo 用它安装飞书 SDK。插件就运行在那台电脑上。

## 数据与限制

- Slack 的 token 和飞书的应用密钥只保存在本机的 Paseo 插件设置里，从不写进 bot 文件夹、日志或回复。连接到本机的 Paseo 应用会读写 Slack 的设置，所以 token 也会到达这些应用；飞书卡片则收不到密钥。在 Slack 里吊销 token，或在飞书开发者后台删除应用，才是真正的总开关。
- 主人的消息、主人把 bot 带进去的话题历史、主人的文件以及对话的回复，在 Slack 或飞书和 bot 的对话之间传递。文件保存在 bot 文件夹里（`inbox/` 已被 git 忽略）。bot 的对话跑在它主对话所用的 harness 上（Claude Code、Codex、pi 或 Antigravity），所以该 harness 的模型提供方会作为对话的一部分收到这些消息、图片和话题历史。插件本身只和 Slack、飞书以及本机 Paseo daemon 通信；使用语音回复时，MiniMax 语音插件会把回复文本发给 MiniMax。
- 每个 bot 只放在一台主机上。第二台电脑连接同一个应用会分走一部分消息；有另一个连接时，Slack 和飞书界面都会警告。
- 在 Slack 上，电脑关机超过约五分钟期间发来的消息会丢失。没有出现 👀 就意味着"请重发"。
- 已知限制：不读取 Slack 消息链接；私信对话的上下文是它自己的：除了 bot 的记忆文件，它看不到你在主对话里聊过的内容。插件重启后 Slack 重新投递的消息不会被回答两次，但可能重新出现 👀。语音片段会保存为文件；模型听不到它们。
