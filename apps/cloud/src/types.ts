import type {
  CreateTaskRequest,
  DeviceToolCall,
  TaskEvent,
  TaskSnapshot,
} from "@edge-cloud/contracts";

export interface AgentToolCall {
  id: string;
  name: string;
  arguments: string;
}

export type AgentMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; toolCalls?: AgentToolCall[] }
  | { role: "tool"; content: string; toolCallId: string };

export interface StoredTask {
  snapshot: TaskSnapshot;
  request: CreateTaskRequest;
  messages: AgentMessage[];
  iteration: number;
  events: TaskEvent[];
}

export interface ModelTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ModelResponse {
  content: string | null;
  toolCalls: AgentToolCall[];
}

export interface ChatModel {
  readonly name: string;
  complete(messages: AgentMessage[], tools: ModelTool[]): Promise<ModelResponse>;
}

export interface PendingToolResult {
  call: DeviceToolCall;
  output?: unknown;
  error?: string;
}
