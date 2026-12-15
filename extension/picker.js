// Runs in the extension's isolated world. A transparent layer receives the gesture
// so selecting a link, button or form field does not activate the underlying page.
export function pickElement(token) {
  if (!/^https?:$/.test(location.protocol)) throw Error('请选择普通网页');
  globalThis.__agentPicker?.cancel();
  return new Promise(resolve => {
    const layer = document.createElement('div');
    layer.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;cursor:crosshair!important;display:block!important;';
    const shadow = layer.attachShadow({ mode: 'closed' });
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;pointer-events:none;border:2px solid #16816e;background:#16816e20;border-radius:4px;box-sizing:border-box;display:none';
    shadow.append(box);
    document.documentElement.append(layer);
    function targetAt(event) {
      layer.style.setProperty('pointer-events', 'none', 'important');
      const target = document.elementFromPoint(event.clientX, event.clientY);
      layer.style.removeProperty('pointer-events');
      return target;
    }
    let selected, editor;
    function position(rect) {
      Object.assign(box.style, { display: 'block', left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` });
      if (!editor) return;
      const { width, height } = editor.getBoundingClientRect();
      const gap = 8;
      const below = rect.bottom + gap;
      const y = below + height <= innerHeight - gap ? below : rect.top - gap - height;
      editor.style.left = `${Math.max(gap, Math.min(rect.left, innerWidth - width - gap))}px`;
      editor.style.top = `${Math.max(gap, Math.min(y, innerHeight - height - gap))}px`;
    }
    function reposition() {
      if (selected?.isConnected) position(selected.getBoundingClientRect());
      else cancel();
    }
    function finish(result) {
      window.removeEventListener('scroll', reposition, true);
      window.removeEventListener('resize', reposition);
      clearTimeout(timer);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('pagehide', cancel);
      layer.remove();
      delete globalThis.__agentPicker;
      resolve(result);
    }
    function cancel() { finish(null); }
    function key(event) {
      if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); cancel(); }
    }
    const timer = setTimeout(cancel, 120000);
    globalThis.__agentPicker = { token, cancel };
    window.addEventListener('keydown', key, true);
    window.addEventListener('pagehide', cancel, { once: true });
    layer.onpointermove = event => {
      if (selected) return;
      const rect = targetAt(event)?.getBoundingClientRect();
      if (rect) position(rect);
    };
    layer.onclick = event => {
      if (!event.isTrusted || selected) return;
      event.preventDefault(); event.stopImmediatePropagation();
      const el = targetAt(event);
      if (!el) return cancel();
      selected = el;
      clearTimeout(timer);
      const label = (el.getAttribute('aria-label') || el.labels?.[0]?.innerText || el.innerText || el.alt || el.placeholder || el.localName).trim().slice(0, 160);
      editor = document.createElement('form');
      editor.setAttribute('aria-label', '添加元素标注');
      editor.style.cssText = 'position:fixed;box-sizing:border-box;width:min(280px,calc(100vw - 16px));padding:12px;border:1px solid #acbfb9;border-radius:12px;background:white;color:#19352c;box-shadow:0 6px 24px #102e232b;font:14px/1.5 system-ui;cursor:default;color-scheme:light';
      const caption = document.createElement('label');
      caption.textContent = `标注 · ${label}`;
      caption.style.cssText = 'display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600';
      const field = document.createElement('textarea');
      field.rows = 3;
      field.id = 'comment';
      caption.htmlFor = field.id;
      field.maxLength = 1000;
      field.placeholder = '输入注释，按 Enter 换行…';
      field.style.cssText = 'box-sizing:border-box;width:100%;margin:7px 0;padding:8px;font:inherit;border:1px solid #98ada6;border-radius:6px;resize:none';
      field.onkeydown = e => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing && e.keyCode !== 229) {
          e.preventDefault();
          editor.requestSubmit();
        }
      };
      const buttons = document.createElement('div');
      buttons.style.textAlign = 'right';
      for (const [text, type] of [['取消', 'button'], ['确定', 'submit']]) {
        const button = document.createElement('button');
        button.type = type;
        button.textContent = text;
        button.style.cssText = `border:0;border-radius:6px;padding:5px 12px;margin-left:6px;font:inherit;cursor:pointer;${type === 'submit' ? 'background:#176657;color:white' : 'background:#eff3f1;color:#294539'}`;
        if (type === 'button') button.onclick = cancel;
        buttons.append(button);
      }
      editor.onsubmit = submit => {
        submit.preventDefault();
        if (!el.isConnected) return cancel();
        const ref = `annotation:${crypto.randomUUID()}`;
        const refs = globalThis.__agentAnnotationRefs ??= new Map();
        refs.set(ref, new WeakRef(el));
        if (refs.size > 256) refs.delete(refs.keys().next().value);
        finish({ ref, tag: el.localName, label, comment: field.value.trim() });
      };
      for (const name of ['keydown', 'keyup', 'click', 'input']) editor.addEventListener(name, e => e.stopPropagation());
      editor.append(caption, field, buttons);
      shadow.append(editor);
      reposition();
      window.addEventListener('scroll', reposition, true);
      window.addEventListener('resize', reposition);
      field.focus({ preventScroll: true });
    };
  });
}
