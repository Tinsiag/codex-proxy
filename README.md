# Personal Responses Console

自用的单账号 ChatGPT 套餐代理。管理后台在 `/admin`，SDK 的 base URL 为 `/v1`。一个管理账号管理一个上游渠道、多个用户标签和命名密钥。需要具备套餐调用权限的 ChatGPT 账号与工作区。

## 1. 在服务器启动

将源码复制到 Linux 服务器的 `/opt/codex-proxy`，在该目录执行以下 Bash 命令。需要 Docker Engine 和 Compose v2。

```bash
cd /opt/codex-proxy
docker compose build
docker compose up -d
docker compose ps
```

首次启动时服务会自动生成加密密钥。打开管理后台，设置并确认至少 12 个字符的管理员密码，提交后会自动登录。首次初始化期间请保持端口仅绑定到回环地址，通过下文的 SSH 隧道访问。管理员密码设置完成后，后续访问会显示登录页。需要重置密码时，可将新密码通过标准输入传给 `docker compose run --rm -T proxy node dist/server.js init-admin`，这会使已有后台会话失效。宿主机默认监听 `127.0.0.1:8080`。若端口已占用，可在项目目录的 `.env` 写入 `PROXY_PORT=18080`，并将下方 SSH 隧道右侧的服务器端口调整为 18080。

已有相同 CPU 架构的镜像时，可以在构建机运行 `docker save -o personal-responses-console.tar personal-responses-console:local`，在服务器运行 `docker load -i personal-responses-console.tar`。将 compose.yaml 放入上述目录后，启动时使用 `docker compose up -d --no-build`。不同架构建议直接在目标机器构建。

## 2. 在后台授权 ChatGPT

通过 HTTPS 反向代理打开管理后台时，可直接在「渠道」发起授权。如果浏览器跳转到 `127.0.0.1` 后显示无法连接，请复制地址栏里的完整回调链接，回到发起授权的管理后台，展开「手动提交授权回调」并粘贴提交。此方式无需 SSH 隧道。回调链接只提交给自己的管理后台。

如果 Docker 与浏览器在同一台电脑上，直接访问宿主机的 `http://127.0.0.1:端口/admin`。如果部署在远程服务器，先从 Windows 建立 SSH 隧道，将 `your-user@your-server` 换成你的 SSH 地址。

```powershell
ssh -N -L 18080:127.0.0.1:8080 your-user@your-server
```

隧道左侧的端口是浏览器看到的 OAuth 回调端口。使用上例的端口映射时，在服务器项目的 `.env` 中设置 `OAUTH_CALLBACK_PORT=18080`，然后运行 `docker compose up -d`。如果浏览器端口与宿主机的 `PROXY_PORT` 相同，可以省略此设置。

保持隧道窗口打开，访问 [管理后台](http://127.0.0.1:18080/admin)。首次访问时先设置管理员密码。登录后进入 **渠道 → Continue with ChatGPT**，在新标签页中选择账号和工作区，允许使用套餐额度。返回「渠道」查看连接状态和已授权的账号，点击「读取可用模型」确认授权。凭据由容器加密保存和续期。「管理 ChatGPT 用量」会打开 ChatGPT 官方设置。

在「用户与密钥」创建用户标签和密钥，并复制仅显示一次的密钥。已有部署升级时保留原来的 Docker 数据卷；已保存的授权与请求数据可继续读取。

也可使用原有命令行流程完成授权或替换渠道账号。安装 Node.js 24，在本机项目目录执行以下命令。授权数据通过 SSH 直接交给容器。

```powershell
npm ci
npm run build
node dist/auth.js login | ssh -T your-user@your-server 'cd /opt/codex-proxy && docker compose exec -T proxy node dist/auth.js import'
```

## 3. 调用

OCS 等发送 `messages`、读取 `choices` 的客户端可使用 `POST /v1/chat/completions`。OCS 的「AI 接口地址」可填写 `https://你的域名/v1`，脚本会追加 `/chat/completions`。此兼容入口支持非流式请求及 `function`、`custom` 工具，接受 `temperature` 参数并使用渠道模型的默认采样设置。

两个 POST 入口都兼容 Chat Completions 风格的 `response_format`（`text`、`json_object`、`json_schema`），代理会将其转换成 Responses 的 `text.format`，不丢弃 JSON Schema 约束。使用 Responses 原生格式时直接传 `text.format`，不要同时设置两个字段。使用 `json_object` 时，请在消息或指令中明确要求输出 JSON。

两个 POST 入口都接受 `temperature`（0 到 2，或 `null`）；代理校验后不转发，采样仍用渠道模型默认设置。Responses 的 `input` 中带或不带 `type: "message"` 的 `system` 消息会转换成 `developer`，内容和顺序不变。

模型只返回工具调用时，`message.content` 可以为 `null`。收到 `finish_reason: "tool_calls"` 后，客户端执行 `message.tool_calls` 中的工具，保留该助手消息，把结果作为带相同 `tool_call_id` 的 `role: "tool"` 消息连同历史发回。

`POST /v1/responses` 和 `POST /v1/chat/completions` 都接受 `max_output_tokens`。后者也接受 `max_completion_tokens` 和 `max_tokens`。这些参数可填正整数或 `null`。受 [ChatGPT 套餐接口限制](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)，代理只校验这些参数，转发前会移除它们。实际输出可能超过指定值，密钥额度按上游返回的实际用量累计。

`/v1/responses` 支持用 GET 发送纯文本请求。查询参数使用 `model` 和 `input`，可选 `instructions` 和 `stream=true`，代理密钥仍通过 `Authorization: Bearer ...` 请求头传入。直接打开无查询参数的地址会显示接口用法。SDK 和包含复杂消息的请求继续使用 POST。

在另一个 PowerShell 窗口输入以下命令。模型从账号实时列表读取，也可手动指定列表中的 ID。

```powershell
$env:OPENAI_BASE_URL = 'http://127.0.0.1:18080/v1'
$env:OPENAI_API_KEY = Read-Host '输入代理 API Key' -MaskInput
$headers = @{Authorization = "Bearer $env:OPENAI_API_KEY"}
$catalog = Invoke-RestMethod "$env:OPENAI_BASE_URL/models" -Headers $headers
$env:PROXY_MODEL = $catalog.data[0].id
$body = @{model=$env:PROXY_MODEL; input='Reply with OK'; stream=$true} | ConvertTo-Json -Compress
$body | curl.exe -sS -N "$env:OPENAI_BASE_URL/responses" -H "Authorization: Bearer $env:OPENAI_API_KEY" -H 'Content-Type: application/json' --data-binary '@-'
```

`-MaskInput` 适用于 PowerShell 7.1 及以上。Python 先安装 `openai`，然后在同一环境运行：

```python
import os
from openai import OpenAI
client = OpenAI(max_retries=0)
response = client.responses.create(model=os.environ["PROXY_MODEL"], input="Reply with OK")
print(response.output_text)
```

Node.js 示例（ES module）：

```js
import OpenAI from "openai";
const client = new OpenAI({maxRetries: 0});
const stream = await client.responses.create({
  model: process.env.PROXY_MODEL, input: "Reply with OK", stream: true,
});
for await (const event of stream) {
  if (event.type === "response.output_text.delta") process.stdout.write(event.delta);
}
```

`POST /v1/responses` 支持 `model`、`input`、`instructions`、`reasoning`、`stream`、`store: false` 和 `tools` 等参数。具体推理级别由所选模型决定。代理不提供服务端会话续接，多轮请求在 `input` 中携带历史消息。普通响应从最终事件取完整对象，流式响应使用 SSE。单请求超时 180 秒（含排队），JSON 请求上限 8 MB。

## 4. 额度和日志

- 密钥只保存 SHA-256 摘要和识别前缀。有效期以北京时间输入。额度按上游 input_tokens + output_tokens 累计，缓存输入已含在 input_tokens 内。有限额的密钥逐笔处理，每次开始前重新检查额度，超出累计额度的最后一笔按实际用量计入。
- 渠道默认允许 4 笔推理同时执行，所有密钥和后台模型测试共享上限。在后台「渠道」可调整为 1–16，保存后立即影响新请求与排队请求。最多排队 32 笔，队列满时返回 `429 channel_queue_full`。
- 时间筛选含开始和结束日期。请求总数含本地拒绝，成功率为已完成数除以请求总数。日志保存请求、回复、失败原因、总耗时、首个文本增量耗时、输入及输出 Token。t/s 为输出 Token 除以端到端耗时。上游未返回 usage 时记录“用量未知”，无法计入密钥累计值。
- SQLite 保存日志，管理员可以读取提示词及回复文本。请求头不入库，已知密钥字段脱敏，请求中的内嵌附件数据省略。启动时和每小时清理超过 30 天的正文，保留统计。停机期间暂停清理。
- 若请求详情显示 `api_error`，在「回复」里查看 `upstream_error`。新请求会在上游有提供时记录 HTTP 状态、参数名和请求 ID，并附一条安全提示。不会保存上游原始报错正文；旧记录不会补写。
- 部署为单进程单实例。数据卷 `state` 存放 SQLite、服务器主机 ID 和 AES-256-GCM 加密的 OAuth 凭据，单独的 `vault` 卷保存主密钥。备份时停止服务并保存两个卷；恢复时一起还原。普通容器重建保留两个卷。反向代理启用 HTTPS 时可设置容器变量 `COOKIE_SECURE=true`，关闭 SSE 缓冲。

## 5. 验证与源码来源

```powershell
npm ci
npm run build
npm test
```

测试使用模拟上游与临时 SQLite，覆盖浏览器授权、密钥鉴权、额度、日志、流式传输、轮换恢复和重复用量上报。Windows 安装 uv 和 Microsoft Edge 后，先执行 `$env:PYTHON_E2E='1'` 再运行测试，可额外验证 Python SDK 与真实浏览器的管理页面。在线验收请在「渠道」发送测试请求，在「请求日志」查看上游模型、终止状态和 usage。

OAuth 核心和登录图标来自 [OpenAI Sign in with ChatGPT DevKit](https://github.com/openai/sign-in-with-chatgpt-devkit/tree/0a36fefeb913055c8c7a1a29b63d82b96b2e841a)。源码与许可位于 `src/kit/`。后端复用了 DevKit 的凭据加密、刷新、回调和校验流程。DevKit 代码适用随附非商业许可，品牌素材适用 OpenAI 的品牌指南。参见 [自托管 VM](https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms) 和 [套餐调用限制](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)。
