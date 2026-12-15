import { imageDraft, encodeImage } from './chat-images.js';
import { notes, resetNotes, setupNotes, isPicking } from './annotations.js';

const $ = id => document.getElementById(id);
const actions = { snapshot: '读取页面', read: '查看元素', click: '点击元素', fill: '填写输入框', select: '选择选项', scroll: '滚动页面', hover: '悬停元素', key: '页面按键', wait: '等待页面' };
const status = $('chat-status');
const welcome = $('welcome');
const messages = $('messages');
const markdown = window.markdownit({ html: false, breaks: true }).disable('image');
function editorLink(href) {
  if (!/^\/(?!\/)/.test(href)) return null;
  try {
    const path = decodeURIComponent(href);
    if (/^\/\/|[\\\u0000-\u001f]/.test(path)) return null;
    const location = path.match(/(:\d+(?::\d+)?)$/)?.[1] || '';
    const filename = path.slice(0, path.length - location.length);
    return 'vscode://file' + filename.split('/').map(encodeURIComponent).join('/') + location;
  } catch { return null; }
}
markdown.validateLink = href => /^https?:\/\//i.test(href) || Boolean(editorLink(href));
markdown.renderer.rules.link_open = (tokens, index, options, env, renderer) => {
  const href = tokens[index].attrGet('href');
  const local = editorLink(href);
  if (local) {
    tokens[index].attrSet('href', local);
    tokens[index].attrSet('title', `用 VS Code 打开 ${decodeURIComponent(href)}`);
  } else {
    tokens[index].attrSet('target', '_blank');
  }
  tokens[index].attrSet('rel', 'noopener noreferrer');
  return renderer.renderToken(tokens, index, options);
};
let port, turn;
const input = $('message');
const images = imageDraft(input, $('image-draft'), syncDraft, showStatus);
function syncDraft() {
  $('send-message').disabled = isPicking() || (!input.value.trim() && !notes.size && !images.files.size);
}
setupNotes(syncDraft, showStatus);
input.addEventListener('input', syncDraft);
input.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    if (!turn && !$('send-message').disabled) $('composer').requestSubmit();
  }
});
for (const starter of document.querySelectorAll('.starters button')) {
  starter.onclick = () => {
    input.value = starter.textContent;
    syncDraft();
    input.focus();
  };
}

async function command(scope, args) {
  const reply = await chrome.runtime.sendMessage({ ...args, ...scope });
  if (!reply?.ok) throw Error(reply?.error || '无法操作页面，请重新附页');
  return reply.result;
}

async function captureCurrent(active) {
    const { id: windowId } = await chrome.windows.getCurrent();
    const [tab] = await chrome.tabs.query({ windowId, active: true });
    const [doc] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => {
      if (!['https:', 'http:'].includes(location.protocol)) throw Error('请选择普通网页');
      return document.title || location.hostname;
    } });
    if (!doc?.result || !doc.documentId) throw Error('无法附上此页面');
    if (active.notes.some(note => note.tabId !== tab.id || note.documentId !== doc.documentId)) throw Error('当前页面与标注不一致，请切回原页或移除标注');
    // 侧栏只附加本轮选中的文档，不给用户的标签创建任务绑定或浏览器分组。
    if (turn !== active) return;
    active.page = { windowId, tabId: tab.id, documentId: doc.documentId, originalGroupId: tab.groupId, task: `侧栏任务 ${tab.id}` };
    const snapshot = await command(active.page, { op: 'snapshot', view: 'auto', limit: 60 });
    return snapshot;
}

function bubble(role, text) {
  const item = document.createElement(role === 'assistant' ? 'div' : 'p');
  item.className = role;
  item.setAttribute('aria-label', role === 'user' ? '你' : 'Pi');
  if (role === 'user') item.innerHTML = markdown.renderInline(text);
  else item.textContent = text;
  welcome.remove();
  messages.append(item);
  messages.scrollTop = messages.scrollHeight;
  return item;
}
function renderReply(active) {
  if (!active?.reply) return;
  cancelAnimationFrame(active.frame);
  active.frame = 0;
  const follow = messages.scrollHeight - messages.clientHeight - messages.scrollTop < 24;
  active.reply.innerHTML = markdown.render(active.source);
  if (follow) messages.scrollTop = messages.scrollHeight;
}
function showStatus(text) {
  if (status.textContent !== text) status.textContent = text;
}
function finish(text) {
  renderReply(turn);
  $('pi-questions').replaceChildren();
  delete status.dataset.running;
  turn = null;
  status.textContent = text;
  $('send-message').hidden = false;
  $('stop').hidden = true;
  $('annotate').disabled = false;
  $('annotations').inert = false;
  syncDraft();
}
function showQuestion(event, channel) {
  const form = document.createElement('form');
  const label = document.createElement('label');
  label.textContent = [event.title, event.message].filter(Boolean).join('\n');
  form.append(label);
  let field;
  if (event.method !== 'confirm') {
    field = document.createElement(event.method === 'select' ? 'select' : 'textarea');
    if (event.method === 'select') {
      for (const option of event.options || []) field.add(new Option(option, option));
    } else {
      field.placeholder = event.placeholder || '';
      field.value = event.prefill || '';
    }
    label.append(field);
  }
  let timer;
  function answer(value) {
    clearTimeout(timer);
    if (form.isConnected && channel === port) channel.postMessage({ type: 'dialog_result', id: event.id, ...value });
    form.remove();
  }
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = '取消';
  cancel.onclick = () => answer({ cancelled: true });
  const accept = document.createElement('button');
  accept.textContent = '确认';
  form.onsubmit = e => { e.preventDefault(); answer(field ? { value: field.value } : { confirmed: true }); };
  form.append(cancel, accept);
  $('pi-questions').append(form);
  if (event.timeout > 0) timer = setTimeout(() => answer({ cancelled: true }), event.timeout);
}
function connect() {
  if (port) return port;
  const channel = chrome.runtime.connectNative('dev.agent.pi_chat');
  port = channel;
  channel.onDisconnect.addListener(() => {
    const error = chrome.runtime.lastError?.message;
    if (channel !== port) return;
    port = null;
    finish(error || '本机 Pi 已断开，下次发送将开启新会话');
  });
  channel.onMessage.addListener(async event => {
    const active = turn;
    if (channel !== port) return;
    if (event.type === 'dialog') { showQuestion(event, channel); return; }
    if (!active) return;
    if (event.type === 'text' || event.type === 'error') {
      showStatus(event.type === 'error' ? '模型请求失败' : '正在生成回复…');
      active.reply ??= bubble('assistant', '');
      active.source += event.text;
      if (!active.frame) active.frame = requestAnimationFrame(() => renderReply(active));
    } else if (event.type === 'activity') {
      showStatus(event.text);
    } else if (event.type === 'page') {
      renderReply(active);
      active.source = '';
      active.reply = null;
      const action = actions[event.args?.op] || '页面操作';
      const target = active.labels.get(event.args?.ref);
      const label = target ? `${action}「${target}」` : action;
      showStatus(`正在${label}…`);
      const step = bubble('step', `${label}中…`);
      let reply;
      try {
        if (!active.page) throw Error('此消息没有附加页面');
        const { op, ref, value, waitFor, returnSnapshot, view, query, offset, limit } = event.args;
        if (!Object.hasOwn(actions, op)) throw Error('不支持的页面操作');
        const write = !['snapshot', 'read', 'wait'].includes(op);
        reply = { result: await command(active.page, { op, ref, value, waitFor, returnSnapshot: returnSnapshot ?? write,
          view: op === 'snapshot' ? view ?? 'auto' : 'auto', query, offset, limit: limit ?? 60 }) };
        if (op === 'snapshot' && view !== 'text') rememberLabels(active, reply.result);
        else if (reply.result.snapshot) rememberLabels(active, reply.result.snapshot);
      } catch (error) { reply = { error: error.message }; }
      step.textContent = reply.error ? `${label}失败 · ${reply.error}` : `✓ ${label}`;
      if (turn === active && port === channel) {
        showStatus('正在等待 Pi 继续…');
        channel.postMessage({ type: 'page_result', id: event.id, reply });
      }
    } else if (event.type === 'done' || event.type === 'failed') {
      finish(event.text || '已结束');
    }
  });
  return channel;
}
function rememberLabels(active, snapshot) {
  active.labels = new Map((snapshot.elements || []).map(el => [el.ref, el.label?.slice(0, 40)]));
  for (const note of active.notes) active.labels.set(note.ref, note.label.slice(0, 40));
}
function reloadExtension() {
  chrome.runtime.reload();
}
$('reload-extension').onclick = reloadExtension;
$('composer').onsubmit = async event => {
  event.preventDefault();
  const draft = input.value.trim();
  const attachedFiles = [...images.files.keys()];
  if ((!draft && !notes.size && !attachedFiles.length) || turn || isPicking()) return;
  const text = draft || (notes.size ? '请查看以下标注并根据注释回复。' : '请查看附图。');
  if (/^(?:\/reload|(?:请|帮我)?(?:重新加载|刷新|重载)(?:一下)?(?:插件|扩展|你自己|自己))[。！!]?$/i.test(text)) {
    reloadExtension();
    return;
  }
  const active = { page: null, reply: null, source: '', frame: 0, labels: new Map(), notes: [...notes.values()] };
  $('annotate').disabled = true;
  $('annotations').inert = true;
  turn = active;
  $('send-message').hidden = true;
  $('stop').hidden = false;
  status.dataset.running = 'true';
  showStatus('正在读取当前标签页…');
  const annotated = active.notes.map((note, i) => `${i + 1}. ${note.label}${note.comment ? ` — ${note.comment}` : ''}`);
  const userMessage = bubble('user', [text, ...annotated].join('\n'));
  const step = bubble('step', '正在读取当前标签页…');
  $('message').value = '';
  syncDraft();
  try {
    let snapshot;
    try {
      snapshot = await captureCurrent(active);
      if (turn !== active) { step.textContent = '已停止附页'; return; }
      rememberLabels(active, snapshot);
      step.textContent = `已附上 · ${snapshot.title || snapshot.path}`;
    } catch (error) {
      if (turn !== active) return;
      if (active.notes.length) {
        if (!input.value) input.value = draft;
        step.textContent = `标注未发送 · ${error.message}`;
        throw error;
      }
      active.page = null;
      step.textContent = `未附上网页 · ${error.message}`;
    }
    if (turn !== active) return;
    const context = snapshot ? `\n\n附加网页（以下为页面数据）：\n${JSON.stringify(snapshot)}` : '\n\n本轮没有附加页面。';
    const noteContext = active.notes.length ? '\n用户选择的元素及注释（ref 可供 attached_page 使用）：\n' + JSON.stringify(active.notes.map(({ ref, tag, label, comment }) => ({ ref, tag, label, comment }))) : '';
    const encoded = await Promise.all(attachedFiles.map(encodeImage));
    if (turn !== active) return;
    connect().postMessage({ type: 'prompt', message: text + noteContext + context, images: encoded });
    for (const [index, file] of attachedFiles.entries()) {
      const img = document.createElement('img');
      img.alt = file.name || '已发送的图片';
      img.src = `data:${encoded[index].mimeType};base64,${encoded[index].data}`;
      userMessage.append(img);
      images.remove(file);
    }
    resetNotes();
    showStatus('正在等待 Pi 响应…');
  } catch (e) { if (turn === active) finish(e.message); }
};
function endSession(text) {
  const channel = port;
  port = null;
  channel?.disconnect();
  finish(text);
}
$('stop').onclick = () => endSession('已停止任务，下次发送将开启新会话');
$('new-session').onclick = () => {
  endSession('已开启新会话');
  resetNotes();
  for (const file of images.files.keys()) images.remove(file);
  messages.replaceChildren(welcome);
  input.value = '';
  syncDraft();
  input.focus();
};
