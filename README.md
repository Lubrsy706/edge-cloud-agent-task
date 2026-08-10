# LocalFlow

端云协同的智能任务系统原型。用户授权一个本地工作区并输入目标后，云端 Agent 会拆解任务、请求端侧工具、结合真实观察结果生成可编辑清单，客户端持续展示计划、权限请求和执行进度。

![LocalFlow 完成任务](docs/assets/localflow-demo.png)

## 核心特性

- 真实的 Agent Tool Calling Loop，而不是一次性文本生成
- 端侧目录授权与路径沙箱，云端无法直接访问本地文件
- 任务、步骤、工具调用和结果的显式状态管理
- SSE 增量事件与按序号重放，刷新或短暂断线后可恢复进度
- 工具结果幂等提交，避免重连或重复请求造成重复执行
- 可编辑、可持久化、可复制为 Markdown 的结果清单
- 显式 `demo` 与 `openai-compatible` 模型适配器，不做静默降级

## 快速演示

要求 Node.js 22+ 和 pnpm 10+。

```bash
pnpm install
pnpm dev:demo
```

`dev:demo` 会明确授权仓库中的 `sample-workspace`，无需选择目录。客户端打开后点击“开始”，即可看到完整端云执行链路。

为便于本地复现，原型中的“云端服务”默认作为独立进程运行在本机 `127.0.0.1:4310`；端云之间仍通过 REST/SSE 通信，可将该服务不改协议地独立部署。

正常使用本地目录：

```bash
pnpm dev
```

打开客户端后选择一个工作区，再创建任务。所有端侧工具均为只读工具；关闭“自动允许只读工具”后，每次读取都会等待人工确认。

## 使用真实模型

复制 `apps/cloud/.env.example` 为 `apps/cloud/.env`，配置：

```dotenv
LLM_PROVIDER=openai-compatible
LLM_BASE_URL=https://api.openai.com/v1
LLM_API_KEY=your-key
LLM_MODEL=your-model
```

兼容 OpenAI Chat Completions Tool Calling 协议的服务可以替换 `BASE_URL` 和 `MODEL` 接入。没有密钥时，默认使用界面中明确标识的 `demo` 模型，保证评审者可以复现端云协议和状态流转。

## 项目结构

```text
apps/desktop        Electron + React 客户端、端侧工具与权限边界
apps/cloud          Agent Runner、状态机、模型适配器、REST/SSE 服务
packages/contracts  端云共享的 Zod 数据协议
sample-workspace    可复现的演示工作区
docs                架构说明与界面截图
```

## 验证

```bash
pnpm typecheck
pnpm test
pnpm build
```

测试覆盖 Agent 完整循环、工具结果幂等、清单持久化、模型协议映射、CORS 边界、工作区读取、空仓库兼容和路径越权阻断；GitHub Actions 会在 push 与 PR 时重复执行上述检查。

## 快速评审入口

- `apps/cloud/src/agent-runner.ts`：Agent 循环、状态约束和端侧等待恢复
- `apps/desktop/src/main/tool-executor.ts`：端侧工具、目录授权和路径沙箱
- `apps/desktop/src/renderer/src/App.tsx`：SSE、人工授权和结果交互
- `packages/contracts/src/index.ts`：端云共享协议与输入校验
- `DESIGN.md`：架构、错误语义和生产化取舍

## 原型边界

- 云端默认在本机独立进程运行，设置 `HOST=0.0.0.0` 后可单独部署。
- 当前使用单进程 Runner 与 JSON 持久化，生产环境应替换为数据库、任务队列和分布式租约。
- `demo` 模型只用于无密钥复现协议；实际模型效果需要配置兼容 Tool Calling 的服务验证。
- 服务默认仅允许 Electron 开发地址和 `file://` 页面对应的 `null` Origin，可通过 `ALLOWED_ORIGINS` 配置部署域名。

开发过程中使用 Codex 辅助需求拆解、编码、测试与联调，关键架构取舍和最终验证由提交者复核。详细设计见 [DESIGN.md](DESIGN.md)。
