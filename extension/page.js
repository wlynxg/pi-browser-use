// 函数由 scripting.executeScript 序列化到隔离世界，所有依赖保留在函数内。
export async function interact(op, ref, value, options = {}) {
  const expired = () => options.deadline && Date.now() >= options.deadline;
  if (expired()) return { code: 'RESULT_UNKNOWN', error: '已超时，本次操作不再执行' };
  const key = '__agentBrowserElements';
  const buttons = 'button,a[href],input,[role="button"],[role="checkbox"],[role="radio"],[role="switch"],[role="combobox"],[role="option"],[role="tab"],[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"],summary';
  const editors = 'textarea,[role="textbox"],[role="searchbox"],[contenteditable]:not([contenteditable="false"])';
  const dialogs = 'dialog[open],[role="dialog"],[role="alertdialog"]';
  const controls = `${buttons},${editors},select,[role="listbox"],[role="menu"],${dialogs},[role="alert"],[role="status"],h1,h2,h3,img[alt]`;
  const visible = el => el.checkVisibility({ visibilityProperty: true }) && el.getClientRects().length > 0 && !el.closest('[inert],[aria-hidden="true"]');
  const disabled = el => el.matches(':disabled') || Boolean(el.closest('[aria-disabled="true"]'));
  const normalize = s => s.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ');
  function editor(el) {
    if (el.isContentEditable) {
      while (el.parentElement?.isContentEditable) el = el.parentElement;
      return el;
    }
    if (el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && ['text', 'search', 'email', 'url', 'tel'].includes(el.type))) return el;
    if (el.matches('[role="textbox"],[role="searchbox"]')) {
      const inside = el.querySelectorAll('input,textarea,[contenteditable]');
      if (inside.length === 1 && inside[0].matches('input,textarea,[contenteditable]:not([contenteditable="false"])')) return editor(inside[0]);
    }
    return null;
  }
  function state(el) {
    const result = { disabled: disabled(el), checked: el.matches('input[type="checkbox"],input[type="radio"]') ? el.checked : el.getAttribute('aria-checked'),
      expanded: el.getAttribute('aria-expanded'), selected: el.getAttribute('aria-selected'), pressed: el.getAttribute('aria-pressed') };
    const target = editor(el);
    if (target) {
      result.editable = !disabled(target) && !target.readOnly && !target.closest('[aria-readonly="true"]');
      result.richText = target.isContentEditable;
      result.length = (result.richText ? target.innerText : target.value).length;
    }
    if (el.matches('input[type="file"]')) Object.assign(result, { requiresUser: true, filesSelected: el.files.length, accept: el.accept });
    return result;
  }
  function labelOf(el) {
    const labelled = (el.getAttribute('aria-labelledby') || '').split(/\s+/).map(id => document.getElementById(id)?.textContent || '').join(' ').trim();
    const regionName = el.matches('main,form,section,[role="region"]') ? el.localName : '';
    return (labelled || el.getAttribute('aria-label') || el.labels?.[0]?.innerText || el.placeholder || el.getAttribute('aria-placeholder') || el.getAttribute('data-placeholder') || el.alt || el.title || regionName || (el.isContentEditable ? '' : el.innerText) || '').trim();
  }
  const comboSelector = '[role="combobox"], [aria-haspopup="listbox"]';
  function popups(combo) {
    const ids = combo.getAttribute('aria-controls') || combo.getAttribute('aria-owns') || '';
    return ids.split(/\s+/).filter(Boolean).map(id => document.getElementById(id)).filter(Boolean);
  }
  function snapshot() {
    const compact = Boolean(options.view);
    const feedback = compact && op !== 'snapshot';
    const region = op === 'snapshot' && ref ? globalThis[key]?.get(ref) : null;
    if (op === 'snapshot' && ref && (!region?.isConnected || !visible(region))) {
      return { code: 'STALE_REF', error: '区域引用已失效，请重新定位' };
    }
    const dialog = [...document.querySelectorAll(dialogs)].filter(visible).pop();
    if (options.view === 'dialog' && !dialog) return { code: 'DIALOG_NOT_FOUND', error: '当前没有可见对话框' };
    const root = region || (options.view === 'page' ? null : dialog) || document.body;
    const query = (options.query || '').trim().toLowerCase();
    const offset = options.offset ?? 0;
    if (options.view === 'text') {
      const text = (root?.innerText || '').split('\n').filter(line => line.trim() && line.toLowerCase().includes(query)).join('\n');
      const end = offset + 6000;
      return { text: text.slice(offset, end), truncated: text.length > end, ...(text.length > end && { nextOffset: end }) };
    }
    const nodes = new Set();
    const limit = feedback ? 16 : options.limit ?? 200;
    // 过滤后分页，浮层选项和校验信息优先于表单。显式区域不混入页面其他控件。
    const add = el => {
      if (el && visible(el) && (!query || labelOf(el).toLowerCase().includes(query))) nodes.add(el);
    };
    if (!region && (feedback || (compact && root === dialog))) {
      for (const el of document.querySelectorAll('[role="alert"],[role="status"],[role="option"],[aria-invalid="true"]')) {
        if (root === dialog && !root.contains(el) && !el.matches('[role="option"],[role="alert"]')) continue;
        add(el);
        if (nodes.size > offset + limit) break;
      }
    }
    if (root && root !== document.body) add(root);
    const area = !feedback && compact && !region && !query && !dialog && options.view === 'auto' ? '[role="region"],main,form,section[aria-label]' : '';
    for (const scope of compact ? [root] : [dialog, document]) {
      if (!scope) continue;
      for (const el of scope.querySelectorAll(area ? `${controls},${area}` : controls)) {
        if (nodes.size > offset + limit) break;
        add(el);
      }
      if (!compact && scope === dialog) {
        for (const el of document.querySelectorAll('[role="option"],[role^="menuitem"],[role="alert"]')) {
          if (nodes.size > offset + limit) break;
          add(el);
        }
      }
    }
    const epoch = crypto.randomUUID();
    const refs = new Map();
    const elements = [...nodes].slice(offset, offset + limit).map((el, i) => {
      const id = `${epoch}.${i}`;
      refs.set(id, el);
      const label = labelOf(el);
      const link = el.matches(comboSelector) ? el.getAttribute('aria-controls') || el.getAttribute('aria-owns') : el.closest('[role="listbox"]')?.id;
      const attributes = Object.fromEntries(Object.entries(state(el)).filter(([, v]) => v !== null));
      return { ref: id, tag: el.localName, type: el.getAttribute('type'), role: el.getAttribute('role'), label: label.trim().slice(0, 160),
        ...(link && { listId: link.slice(0, 100) }), ...(dialog && { inDialog: dialog.contains(el) }), ...attributes };
    });
    if (region) refs.set(`${epoch}.region`, region);
    globalThis[key] = refs;
    const activity = globalThis.__agentBrowserActivity;
    const title = activity?.title === document.title ? activity.original : document.title;
    const end = offset + elements.length;
    return { title, path: location.pathname, elements, truncated: nodes.size > end,
      ...(region && { regionRef: `${epoch}.region` }),
      ...(compact && nodes.size > end && { nextOffset: end }),
      ...(dialog && (!compact || root === dialog) && { dialog: dialog.innerText.slice(0, feedback ? 320 : 1800) }),
      ...(options.panel && !feedback && { text: document.body?.innerText.slice(0, 10000) || '' }) };
  }
  function waitVisible(text) {
    const present = () => Boolean(document.body?.innerText.includes(text));
    if (present()) return true;
    return new Promise(resolve => {
      const observer = new MutationObserver(() => { if (present()) finish(true); });
      function finish(matched) { observer.disconnect(); clearTimeout(timer); resolve(matched); }
      const timer = setTimeout(() => finish(present()), 5000);
      observer.observe(document.documentElement, { childList: true, characterData: true, attributes: true,
        attributeFilter: ['class', 'style', 'hidden', 'open', 'aria-hidden'], subtree: true });
    });
  }
  if (op === 'snapshot') return snapshot();
  if (op === 'wait') {
    if (!value?.trim()) return { code: 'INVALID_ARGUMENT', error: '需要等待的可见文字' };
    const matched = await waitVisible(value);
    return { matched, ...(options.returnSnapshot && !expired() && { snapshot: snapshot() }) };
  }
  if (!ref) return { code: 'REF_REQUIRED', error: '请提供最新快照中的控件 ref' };
  const el = globalThis[key]?.get(ref) ?? (options.panel && globalThis.__agentAnnotationRefs?.get(ref)?.deref());
  if (!el?.isConnected || !visible(el)) return { code: 'STALE_REF', error: '元素已失效或不可见，请重新 snapshot' };
  if (op === 'read') {
    const result = { tag: el.localName, text: el.innerText?.trim().slice(0, 3000) || '', ...state(el) };
    if (el instanceof HTMLSelectElement) result.options = [...el.options].slice(0, 100).map(o => ({ label: o.label, value: o.value, selected: o.selected }));
    if (el instanceof HTMLImageElement) Object.assign(result, { loaded: el.complete && el.naturalWidth > 0, width: el.naturalWidth, height: el.naturalHeight });
    return result;
  }
  if (disabled(el)) return { code: 'CONTROL_DISABLED', error: '控件不可用' };
  if (options.mode !== 'background' && document.visibilityState !== 'visible') return { code: 'ASSIST_PAUSED', error: '目标页面已不可见，未执行操作' };
  if (options.mode === 'background' && document.visibilityState === 'visible') return { code: 'TAB_ACTIVE', error: '页面已可见，暂停后台写入' };
  if (el.matches('input[type="file"]') || el.closest('label')?.control?.type === 'file') {
    return { code: 'FILE_PICKER_REQUIRED', error: '请由用户选择本地文件，保持当前页，完成后重新快照' };
  }
  if (options.markers && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    el.animate([{ outline: '3px solid #416cff', outlineOffset: '2px' }, { outline: '3px solid transparent', outlineOffset: '4px' }], { duration: 650 });
  }
  // 只比较可见提示和与操作有关的控件。即使中间步骤保留旧引用，也能发现新校验错误。
  function feedback() {
    const area = [...document.querySelectorAll(dialogs)].filter(visible).pop() || document;
    const messages = [...document.querySelectorAll('[role="alert"],[role="status"],[aria-invalid="true"]')]
      .filter(visible).map(node => labelOf(node).slice(0, 120)).filter(Boolean);
    const buttons = [...area.querySelectorAll('button,[role="button"]')].filter(visible).slice(0, 40);
    return { area, messages, disabled: new Map(buttons.map(b => [b, disabled(b)])) };
  }
  const previous = options.view ? feedback() : null;
  const result = { performed: op };
  let field;
  if ((op === 'select' && el.matches(comboSelector) && !(el instanceof HTMLSelectElement)) || (op === 'click' && el.matches('[role="option"]'))) {
    // 只从已关联的浮层精确选择，名称不唯一时让调用者先观察。
    const optionClick = op === 'click';
    const combos = optionClick ? [...document.querySelectorAll(comboSelector)].filter(c => popups(c).some(p => p.contains(el))) : [el];
    const combo = combos.length === 1 ? combos[0] : null;
    const choices = optionClick ? [el] : [...new Set(popups(el).flatMap(root => [...root.querySelectorAll('[role="option"]')]))]
      .filter(option => visible(option) && !disabled(option) && labelOf(option) === value.trim());
    if (choices.length !== 1) return { code: 'INVALID_OPTION', error: '请展开对应列表并核对唯一选项名称，无法关联时按可见选项 ref 操作' };
    const target = choices[0];
    if (target.matches('input[type="file"]') || target.closest('label')?.control?.type === 'file') {
      return { code: 'FILE_PICKER_REQUIRED', error: '本地文件需要用户选择' };
    }
    const name = labelOf(target);
    const currentValue = () => (combo?.value ?? combo?.innerText ?? '').trim();
    const before = currentValue();
    const selected = () => target.getAttribute('aria-selected') === 'true';
    if (op === 'select' && selected()) return { alreadySelected: true, selectionVerified: true, ...(options.returnSnapshot && { snapshot: snapshot() }) };
    const rect = target.getBoundingClientRect();
    const eventArgs = { bubbles: true, composed: true, cancelable: true, clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2 };
    // 有些控件在按下时就完成选择并卸载列表，禁止继续点击已替换的目标。
    const initial = selected();
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      if (!target.isConnected || !visible(target) || disabled(target) || selected() !== initial || expired()) break;
      if (type === 'click') target.click();
      else {
        const EventType = type.startsWith('pointer') ? PointerEvent : MouseEvent;
        target.dispatchEvent(new EventType(type, { ...eventArgs, pointerType: 'mouse', buttons: type.endsWith('down') ? 1 : 0 }));
      }
    }
    result.synthetic = true;
    await new Promise(resolve => setTimeout(resolve, 100));
    const explicit = target.isConnected && target.getAttribute('aria-selected') === String(!initial);
    const changed = !initial && combo?.isConnected && name && currentValue() !== before && currentValue() === name;
    result.selectionVerified = Boolean(explicit || changed);
    if (!result.selectionVerified) Object.assign(result, { code: 'SELECTION_UNVERIFIED', error: '选项事件已派发，未确认选中状态变化。请核对字段和表单提示，禁止重复点击' });
  } else if (op === 'select') {
    if (!(el instanceof HTMLSelectElement) || el.multiple || ![...el.options].some(o => o.value === value && !o.matches(':disabled'))) return { code: 'INVALID_OPTION', error: '原生下拉框需要可用选项的 value，自定义列表请先展开' };
    field = el;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  } else if (op === 'click') {
    if (!el.matches(buttons) || typeof el.click !== 'function') return { code: 'UNSUPPORTED_ACTION', error: '该元素不支持页面点击' };
    const link = el.closest('a[href]');
    const target = link?.target || link?.ownerDocument.querySelector('base[target]')?.target;
    if (target && !['_self', '_parent', '_top'].includes(target.toLowerCase())) return { code: 'NEW_WINDOW', error: '新窗口链接请使用 open' };
    el.click();
  } else if (op === 'fill') {
    field = editor(el);
    if (!field || !state(el).editable || !visible(field)) return { code: 'UNSUPPORTED_ACTION', error: '未找到可编辑的普通文本框或富文本编辑区' };
    if (field.isContentEditable) {
      // Chrome 的编辑命令保留撤销历史。禁止直接清空富文本 DOM 或自动改走系统粘贴。
      field.focus({ preventScroll: true });
      if (document.activeElement !== field || !field.isConnected) return { code: 'EDITOR_UNAVAILABLE', error: '编辑器未获得页面内焦点' };
      const selection = document.getSelection();
      const range = document.createRange();
      range.selectNodeContents(field);
      selection.removeAllRanges();
      selection.addRange(range);
      document.execCommand('insertText', false, value);
    } else {
      const before = new InputEvent('beforeinput', { bubbles: true, composed: true, cancelable: true, data: value, inputType: 'insertReplacementText' });
      if (!field.dispatchEvent(before) || !field.isConnected) return { code: 'EDIT_INTERRUPTED', error: '页面接管了输入，请回读后再决定' };
      const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(field, value);
      field.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: value, inputType: 'insertReplacementText' }));
      field.dispatchEvent(new Event('change', { bubbles: true }));
    }
  } else if (op === 'scroll') {
    if (!value || value === 'intoView') el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    else if (['up', 'down'].includes(value)) {
      let box = el;
      while (box && !(box.scrollHeight > box.clientHeight && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
      box ||= document.scrollingElement;
      box.scrollBy({ top: (value === 'up' ? -1 : 1) * box.clientHeight * 0.8, behavior: 'instant' });
      result.scrollTop = box.scrollTop;
    } else return { code: 'INVALID_ARGUMENT', error: '滚动使用 intoView、up 或 down' };
  } else if (op === 'hover') {
    const rect = el.getBoundingClientRect();
    for (const type of ['pointerover', 'mouseover', 'mouseenter', 'mousemove']) {
      const EventType = type === 'pointerover' ? PointerEvent : MouseEvent;
      el.dispatchEvent(new EventType(type, { bubbles: type !== 'mouseenter', clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2 }));
    }
    result.synthetic = true;
  } else if (op === 'key') {
    if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Enter', 'Escape', 'Home', 'End', ' '].includes(value)) return { code: 'INVALID_ARGUMENT', error: '仅支持页面方向键、Enter、Escape、Home、End 和空格' };
    for (const type of ['keydown', 'keyup']) el.dispatchEvent(new KeyboardEvent(type, { key: value, bubbles: true, cancelable: true, composed: true }));
    result.synthetic = true;
  } else return { code: 'UNSUPPORTED_ACTION', error: '不支持的操作' };

  // 动作只派发一次。页面未接受值、控件被替换或目标未出现，均返回可供决策的回读结果。
  if (options.waitFor) result.matched = await waitVisible(options.waitFor);
  if (field || options.returnSnapshot) await new Promise(resolve => setTimeout(resolve, 80));
  if (field) {
    const actual = field.isContentEditable ? field.innerText : field.value;
    result.valueMatches = field.isConnected && typeof actual === 'string' && normalize(actual) === normalize(value);
    if (field.matches(':invalid,[aria-invalid="true"]') || field.closest('[aria-invalid="true"]')) result.invalid = true;
    if (!result.valueMatches) Object.assign(result, { code: 'VALUE_UNVERIFIED', error: '页面未保留预期值或控件已被替换，请核对，不自动重填' });
    else if (result.invalid) Object.assign(result, { code: 'FIELD_INVALID', error: '控件保留了输入，但校验未通过，请核对页面提示' });
  }
  if (expired()) return { code: 'RESULT_UNKNOWN', error: '动作已派发，读取结果超时，请核对后继续' };
  if (el.isConnected) result.state = state(el);
  if (previous) {
    const after = feedback();
    const alerts = after.messages.filter(text => !previous.messages.includes(text));
    const buttons = [];
    for (const [button, blocked] of after.disabled) {
      if (previous.disabled.get(button) === blocked) continue;
      const label = labelOf(button).slice(0, 80);
      if (label) buttons.push({ label, disabled: blocked });
      if (buttons.length === 5) break;
    }
    if (alerts.length || buttons.length || after.area !== previous.area) {
      result.changes = { messages: alerts.slice(0, 5), buttons, dialogChanged: after.area !== previous.area };
    }
    if (result.error || result.invalid) result.alerts = after.messages.slice(0, 5);
  }
  if (options.returnSnapshot) result.snapshot = snapshot();
  if (result.matched === false && !result.error) Object.assign(result, { code: 'WAIT_TIMEOUT', error: '动作已派发，预期文字未出现。先回读，不重发动作' });
  return result;
}
