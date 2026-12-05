import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { chatRecallChars, chatTranscript, stepTranscript } from "../src/chat-history.js";
import { openDatabase } from "../src/db.js";
import { appendLog, logFile } from "../src/logs.js";
import { stepLogFile } from "../src/workflows/_framework/dispatcher.js";

describe("聊天记录", () => {
  let dir: string;
  let db: DatabaseSync | undefined;

  afterEach(async () => {
    db?.close();
    db = undefined;
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  async function seed() {
    dir = await mkdtemp(join(tmpdir(), "gw-history-"));
    const logDir = join(dir, "logs");
    db = openDatabase(join(dir, "gateway.db"));
    const insert = db.prepare("INSERT INTO runs (id, workspace_id, session_id, status, prompt, created_at) VALUES (?, 'w', 's', 'finished', ?, ?)");
    insert.run("r1", "一", 1);
    insert.run("r2", "二", 2);
    insert.run("r3", "三", 3);
    appendLog(logFile(logDir, "s", "r1"), { type: "text", text: "答" });
    appendLog(logFile(logDir, "s", "r1"), { type: "tool-start", callId: "c1", name: "read" });
    appendLog(logFile(logDir, "s", "r1"), { type: "text", text: "一" });
    appendLog(logFile(logDir, "s", "r2"), { type: "text", text: "答二" });
    return { db, logDir };
  }

  it("按轮次拼出问答，只取正文", async () => {
    const { db, logDir } = await seed();
    expect(chatTranscript(db, logDir, "s")).toBe("用户：一\n\n助手：答一\n\n用户：二\n\n助手：答二\n\n用户：三");
  });

  it("跳过当前这一轮", async () => {
    const { db, logDir } = await seed();
    expect(chatTranscript(db, logDir, "s", { excludeRunId: "r3" })).toBe("用户：一\n\n助手：答一\n\n用户：二\n\n助手：答二");
  });

  it("超长时从最旧的轮次开始丢，单轮仍超长就截掉开头", async () => {
    const { db, logDir } = await seed();
    expect(chatTranscript(db, logDir, "s", { excludeRunId: "r3", maxChars: 11 })).toBe("用户：二\n\n助手：答二");
    expect(chatTranscript(db, logDir, "s", { excludeRunId: "r3", maxChars: 5 })).toBe("助手：答二");
  });

  it("步骤记录保留说明和正文，跳过当前轮，超长丢掉更早的轮次", async () => {
    dir = await mkdtemp(join(tmpdir(), "gw-history-"));
    const logDir = join(dir, "logs");
    db = openDatabase(join(dir, "gateway.db"));
    db.prepare("INSERT INTO workspaces (id, name, path, created_at, updated_at) VALUES ('w', 'n', 'p', 1, 1)").run();
    db.prepare(
      "INSERT INTO requirements (id, workspace_id, seq, card_json, status, created_at, updated_at) VALUES ('req', 'w', 1, '{}', 'running', 1, 1)",
    ).run();
    const insert = db.prepare(
      "INSERT INTO step_runs (id, requirement_id, step, attempt, status, consumed, user_input, started_at) VALUES (?, 'req', ?, 1, 'finished', 1, ?, ?)",
    );
    insert.run("old", "plan", "很久以前", 1);
    insert.run("plan", "plan", "先写测试", 2);
    insert.run("current", "develop", "当前说明", 3);
    appendLog(stepLogFile(logDir, "req", "old"), { type: "text", text: "旧".repeat(chatRecallChars) });
    appendLog(stepLogFile(logDir, "req", "plan"), { type: "text", text: "计划正文" });
    appendLog(stepLogFile(logDir, "req", "current"), { type: "text", text: "当前正文" });
    const text = stepTranscript(db, logDir, "req", { excludeRunId: "current", maxChars: chatRecallChars });
    expect(text).toContain("步骤：plan");
    expect(text).toContain("调度说明：先写测试");
    expect(text).toContain("助手：计划正文");
    expect(text).not.toContain("当前说明");
    expect(text).not.toContain("当前正文");
    expect(text).not.toContain("很久以前");
    expect(text.length).toBeLessThanOrEqual(chatRecallChars);
  });
});
