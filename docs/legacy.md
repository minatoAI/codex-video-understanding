# 旧版方案 · 在主对话中注入视频协议

**复制这段话给你的 AI Agent，无需安装。**

```text
请阅读 https://github.com/minatoAI/codex-video-understanding
检查你在当前会话里能不能直接看视频、听声音，以及底层 API 和模型是否支持 video_read。
如果模型能读、你却用不了，找出缺在哪一层，参考仓库给出最小接入方案。
先离线检查，不改配置。需要计费测试时先征得我同意。请给出实测证据和未验证项。
```

## Agent 从这里开始

先读 [检测 Skill](../skills/codex-video-check/SKILL.md)。**把当前会话和底层 API 分开测。** 这个项目就来自一次这样的排查。

最初的问题是「Codex 到底能不能读视频？」我用 **muze ai** 的 `gpt-6.3-astra` 做了个实验。给 API 一段随机变色的视频，模型主动请求了片段，答对了颜色顺序。但当时我的 Codex 第三方 API 会话缺少这个入口。于是我在已有网关里补上了视频协议，让正在讨论项目的主模型能直接看录屏、听声音、按需复查。

### 1. 先验证模型到底读到了什么

| 要回答的问题 | 怎么验证 |
|---|---|
| 当前 Agent 能读视频吗？ | 用合成录屏问画面和声音，再追问一个首次回答没提到的细节。核对工具记录，说明是主模型直接读到音画、Shell 抽帧，还是另一个模型返回了摘要。 |
| 这条 API 线路支持客户端视频读取吗？ | 确认实际模型、请求地址和中间网关。获准后按检测 Skill 运行 [probe.py](../skills/codex-video-check/scripts/probe.py)，检查模型的读取请求和回答。 |
| 只有官方订阅怎么办？ | 在当前客户端通过官方附件入口验证。没有独立 API 测试条件时，将 API 支持情况标为“未验证”。 |

探针在内存中生成三秒随机音画。它先让模型回答**颜色变化顺序和提示音次数**，再重送历史，追问**白条在左边还是右边**。正确答案留在本地。HTTP 200 只说明请求成功，第二问答对也只能说明这次 API 重送历史有效。Codex 能否自己恢复历史，需要在真实会话里另测。

一次通过只说明当次请求可用。即使模型名和账号没变，上游也可能中途拒绝视频协议。接入时请处理[运行中失去视频能力](integration.md#运行中失去视频能力)，让普通对话可以继续。

**主会话已经满足需求，就停在这里。** 若只有 API 验证通过，继续检查接入层。若遇到限流、鉴权错误或采样参数不匹配，报告具体卡点，保留未验证项。

### 2. 模型能读，Agent 缺入口，怎么接上？

读 [接入 Skill](../skills/codex-video-setup/SKILL.md) 和 [网关接入与撤销](integration.md)。先说明要改哪些文件、音画会发给谁，再按用户授权实施。

1. **登记本地视频。** [MCP](../reference/video/server.py) 校验当前项目目录，返回临时标识。它不调用分析模型。
2. **让主模型决定看哪里。** [网关](../reference/bridge/forward.ts) 在原会话请求中加入 `input_video_reference` 和 `video_read`。模型选择时间段、帧率、裁剪区域和音轨。
3. **把证据送回同一段对话。** [解码器](../reference/video/media.py) 提取带时间戳的画面和声音。[协议模块](../reference/bridge/video.ts) 按 `call_id` 回填，保留原有工具和推理历史，供后续追问。

这里只提供完整历史的 Responses HTTP SSE 接入示例。**只装 Skill 或 MCP 都不能完成这三步。** 优先复用已有网关。没有网关时还需实现本地转发，WebSocket 增量请求要先恢复完整历史。原文件留在本机，所选音画会发给上游，反复读取可能覆盖整段视频。

### 3. 想审查这套做法？试着推翻它

- **模型是不是猜的？** 换一组随机样例，核对读取调用、实际回填和答案。[探针测试](../tests/test_probe.py) 包含只返回成功消息却没读视频的反例。
- **追问时看到了什么？** 对照 `VIDEO_READ`、`VIDEO_REPLAY`、`VIDEO_SKIP`，区分重新读取、历史重放和跳过。让旧挂载失效，确认普通消息和工具结果仍然保留。见[历史与混合工具测试](../tests/video.test.ts)。
- **会不会读到别的项目？** 在两个工作目录放入同名不同内容的样片，交叉挂载应被拒绝。见[目录与解码测试](../reference/video/test_media.py)和[完整链路测试](../tests/integration.ts)。

在仓库根目录运行以下两条命令即可离线检查样例生成和模拟 API。只需 Python 3.10+ 标准库，不使用真实额度。完整链路测试另需 Node 和视频依赖，见[运行步骤](integration.md)。

```sh
python -I -B skills/codex-video-check/scripts/probe.py
python -I -B tests/test_probe.py
```

[单独下载检测 Skill](https://github.com/minatoAI/codex-video-understanding/releases/download/v0.1.0/codex-video-check.zip) · [下载当前完整源码](https://github.com/minatoAI/codex-video-understanding/archive/refs/heads/main.zip) · [资源限制与依据](limits.md) · [OpenAI 视频协议](https://developers.openai.com/api/docs/guides/tools-video-understanding)
