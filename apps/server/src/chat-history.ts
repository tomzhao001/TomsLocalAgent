import type { DatabaseSync } from "node:sqlite";
import { logFile, readLog } from "./logs.js";

export const chatRecallChars = 12000;

export function chatTranscript(
  db: DatabaseSync,
  logDir: string,
  sessionId: string,
  options: { excludeRunId?: string; maxChars?: number } = {},
): string {
  const runs = db
    .prepare("SELECT id, prompt FROM runs WHERE session_id = ? ORDER BY created_at")
    .all(sessionId) as { id: string; prompt: string | null }[];
  const rounds: string[] = [];
  for (const run of runs) {
    if (run.id === options.excludeRunId) continue;
    const lines: string[] = [];
    if (run.prompt) lines.push(`用户：${run.prompt}`);
    const text = assistantText(logFile(logDir, sessionId, run.id));
    if (text) lines.push(`助手：${text}`);
    if (lines.length) rounds.push(lines.join("\n\n"));
  }
  return trimRounds(rounds, options.maxChars);
}

export function stepTranscript(
  db: DatabaseSync,
  logDir: string,
  requirementId: string,
  options: { excludeRunId?: string; maxChars?: number } = {},
): string {
  const runs = db
    .prepare("SELECT id, step, user_input FROM step_runs WHERE requirement_id = ? ORDER BY started_at, rowid")
    .all(requirementId) as { id: string; step: string; user_input: string | null }[];
  const rounds: string[] = [];
  for (const run of runs) {
    if (run.id === options.excludeRunId) continue;
    const lines = [`步骤：${run.step}`];
    if (run.user_input) lines.push(`调度说明：${run.user_input}`);
    const text = assistantText(`${logDir}/requirements/${requirementId}/${run.id}.ndjson`);
    if (text) lines.push(`助手：${text}`);
    rounds.push(lines.join("\n\n"));
  }
  return trimRounds(rounds, options.maxChars);
}

function assistantText(file: string): string {
  const { events } = readLog(file, 0);
  return events
    .filter((event): event is { type: "text"; text: string } => event.type === "text")
    .map((event) => event.text)
    .join("");
}

function trimRounds(rounds: string[], max: number | undefined): string {
  if (!max) return rounds.join("\n\n");
  const kept: string[] = [];
  let size = 0;
  for (let index = rounds.length - 1; index >= 0; index -= 1) {
    const round = rounds[index]!;
    const next = size + round.length + (kept.length ? 2 : 0);
    if (next > max && kept.length) break;
    kept.unshift(round);
    size = next;
  }
  const text = kept.join("\n\n");
  return text.length > max ? text.slice(-max) : text;
}
