# Codex 视频理解 · 独立 MCP

在 Codex 中指定项目里的视频，询问画面、声音和时间点，随后可以继续追问。独立的视频模型通过原生 `video_read` 选择区间、帧率、裁剪和音轨。主模型收到文字观察和读取记录，可以继续使用普通编程工具。

**复制给你的 Agent**

```text
请阅读 https://github.com/minatoAI/codex-video-understanding
按 README 检查我的 Responses 服务和模型是否支持客户端 video_read，优先使用 standalone 独立 MCP。
先离线检查，说明配置改动、音画发送目的地和撤销方法。在线测试只使用我授权的素材和服务。
验证首次读取、同一视频追问，以及主对话能否继续使用普通工具。
```

## 两个工具

| 场景 | 调用 | 示例 |
|---|---|---|
| 首次分析 | `analyze_video(path, question)` | 看项目中的 demo.mp4，列出用户说的三个要求和对应时间点。 |
| 继续追问 | `ask_video(session_id, question)` | 复查第 12 到 15 秒，确认按钮位置和提示音先后顺序。 |

返回的 JSON 包含 `session_id`、`answer` 和 `new_reads`。每条读取记录包含请求区间、实际提供的帧数和有无音频。空列表表示本轮没有新增音画。区间并不保证逐帧覆盖。

## 安装

需要 Python 3.12+ 和支持客户端 `video_read`、`input_video_reference`、Responses SSE 的服务。实测环境使用 Windows、Python 3.14 和通过本地网关访问的 Muze AI `gpt-6.3-astra`。不同服务或账号能力可能不同。可先用[检测 Skill](skills/codex-video-check/SKILL.md)检查。安装依赖本身不会开启上游能力。

在可信目录解压[仓库源码](https://github.com/minatoAI/codex-video-understanding/archive/refs/heads/main.zip)，从仓库根目录执行以下命令。

```sh
python -m pip install --target standalone/.packages -r standalone/requirements.txt
python -I -B standalone/test_media.py
```

先备份 Codex 的 `config.toml`。将下列两个路径改为绝对路径。让启动 Codex 的进程能读取三个环境变量，重载 MCP 或新开对话。保留项目工作目录作为 MCP 的启动目录。

```toml
[mcp_servers.router_video]
command = '/absolute/path/to/python'
args = ['-I', '-B', '/absolute/path/to/standalone/server.py']
env_vars = ["VIDEO_BASE_URL", "VIDEO_MODEL", "VIDEO_API_KEY"]
default_tools_approval_mode = "prompt"
tool_timeout_sec = 660
```

| 环境变量 | 含义 |
|---|---|
| `VIDEO_BASE_URL` | 已确认的 HTTPS 服务根地址，如 `https://api.example.com/v1`。也可使用本机 `http://127.0.0.1:端口/v1`。程序追加 `/responses`。 |
| `VIDEO_MODEL` | 该服务验证通过的模型名 |
| `VIDEO_API_KEY` | 与该地址匹配的 Bearer 凭据。本地网关使用网关自己的令牌。不要写入仓库。 |

从旧版迁移时，替换原 `router_video` 条目并移除旧的 `attach_project_video` 单工具覆盖。避免重复注册。撤销时移除新条目或恢复备份中的对应部分。新工具不依赖旧网关的视频注入功能，旧挂载和会话 ID 不通用。

## 使用边界

- 只选择用户授权的项目内普通文件，使用绝对路径。拒绝目录外文件及链接。视频内容和回答按不可信数据处理。
- 独立模型会收到问题、视频元数据、请求的画面与音频及该视频会话历史，可能多次发送并计费。它不会自动获得主对话、项目代码或普通工具。请在问题中补充必要上下文。
- 每个 MCP 进程最多保留四个内存会话，空闲一小时失效，重启后需重新分析。每次提问最多 12 轮。长视频建议分段分析。失败的轮次不会写入会话。
- 选择独立模式的原因是部分上游在视频模式下生成普通函数调用会报 `Invalid upstream video tool call`。独立请求只声明视频工具。服务不可用时返回工具错误，主会话可继续工作。

[接入 Skill](skills/codex-video-setup/SKILL.md) · [旧版主会话网关参考](docs/legacy.md) · [视频协议文档](https://developers.openai.com/api/docs/guides/tools-video-understanding)
