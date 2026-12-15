import { pickElement } from './picker.js';

export const notes = new Map();
const button = document.getElementById('annotate');
const list = document.getElementById('annotations');
let picking;

function stopPicking() {
  const previous = picking;
  picking = null;
  button.textContent = '标注元素';
  button.setAttribute('aria-pressed', 'false');
  if (previous?.tabId != null) chrome.scripting.executeScript({ target: { tabId: previous.tabId }, args: [previous.token], func: token => {
    if (globalThis.__agentPicker?.token === token) globalThis.__agentPicker.cancel();
  } }).catch(() => {});
}
export function resetNotes() {
  stopPicking();
  notes.clear();
  list.replaceChildren();
}
export function setupNotes(changed, status) {
  button.onclick = async () => {
    if (picking) { stopPicking(); changed(); status('已取消选取'); return; }
    const request = { token: crypto.randomUUID() };
    picking = request;
    button.textContent = '取消选取';
    button.setAttribute('aria-pressed', 'true');
    changed();
    status('点击网页元素，或按 Esc 取消');
    try {
      const { id: windowId } = await chrome.windows.getCurrent();
      const [tab] = await chrome.tabs.query({ windowId, active: true });
      if (picking !== request) return;
      request.tabId = tab.id;
      const [picked] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: pickElement, args: [request.token] });
      if (picking !== request) return;
      if (!picked?.result) { status('已取消选取'); return; }
      if ([...notes.values()].some(note => note.documentId !== picked.documentId || note.tabId !== tab.id)) throw Error('一条消息的标注需来自同一页面，请先发送或移除已有标注');
      const note = { ...picked.result, documentId: picked.documentId, tabId: tab.id };
      notes.set(note.ref, note);
      const row = document.createElement('div');
      row.className = 'annotation';
      row.title = [note.label, note.comment].filter(Boolean).join(' · ');
      const label = document.createElement('span');
      label.textContent = note.label;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.setAttribute('aria-label', `移除标注：${note.label}`);
      remove.onclick = () => { notes.delete(note.ref); row.remove(); changed(); };
      row.append(label, remove);
      list.append(row);
      status('已添加标注');
    } catch (e) { if (picking === request) status(e.message); }
    finally { if (picking === request) { stopPicking(); changed(); } }
  };
  window.addEventListener('pagehide', stopPicking);
}
export function isPicking() { return Boolean(picking); }
