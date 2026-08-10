import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { DeviceToolExecutor } from "./tool-executor";

const temporaryDirectories: string[] = [];
const execFileAsync = promisify(execFile);

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("DeviceToolExecutor", () => {
  it("reads a text file inside the explicitly granted workspace", async () => {
    const root = await createTempDirectory();
    await mkdir(join(root, "notes"));
    await writeFile(join(root, "notes/today.md"), "- [ ] review the task");
    const executor = new DeviceToolExecutor();
    await executor.grantWorkspace(root);

    const result = await executor.execute("read_workspace_file", {
      relativePath: "notes/today.md",
      maxChars: 1000,
    });

    expect(result).toMatchObject({ relativePath: "notes/today.md", truncated: false });
  });

  it("blocks paths that escape the granted workspace", async () => {
    const parent = await createTempDirectory();
    const root = join(parent, "workspace");
    await mkdir(root);
    await writeFile(join(parent, "secret.md"), "secret");
    const executor = new DeviceToolExecutor();
    await executor.grantWorkspace(root);

    await expect(
      executor.execute("read_workspace_file", { relativePath: "../secret.md" }),
    ).rejects.toThrow("Path escapes the authorized workspace");
  });

  it("reads working tree changes from a repository without commits", async () => {
    const root = await createTempDirectory();
    await execFileAsync("git", ["init"], { cwd: root });
    await writeFile(join(root, "today.md"), "- [ ] review the task");
    const executor = new DeviceToolExecutor();
    await executor.grantWorkspace(root);

    const result = await executor.execute("get_today_git_activity", { maxCommits: 20 });

    expect(result).toMatchObject({
      isRepository: true,
      commits: [],
      workingTree: ["?? today.md"],
    });
  });
});

async function createTempDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "edge-cloud-agent-"));
  temporaryDirectories.push(path);
  return path;
}
