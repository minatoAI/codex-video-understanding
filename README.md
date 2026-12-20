# Codex Video Understanding

我用 **muze ai** 的第三方 API 接入 Codex 时，想把一段游戏录屏发给正在改代码的主会话，让它结合之前的讨论，自己决定看哪几秒、听哪段声音、哪里需要慢下来复查。这个仓库分享了我用来解决这个问题的两个 Skill 和一份网关参考实现。

**先查现有能力。** 在我的环境里，muze ai 的 `gpt-6.3-astra` 曾通过客户端视频协议实测。你使用的模型、线路、网关和客户端可能不同。其他兼容 Responses API 的服务也可以用这套方法检查。这是个人项目，与服务商无隶属关系。

## 把下面一段发给你的 AI Agent

**只想知道自己能不能用**，复制这一段就行，不用先安装。

> 请阅读 https://github.com/minatoAI/codex-video-understanding ，按 skills/codex-video-check/SKILL.md 检查我的环境。我用的是 muze ai。请分别确认当前 Codex 或其他 AI Agent 能不能直接读取视频、接入的模型和 API 是否支持客户端 video_read，以及已有网关是否会影响结果。先做离线检查，不修改配置，不读取我的私人视频。需要计费测试时，先告诉我请求发给谁、要测什么，再用合成样例验证。最后告诉我已经能用什么、缺什么、哪些还没测。

**希望经常检测**，可以让 Agent 只安装检测 Skill。

> 请从 https://github.com/minatoAI/codex-video-understanding 安装 skills/codex-video-check 到我的个人 Skill 目录，保留已有同名文件，安装后运行离线检查。不要安装网关或改动我的模型配置。

**API 已通过测试，但当前会话还不能用**，再发这一段。

> 请阅读 https://github.com/minatoAI/codex-video-understanding 的 skills/codex-video-setup/SKILL.md 和 docs/integration.md。结合我的实际环境，优先复用已有网关，保留原来的模型路由和其他工具。让当前主会话直接接收所需画面和声音。先说明改动、数据去向和撤销方式，再按我的授权接入。用合成视频验证跨轮追问和项目目录隔离。

## 怎样看结果

| 检查结果 | 下一步 |
|---|---|
| 主会话已经能看画面、听声音、复查细节 | 直接使用现有功能 |
| API 支持，Agent 缺少视频协议 | 参考接入 Skill，判断现有网关能否补齐 |
| 只看到工具名或 HTTP 200 | 实际验证画面、声音和追问 |
| 未获授权、限流、网络错误或采样参数不匹配 | 保留“未验证”，先排查具体原因 |

[检测 Skill](skills/codex-video-check/SKILL.md) 可以单独使用。[接入 Skill](skills/codex-video-setup/SKILL.md) 需要配套源码。安装 Skill 只会给 Agent 提供操作指南，**不会自动给模型增加视频能力**。如果没有自己的网关，还需要按使用环境补上本地转发服务。

[下载检测 Skill ZIP](https://github.com/minatoAI/codex-video-understanding/releases/download/v0.1.0/codex-video-check.zip) · [下载完整参考项目](https://github.com/minatoAI/codex-video-understanding/archive/refs/tags/v0.1.0.zip)

解压检测包，把包含 SKILL.md 的 codex-video-check 文件夹放入个人 Skill 目录即可。[Codex 用户可放在个人 Skill 目录](https://developers.openai.com/codex/skills) `~/.agents/skills/` 下。手动复制前检查是否有同名目录。

## 接入后怎么用

把录屏放在当前项目目录中，像平时一样告诉 Agent 你要解决的问题。

> 看看 recordings/demo.mp4。结合我们刚讨论的移动逻辑，找出松开按键后角色还在滑动的时间点。先看整体，再仔细复查那一小段，告诉我应该检查哪部分代码。


## 本地运行检测

在仓库根目录运行以下命令。使用 Python 3.10+ 标准库，仅生成内存样片并在回环地址测试协议。

```sh
python -I -B skills/codex-video-check/scripts/probe.py
python -I -B tests/test_probe.py
```

前者不测试供应商。在线检查需要确认目的地、模型、密钥环境变量名和费用，参数见[检测说明](skills/codex-video-check/SKILL.md)。不要粘贴真实密钥。官方订阅优先在 Codex 内验证已有附件能力，不用订阅登录凭据调用 API。

## 如何工作

1. [MCP](reference/video/server.py) 在 Codex 提供的工作目录中登记视频，返回临时标识。它没有独立的 AI 推理过程。
2. [网关入口](reference/bridge/forward.ts) 核对目标模型、地址和 Provider。[协议模块](reference/bridge/video.ts) 在原工具结果后放入 input_video_reference，保留原有工具并加上 video_read。
3. 模型指定区间、采样率、尺寸和音轨。[本地解码器](reference/video/media.py) 返回带时间戳的 JPEG 和 WAV。网关保留模型输出、调用顺序和加密推理，按 call_id 回填。
4. 之后的追问通过历史锚点恢复之前的读取。压缩丢失锚点、文件变化或授权过期时，重新挂载项目里的原文件。

这是面向已有 Responses 网关的参考实现。没有常驻代理、账号登录器或自动修改全局配置的安装程序。只装 MCP 无法完成协议接入。支持完整历史的 HTTP SSE 请求。WebSocket、增量请求和供应商鉴权由宿主处理。[接入与撤销](docs/integration.md) · [限制及依据](docs/limits.md)

## 隐私和验证范围

原始视频保留在本地。被请求的画面和音频会随主会话发送给所选上游，反复读取可能覆盖整段视频。模型仍可能看到消息中的路径。仅使用可信录屏和受信任的运行目录，避免在共享仓库里存放运行状态。默认不授权任何模型。

本地验证环境为 Windows、Python 3.14、Node 24。采用合成样片和模拟 Responses，覆盖工作区、混合工具、跨轮回放和错误恢复。实际供应商、官方订阅和其他平台需要各自验收。

[OpenAI 客户端视频协议](https://developers.openai.com/api/docs/guides/tools-video-understanding) · [Codex MCP 配置](https://developers.openai.com/codex/mcp)
