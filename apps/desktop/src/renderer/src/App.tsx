import {
  Check,
  CheckCircle2,
  ChevronRight,
  Circle,
  Clipboard,
  Cloud,
  FolderOpen,
  LoaderCircle,
  Play,
  RefreshCw,
  Save,
  ShieldCheck,
  Square,
  StopCircle,
  TerminalSquare,
  X,
} from "lucide-react";
import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import type {
  ChecklistItem,
  DeviceToolCall,
  DeviceToolDefinition,
  TaskEvent,
  TaskSnapshot,
} from "@edge-cloud/contracts";

const API_BASE = import.meta.env.VITE_CLOUD_URL ?? "http://127.0.0.1:4310";
const EVENT_NAMES = [
  "task.created",
  "agent.thinking",
  "plan.created",
  "tool.requested",
  "tool.completed",
  "task.waiting_device",
  "task.resumed",
  "task.completed",
  "task.failed",
  "task.cancelled",
  "task.retried",
  "task.checklist_updated",
];

interface WorkspaceGrant {
  path: string;
  label: string;
}

const statusText: Record<TaskSnapshot["status"], string> = {
  created: "已创建",
  planning: "规划中",
  waiting_device: "等待端侧",
  executing: "执行中",
  synthesizing: "整理结果",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

export function App() {
  const [workspace, setWorkspace] = useState<WorkspaceGrant | null>(null);
  const [tools, setTools] = useState<DeviceToolDefinition[]>([]);
  const [tasks, setTasks] = useState<TaskSnapshot[]>([]);
  const [task, setTask] = useState<TaskSnapshot | null>(null);
  const [events, setEvents] = useState<TaskEvent[]>([]);
  const [goal, setGoal] = useState("帮我整理今天的工作内容，提炼待办事项，并生成一份可编辑清单。");
  const [autoApprove, setAutoApprove] = useState(true);
  const [isCreating, setIsCreating] = useState(false);
  const [modelName, setModelName] = useState("连接中");
  const [checklist, setChecklist] = useState<ChecklistItem[]>([]);
  const [isChecklistDirty, setIsChecklistDirty] = useState(false);
  const [isSavingChecklist, setIsSavingChecklist] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlightTools = useRef(new Set<string>());

  const refreshTasks = useCallback(async () => {
    const response = await fetch(`${API_BASE}/api/tasks`);
    if (!response.ok) throw new Error("无法读取任务列表");
    const body = (await response.json()) as { tasks: TaskSnapshot[] };
    setTasks(body.tasks);
  }, []);

  const refreshTask = useCallback(async (taskId: string) => {
    const response = await fetch(`${API_BASE}/api/tasks/${taskId}`);
    if (!response.ok) throw new Error("无法读取任务状态");
    const body = (await response.json()) as { task: TaskSnapshot };
    setTask(body.task);
    setChecklist(body.task.checklist);
    setIsChecklistDirty(false);
    return body.task;
  }, []);

  useEffect(() => {
    void Promise.all([
      window.edgeCloud.getWorkspace().then(setWorkspace),
      window.edgeCloud.listTools().then(setTools),
      fetch(`${API_BASE}/api/health`)
        .then((response) => response.json())
        .then((body: { model: string }) => setModelName(body.model)),
      refreshTasks(),
    ]).catch((reason) => setError(reason instanceof Error ? reason.message : String(reason)));
  }, [refreshTasks]);

  const submitToolResult = useCallback(
    async (currentTask: TaskSnapshot, call: DeviceToolCall, approved: boolean) => {
      if (inFlightTools.current.has(call.id)) return;
      inFlightTools.current.add(call.id);
      try {
        let payload: Record<string, unknown>;
        if (!approved) {
          payload = { toolCallId: call.id, status: "denied", error: "用户拒绝了本次端侧读取" };
        } else {
          try {
            const output = await window.edgeCloud.executeTool(call.name, call.arguments);
            payload = { toolCallId: call.id, status: "succeeded", output };
          } catch (reason) {
            payload = {
              toolCallId: call.id,
              status: "failed",
              error: reason instanceof Error ? reason.message : String(reason),
            };
          }
        }
        const response = await fetch(`${API_BASE}/api/tasks/${currentTask.id}/tool-results`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (!response.ok) throw new Error("端侧工具结果提交失败");
        await refreshTask(currentTask.id);
      } finally {
        inFlightTools.current.delete(call.id);
      }
    },
    [refreshTask],
  );

  useEffect(() => {
    if (!task) return;
    setEvents([]);
    const source = new EventSource(`${API_BASE}/api/tasks/${task.id}/events`);
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleRefresh = () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        void refreshTask(task.id)
          .then(() => refreshTasks())
          .catch((reason) => setError(reason instanceof Error ? reason.message : String(reason)));
      }, 40);
    };
    const listener = (message: MessageEvent<string>) => {
      const event = JSON.parse(message.data) as TaskEvent;
      setEvents((current) =>
        current.some((item) => item.id === event.id) ? current : [...current, event],
      );
      scheduleRefresh();
    };
    for (const name of EVENT_NAMES) source.addEventListener(name, listener as EventListener);
    source.onerror = () => setError("事件流已断开，正在自动重连");
    source.onopen = () => setError(null);
    return () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      source.close();
    };
  }, [task?.id, refreshTask, refreshTasks]);

  useEffect(() => {
    if (!task || !autoApprove) return;
    for (const call of task.toolCalls.filter((item) => item.status === "requested")) {
      void submitToolResult(task, call, true);
    }
  }, [task, autoApprove, submitToolResult]);

  async function selectWorkspace() {
    const selected = await window.edgeCloud.selectWorkspace();
    if (selected) setWorkspace(selected);
  }

  async function createTask(event: FormEvent) {
    event.preventDefault();
    if (!workspace || !goal.trim()) return;
    setIsCreating(true);
    setError(null);
    try {
      const response = await fetch(`${API_BASE}/api/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          goal,
          deviceId: "desktop-local",
          workspaceLabel: workspace.label,
          capabilities: tools,
        }),
      });
      if (!response.ok) throw new Error("任务创建失败");
      const body = (await response.json()) as { task: TaskSnapshot };
      setTask(body.task);
      await refreshTasks();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setIsCreating(false);
    }
  }

  async function taskCommand(command: "cancel" | "retry") {
    if (!task) return;
    const response = await fetch(`${API_BASE}/api/tasks/${task.id}/${command}`, { method: "POST" });
    if (!response.ok) {
      const body = (await response.json()) as { error?: string };
      setError(body.error ?? "操作失败");
      return;
    }
    await refreshTask(task.id);
  }

  async function copyMarkdown() {
    const markdown = checklist
      .map((item) => `- [${item.completed ? "x" : " "}] ${item.title} (${priorityText(item.priority)})`)
      .join("\n");
    await navigator.clipboard.writeText(markdown);
  }

  async function saveChecklist() {
    if (!task || !isChecklistDirty || isSavingChecklist) return;
    setIsSavingChecklist(true);
    setError(null);
    try {
      const response = await fetch(`${API_BASE}/api/tasks/${task.id}/checklist`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ checklist }),
      });
      if (!response.ok) {
        const body = (await response.json()) as { error?: string };
        throw new Error(body.error ?? "清单保存失败");
      }
      const body = (await response.json()) as { task: TaskSnapshot };
      setTask(body.task);
      setChecklist(body.task.checklist);
      setTasks((current) => current.map((item) => (item.id === body.task.id ? body.task : item)));
      setIsChecklistDirty(false);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setIsSavingChecklist(false);
    }
  }

  function updateChecklistItem(id: string, changes: Partial<ChecklistItem>) {
    setChecklist((current) =>
      current.map((item) => (item.id === id ? { ...item, ...changes } : item)),
    );
    setIsChecklistDirty(true);
  }

  const pendingCalls = task?.toolCalls.filter((call) => call.status === "requested") ?? [];
  const isActive = task && !["succeeded", "failed", "cancelled"].includes(task.status);

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark"><TerminalSquare size={18} /></div>
          <strong>LocalFlow</strong>
        </div>
        <button className="workspace-button" onClick={selectWorkspace} title="选择本地工作区">
          <FolderOpen size={17} />
          <span>{workspace?.label ?? "选择工作区"}</span>
          <ChevronRight size={15} />
        </button>
        <div className="sidebar-label">任务</div>
        <nav className="task-list">
          {tasks.map((item) => (
            <button
              key={item.id}
              className={task?.id === item.id ? "task-nav active" : "task-nav"}
              onClick={() => void refreshTask(item.id)}
            >
              <StatusDot status={item.status} />
              <span>{item.goal}</span>
            </button>
          ))}
          {tasks.length === 0 && <div className="empty-nav">暂无任务</div>}
        </nav>
        <div className="runtime"><Cloud size={14} /> {modelName}</div>
      </aside>

      <main className="main">
        <header className="topbar">
          <div>
            <span className="eyebrow">端云协同任务系统</span>
            <h1>{task ? task.goal : "新建智能任务"}</h1>
          </div>
          {task && <span className={`status-badge ${task.status}`}>{statusText[task.status]}</span>}
        </header>

        <section className="composer-band">
          <form className="composer" onSubmit={createTask}>
            <textarea value={goal} onChange={(event) => setGoal(event.target.value)} rows={2} />
            <button className="primary-button" disabled={!workspace || isCreating} title="开始任务">
              {isCreating ? <LoaderCircle className="spin" size={18} /> : <Play size={18} fill="currentColor" />}
              开始
            </button>
          </form>
          <div className="composer-meta">
            <span><ShieldCheck size={15} /> {workspace ? compactHomePath(workspace.path) : "尚未授权本地目录"}</span>
            <label className="toggle-label">
              <input
                type="checkbox"
                checked={autoApprove}
                onChange={(event) => setAutoApprove(event.target.checked)}
              />
              <span className="toggle" />
              自动允许只读工具
            </label>
          </div>
        </section>

        {error && <div className="error-banner"><X size={16} /> {error}</div>}

        {task ? (
          <div className="workspace-grid">
            <section className="content-column">
              <SectionHeader title="执行计划" aside={`${task.steps.filter((step) => step.status === "succeeded").length}/${task.steps.length}`} />
              <div className="steps">
                {task.steps.map((step, index) => (
                  <div className={`step ${step.status}`} key={step.id}>
                    <StepIcon status={step.status} />
                    <span className="step-index">{String(index + 1).padStart(2, "0")}</span>
                    <strong>{step.title}</strong>
                    <span>{stepStatusText(step.status)}</span>
                  </div>
                ))}
                {task.steps.length === 0 && <LoadingLine text="Agent 正在生成执行计划" />}
              </div>

              {pendingCalls.length > 0 && !autoApprove && (
                <div className="approval-panel">
                  <SectionHeader title="端侧授权" aside={`${pendingCalls.length} 项`} />
                  {pendingCalls.map((call) => (
                    <div className="approval-row" key={call.id}>
                      <div><strong>{toolTitle(call.name)}</strong><p>{call.rationale}</p></div>
                      <div className="approval-actions">
                        <button className="icon-button deny" onClick={() => void submitToolResult(task, call, false)} title="拒绝"><X size={17} /></button>
                        <button className="icon-button allow" onClick={() => void submitToolResult(task, call, true)} title="允许"><Check size={17} /></button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {task.summary && (
                <section className="result-section">
                  <SectionHeader title="工作整理" />
                  <p className="summary">{task.summary}</p>
                  <div className="highlights">
                    {task.workHighlights.map((item) => <span key={item}>{item}</span>)}
                  </div>
                </section>
              )}

              {checklist.length > 0 && (
                <section className="result-section">
                  <SectionHeader
                    title="待办清单"
                    action={
                      <div className="section-actions">
                        <button className="text-button" onClick={copyMarkdown}><Clipboard size={15} />复制 Markdown</button>
                        <button
                          className="text-button"
                          disabled={!isChecklistDirty || isSavingChecklist}
                          onClick={() => void saveChecklist()}
                        >
                          {isSavingChecklist ? <LoaderCircle className="spin" size={15} /> : <Save size={15} />}
                          保存
                        </button>
                      </div>
                    }
                  />
                  <div className="checklist">
                    {checklist.map((item) => (
                      <div className={item.completed ? "check-item completed" : "check-item"} key={item.id}>
                        <button
                          className="check-control"
                          onClick={() => updateChecklistItem(item.id, { completed: !item.completed })}
                        >
                          {item.completed ? <Check size={15} /> : null}
                        </button>
                        <input
                          value={item.title}
                          onChange={(event) => updateChecklistItem(item.id, { title: event.target.value })}
                        />
                        <span className={`priority ${item.priority}`}>{priorityText(item.priority)}</span>
                        <span className="source">{item.source}</span>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </section>

            <aside className="activity-column">
              <SectionHeader title="运行记录" aside={`${events.length} 条`} />
              <div className="timeline">
                {events.map((event) => <EventRow event={event} key={event.id} />)}
              </div>
              <div className="task-actions">
                {isActive && <button className="secondary-button" onClick={() => void taskCommand("cancel")}><StopCircle size={16} />取消任务</button>}
                {task.status === "failed" && <button className="secondary-button" onClick={() => void taskCommand("retry")}><RefreshCw size={16} />重新执行</button>}
              </div>
            </aside>
          </div>
        ) : (
          <div className="empty-state">
            <div><FolderOpen size={24} /></div>
            <strong>{workspace ? "可以开始创建任务" : "请先选择本地工作区"}</strong>
          </div>
        )}
      </main>
    </div>
  );
}

function SectionHeader({ title, aside, action }: { title: string; aside?: string; action?: React.ReactNode }) {
  return <div className="section-header"><h2>{title}</h2>{action ?? (aside && <span>{aside}</span>)}</div>;
}

function StatusDot({ status }: { status: TaskSnapshot["status"] }) {
  return <span className={`status-dot ${status}`} />;
}

function StepIcon({ status }: { status: "pending" | "running" | "succeeded" | "failed" }) {
  if (status === "succeeded") return <CheckCircle2 size={18} />;
  if (status === "running") return <LoaderCircle className="spin" size={18} />;
  if (status === "failed") return <X size={18} />;
  return <Circle size={18} />;
}

function LoadingLine({ text }: { text: string }) {
  return <div className="loading-line"><LoaderCircle className="spin" size={17} />{text}</div>;
}

function EventRow({ event }: { event: TaskEvent }) {
  const failedTool =
    event.type === "tool.completed" &&
    (event.payload as { status?: string }).status !== "succeeded";
  const error =
    event.type === "tool.completed"
      ? (event.payload as { error?: string }).error
      : undefined;
  return (
    <div className="event-row">
      <span className={failedTool ? "event-icon failed" : "event-icon"}>
        {failedTool ? <X size={13} /> : event.type.includes("completed") ? <Check size={13} /> : <Square size={10} />}
      </span>
      <div title={error}><strong>{eventTitle(event)}</strong><time>{new Date(event.createdAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</time></div>
    </div>
  );
}

function eventTitle(event: TaskEvent): string {
  if (event.type === "tool.completed") {
    const status = (event.payload as { status?: string }).status;
    if (status === "failed") return "端侧工具执行失败";
    if (status === "denied") return "端侧工具授权被拒绝";
  }
  const labels: Record<string, string> = {
    "task.created": "任务已创建",
    "agent.thinking": "云端 Agent 正在决策",
    "plan.created": "执行计划已生成",
    "tool.requested": "请求端侧上下文",
    "tool.completed": "端侧工具执行完成",
    "task.waiting_device": "等待端侧返回",
    "task.resumed": "云端 Agent 继续执行",
    "task.completed": "结果生成完成",
    "task.failed": "任务执行失败",
    "task.cancelled": "任务已取消",
    "task.retried": "任务重新执行",
    "task.checklist_updated": "清单修改已保存",
  };
  return labels[event.type] ?? event.type;
}

function toolTitle(name: string): string {
  const labels: Record<string, string> = {
    get_today_git_activity: "读取今日 Git 活动",
    scan_recent_documents: "扫描今日工作文档",
    read_workspace_file: "读取工作区文件",
  };
  return labels[name] ?? name;
}

function stepStatusText(status: "pending" | "running" | "succeeded" | "failed"): string {
  return { pending: "等待", running: "进行中", succeeded: "完成", failed: "失败" }[status];
}

function priorityText(priority: ChecklistItem["priority"]): string {
  return { high: "高", medium: "中", low: "低" }[priority];
}

function compactHomePath(path: string): string {
  return path.replace(/^\/Users\/[^/]+/, "~");
}
