import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { formatCursorSettingSources, parseCursorSettingSources } from "./cursor-sources.js";
import { normalizeWorkspacePath, pathsOverlap, pickDirectory, scanGitRepos } from "./paths.js";

const roleTextFields = [
  ["chatModel", "chat_model"],
  ["chatRules", "chat_rules"],
  ["splitModel", "split_model"],
  ["splitRules", "split_rules"],
  ["planModel", "plan_model"],
  ["planRules", "plan_rules"],
  ["developModel", "develop_model"],
  ["developRules", "develop_rules"],
  ["reviewModel", "review_model"],
  ["reviewRules", "review_rules"],
  ["qaModel", "qa_model"],
  ["qaRules", "qa_rules"],
  ["devopsModel", "devops_model"],
  ["devopsRules", "devops_rules"],
] as const;

type RoleBodyKey = (typeof roleTextFields)[number][0];
type RoleColumn = (typeof roleTextFields)[number][1];

type WorkspaceRow = {
  id: string;
  name: string;
  path: string;
  repos_json: string;
  archived: number;
  cursor_setting_sources?: string | null;
  created_at: number;
  updated_at: number;
} & Partial<Record<RoleColumn, string | null>>;

export function registerWorkspaces(
  app: FastifyInstance,
  db: DatabaseSync,
  options?: {
    pickDirectory?: (initialPath?: string) => Promise<string | null>;
    workspaceRoots?: string[];
  },
): void {
  app.get("/api/workspaces", async () => {
    return db
      .prepare("SELECT * FROM workspaces ORDER BY created_at")
      .all()
      .map((row) => toDto(row as WorkspaceRow));
  });

  app.post("/api/workspaces", async (request, reply) => {
    const body = request.body as { name?: string; path?: string };
    if (!body?.name?.trim() || !body.path?.trim()) {
      return reply.code(400).send({ error: "invalid", message: "名称和路径都必填" });
    }
    const normalized = normalizeWorkspacePath(body.path);
    if (!normalized.ok) return reply.code(400).send({ error: "invalid", message: normalized.message });
    const overlap = existingPaths(db).find((path) => pathsOverlap(path, normalized.path));
    if (overlap) return reply.code(409).send({ error: "overlap", message: "路径与已有 workspace 重叠" });
    const now = Date.now();
    const id = randomUUID();
    const repos = scanGitRepos(normalized.path);
    db.prepare(
      `INSERT INTO workspaces (id, name, path, repos_json, archived, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
    ).run(id, body.name.trim(), normalized.path, JSON.stringify(repos), now, now);
    return reply.code(201).send(load(db, id));
  });

  app.patch("/api/workspaces/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const current = row(db, id);
    if (!current) return reply.code(404).send({ error: "not_found", message: "workspace 不存在" });
    const body = request.body as {
      name?: string;
      path?: string;
      cursorSettingSources?: unknown;
    } & Partial<Record<RoleBodyKey, unknown>>;
    let name = current.name;
    let path = current.path;
    let repos = current.repos_json;
    let settingSources = current.cursor_setting_sources ?? "";
    if (body.name?.trim()) name = body.name.trim();
    if (body.path?.trim()) {
      if (referenceCount(db, id) > 0) {
        return reply.code(409).send({ error: "referenced", message: "已被引用，不能修改路径" });
      }
      const normalized = normalizeWorkspacePath(body.path);
      if (!normalized.ok) return reply.code(400).send({ error: "invalid", message: normalized.message });
      const overlap = existingPaths(db, id).find((item) => pathsOverlap(item, normalized.path));
      if (overlap) return reply.code(409).send({ error: "overlap", message: "路径与已有 workspace 重叠" });
      path = normalized.path;
      repos = JSON.stringify(scanGitRepos(path));
    }
    const roles = roleTextFields.map(([key, column]) => {
      const incoming = body[key];
      return typeof incoming === "string" ? incoming.trim() : (current[column] ?? "");
    });
    if (body.cursorSettingSources !== undefined) {
      const parsed = formatCursorSettingSources(body.cursorSettingSources);
      if (!parsed.ok) return reply.code(400).send({ error: "invalid", message: parsed.message });
      settingSources = parsed.stored;
    }
    const assignments = roleTextFields.map(([, column]) => `${column} = ?`).join(", ");
    db.prepare(
      `UPDATE workspaces SET name = ?, path = ?, repos_json = ?, ${assignments}, cursor_setting_sources = ?, updated_at = ? WHERE id = ?`,
    ).run(name, path, repos, ...roles, settingSources, Date.now(), id);
    return load(db, id);
  });

  app.delete("/api/workspaces/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!row(db, id)) return reply.code(404).send({ error: "not_found", message: "workspace 不存在" });
    if (referenceCount(db, id) > 0) {
      return reply.code(409).send({ error: "referenced", message: "已被引用，只能归档" });
    }
    db.prepare("DELETE FROM workspaces WHERE id = ?").run(id);
    return reply.code(204).send();
  });

  app.post("/api/workspaces/:id/archive", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!row(db, id)) return reply.code(404).send({ error: "not_found", message: "workspace 不存在" });
    if (runningCount(db, id) > 0) {
      return reply.code(409).send({ error: "busy", message: "有运行中的任务，不能归档" });
    }
    db.prepare("UPDATE workspaces SET archived = 1, updated_at = ? WHERE id = ?").run(Date.now(), id);
    return load(db, id);
  });

  app.post("/api/workspaces/:id/scan", async (request, reply) => {
    const { id } = request.params as { id: string };
    const current = row(db, id);
    if (!current) return reply.code(404).send({ error: "not_found", message: "workspace 不存在" });
    const repos = JSON.stringify(scanGitRepos(current.path));
    db.prepare("UPDATE workspaces SET repos_json = ?, updated_at = ? WHERE id = ?").run(repos, Date.now(), id);
    return load(db, id);
  });

  app.get("/api/workspaces/roots", async () => {
    return { roots: availableRoots(options?.workspaceRoots ?? []) };
  });

  app.post("/api/workspaces/browse", async (request, reply) => {
    const body = (request.body ?? {}) as { root?: unknown };
    const roots = availableRoots(options?.workspaceRoots ?? []);
    let initial: string | undefined;
    if (typeof body.root === "string" && body.root.trim()) {
      const normalized = normalizeWorkspacePath(body.root);
      const match = normalized.ok ? roots.find((root) => samePath(root, normalized.path)) : undefined;
      if (!match) return reply.code(400).send({ error: "invalid", message: "不是已配置的 workspace root" });
      initial = match;
    } else if (roots.length === 1) {
      initial = roots[0];
    }
    try {
      const picked = await (options?.pickDirectory ?? pickDirectory)(initial);
      if (!picked) return { path: null };
      const normalized = normalizeWorkspacePath(picked);
      if (!normalized.ok) return reply.code(400).send({ error: "invalid", message: normalized.message });
      return { path: normalized.path };
    } catch (error) {
      return reply.code(500).send({ error: "browse_failed", message: (error as Error).message });
    }
  });

  app.post("/api/sessions", async (request, reply) => {
    const body = request.body as { provider?: string; workspaceId?: string; title?: string };
    if (body.provider !== "cursor" && body.provider !== "opencode") {
      return reply.code(400).send({ error: "invalid", message: "provider 必须是 cursor 或 opencode" });
    }
    const workspace = body.workspaceId ? row(db, body.workspaceId) : undefined;
    if (!workspace) return reply.code(404).send({ error: "not_found", message: "workspace 不存在" });
    if (workspace.archived) return reply.code(409).send({ error: "archived", message: "已归档的 workspace 不能新建聊天" });
    const id = randomUUID();
    db.prepare(
      "INSERT INTO chat_sessions (id, provider, workspace_id, title, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(id, body.provider, workspace.id, body.title ?? null, Date.now());
    return reply.code(201).send({
      id,
      provider: body.provider,
      workspaceId: workspace.id,
      title: body.title ?? null,
    });
  });
}

function availableRoots(roots: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const root of roots) {
    const normalized = normalizeWorkspacePath(root);
    if (!normalized.ok) continue;
    const key = foldPath(normalized.path);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(normalized.path);
  }
  return result;
}

function samePath(left: string, right: string): boolean {
  return foldPath(left) === foldPath(right);
}

function foldPath(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function existingPaths(db: DatabaseSync, exceptId?: string): string[] {
  const rows = db.prepare("SELECT id, path FROM workspaces").all() as { id: string; path: string }[];
  return rows.filter((item) => item.id !== exceptId).map((item) => item.path);
}

function referenceCount(db: DatabaseSync, id: string): number {
  const row = db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM chat_sessions WHERE workspace_id = ?)
            + (SELECT COUNT(*) FROM requirements WHERE workspace_id = ?)
            + (SELECT COUNT(*) FROM split_tasks WHERE workspace_id = ?) AS n`,
    )
    .get(id, id, id) as { n: number };
  return Number(row.n);
}

export function runningCount(db: DatabaseSync, id: string): number {
  const row = db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM runs WHERE workspace_id = ? AND status = 'running')
            + (SELECT COUNT(*) FROM requirements WHERE workspace_id = ? AND status IN ('pending', 'running', 'waiting_input'))
            + (SELECT COUNT(*) FROM split_tasks WHERE workspace_id = ? AND status = 'running') AS n`,
    )
    .get(id, id, id) as { n: number };
  return Number(row.n);
}

function row(db: DatabaseSync, id: string): WorkspaceRow | undefined {
  return db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as WorkspaceRow | undefined;
}

function load(db: DatabaseSync, id: string) {
  return toDto(row(db, id)!);
}

function toDto(row: WorkspaceRow) {
  return {
    id: row.id,
    name: row.name,
    path: row.path,
    repos: JSON.parse(row.repos_json) as string[],
    archived: row.archived === 1,
    ...Object.fromEntries(roleTextFields.map(([key, column]) => [key, row[column] ?? ""])),
    cursorSettingSources: parseCursorSettingSources(row.cursor_setting_sources),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
