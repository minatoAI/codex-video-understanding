# 从参考实现接入已有网关

## 准备

使用私有、受信任且对其他用户不可写的目录。MCP 与网关必须指向同一个 reference/video。项目文件、用户对话和上游请求均不得提供可执行文件路径。仅在可信宿主上配置解释器和接收方。

在独立测试副本的仓库根目录运行 PowerShell。依赖安装会联网，已有兼容环境可复用。使用 Python 3.12+（Path.is_junction），锁定版本在 Python 3.14 上测试。Node 24 直接加载 TypeScript。

```powershell
python -m venv reference/video/.venv
$py = (Resolve-Path reference/video/.venv/Scripts/python.exe).Path
& $py -m pip install -r reference/video/requirements.txt
$py | Set-Content -Encoding utf8NoBOM reference/video/python.txt
& $py -I -B reference/video/test_media.py
node --test tests/video.test.ts tests/integration.ts
```

集成测试启动真实本地 MCP 和解码子进程，生成临时视频，在 .state 留下短期登记。测试不连接真实上游。使用独立副本可避免修改正式状态。部署时只复制源码，并在目标位置重新创建虚拟环境和 python.txt，勿复制测试状态。

## MCP 注册

替换绝对路径，不设置固定 cwd。先备份配置，不重复声明已有表。只安装这段配置时视频不会自动接入模型。

```toml
[mcp_servers.router_video]
command = 'C:/private/reference/video/.venv/Scripts/python.exe'
args = ['-I','-B','C:/private/reference/video/server.py']
default_tools_approval_mode = "prompt"
tool_timeout_sec = 60

# 用户明确授权当前项目下视频可按需传给指定上游后，才可启用以下两行
# [mcp_servers.router_video.tools.attach_project_video]
# approval_mode = "approve"
```

启动时的进程工作目录决定范围。未确认宿主按工作目录隔离 MCP 实例时，不要预授权。禁止磁盘根目录、主目录、UNC、外部路径和链接。程序校验路径，用户主动选择文件依赖模型遵循工具说明。不能把该校验当作对恶意本地进程的沙箱。录屏内容视为不可信数据。

## 网关调用契约

从 reference/bridge/forward.ts 导入 forward。把视频模块放在最终选定目标之后、工具展平之前。每个目标按实际路由独立判定，模型别名在调用前解析。以下变量均来自宿主可信配置与连接状态。

```ts
const stream = await forward(fullResponsesBody, {
  target: { provider, model, url: baseUrl },
  allowed: verifiedTargets, // 默认 []，仅含用户授权且实测可用的精确三元组
  thread: stableThreadDigest,
  signal: abortSignal,
  log: logCountsOnly,
  post: sendToSameProvider
})
for await (const chunk of stream) await writeWithBackpressure(chunk)
```

- thread 必须稳定且区分用户、会话、分支和目标，禁止共用默认线程。宿主对同一线程串行化。只在完整主推理路径启用，摘要、审批和其他内部请求传入空白名单。目标改变时从原始输入重新判定，不能将已经注入的媒体转发到回退目标。
- post 接收 UTF-8 JSON Buffer，返回异步 Buffer 流。宿主负责鉴权、请求大小、超时、取消、非成功状态、SSE 类型校验和错误映射。不要把带密钥的请求重定向。不得记录正文或沿用旧 Content-Length。参考实现按逐行 data: JSON 处理，单轮缓冲到 response.completed。
- 接口只接受完整 Responses 输入。增量 WebSocket 需由宿主恢复全量历史、去掉增量引用，再转 SSE。没有还原能力时对视频路径明确提示不支持。已有原生工具、引用或调用历史时不重复注入。
- 多轮读取会重送上下文。最终 usage 用于客户端上下文计数，VIDEO_USAGE 另计所有轮次。VIDEO_READ 是本轮读取，VIDEO_REPLAY 是历史恢复，VIDEO_SKIP 是跳过失效内容。校验失败应保留可见文字和普通工具结果，禁止从旧路径推断授权。
- .state 包含文件路径、身份、线程绑定、历史、校验值和可能的模型输出。过期记录在后续登记时清理。不得分享 .state、日志、python.txt、凭据、用户媒体或个人配置。

## 验收和回退

测试项目 A、B 使用同名不同内容的合成视频。两个会话均应只能挂载本目录内容。普通命令与工具结果不能消失。用前文指定观察区间，下一轮追问未披露细节，对照日志确认是重放还是新增读取。单独验证模型回退时声明隐藏。实际线上测试可能产生费用。

撤销时关闭目标白名单，恢复原来的路由和 MCP 设置，重载 MCP。只撤销自己添加的配置，避免覆盖后续更改。已有挂载可能持续有效，立即停用时须停止相关请求、隔离状态并清除宿主进程内缓存。不要删除其他服务的配置或媒体。

## 运行中失去视频能力

参考桥会识别 SSE 中明确拒绝视频协议的错误。HTTP 错误由宿主的 post 负责，在首轮和每次续传中都要做同样的映射。用有界读取获得错误 JSON，不记录正文。

```ts
import { videoDenied, VideoUnavailable } from './reference/bridge/video.ts'

// 在 post 的非成功状态分支，保留其余错误原有处理
if (videoDenied(status, errorJson)) throw new VideoUnavailable()
```

为 host 传入 credentialScope（稳定的凭据标识，不传密钥），缺省按 thread 隔离。首次明确拒绝时，桥在交付任何事件前，用原始可见历史向同一目标重试一次，隐藏挂载工具，提醒模型这次没有收到视频观察。已确认的历史仍留在本地。未完成的隐藏轮次不会写入历史，已经发出的请求可能计费。发现托管操作时避免自动重发。不要让 post 在内部切换供应商或重复执行请求。

同一路由和凭据暂停 60 秒，沿用已完成响应的去重窗口。状态只存于进程内。期满后由下一个符合条件的请求自然重试，仍有挂载历史的普通聊天也可能重新携带视频。没有后台探测。限流、网络故障、未知错误和采样参数错误保持原处理。普通请求也失败时由宿主正常报告。不会自动把视频转交给其他服务。
