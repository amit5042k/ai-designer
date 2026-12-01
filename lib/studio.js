// Design Studio: a ChatGPT/Claude-style chat for your clients, where the "AI" on the
// other end is your own Claude Desktop (Cowork). This server never calls a model.
// It only moves files around on your desktop:
//
//   <STUDIO_DIR>/requests/<id>.json              one file per client message (the queue)
//   <STUDIO_DIR>/clients/<username>/<username>.txt   readable history for each client
//   <STUDIO_DIR>/clients/<username>/images/...   images Cowork delivers
//   <STUDIO_DIR>/clients/<username>/.chats.json  the chat threads (server-owned)
//
// A "designer" answers each pending request, saves the image and marks it "done"; this
// server notices and delivers the reply to the client's chat. Which designer gets new
// messages is set in <STUDIO_DIR>/studio.json, so you can switch without code changes:
//   "cowork"  Claude Desktop scheduled task using the Canva connector (workers/cowork/COWORK-TASK.md)
//   "gemini"  Gemini image model, built in (workers/gemini.js; needs GEMINI_API_KEY)
// Any other program that follows workers/PROTOCOL.md can be a designer too.
//
// Run:  node server.js     (PORT, HOST, STUDIO_DIR optional; default ~/Desktop/Design-Studio)
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.pdf': 'application/pdf',
};
const USERNAME_RE = /^[A-Za-z0-9_-]{3,32}$/;
const REQUEST_RE = /^\d{8}-\d{6}-[A-Za-z0-9_-]{3,32}-[a-f0-9]{6}$/;
const IMAGE_RE = /^images\/[A-Za-z0-9._-]{1,120}\.(png|jpe?g|webp|pdf)$/i;
const MAX_PROMPT = 4000;
const MAX_BODY = 64 * 1024;
const HISTORY_FOR_COWORK = 12; // earlier messages included in each request for context

export const SIZES = {
  auto: { label: 'Any size', width: null, height: null },
  card: { label: 'Greeting card (5×7 in)', width: 1500, height: 2100 },
  square: { label: 'Square card / post', width: 1080, height: 1080 },
  phone: { label: 'Phone wallpaper', width: 1080, height: 2400 },
  desktop: { label: 'Desktop wallpaper', width: 3840, height: 2160 },
};

const pad = (n) => String(n).padStart(2, '0');
const stamp = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const compact = (d = new Date()) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
const rid = () => crypto.randomBytes(3).toString('hex');

export function createStudioServer({
  studioDir = process.env.STUDIO_DIR || path.join(os.homedir(), 'Desktop', 'Design-Studio'),
  pollMs = 2000,
  adminUsername = process.env.ADMIN_USERNAME || 'admin',
  adminPassword = process.env.ADMIN_PASSWORD || '',
} = {}) {
  const requestsDir = path.join(studioDir, 'requests');
  const clientsDir = path.join(studioDir, 'clients');
  fs.mkdirSync(requestsDir, { recursive: true });
  fs.mkdirSync(clientsDir, { recursive: true });
  // studio.json picks who answers new messages: "cowork" (Claude Desktop + Canva),
  // "gemini" (workers/gemini.js), or any other worker name you build. Read on every
  // message, so switching takes effect without a restart.
  const configFile = path.join(studioDir, 'studio.json');
  if (!fs.existsSync(configFile)) fs.writeFileSync(configFile, `${JSON.stringify({ designer: 'cowork' }, null, 2)}\n`);
  const readConfig = () => {
    let c = {};
    try { c = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch { /* defaults */ }
    const d = String(c.designer || '').trim().toLowerCase();
    return { ...c, designer: /^[a-z0-9_-]{2,30}$/.test(d) ? d : 'cowork', allowSignup: c.allowSignup !== false };
  };
  const writeConfig = (patch) => fs.writeFileSync(configFile, `${JSON.stringify({ ...readConfig(), ...patch }, null, 2)}\n`);
  const currentDesigner = () => readConfig().designer;
  // Keep a copy of the protocol next to the queue, where designers (e.g. Cowork) can read it.
  try { fs.copyFileSync(path.join(ROOT, 'workers', 'PROTOCOL.md'), path.join(studioDir, 'PROTOCOL.md')); } catch { /* optional */ }
  const usersFile = path.join(studioDir, '.users.json');
  let users = {};
  try { users = JSON.parse(fs.readFileSync(usersFile, 'utf8')); } catch { /* first run */ }
  const saveUsers = () => { fs.writeFileSync(usersFile, JSON.stringify(users, null, 2)); mtimes[usersFile] = fs.statSync(usersFile).mtimeMs; };

  // Sign-ins are saved to disk (as hashes of the cookie) so they survive restarts.
  const sessionsFile = path.join(studioDir, '.sessions.json');
  const SESSION_DAYS = 30;
  const sessions = new Map(); // sha256(sid) -> { u, admin, created }
  try {
    for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(sessionsFile, 'utf8')))) {
      if (Date.now() - v.created < SESSION_DAYS * 864e5) sessions.set(k, v);
    }
  } catch { /* none yet */ }
  const saveSessions = () => {
    try { fs.writeFileSync(sessionsFile, JSON.stringify(Object.fromEntries(sessions))); mtimes[sessionsFile] = fs.statSync(sessionsFile).mtimeMs; } catch (e) { console.error(e); }
  };
  const sidHash = (sid) => crypto.createHash('sha256').update(sid).digest('hex');
  // Hosting panels may run several copies of the app: pick up accounts and sign-ins another copy saved.
  const mtimes = {};
  const changed = (file) => {
    let m = 0;
    try { m = fs.statSync(file).mtimeMs; } catch { /* missing */ }
    if (mtimes[file] === m) return false;
    mtimes[file] = m;
    return true;
  };
  const refresh = () => {
    if (changed(usersFile)) { try { users = JSON.parse(fs.readFileSync(usersFile, 'utf8')); } catch { /* keep */ } }
    if (changed(sessionsFile)) {
      try {
        sessions.clear();
        for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(sessionsFile, 'utf8')))) sessions.set(k, v);
      } catch { /* keep */ }
    }
  };
  const streams = new Map(); // username -> Set<res>
  const chatCache = new Map(); // username -> { chats: [...] }
  const seen = new Map(); // request file -> mtimeMs already processed
  const awaitingImage = new Set(); // request files marked done before their image existed

  const userDir = (u) => path.join(clientsDir, u);
  const logFile = (u) => path.join(userDir(u), `${u}.txt`);
  const chatsFile = (u) => path.join(userDir(u), '.chats.json');
  const requestFile = (id) => path.join(requestsDir, `${id}.json`);
  const push = (u, payload) => { for (const r of streams.get(u) || []) r.write(`data: ${JSON.stringify(payload)}\n\n`); };

  // Write via a temp file + rename so Cowork never reads a half-written file.
  async function writeJson(file, data) {
    const tmp = `${file}.${rid()}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(data, null, 2));
    await fsp.rename(tmp, file);
  }
  async function loadChats(u) {
    if (!chatCache.has(u)) {
      let data = { chats: [] };
      try { data = JSON.parse(await fsp.readFile(chatsFile(u), 'utf8')); } catch { /* none yet */ }
      chatCache.set(u, data);
    }
    return chatCache.get(u);
  }
  const saveChats = (u) => writeJson(chatsFile(u), chatCache.get(u));
  async function log(u, author, text) {
    await fsp.mkdir(userDir(u), { recursive: true });
    await fsp.appendFile(logFile(u), `[${stamp()}] ${author}: ${text.replace(/\r\n?/g, '\n').replace(/\n/g, '\n    ')}\n`);
  }

  // ---------- delivering Cowork's replies ----------
  async function sync(file) {
    let req;
    try { req = JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return; } // missing or mid-write: next poll
    const u = req?.username;
    if (!req || !REQUEST_RE.test(req.id || '') || path.basename(file) !== `${req.id}.json` || !users[String(u).toLowerCase()]) return;
    const data = await loadChats(u);
    const chat = data.chats.find((c) => c.id === req.chatId);
    const msg = chat?.messages.find((m) => m.role === 'assistant' && m.requestId === req.id);
    if (!msg) return;

    let status = ['pending', 'working', 'done', 'failed'].includes(req.status) ? req.status : 'pending';
    let image = null; let waiting = false;
    if (status === 'done' && req.image) {
      // Accept "images/x.png" (relative to the client's folder) or "clients/<user>/images/x.png".
      const rel = String(req.image).replace(/\\/g, '/').replace(new RegExp(`^clients/${u}/`), '');
      const ok = IMAGE_RE.test(rel) && fs.existsSync(path.join(userDir(u), rel));
      if (ok) image = rel; else { status = 'working'; waiting = true; } // image not saved yet
    }
    const reply = typeof req.reply === 'string' ? req.reply.slice(0, 8000) : '';
    if (status === 'done' && !image && !reply) status = 'working';
    const next = {
      status, image, text: status === 'done' ? reply : '', error: status === 'failed' ? String(req.error || 'Something went wrong.').slice(0, 500) : '',
      canvaDesignId: typeof req.canvaDesignId === 'string' ? req.canvaDesignId.slice(0, 200) : null,
      canvaUrl: typeof req.canvaUrl === 'string' && /^https:\/\/(www\.)?canva\.com\//.test(req.canvaUrl) ? req.canvaUrl : null,
    };
    if (Object.keys(next).every((k) => msg[k] === next[k])) return waiting;
    const finishedNow = (status === 'done' || status === 'failed') && msg.status !== status;
    Object.assign(msg, next, { time: finishedNow ? stamp() : msg.time });
    chat.updated = stamp();
    await saveChats(u);
    if (finishedNow) {
      await log(u, 'studio', status === 'done' ? `${reply}${image ? `${reply ? '\n' : ''}[image: ${image}]` : ''}` : `Could not finish: ${next.error}`);
    }
    push(u, { type: 'message', chatId: chat.id, message: msg });
    return waiting;
  }

  let scanning = false;
  async function scan() {
    if (scanning) return;
    scanning = true;
    try {
      for (const name of await fsp.readdir(requestsDir).catch(() => [])) {
        if (!name.endsWith('.json')) continue;
        const file = path.join(requestsDir, name);
        const st = await fsp.stat(file).catch(() => null);
        if (!st) continue;
        // Re-check requests marked done whose image hadn't arrived yet: it may land after the JSON.
        if (seen.get(name) === st.mtimeMs && !awaitingImage.has(name)) continue;
        seen.set(name, st.mtimeMs);
        if (await sync(file)) awaitingImage.add(name); else awaitingImage.delete(name);
      }
    } catch (e) { console.error(e); } finally { scanning = false; }
  }
  let watcher = null;
  try { watcher = fs.watch(requestsDir, () => { setTimeout(scan, 150); }); } catch { /* polling still works */ }
  const timer = setInterval(scan, pollMs);
  scan();

  // ---------- HTTP ----------
  const json = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  };
  const readBody = (req) => new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
  const sidOf = (req) => /(?:^|;\s*)sid=([a-f0-9]{64})/.exec(req.headers.cookie || '')?.[1];
  const sessionOf = (req) => {
    const sid = sidOf(req);
    const s = sid && sessions.get(sidHash(sid));
    if (!s || Date.now() - s.created > SESSION_DAYS * 864e5) return null;
    if (!s.admin && !users[s.u.toLowerCase()]) return null; // account removed
    return s;
  };
  const secure = (req) => (req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted ? '; Secure' : '');
  const startSession = (req, res, username, { admin = false, status = 200 } = {}) => {
    const sid = crypto.randomBytes(32).toString('hex');
    sessions.set(sidHash(sid), { u: username, admin, created: Date.now() });
    saveSessions();
    json(res, status, { username }, { 'Set-Cookie': `sid=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}${secure(req)}` });
  };
  const endSessions = (pred) => {
    for (const [k, v] of sessions) if (pred(v)) sessions.delete(k);
    saveSessions();
  };

  // ---------- accounts ----------
  const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 64);
  const checkPw = (rec, pw) => Boolean(rec) && crypto.timingSafeEqual(hashPw(pw, rec.salt), Buffer.from(rec.hash, 'hex'));
  const setPw = (rec, pw) => { rec.salt = crypto.randomBytes(16).toString('hex'); rec.hash = hashPw(pw, rec.salt).toString('hex'); };
  const PW_CHARS = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const newPassword = () => Array.from(crypto.randomBytes(12), (b) => PW_CHARS[b % PW_CHARS.length]).join('');
  const isAdminName = (name) => name.toLowerCase() === adminUsername.toLowerCase();
  // Returns an error message, or null when the account was created.
  async function createUser(username, password, { byAdmin = false } = {}) {
    if (!USERNAME_RE.test(username)) return 'Username: 3–32 letters, numbers, _ or -';
    if (password.length < 6) return 'Password must be at least 6 characters';
    const key = username.toLowerCase();
    if (users[key] || isAdminName(username)) return 'That username is already taken';
    // A removed client's folder is kept; only the admin can re-create that account (it gets the old chats back).
    if (!byAdmin && fs.existsSync(userDir(username))) return 'That username is already taken';
    users[key] = { username, created: new Date().toISOString(), createdBy: byAdmin ? 'admin' : 'signup' };
    setPw(users[key], password);
    saveUsers();
    await log(username, 'system', `Account created for ${username}${byAdmin ? ' by the studio' : ''}`);
    return null;
  }

  // Slow down password guessing: 10 failed sign-ins per address per 15 minutes.
  const failures = new Map();
  const ipOf = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const throttled = (req) => { const f = failures.get(ipOf(req)); return f && f.n >= 10 && Date.now() - f.first < 15 * 60e3; };
  const failed = (req) => {
    const ip = ipOf(req); const f = failures.get(ip);
    if (!f || Date.now() - f.first > 15 * 60e3) failures.set(ip, { n: 1, first: Date.now() }); else f.n += 1;
  };

  async function send(req, res, u) {
    let body;
    try { body = await readBody(req); } catch { return json(res, 400, { error: 'Invalid request' }); }
    const text = String(body.text || '').replace(/\r\n?/g, '\n').trim();
    if (!text) return json(res, 400, { error: 'Type a message first' });
    if (text.length > MAX_PROMPT) return json(res, 400, { error: `Keep it under ${MAX_PROMPT} characters` });
    const data = await loadChats(u);
    let chat = body.chatId ? data.chats.find((c) => c.id === body.chatId) : null;
    if (body.chatId && !chat) return json(res, 404, { error: 'Chat not found' });
    if (chat?.messages.some((m) => m.role === 'assistant' && (m.status === 'pending' || m.status === 'working'))) {
      return json(res, 409, { error: 'Please wait for the current reply before sending another message in this chat.' });
    }
    const size = SIZES[body.size] ? body.size : (chat?.size || 'auto');
    if (!chat) {
      chat = { id: `c-${compact()}-${rid()}`, title: text.split('\n')[0].slice(0, 60), size, created: stamp(), updated: stamp(), messages: [] };
      data.chats.unshift(chat);
    }
    chat.size = size;

    // The design to modify: the one the client picked, else the latest image in this chat.
    const designs = chat.messages.filter((m) => m.role === 'assistant' && m.status === 'done' && (m.image || m.canvaDesignId));
    const base = designs.find((m) => m.requestId === body.modify) || designs.at(-1) || null;
    const id = `${compact()}-${u}-${rid()}`;
    const time = stamp();
    const userMsg = { id: `m-${rid()}${rid()}`, role: 'user', text, time, requestId: id };
    const botMsg = { id: `m-${rid()}${rid()}`, role: 'assistant', requestId: id, status: 'pending', text: '', image: null, error: '', canvaDesignId: null, canvaUrl: null, time };
    const conversation = chat.messages.slice(-HISTORY_FOR_COWORK).map((m) => ({
      role: m.role, text: m.role === 'user' ? m.text : (m.text || (m.error ? `(failed: ${m.error})` : '')),
      ...(m.image ? { image: `clients/${u}/${m.image}` } : {}), ...(m.canvaDesignId ? { canvaDesignId: m.canvaDesignId } : {}),
    }));
    const request = {
      id, status: 'pending', designer: currentDesigner(), username: u, chatId: chat.id, createdAt: new Date().toISOString(),
      message: text,
      size: { key: size, ...SIZES[size] },
      modify: base ? { requestId: base.requestId, canvaDesignId: base.canvaDesignId, canvaUrl: base.canvaUrl, image: base.image ? `clients/${u}/${base.image}` : null } : null,
      conversation,
      saveImageTo: `clients/${u}/images/${id}.png`,
      // Filled in by Cowork:
      reply: null, image: null, canvaDesignId: null, canvaUrl: null, error: null,
    };
    chat.messages.push(userMsg, botMsg);
    chat.updated = time;
    await fsp.mkdir(path.join(userDir(u), 'images'), { recursive: true });
    await writeJson(requestFile(id), request);
    seen.set(`${id}.json`, (await fsp.stat(requestFile(id))).mtimeMs);
    await saveChats(u);
    await log(u, u, base ? `${text}\n(change to ${base.image || base.canvaDesignId})` : text);
    return json(res, 201, { chat: summary(chat), messages: [userMsg, botMsg] });
  }
  const summary = (c) => ({ id: c.id, title: c.title, size: c.size, updated: c.updated });

  // ---------- admin (/admin) ----------
  // Enabled only when ADMIN_PASSWORD is set (e.g. in Hostinger's environment variables).
  async function admin(req, res, url, route) {
    if (!adminPassword || adminPassword.length < 8) {
      return json(res, 503, { error: 'Admin is turned off. Set ADMIN_PASSWORD (8+ characters) in the server’s environment variables and restart it.' });
    }
    if (route === 'POST /api/admin/login') {
      if (throttled(req)) return json(res, 429, { error: 'Too many attempts. Please wait 15 minutes and try again.' });
      let body;
      try { body = await readBody(req); } catch { return json(res, 400, { error: 'Invalid request' }); }
      const same = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());
      const ok = same(String(body.username || '').trim().toLowerCase(), adminUsername.toLowerCase()) & same(body.password || '', adminPassword);
      if (!ok) { failed(req); return json(res, 401, { error: 'Wrong admin username or password' }); }
      return startSession(req, res, adminUsername, { admin: true });
    }
    const sess = sessionOf(req);
    if (!sess?.admin) return json(res, 401, { error: 'Not signed in as admin' });
    if (route === 'GET /api/admin/me') return json(res, 200, { username: adminUsername });
    if (route === 'POST /api/admin/logout') {
      sessions.delete(sidHash(sidOf(req))); saveSessions();
      return json(res, 200, { ok: true }, { 'Set-Cookie': 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' });
    }
    if (route === 'GET /api/admin/users') {
      const list = await Promise.all(Object.values(users).map(async (rec) => {
        const chats = (await loadChats(rec.username)).chats;
        return { username: rec.username, created: rec.created, createdBy: rec.createdBy || 'signup', chats: chats.length,
          designs: chats.reduce((n, c) => n + c.messages.filter((m) => m.image).length, 0), lastActive: chats[0]?.updated || null };
      }));
      return json(res, 200, { users: list.sort((a, b) => a.username.localeCompare(b.username)) });
    }
    if (route === 'GET /api/admin/settings') return json(res, 200, readConfig());
    let body;
    try { body = await readBody(req); } catch { return json(res, 400, { error: 'Invalid request' }); }
    if (route === 'POST /api/admin/settings') {
      const patch = {};
      if (typeof body.allowSignup === 'boolean') patch.allowSignup = body.allowSignup;
      if (body.designer !== undefined) {
        const d = String(body.designer).trim().toLowerCase();
        if (!/^[a-z0-9_-]{2,30}$/.test(d)) return json(res, 400, { error: 'Designer name: 2–30 letters, numbers, _ or -' });
        patch.designer = d;
      }
      writeConfig(patch);
      return json(res, 200, readConfig());
    }
    if (route === 'POST /api/admin/users') {
      // One account per line: "username" (password generated) or "username password".
      const lines = String(body.accounts || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 200);
      const results = [];
      for (const line of lines) {
        const [username, given] = line.split(/[\s,;]+/);
        const password = given || newPassword();
        const error = await createUser(username, password, { byAdmin: true });
        results.push(error ? { username, error } : { username, password });
      }
      return json(res, 200, { results });
    }
    const rec = users[String(body.username || '').toLowerCase()];
    if (route === 'POST /api/admin/reset-password') {
      if (!rec) return json(res, 404, { error: 'No such user' });
      const password = String(body.password || '') || newPassword();
      if (password.length < 6) return json(res, 400, { error: 'Password must be at least 6 characters' });
      setPw(rec, password); saveUsers();
      endSessions((s) => !s.admin && s.u.toLowerCase() === rec.username.toLowerCase());
      return json(res, 200, { username: rec.username, password });
    }
    if (route === 'POST /api/admin/delete-user') {
      if (!rec) return json(res, 404, { error: 'No such user' });
      delete users[rec.username.toLowerCase()]; saveUsers();
      endSessions((s) => !s.admin && s.u.toLowerCase() === rec.username.toLowerCase());
      for (const r of streams.get(rec.username) || []) r.end();
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: 'Not found' });
  }

  async function api(req, res, url) {
    const route = `${req.method} ${url.pathname}`;
    refresh();
    if (route === 'GET /api/sizes') return json(res, 200, Object.fromEntries(Object.entries(SIZES).map(([k, v]) => [k, v.label])));
    if (route === 'GET /api/config') return json(res, 200, { allowSignup: readConfig().allowSignup });
    if (route === 'POST /api/register' || route === 'POST /api/login') {
      if (throttled(req)) return json(res, 429, { error: 'Too many attempts. Please wait 15 minutes and try again.' });
      let body;
      try { body = await readBody(req); } catch { return json(res, 400, { error: 'Invalid request' }); }
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      if (route === 'POST /api/register') {
        if (!readConfig().allowSignup) return json(res, 403, { error: 'Sign-up is closed. Ask the studio for an account.' });
        const err = await createUser(username, password);
        if (err) return json(res, err.includes('taken') ? 409 : 400, { error: err });
        return startSession(req, res, username, { status: 201 });
      }
      const rec = users[username.toLowerCase()];
      if (!USERNAME_RE.test(username) || !checkPw(rec, password)) { failed(req); return json(res, 401, { error: 'Wrong username or password' }); }
      return startSession(req, res, rec.username);
    }
    if (url.pathname.startsWith('/api/admin/')) return admin(req, res, url, route);

    const sess = sessionOf(req);
    const u = sess && !sess.admin ? sess.u : null;
    if (!u) return json(res, 401, { error: 'Not signed in' });
    if (route === 'GET /api/me') return json(res, 200, { username: u });
    if (route === 'POST /api/logout') {
      sessions.delete(sidHash(sidOf(req))); saveSessions();
      return json(res, 200, { ok: true }, { 'Set-Cookie': 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' });
    }
    if (route === 'GET /api/chats') return json(res, 200, { chats: (await loadChats(u)).chats.map(summary) });
    if (req.method === 'GET' && url.pathname.startsWith('/api/chats/')) {
      const chat = (await loadChats(u)).chats.find((c) => c.id === url.pathname.slice('/api/chats/'.length));
      return chat ? json(res, 200, { chat: summary(chat), messages: chat.messages }) : json(res, 404, { error: 'Chat not found' });
    }
    if (route === 'POST /api/send') return send(req, res, u);
    if (req.method === 'GET' && url.pathname.startsWith('/api/images/')) {
      // Only images Cowork delivered into this user's own chats.
      const requestId = url.pathname.slice('/api/images/'.length);
      const msg = (await loadChats(u)).chats.flatMap((c) => c.messages).find((m) => m.role === 'assistant' && m.requestId === requestId && m.image);
      if (!msg || !IMAGE_RE.test(msg.image)) return json(res, 404, { error: 'Not found' });
      const file = path.join(userDir(u), msg.image);
      const data = await fsp.readFile(file).catch(() => null);
      if (!data) return json(res, 404, { error: 'Not found' });
      const ext = path.extname(file).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'private, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'",
        ...(url.searchParams.has('download') ? { 'Content-Disposition': `attachment; filename="design-${requestId}${ext}"` } : {}),
      });
      return res.end(data);
    }
    if (route === 'GET /api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      if (!streams.has(u)) streams.set(u, new Set());
      streams.get(u).add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 25000);
      req.on('close', () => { clearInterval(ping); streams.get(u)?.delete(res); });
      return undefined;
    }
    return json(res, 404, { error: 'Not found' });
  }

  async function serveStatic(req, res, url) {
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/\/$/, '') === '/admin' ? 'admin.html'
      : decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const file = path.normalize(path.join(PUBLIC, rel));
    if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(404); return res.end('Not found'); }
    const data = await fsp.readFile(file).catch(() => null);
    if (!data) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    return res.end(data);
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const handler = url.pathname.startsWith('/api/') ? api : serveStatic;
    Promise.resolve(handler(req, res, url)).catch((e) => {
      console.error(e);
      if (!res.headersSent) json(res, 500, { error: 'Server error' }); else res.end();
    });
  });
  server.on('close', () => { clearInterval(timer); watcher?.close(); });
  server.studioDir = studioDir;
  server.scan = scan;
  return server;
}
