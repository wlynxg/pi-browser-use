const result = document.querySelector('#result');
const dialog = document.querySelector('#binding-dialog');
document.querySelector('#open-binding').onclick = () => {
  document.querySelector('#actions').hidePopover();
  document.querySelector('.more').focus();
  dialog.showModal();
  document.querySelector('#task').focus();
};
document.querySelector('.close').onclick = () => dialog.close();
async function setupEnvironment(windowId) {
  const field = id => document.getElementById(`env-${id}`);
  const states = { connecting: '正在连接', online: '终端已连接', offline: '连接失败', paused: '已暂停', disconnected: '已断开' };
  let profile, connection, busy = false;
  function render() {
    if (!profile || !connection) return;
    const { state, product, error } = connection;
    const linked = state === 'online' || state === 'paused';
    field('name').textContent = profile.name;
    field('id').textContent = profile.browserId;
    field('id').title = product;
    field('state').textContent = states[state];
    field('state').className = state === 'online' ? 'success' : state === 'offline' ? 'failure' : '';
    field('error').textContent = error || '';
    field('pause').textContent = profile.paused ? '恢复终端操作' : '暂停终端操作';
    field('connect').textContent = linked ? '断开连接' : '重新连接';
    field('pause').disabled = busy || !linked;
    field('connect').disabled = busy || state === 'connecting';
    field('save').disabled = busy;
  }
  async function send(op) {
    if (busy) return;
    busy = true;
    field('feedback').textContent = '';
    render();
    try {
      const reply = await chrome.runtime.sendMessage({ control: 'profile', op, name: field('label').value, markers: field('markers').checked });
      if (!reply?.ok) throw Error(reply?.error || '无法连接扩展后台');
      if (op === 'settings') field('feedback').textContent = '已保存个人资料设置';
    } catch (error) {
      field('feedback').textContent = error.message;
    } finally {
      busy = false;
      render();
    }
  }
  async function showTasks() {
    const tabs = await chrome.tabs.query({ windowId });
    const records = await chrome.storage.session.get(tabs.map(t => `taskTab:${t.id}`));
    const tasks = new Map();
    for (const tab of tabs) {
      const item = records[`taskTab:${tab.id}`];
      if (item?.windowId !== windowId || item.originalGroupId !== tab.groupId) continue;
      const key = `${item.owner}:${item.task}`;
      const task = tasks.get(key) || { name: item.task, ids: [] };
      task.ids.push(tab.id);
      tasks.set(key, task);
    }
    const items = [...tasks.values()].map(task => {
      const li = document.createElement('li');
      li.textContent = `${task.name} · ${task.ids.length} 个标签`;
      li.title = `标签 ID ${task.ids.join('、')}`;
      return li;
    });
    if (items.length) field('tasks').replaceChildren(...items);
    else field('tasks').textContent = '暂无绑定任务';
  }
  const details = document.getElementById('environment');
  details.ontoggle = () => { if (details.open) void showTasks(); };
  field('form').onsubmit = event => { event.preventDefault(); void send('settings'); };
  field('pause').onclick = () => send(profile.paused ? 'resume' : 'pause');
  field('connect').onclick = () => send(['online', 'paused'].includes(connection.state) ? 'disconnect' : 'connect');
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.profile) {
      const next = changes.profile.newValue;
      if (next.name !== profile?.name) field('label').value = next.name;
      if (next.markers !== profile?.markers) field('markers').checked = next.markers;
      profile = next;
      render();
    }
    if (area === 'session' && changes.connection) {
      connection = changes.connection.newValue;
      render();
    }
    if (area === 'session' && details.open && Object.keys(changes).some(k => k.startsWith('taskTab:'))) void showTasks();
  });
  await send('info');
  profile = (await chrome.storage.local.get('profile')).profile;
  connection = (await chrome.storage.session.get('connection')).connection;
  if (!profile || !connection) throw Error('未能读取个人资料，请重新加载插件');
  field('label').value = profile.name;
  field('markers').checked = profile.markers;
  render();
}

async function setupAssist(windowId) {
  const area = document.getElementById('cooperation');
  const list = document.getElementById('assist-pages');
  const notice = document.getElementById('assist-notice');
  const pages = new Map();
  const currentKey = `current:${windowId}`;
  let current;
  function button(page, title, op) {
    const el = document.createElement('button');
    el.type = 'button';
    el.textContent = title;
    if (op === 'pause') el.className = 'secondary';
    el.onclick = async () => {
      el.disabled = true;
      try {
        const reply = await chrome.runtime.sendMessage({ control: 'assist', op, tabId: page.tabId, windowId });
        if (!reply?.ok) throw Error(reply?.error || '未收到扩展响应');
        notice.textContent = '';
      } catch (error) {
        notice.textContent = error.message;
      } finally { el.disabled = false; }
    };
    return el;
  }
  function render() {
    area.hidden = pages.size === 0;
    const sections = [...pages.values()].map(page => {
      const section = document.createElement('section');
      const name = document.createElement('strong');
      name.textContent = page.task;
      const site = document.createElement('p');
      site.className = 'meta';
      site.textContent = `${page.origin} · 标签 ${page.tabId}`;
      const state = document.createElement('p');
      state.textContent = page.reason || (current?.tabId === page.tabId ? `正在${current.action}` : '已授权，等待下一步');
      const row = document.createElement('div');
      row.className = 'env-row';
      if (page.state === 'paused' || page.state === 'takeover') row.append(button(page, '交还此页，下次操作重新确认', 'resume'));
      else row.append(button(page, '暂停操作', 'pause'), button(page, '我来接管', 'takeover'));
      section.append(name, site, state, row);
      return section;
    });
    list.replaceChildren(...sections);
  }
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'session') return;
    let changed = false;
    for (const [key, change] of Object.entries(changes)) {
      if (key === currentKey) { current = change.newValue; changed = true; }
      if (!key.startsWith('assist:')) continue;
      if (change.newValue?.windowId === windowId) pages.set(key, change.newValue);
      else pages.delete(key);
      changed = true;
    }
    if (changed) render();
  });
  const tabs = await chrome.tabs.query({ windowId });
  const data = await chrome.storage.session.get([currentKey, ...tabs.map(t => `assist:${t.id}`)]);
  current = data[currentKey];
  for (const [key, page] of Object.entries(data)) {
    if (key.startsWith('assist:') && page.windowId === windowId) pages.set(key, page);
  }
  render();
}

async function start() {
  const { id: windowId } = await chrome.windows.getCurrent();
  await setupEnvironment(windowId);
  await setupAssist(windowId);
  const key = `activity:${windowId}`;
  const currentKey = `current:${windowId}`;
  function showCurrent(entry) {
    document.querySelector('#current').classList.toggle('active', Boolean(entry));
    document.querySelector('#current').textContent = entry ? `${entry.task} · 标签 ${entry.tabId} · 正在${entry.action}` : '空闲';
  }
  function render(events) {
    const items = [...events].reverse().map(e => {
      const li = document.createElement('li');
      const title = document.createElement('div');
      title.className = 'event-title';
      const task = document.createElement('strong');
      task.textContent = e.task;
      const status = document.createElement('span');
      status.className = e.ok ? 'success' : 'failure';
      status.textContent = e.ok ? '成功' : '失败';
      title.append(task, status);
      const meta = document.createElement('p');
      meta.className = 'meta';
      meta.textContent = [e.op, e.tabId && `标签 ${e.tabId}`, new Date(e.time).toLocaleTimeString()].filter(Boolean).join(' · ');
      li.append(title, meta);
      return li;
    });
    document.querySelector('#empty').hidden = items.length > 0;
    document.querySelector('#events').replaceChildren(...items);
  }
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && currentKey in changes) showCurrent(changes[currentKey].newValue);
    if (area === 'session' && key in changes) render(changes[key].newValue || []);
  });
  const initial = await chrome.storage.session.get([key, currentKey]);
  render(initial[key] || []);
  showCurrent(initial[currentKey]);
  const bind = document.querySelector('#bind');
  bind.disabled = false;
  document.querySelector('#binding-form').onsubmit = async event => {
    event.preventDefault();
    if (bind.disabled) return;
    bind.disabled = true;
    try {
      const [tab] = await chrome.tabs.query({ windowId, active: true });
      const reply = await chrome.runtime.sendMessage({ op: 'attach', handoff: true, windowId, tabId: tab.id, task: document.querySelector('#task').value });
      result.classList.toggle('error', !reply.ok);
      result.textContent = reply.ok ? `${reply.result.title} · 窗口 ${windowId} · 标签 ${tab.id}` : reply.error;
    } catch (e) {
      result.className = 'error';
      result.textContent = e.message;
    } finally {
      bind.disabled = false;
    }
  };
}
start().catch(e => {
  const error = document.querySelector('#init-error');
  error.hidden = false;
  error.textContent = e.message;
});
