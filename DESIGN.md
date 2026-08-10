# LocalFlow 设计说明

## 1. 目标与范围

原型聚焦一个完整纵向场景：整理用户今天的本地工作记录，归纳已完成事项并生成可编辑待办。重点验证端云信任边界、Agent 执行循环、任务状态和交互反馈，不尝试在短期原型中堆叠 RAG、多 Agent 或本地大模型。

## 2. 端云职责

```mermaid
flowchart LR
    U["用户目标"] --> D["Electron 客户端"]
    D -->|"目标 + Tool Schema"| C["云端 Agent Runner"]
    C --> L["LLM 规划与决策"]
    L -->|"Device Tool Call"| D
    D --> P["授权与路径校验"]
    P --> T["Git / 文档工具"]
    T -->|"Tool Result"| C
    C --> S["任务状态与事件存储"]
    S -->|"SSE"| D
    C --> R["总结与可编辑清单"]
    R -->|"SSE"| D
```

**端侧负责：** 用户授权、本地文件系统和 Git 访问、工具参数校验、路径沙箱、结果展示。工作区根路径只存在于客户端，不作为工具参数交给模型。

**云端负责：** LLM 接入、计划生成、工具选择、Agent 循环、任务状态、事件持久化和结果生成。云端只能看到客户端声明的 Tool Schema 与经过授权的 Tool Result。

## 3. Agent 执行流程

1. 客户端提交目标、设备标识、工作区显示名和端侧能力清单。
2. Agent 首轮必须调用内部工具 `set_plan`，并可同时请求端侧只读工具。
3. Runner 验证工具是否在客户端声明的能力清单中，然后持久化 `tool.requested`。
4. 客户端收到 SSE 事件，根据任务授权设置自动执行或等待用户确认。
5. Electron Main Process 在授权目录内执行工具，Renderer 无 Node.js 和文件系统权限。
6. 客户端提交结构化 Tool Result；Runner 等待同轮所有结果到齐后恢复 Agent。
7. LLM 根据观察结果继续调用工具，或调用内部工具 `finish_task` 提交结构化结果。
8. 服务端持久化最终快照和事件，客户端渲染可编辑清单。

LLM 只负责“决定做什么”，Agent Runner 负责循环与约束，端侧工具负责“真正执行”。

## 4. 状态模型

```mermaid
stateDiagram-v2
    [*] --> created
    created --> planning
    planning --> waiting_device
    waiting_device --> executing: tool results complete
    executing --> synthesizing: Agent resumes
    synthesizing --> waiting_device: more device tools
    synthesizing --> succeeded: finish_task
    planning --> failed
    executing --> failed
    synthesizing --> failed
    failed --> executing: retry
    failed --> planning: retry before plan
    created --> cancelled
    planning --> cancelled
    waiting_device --> cancelled
    executing --> cancelled
    synthesizing --> cancelled
```

步骤状态为 `pending / running / succeeded / failed`，工具调用状态为 `requested / succeeded / failed / denied`。任务最多执行 8 轮，避免模型无限循环。

## 5. 通信与恢复

| 接口 | 作用 |
| --- | --- |
| `POST /api/tasks` | 创建任务并启动 Agent |
| `GET /api/tasks/:id` | 获取权威任务快照 |
| `GET /api/tasks/:id/events` | SSE 实时推送和历史事件重放 |
| `POST /api/tasks/:id/tool-results` | 提交端侧工具结果 |
| `POST /api/tasks/:id/cancel` | 取消任务 |
| `POST /api/tasks/:id/retry` | 重试失败任务 |
| `PATCH /api/tasks/:id/checklist` | 持久化用户编辑后的结果清单 |

每个事件具有任务内单调递增的 `id`。客户端重连时使用 `Last-Event-ID`，服务端先补发缺失事件再订阅实时事件。工具结果以 `toolCallId` 幂等处理，同一结果重复提交不会重复推进 Agent。

## 6. 安全边界

- 用户必须先选择目录，端侧才创建 Workspace Grant。
- Renderer 开启 `contextIsolation`，关闭 `nodeIntegration`，只能使用 Preload 暴露的窄接口。
- Renderer 开启 Chromium Sandbox，云端 CORS 仅允许显式配置的客户端来源。
- 模型提供的路径必须是相对路径；执行前使用 `realpath` 再次验证没有逃逸授权根目录。
- 跳过符号链接、隐藏目录、依赖目录和构建目录。
- 只允许有限文本扩展名，并限制文件大小、扫描文件数和返回字符数。
- 当前工具全部只读；拒绝授权会作为失败观察返回 Agent，不伪造成功结果。

## 7. 失败语义

- 模型服务错误：任务进入 `failed`，保存错误并允许显式重试。
- 工具执行错误或用户拒绝：作为 Tool Result 返回，模型可以利用剩余证据调整结果。
- SSE 断开：不终止后台任务；客户端自动重连并按事件 ID 补齐。
- 重复工具结果：返回当前任务，不重复消息和状态流转。
- 清单编辑：仅允许已成功任务更新，并校验条目数量、字段长度和 ID 唯一性。
- 取消发生在模型请求期间：模型返回后检查持久化状态，不再处理后续动作。

## 8. 关键取舍

**为什么没有 LangGraph：** 当前图只有少量明确状态，自定义 Runner 更容易展示端云协议、等待与恢复语义。流程增长到多分支、子图和检查点时，可迁移到 LangGraph 等图编排框架。

**为什么没有 MCP：** 原型使用与 MCP 类似的 Tool Schema 和结构化调用，但直接协议更小、更容易在两天内验证。生产版本可将端侧 Tool Registry 替换为本地 MCP Server，云端协议保持不变。

**为什么没有端侧模型：** 端云协同不等于两端都必须运行模型。本原型让端侧掌握私有数据和真实执行权，云端提供强推理能力；后续可增加端侧脱敏、摘要或小模型路由。

## 9. 生产化演进

- JSON 快照存储替换为 PostgreSQL，事件写入持久化消息队列。
- Agent Runner 使用分布式任务队列、租约锁、超时、有限重试和死信处理。
- 增加设备身份认证、TLS、短期授权令牌和审计日志。
- 工具请求加入协议版本、幂等键、资源预算和细粒度权限策略。
- 增加并行子任务、人工确认节点、上下文脱敏和结果引用定位。
- 建立任务成功率、工具失败率、平均轮次、首结果耗时和恢复成功率指标。
