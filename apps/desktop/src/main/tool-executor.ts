import { execFile } from "node:child_process";
import { lstat, readFile, realpath, readdir } from "node:fs/promises";
import { basename, extname, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { DeviceToolDefinition } from "@edge-cloud/contracts";

const execFileAsync = promisify(execFile);
const IGNORED_DIRECTORIES = new Set([".git", "node_modules", "dist", "out", ".next", "build"]);
const SAFE_TEXT_EXTENSIONS = new Set([
  ".md",
  ".txt",
  ".json",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".go",
  ".py",
  ".yaml",
  ".yml",
]);

export const DEVICE_TOOLS: DeviceToolDefinition[] = [
  {
    name: "get_today_git_activity",
    description: "读取已授权工作区今天的 Git 提交和未提交改动摘要。",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        maxCommits: { type: "integer", minimum: 1, maximum: 50 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "scan_recent_documents",
    description: "扫描已授权工作区今天更新的文本和 Markdown 文档，并返回有限长度的摘录。",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        extensions: {
          type: "array",
          items: { type: "string", enum: [".md", ".txt"] },
          maxItems: 2,
        },
        limit: { type: "integer", minimum: 1, maximum: 20 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "read_workspace_file",
    description: "读取已授权工作区内指定相对路径的安全文本文件。",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: {
        relativePath: { type: "string" },
        maxChars: { type: "integer", minimum: 200, maximum: 12000 },
      },
      required: ["relativePath"],
      additionalProperties: false,
    },
  },
];

export class DeviceToolExecutor {
  private workspaceRoot?: string;

  async grantWorkspace(path: string): Promise<{ path: string; label: string }> {
    const canonical = await realpath(path);
    const stat = await lstat(canonical);
    if (!stat.isDirectory()) throw new Error("Selected workspace is not a directory");
    this.workspaceRoot = canonical;
    return { path: canonical, label: basename(canonical) };
  }

  getWorkspace(): { path: string; label: string } | null {
    return this.workspaceRoot
      ? { path: this.workspaceRoot, label: basename(this.workspaceRoot) }
      : null;
  }

  async execute(name: string, args: Record<string, unknown>): Promise<unknown> {
    const root = this.requireWorkspace();
    if (name === "get_today_git_activity") {
      return getTodayGitActivity(root, numberArg(args.maxCommits, 20, 1, 50));
    }
    if (name === "scan_recent_documents") {
      const extensions = Array.isArray(args.extensions)
        ? args.extensions.filter((item): item is string => item === ".md" || item === ".txt")
        : [".md", ".txt"];
      return scanRecentDocuments(root, extensions, numberArg(args.limit, 12, 1, 20));
    }
    if (name === "read_workspace_file") {
      if (typeof args.relativePath !== "string") throw new Error("relativePath is required");
      return readWorkspaceFile(
        root,
        args.relativePath,
        numberArg(args.maxChars, 6000, 200, 12000),
      );
    }
    throw new Error(`Unsupported device tool: ${name}`);
  }

  private requireWorkspace(): string {
    if (!this.workspaceRoot) throw new Error("No workspace has been authorized");
    return this.workspaceRoot;
  }
}

async function getTodayGitActivity(root: string, maxCommits: number) {
  const since = startOfToday().toISOString();
  let diffOutput: string;
  try {
    ({ stdout: diffOutput } = await execFileAsync("git", ["status", "--short"], {
      cwd: root,
      timeout: 5000,
      maxBuffer: 512 * 1024,
    }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/not a git repository/i.test(message)) {
      return { isRepository: false, since, commits: [], workingTree: [] };
    }
    throw error;
  }

  let logOutput = "";
  try {
    ({ stdout: logOutput } = await execFileAsync(
      "git",
      ["log", `--since=${since}`, `-n${maxCommits}`, "--pretty=format:%H%x09%an%x09%ad%x09%s", "--date=iso-strict"],
      { cwd: root, timeout: 5000, maxBuffer: 512 * 1024 },
    ));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/does not have any commits yet|bad default revision|unknown revision/i.test(message)) {
      throw error;
    }
  }

  const commits = logOutput
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [hash = "", author = "", date = "", subject = ""] = line.split("\t");
      return { hash: hash.slice(0, 8), author, date, subject };
    });
  const workingTree = diffOutput.split("\n").filter(Boolean).slice(0, 100);
  return { isRepository: true, since, commits, workingTree };
}

async function scanRecentDocuments(root: string, extensions: string[], limit: number) {
  const candidates: Array<{ path: string; modifiedAt: string; size: number }> = [];
  const threshold = startOfToday().getTime();
  let visited = 0;

  async function walk(directory: string): Promise<void> {
    if (visited >= 2000 || candidates.length >= limit * 4) return;
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (visited++ >= 2000) break;
      if (entry.isSymbolicLink()) continue;
      const absolute = resolve(directory, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name) && !entry.name.startsWith(".")) await walk(absolute);
        continue;
      }
      if (!entry.isFile() || !extensions.includes(extname(entry.name).toLowerCase())) continue;
      const stat = await lstat(absolute);
      if (stat.mtimeMs >= threshold && stat.size <= 1024 * 1024) {
        candidates.push({ path: absolute, modifiedAt: stat.mtime.toISOString(), size: stat.size });
      }
    }
  }

  await walk(root);
  const selected = candidates
    .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))
    .slice(0, limit);
  const files = await Promise.all(
    selected.map(async (item) => ({
      relativePath: relative(root, item.path),
      modifiedAt: item.modifiedAt,
      size: item.size,
      excerpt: (await readFile(item.path, "utf8")).slice(0, 2500),
    })),
  );
  return { scannedAt: new Date().toISOString(), files };
}

async function readWorkspaceFile(root: string, relativePath: string, maxChars: number) {
  const target = resolve(root, relativePath);
  const canonicalRoot = await realpath(root);
  const canonicalTarget = await realpath(target);
  if (canonicalTarget !== canonicalRoot && !canonicalTarget.startsWith(`${canonicalRoot}${sep}`)) {
    throw new Error("Path escapes the authorized workspace");
  }
  if (!SAFE_TEXT_EXTENSIONS.has(extname(canonicalTarget).toLowerCase())) {
    throw new Error("File type is not allowed");
  }
  const stat = await lstat(canonicalTarget);
  if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error("File is too large or not regular");
  const content = await readFile(canonicalTarget, "utf8");
  return {
    relativePath: relative(canonicalRoot, canonicalTarget),
    truncated: content.length > maxChars,
    content: content.slice(0, maxChars),
  };
}

function startOfToday(): Date {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  return date;
}

function numberArg(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.floor(value)))
    : fallback;
}
