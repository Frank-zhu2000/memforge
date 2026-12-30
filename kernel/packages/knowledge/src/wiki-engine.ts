import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * Local deterministic LLM-Wiki / ADR / SOP Markdown search & reader engine.
 * Enforces path containment and skips secret/dotenv files.
 */

interface WikiPage {
  readonly id: string;
  readonly title: string;
  readonly relPath: string;
  readonly content: string;
}

function walkMarkdownFiles(root: string, maxFiles: number): string[] {
  const out: string[] = [];
  const stack: string[] = [path.resolve(root)];
  const skip = new Set(["node_modules", ".venv", ".git", "dist", "data"]);

  while (stack.length > 0 && out.length < maxFiles) {
    const dir = stack.pop()!;
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".env")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) stack.push(full);
      } else if (entry.name.toLowerCase().endsWith(".md")) {
        out.push(full);
        if (out.length >= maxFiles) break;
      }
    }
  }
  return out;
}

export class LocalWikiEngine {
  private readonly docsRoot: string;
  private readonly maxFiles: number;
  private pages: WikiPage[] = [];
  private indexed = false;

  constructor(opts: { docsRoot: string; maxFiles?: number }) {
    this.docsRoot = path.resolve(opts.docsRoot);
    this.maxFiles = opts.maxFiles ?? 200;
  }

  ensureIndexed(): void {
    if (this.indexed) return;
    const files = walkMarkdownFiles(this.docsRoot, this.maxFiles);
    this.pages = files.map((abs) => {
      const relPath = path.relative(this.docsRoot, abs).replace(/\\/g, "/");
      const content = readFileSync(abs, "utf8");
      const heading = /^#\s+(.+)$/m.exec(content)?.[1]?.trim() ?? path.basename(relPath, ".md");
      return { id: relPath, title: heading, relPath, content };
    });
    this.indexed = true;
  }

  execute(args: Record<string, unknown>): Record<string, unknown> {
    this.ensureIndexed();
    const action = typeof args.action === "string" ? args.action : "search";
    const limit = typeof args.limit === "number" ? Math.min(30, Math.max(1, args.limit)) : 10;

    if (action === "get_info") {
      return { engine: "wiki", pages_count: this.pages.length };
    }

    if (action === "list_pages") {
      return {
        engine: "wiki",
        pages: this.pages.slice(0, limit).map((p) => ({ id: p.id, title: p.title, path: p.relPath })),
      };
    }

    if (action === "read_page") {
      const ref = typeof args.ref === "string" ? args.ref.trim() : "";
      const found = this.pages.find((p) => p.id === ref || p.relPath === ref);
      if (!found) return { engine: "wiki", found: false, ref };
      return { engine: "wiki", found: true, page: found };
    }

    // Default: search
    const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
    const tokens = query.split(/\s+/).filter(Boolean);
    const scored = this.pages
      .map((p) => {
        const hay = `${p.title}\n${p.content}`.toLowerCase();
        let score = 0;
        for (const t of tokens) {
          if (hay.includes(t)) score += 1;
        }
        return { page: p, score };
      })
      .filter((x) => tokens.length === 0 || x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    return {
      engine: "wiki",
      query,
      hits: scored.map(({ page, score }) => ({
        id: page.id,
        title: page.title,
        path: page.relPath,
        score,
        excerpt: page.content.slice(0, 320),
      })),
    };
  }
}
