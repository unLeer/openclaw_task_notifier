# Task Notifier Plugin

OpenClaw 插件，用于监听外部后台任务的完成状态，并自动将任务摘要投递到指定渠道（飞书、Telegram、Slack 等）。

## 架构概述

```
┌─────────────────┐     ┌──────────────────┐     ┌─────────────────┐
│   Task Server   │────▶│  Task Notifier   │────▶│  OpenClaw Agent │
│  (任务执行系统)  │     │   (本插件)        │     │  (生成任务摘要)  │
└─────────────────┘     └──────────────────┘     └─────────────────┘
                                │
                                ▼
                       ┌──────────────────┐
                       │  消息渠道 (飞书等) │
                       └──────────────────┘
```

### 核心组件

1. **Bind Tool** (`tool.js`)
   - 提供 `task_notifier_bind` 工具，供 Agent 绑定任务
   - 将任务信息写入本地存储

2. **Store** (`store.js`)
   - 管理任务绑定数据的持久化存储（使用 SQLite 数据库）
   - 数据库文件：`~/.openclaw/task-notifier/bindings.db`
   - 支持 WAL 模式，提供高并发性能
   - 自动从旧版 JSON 格式迁移数据
   - 支持状态跟踪：`submitted` → `running` → `complete_pending_notify` → `notified`

3. **Runner** (`runner.js`)
   - 轮询 Task Server 检查任务状态
   - 检测到任务完成时触发通知流程

4. **Service** (`service.js`)
   - 启动后台轮询服务
   - 调用 Agent 生成任务摘要
   - 投递消息到指定渠道

5. **Task Server Client** (`task-server-client.js`)
   - 与 Task Server API 通信
   - 获取任务详情和状态

## 配置说明

### 1. OpenClaw 配置

编辑 `~/.openclaw/openclaw.json`，添加 plugin 配置：

```json
{
  "plugins": {
    "entries": {
      "task-notifier": {
        "enabled": true,
        "config": {
          "pollIntervalMs": 30000,      // 轮询间隔，默认30秒
          "maxBindingsPerPoll": 10,     // 每次最多处理10个任务
          "deliverByDefault": true,     // 默认启用通知
          "systemPromptPath": "~/.openclaw/task-notifier/prompt.md",  // Agent系统提示词
          "taskServer": {
            "baseUrl": "http://localhost:3457",  // Task Server地址
            "token": "",                // 认证token（如需要）
            "requestTimeoutMs": 30000,  // 请求超时
            "contextLimit": 8           // 获取上下文条数限制
          }
        }
      }
    }
  }
}
```

### 2. 系统提示词配置

创建 `~/.openclaw/task-notifier/prompt.md`，定义 Agent 如何处理任务通知：

```markdown
# Task Notifier

收到任务完成通知后：
1. 读取 ~/.openclaw/workspace/TASK_SYSTEM.md 了解任务系统规范
2. 调用 GET http://localhost:3457/api/tasks/{task_id}/detail 获取任务详情
3. 生成总结并返回纯文本，系统会自动投递

注意：直接返回纯文本，不要自己发送消息。
```

### 3. 飞书配置（可选）

如需发送到飞书，确保 `~/.openclaw/openclaw.json` 中配置了：

```json
{
  "channels": {
    "feishu": {
      "appId": "cli_xxxxxxxx",
      "appSecret": "xxxxxxxx",
      "enabled": true
    }
  }
}
```

## 使用方法

### 绑定任务

Agent 通过调用 `task_notifier_bind` 工具绑定任务：

```javascript
task_notifier_bind({
  taskId: "task_abc123",           // 必需：任务ID
  channel: "feishu",               // 必需：通知渠道
  target: "ou_xxxxxxxx",           // 必需：目标用户/群ID
  taskTitle: "每日稳定性报告",      // 必需：任务标题
  originalRequest: "生成今日报告",  // 可选：原始请求
  taskSummaryHint: "生成飞书文档"   // 可选：预期结果提示
})
```

### 支持的渠道

| 渠道 | target 格式 | 示例 |
|------|------------|------|
| feishu | 用户ID: `ou_xxx`<br>群ID: `oc_xxx` | `ou_44489e12ad417f51d071769d2c21c98e` |
| telegram | 群组ID | `-1001234567890` |
| slack | channel:Cxxx<br>user:Uxxx | `channel:C1234567890` |
| discord | 频道ID或用户ID | `123456789012345678` |

## 数据存储

绑定数据存储在 SQLite 数据库 `~/.openclaw/task-notifier/bindings.db` 中：

### 数据库表结构

**bindings 表**

| 字段 | 类型 | 说明 |
|------|------|------|
| task_id | TEXT PRIMARY KEY | 任务唯一标识 |
| channel | TEXT | 通知渠道 |
| target | TEXT | 目标ID（用户/群）|
| agent_id | TEXT | Agent ID |
| task_title | TEXT | 任务标题 |
| original_request | TEXT | 原始请求 |
| task_summary_hint | TEXT | 预期产出提示 |
| deliver | INTEGER | 是否投递（1=true）|
| status | TEXT | 当前状态 |
| last_observed_task_status | TEXT | 最后观察到的任务状态 |
| terminal_status | TEXT | 终态（complete/failed）|
| created_at | INTEGER | 创建时间戳 |
| updated_at | INTEGER | 更新时间戳 |
| completion_seen_at | INTEGER | 完成发现时间 |
| notification_attempted_at | INTEGER | 通知尝试时间 |
| notification_sent_at | INTEGER | 通知发送时间 |
| notify_attempts | INTEGER | 通知尝试次数 |
| last_error | TEXT | 最后一次错误 |

### 状态说明

- `submitted`: 已绑定，等待任务执行
- `running`: 任务正在执行
- `complete_pending_notify`: 任务完成，等待发送通知
- `failed_pending_notify`: 任务失败，等待发送通知
- `notified`: 已发送通知

## 调试与排查

### 查看日志

```bash
# 查看 gateway 日志
tail -f /tmp/openclaw/openclaw-2026-03-26.log | grep task-notifier

# 查看绑定数据（使用 sqlite3 或任何 SQLite 客户端）
sqlite3 ~/.openclaw/task-notifier/bindings.db "SELECT task_id, status, task_title FROM bindings WHERE status != 'notified'"

# 查看待通知任务数量
sqlite3 ~/.openclaw/task-notifier/bindings.db "SELECT COUNT(*) as pending FROM bindings WHERE status IN ('submitted', 'running', 'complete_pending_notify', 'failed_pending_notify')"
```

### 常见问题

1. **没有收到通知**
   - 检查 gateway 是否运行：`systemctl --user status openclaw-gateway`
   - 检查绑定状态：`sqlite3 ~/.openclaw/task-notifier/bindings.db "SELECT task_id, status FROM bindings WHERE task_id='xxx'"`
   - 查看 `last_error` 字段：`sqlite3 ~/.openclaw/task-notifier/bindings.db "SELECT last_error FROM bindings WHERE task_id='xxx'"`

2. **gateway token 错误**
   - 确保 `~/.openclaw/openclaw.json` 中 `gateway.auth.token` 已配置
   - 重启 gateway：`systemctl --user restart openclaw-gateway`

3. **Agent 生成的消息格式不对**
   - 检查 `systemPromptPath` 指向的文件是否存在
   - 查看日志中 `task-notifier: extracted from` 行确认提取的内容

### 手动测试

```bash
# 测试飞书消息发送
openclaw message send \
  --channel feishu \
  --target "ou_xxxxxxxx" \
  --message "测试消息"

# 测试 gateway 调用
openclaw gateway call agent \
  --params '{"sessionKey":"agent:main:test:123","message":"测试","idempotencyKey":"test-123"}' \
  --token "your-token" \
  --timeout 10000
```

## 开发说明

### 文件结构

```
task-notifier/
├── dist/
│   ├── index.js          # 入口文件
│   └── src/
│       ├── tool.js       # Bind 工具定义
│       ├── store.js      # 数据存储
│       ├── runner.js     # 轮询逻辑
│       ├── service.js    # 服务和投递逻辑
│       ├── task-server-client.js  # Task Server API 客户端
│       ├── config.js     # 配置解析
│       ├── message.js    # 消息构建
│       └── types.js      # 类型定义
├── openclaw.plugin.json  # Plugin 元数据
└── package.json
```

### 修改后重启

修改代码后需要重启 gateway 生效：

```bash
systemctl --user restart openclaw-gateway
```

## License

MIT
