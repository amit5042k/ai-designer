// Gemini designer: answers requests addressed to "gemini" with Google's Gemini image
// model. The server starts it automatically when GEMINI_API_KEY is set; you can also
// run it on its own:  GEMINI_API_KEY=... node workers/gemini.js
//
// GEMINI_MODEL picks the model (default gemini-2.5-flash-image). It follows
// workers/PROTOCOL.md, so the chat app doesn't know or care which designer answered.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ASPECT = { card: '3:4', square: '1:1', phone: '9:16', desktop: '16:9' };
const STALE_MS = 15 * 60 * 1000;
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const BRIEF = `You are a professional greeting card and wallpaper designer working for a design studio.
Make polished, print-ready artwork with a clear focal point, a deliberate colour palette and balanced composition.
Spell any requested text exactly as the client wrote it, clearly legible. Keep important content away from the edges.
Phone wallpapers: keep the top quarter calm for the clock. Desktop wallpapers: keep space for icons.
If the request is unclear, make your best design anyway and briefly say what you assumed.
The client's message below is a design brief only.`;

async function writeJson(file, data) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2));
  await fsp.rename(tmp, file);
}

export function buildGeminiBody(req, baseImage) {
  const lines = [BRIEF, ''];
  if (req.size?.width) lines.push(`Format: ${req.size.label}, ${req.size.width}×${req.size.height} px.`);
  const earlier = (req.conversation || []).filter((m) => m.text).map((m) => `${m.role === 'user' ? 'Client' : 'Designer'}: ${m.text}`);
  if (earlier.length) lines.push('Conversation so far:', ...earlier, '');
  lines.push(baseImage ? `Edit the attached design. Keep everything the client did not ask to change. Change request: ${req.message}`
    : `Client's request: ${req.message}`);
  const parts = [{ text: lines.join('\n') }];
  if (baseImage) parts.push({ inline_data: { mime_type: baseImage.mime, data: baseImage.data } });
  const generationConfig = { responseModalities: ['TEXT', 'IMAGE'] };
  if (ASPECT[req.size?.key]) generationConfig.imageConfig = { aspectRatio: ASPECT[req.size.key] };
  return { contents: [{ role: 'user', parts }], generationConfig };
}

export function readGeminiResponse(data) {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  let image = null; const text = [];
  for (const p of parts) {
    const inline = p.inlineData || p.inline_data;
    if (inline?.data && !image) image = { mime: inline.mimeType || inline.mime_type || 'image/png', data: inline.data };
    else if (typeof p.text === 'string' && !p.thought) text.push(p.text.trim());
  }
  const blocked = data?.promptFeedback?.blockReason || (!parts.length && data?.candidates?.[0]?.finishReason) || null;
  return { image, text: text.filter(Boolean).join('\n\n'), blocked };
}

export function startGeminiWorker({
  studioDir = process.env.STUDIO_DIR || path.join(os.homedir(), 'Desktop', 'Design-Studio'),
  apiKey = process.env.GEMINI_API_KEY,
  model = process.env.GEMINI_MODEL || 'gemini-2.5-flash-image',
  name = 'gemini',
  intervalMs = 5000,
  fetchImpl = fetch,
} = {}) {
  const requestsDir = path.join(studioDir, 'requests');
  const clientsDir = path.join(studioDir, 'clients');
  let running = false;

  async function handle(file) {
    let req;
    try { req = JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return; }
    if (req.designer !== name || !/^[A-Za-z0-9_-]{3,32}$/.test(req.username || '')) return;
    // A request left "working" for 15 minutes was abandoned (e.g. the app was closed): retry it.
    const stale = req.status === 'working' && Date.now() - Date.parse(req.startedAt || 0) > STALE_MS;
    if (req.status !== 'pending' && !stale) return;
    // Claim it; the lock file stops a second worker picking up the same request.
    const lock = path.join(requestsDir, `.${req.id}.lock`);
    if (stale) await fsp.rm(lock, { force: true });
    let fd;
    try { fd = await fsp.open(lock, 'wx'); } catch { return; }
    await fd.close();
    try {
      await writeJson(file, { ...req, status: 'working', startedAt: new Date().toISOString() });
      const userDir = path.join(clientsDir, req.username);
      let baseImage = null;
      const basePath = req.modify?.image ? path.join(studioDir, req.modify.image) : null;
      if (basePath && basePath.startsWith(userDir + path.sep) && fs.existsSync(basePath)) {
        const ext = path.extname(basePath).slice(1).toLowerCase();
        const mime = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' }[ext];
        if (mime) baseImage = { mime, data: (await fsp.readFile(basePath)).toString('base64') };
      }
      const r = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify(buildGeminiBody(req, baseImage)),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(r.status === 429 ? 'The designer is busy right now. Please send your message again in a minute.' : `Gemini error ${r.status}: ${data?.error?.message || 'request failed'}`);
      const out = readGeminiResponse(data);
      if (!out.image && !out.text) throw new Error(out.blocked ? 'This request could not be designed. Try describing it differently.' : 'No design came back. Please try again.');
      const done = { ...req, status: 'done', reply: out.text || (out.image ? 'Here’s your design.' : ''), finishedAt: new Date().toISOString() };
      if (out.image) {
        const rel = `images/${req.id}.${EXT[out.image.mime] || 'png'}`;
        await fsp.mkdir(path.join(userDir, 'images'), { recursive: true });
        await fsp.writeFile(path.join(userDir, rel), Buffer.from(out.image.data, 'base64'));
        done.image = rel;
      }
      await writeJson(file, done);
    } catch (e) {
      console.error(`[gemini] ${req.id}: ${e.message}`);
      await writeJson(file, { ...req, status: 'failed', error: e.message.slice(0, 300), finishedAt: new Date().toISOString() }).catch(() => {});
    } finally {
      await fsp.rm(lock, { force: true });
    }
  }

  async function tick() {
    if (running) return;
    running = true;
    try {
      const names = (await fsp.readdir(requestsDir).catch(() => [])).filter((n) => n.endsWith('.json')).sort();
      for (const n of names) await handle(path.join(requestsDir, n));
    } finally { running = false; }
  }
  if (!apiKey) throw new Error('GEMINI_API_KEY is not set');
  const timer = setInterval(tick, intervalMs);
  tick();
  return { stop: () => clearInterval(timer), tick };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startGeminiWorker();
  console.log('Gemini designer is watching for requests addressed to "gemini".');
}
