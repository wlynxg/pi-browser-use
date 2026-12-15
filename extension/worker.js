import { interact } from './page.js';
import { markTab } from './activity.js';
import { installConnection, protocol } from './connection.js';
import { authorize, checkDispatch, assistInfo, assistStatus, finishAssist, forgetAssist, handoff, restored, suspendAll } from './assist.js';

const actions = { frames: '检查框架', snapshot: '读取页面', wait: '等待页面', read: '读取元素', click: '点击', fill: '填写', select: '选择选项', scroll: '滚动', hover: '悬停', key: '页面按键' };
const writes = new Set(['click', 'fill', 'select', 'scroll', 'hover', 'key']);
const panelURL = chrome.runtime.getURL('panel.html');
const tabKey = id => `taskTab:${id}`;
const failure = (code, message) => Object.assign(new Error(message), { code });

// 页面操作按标签排队。窗口内的短记录更新另行串行，避免两个结果互相覆盖。
const running = new Map();
let history = Promise.resolve();
function logActivity(q, ok) {
  const key = `activity:${q.windowId}`;
  const entry = { time: Date.now(), op: q.op, task: q.task, tabId: q.tabId, ok };
  history = history.then(async () => {
    const events = (await chrome.storage.session.get(key))[key] || [];
    await chrome.storage.session.set({ [key]: [...events, entry].slice(-24) });
  }).catch(error => console.warn('无法记录浏览器操作', error));
  return history;
}

async function withActivity(q, beforeDispatch) {
  const { windowId, tabId, task, op } = q;
  const action = actions[op];
  if (!action) throw failure('INVALID_ARGUMENT', '未知命令');
  const { profile } = await chrome.storage.local.get('profile');
  const markers = profile?.markers === true;
  const token = crypto.randomUUID();
  const key = `current:${windowId}`;
  // 标签可能在导航中消失，装饰失败不影响操作结果。
  const mark = phase => chrome.scripting.executeScript({ target: { tabId }, func: markTab, args: [phase, token, action] }).catch(() => {});
  try {
    running.set(token, { windowId, tabId, task, action });
    await chrome.storage.session.set({ [key]: running.get(token) });
    if (markers) await mark('start');
    if (beforeDispatch) await beforeDispatch();
    const result = await operatePage(q, markers);
    if (markers) {
      await mark('recent');
      setTimeout(() => { void mark('clear'); }, 1500);
    }
    return result;
  } catch (error) {
    if (markers) await mark('clear');
    throw error;
  } finally {
    running.delete(token);
    const current = [...running.values()].filter(item => item.windowId === windowId).at(-1);
    if (current) await chrome.storage.session.set({ [key]: current });
    else await chrome.storage.session.remove(key);
  }
}

function webURL(value) {
  let url;
  try { url = new URL(value); } catch { throw failure('INVALID_ARGUMENT', '需要 HTTP(S) URL'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw failure('INVALID_ARGUMENT', '需要无凭据的 HTTP(S) URL');
  return url;
}

async function windows(site) {
  const origin = site == null ? null : webURL(site).origin;
  const wins = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] });
  return wins.filter(w => !w.incognito).map(w => {
    const tabs = [];
    for (const t of w.tabs) {
      const entry = { tabId: t.id, active: t.active, groupId: t.groupId, pinned: t.pinned };
      if (origin) {
        if (!t.url || new URL(t.url).origin !== origin) continue;
        entry.origin = origin;
        entry.title = (t.title || '').replace(/[\r\n\t]/g, ' ').slice(0, 100);
      }
      tabs.push(entry);
    }
    return { windowId: w.id, focused: w.focused, tabs };
  }).filter(w => !origin || w.tabs.length);
}

async function run(q, connected) {
  const { op, windowId, tabId, owner } = q;
  if (op === 'capabilities') return { version: chrome.runtime.getManifest().version, protocol,
    snapshots: ['auto', 'dialog', 'page', 'text'], parallelTabs: true,
    actions: [...Object.keys(actions), 'handoff', 'finish'], modes: ['background', 'assist'],
    idleMinutes: 10, approval: 'pi-select', filePicker: 'user', nativeInput: false, cdp: false };
  if (op === 'windows') return windows(q.site);
  const task = q.task?.trim();
  if (!Number.isInteger(windowId) || !task || task.length > 80) throw failure('INVALID_ARGUMENT', '需要任务名和窗口 ID');
  const win = await chrome.windows.get(windowId, { populate: true }).catch(() => null);
  if (!win) throw failure('WINDOW_NOT_FOUND', '目标个人资料中找不到该窗口，请核对 browserId');
  if (win.incognito || win.type !== 'normal') throw failure('WINDOW_UNSUPPORTED', '需要普通窗口');
  // 任务只保存在扩展会话中。原生分组只读，用来识别用户移动过的标签。
  const records = await chrome.storage.session.get(win.tabs.map(t => tabKey(t.id)));
  function record(t) {
    const item = records[tabKey(t.id)];
    return item?.windowId === windowId && t.groupId === item.originalGroupId ? item : undefined;
  }
  if (op === 'status') {
    const tabs = [];
    for (const t of win.tabs) {
      const item = record(t);
      if (item?.owner === owner && item.task === task) {
        tabs.push({ tabId: t.id, active: t.active, createdByTask: item.created, assist: assistStatus(t.id) || 'off' });
      }
    }
    return { title: task, groupId: null, focused: win.focused, tabs };
  }

  const tab = win.tabs.find(t => t.id === tabId);
  if (op !== 'open' && !tab) throw failure('TAB_NOT_FOUND', '目标窗口中找不到该标签');
  const item = tab && record(tab);
  const owned = item && item.owner === owner && item.task === task;
  if (!connected()) throw failure('BROWSER_PAUSED', '终端操作已暂停或超时');
  if (op === 'attach' || op === 'open') {
    const created = op === 'open';
    let target;
    if (created) {
      const url = webURL(q.url);
      target = await chrome.tabs.create({ windowId, active: false, url: url.href });
    } else {
      if (owned) return { title: task, groupId: null, tabId, active: tab.active, createdByTask: item.created, assist: assistStatus(tabId) || 'off' };
      const handedOff = item?.owner === 'panel' && item.handoff && item.task === task && !item.created;
      if (item && !handedOff) throw failure('TAB_IN_USE', '标签已由其他任务绑定，请另开后台页');
      if (tab.pinned || tab.incognito) throw failure('TAB_UNSUPPORTED', '固定或无痕标签不可绑定');
      target = tab;
    }
    try {
      const binding = { owner, task, windowId, originalGroupId: target.groupId, created, handoff: owner === 'panel' && q.handoff === true };
      await chrome.storage.session.set({ [tabKey(target.id)]: binding });
      return { title: task, groupId: null, tabId: target.id, active: target.active, createdByTask: created };
    } catch (error) {
      if (created) {
        const live = await chrome.tabs.get(target.id).catch(() => null);
        if (live && live.windowId === windowId && live.groupId === -1
            && !live.active && !live.highlighted && !live.audible && !live.pinned) await chrome.tabs.remove(live.id);
      }
      throw error;
    }
  }
  if (!owned) throw failure('TAB_NOT_OWNED', '标签不属于当前会话任务，或已被移动');
  if (op === 'finish') return finishAssist(q);
  if (op === 'handoff') return handoff(q);
  if (op === 'close') {
    if (assistStatus(tabId)) throw failure('TAB_IN_USE', '页面处于协作、暂停或接管状态，已保留');
    if (!item.created) throw failure('TAB_BORROWED', '只能关闭当前任务通过 open 创建的标签');
    if (q.bulkClose) {
      // 只返回是否存在编辑痕迹，不收集字段值。批量操作遇到可疑草稿即停。
      const frames = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: () => {
        for (const field of document.querySelectorAll('input:not([type="hidden"]),textarea,select,[contenteditable]')) {
          if (field.isContentEditable && field.innerText.trim()) return true;
          if (field instanceof HTMLSelectElement) {
            const defaultIndex = [...field.options].findIndex(o => o.defaultSelected);
            if (field.multiple ? [...field.options].some(o => o.selected !== o.defaultSelected) : field.selectedIndex !== Math.max(defaultIndex, 0)) return true;
          } else if (field.matches('input[type="checkbox"],input[type="radio"]')) {
            if (field.checked !== field.defaultChecked) return true;
          } else if (field.value !== field.defaultValue) return true;
        }
        return false;
      } }).catch(() => null);
      if (!frames?.length || frames.some(frame => frame.result !== false)) throw failure('DRAFT_POSSIBLE', '可能存在编辑内容或页面无法核验，已保留。请先核对现场');
    }
    const live = await chrome.tabs.get(tabId);
    if (live.active || live.highlighted || live.pinned || live.audible || live.windowId !== windowId || live.groupId !== -1) {
      throw failure('TAB_IN_USE', '标签正在使用、已移动或已加入浏览器分组，已保留');
    }
    if (!connected()) throw failure('BROWSER_PAUSED', '终端操作已暂停或超时，已保留标签');
    await chrome.tabs.remove(tabId);
    await chrome.storage.session.remove(tabKey(tabId));
    return { closed: tabId };
  }
  if (op === 'release') {
    if (item.created) throw failure('TAB_CREATED', '自建页请保留或按归属关闭');
    if (['paused', 'takeover'].includes(assistStatus(tabId))) throw failure('ASSIST_PAUSED', '请保留当前现场，用户可在侧栏交还此页');
    await finishAssist(q);
    await chrome.storage.session.remove(tabKey(tabId));
    return { released: tabId };
  }
  if (!writes.has(op)) {
    if (op === 'read' && !q.ref) throw failure('REF_REQUIRED', 'read 需要元素 ref，查看正文请使用 snapshot 的 text 视图');
    return withActivity(q);
  }
  if (!['background', 'assist'].includes(q.mode ?? 'background') || (['fill', 'select', 'key'].includes(op) && typeof q.value !== 'string')) {
    throw failure('INVALID_ARGUMENT', '无效的页面操作参数');
  }
  if (typeof q.ref !== 'string' || !q.ref) throw failure('INVALID_ARGUMENT', '操作需要最新快照中的 ref');
  const page = await authorize(q, actions[op], item.originalGroupId, connected);
  if (page?.approval) throw Object.assign(failure('ASSIST_REQUIRED', '当前页面需要用户确认，尚未执行动作'), { approval: page.approval });
  try {
    const target = page ? { ...q, documentId: page.documentId } : q;
    return await withActivity(target, () => checkDispatch(q, page, item.originalGroupId, connected));
  } finally {
    if (page?.once && page.state === 'active') await forgetAssist(tabId);
  }
}

async function operatePage(q, markers) {
  const { op, tabId } = q;
  const frameId = q.frameId ?? 0;
  if (!Number.isInteger(frameId) || frameId < 0 || (['fill', 'select', 'wait'].includes(op) && typeof q.value !== 'string')) {
    throw failure('INVALID_ARGUMENT', '无效的框架或文本参数');
  }
  try {
    if (op === 'frames') {
      const results = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: () => ({ path: location.pathname, title: globalThis.__agentBrowserActivity?.title === document.title ? globalThis.__agentBrowserActivity.original : document.title }) });
      return results.filter(r => r.result).map(r => ({ frameId: r.frameId, ...r.result }));
    }
    const target = q.documentId ? { tabId, documentIds: [q.documentId] } : { tabId, frameIds: [frameId] };
    const options = { panel: q.owner === 'panel', markers, waitFor: q.waitFor ?? null, returnSnapshot: Boolean(q.returnSnapshot),
      view: q.view, query: q.query, offset: q.offset, limit: q.limit,
      mode: q.owner === 'panel' ? 'panel' : q.mode || 'background', deadline: q.deadline ?? null };
    const [frame] = await chrome.scripting.executeScript({ target, func: interact, args: [op, q.ref ?? null, q.value ?? null, options] });
    if (!frame?.result) throw failure('PAGE_UNAVAILABLE', '文档已变化或页面不可用，先回读，不重发动作');
    if (frame.result.error) throw Object.assign(failure(frame.result.code, frame.result.error), { result: frame.result });
    return { ...frame.result, frameId: frame.frameId };
  } catch (error) {
    if (error.code) throw error;
    if (/Cannot access|permission|not allowed/i.test(error.message)) throw failure('SITE_ACCESS_DENIED', '目标页面不允许注入，请核对站点授权');
    throw failure('PAGE_UNAVAILABLE', error.message);
  }
}

async function runPanelDocument(q) {
  const tab = await chrome.tabs.get(q.tabId);
  if (tab.incognito || tab.windowId !== q.windowId || tab.groupId !== q.originalGroupId) throw failure('TAB_MOVED', '标签已换窗口或分组，请重新发送');
  const item = (await chrome.storage.session.get(tabKey(tab.id)))[tabKey(tab.id)];
  if (item?.windowId === tab.windowId && item.originalGroupId === tab.groupId && item.owner !== 'panel') throw failure('TAB_IN_USE', '标签已由终端任务绑定');
  if (writes.has(q.op) && !tab.active) throw failure('ASSIST_PAUSED', '附加页已切走，侧栏写入已暂停');
  return withActivity(q);
}

const pending = new Map();
function execute(q, connected = () => true) {
  const key = q.tabId ?? `window:${q.windowId}`;
  const result = (pending.get(key) ?? restored).then(async () => {
    if (!connected()) throw failure('BROWSER_PAUSED', '后台控制已停止');
    let ok = false;
    let waiting = false;
    try {
      const handler = q.owner === 'panel' && q.op !== 'attach' ? runPanelDocument : run;
      const data = await handler(q, connected);
      ok = true;
      return { ok, result: data, ...assistInfo(q.tabId) };
    } catch (error) {
      waiting = error.code === 'ASSIST_REQUIRED';
      throw error;
    } finally {
      if (!waiting && q.windowId && q.task && q.op !== 'finish') await logActivity(q, ok);
    }
  }).catch(error => ({ ok: false, code: error.code || 'BROWSER_ERROR', error: error.message,
    approval: error.approval, result: error.result, ...assistInfo(q.tabId) }));
  // 超时只结束请求方等待，同一标签仍等已派发的操作结束，避免晚到的写入越过后续动作。
  pending.set(key, result);
  void result.then(() => { if (pending.get(key) === result) pending.delete(key); });
  if (!q.deadline) return result;
  let timer;
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve({ ok: false, code: 'RESULT_UNKNOWN', error: '页面超时，请先回读，不重发动作' }), Math.max(0, q.deadline - Date.now()));
  });
  return Promise.race([result, timeout]).finally(() => clearTimeout(timer));
}

chrome.runtime.onMessage.addListener((req, sender, respond) => {
  if (sender.url !== panelURL || req.control) return;
  if (req.op !== 'attach' && !(typeof req.documentId === 'string' && (['snapshot', 'read', 'wait'].includes(req.op) || writes.has(req.op)))) return;
  execute({ ...req, owner: 'panel' }).then(respond);
  return true;
});
// 用户换窗口或调整原生分组后撤销旧归属，移回原位置也不会恢复关闭权。
function forgetTab(tabId) {
  void forgetAssist(tabId);
  void chrome.storage.session.remove(tabKey(tabId));
}
chrome.tabs.onRemoved.addListener(forgetTab);
chrome.tabs.onDetached.addListener(forgetTab);
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.groupId !== undefined) forgetTab(tabId);
});
chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  chrome.contextMenus.removeAll(() => chrome.contextMenus.create({ id: 'agent-panel', title: '打开 Agent 任务面板', contexts: ['page'] }));
});
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'agent-panel' && tab?.windowId != null) chrome.sidePanel.open({ windowId: tab.windowId });
});
installConnection(execute, suspendAll);
