const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const IDEAS = [
  ['card', 'A Diwali greeting card with glowing diyas on deep indigo and “Happy Diwali from the Sharma family” in gold'],
  ['card', 'A birthday card for my daughter Anaya turning 7, unicorns and pastel rainbows'],
  ['phone', 'A calm phone wallpaper of misty mountains at sunrise in soft pastels'],
  ['desktop', 'A minimal desktop wallpaper: ocean horizon at dusk, lots of empty space'],
];

let me = null;
let sizes = {};
let chats = [];
let chatId = null; // open chat, null = new
let messages = [];
let modify = null; // requestId of the image being changed
let events = null;

async function api(path, body) {
  const r = await fetch(path, body === undefined ? { cache: 'no-store' }
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) };
}

// ---------- sign in ----------
async function boot() {
  sizes = (await api('api/sizes')).data;
  $('#size').innerHTML = Object.entries(sizes).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('');
  const r = await api('api/me');
  if (r.ok) return enter(r.data);
  const cfg = (await api('api/config')).data;
  $('#auth-form button[value=register]').hidden = cfg.allowSignup === false;
  $('#no-signup').hidden = cfg.allowSignup !== false;
  $('#auth').hidden = false; $('#app').hidden = true;
}
$('#auth-form').onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target;
  const r = await api(`api/${e.submitter?.value === 'register' ? 'register' : 'login'}`, { username: f.username.value, password: f.password.value });
  if (r.ok) enter(r.data); else $('#auth-err').textContent = r.data.error || 'Something went wrong';
};
$('#logout').onclick = async () => { await api('api/logout', {}); events?.close(); me = null; boot(); };

async function enter(user) {
  me = user;
  $('#auth').hidden = true; $('#app').hidden = false;
  $('#who').textContent = me.username;
  $('#ideas').innerHTML = IDEAS.map(([s, t]) => `<button type="button" class="idea" data-size="${s}">${esc(t)}</button>`).join('');
  $('#ideas').querySelectorAll('.idea').forEach((b) => { b.onclick = () => { $('#size').value = b.dataset.size; $('#input').value = b.textContent; grow(); $('#input').focus(); }; });
  await loadChats();
  const last = new URLSearchParams(location.hash.slice(1)).get('chat');
  if (last && chats.some((c) => c.id === last)) await openChat(last); else newChat();
  events?.close();
  events = new EventSource('api/events');
  events.onmessage = (ev) => {
    const p = JSON.parse(ev.data);
    if (p.type !== 'message') return;
    if (p.chatId === chatId) {
      const i = messages.findIndex((m) => m.id === p.message.id);
      if (i !== -1) messages[i] = p.message; else messages.push(p.message);
      renderThread();
    }
    if (p.message.status === 'done') loadChats();
  };
}

// ---------- chats ----------
async function loadChats() {
  chats = (await api('api/chats')).data.chats || [];
  $('#chat-list').innerHTML = chats.length
    ? chats.map((c) => `<a href="#chat=${esc(c.id)}" data-id="${esc(c.id)}" ${c.id === chatId ? 'aria-current="page"' : ''}>${esc(c.title)}</a>`).join('')
    : '<p class="muted small">No chats yet</p>';
  $('#chat-list').querySelectorAll('a').forEach((a) => { a.onclick = (e) => { e.preventDefault(); openChat(a.dataset.id); closeSide(); }; });
}
async function openChat(id) {
  const r = await api(`api/chats/${id}`);
  if (!r.ok) return newChat();
  chatId = id; messages = r.data.messages; modify = null;
  history.replaceState(null, '', `#chat=${id}`);
  $('#chat-title').textContent = r.data.chat.title;
  $('#size').value = r.data.chat.size || 'auto';
  renderThread(); loadChats();
}
function newChat() {
  chatId = null; messages = []; modify = null;
  history.replaceState(null, '', location.pathname);
  $('#chat-title').textContent = 'New design';
  renderThread(); loadChats(); $('#input').focus();
}
$('#new-chat').onclick = () => { newChat(); closeSide(); };

// ---------- thread ----------
const busy = () => messages.some((m) => m.role === 'assistant' && (m.status === 'pending' || m.status === 'working'));
const lastImage = () => [...messages].reverse().find((m) => m.role === 'assistant' && m.status === 'done' && m.image);

function bubble(m) {
  if (m.role === 'user') return `<div class="msg user"><div class="bubble">${esc(m.text)}</div></div>`;
  let body = '';
  if (m.status === 'pending') body = '<div class="waiting"><span class="dots"><i></i><i></i><i></i></span> Sent to your designer. Waiting for them to pick it up…</div>';
  else if (m.status === 'working') body = '<div class="waiting"><span class="dots"><i></i><i></i><i></i></span> Designing now…</div>';
  else if (m.status === 'failed') body = `<div class="failed">Sorry, this one didn’t work: ${esc(m.error)}<br>Try sending your message again.</div>`;
  else {
    if (m.text) body += `<div class="reply">${esc(m.text)}</div>`;
    if (m.image) {
      const src = `api/images/${encodeURIComponent(m.requestId)}`;
      body += `<figure class="design">
        ${/\.pdf$/i.test(m.image) ? `<a class="pdf" href="${src}" target="_blank" rel="noopener">Open PDF</a>`
          : `<button type="button" class="zoom" data-src="${src}" aria-label="View full size"><img src="${src}" alt="Design"></button>`}
        <figcaption class="row">
          <a class="btn small" href="${src}?download=1" download>Download</a>
          <button type="button" class="btn ghost small" data-modify="${esc(m.requestId)}">Change this design</button>
          ${m.canvaUrl ? `<a class="link small" href="${esc(m.canvaUrl)}" target="_blank" rel="noopener">Open in Canva</a>` : ''}
        </figcaption></figure>`;
    }
  }
  return `<div class="msg bot"><div class="avatar" aria-hidden="true">✦</div><div class="bot-body">${body}</div></div>`;
}

function renderThread() {
  const t = $('#thread');
  $('#welcome').hidden = messages.length > 0;
  t.querySelectorAll('.msg').forEach((n) => n.remove());
  t.insertAdjacentHTML('beforeend', messages.map(bubble).join(''));
  t.querySelectorAll('[data-modify]').forEach((b) => { b.onclick = () => { modify = b.dataset.modify; updateComposer(); $('#input').focus(); }; });
  t.querySelectorAll('.zoom').forEach((b) => { b.onclick = () => { $('#viewer-img').src = b.dataset.src; $('#viewer-dl').href = `${b.dataset.src}?download=1`; $('#viewer').showModal(); }; });
  const toBottom = () => { t.scrollTop = t.scrollHeight; };
  t.querySelectorAll('.design img').forEach((img) => { if (!img.complete) img.addEventListener('load', toBottom, { once: true }); });
  toBottom();
  updateComposer();
}

function updateComposer() {
  const target = modify ? messages.find((m) => m.requestId === modify) : lastImage();
  $('#modify-bar').hidden = !target;
  if (target) {
    const n = messages.filter((m) => m.role === 'assistant' && m.image).indexOf(target) + 1;
    $('#modify-name').textContent = `design ${n}`;
  }
  $('#size').hidden = Boolean(target);
  $('#input').placeholder = target ? 'Describe what to change, e.g. “make the text gold”…' : 'Describe your card or wallpaper…';
  const wait = busy();
  $('#send').disabled = wait;
  $('#input').disabled = wait;
  if (wait) $('#input').placeholder = 'Waiting for the reply…';
}
$('#modify-clear').onclick = newChat;

// ---------- composer ----------
function grow() { const i = $('#input'); i.style.height = 'auto'; i.style.height = `${Math.min(i.scrollHeight, 200)}px`; }
$('#input').oninput = grow;
$('#input').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('#composer').requestSubmit(); } };
$('#composer').onsubmit = async (e) => {
  e.preventDefault();
  const text = $('#input').value.trim();
  if (!text || busy()) return;
  $('#send').disabled = true;
  const r = await api('api/send', { text, chatId, size: $('#size').value, modify });
  if (!r.ok) { toast(r.data.error || 'Could not send'); $('#send').disabled = false; return; }
  $('#input').value = ''; grow();
  if (r.data.chat.id !== chatId) {
    chatId = r.data.chat.id;
    history.replaceState(null, '', `#chat=${chatId}`);
    $('#chat-title').textContent = r.data.chat.title;
  }
  messages.push(...r.data.messages);
  modify = null;
  renderThread(); loadChats();
};

// ---------- small things ----------
function toast(text) {
  const el = Object.assign(document.createElement('div'), { className: 'toast', role: 'status', textContent: text });
  document.body.append(el); setTimeout(() => el.remove(), 3500);
}
const closeSide = () => { $('#sidebar').classList.remove('open'); $('#scrim').hidden = true; };
$('#open-side').onclick = () => { $('#sidebar').classList.add('open'); $('#scrim').hidden = false; };
$('#close-side').onclick = closeSide;
$('#scrim').onclick = closeSide;

boot();
