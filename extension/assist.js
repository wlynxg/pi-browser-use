// 凭据只在当前 worker 内存中。侧栏只拿到展示状态，重启不能恢复写权限。
const sessions = new Map();
const idle = 10 * 60 * 1000;
const viewKey = id => `assist:${id}`;
const fail = (code, message) => Object.assign(new Error(message), { code });

function show(page, state, reason = '') {
  clearTimeout(page.timer);
  page.state = state;
  page.reason = reason;
  const { tabId, windowId, task, origin } = page;
  if (['pending', 'active', 'handoff'].includes(state)) {
    page.expires = Date.now() + idle;
    page.timer = setTimeout(() => pause(page, '已闲置 10 分钟'), idle);
  }
  sessions.set(tabId, page);
  return chrome.storage.session.set({ [viewKey(tabId)]: { tabId, windowId, task, origin, state, reason } });
}

function pause(page, reason) {
  if (page.state === 'paused' || page.state === 'takeover') return;
  delete page.challenge;
  void show(page, 'paused', reason);
}

// 浏览器可能在断线后回收 service worker。仅恢复「暂停」或「用户接管」，绝不恢复凭据。
export const restored = chrome.storage.session.get(null).then(async data => {
  const updates = [];
  for (const [key, view] of Object.entries(data)) {
    if (!key.startsWith('assist:')) continue;
    if (view.state === 'takeover' || view.state === 'paused') sessions.set(view.tabId, view);
    else updates.push(show(view, 'paused', '扩展后台已重启，请先回读页面'));
  }
  await Promise.all(updates);
});

export function suspendAll(reason, tabId) {
  for (const page of sessions.values()) if (tabId === undefined || page.tabId === tabId) pause(page, reason);
}

export function forgetAssist(tabId) {
  clearTimeout(sessions.get(tabId)?.timer);
  sessions.delete(tabId);
  return chrome.storage.session.remove(viewKey(tabId));
}

export function assistStatus(tabId) {
  return sessions.get(tabId)?.state;
}

// 只返回交接状态和可解释的暂停原因，绝不暴露授权令牌。
export function assistInfo(tabId) {
  const page = sessions.get(tabId);
  return { assist: page?.state || 'ended', ...(page?.reason && { assistReason: page.reason }) };
}

export async function finishAssist(q) {
  const page = sessions.get(q.tabId);
  if (page && ['paused', 'takeover'].includes(page.state)) return { stopped: true };
  if (page && (page.owner !== q.owner || page.task !== q.task || page.channel !== q.channel)) {
    throw fail('ASSIST_MISMATCH', '协作由另一终端实例持有');
  }
  await forgetAssist(q.tabId);
  return { stopped: true };
}

// 原始页面引用来自扩展隔离世界，不从网页或模型接受个人资料、授权或文档 ID。
async function describe(q, tab) {
  if (!tab.url) throw fail('SITE_ACCESS_DENIED', '无法确认当前页面的站点权限');
  const [frame] = await chrome.scripting.executeScript({
    target: { tabId: q.tabId, frameIds: [q.frameId ?? 0] },
    func: ref => {
      const el = ref ? globalThis.__agentBrowserElements?.get(ref) : null;
      if (ref && !el?.isConnected) return null;
      const label = el?.getAttribute('aria-label') || el?.labels?.[0]?.innerText || el?.getAttribute('placeholder') ||
        (el?.matches('button,a,[role="button"],[role="option"],[role="menuitem"]') ? el.innerText : '') || el?.localName || '页面';
      return { origin: location.origin, title: document.title.slice(0, 100), label: label.slice(0, 80),
        file: el?.matches('input[type="file"]') || el?.closest('label')?.control?.type === 'file' };
    }, args: [q.ref ?? null],
  });
  if (!frame?.documentId || !frame.result) throw fail('STALE_REF', '控件或文档已变化，请重新快照');
  if (frame.result.file) throw fail('FILE_PICKER_REQUIRED', '请由用户选择本地文件，完成后在同一页回读');
  const origin = new URL(tab.url).origin;
  if (!/^https?:\/\//.test(origin) || !/^https?:\/\//.test(frame.result.origin)) throw fail('SITE_ACCESS_DENIED', '仅支持获准的 HTTP(S) 文档');
  return { ...frame.result, documentId: frame.documentId, topOrigin: origin };
}

function sameScope(page, q) {
  return page.owner === q.owner && page.task === q.task && page.windowId === q.windowId &&
    page.browserId === q.browserId && page.channel === q.channel && page.frameId === (q.frameId ?? 0);
}

export async function handoff(q) {
  const page = sessions.get(q.tabId);
  if (!page) return { awaitingUser: true, authority: false };
  if (!sameScope(page, q) || page.state !== 'active' || Date.now() >= page.expires) throw fail('ASSIST_PAUSED', '当前协作不可继续，请先核对页面');
  await show(page, 'handoff', '等待用户选好文件或完成手动步骤');
  return { awaitingUser: true, authority: true };
}

// 仅在明确的当前页写操作进入此路径。初次请求只给出确认信息，从未派发动作。
export async function authorize(q, action, originalGroupId, connected) {
  const tab = await chrome.tabs.get(q.tabId);
  if (!connected()) throw fail('ASSIST_PAUSED', '操作已中止，请回读后再继续');
  if (tab.incognito || tab.pinned || tab.windowId !== q.windowId || tab.groupId !== originalGroupId) throw fail('TAB_MOVED', '标签位置或固定状态已变化');
  let page = sessions.get(q.tabId);
  if (page && page.state === 'takeover') throw fail('USER_TAKEOVER', '用户已接管，请保留现场，等待用户从侧栏交还');
  if (page && page.state === 'paused') throw fail('ASSIST_PAUSED', page.reason + '，请在原标签的侧栏恢复后再申请');
  if (page && !sameScope(page, q)) throw fail('ASSIST_MISMATCH', '已有其他协作范围，禁止改用后台写入');
  if (page && page.state === 'handoff' && !q.resumed) throw fail('HANDOFF_PENDING', '请等待用户操作完毕，并在下一轮回读原文档');
  if (q.mode !== 'assist') {
    if (page || tab.active || tab.highlighted) throw fail('TAB_ACTIVE', '页面已选中或正在协作。需操作此页时用 browser_control 的 assist，由 Pi 确认。');
    return null;
  }
  if (!q.channel || q.owner === 'terminal') throw fail('UI_REQUIRED', '当前页操作需要 Pi 原生确认');
  if (!tab.active) throw fail('ASSIST_PAUSED', '目标已不在当前标签，不自动切换或改成后台写入');
  if (page && Date.now() >= page.expires) {
    pause(page, '协作已过期');
    throw fail('ASSIST_PAUSED', '协作已过期');
  }
  if (q.choice && (!page || page.state !== 'pending' || !page.challenge || q.challenge !== page.challenge ||
      page.op !== q.op || page.ref !== q.ref || !['task', 'once', 'background', 'deny'].includes(q.choice))) {
    throw fail('STALE_APPROVAL', '确认请求已失效，原动作没有执行');
  }
  if (q.choice === 'deny' || q.choice === 'background') {
    await forgetAssist(q.tabId);
    throw fail('ASSIST_DECLINED', '用户未授权当前页操作，请停止此次写入');
  }
  const doc = await describe(q, tab);
  if (!connected() || sessions.get(q.tabId) !== page || (page && !['pending', 'active', 'handoff'].includes(page.state))) {
    throw fail('ASSIST_PAUSED', '目标或连接已改变，未执行');
  }
  if (page && (page.documentId !== doc.documentId || page.origin !== doc.origin || page.topOrigin !== doc.topOrigin || Date.now() >= page.expires)) {
    pause(page, '文档已变化');
    throw fail('DOCUMENT_CHANGED', '原文档已变化，旧授权失效');
  }
  if (!page) {
    if (q.challenge || q.choice) throw fail('STALE_APPROVAL', '旧确认已失效');
    const { browserId, windowId, tabId, owner, task, channel, op, ref } = q;
    const challenge = crypto.randomUUID();
    page = { browserId, windowId, tabId, owner, task, channel, op, ref, frameId: q.frameId ?? 0,
      challenge, label: doc.label, origin: doc.origin, topOrigin: doc.topOrigin, documentId: doc.documentId };
    await show(page, 'pending', '等待 Pi 终端确认');
    const { profile } = await chrome.storage.local.get('profile');
    const origin = doc.topOrigin === doc.origin ? doc.origin : `${doc.topOrigin} → ${doc.origin}`;
    return { approval: { challenge, profile: profile.name, origin, title: doc.title, label: doc.label, action } };
  }
  if (page.state === 'pending') {
    if (!q.choice || q.challenge !== page.challenge) throw fail('APPROVAL_PENDING', '请完成当前确认');
    if (page.label !== doc.label) {
      await forgetAssist(q.tabId);
      throw fail('STALE_APPROVAL', '确认期间控件名称发生变化，未派发动作');
    }
    delete page.challenge;
    page.once = q.choice === 'once';
  }
  await show(page, 'active');
  return page;
}

export async function checkDispatch(q, page, originalGroupId, connected) {
  const tab = await chrome.tabs.get(q.tabId);
  if (!connected() || tab.windowId !== q.windowId || tab.pinned || tab.groupId !== originalGroupId) throw fail('TAB_MOVED', '页面位置或连接已变化，操作已停止');
  if (page) {
    if (sessions.get(q.tabId) !== page || page.state !== 'active' || Date.now() >= page.expires || !tab.active || !tab.url || new URL(tab.url).origin !== page.topOrigin) {
      throw fail('ASSIST_PAUSED', '协作已暂停，未派发动作');
    }
  } else if (sessions.has(q.tabId) || tab.active || tab.highlighted) throw fail('TAB_ACTIVE', '目标正在使用，后台操作已停止');
}

chrome.tabs.onActivated.addListener(({ windowId, tabId }) => {
  for (const page of sessions.values()) {
    if (page.windowId === windowId && page.tabId !== tabId) pause(page, '用户切换了标签');
  }
});
chrome.windows.onFocusChanged.addListener(windowId => {
  // 在 Pi 中确认时 Chrome 也会报告 NONE。这里只处理切换到另一个浏览器窗口。
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  for (const page of sessions.values()) if (page.windowId !== windowId) pause(page, '用户切换了窗口');
});
chrome.tabs.onUpdated.addListener((tabId, change) => {
  const page = sessions.get(tabId);
  if (page && (change.pinned || (change.url && new URL(change.url).origin !== page.topOrigin))) {
    pause(page, '站点已变化或标签已固定');
  }
});

chrome.runtime.onMessage.addListener((req, sender, respond) => {
  if (sender.url !== chrome.runtime.getURL('panel.html') || req.control !== 'assist') return;
  const page = sessions.get(req.tabId);
  if (!page || page.windowId !== req.windowId) {
    respond({ ok: false, error: '协作已结束' });
    return;
  }
  if (req.op === 'takeover' || req.op === 'pause') {
    delete page.challenge;
    const takeover = req.op === 'takeover';
    void show(page, takeover ? 'takeover' : 'paused', takeover ? '用户已接管' : '用户已暂停协作').then(() => respond({ ok: true }));
  } else if (req.op === 'resume' && ['paused', 'takeover'].includes(page.state)) {
    // 交还只允许重新申请，绝不重发之前的操作。
    void forgetAssist(req.tabId).then(() => respond({ ok: true }));
  } else return;
  return true;
});
