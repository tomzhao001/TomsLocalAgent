import type { GatewayEvent } from "@gateway/shared";
import type { CursorSettingSource } from "../cursor-sources.js";
import type { AgentRuntime, GatewayTool, RunContext, RunTerminal } from "../runs.js";
import { accessForChat, cursorAccess, promptWithRules, withRules, type AccessProfile, type CursorAccess } from "./access.js";
import { classifyCursorFailure, mapCursorEvent, modelSelection, type CursorStreamEvent, type ModelInfo, type ModelParam } from "./map.js";
import { continueAgent, freshSessionNotice, isBusyAgent, recallPrompt, stoppedSessionNotice } from "./recover.js";

export type CursorRun = {
  stream: () => AsyncIterable<CursorStreamEvent>;
  wait: () => Promise<{ status: "finished" | "error" | "cancelled"; error?: { message?: string } }>;
  cancel: () => Promise<void>;
};

export type CursorSendOptions = {
  model: { id: string; params?: ModelParam[] };
  mode: CursorAccess["mode"];
  customTools?: Record<string, GatewayTool>;
};

export type CursorAgent = {
  agentId: string;
  send: (prompt: string, options: CursorSendOptions) => Promise<CursorRun>;
};

export type CursorAgentOptions = {
  cwd: string;
  model: string;
  modelParams?: ModelParam[];
  access: CursorAccess;
  settingSources?: CursorSettingSource[];
};

export type CursorSdk = {
  models: ModelInfo[];
  create: (options: CursorAgentOptions) => Promise<CursorAgent>;
  resume: (agentId: string, options: CursorAgentOptions) => Promise<CursorAgent>;
  clearActiveRun: (agentId: string, options: CursorAgentOptions) => Promise<boolean>;
};

export function createCursorRuntime(sdk: CursorSdk): AgentRuntime {
  return {
    async listModels() {
      return sdk.models;
    },
    async startRun(input, emit, signal) {
      const profile = input.access ?? "chat";
      const access = profile === "chat" ? accessForChat(input.chatMode) : cursorAccess[profile];
      const options = {
        cwd: input.cwd,
        model: input.model,
        ...(input.modelParams?.length ? { modelParams: input.modelParams } : {}),
        ...(input.settingSources?.length ? { settingSources: input.settingSources } : {}),
        access,
      };
      let text = input.prompt;
      let replaced = false;
      try {
        const outcome = await continueAgent({
          hasAgent: Boolean(input.agentId),
          resume: () => sdk.resume(input.agentId!, options),
          stop: (agent) => sdk.clearActiveRun(agent.agentId, options),
          fresh: () => sdk.create(options),
          onFresh(reason) {
            replaced = true;
            const history = input.history?.() ?? "";
            if (!history) return;
            emit({ type: "notice", message: freshSessionNotice(reason) });
            text = recallPrompt(history, input.prompt);
          },
          onStopped() {
            emit({ type: "notice", message: stoppedSessionNotice });
          },
          send: (agent) => sendCursor(agent, input, emit, signal, profile, access, text),
        });
        return outcome.result;
      } catch (error) {
        if (replaced) {
          emit({ type: "error", message: error instanceof Error && error.message ? error.message : "run failed" });
          return "error";
        }
        const kind = classifyCursorFailure(error);
        emit({ type: "error", message: kind === "startup" ? `startup: ${(error as Error).message}` : "run failed" });
        return "error";
      }
    },
  };
}

async function sendCursor(
  agent: CursorAgent,
  input: RunContext,
  emit: (event: GatewayEvent) => void,
  signal: AbortSignal | undefined,
  profile: AccessProfile,
  access: CursorAccess,
  text: string,
): Promise<RunTerminal> {
  if (agent.agentId !== input.agentId) input.onAgent?.(agent.agentId);
  const prompt = profile === "chat" ? promptWithRules(access, text, input.workspaceRules) : withRules(profile, text, input.workspaceRules);
  const run = await agent.send(prompt, {
    model: modelSelection(input.model, input.modelParams),
    mode: access.mode,
    customTools: input.customTools,
  });
  const onAbort = () => void run.cancel();
  signal?.addEventListener("abort", onAbort);
  try {
    for await (const event of run.stream()) {
      for (const mapped of mapCursorEvent(event)) emit(mapped);
    }
    const result = await run.wait();
    if (result.status === "error") {
      const message = result.error?.message || "run failed";
      if (isBusyAgent(new Error(message))) throw new Error(message);
      emit({ type: "error", message });
      return "error";
    }
    const status = result.status === "cancelled" ? "cancelled" : "finished";
    emit({ type: "done", status });
    return status;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

export function trackModels(runtime: AgentRuntime, bag: string[]): AgentRuntime {
  const inner = runtime.startRun.bind(runtime);
  return {
    ...runtime,
    async startRun(input: RunContext, emit: (event: GatewayEvent) => void, signal?: AbortSignal) {
      bag.push(input.model);
      return inner(input, emit, signal);
    },
  };
}
