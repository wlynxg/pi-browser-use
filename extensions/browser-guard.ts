import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// 只检查模型的执行请求，不拦用户手写的终端命令或普通文件编辑。
type Scope = "debug" | "foreground" | "input";
const browser = /Google Chrome|com\.google\.Chrome|Microsoft Edge|com\.microsoft\.edgemac|Brave Browser|Chromium|Safari|Firefox|\bArc\b|\bDia\b/i;
const debugTarget = /DevToolsActivePort|\/devtools\/browser(?:\/|\b)|remote-debugging:\/\/|connectOverCDP\s*\(|connect_over_cdp\s*\(|--(?:cdp-endpoint|remote-debugging-(?:port|pipe))\b|\bchrome-devtools-mcp\b[^\n]*--auto-?connect\b|(?:localhost|127\.0\.0\.1|\[::1\]):\d+\/json\/(?:list|version)|\bchrome\.debugger\.attach\s*\(|\bagent-browser\b[^\n]*\bconnect\s+\d+/i;
const nativeInput = /\bCGEvent(?:Post\w*|Create\w*)?\s*\(|\bAXUIElement(?:PerformAction|SetAttributeValue)\s*\(|\b(?:cliclick|pyautogui\.(?:click|press|write|hotkey|moveTo))\b|\bSystem Events\b[\s\S]*?\b(?:keystroke|key code|click|AXPress)\b/i;
const nativeChange = /\bactivate\b|\bset\s+(?:the\s+)?(?:active tab index|index of|frontmost|URL of|visible of)|\bmake\s+(?:a\s+)?new\s+(?:tab|window)|\bclose\s+(?:the\s+)?(?:tab|window|active tab)|\bexecute\s+javascript|\.activeTabIndex\s*=|\.url\s*=|\.activate\s*\(|\bAXRaise\b/i;
const directOpen = /(?:^|[\s;|&/])open\s+(?:(?:-[a-zA-Z]+\s+)*-[a-zA-Z]*[ab]\s+["']?(?:\/Applications\/)?(?:Google Chrome|Microsoft Edge|Brave Browser|Chromium|Safari|Firefox|Arc\b|Dia\b|com\.google\.Chrome|com\.microsoft\.edgemac)|["']?https?:\/\/)/i;

function risks(name: string, command: string): Scope[] {
  const scopes: Scope[] = [];
  const shell = name === "bash" || name === "powershell";
  // 允许独立无头进程自行创建临时调试端口，日常用户目录始终受保护。
  const isolated = /--headless\b/.test(command) && /--user-data-dir\b/.test(command)
    && /(?:mkdtemp|TemporaryDirectory|mktemp\s+-d)/.test(command)
    && !/Application Support|\/devtools\/browser|connectOverCDP|connect_over_cdp|--auto-?connect/i.test(command);
  if (/chrome[-_]devtools|browser[_-]connect/i.test(name) || (!isolated && debugTarget.test(command)
    && (!shell || /\b(?:node|python[\d.]*|curl|wget|deno|bun|npx|agent-browser|chrome-devtools-mcp|playwright|websocat|wscat)\b|--remote-debugging-|\bWebSocket\b|connectOverCDP|connect_over_cdp/i.test(command)))) scopes.push("debug");
  if (nativeInput.test(command)) scopes.push("input");
  // 只排除搜索表达式里的裸关键词，例如历史日志中的 (?:chrome|osascript|...)。
  // 命令参数、独立脚本行及实际的系统输入和调试匹配仍按原规则检查。
  const automation = command.replace(/\(\?:[\w-]+(?:\|[\w-]+)+\)/g, "");
  if (directOpen.test(command) || (/\b(?:osascript|AppleScript|NSRunningApplication|NSWorkspace|Application\s*\()/.test(automation)
      && (browser.test(command) || /\bSystem Events\b/i.test(command)) && nativeChange.test(automation))
      || /headless["']?\s*[:=]\s*false\b|\bplaywright\b[^\n]*--headed\b|\.bringToFront\s*\(|\bopen\s+-[a-z]*g\s+["']?https?:\/\//i.test(command)) scopes.push("foreground");
  return scopes;
}

export default function browserGuard(pi: ExtensionAPI) {
  let permit: { scope: Scope; expires: number; session: string } | undefined;
  const clear = () => { permit = undefined; };
  pi.on("session_shutdown", clear);
  pi.on("agent_settled", clear);
  // 旧会话容易沿用 CLI 模板。只提醒入口，不重放已执行的命令，也不改变工具启用设置。
  let reminded = false;
  pi.on("tool_result", event => {
    if (reminded || event.toolName !== "bash") return;
    const command = String(event.input.command ?? "");
    if (!/\bagent-edge\b/.test(command) || !/(?:--browser\b|--task\b|agent-edge\s+browsers\b)/.test(command)) return;
    reminded = true;
    const text = pi.getActiveTools().includes("browser_control")
      ? "本会话已加载 browser_control。后续日常网页操作用原生工具和当前任务绑定，批量填写用 batch。先核对结果，禁止重发。"
      : "本会话没有启用 browser_control。请核对工具选择或在 Pi 空闲时 /reload，CLI 只支持后台操作。";
    return { content: [...event.content, { type: "text" as const, text }], structuredContent: event.structuredContent };
  });
  pi.registerCommand("browser-once", {
    description: "只允许下一次指定浏览器操作，参数 foreground、input、debug 或 cancel",
    handler: async (args, ctx) => {
      clear();
      const scope = args.trim();
      if (scope === "cancel") return ctx.ui.notify("已撤销浏览器临时授权", "info");
      if (scope !== "foreground" && scope !== "input" && scope !== "debug") {
        return ctx.ui.notify("请选择 foreground（切换）、input（系统输入）、debug（调试）或 cancel", "warning");
      }
      if (ctx.mode !== "tui" || !ctx.isIdle()) return ctx.ui.notify("请在空闲的 Pi 终端中授权", "warning");
      permit = { scope, expires: Date.now() + 90_000, session: ctx.sessionManager.getSessionId() };
      ctx.ui.notify(`仅本会话下一轮允许一次 ${scope} 调用，90 秒内有效。可用 /browser-once cancel 撤销。`, "info");
    },
  });

  pi.on("tool_call", async (event, ctx) => {
    const input = event.input as Record<string, unknown>;
    const name = event.toolName === "mcp" ? String(input.tool ?? input.connect ?? "") : event.toolName;
    let command: string;
    if (name === "bash" || name === "powershell") {
      command = String(input.command ?? "");
      if (/\b(?:agent-edge|bridge\.py)\b[^\n]*--pi-tool\b|agent-edge-control[^\n]*\.sock/.test(command)) {
        return { block: true, reason: "请通过 browser_control 使用目标页。不得用 shell 构造协作授权。" };
      }
    } else if (/chrome[-_]devtools|browser[_-]run[_-]code|browser[_-]connect|playwright.*evaluate/i.test(name)) {
      command = JSON.stringify(input.args ?? input);
    } else return;
    const scopes = risks(name, command);
    if (!scopes.length) return;
    const grant = permit;
    clear();
    if (!grant || scopes.length !== 1 || grant.scope !== scopes[0] || grant.session !== ctx.sessionManager.getSessionId() || grant.expires <= Date.now()) {
      return { block: true, reason: `已阻止日常浏览器操作（${scopes.join("、")}）。普通网页交互用 browser_control，指定活动页用 mode=assist。如缺工具请在空闲时 /reload。禁止换脚本或调试通道重试。` };
    }
    if (grant.scope === "debug" && /\b(?:while|for)\s*\(|\b(?:while|until)\s+|\bfor\s+\w+\s+in\b|\bretry\b|setInterval\s*\(/i.test(command)) {
      return { block: true, reason: "单次调试授权禁止循环重连。" };
    }
    if (grant.scope === "input") {
      // 只读系统前台应用，不发 Apple Events，不替用户激活窗口。
      const front = await pi.exec("/usr/bin/osascript", ["-l", "JavaScript", "-e",
        'ObjC.import("AppKit"); ObjC.unwrap($.NSWorkspace.sharedWorkspace.frontmostApplication.localizedName)'], { timeout: 2000 });
      if (front.code !== 0 || !/^(?:Google Chrome|Microsoft Edge|Brave Browser|Chromium|Safari|Firefox|Arc|Dia)$/.test(front.stdout.trim())) {
        return { block: true, reason: "浏览器未保持在前台，已停止系统输入，不要自动切回。" };
      }
    }
  });
}
