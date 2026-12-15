// 只修改指定文档的标题，不激活标签。站点自行更新标题时保留新值。
export function markTab(phase, token, action) {
  const key = '__agentBrowserActivity';
  const old = globalThis[key];
  if (phase !== 'start' && old?.token !== token) return;
  if (old) clearTimeout(old.timer);
  const original = old && document.title === old.title ? old.original : document.title;
  if (phase === 'clear') {
    if (document.title === old.title) document.title = original;
    delete globalThis[key];
    return;
  }
  const prefix = phase === 'start' ? `● AI 正在${action}` : `AI 刚刚${action}`;
  const state = { token, original, title: `${prefix} · ${original}` };
  globalThis[key] = state;
  document.title = state.title;
  state.timer = setTimeout(() => {
    if (globalThis[key] !== state) return;
    if (document.title === state.title) document.title = state.original;
    delete globalThis[key];
  }, phase === 'start' ? 15000 : 1400);
}
