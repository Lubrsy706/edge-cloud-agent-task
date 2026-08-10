import type { CreateTaskRequest } from "@edge-cloud/contracts";
import { describe, expect, it } from "vitest";
import { AgentRunner } from "../src/agent-runner.js";
import { DemoChatModel } from "../src/model.js";
import { TaskStore } from "../src/store.js";

const request: CreateTaskRequest = {
  goal: "整理今天的工作并生成待办清单",
  deviceId: "test-device",
  workspaceLabel: "test-workspace",
  capabilities: [
    {
      name: "get_today_git_activity",
      description: "读取 Git 活动",
      readOnly: true,
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "scan_recent_documents",
      description: "读取工作文档",
      readOnly: true,
      inputSchema: { type: "object", properties: {} },
    },
  ],
};

describe("AgentRunner", () => {
  it("runs the edge-cloud tool loop and produces an evidence-based checklist", async () => {
    const store = new TaskStore();
    const runner = new AgentRunner(store, new DemoChatModel());
    const task = await store.create(request);

    await runner.start(task.snapshot.id);
    expect(task.snapshot.status).toBe("waiting_device");
    expect(task.snapshot.toolCalls).toHaveLength(2);

    const [gitCall, documentCall] = task.snapshot.toolCalls;
    await runner.submitToolResult(task.snapshot.id, {
      toolCallId: gitCall!.id,
      status: "succeeded",
      output: { commits: [{ subject: "实现任务状态机" }] },
    });
    await runner.submitToolResult(task.snapshot.id, {
      toolCallId: documentCall!.id,
      status: "succeeded",
      output: { files: [{ relativePath: "today.md", excerpt: "- [ ] 补充异常恢复测试" }] },
    });

    await waitFor(() => task.snapshot.status === "succeeded");
    expect(task.snapshot.checklist[0]?.title).toBe("补充异常恢复测试");
    expect(task.snapshot.steps.every((step) => step.status === "succeeded")).toBe(true);
    expect(task.events.filter((event) => event.type === "task.resumed")).toHaveLength(1);

    const editedChecklist = task.snapshot.checklist.map((item) => ({ ...item, completed: true }));
    await runner.updateChecklist(task.snapshot.id, editedChecklist);
    expect(task.snapshot.checklist.every((item) => item.completed)).toBe(true);
    expect(task.events.at(-1)?.type).toBe("task.checklist_updated");
  });

  it("treats duplicate tool results as idempotent", async () => {
    const store = new TaskStore();
    const runner = new AgentRunner(store, new DemoChatModel());
    const task = await store.create(request);
    await runner.start(task.snapshot.id);
    const call = task.snapshot.toolCalls[0]!;

    const result = { toolCallId: call.id, status: "succeeded" as const, output: { commits: [] } };
    await runner.submitToolResult(task.snapshot.id, result);
    await runner.submitToolResult(task.snapshot.id, result);

    expect(task.events.filter((event) => event.type === "tool.completed")).toHaveLength(1);
    expect(task.messages.filter((message) => message.role === "tool" && message.toolCallId === call.id)).toHaveLength(1);
  });

  it("rejects checklist edits before the task succeeds", async () => {
    const store = new TaskStore();
    const runner = new AgentRunner(store, new DemoChatModel());
    const task = await store.create(request);

    await expect(runner.updateChecklist(task.snapshot.id, [])).rejects.toThrow(
      "Checklist can only be edited after the task succeeds",
    );
  });
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for task state");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
