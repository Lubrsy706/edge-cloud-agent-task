import { randomUUID } from "node:crypto";
import type { AgentMessage, ChatModel, ModelResponse, ModelTool } from "./types.js";

const toolCall = (name: string, args: Record<string, unknown>) => ({
  id: randomUUID(),
  name,
  arguments: JSON.stringify(args),
});

export class DemoChatModel implements ChatModel {
  readonly name = "demo";

  async complete(messages: AgentMessage[], tools: ModelTool[]): Promise<ModelResponse> {
    const hasPlan = messages.some(
      (message) => message.role === "tool" && message.content.includes("Plan recorded"),
    );
    const toolResults = messages.filter((message) => message.role === "tool");

    if (!hasPlan) {
      const calls = [
        toolCall("set_plan", {
          steps: [
            { id: "collect", title: "收集今天的本地工作上下文" },
            { id: "analyze", title: "归纳已完成工作并识别待办" },
            { id: "deliver", title: "生成可编辑清单" },
          ],
        }),
      ];
      if (tools.some((tool) => tool.name === "get_today_git_activity")) {
        calls.push(toolCall("get_today_git_activity", { maxCommits: 20 }));
      }
      if (tools.some((tool) => tool.name === "scan_recent_documents")) {
        calls.push(
          toolCall("scan_recent_documents", {
            extensions: [".md", ".txt"],
            limit: 12,
          }),
        );
      }
      return { content: null, toolCalls: calls };
    }

    const observations = toolResults
      .filter((message) => !message.content.includes("Plan recorded"))
      .flatMap((message) => extractObservationStrings(message.content))
      .join("\n");
    const todoCandidates = extractTodos(observations);
    const checklist = (todoCandidates.length > 0
      ? todoCandidates
      : ["复核今日工作记录，补充遗漏事项", "确认下一步优先级并同步相关成员"]
    ).slice(0, 6);

    return {
      content: null,
      toolCalls: [
        toolCall("finish_task", {
          summary: "已结合可用的本地工作记录完成整理，并提取出下一步行动项。",
          workHighlights: extractHighlights(observations),
          checklist: checklist.map((title, index) => ({
            id: `todo-${index + 1}`,
            title,
            priority: index === 0 ? "high" : "medium",
            source: "本地工作区",
            completed: false,
          })),
        }),
      ],
    };
  }
}

export class OpenAICompatibleChatModel implements ChatModel {
  readonly name: string;

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly model: string,
  ) {
    this.name = model;
  }

  async complete(messages: AgentMessage[], tools: ModelTool[]): Promise<ModelResponse> {
    const response = await fetch(`${this.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: this.model,
        temperature: 0.2,
        messages: messages.map(toProviderMessage),
        tools: tools.map((tool) => ({
          type: "function",
          function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.inputSchema,
          },
        })),
        tool_choice: "auto",
      }),
    });
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`Model request failed (${response.status}): ${detail.slice(0, 500)}`);
    }
    const body = (await response.json()) as {
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
    };
    const message = body.choices?.[0]?.message;
    if (!message) throw new Error("Model returned no assistant message");
    return {
      content: message.content ?? null,
      toolCalls: (message.tool_calls ?? []).map((call) => ({
        id: call.id,
        name: call.function.name,
        arguments: call.function.arguments,
      })),
    };
  }
}

function toProviderMessage(message: AgentMessage): Record<string, unknown> {
  if (message.role === "assistant") {
    return {
      role: "assistant",
      content: message.content,
      tool_calls: message.toolCalls?.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.arguments },
      })),
    };
  }
  if (message.role === "tool") {
    return { role: "tool", content: message.content, tool_call_id: message.toolCallId };
  }
  return message;
}

function extractTodos(text: string): string[] {
  const candidates = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /(?:TODO|待办|下一步|\[ \])/i.test(line))
    .map((line) =>
      line
        .replace(/^.*?(?:TODO|待办|下一步)[:：]?\s*/i, "")
        .replace(/^[-*]\s*\[ \]\s*/, "")
        .replace(/[",}\]]+$/, "")
        .trim(),
    )
    .filter((line) => line.length >= 3 && line.length <= 120);
  return [...new Set(candidates)];
}

function extractObservationStrings(content: string): string[] {
  try {
    const parsed = JSON.parse(content) as unknown;
    return collectStrings(parsed);
  } catch {
    return [content];
  }
}

function collectStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(collectStrings);
  if (value && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).flatMap(collectStrings);
  }
  return [];
}

function extractHighlights(text: string): string[] {
  const fileMatch = text.match(/"relativePath"\s*:\s*"([^"]+)"/g) ?? [];
  const commitMatch = text.match(/"subject"\s*:\s*"([^"]+)"/g) ?? [];
  const highlights = [
    ...commitMatch.slice(0, 3).map((item) => `代码提交：${item.split('"').at(-2)}`),
    ...fileMatch.slice(0, 3).map((item) => `更新文档：${item.split('"').at(-2)}`),
  ];
  return highlights.length > 0 ? highlights : ["已读取今日工作区记录"];
}
