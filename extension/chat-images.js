// Clipboard files come from the user's paste event; no clipboard-read permission is needed.
export function imageDraft(input, tray, changed, report) {
  const files = new Map();
  const limit = 12 * 1024 * 1024;
  function remove(file) {
    const entry = files.get(file);
    if (!entry) return;
    entry.row.remove();
    URL.revokeObjectURL(entry.url);
    files.delete(file);
    changed();
  }
  input.addEventListener('paste', event => {
    const images = Array.from(event.clipboardData?.files || []).filter(file => file.type.startsWith('image/'));
    if (!images.length) return;
    event.preventDefault();
    if (images.some(file => !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type))) {
      report('请粘贴 PNG、JPEG、WebP 或 GIF 图片');
      return;
    }
    if ([...files.keys(), ...images].reduce((sum, file) => sum + file.size, 0) > limit) {
      report('本条消息的图片合计超过 12 MB，请缩小图片或分开发送');
      return;
    }
    for (const file of images) {
      const row = document.createElement('span');
      const url = URL.createObjectURL(file);
      const preview = document.createElement('img');
      preview.src = url;
      preview.alt = file.name || '粘贴的图片';
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = '×';
      button.setAttribute('aria-label', `移除图片 ${preview.alt}`);
      button.onclick = () => remove(file);
      row.append(preview, button);
      tray.append(row);
      files.set(file, { row, url });
    }
    changed();
  });
  return { files, remove };
}

export function encodeImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(Error('读取粘贴的图片失败，请重新粘贴'));
    reader.onload = () => resolve({ type: 'image', mimeType: file.type, data: reader.result.split(',')[1] });
    reader.readAsDataURL(file);
  });
}
