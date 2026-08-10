import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("edgeCloud", {
  selectWorkspace: () => ipcRenderer.invoke("workspace:select"),
  getWorkspace: () => ipcRenderer.invoke("workspace:get"),
  listTools: () => ipcRenderer.invoke("tools:list"),
  executeTool: (name: string, args: Record<string, unknown>) =>
    ipcRenderer.invoke("tools:execute", name, args),
});
