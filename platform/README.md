# Aru 聊天钩子

网关在 Aru 与模型之间转发 OpenAI 兼容 Chat Completions 请求。发送前向心潮登记在场，按配置附上「此刻」和新对话的开场交接。回复完整结束后回传互动，并尝试用 `hold` 保存明确要求记住的事项、稳定偏好和双方确认的具体约定。 [网关源码](aru-chat-gateway.mjs)

## 配置并启动

准备 Node.js 20 或更新版本，按[快速开始](../README.md#快速开始)启动心潮，并让网关主机能访问本机 `127.0.0.1:18110`。开场交接依赖 `CONTEXT_ENVELOPE_ENABLED=true`（默认开启）。若需要 OB 近期记忆，再开启 `OMBRE_READ_ENABLED=true` 与 `CONTEXT_OMBRE_ENABLED=true`。

要在 Aru 超时补取开场交接，开启 `MCP_ENABLED=true`，并给 Aru 添加自己部署的、已鉴权的心潮 Streamable HTTP `/mcp`。已有连接时刷新工具列表，确认 `xinchao_context` 支持 `scope=aru_opening`。 [心潮连接器配置](../README.md#连接-claudeai-mcp-连接器)

在仓库根目录运行以下命令。把邮箱占位符换成自己的 Tailscale 登录名，输入心潮的 `SERVICE_TOKEN`，也就是联合部署中的 `DYNAMIC_MIND_TOKEN`。状态目录会保留回合去重记录。

```bash
hook_dir="$HOME/.local/state/xinchao-aru-hook"
umask 077
install -d -m 0700 "$hook_dir/credentials" "$hook_dir/state"
read -rsp 'Xinchao service token: ' xinchao_service_token
printf '\n'
printf '%s\n' "$xinchao_service_token" > "$hook_dir/credentials/xinchao-service-token"
unset xinchao_service_token
if [ ! -s "$hook_dir/credentials/turn-secret" ]; then
  openssl rand -hex 32 > "$hook_dir/credentials/turn-secret"
fi

CREDENTIALS_DIRECTORY="$hook_dir/credentials" \
STATE_DIRECTORY="$hook_dir/state" \
XINCHAO_TAILSCALE_OWNER=owner@example.com \
ARU_CHAT_NOW_PROVIDERS=deepseek \
ARU_CHAT_CONTEXT_PROVIDERS=deepseek \
node platform/aru-chat-gateway.mjs
```

两个线路变量默认留空，可用逗号分隔多个供应商。聊天及启用的注入内容会发给所选线路的模型供应商。

网关在 `127.0.0.1:18115` 监听，依赖 Tailscale Serve 提供的 `Tailscale-User-Login` 验证身份。使用登录了该账号的设备访问，并保持后端仅监听回环地址。另开终端运行以下命令，端口可选用空闲的 HTTPS 端口。 [Tailscale Serve 文档](https://tailscale.com/docs/features/tailscale-serve)

```bash
sudo tailscale serve --bg --https=8445 http://127.0.0.1:18115
```

在 Aru 新建 OpenAI 兼容模型配置，使用 Serve 输出的私网 HTTPS 地址作为前缀。

| 线路 | Base URL 后缀 | 凭据和模型 |
| --- | --- | --- |
| DeepSeek | `/deepseek/v1` | 填你自己的 DeepSeek API Key 和支持的模型名。 |
| Gemini | `/gemini/v1` | 网关转发给本机端口 `4180` 的 OpenAI 兼容 Gemini 代理。先部署该代理，再沿用它支持的模型名。 |

## 上下文与验收

- 「此刻」随符合条件的聊天回合注入，最多包含四项驱力档位，以及可用的睡醒状态、情绪和近期设备状态读回。
- 新对话首轮会额外带上可用的 OB 近期记忆、交接便签和梦境余韵。网关最长等 10 秒。超时后，对话角色会收到提示，在回复前调用一次 `xinchao_context`，参数为 `{"mode":"session_start","scope":"aru_opening","force":true}`。工具返回同样三个区块中的可用内容。调用失败时照常回复。
- 网关根据请求中的消息历史判定首轮。历史完全被裁掉时可能误判，相同开场短时间内可能命中相同的去重记录。

用启用的线路开一个 Aru 新窗口，发一句新开场，再发一句后续消息。第一轮的 `aru_chat_hook_chat_forwarded` 应显示 `opening_turn: true`。有交接材料时会出现 `context_injected: true`，后续普通回合仅附上可用的「此刻」。互动入账由 `aru_chat_hook_event_saved` 单独确认。超时时可查 `aru_chat_hook_context_unavailable` 的 `reason: timeout` 和独立的 `aru_chat_hook_context_fallback_prompt`，后者表示补取提示已随请求转发。
