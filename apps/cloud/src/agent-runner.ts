import type { ChecklistItem, DeviceToolCall, TaskStep, ToolResultRequest } from "@edge-cloud/contracts";
import { checklistItemSchema } from "@edge-cloud/contracts";
import { z } from "zod";
import type { ChatModel, ModelTool, StoredTask } from "./types.js";
import { TaskStore } from "./store.js";

const MAX_ITERATIONS = 8;

const planArgsSchema = z.object({
  steps: z.array(z.object({ id: z.string(), title: z.string().min(1) })).min(1).max(8),
});

const finishArgsSchema = z.object({
  summary: z.string().min(1),
  workHighlights: z.array(z.string()).max(12).default([]),
  checklist: z.array(checklistItemSchema).max(20),
});

const INTERNAL_TOOLS: ModelTool[] = [
  {
    name: "set_plan",
    description: "记录执行计划。每个任务第一次响应必须调用一次。",
    inputSchema: {
      type: "object",
      properties: {
        steps: {
          type: "array",
          minItems: 1,
          maxItems: 8,
          items: {
            type: "object",
            properties: { id: { type: "string" }, title: { type: "string" } },
            required: ["id", "title"],
            additionalProperties: false,
          },
        },
      },
      required: ["steps"],
      additionalProperties: false,
    },
  },
  {
    name: "finish_task",
    description: "完成任务并提交最终工作总结与可编辑待办清单。",
    inputSchema: {
      type: "object",
      properties: {
        summary: { type: "string" },
        workHighlights: { type: "array", items: { type: "string" } },
        checklist: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              priority: { type: "string", enum: ["high", "medium", "low"] },
              source: { type: "string" },
              completed: { type: "boolean" },
            },
            required: ["id", "title", "priority", "source", "completed"],
            additionalProperties: false,
          },
        },
      },
      required: ["summary", "workHighlights", "checklist"],
      additionalProperties: false,
    },
  },
];

export class AgentRunner {
  private readonly running = new Set<string>();

  constructor(
    private readonly store: TaskStore,
    private readonly model: ChatModel,
  ) {}

  async start(taskId: string): Promise<void> {
    if (this.running.has(taskId)) return;
    this.running.add(taskId);
    try {
      await this.drive(taskId);
    } catch (error) {
      const task = this.store.get(taskId);
      if (task && !isTerminal(task.snapshot.status)) {
        task.snapshot.status = "failed";
        task.snapshot.error = error instanceof Error ? error.message : String(error);
        markRunningStep(task, "failed");
        await this.store.emit(task, "task.failed", { error: task.snapshot.error });
      }
    } finally {
      this.running.delete(taskId);
    }
  }

  async submitToolResult(taskId: string, result: ToolResultRequest): Promise<StoredTask> {
    const task = this.requireTask(taskId);
    const call = task.snapshot.toolCalls.find((item) => item.id === result.toolCallId);
    if (!call) throw new Error(`Unknown tool call: ${result.toolCallId}`);
    if (call.status !== "requested") return task;
    const pendingBefore = task.snapshot.toolCalls.filter((item) => item.status === "requested").length;

    call.status = result.status;
    call.completedAt = new Date().toISOString();
    task.messages.push({
      role: "tool",
      toolCallId: call.id,
      content: JSON.stringify(
        result.status === "succeeded"
          ? { ok: true, output: result.output }
          : { ok: false, error: result.error ?? result.status },
      ),
    });
    await this.store.emit(task, "tool.completed", {
      toolCallId: call.id,
      name: call.name,
      status: call.status,
      error: result.error,
    });

    if (pendingBefore === 1) {
      markRunningStep(task, "succeeded");
      startNextStep(task);
      task.snapshot.status = "executing";
      await this.store.emit(task, "task.resumed", { reason: "device_tools_completed" });
      void this.start(taskId);
    }
    return task;
  }

  async cancel(taskId: string): Promise<StoredTask> {
    const task = this.requireTask(taskId);
    if (!isTerminal(task.snapshot.status)) {
      task.snapshot.status = "cancelled";
      await this.store.emit(task, "task.cancelled", {});
    }
    return task;
  }

  async retry(taskId: string): Promise<StoredTask> {
    const task = this.requireTask(taskId);
    if (task.snapshot.status !== "failed") throw new Error("Only failed tasks can be retried");
    task.snapshot.status = task.snapshot.steps.length > 0 ? "executing" : "planning";
    task.snapshot.error = undefined;
    task.iteration = Math.min(task.iteration, MAX_ITERATIONS - 1);
    const failedStep = task.snapshot.steps.find((step) => step.status === "failed");
    if (failedStep) failedStep.status = "running";
    await this.store.emit(task, "task.retried", {});
    void this.start(taskId);
    return task;
  }

  async updateChecklist(taskId: string, checklist: ChecklistItem[]): Promise<StoredTask> {
    const task = this.requireTask(taskId);
    if (task.snapshot.status !== "succeeded") {
      throw new Error("Checklist can only be edited after the task succeeds");
    }
    task.snapshot.checklist = checklist;
    await this.store.emit(task, "task.checklist_updated", { checklist });
    return task;
  }

  private async drive(taskId: string): Promise<void> {
    const task = this.requireTask(taskId);
    if (isTerminal(task.snapshot.status)) return;
    if (task.snapshot.toolCalls.some((item) => item.status === "requested")) return;

    if (task.messages.length === 0) {
      task.messages.push(
        {
          role: "system",
          content: buildSystemPrompt(task),
        },
        { role: "user", content: task.snapshot.goal },
      );
    }

    while (!isTerminal(task.snapshot.status)) {
      if (task.iteration >= MAX_ITERATIONS) {
        throw new Error(`Agent exceeded maximum iterations (${MAX_ITERATIONS})`);
      }
      const hasDeviceObservations = task.messages.some(
        (message) =>
          message.role === "tool" &&
          task.snapshot.toolCalls.some((call) => call.id === message.toolCallId),
      );
      task.snapshot.status =
        task.snapshot.steps.length === 0
          ? "planning"
          : hasDeviceObservations
            ? "synthesizing"
            : "executing";
      await this.store.emit(task, "agent.thinking", { iteration: task.iteration + 1 });

      const tools: ModelTool[] = [
        ...INTERNAL_TOOLS,
        ...task.request.capabilities.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      ];
      const response = await this.model.complete(task.messages, tools);
      if (this.store.get(taskId)?.snapshot.status === "cancelled") return;
      task.iteration += 1;
      task.messages.push({
        role: "assistant",
        content: response.content,
        toolCalls: response.toolCalls,
      });

      if (response.toolCalls.length === 0) {
        throw new Error("Agent stopped without calling finish_task");
      }
      const finishCalls = response.toolCalls.filter((call) => call.name === "finish_task");
      if (finishCalls.length > 0 && response.toolCalls.length > 1) {
        throw new Error("finish_task must be the only tool call in an Agent turn");
      }

      let waitingForDevice = false;
      for (const rawCall of response.toolCalls) {
        const args = parseArguments(rawCall.arguments, rawCall.name);
        if (rawCall.name === "set_plan") {
          if (task.snapshot.steps.length > 0) throw new Error("set_plan can only be called once");
          const plan = planArgsSchema.parse(args);
          task.snapshot.steps = plan.steps.map<TaskStep>((step, index) => ({
            ...step,
            status: index === 0 ? "running" : "pending",
          }));
          task.messages.push({
            role: "tool",
            toolCallId: rawCall.id,
            content: JSON.stringify({ ok: true, message: "Plan recorded" }),
          });
          await this.store.emit(task, "plan.created", { steps: task.snapshot.steps });
          continue;
        }

        if (rawCall.name === "finish_task") {
          const result = finishArgsSchema.parse(args);
          completeTask(task, result.summary, result.workHighlights, result.checklist);
          task.messages.push({
            role: "tool",
            toolCallId: rawCall.id,
            content: JSON.stringify({ ok: true, message: "Task completed" }),
          });
          await this.store.emit(task, "task.completed", {
            summary: result.summary,
            checklistCount: result.checklist.length,
          });
          return;
        }

        const definition = task.request.capabilities.find((tool) => tool.name === rawCall.name);
        if (!definition) throw new Error(`Agent requested unavailable tool: ${rawCall.name}`);
        const call: DeviceToolCall = {
          id: rawCall.id,
          name: rawCall.name,
          arguments: args,
          rationale: `为完成“${task.snapshot.goal}”读取已授权的本地上下文`,
          status: "requested",
          requestedAt: new Date().toISOString(),
        };
        task.snapshot.toolCalls.push(call);
        waitingForDevice = true;
        await this.store.emit(task, "tool.requested", call);
      }

      if (waitingForDevice) {
        task.snapshot.status = "waiting_device";
        await this.store.emit(task, "task.waiting_device", {});
        return;
      }
    }
  }

  private requireTask(taskId: string): StoredTask {
    const task = this.store.get(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    return task;
  }
}

function buildSystemPrompt(task: StoredTask): string {
  return [
    "You are the cloud planner in an edge-cloud collaborative task system.",
    "The device owns local files and executes device tools after user authorization.",
    "Never claim to have read local data unless a device tool returned it.",
    "On the first turn, call set_plan exactly once. You may request device tools in the same turn.",
    "After observations are sufficient, call finish_task with evidence-grounded results.",
    "If a tool fails or is denied, adapt using available evidence instead of inventing content.",
    `Workspace label: ${task.snapshot.workspaceLabel}`,
  ].join("\n");
}

function parseArguments(raw: string, toolName: string): Record<string, unknown> {
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch {
    throw new Error(`Invalid JSON arguments for tool ${toolName}`);
  }
}

function completeTask(
  task: StoredTask,
  summary: string,
  workHighlights: string[],
  checklist: ChecklistItem[],
): void {
  task.snapshot.status = "succeeded";
  task.snapshot.summary = summary;
  task.snapshot.workHighlights = workHighlights;
  task.snapshot.checklist = checklist;
  task.snapshot.error = undefined;
  for (const step of task.snapshot.steps) step.status = "succeeded";
}

function markRunningStep(task: StoredTask, status: "succeeded" | "failed"): void {
  const running = task.snapshot.steps.find((step) => step.status === "running");
  if (running) running.status = status;
}

function startNextStep(task: StoredTask): void {
  const next = task.snapshot.steps.find((step) => step.status === "pending");
  if (next) next.status = "running";
}

function isTerminal(status: StoredTask["snapshot"]["status"]): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}
