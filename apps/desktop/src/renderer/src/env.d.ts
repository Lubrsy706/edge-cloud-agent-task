import type { DeviceToolDefinition } from "@edge-cloud/contracts";

interface WorkspaceGrant {
  path: string;
  label: string;
}

declare global {
  interface Window {
    edgeCloud: {
      selectWorkspace(): Promise<WorkspaceGrant | null>;
      getWorkspace(): Promise<WorkspaceGrant | null>;
      listTools(): Promise<DeviceToolDefinition[]>;
      executeTool(name: string, args: Record<string, unknown>): Promise<unknown>;
    };
  }
}

export {};
