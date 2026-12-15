# 小屋扩展

小屋看板提供心愿置物架、读书笔记、账本和信箱。浏览器和现有心潮 MCP 使用同一份心愿与读书笔记。

## 自托管看板

使用 Node.js 20 或更高版本。先启动心潮，使看板服务可从 `127.0.0.1:18110` 访问。开启 `DASHBOARD_ENABLED`，将 `DASHBOARD_ACCESS_TOKEN` 设为与服务令牌不同的随机口令，并将 `DASHBOARD_PUBLIC_BASE_URL` 设为实际 HTTPS 看板地址。使用 MCP 时开启 `MCP_ENABLED`。

看板服务只监听回环地址。通过 Tailscale Serve 为它提供 HTTPS 入口，使用 Tailscale 注入的登录身份验证所有者。将下列示例值替换为自己的登录名和看板地址，从仓库根目录启动看板。

```bash
XINCHAO_TAILSCALE_OWNER=owner@example.test \
XINCHAO_PLATFORM_ORIGIN=https://cabin.example.test \
node platform/server.mjs
```

默认监听 `127.0.0.1:18111`，可用 `XINCHAO_PLATFORM_PORT` 修改。登录时使用心潮的看板口令。使用 systemd 托管时也可加载名为 `dashboard-access-token` 的凭据，开启看板的私网身份登录按钮。

## 心愿置物架

支持新增、编辑、删除、搜索、排序和盖章，支持自定义标签与历史标签。伙伴可以标记特别偏爱。启用连接桥后，用户从看板新增、实际修改、首次盖章或删除心愿会通知伙伴。排序和重复操作保持安静。

现有 `/mcp` 提供 `xinchao_cabin_wish_shelf`，支持 `list`、`get`、`add`、`edit`、`move`、`check`、`delete`。用 `list` 查询分类、心愿 ID 和可复用的 `tagHistory`。新增可以提供 `event_id` 用于重试去重。

## 读书笔记

书名和原文必填，章节和页数可选。书评默认折叠，展开后可以发表书评或继续追评。每条书评显示署名和具体时间。已接入连接桥时，用户发出的书评和追评会通知伙伴。

使用 `xinchao_cabin_reading_notes` 查找、代记、编辑或删除笔记。收到通知后，可以用 `get` 和笔记 ID 读取全文，再用 `review` 发表书评。追评时把原书评的 ID 传给 `replyTo`。

```json
{"action":"review","id":"<note-id>","text":"想把这一段再读一遍。","replyTo":"<review-id>","event_id":"<stable-event-id>"}
```

## 配置与数据

显示名默认为「用户」和「伙伴」。用 `WISH_SHELF_CONFIG_PATH` 指向自定义 JSON，在 `people.user` 和 `people.char` 中配置小屋两位参与者的名字。使用 Compose 时，可将本地配置保存到 `xinchao/configs/cabin.local.json`，并设置 `WISH_SHELF_CONFIG_PATH=/app/configs/cabin.local.json`。

心愿和读书笔记分别保存在 `CABIN_STATE_PATH` 同目录下的 `wish-shelf.json` 和 `reading-notes.json`。连接桥投递使用现有连接桥配置。使用 Compose 从仓库根目录重新构建时，运行 `docker compose up -d --build dynamic-mind`。
