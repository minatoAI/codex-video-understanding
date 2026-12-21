---
name: codex-video-check
description: 检测 Codex 当前会话、官方订阅或指定 Responses API 的视频理解能力，区分工具可见、实际音画读取与历史复查。只做诊断，不安装、不改配置。
---

# 检查视频理解

先确定用户想测的入口。报告用“已验证 / 未通过本次样例 / 未验证”，附模型、客户端版本和关键证据。不要输出密钥、真实聊天或附件路径。

1. 查看当前工具，区分官方视频附件工具、独立 MCP 的 analyze_video / ask_video、旧版 router_video.attach_project_video 和普通抽帧工具。查看 codex --version、模型、Provider 和是否经过代理，只读必要字段。工具可见、模型名、HTTP 200 都不能单独证明能读取视频。
2. 官方订阅走现有 Codex 附件入口。有授权的合成样片时，在相同模型和会话验证画面顺序、声音，再问一个首次回答未披露的细节。若观察到 Shell 抽帧、调用其他模型或重新读取，单列出来。无法确认执行路径就保留未知。不要导出登录凭据或推测订阅拥有 API 额度。
3. 独立 MCP 检查 session_id 和 new_reads，区分新读取与历史复用，不能据此声称主模型直接看到了音画。已有旧版 Router 时查看本次测试的 VIDEO_READ、VIDEO_REPLAY、VIDEO_SKIP。区分实际读取、重放、跳过和仅有摘要。只测网关就只报告这条链路，不能推断直连结果。
4. 单独验证 API 时使用下方脚本。先说明目的地、可能计费和最多 6 个请求。只在已授权在线测试且确认地址与凭据归属一致时运行。已有授权无需重复询问。没有授权就只做离线检查。

## 脚本

在本 Skill 目录执行，Python 3.10+ 标准库。离线只在内存生成三秒虚拟视频的 PNG 帧和单声道 WAV，无文件输入。

```sh
python -I -B scripts/probe.py
python -I -B scripts/probe.py --online --base-url https://example.invalid/v1 --model MODEL --key-env PROVIDER_API_KEY
```

替换示例地址、模型和环境变量名。地址到 /v1 为止，脚本追加 /responses，只允许 HTTPS 或回环 IP 的 HTTP，拒绝重定向。明文密钥不要写入命令。仅支持 Bearer 和 Responses JSON 或单行 data 的 SSE。

- completed 是完成响应数。metadata 表示看到元数据调用。frames 和 audio 表示生成相应回填，单独出现不证明上游消费成功。
- visual、beeps 分别校验随机颜色顺序和提示音数量。history 检查重送历史后能否答出白条方向。它只能验证 API 历史输入，不能证明 Codex 跨轮自动恢复。随机答案可能猜中，重要结论用另一组样例复核。
- null 代表未验证。stop 记录中止点。reported_tokens 是已完成响应上报的总量之和，缺失按零累加，不代表免费。
- 脚本只实现 0 到 3 秒、原尺寸、2 fps 的固定样例。其他采样、未调用工具、认证失败、限流、回答格式偏差都不足以断言模型不支持。退出码 2 表示未完整通过或参数错误。
- 若平台提供的原生工具已满足用户目标，建议直接使用。确有缺口再建议接入。不要自动启用预授权。
