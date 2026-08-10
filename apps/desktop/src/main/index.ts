import { join } from "node:path";
import { app, BrowserWindow, dialog, ipcMain } from "electron";
import { DeviceToolExecutor, DEVICE_TOOLS } from "./tool-executor";

const executor = new DeviceToolExecutor();

if (process.env.LOCALFLOW_DEBUG_PORT) {
  app.commandLine.appendSwitch("remote-debugging-port", process.env.LOCALFLOW_DEBUG_PORT);
}

function createWindow(): void {
  const window = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 980,
    minHeight: 680,
    titleBarStyle: "hiddenInset",
    backgroundColor: "#f4f5f2",
    webPreferences: {
      preload: join(__dirname, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    void window.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void window.loadFile(join(__dirname, "../renderer/index.html"));
  }
}

app.whenReady().then(async () => {
  if (process.env.LOCALFLOW_DEMO_WORKSPACE) {
    await executor.grantWorkspace(process.env.LOCALFLOW_DEMO_WORKSPACE);
  }
  ipcMain.handle("workspace:select", async () => {
    const result = await dialog.showOpenDialog({ properties: ["openDirectory"] });
    if (result.canceled || !result.filePaths[0]) return null;
    return executor.grantWorkspace(result.filePaths[0]);
  });
  ipcMain.handle("workspace:get", () => executor.getWorkspace());
  ipcMain.handle("tools:list", () => DEVICE_TOOLS);
  ipcMain.handle(
    "tools:execute",
    (_event, name: string, args: Record<string, unknown>) => executor.execute(name, args),
  );

  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
