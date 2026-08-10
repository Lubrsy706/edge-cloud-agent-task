import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { CreateTaskRequest, TaskEvent, TaskSnapshot } from "@edge-cloud/contracts";
import type { StoredTask } from "./types.js";

type Listener = (event: TaskEvent) => void;

export class TaskStore {
  private readonly tasks = new Map<string, StoredTask>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private writeQueue = Promise.resolve();

  constructor(private readonly dataFile?: string) {}

  async load(): Promise<void> {
    if (!this.dataFile) return;
    try {
      const raw = await readFile(this.dataFile, "utf8");
      const records = JSON.parse(raw) as StoredTask[];
      for (const record of records) this.tasks.set(record.snapshot.id, record);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  async create(request: CreateTaskRequest): Promise<StoredTask> {
    const now = new Date().toISOString();
    const snapshot: TaskSnapshot = {
      id: randomUUID(),
      goal: request.goal,
      deviceId: request.deviceId,
      workspaceLabel: request.workspaceLabel,
      status: "created",
      steps: [],
      toolCalls: [],
      workHighlights: [],
      checklist: [],
      createdAt: now,
      updatedAt: now,
    };
    const task: StoredTask = {
      snapshot,
      request,
      messages: [],
      iteration: 0,
      events: [],
    };
    this.tasks.set(snapshot.id, task);
    await this.emit(task, "task.created", { goal: request.goal });
    return task;
  }

  get(id: string): StoredTask | undefined {
    return this.tasks.get(id);
  }

  list(): TaskSnapshot[] {
    return [...this.tasks.values()]
      .map((task) => task.snapshot)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async emit(task: StoredTask, type: string, payload: unknown): Promise<TaskEvent> {
    task.snapshot.updatedAt = new Date().toISOString();
    const event: TaskEvent = {
      id: (task.events.at(-1)?.id ?? 0) + 1,
      taskId: task.snapshot.id,
      type,
      payload,
      createdAt: task.snapshot.updatedAt,
    };
    task.events.push(event);
    await this.persist();
    for (const listener of this.listeners.get(task.snapshot.id) ?? []) listener(event);
    return event;
  }

  subscribe(taskId: string, listener: Listener): () => void {
    const set = this.listeners.get(taskId) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(taskId, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(taskId);
    };
  }

  private async persist(): Promise<void> {
    if (!this.dataFile) return;
    this.writeQueue = this.writeQueue.then(async () => {
      await mkdir(dirname(this.dataFile!), { recursive: true });
      const temp = `${this.dataFile}.tmp`;
      await writeFile(temp, JSON.stringify([...this.tasks.values()], null, 2));
      await rename(temp, this.dataFile!);
    });
    await this.writeQueue;
  }
}
