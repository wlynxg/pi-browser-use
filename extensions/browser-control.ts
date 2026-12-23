import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";

const protocol = 3;
const cli = join(homedir(), ".local/bin/agent-edge");
const writes = new Set(["click", "fill", "select", "scroll", "hover", "key"]);
const actions = ["browsers", "capabilities", "windows", "open", "attach", "status", "frames", "snapshot", "read", "wait",
  ...writes, "handoff", "finish", "release", "close", "batch", "closeMany"];
const ref = Type.String({ minLength: 1, description: "Current element reference. On snapshot it scopes the search to that element." });
const value = Type.String({ maxLength: 100000, description: "Text, native option value, exact visible combo choice, wait text, scroll direction or page key. Never send secrets." });
const waitFor = Type.String({ minLength: 1, maxLength: 500, description: "Visible text expected after the action" });
const step = Type.Object({
  op: Type.String({ enum: ["fill", "select", "click", "key"] }), ref,
  value: Type.Optional(value), waitFor: Type.Optional(waitFor),
}, { additionalProperties: false });
const params = Type.Object({
  op: Type.String({ enum: actions }),
  browserId: Type.Optional(Type.String({ pattern: "^[a-f0-9]{32}$", description: "Full profile ID from browsers, required except for browsers" })),
  windowId: Type.Optional(Type.Integer({ minimum: 0 })),
  task: Type.Optional(Type.String({ minLength: 1, maxLength: 80, description: "Stable task name for this session" })),
  tabId: Type.Optional(Type.Integer({ minimum: 0 })),
  frameId: Type.Optional(Type.Integer({ minimum: 0 })),
  site: Type.Optional(Type.String({ description: "windows only, exact HTTP(S) origin to find matching titles" })),
  url: Type.Optional(Type.String({ description: "open only, HTTP(S)" })),
  ref: Type.Optional(ref), value: Type.Optional(value), waitFor: Type.Optional(waitFor),
  manualStep: Type.Optional(Type.String({ minLength: 1, maxLength: 600, description: "handoff only. Describe all remaining manual steps on this page, such as both image selections. Pi can wait for Done and re-read the same tab in this run." })),
  steps: Type.Optional(Type.Array(step, { minItems: 1, maxItems: 32, description: "batch only. Fill/select current refs, optionally end with one click or key. Stop at the first unverified result." })),
  tabIds: Type.Optional(Type.Array(Type.Integer({ minimum: 0 }), { minItems: 1, maxItems: 32, uniqueItems: true, description: "closeMany only. IDs of this task's finished, disposable tabs. Preserve drafts and review pages." })),
  view: Type.Optional(Type.String({ enum: ["auto", "dialog", "page", "text"], description: "snapshot only. auto prefers the dialog. text returns visible text without replacing refs." })),
  query: Type.Optional(Type.String({ minLength: 1, maxLength: 160, description: "snapshot only. Match part of the accessible label, or a line in text view." })),
  offset: Type.Optional(Type.Integer({ minimum: 0, description: "snapshot only. Use nextOffset from the previous result." })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "Controls per snapshot, default 60" })),
  mode: Type.Optional(Type.String({ enum: ["background", "assist"], description: "Use assist for the intended current-tab write. Never switch tabs to bypass a pause." })),
  returnSnapshot: Type.Optional(Type.Boolean({ description: "Writes return compact feedback by default. Omit normally. Only the last batch action returns controls." })),
}, { additionalProperties: false });

type Args = Static<typeof params>;
type Request = { channel: string; resumed?: boolean; challenge?: string; choice?: "task" | "once" | "background" | "deny" };
type Reply = { ok: boolean; code?: string; error?: string; result?: unknown; assist?: string; assistReason?: string;
  bridgeProtocol?: number; once?: boolean;
  approval?: { challenge: string; origin: string; title: string; profile: string; action: string; label: string } };
const fail = (code: string, error: string): Reply => ({ ok: false, code, error });

// 授权只由 Pi 填写。页面输入和授权均走私有管道，不放入进程参数。
function callBridge(session: string, args: Args, request: Request, signal?: AbortSignal): Promise<Reply> {
  const argv: string[] = [args.op, "--pi-tool"];
  for (const [flag, item] of Object.entries({ browser: args.browserId, window: args.windowId, task: args.task,
    tab: args.tabId, frame: args.frameId, ref: args.ref, site: args.site, url: args.url })) {
    if (item !== undefined) argv.push(`--${flag}=${item}`);
  }
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = spawn(cli, argv, { stdio: ["ignore", "pipe", "pipe", "pipe"], signal,
      env: { ...process.env, PI_SESSION_ID: session }, timeout: 18000 });
    let output = "";
    child.stdout!.setEncoding("utf8").on("data", data => { output += data; });
    child.stderr!.resume();
    child.on("error", reject);
    child.on("close", (code, killed) => {
      if (killed || code === null) return resolve(fail("RESULT_UNKNOWN", "桥接已中止，结果未知。先回读，不可重发动作。"));
      try {
        const reply: Reply = JSON.parse(output);
        if (typeof reply?.ok !== "boolean" || reply.ok !== (code === 0)) throw new Error("桥接响应异常");
        resolve(reply);
      } catch {
        resolve(fail("RESULT_UNKNOWN", "桥接未返回有效结果，检查 agent-edge 版本。不要重试写入。"));
      }
    });
    const pipe = child.stdio[3];
    if (!pipe || !("end" in pipe)) return reject(new Error("无法打开 Pi 浏览器工具管道"));
    pipe.on("error", (e: NodeJS.ErrnoException) => { if (e.code !== "EPIPE" && e.code !== "ECONNRESET") reject(e); });
    if (args.op === "browsers") { pipe.end(); return; }
    pipe.end(JSON.stringify({ protocol, ...request, mode: args.mode, value: args.value, waitFor: args.waitFor,
      bulkClose: args.op === "close" && Boolean(args.tabIds),
      view: args.view, query: args.query, offset: args.offset, limit: args.limit,
      returnSnapshot: args.returnSnapshot ?? writes.has(args.op) }));
  });
}

function output(reply: Reply, offset = 0) {
  const { approval: _private, once: _once, ...data } = reply;
  const result = data.result as Record<string, unknown> | undefined;
  const snapshot = (result?.snapshot ?? result) as Record<string, unknown> | undefined;
  let text = JSON.stringify(data);
  if (Array.isArray(snapshot?.elements)) {
    while (snapshot.elements.length && Buffer.byteLength(text) > 50000) {
      snapshot.elements.splice(Math.floor(snapshot.elements.length / 2));
      snapshot.nextOffset = offset + snapshot.elements.length;
      snapshot.truncated = true;
      text = JSON.stringify(data);
    }
  }
  if (Buffer.byteLength(text) > 50000) text = JSON.stringify({ ok: data.ok, code: data.code, error: data.error?.slice(0, 500),
    completed: result?.completed, failedIndex: result?.failedIndex, performed: result?.performed, truncated: true,
    notice: "结果过长，请缩小站点或元素范围，只回读，不重复已派发的动作。" });
  return { content: [{ type: "text" as const, text }], details: {}, isError: !reply.ok };
}

function validateAction(args: Pick<Args, "op" | "ref" | "value" | "waitFor">): Reply | undefined {
  if ((writes.has(args.op) || args.op === "read") && !args.ref?.trim()) return fail("REF_REQUIRED", "需要最新元素 ref，正文请使用 snapshot 的 text 视图");
  if (["fill", "select", "key", "wait"].includes(args.op) && typeof args.value !== "string") return fail("VALUE_REQUIRED", "此操作需要 value");
  if ((args.op === "wait" && !args.value?.trim()) || (args.waitFor !== undefined && !args.waitFor.trim())) return fail("INVALID_ARGUMENT", "等待文字不能为空");
}

const safe = (s: string) => s.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ").slice(0, 100);
const filePickerHelp = "本版由用户在网页上选择文件。同页所需文件和用途一次列清，选好后在原标签继续保存和核对。无需输入终端授权命令或限时切换窗口。";
const choices = ["允许本次任务在此页连续操作", "仅允许本次动作", "保持后台，不执行此动作", "拒绝并停止协作"];
type Target = { session: string; args: Args; channel: string; handoff: boolean; canResume: boolean; checked: boolean; stopped?: string; reason?: string };

export default function browserControl(pi: ExtensionAPI) {
  const pages = new Map<string, Target>();
  // 显式绑定的当前页可以直接进入原生协作确认，后台新页仍走后台模式。
  const attachedCurrent = new Set<string>();
  const declined = new Set<string>();
  const queues = new Map<string, Promise<Reply>>();
  let prompting = false;
  async function end(all: boolean) {
    attachedCurrent.clear();
    declined.clear();
    const closing: Promise<Reply>[] = [];
    for (const [key, page] of pages) {
      if (page.handoff && !all) continue;
      pages.delete(key);
      if (!page.stopped) closing.push(callBridge(page.session, page.args, { channel: page.channel }));
    }
    const results = await Promise.allSettled(closing);
    if (results.some(r => r.status === "rejected" || !r.value.ok)) {
      console.warn("浏览器协作已在 Pi 端结束，扩展侧未确认全部撤销。请在侧栏核对状态。");
    }
  }
  pi.on("before_agent_start", event => {
    if (event.messageType !== "user") return;
    for (const page of pages.values()) {
      if (page.handoff) { page.canResume = true; page.checked = false; }
    }
  });
  pi.on("session_shutdown", () => end(true));
  pi.on("agent_settled", event => end(event.aborted));

  async function single(args: Args, ctx: ExtensionContext, signal?: AbortSignal, batchSize?: number): Promise<Reply> {
    const session = ctx.sessionManager.getSessionId();
    const { browserId, windowId, tabId, frameId } = args;
    const task = args.task?.trim();
    const key = JSON.stringify([session, browserId, windowId, tabId, task]);
    const current = pages.get(key);
    const channel = current?.channel ?? randomUUID().replaceAll("-", "");
    const page: Target = current ?? { session, channel, args: { browserId, windowId, tabId, task, frameId, op: "finish" },
      handoff: false, canResume: false, checked: false };
    const write = writes.has(args.op);
    if (write && page.stopped) return fail(page.stopped, `${page.reason || "协作已暂停"}。请从侧栏交还此页，回读原页后重新申请，未派发动作`);
    if (write && declined.has(key)) return fail("ASSIST_DECLINED", "本轮已停止对此页写入，请保持现场");
    const preferredMode = current || (write && attachedCurrent.has(key)) ? "assist" : "background";
    const operation = { ...args, task, mode: args.mode ?? preferredMode };
    if (write && operation.mode === "assist" && !ctx.hasUI) return fail("UI_REQUIRED", "当前环境不支持 Pi 交互确认，未执行动作");
    if (write && page.handoff && !page.checked) return fail("HANDOFF_PENDING", page.canResume ? "先在原页面和框架 snapshot 核对用户完成的步骤" : "已交给用户，请等用户回复后继续");
    if (write && operation.mode === "assist" && prompting) return fail("APPROVAL_BUSY", "另一个页面正在等待确认，本页尚未派发动作");
    let reply = await callBridge(session, operation, { channel, resumed: write && page.handoff && page.checked }, signal);
    if (reply.code === "ASSIST_REQUIRED" && write && operation.mode === "assist" && reply.approval) {
      const a = reply.approval;
      pages.set(key, page);
      if (prompting || batchSize === 0) {
        const cancelled = await callBridge(session, page.args, { channel }, signal);
        if (!cancelled.ok) return cancelled;
        pages.delete(key);
        return batchSize === 0 ? fail("ASSIST_ENDED", "批次中途需要重新授权，已停止后续动作")
          : fail("APPROVAL_BUSY", "另一个页面正在等待确认，本页尚未派发动作");
      }
      const title = ["允许在当前页面操作？", `${safe(a.profile)} · ${safe(a.origin)} · 窗口 ${windowId} / 标签 ${tabId}`,
        `页面 ${safe(a.title)}`, `任务 ${safe(task!)}`, `本次 ${safe(a.action)} ${safe(a.label)}`,
        ...(batchSize ? [`批量操作共 ${batchSize} 步。仅允许本次动作将只执行第一步。`] : []),
        "限当前文档。闲置 10 分钟失效，不含系统键鼠、调试或额外业务授权。"].join("\n");
      prompting = true;
      let selected: string | undefined;
      try { selected = await ctx.ui.select(title, choices, { signal, blockedKind: "permission" }); }
      finally { prompting = false; }
      signal?.throwIfAborted();
      const choice = selected === choices[0] ? "task" : selected === choices[1] ? "once" : selected === choices[2] ? "background" : "deny";
      if (choice === "deny" || choice === "background") declined.add(key);
      reply = await callBridge(session, operation, { channel, challenge: a.challenge, choice }, signal);
      reply.once = choice === "once";
    }
    // 暂停或接管覆盖 Pi 的旧交接标志。读取暂停页不会恢复写入授权。
    if (reply.assist === "paused" || reply.assist === "takeover") {
      page.handoff = page.canResume = page.checked = false;
      page.stopped = reply.assist === "paused" ? "ASSIST_PAUSED" : "USER_TAKEOVER";
      page.reason = reply.assistReason;
      pages.set(key, page);
    } else if (reply.assist === "ended" || (reply.ok && ["finish", "close", "release"].includes(args.op))) {
      pages.delete(key);
    } else if ((current || pages.has(key)) && (reply.assist === "active" || reply.assist === "handoff")) {
      page.handoff = reply.assist === "handoff";
      if (args.op === "handoff" && reply.ok) { page.canResume = false; page.checked = false; }
      if (args.op === "snapshot" && reply.ok && page.handoff && page.canResume && (frameId ?? 0) === (page.args.frameId ?? 0)) page.checked = true;
      pages.set(key, page);
    }
    if (["ASSIST_PAUSED", "USER_TAKEOVER", "RESULT_UNKNOWN", "CONNECTION_LOST"].includes(reply.code ?? "")) declined.add(key);
    if (reply.ok && args.op === "attach") {
      const attached = reply.result as { active?: boolean } | undefined;
      if (attached?.active) attachedCurrent.add(key);
      else attachedCurrent.delete(key);
    } else if (reply.ok && ["finish", "release", "close"].includes(args.op)) attachedCurrent.delete(key);
    if (write && reply.code === "FILE_PICKER_REQUIRED" && !["paused", "takeover"].includes(reply.assist ?? "")) {
      // 这里只报告能力。其余字段仍可编辑，等同页的人工步骤齐备再统一交接。
      return { ...reply, error: filePickerHelp, result: { performed: false, manualStep: "selectFiles" } };
    }
    if (args.op === "capabilities" && reply.ok) {
      const caps = reply.result as Record<string, unknown>;
      if (caps?.filePicker === "user") return { ...reply, result: { ...caps, filePickerHelp } };
    }
    if (args.op === "browsers" && reply.ok && reply.bridgeProtocol !== protocol) return fail("RELOAD_REQUIRED", "请同步更新本机浏览器桥接");
    return reply;
  }

  // 同页包含授权在内串行，独立标签可同时等待。
  function queued(args: Args, run: () => Promise<Reply>): Promise<Reply> {
    if (args.tabId == null) return run();
    const key = `${args.browserId}:${args.tabId}`;
    const next = (queues.get(key) ?? Promise.resolve()).then(run);
    queues.set(key, next);
    return next.finally(() => { if (queues.get(key) === next) queues.delete(key); });
  }

  async function manualHandoff(args: Args, ctx: ExtensionContext, signal?: AbortSignal): Promise<Reply> {
    const handoff = await single(args, ctx, signal);
    if (!handoff.ok || !ctx.hasUI || prompting) return handoff;
    const message = args.manualStep!.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ").trim();
    const done = "已完成，Pi 继续";
    let answer: string | undefined;
    prompting = true;
    try {
      answer = await ctx.ui.select(`在原浏览器标签完成这一步\n${message}`, [done, "稍后处理"], { signal });
    } finally { prompting = false; }
    signal?.throwIfAborted();
    if (answer !== done) return handoff;
    const { browserId, windowId, tabId, frameId, task } = args;
    const key = JSON.stringify([ctx.sessionManager.getSessionId(), browserId, windowId, tabId, task?.trim()]);
    const page = pages.get(key);
    if (page?.handoff) { page.canResume = true; page.checked = false; }
    // “已完成”仅触发原页回读，后续写入仍沿用原文档和协作状态。
    const observed = await single({ op: "snapshot", browserId, windowId, tabId, frameId, task }, ctx, signal);
    if (!observed.ok) return observed;
    if (observed.assist === "paused" || observed.assist === "takeover") {
      return { ...observed, ok: false, code: observed.assist === "takeover" ? "USER_TAKEOVER" : "ASSIST_PAUSED",
        error: observed.assistReason || "已回读原页，等待用户从侧栏交还后继续写入" };
    }
    return { ...observed, result: { ...(observed.result as object), awaitingUser: false } };
  }

  async function dispatch(args: Args, ctx: ExtensionContext, signal?: AbortSignal): Promise<Reply> {
    const { op, steps, tabIds } = args;
    if (op !== "browsers" && !args.browserId) return fail("BROWSER_REQUIRED", "请从 browsers 选择完整的个人资料 ID");
    if (!["browsers", "capabilities", "windows"].includes(op)) {
      if (args.windowId == null || !args.task?.trim()) return fail("TASK_REQUIRED", "请指定窗口和任务");
      if (!["open", "status", "closeMany"].includes(op) && args.tabId == null) return fail("TAB_REQUIRED", "请指定标签页");
    }
    if (op !== "snapshot" && [args.view, args.query, args.offset, args.limit].some(v => v !== undefined)) return fail("INVALID_ARGUMENT", "筛选与分页参数仅适用于 snapshot");
    if ((op !== "batch" && steps) || (op !== "closeMany" && tabIds)) return fail("INVALID_ARGUMENT", "请核对操作类型与批量参数");
    if (args.manualStep !== undefined) {
      if (op !== "handoff" || !args.manualStep.trim()) return fail("INVALID_ARGUMENT", "manualStep 仅用于 handoff 的具体人工步骤");
      return queued(args, () => manualHandoff(args, ctx, signal));
    }
    if (op === "closeMany") {
      if (!tabIds?.length || args.tabId != null || new Set(tabIds).size !== tabIds.length) return fail("INVALID_ARGUMENT", "请仅通过 tabIds 指定本任务已用完的标签，不能重复");
      const completed: number[] = [];
      for (const tabId of tabIds) {
        const item = { ...args, op: "close", tabId };
        const reply = await queued(item, () => single(item, ctx, signal));
        if (!reply.ok) return { ...reply, result: { completed, failedIndex: completed.length, tabId } };
        completed.push(tabId);
      }
      const status = await single({ ...args, op: "status" }, ctx, signal);
      return { ...status, result: { completed, status: status.result } };
    }
    if (op !== "batch") {
      const invalid = validateAction(args);
      if (invalid) return invalid;
      return queued(args, () => single(args, ctx, signal));
    }
    if (!steps?.length || args.ref || args.value !== undefined || args.waitFor) return fail("INVALID_ARGUMENT", "批量操作的控件、值和等待条件均写入 steps");
    for (const [index, item] of steps.entries()) {
      if (index < steps.length - 1 && !["fill", "select"].includes(item.op)) return fail("INVALID_ARGUMENT", "点击或按键只能作为最后一步，页面变化后需重新定位");
      const invalid = validateAction(item);
      if (invalid) return { ...invalid, result: { completed: [], failedIndex: index } };
    }
    return queued(args, async () => {
      const completed: unknown[] = [];
      let mode = args.mode;
      for (const [index, item] of steps.entries()) {
        const last = index === steps.length - 1;
        const action = { ...args, ...item, mode, returnSnapshot: last && args.returnSnapshot !== false };
        const reply = await single(action, ctx, signal, index === 0 ? steps.length : 0);
        const result = reply.result as Record<string, unknown> | undefined;
        if (!reply.ok) return { ...reply, result: { ...result, completed, failedIndex: index } };
        const changes = result?.changes as { dialogChanged?: boolean; messages?: string[] } | undefined;
        completed.push({ op: item.op, valueMatches: result?.valueMatches, selectionVerified: result?.selectionVerified,
          matched: result?.matched, messages: changes?.messages?.slice(0, 2).map(text => text.slice(0, 80)) });
        if (last) return { ...reply, result: { ...result, completed } };
        if (changes?.dialogChanged) return { ...fail("DIALOG_CHANGED", "弹窗已变化，后续步骤未执行，请重新定位"),
          result: { completed, changes, stoppedBefore: index + 1 } };
        if (reply.assist === "active") mode = "assist";
        const paused = reply.assist === "paused" || reply.assist === "takeover";
        if (paused || reply.once || (reply.assist === "ended" && mode === "assist")) {
          return { ...fail(paused ? "ASSIST_PAUSED" : "ASSIST_ENDED", "后续步骤未执行，先核对页面及授权状态"),
            assist: reply.assist, assistReason: reply.assistReason, result: { completed, alerts: result?.alerts, stoppedBefore: index + 1 } };
        }
      }
      throw Error("批量步骤为空");
    });
  }

  pi.registerTool({
    name: "browser_control", label: "浏览器操作", parameters: params, exposure: "model-only",
    description: "Operate daily browsers. Start with browsers, windows, attach/open, then snapshot. Prefer batch for multiple stable fields and closeMany for explicit finished tabs. Use mode=assist for current-page writes with Pi consent. Use handoff before manual work. After a user reply inspect the same page. Pause or takeover requires sidebar return. Refs change on every controls snapshot. Output capped at 50 KB.",
    promptSnippet: "Control daily browser tabs in the background or with native Pi consent on the current page",
    promptGuidelines: ["Use browser_control and pi-browser-control to complete the user's specified browser changes, including saving and checking the result. Prefer batch for known fields. Explicitly attached active tabs use native assist consent. For a user file picker, finish the other fields, then use one handoff with manualStep for the files. Done re-reads the same tab; no timed terminal command is needed. Preserve drafts, pauses and takeover. Never replay an uncertain write."],
    async execute(_id, args, signal, _update, ctx) {
      return output(await dispatch(args, ctx, signal), args.offset);
    },
  });
}
