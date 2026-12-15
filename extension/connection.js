// storage.local 只在本个人资料内保存。名称可以改，路由始终使用首次生成的 ID。
export const protocol = 3;
const HOST = 'dev.agent.browser_control';
const ALARM = 'connect';
const product = navigator.userAgentData?.brands.find(b => b.brand === 'Microsoft Edge' || b.brand === 'Google Chrome')?.brand || 'Chromium';
let profile;
let channel;
let state = 'connecting';
let handshake;

async function display(next, error = '') {
  state = next;
  await chrome.storage.session.set({ connection: { state, error, product } });
}

async function announce() {
  const port = channel;
  if (!port) return;
  const wins = await chrome.windows.getAll({ windowTypes: ['normal'] });
  if (channel !== port) return;
  port.postMessage({ type: 'profile', browserId: profile.browserId, name: profile.name, product,
    version: chrome.runtime.getManifest().version, protocol,
    paused: profile.paused, windows: wins.filter(w => !w.incognito).length });
}

function detach() {
  clearTimeout(handshake);
  const port = channel;
  channel = undefined;
  port?.disconnect();
}

export function installConnection(handle, suspend) {
  async function connect() {
    if (channel || profile.disconnected) return;
    await display('connecting');
    if (channel || profile.disconnected) return;
    try {
      const port = chrome.runtime.connectNative(HOST);
      channel = port;
      port.onDisconnect.addListener(() => {
        const reason = chrome.runtime.lastError?.message;
        if (port !== channel) return;
        const wasOnline = state === 'online' || state === 'paused';
        suspend('连接中断');
        detach();
        // 仅意外断线恢复一次。首次握手失败留在侧栏，不循环唤醒主机。
        void display('offline', reason || '本机连接已关闭');
        if (wasOnline) void chrome.alarms.create(ALARM, { delayInMinutes: 1 });
      });
      port.onMessage.addListener(async message => {
        if (port !== channel) return;
        if (message.type === 'hostError') {
          suspend('本机桥接异常');
          detach();
          await display('offline', message.error);
          return;
        }
        if (message.type === 'ready' && message.browserId === profile.browserId) {
          clearTimeout(handshake);
          if (message.protocol !== protocol) {
            detach();
            await display('offline', '桥接版本不一致，请同步更新本机主机后重新连接');
            return;
          }
          await display(profile.paused ? 'paused' : 'online');
          return;
        }
        let reply;
        if (message.browserId !== profile.browserId || !/^(?:terminal|[a-f0-9]{64})$/.test(message.owner)) {
          reply = { ok: false, code: 'BROWSER_MISMATCH', error: '目标个人资料或会话无效' };
        } else if (profile.paused || state !== 'online') {
          reply = { ok: false, code: 'BROWSER_PAUSED', error: '后台控制未开启' };
        } else {
          // 主机等待上限 12 秒。先返回结果未知，不让一个被限流的页面拖断整个资料。
          const deadline = Date.now() + 9500;
          const connected = () => port === channel && !profile.paused && state === 'online' && Date.now() < deadline;
          reply = await handle({ ...message, deadline }, connected);
          if (reply.code === 'RESULT_UNKNOWN') suspend('操作超时，结果未知，请先回读', message.tabId);
        }
        if (port === channel) port.postMessage({ ...reply, requestId: message.requestId });
      });
      handshake = setTimeout(() => {
        if (port !== channel) return;
        detach();
        void display('offline', '桥接握手超时，请核对本机主机版本');
      }, 10000);
      await announce();
    } catch (error) {
      detach();
      await display('offline', error.message);
    }
  }

  const ready = chrome.storage.local.get('profile').then(async data => {
    profile = data.profile;
    if (!profile) {
      const browserId = crypto.randomUUID().replaceAll('-', '');
      profile = { browserId, name: `${product}-${browserId.slice(0, 6)}`, paused: false, disconnected: false, markers: false };
      await chrome.storage.local.set({ profile });
    }
    // 失败状态在同次浏览器会话内保留，普通窗口事件唤醒 worker 时不再自动重试。
    const { connection } = await chrome.storage.session.get('connection');
    if (profile.disconnected) await display('disconnected');
    else if (connection?.state === 'offline') state = 'offline';
    else await connect();
  });

  async function configure(req) {
    await ready;
    if (req.op === 'info') return;
    const next = { ...profile };
    if (req.op === 'settings') {
      const name = req.name.trim();
      if (!name || name.length > 40 || /[\p{C}\p{Zl}\p{Zp}]|^[a-f0-9]{32}$/u.test(name)) throw Error('请填写 1～40 个可见字符，不能使用个人资料 ID');
      next.name = name;
      next.markers = req.markers === true;
    } else if (req.op === 'pause') next.paused = true;
    else if (req.op === 'resume') next.paused = false;
    else if (req.op === 'disconnect') next.disconnected = true;
    else if (req.op === 'connect') next.disconnected = false;
    else throw Error('未知设置');
    if (req.op === 'pause' || req.op === 'disconnect') suspend('用户已暂停终端操作');
    await chrome.storage.local.set({ profile: next });
    profile = next;
    if (profile.disconnected) {
      detach();
      await chrome.alarms.clear(ALARM);
      await display('disconnected');
    } else if (!channel) {
      if (req.op === 'connect') {
        await chrome.alarms.clear(ALARM);
        await connect();
      }
    } else {
      if (state !== 'connecting') await display(profile.paused ? 'paused' : 'online');
      await announce();
    }
  }

  let updates = ready;
  chrome.runtime.onMessage.addListener((req, sender, respond) => {
    if (sender.url !== chrome.runtime.getURL('panel.html') || req.control !== 'profile') return;
    updates = updates.then(() => configure(req)).then(() => respond({ ok: true }), e => respond({ ok: false, error: e.message }));
    return true;
  });
  chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === ALARM) void ready.then(connect);
  });
  chrome.runtime.onStartup.addListener(() => { void ready.then(connect); });
  chrome.windows.onCreated.addListener(() => { void ready.then(announce); });
  chrome.windows.onRemoved.addListener(() => { void ready.then(announce); });
}
