import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * Local deterministic CodeGraph engine (TypeScript & Python symbol/caller/impact indexer).
 * Excludes `.env*`, secrets, `node_modules`, `.venv`, and `dist` strictly.
 */

export interface CodeSymbolNode {
  readonly name: string;
  readonly kind: "function" | "class" | "interface" | "type";
  readonly filePath: string;
  readonly line: number;
  readonly snippet: string;
}

const IGNORED_DIRS = new Set([
  "node_modules",
  ".venv",
  "venv",
  ".git",
  "dist",
  "build",
  "__pycache__",
  ".pytest_cache",
  "data",
]);

const CODE_EXTS = new Set([".ts", ".tsx", ".js", ".mjs", ".py"]);

const SYMBOL_PATTERNS: ReadonlyArray<{ kind: CodeSymbolNode["kind"]; re: RegExp }> = [
  { kind: "class", re: /^(?:export\s+)?class\s+([A-Za-z_][A-Za-z0-9_]*)/ },
  { kind: "interface", re: /^(?:export\s+)?interface\s+([A-Za-z_][A-Za-z0-9_]*)/ },
  { kind: "type", re: /^(?:export\s+)?type\s+([A-Za-z_][A-Za-z0-9_]*)\s*=/ },
  { kind: "function", re: /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_][A-Za-z0-9_]*)/ },
  { kind: "function", re: /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/ },
];

function walkCodeFiles(root: string, maxFiles: number): string[] {
  const out: string[] = [];
  const stack: string[] = [path.resolve(root)];

  while (stack.length > 0 && out.length < maxFiles) {
    const dir = stack.pop()!;
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".env")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) stack.push(full);
      } else if (CODE_EXTS.has(path.extname(entry.name).toLowerCase())) {
        out.push(full);
        if (out.length >= maxFiles) break;
      }
    }
  }
  return out;
}

export class LocalCodeGraphEngine {
  private readonly rootDir: string;
  private symbols: CodeSymbolNode[] = [];
  private fileTexts = new Map<string, string>();
  private indexed = false;

  constructor(opts: { rootDir: string; maxFiles?: number }) {
    this.rootDir = path.resolve(opts.rootDir);
    this.maxFiles = opts.maxFiles ?? 400;
  }

  private readonly maxFiles: number;

  ensureIndexed(): void {
    if (this.indexed) return;
    const files = walkCodeFiles(this.rootDir, this.maxFiles);
    const nodes: CodeSymbolNode[] = [];

    for (const absPath of files) {
      const rel = path.relative(this.rootDir, absPath).replace(/\\/g, "/");
      const text = readFileSync(absPath, "utf8");
      this.fileTexts.set(rel, text);
      const lines = text.split(/\r?\n/);

      for (let i = 0; i < lines.length; i += 1) {
        const trimmed = lines[i]!.trim();
        for (const { kind, re } of SYMBOL_PATTERNS) {
          const m = re.exec(trimmed);
          if (m && m[1]) {
            nodes.push({
              name: m[1],
              kind,
              filePath: rel,
              line: i + 1,
              snippet: lines.slice(i, Math.min(lines.length, i + 6)).join("\n"),
            });
            break;
          }
        }
      }
    }

    this.symbols = nodes;
    this.indexed = true;
  }

  execute(args: Record<string, unknown>): Record<string, unknown> {
    this.ensureIndexed();
    const action = typeof args.action === "string" ? args.action : "explore";
    const query = typeof args.query === "string" ? args.query.trim() : "";
    const symbol = typeof args.symbol === "string" ? args.symbol.trim() : query;
    const limit = typeof args.limit === "number" ? Math.min(50, Math.max(1, args.limit)) : 12;

    if (action === "get_info") {
      return {
        engine: "codegraph",
        files_indexed: this.fileTexts.size,
        symbols_indexed: this.symbols.length,
      };
    }

    if (action === "callers" || action === "impact") {
      if (!symbol) return { engine: "codegraph", action, symbol, matches: [] };
      const callRe = new RegExp(`(?<![A-Za-z0-9_])${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_])`);
      const callers: Array<{ filePath: string; line: number; text: string }> = [];
      for (const [rel, text] of this.fileTexts.entries()) {
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
          if (callRe.test(lines[i]!)) {
            callers.push({ filePath: rel, line: i + 1, text: lines[i]!.trim().slice(0, 180) });
            if (callers.length >= limit) break;
          }
        }
        if (callers.length >= limit) break;
      }
      return {
        engine: "codegraph",
        action,
        symbol,
        affected_files: [...new Set(callers.map((c) => c.filePath))],
        references: callers,
      };
    }

    // Default: search / explore
    const needle = (query || symbol).toLowerCase();
    const tokens = needle.split(/\s+/).filter(Boolean);
    const matched = this.symbols
      .filter((s) => {
        if (tokens.length === 0) return true;
        const hay = `${s.name} ${s.filePath} ${s.kind}`.toLowerCase();
        return tokens.some((t) => hay.includes(t));
      })
      .slice(0, limit);

    return {
      engine: "codegraph",
      action,
      query: needle,
      count: matched.length,
      symbols: matched.map((s) =>
        action === "search"
          ? { name: s.name, kind: s.kind, filePath: s.filePath, line: s.line }
          : s,
      ),
    };
  }
}
