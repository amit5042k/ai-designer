const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let created = [];

async function api(path, body) {
  const r = await fetch(path, body === undefined ? { cache: 'no-store' }
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) };
}

async function boot() {
  const r = await api('api/admin/me');
  if (r.ok) return openPanel();
  $('#login').hidden = false; $('#panel').hidden = true;
  if (r.status === 503) { $('#login-err').textContent = r.data.error; $('#login-form button').disabled = true; }
}
$('#login-form').onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target;
  const r = await api('api/admin/login', { username: f.username.value, password: f.password.value });
  if (r.ok) { f.reset(); openPanel(); } else $('#login-err').textContent = r.data.error || 'Could not sign in';
};
$('#logout').onclick = async () => { await api('api/admin/logout', {}); boot(); };

async function openPanel() {
  $('#login').hidden = true; $('#panel').hidden = false;
  await Promise.all([loadUsers(), loadSettings()]);
}

// ---------- create accounts ----------
$('#add-form').onsubmit = async (e) => {
  e.preventDefault();
  const r = await api('api/admin/users', { accounts: $('#accounts').value });
  if (!r.ok) return alert(r.data.error || 'Could not create accounts');
  const ok = r.data.results.filter((x) => x.password);
  created = [...ok, ...created];
  $('#accounts').value = r.data.results.filter((x) => x.error).map((x) => x.username).join('\n');
  showCreated(r.data.results.filter((x) => x.error));
  loadUsers();
};
function showCreated(errors = []) {
  $('#created').hidden = !created.length && !errors.length;
  $('#created-rows').innerHTML = errors.map((x) => `<tr class="bad"><td>${esc(x.username)}</td><td>${esc(x.error)}</td></tr>`).join('')
    + created.map((x) => `<tr><td>${esc(x.username)}</td><td><code>${esc(x.password)}</code></td></tr>`).join('');
}
$('#copy').onclick = async () => {
  const site = new URL('./', location.href).href;
  const text = `Design Studio: ${site}\n\n${created.map((x) => `Username: ${x.username}\nPassword: ${x.password}`).join('\n\n')}`;
  try { await navigator.clipboard.writeText(text); $('#copy').textContent = 'Copied'; } catch { prompt('Copy:', text); }
  setTimeout(() => { $('#copy').textContent = 'Copy all'; }, 1500);
};

// ---------- clients ----------
async function loadUsers() {
  const r = await api('api/admin/users');
  const list = r.data.users || [];
  $('#count').textContent = `${list.length} account${list.length === 1 ? '' : 's'}`;
  $('#users').innerHTML = list.length ? list.map((u) => `<tr>
      <td><strong>${esc(u.username)}</strong></td><td>${u.chats}</td><td>${u.designs}</td>
      <td>${esc(u.lastActive || '—')}</td><td>${esc((u.created || '').slice(0, 10))}</td>
      <td><div class="actions"><button class="link small" data-reset="${esc(u.username)}">Reset password</button>
        <button class="link small danger" data-delete="${esc(u.username)}">Remove</button></div></td></tr>`).join('')
    : '<tr><td colspan="6" class="muted">No clients yet. Add some above.</td></tr>';
  $('#users').querySelectorAll('[data-reset]').forEach((b) => { b.onclick = async () => {
    const name = b.dataset.reset;
    if (!confirm(`Give ${name} a new password? They'll be signed out and need the new one.`)) return;
    const r2 = await api('api/admin/reset-password', { username: name });
    if (!r2.ok) return alert(r2.data.error);
    created = [{ username: r2.data.username, password: r2.data.password }, ...created.filter((x) => x.username !== name)];
    showCreated(); $('#created').scrollIntoView({ behavior: 'smooth' });
  }; });
  $('#users').querySelectorAll('[data-delete]').forEach((b) => { b.onclick = async () => {
    const name = b.dataset.delete;
    if (!confirm(`Remove ${name}'s account? They won't be able to sign in. Their chats and images stay in the studio folder, and re-creating the account restores them.`)) return;
    const r2 = await api('api/admin/delete-user', { username: name });
    if (!r2.ok) return alert(r2.data.error);
    loadUsers();
  }; });
}

// ---------- settings ----------
async function loadSettings() {
  const c = (await api('api/admin/settings')).data;
  const f = $('#settings');
  f.allowSignup.checked = c.allowSignup !== false;
  const known = ['cowork', 'gemini'].includes(c.designer);
  f.designer.value = known ? c.designer : 'custom';
  f.custom.value = known ? '' : c.designer;
  $('#custom-wrap').hidden = known;
}
$('#settings').designer.onchange = (e) => { $('#custom-wrap').hidden = e.target.value !== 'custom'; };
$('#settings').onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target;
  const designer = f.designer.value === 'custom' ? f.custom.value : f.designer.value;
  const r = await api('api/admin/settings', { allowSignup: f.allowSignup.checked, designer });
  $('#saved').textContent = r.ok ? 'Saved.' : (r.data.error || 'Could not save');
  setTimeout(() => { $('#saved').textContent = ''; }, 2500);
};

boot();
