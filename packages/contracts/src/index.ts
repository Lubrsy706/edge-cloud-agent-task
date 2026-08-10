import { z } from "zod";

export const taskStatusSchema = z.enum([
  "created",
  "planning",
  "waiting_device",
  "executing",
  "synthesizing",
  "succeeded",
  "failed",
  "cancelled",
]);
export type TaskStatus = z.infer<typeof taskStatusSchema>;

export const stepStatusSchema = z.enum(["pending", "running", "succeeded", "failed"]);
export type StepStatus = z.infer<typeof stepStatusSchema>;

export const taskStepSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: stepStatusSchema,
});
export type TaskStep = z.infer<typeof taskStepSchema>;

export const checklistItemSchema = z.object({
  id: z.string().min(1).max(100),
  title: z.string().trim().min(1).max(200),
  priority: z.enum(["high", "medium", "low"]),
  source: z.string().max(200),
  completed: z.boolean(),
});
export type ChecklistItem = z.infer<typeof checklistItemSchema>;

export const updateChecklistRequestSchema = z
  .object({
    checklist: z.array(checklistItemSchema).max(20),
  })
  .superRefine(({ checklist }, context) => {
    const ids = new Set<string>();
    for (const item of checklist) {
      if (ids.has(item.id)) {
        context.addIssue({
          code: "custom",
          message: `Duplicate checklist item id: ${item.id}`,
          path: ["checklist"],
        });
      }
      ids.add(item.id);
    }
  });
export type UpdateChecklistRequest = z.infer<typeof updateChecklistRequestSchema>;

export const jsonSchemaSchema = z.record(z.string(), z.unknown());

export const deviceToolDefinitionSchema = z.object({
  name: z.string(),
  description: z.string(),
  inputSchema: jsonSchemaSchema,
  readOnly: z.boolean(),
});
export type DeviceToolDefinition = z.infer<typeof deviceToolDefinitionSchema>;

export const deviceToolCallSchema = z.object({
  id: z.string(),
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()),
  rationale: z.string(),
  status: z.enum(["requested", "succeeded", "failed", "denied"]),
  requestedAt: z.string(),
  completedAt: z.string().optional(),
});
export type DeviceToolCall = z.infer<typeof deviceToolCallSchema>;

export const toolResultRequestSchema = z.object({
  toolCallId: z.string(),
  status: z.enum(["succeeded", "failed", "denied"]),
  output: z.unknown().optional(),
  error: z.string().optional(),
});
export type ToolResultRequest = z.infer<typeof toolResultRequestSchema>;

export const createTaskRequestSchema = z.object({
  goal: z.string().trim().min(3).max(2000),
  deviceId: z.string().min(1),
  workspaceLabel: z.string().min(1),
  capabilities: z.array(deviceToolDefinitionSchema).max(20),
});
export type CreateTaskRequest = z.infer<typeof createTaskRequestSchema>;

export const taskSnapshotSchema = z.object({
  id: z.string(),
  goal: z.string(),
  deviceId: z.string(),
  workspaceLabel: z.string(),
  status: taskStatusSchema,
  steps: z.array(taskStepSchema),
  toolCalls: z.array(deviceToolCallSchema),
  summary: z.string().optional(),
  workHighlights: z.array(z.string()),
  checklist: z.array(checklistItemSchema),
  error: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TaskSnapshot = z.infer<typeof taskSnapshotSchema>;

export const taskEventSchema = z.object({
  id: z.number().int().positive(),
  taskId: z.string(),
  type: z.string(),
  payload: z.unknown(),
  createdAt: z.string(),
});
export type TaskEvent = z.infer<typeof taskEventSchema>;
