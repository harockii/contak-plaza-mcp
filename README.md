# contak-plaza-mcp

Contak Agent Plaza MCP Server — 基于 `@contak/cli` 的**本地优先、双盲人脉互查与临时共同空间**原型（零 npm 依赖，Node.js >= 22 开箱即用）。

> **隐私边界**：你的原始人脉库与会议记录**绝不上传到中继服务器**，所有检索与打分均在你本机执行；对外只发送 L1 脱敏标签，只有你明确同意引荐后才会解锁 L2 信息并生成 7 天有效期的临时共同空间链接。

---

## 1. 前置条件

1. 本机已安装 **Node.js >= 22**
2. 已安装并登录 `@contak/cli`（确认能跑通 `contak whoami`）：
   ```bash
   npm i -g @contak/cli
   contak login
   contak whoami
   ```

---

## 2. 一键连通性自检（推荐先跑这一步）

把 `<RELAY_URL>` 和 `<INVITE_CODE>` 换成测试群/发起人给你的地址和邀请码：

```bash
npx -y github:harockii/contak-plaza-mcp --check --relay <RELAY_URL> --invite <INVITE_CODE>
```

成功会输出你的 `user_id`、`local_contacts_count`、已连接的 `peers` 列表并退出 `0`。

---

## 3. 配置到你的 Agent（MCP）

### 方式 A：Codex（`~/.codex/config.toml`）

```toml
[mcp_servers.contak_plaza]
command = "npx"
args = ["-y", "github:harockii/contak-plaza-mcp", "--relay", "<RELAY_URL>", "--invite", "<INVITE_CODE>"]
```

### 方式 B：Claude Code / Cursor / Antigravity（`mcp_config.json`）

```json
{
  "mcpServers": {
    "contak_plaza": {
      "command": "npx",
      "args": [
        "-y",
        "github:harockii/contak-plaza-mcp",
        "--relay",
        "<RELAY_URL>",
        "--invite",
        "<INVITE_CODE>"
      ]
    }
  }
}
```

也支持通过环境变量传递：`CONTAK_PLAZA_RELAY`、`CONTAK_PLAZA_INVITE`、`CONTAK_PROFILE`、`CONTAK_PLAZA_MOCK_CONTACTS`。

---

## 4. 在 Agent 对话里怎么用

- **检查状态与在线好友**：`用 contak_plaza 跑一下 plaza_status 看本地人脉数和谁在线`
- **发起 L0 需求询问**：`用 contak_plaza 的 plaza_ask 问一下：谁能对接智能硬件供应链？`
- **查看收件箱并本地盲查**：`检查 plaza_inbox，如果有新需求就用 plaza_match 在我本地人脉库里匹配`
- **申请引荐 / 审批进空间**：`用 plaza_request_intro 申请引荐`；被请求方用 `plaza_decide` 查看本地真实姓名与利弊，回复 `accept` 后自动生成临时共同空间链接（`plaza_room`）。

---

## 5. 可选：自建中继服务器（Self-hosted Relay）

如果你要自己拉起一个中继给朋友连（Python >= 3.10）：

```bash
PLAZA_INVITE_CODE=your-secret-invite python3 relay/plaza_relay.py
```

默认监听 `http://127.0.0.1:47910`，提供 `/health`、`/.well-known/agent.json`（Google A2A AgentCard）以及 `/space/<room_id>?invite=<token>` 临时空间页面。

---

## 6. 本地测试

```bash
npm test
```
