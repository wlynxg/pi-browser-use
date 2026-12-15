async function permission(allow) {
  const status = document.querySelector('#status');
  try {
    const site = new URL(document.querySelector('#site').value);
    if (!['http:', 'https:'].includes(site.protocol) || site.hostname.includes('*') || site.username || site.password) throw Error('请输入具体的 HTTP(S) 站点');
    const grant = { origins: [`${site.protocol}//${site.hostname}/*`] };
    const ok = allow ? await chrome.permissions.request(grant) : await chrome.permissions.remove(grant);
    status.textContent = ok ? `已${allow ? '授权' : '撤销'} ${site.hostname}` : '权限未更改';
  } catch (error) { status.textContent = error.message; }
}
document.querySelector('#allow').onclick = () => permission(true);
document.querySelector('#remove').onclick = () => permission(false);
