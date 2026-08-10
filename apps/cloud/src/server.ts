import { resolve } from "node:path";
import cors from "@fastify/cors";
import {
  createTaskRequestSchema,
  toolResultRequestSchema,
  type TaskEvent,
  updateChecklistRequestSchema,
} from "@edge-cloud/contracts";
import Fastify from "fastify";
import { AgentRunner } from "./agent-runner.js";
import { DemoChatModel, OpenAICompatibleChatModel } from "./model.js";
import { TaskStore } from "./store.js";

export interface ServerOptions {
  dataFile?: string | null;
}

export async function buildServer(options: ServerOptions = {}) {
  const app = Fastify({ logger: true });
  const allowedOrigins = getAllowedOrigins();
  await app.register(cors, {
    methods: ["GET", "HEAD", "POST", "PATCH", "OPTIONS"],
    origin: (origin, callback) => callback(null, isOriginAllowed(origin, allowedOrigins)),
  });

  const store = new TaskStore(
    options.dataFile === undefined
      ? resolve(process.cwd(), "data/tasks.json")
      : options.dataFile ?? undefined,
  );
  await store.load();
  const model = createModel();
  const runner = new AgentRunner(store, model);

  app.get("/api/health", async () => ({ ok: true, model: model.name }));

  app.get("/api/tasks", async () => ({ tasks: store.list() }));

  app.get<{ Params: { id: string } }>("/api/tasks/:id", async (request, reply) => {
    const task = store.get(request.params.id);
    if (!task) return reply.code(404).send({ error: "Task not found" });
    return { task: task.snapshot };
  });

  app.post("/api/tasks", async (request, reply) => {
    const parsed = createTaskRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid task request", details: parsed.error.flatten() });
    }
    const task = await store.create(parsed.data);
    void runner.start(task.snapshot.id);
    return reply.code(201).send({ task: task.snapshot });
  });

  app.post<{ Params: { id: string } }>("/api/tasks/:id/tool-results", async (request, reply) => {
    const parsed = toolResultRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid tool result" });
    try {
      const task = await runner.submitToolResult(request.params.id, parsed.data);
      return { task: task.snapshot };
    } catch (error) {
      return reply.code(404).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post<{ Params: { id: string } }>("/api/tasks/:id/cancel", async (request, reply) => {
    try {
      const task = await runner.cancel(request.params.id);
      return { task: task.snapshot };
    } catch (error) {
      return reply.code(404).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post<{ Params: { id: string } }>("/api/tasks/:id/retry", async (request, reply) => {
    try {
      const task = await runner.retry(request.params.id);
      return { task: task.snapshot };
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.patch<{ Params: { id: string } }>("/api/tasks/:id/checklist", async (request, reply) => {
    const parsed = updateChecklistRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid checklist", details: parsed.error.flatten() });
    }
    try {
      const task = await runner.updateChecklist(request.params.id, parsed.data.checklist);
      return { task: task.snapshot };
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get<{ Params: { id: string }; Querystring: { after?: string } }>(
    "/api/tasks/:id/events",
    async (request, reply) => {
      const task = store.get(request.params.id);
      if (!task) return reply.code(404).send({ error: "Task not found" });

      reply.hijack();
      const headers: Record<string, string> = {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      };
      if (request.headers.origin && isOriginAllowed(request.headers.origin, allowedOrigins)) {
        headers["Access-Control-Allow-Origin"] = request.headers.origin;
      }
      reply.raw.writeHead(200, headers);
      const headerId = Number(request.headers["last-event-id"] ?? 0);
      const queryId = Number(request.query.after ?? 0);
      const after = Math.max(Number.isFinite(headerId) ? headerId : 0, Number.isFinite(queryId) ? queryId : 0);
      for (const event of task.events.filter((item) => item.id > after)) writeEvent(reply.raw, event);

      const unsubscribe = store.subscribe(task.snapshot.id, (event) => writeEvent(reply.raw, event));
      const heartbeat = setInterval(() => reply.raw.write(": heartbeat\n\n"), 15_000);
      request.raw.on("close", () => {
        clearInterval(heartbeat);
        unsubscribe();
      });
    },
  );

  return app;
}

function getAllowedOrigins(): Set<string> {
  return new Set(
    (process.env.ALLOWED_ORIGINS ?? "http://localhost:5173,null")
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
  );
}

function isOriginAllowed(origin: string | undefined, allowedOrigins: Set<string>): boolean {
  return origin === undefined || allowedOrigins.has(origin);
}

function createModel() {
  const provider = process.env.LLM_PROVIDER ?? "demo";
  if (provider === "demo") return new DemoChatModel();
  if (provider === "openai-compatible") {
    const baseUrl = process.env.LLM_BASE_URL;
    const apiKey = process.env.LLM_API_KEY;
    const model = process.env.LLM_MODEL;
    if (!baseUrl || !apiKey || !model) {
      throw new Error("LLM_BASE_URL, LLM_API_KEY and LLM_MODEL are required");
    }
    return new OpenAICompatibleChatModel(baseUrl, apiKey, model);
  }
  throw new Error(`Unsupported LLM_PROVIDER: ${provider}`);
}

function writeEvent(stream: NodeJS.WritableStream, event: TaskEvent): void {
  stream.write(`id: ${event.id}\n`);
  stream.write(`event: ${event.type}\n`);
  stream.write(`data: ${JSON.stringify(event)}\n\n`);
}
