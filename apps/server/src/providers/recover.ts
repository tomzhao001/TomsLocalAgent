export class AgentUnrecoverable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentUnrecoverable";
  }
}

export type AgentRecovery = "continued" | "stopped" | "fresh";

const cannotStop = "未结束的运行无法停止";

export function recallPrompt(history: string, prompt: string): string {
  return `下面是这条聊天之前的对话记录，原会话已无法恢复，仅供参考：\n\n${history}\n\n---\n\n本次问题：\n${prompt}`;
}

export function freshSessionNotice(reason: string): string {
  return `原会话加载失败（${reason}），已用最近的聊天记录开启新会话`;
}

export const stoppedSessionNotice = "原会话有未结束的运行，已停止后继续";

export function isBusyAgent(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  const name = error instanceof Error ? error.name : "";
  return name === "AgentBusyError" || message.includes("already has active run") || message.includes("仍在运行") || message.includes("already running");
}

export function isGoneAgent(error: unknown): boolean {
  if (error instanceof AgentUnrecoverable) return true;
  const message = error instanceof Error ? error.message : "";
  const name = error instanceof Error ? error.name : "";
  return name === "AgentNotFoundError" || /Agent .+ not found/.test(message);
}

export async function continueAgent<T, R>(options: {
  hasAgent: boolean;
  resume: () => Promise<T>;
  stop: (agent: T) => Promise<boolean>;
  send: (agent: T) => Promise<R>;
  fresh: () => Promise<T>;
  onFresh?: (reason: string) => void;
  onStopped?: () => void;
}): Promise<{ agent: T; recovery: AgentRecovery; reason?: string; result: R }> {
  if (!options.hasAgent) {
    const agent = await options.fresh();
    return { agent, recovery: "continued", result: await options.send(agent) };
  }
  let agent: T;
  try {
    agent = await options.resume();
  } catch (error) {
    if (!isGoneAgent(error)) throw error;
    return replace(options, error instanceof Error && error.message ? error.message : "未知错误");
  }
  try {
    return { agent, recovery: "continued", result: await options.send(agent) };
  } catch (error) {
    if (!isBusyAgent(error)) throw error;
    if (await stopSafely(options.stop, agent)) {
      options.onStopped?.();
      try {
        return { agent, recovery: "stopped", result: await options.send(agent) };
      } catch (again) {
        if (!isBusyAgent(again) && !isGoneAgent(again)) throw again;
      }
    }
    return replace(options, cannotStop);
  }
}

async function replace<T, R>(
  options: {
    fresh: () => Promise<T>;
    send: (agent: T) => Promise<R>;
    onFresh?: (reason: string) => void;
  },
  reason: string,
): Promise<{ agent: T; recovery: "fresh"; reason: string; result: R }> {
  options.onFresh?.(reason);
  const agent = await options.fresh();
  return { agent, recovery: "fresh", reason, result: await options.send(agent) };
}

async function stopSafely<T>(stop: (agent: T) => Promise<boolean>, agent: T): Promise<boolean> {
  try {
    return await stop(agent);
  } catch {
    return false;
  }
}
