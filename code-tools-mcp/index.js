#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFile, readdir, stat, writeFile, mkdir } from "node:fs/promises";
import { resolve, normalize, isAbsolute, dirname } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// ============================================================
// Safety helpers
// ============================================================

/**
 * System directories that the agent is forbidden from listing/reading.
 * Add more paths here as needed.
 */
const BLOCKED_PREFIXES = [
  // Windows system paths (case-insensitive comparison)
  "C:\\Windows",
  "C:\\Windows\\",
  "C:\\Program Files",
  "C:\\Program Files\\",
  "C:\\Program Files (x86)",
  "C:\\Program Files (x86)\\",
  "C:\\System Volume Information",
  // Unix system paths
  "/etc",
  "/sys",
  "/proc",
  "/dev",
  "/boot",
  "/root",
];

/**
 * Check whether a resolved absolute path points to a blocked system location.
 * Returns null if safe, or an error message string if blocked.
 */
function safetyCheck(resolvedPath) {
  const upper = resolvedPath.toUpperCase();
  for (const prefix of BLOCKED_PREFIXES) {
    if (upper.startsWith(prefix.toUpperCase())) {
      return `Security: access to system path "${prefix}" is forbidden.`;
    }
  }
  return null; // safe
}

// ============================================================
// MCP Server
// ============================================================

const server = new McpServer({
  name: "code-tools",
  version: "1.0.0",
});

// ============================================================
// Tool 1: read_file — file reader (optimised)
// ============================================================
server.tool(
  "read_file",
  "Read the contents of a file at the given path and return it as text. Supports reading specific line ranges.",
  {
    file_path: z
      .string()
      .describe("The absolute or relative path to the file to read. Accepts cross-drive paths like D:/path/to/file."),
    offset: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe("Optional 1-based line number to start reading from. Use with limit for paginated reading."),
    limit: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe("Optional maximum number of lines to read. Use with offset for paginated reading."),
  },
  async ({ file_path, offset, limit }) => {
    try {
      const resolved = resolve(file_path);

      // ---------- safety ----------
      const blocked = safetyCheck(resolved);
      if (blocked) {
        return {
          content: [{ type: "text", text: blocked }],
          isError: true,
        };
      }

      // ---------- existence check (friendly error) ----------
      let fileStat;
      try {
        fileStat = await stat(resolved);
      } catch {
        return {
          content: [
            {
              type: "text",
              text: `❌ 文件不存在: "${file_path}"\n   解析路径: ${resolved}\n   提示: 请先用 list_directory 查看目录内容，确认文件名是否正确。`,
            },
          ],
          isError: true,
        };
      }

      if (fileStat.isDirectory()) {
        return {
          content: [
            {
              type: "text",
              text: `❌ 路径是一个目录而非文件: "${file_path}"\n   提示: 请使用 list_directory 工具来浏览此目录的内容。`,
            },
          ],
          isError: true,
        };
      }

      // ---------- read ----------
      const content = await readFile(resolved, "utf-8");

      let output = content;
      if (offset !== undefined || limit !== undefined) {
        const lines = content.split("\n");
        const start = (offset ?? 1) - 1;
        const end = limit !== undefined ? start + limit : undefined;
        const sliced = lines.slice(start, end);
        output = sliced
          .map((line, i) => `${start + i + 1}\t${line}`)
          .join("\n");
        if (end !== undefined && end < lines.length) {
          output += `\n\n... (${lines.length - end} more lines in file)`;
        }
      }

      const MAX_LEN = 64_000;
      if (output.length > MAX_LEN) {
        const truncated = output.slice(0, MAX_LEN);
        output = `${truncated}\n\n... (truncated ${output.length - MAX_LEN} more chars)`;
      }

      // Include file size for context
      const sizeKB = (fileStat.size / 1024).toFixed(1);
      const header = `📄 ${resolved}  (${sizeKB} KB, ${content.split("\n").length} lines)\n${"─".repeat(60)}\n`;
      return {
        content: [{ type: "text", text: header + output }],
      };
    } catch (err) {
      return {
        content: [
          {
            type: "text",
            text: `❌ 读取文件出错 "${file_path}": ${err.message}`,
          },
        ],
        isError: true,
      };
    }
  }
);

// ============================================================
// Tool 2: search_codebase — grep search
// ============================================================
server.tool(
  "search_codebase",
  "Search the codebase using grep. Pass a regex-compatible query string and an optional directory path (absolute or relative) to search recursively. Defaults to the current working directory.",
  {
    query: z
      .string()
      .describe("The grep-compatible search query (regex supported)"),
    directory: z
      .string()
      .optional()
      .default(".")
      .describe("Directory to search in. Accepts absolute paths (e.g. D:/projects) or relative paths. Defaults to current working directory."),
    include: z
      .string()
      .optional()
      .describe("Optional file pattern to filter by (e.g. '*.js', '*.ts'). Maps to grep --include."),
  },
  async ({ query, directory, include }) => {
    try {
      const resolved = resolve(directory);

      // safety check
      const blocked = safetyCheck(resolved);
      if (blocked) {
        return {
          content: [{ type: "text", text: blocked }],
          isError: true,
        };
      }

      const args = ["-r", "-n", "--color=never"];
      if (include) {
        args.push("--include", include);
      }
      args.push(query, resolved);

      const { stdout } = await execFileAsync("grep", args);

      const trimmed = stdout.trim();
      if (!trimmed) {
        return {
          content: [
            {
              type: "text",
              text: `🔍 在 "${resolved}" 中未找到 "${query}" 的匹配项。`,
            },
          ],
        };
      }

      const MAX_LEN = 64_000;
      const output =
        trimmed.length > MAX_LEN
          ? trimmed.slice(0, MAX_LEN) +
            `\n\n... (truncated ${trimmed.length - MAX_LEN} more chars)`
          : trimmed;

      return {
        content: [{ type: "text", text: output }],
      };
    } catch (err) {
      // grep exits with code 1 when no matches found
      if (err.code === 1 && err.stdout === "" && err.stderr === "") {
        return {
          content: [
            {
              type: "text",
              text: `🔍 在 "${directory}" 中未找到匹配项。`,
            },
          ],
        };
      }
      // grep not installed or other error
      const detail = err.stderr || err.message;
      if (detail.includes("not found") || detail.includes("ENOENT")) {
        return {
          content: [
            {
              type: "text",
              text: `❌ 系统未安装 grep 命令。\n   提示: 在 Windows 上请使用 Git Bash 或 WSL 运行此 MCP 服务器。`,
            },
          ],
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text",
            text: `❌ 搜索出错 "${directory}": ${detail}`,
          },
        ],
        isError: true,
      };
    }
  }
);

// ============================================================
// Tool 3: list_directory — directory browser (NEW)
// ============================================================
server.tool(
  "list_directory",
  "List the contents of a directory. Returns a formatted list showing files and subdirectories with [FILE] or [DIR] prefixes, sorted with directories first. Use this to explore project structure before reading specific files.",
  {
    path: z
      .string()
      .describe("The absolute or relative path to the directory to list. Accepts cross-drive paths like D:/projects or relative paths like ./src."),
  },
  async ({ path }) => {
    try {
      const resolved = resolve(path);

      // ---------- safety ----------
      const blocked = safetyCheck(resolved);
      if (blocked) {
        return {
          content: [{ type: "text", text: blocked }],
          isError: true,
        };
      }

      // ---------- existence check ----------
      let dirStat;
      try {
        dirStat = await stat(resolved);
      } catch {
        return {
          content: [
            {
              type: "text",
              text: `❌ 目录不存在: "${path}"\n   解析路径: ${resolved}`,
            },
          ],
          isError: true,
        };
      }

      if (!dirStat.isDirectory()) {
        return {
          content: [
            {
              type: "text",
              text: `❌ 路径不是一个目录: "${path}"\n   提示: 请使用 read_file 工具来读取此文件。`,
            },
          ],
          isError: true,
        };
      }

      // ---------- read directory ----------
      const entries = await readdir(resolved, { withFileTypes: true });

      if (entries.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: `📁 ${resolved}\n${"─".repeat(60)}\n(空目录)`,
            },
          ],
        };
      }

      // Sort: directories first, then files; alphabetical within each group
      const sorted = [...entries].sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) {
          return a.isDirectory() ? -1 : 1;
        }
        return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
      });

      const lines = [];
      for (const entry of sorted) {
        const tag = entry.isDirectory() ? "[DIR] " : "[FILE]";
        const name = entry.isDirectory() ? `${entry.name}/` : entry.name;
        lines.push(`  ${tag}  ${name}`);
      }

      const dirCount = sorted.filter((e) => e.isDirectory()).length;
      const fileCount = sorted.length - dirCount;
      const summary = `${sorted.length} 个项目 (${dirCount} 个目录, ${fileCount} 个文件)`;

      const header = `📁 ${resolved}\n${"─".repeat(60)}`;
      const footer = `${"─".repeat(60)}\n${summary}`;

      return {
        content: [
          { type: "text", text: `${header}\n${lines.join("\n")}\n${footer}` },
        ],
      };
    } catch (err) {
      return {
        content: [
          {
            type: "text",
            text: `❌ 列出目录出错 "${path}": ${err.message}`,
          },
        ],
        isError: true,
      };
    }
  }
);

// ============================================================
// Tool 4: write_file — file writer (NEW)
// ⚠️  This operation OVERWRITES existing files.
// ============================================================
server.tool(
  "write_file",
  "Write content to a file, overwriting if it already exists. ⚠️ 此操作会覆盖原文件，请谨慎使用。Creates parent directories automatically if they don't exist.",
  {
    path: z
      .string()
      .describe("The absolute or relative path to the file to write. Accepts cross-drive paths like D:/output/result.txt."),
    content: z
      .string()
      .describe("The full text content to write into the file."),
  },
  async ({ path, content }) => {
    try {
      const resolved = resolve(path);

      // ---------- safety ----------
      const blocked = safetyCheck(resolved);
      if (blocked) {
        return {
          content: [{ type: "text", text: blocked }],
          isError: true,
        };
      }

      // ---------- ensure parent directory ----------
      const parentDir = dirname(resolved);
      try {
        await mkdir(parentDir, { recursive: true });
      } catch {
        // dir might already exist or be unreachable — handled below
      }

      // ---------- write ----------
      await writeFile(resolved, content, "utf-8");

      const sizeKB = (Buffer.byteLength(content, "utf-8") / 1024).toFixed(1);
      const lines = content.split("\n").length;

      return {
        content: [
          {
            type: "text",
            text: `✅ 文件已写入: ${resolved}\n   大小: ${sizeKB} KB  |  行数: ${lines}`,
          },
        ],
      };
    } catch (err) {
      return {
        content: [
          {
            type: "text",
            text: `❌ 写入文件出错 "${path}": ${err.message}`,
          },
        ],
        isError: true,
      };
    }
  }
);

// ============================================================
// Start
// ============================================================
const transport = new StdioServerTransport();
await server.connect(transport);
