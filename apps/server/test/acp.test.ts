import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { GatewayEvent } from "@gateway/shared";
import { acpErrorText, acpInitializeParams, agentCandidates, createAcpRuntime, ensureKeepAuthPreload, permissionChoice, resolveCursorNode, routeCursorRuntime, withAgentNodeOptions, type AcpIncoming, type AcpLink } from "../src/providers/acp.js";
import { recallPrompt, stoppedSessionNotice } from "../src/providers/recover.js";
import { mergeTodos } from "../src/providers/plan-doc.js";
import type { AgentRuntime } from "../src/runs.js";
const session = {
  sessionId: "sess-1",
  modes: { currentModeId: "ask", availableModes: [{ id: "ask", name: "Ask" }, { id: "plan", name: "Plan" }] },
  configOptions: [{ id: "model", category: "model", currentValue: "auto" }],
};

describe("ACP 计划与权限", () => {
  it("合并待办时按 id 更新，不合并时整表替换", () => {
    const current = [
      { id: "t1", content: "改表单", status: "pending" as const },
      { id: "t2", content: "补测试", status: "pending" as const },
    ];
    expect(mergeTodos(current, [{ id: "t1", content: "改表单", status: "completed" }], true)).toEqual([
      { id: "t1", content: "改表单", status: "completed" },
      { id: "t2", content: "补测试", status: "pending" },
    ]);
    expect(mergeTodos(current, [{ id: "t3", content: "只留这个", status: "pending" }], false)).toEqual([
      { id: "t3", content: "只留这个", status: "pending" },
    ]);
  });

  it("写操作拒绝，读操作允许一次", () => {
    const options = [
      { optionId: "allow-once", kind: "allow_once" },
      { optionId: "reject-once", kind: "reject_once" },
    ];
    expect(permissionChoice({ kind: "execute", title: "shell" }, options)).toBe("reject-once");
    expect(permissionChoice({ kind: "execute", title: "shell" }, options, true)).toBe("allow-once");
    expect(permissionChoice({ kind: "read", rawInput: { path: "src/a.ts" } }, options)).toBe("allow-once");
  });

  it("出计划、更新待办、提问和工具都进事件，同一会话用 load 续上", async () => {
    const link = scripted((method, params, peer) => {
      if (method === "session/new" || method === "session/load") return session;
      if (method === "session/prompt") {
        peer.emit({
          method: "session/update",
          params: {
            sessionId: "sess-1",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "先看代码" } },
          },
        });
        peer.emit({
          method: "session/update",
          params: {
            sessionId: "sess-1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "call-1",
              name: "read",
              status: "completed",
              rawInput: { path: "src/a.ts" },
            },
          },
        });
        peer.emit({
          id: 11,
          method: "cursor/create_plan",
          params: {
            name: "登录",
            overview: "收紧登录",
            plan: "1. 改表单",
            todos: [{ id: "t1", content: "改表单", status: "pending" }],
          },
        });
        peer.emit({
          id: 12,
          method: "cursor/update_todos",
          params: { merge: true, todos: [{ id: "t1", content: "改表单", status: "completed" }, { id: "t2", content: "补测试", status: "pending" }] },
        });
        peer.emit({
          id: 13,
          method: "cursor/ask_question",
          params: { questions: [{ id: "q1", prompt: "用 SQLite 还是 JSON？" }] },
        });
        peer.emit({
          id: 14,
          method: "session/request_permission",
          params: {
            sessionId: "sess-1",
            toolCall: { kind: "execute", title: "shell" },
            options: [
              { optionId: "allow-once", kind: "allow_once" },
              { optionId: "reject-once", kind: "reject_once" },
            ],
          },
        });
        return { stopReason: "end_turn" };
      }
      return {};
    });
    const saved: string[] = [];
    const runtime = createAcpRuntime(async () => link);
    const base = { sessionId: "s", runId: "r", workspaceId: "w", prompt: "做计划", model: "composer", cwd: "/work", access: "chat" as const };
    const first = await collect(runtime, { ...base, chatMode: "plan", agentId: null, onAgent: (id) => saved.push(id) });
    expect(first.status).toBe("finished");
    expect(saved).toEqual(["sess-1"]);
    expect(link.calls.map((call) => call.method)).toEqual([
      "session/new",
      "session/set_mode",
      "session/set_config_option",
      "session/prompt",
    ]);
    expect(link.calls[1]?.params).toMatchObject({ modeId: "plan" });
    expect(link.calls[2]?.params).toMatchObject({ configId: "model", value: "composer" });
    expect(first.events.map((event) => event.type)).toEqual(["text", "tool-start", "tool-end", "plan", "todos", "text"]);
    expect(first.events[2]).toMatchObject({ type: "tool-end", name: "read", detail: "src/a.ts" });
    expect(first.events[3]).toMatchObject({ type: "plan", plan: { plan: "1. 改表单" } });
    expect(first.events[4]).toMatchObject({
      type: "todos",
      todos: [
        { id: "t1", status: "completed" },
        { id: "t2", content: "补测试" },
      ],
    });
    expect(first.events[5]).toMatchObject({ type: "text", text: expect.stringContaining("用 SQLite 还是 JSON？") });
    expect(link.replies).toEqual([
      { id: 11, result: { outcome: { outcome: "accepted" } } },
      {
        id: 12,
        result: {
          outcome: {
            outcome: "accepted",
            todos: [
              { id: "t1", content: "改表单", status: "completed" },
              { id: "t2", content: "补测试", status: "pending" },
            ],
          },
        },
      },
      { id: 13, result: { outcome: { outcome: "skipped", reason: "请在下一条消息里回答" } } },
      { id: 14, result: { outcome: { outcome: "selected", optionId: "reject-once" } } },
    ]);

    link.calls.length = 0;
    const second = await collect(runtime, { ...base, chatMode: "ask", agentId: "sess-1" });
    expect(second.status).toBe("finished");
    expect(link.calls[0]?.method).toBe("session/load");
    expect(link.calls[1]?.params).toMatchObject({ modeId: "ask" });
  });

  it("消息片段到达就发出，不等到回合结束", async () => {
    const link = scripted((method, _params, peer) => {
      if (method === "session/new") return session;
      if (method === "session/prompt") {
        peer.emit({
          method: "session/update",
          params: { sessionId: "sess-1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "想" } } },
        });
        peer.emit({
          method: "session/update",
          params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "你" } } },
        });
        peer.emit({
          method: "session/update",
          params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "好" } } },
        });
        return { stopReason: "end_turn" };
      }
      return {};
    });
    const runtime = createAcpRuntime(async () => link);
    const result = await collect(runtime, {
      sessionId: "s",
      runId: "r",
      workspaceId: "w",
      prompt: "你好",
      model: "auto",
      cwd: "/",
      access: "chat",
      chatMode: "ask",
    });
    expect(result.events).toEqual([
      { type: "thinking", text: "想" },
      { type: "text", text: "你" },
      { type: "text", text: "好" },
    ]);
  });

  it("Agent 模式切换到 agent，并允许写入", async () => {
    const agentSession = {
      ...session,
      modes: {
        currentModeId: "agent",
        availableModes: [
          { id: "agent", name: "Agent" },
          { id: "ask", name: "Ask" },
          { id: "plan", name: "Plan" },
        ],
      },
    };
    const link = scripted((method, _params, peer) => {
      if (method === "session/new") return agentSession;
      if (method === "session/prompt") {
        peer.emit({
          id: 9,
          method: "session/request_permission",
          params: {
            sessionId: "sess-1",
            toolCall: { kind: "edit", title: "write" },
            options: [
              { optionId: "allow-once", kind: "allow_once" },
              { optionId: "reject-once", kind: "reject_once" },
            ],
          },
        });
        return { stopReason: "end_turn" };
      }
      return {};
    });
    const runtime = createAcpRuntime(async () => link);
    const result = await collect(runtime, {
      sessionId: "s",
      runId: "r",
      workspaceId: "w",
      prompt: "改一下",
      model: "auto",
      cwd: "/",
      access: "chat",
      chatMode: "agent",
    });
    expect(result.status).toBe("finished");
    expect(link.calls[1]?.params).toMatchObject({ modeId: "agent" });
    expect(link.replies[0]).toEqual({ id: 9, result: { outcome: { outcome: "selected", optionId: "allow-once" } } });
  });

  it("同一会话从 Plan 切到 Agent 时放行写入", async () => {
    const both = {
      ...session,
      modes: {
        currentModeId: "plan",
        availableModes: [
          { id: "agent", name: "Agent" },
          { id: "ask", name: "Ask" },
          { id: "plan", name: "Plan" },
        ],
      },
    };
    const link = scripted((method, _params, peer) => {
      if (method === "session/new" || method === "session/load") return both;
      if (method === "session/prompt") {
        peer.emit({
          id: 9,
          method: "session/request_permission",
          params: {
            sessionId: "sess-1",
            toolCall: { kind: "execute", title: "shell" },
            options: [
              { optionId: "allow-once", kind: "allow_once" },
              { optionId: "reject-once", kind: "reject_once" },
            ],
          },
        });
        return { stopReason: "end_turn" };
      }
      return {};
    });
    const runtime = createAcpRuntime(async () => link);
    const base = { sessionId: "s", runId: "r", workspaceId: "w", prompt: "改一下", model: "auto", cwd: "/", access: "chat" as const };
    const first = await collect(runtime, { ...base, chatMode: "plan", agentId: null });
    expect(first.status).toBe("finished");
    expect(link.calls.find((call) => call.method === "session/set_mode")?.params).toMatchObject({ modeId: "plan" });
    expect(link.replies[0]).toEqual({ id: 9, result: { outcome: { outcome: "selected", optionId: "reject-once" } } });
    link.calls.length = 0;
    link.replies.length = 0;
    const second = await collect(runtime, { ...base, chatMode: "agent", agentId: "sess-1" });
    expect(second.status).toBe("finished");
    expect(link.calls[0]?.method).toBe("session/load");
    expect(link.calls.find((call) => call.method === "session/set_mode")?.params).toMatchObject({ modeId: "agent" });
    expect(link.replies[0]).toEqual({ id: 9, result: { outcome: { outcome: "selected", optionId: "allow-once" } } });
  });

  it("加载旧会话失败时新建 ACP 会话", async () => {
    const link = scripted((method) => {
      if (method === "session/load") throw new Error("会话不存在");
      if (method === "session/new") return session;
      return {};
    });
    const runtime = createAcpRuntime(async () => link);
    const saved: string[] = [];
    const result = await collect(runtime, {
      sessionId: "s",
      runId: "r",
      workspaceId: "w",
      prompt: "继续",
      model: "auto",
      cwd: "/",
      access: "chat",
      chatMode: "ask",
      agentId: "agent-old",
      onAgent: (id) => saved.push(id),
    });
    expect(result.status).toBe("finished");
    expect(link.calls.map((call) => call.method).slice(0, 2)).toEqual(["session/load", "session/new"]);
    expect(saved).toEqual(["sess-1"]);
  });

  describe("旧会话加载失败时补回历史", () => {
    const base = {
      sessionId: "s",
      runId: "r",
      workspaceId: "w",
      prompt: "继续",
      model: "auto",
      cwd: "/",
      access: "chat" as const,
      chatMode: "ask" as const,
      agentId: "agent-old",
    };
    const promptText = (link: ScriptedLink) =>
      (link.calls.find((call) => call.method === "session/prompt")?.params as { prompt: { text: string }[] }).prompt[0]?.text;

    it("提示原因，并把历史拼进新会话的问题", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const link = scripted((method) => {
        if (method === "session/load") throw new Error("会话不存在");
        if (method === "session/new") return session;
        return {};
      });
      const history = "用户：一\n\n助手：答一";
      const result = await collect(createAcpRuntime(async () => link), { ...base, history: () => history });
      expect(result.status).toBe("finished");
      expect(link.calls.map((call) => call.method).slice(0, 2)).toEqual(["session/load", "session/new"]);
      expect(result.events[0]).toEqual({ type: "notice", message: "原会话加载失败（会话不存在），已用最近的聊天记录开启新会话" });
      expect(promptText(link)).toBe(recallPrompt(history, "继续"));
      expect(promptText(link)).toContain(history);
      expect(promptText(link)).toContain("本次问题：\n继续");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("会话不存在"));
      warn.mockRestore();
    });

    it("历史为空时问题原样发出，不提示", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const link = scripted((method) => {
        if (method === "session/load") throw new Error("会话不存在");
        if (method === "session/new") return session;
        return {};
      });
      const result = await collect(createAcpRuntime(async () => link), { ...base, history: () => "" });
      warn.mockRestore();
      expect(result.status).toBe("finished");
      expect(result.events.filter((event) => event.type === "notice")).toEqual([]);
      expect(promptText(link)).toBe("继续");
    });

    it("加载成功时不读历史", async () => {
      const link = scripted((method) => {
        if (method === "session/load") return session;
        return {};
      });
      const history = vi.fn(() => "用户：一");
      const result = await collect(createAcpRuntime(async () => link), { ...base, agentId: "sess-1", history });
      expect(result.status).toBe("finished");
      expect(history).not.toHaveBeenCalled();
      expect(result.events.filter((event) => event.type === "notice")).toEqual([]);
      expect(promptText(link)).toBe("继续");
    });

    it("会话仍在运行时先取消，再对原会话重发", async () => {
      let prompts = 0;
      const link = scripted((method) => {
        if (method === "session/load" || method === "session/new") return session;
        if (method === "session/prompt") {
          prompts += 1;
          if (prompts === 1) throw new Error("会话仍在运行");
          return { stopReason: "end_turn" };
        }
        return {};
      });
      const history = vi.fn(() => "用户：一");
      const result = await collect(createAcpRuntime(async () => link), { ...base, history });
      expect(result.status).toBe("finished");
      expect(history).not.toHaveBeenCalled();
      expect(link.calls.map((call) => call.method)).toEqual([
        "session/load",
        "session/set_mode",
        "session/prompt",
        "session/cancel",
        "session/set_mode",
        "session/prompt",
      ]);
      expect(link.calls.some((call) => call.method === "session/new")).toBe(false);
      expect(result.events[0]).toEqual({ type: "notice", message: stoppedSessionNotice });
    });

    it("取消失败时新建会话并贴上历史", async () => {
      let prompts = 0;
      const link = scripted((method) => {
        if (method === "session/load" || method === "session/new") return session;
        if (method === "session/prompt") {
          prompts += 1;
          if (prompts === 1) throw new Error("会话仍在运行");
          return { stopReason: "end_turn" };
        }
        return {};
      });
      link.notify = (method) => {
        if (method === "session/cancel") throw new Error("取消失败");
      };
      const history = "用户：一\n\n助手：答一";
      const result = await collect(createAcpRuntime(async () => link), { ...base, history: () => history });
      expect(result.status).toBe("finished");
      expect(link.calls.map((call) => call.method)).toEqual([
        "session/load",
        "session/set_mode",
        "session/prompt",
        "session/new",
        "session/set_mode",
        "session/prompt",
      ]);
      const prompted = link.calls.filter((call) => call.method === "session/prompt");
      const last = prompted.at(-1)?.params as { prompt: { text: string }[] };
      expect(last.prompt[0]?.text).toBe(recallPrompt(history, "继续"));
      expect(result.events[0]).toEqual({
        type: "notice",
        message: "原会话加载失败（未结束的运行无法停止），已用最近的聊天记录开启新会话",
      });
    });
  });

  it("按系统查找 agent 可执行文件", () => {
    expect(agentCandidates("win32", { LOCALAPPDATA: "C:\\Users\\tom\\AppData\\Local" }, "C:\\Users\\tom")).toEqual([
      "agent",
      join("C:\\Users\\tom\\AppData\\Local", "cursor-agent", "agent.cmd"),
    ]);
    expect(agentCandidates("darwin", {}, "/Users/tom")).toEqual(["agent", join("/Users/tom", ".local", "bin", "agent")]);
    expect(agentCandidates("darwin", { CURSOR_AGENT_BIN: "/opt/agent" }, "/Users/tom")[0]).toBe("/opt/agent");
  });

  it("没有模式声明时直接报错，不调用 set_mode", async () => {
    const link = scripted((method) => {
      if (method === "session/new") return { sessionId: "sess-2" };
      return {};
    });
    const runtime = createAcpRuntime(async () => link);
    const result = await collect(runtime, {
      sessionId: "s",
      runId: "r",
      workspaceId: "w",
      prompt: "看看",
      model: "m",
      cwd: "/",
      access: "chat",
      chatMode: "ask",
    });
    expect(result.status).toBe("error");
    expect(result.events[0]).toMatchObject({ type: "error", message: "ACP 没有声明模式切换" });
    expect(link.calls.map((call) => call.method)).toEqual(["session/new"]);
  });

  it("初始化声明参数化模型选择，拒绝原因带上 data.message", () => {
    expect(acpInitializeParams.clientCapabilities._meta.parameterizedModelPicker).toBe(true);
    expect(acpErrorText({ message: "Invalid params", data: { message: "Invalid model value: grok-4.7" } })).toBe(
      "Invalid params：Invalid model value: grok-4.7",
    );
  });

  it("模型参数用切换后的配置项，已经相同或没有的项跳过", async () => {
    const configured = {
      ...session,
      modes: {
        currentModeId: "agent",
        availableModes: [
          { id: "agent", name: "Agent" },
          { id: "ask", name: "Ask" },
        ],
      },
      configOptions: [
        { id: "model", category: "model", currentValue: "auto" },
        { id: "temperature", currentValue: "0" },
      ],
    };
    const link = scripted((method, params) => {
      if (method === "session/new") return configured;
      if (method === "session/set_config_option" && (params as { configId?: string }).configId === "model") {
        return {
          configOptions: [
            { id: "model", category: "model", currentValue: "composer" },
            { id: "effort", currentValue: "low" },
            { id: "fast", currentValue: "true" },
          ],
        };
      }
      return {};
    });
    const runtime = createAcpRuntime(async () => link);
    const result = await collect(runtime, {
      sessionId: "s",
      runId: "r",
      workspaceId: "w",
      prompt: "看看",
      model: "composer",
      modelParams: [
        { id: "temperature", value: "1" },
        { id: "effort", value: "high" },
        { id: "fast", value: "true" },
        { id: "context", value: "1m" },
      ],
      cwd: "/",
      access: "chat",
      chatMode: "agent",
    });
    expect(result.status).toBe("finished");
    expect(link.calls.map((call) => call.method)).toEqual([
      "session/new",
      "session/set_mode",
      "session/set_config_option",
      "session/set_config_option",
      "session/prompt",
    ]);
    expect(link.calls[2]?.params).toMatchObject({ configId: "model", value: "composer" });
    expect(link.calls[3]?.params).toMatchObject({ configId: "effort", value: "high" });
  });

  it("找到较新的 Cursor 版本目录", () => {
    const base = mkdtempSync(join(tmpdir(), "acp-root-"));
    const root = join(base, "cursor-agent");
    const older = join(root, "versions", "2026.1.2-aaaa");
    const newer = join(root, "versions", "2026.01.28-bbbb");
    const nodeName = process.platform === "win32" ? "node.exe" : "node";
    for (const dir of [older, newer]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, nodeName), "");
      writeFileSync(join(dir, "index.js"), "");
    }
    expect(resolveCursorNode(join(root, "agent.cmd"), {}, root)).toEqual({
      node: join(newer, nodeName),
      index: join(newer, "index.js"),
    });
    rmSync(base, { recursive: true, force: true });
  });

  it("没有 Cursor 安装目录时不猜测可执行文件", () => {
    expect(resolveCursorNode("agent", { LOCALAPPDATA: join(tmpdir(), "missing-cursor-agent") }, tmpdir())).toBeNull();
  });

  it("预加载会留下 auth.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-auth-"));
    const auth = join(dir, "auth.json");
    writeFileSync(auth, "{}");
    const script = join(dir, "run.cjs");
    writeFileSync(script, `require("fs").promises.unlink(process.argv[2]).then(() => process.exit(0), () => process.exit(1));\n`);
    const result = spawnSync(process.execPath, ["--require", ensureKeepAuthPreload(), script, auth], { encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(existsSync(auth)).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("带空格的预加载路径可以放进 NODE_OPTIONS", () => {
    const dir = mkdtempSync(join(tmpdir(), "acp space "));
    const file = join(dir, "keep.cjs");
    writeFileSync(file, "process.env.ACP_KEEP_LOADED = '1';\n");
    const env = withAgentNodeOptions(
      { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, PATHEXT: process.env.PATHEXT },
      file,
    );
    const result = spawnSync(process.execPath, ["-e", "process.exit(process.env.ACP_KEEP_LOADED === '1' ? 0 : 2)"], { env, encoding: "utf8" });
    expect(result.status).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  });

  it("没有模型配置时仍发送问题，换模型才重新启动", async () => {
    const opened: string[] = [];
    const noModel = {
      sessionId: "sess-2",
      modes: { currentModeId: "ask", availableModes: [{ id: "ask", name: "Ask" }] },
    };
    const runtime = createAcpRuntime(async (model) => {
      opened.push(model);
      return scripted((method) => (method === "session/new" ? noModel : {}));
    });
    const base = { sessionId: "s", runId: "r", workspaceId: "w", prompt: "看看", cwd: "/", access: "chat" as const, chatMode: "ask" as const };
    const first = await collect(runtime, { ...base, model: "grok-4.7" });
    const second = await collect(runtime, { ...base, model: "grok-4.7" });
    const third = await collect(runtime, { ...base, model: "composer" });
    expect(first.status).toBe("finished");
    expect(second.status).toBe("finished");
    expect(third.status).toBe("finished");
    expect(first.events.filter((event) => event.type === "error")).toEqual([]);
    expect(opened).toEqual(["grok-4.7", "composer"]);
  });

  it("声明了模型切换时换模型不重新启动", async () => {
    const opened: string[] = [];
    const link = scripted((method) => (method === "session/new" ? session : {}));
    const runtime = createAcpRuntime(async (model) => {
      opened.push(model);
      return link;
    });
    const base = { sessionId: "s", runId: "r", workspaceId: "w", prompt: "看看", cwd: "/", access: "chat" as const, chatMode: "ask" as const };
    await collect(runtime, { ...base, model: "composer" });
    await collect(runtime, { ...base, model: "grok-4.7" });
    expect(opened).toEqual(["composer"]);
    expect(link.calls.filter((call) => call.method === "session/set_config_option").map((call) => call.params)).toEqual([
      expect.objectContaining({ configId: "model", value: "composer" }),
      expect.objectContaining({ configId: "model", value: "grok-4.7" }),
    ]);
  });

  it("聊天走 ACP，工作流仍走 SDK", async () => {
    const seen: string[] = [];
    const runtime = routeCursorRuntime(mark("sdk", seen), mark("acp", seen));
    await runtime.startRun(ctx("chat"), () => {});
    await runtime.startRun(ctx("develop"), () => {});
    expect(seen).toEqual(["acp", "sdk"]);
  });
});

function mark(name: string, seen: string[]): AgentRuntime {
  return {
    async startRun() {
      seen.push(name);
      return "finished";
    },
  };
}

function ctx(access: "chat" | "develop") {
  return { sessionId: "s", runId: "r", workspaceId: "w", prompt: "hi", model: "m", cwd: "/", access };
}

async function collect(runtime: AgentRuntime, input: Parameters<AgentRuntime["startRun"]>[0]) {
  const events: GatewayEvent[] = [];
  const status = await runtime.startRun(input, (event) => events.push(event));
  return { status, events };
}

function scripted(onRequest: (method: string, params: unknown, link: ScriptedLink) => unknown): ScriptedLink {
  return new ScriptedLink(onRequest);
}

class ScriptedLink implements AcpLink {
  readonly calls: { method: string; params: unknown }[] = [];
  readonly replies: { id: number | string; result?: unknown; error?: string }[] = [];
  private readonly listeners = new Set<(message: AcpIncoming) => void>();

  constructor(private readonly onRequest: (method: string, params: unknown, link: ScriptedLink) => unknown) {}

  async request(method: string, params: unknown) {
    this.calls.push({ method, params });
    return this.onRequest(method, params, this);
  }

  notify(method: string, params: unknown) {
    this.calls.push({ method, params });
  }

  respond(id: number | string, result: unknown) {
    this.replies.push({ id, result });
  }

  reject(id: number | string, message: string) {
    this.replies.push({ id, error: message });
  }

  subscribe(listener: (message: AcpIncoming) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(message: AcpIncoming) {
    for (const listener of this.listeners) listener(message);
  }

  close() {}
}
