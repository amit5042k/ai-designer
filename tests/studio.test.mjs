import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createStudioServer } from '../lib/studio.js';
import { startGeminiWorker, buildGeminiBody, readGeminiResponse } from '../workers/gemini.js';

// 1×1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

async function start() {
  const studioDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-'));
  const server = createStudioServer({ studioDir, pollMs: 100 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const jar = { cookie: '' };
  const call = async (p, body, { raw = false, as = jar } = {}) => {
    const r = await fetch(base + p, body === undefined ? { headers: { cookie: as.cookie } }
      : { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: as.cookie }, body: JSON.stringify(body) });
    const sc = r.headers.get('set-cookie');
    if (sc) as.cookie = sc.split(';')[0];
    return raw ? r : { status: r.status, data: await r.json() };
  };
  const events = () => new Promise((res) => {
    const got = [];
    const req = http.get(`${base}/api/events`, { headers: { cookie: jar.cookie } }, (resp) => {
      resp.setEncoding('utf8');
      resp.on('data', (c) => { for (const m of c.matchAll(/^data: (.*)$/gm)) got.push(JSON.parse(m[1])); });
      res({ got, close: () => req.destroy() });
    });
  });
  const stop = () => { server.closeAllConnections(); server.close(); fs.rmSync(studioDir, { recursive: true, force: true }); };
  return { studioDir, call, events, stop };
}
const waitFor = async (fn, ms = 4000) => {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 50)); }
  return false;
};
const readReq = (dir, id) => JSON.parse(fs.readFileSync(path.join(dir, 'requests', `${id}.json`), 'utf8'));
const writeReq = (dir, r) => fs.writeFileSync(path.join(dir, 'requests', `${r.id}.json`), JSON.stringify(r));

test('a client message is queued for Cowork, the design comes back to the chat, and a follow-up modifies it', async () => {
  const s = await start();
  try {
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.studioDir, 'studio.json'), 'utf8')), { designer: 'cowork' });
    assert.ok(fs.existsSync(path.join(s.studioDir, 'PROTOCOL.md')));
    assert.equal((await s.call('/api/send', { text: 'hi' })).status, 401);
    assert.equal((await s.call('/api/register', { username: 'priya', password: 'secret1' })).status, 201);

    const sent = await s.call('/api/send', { text: 'Diwali card with diyas', size: 'card' });
    assert.equal(sent.status, 201);
    const chatId = sent.data.chat.id;
    const id = sent.data.messages[1].requestId;
    let req = readReq(s.studioDir, id);
    assert.equal(req.status, 'pending');
    assert.equal(req.designer, 'cowork');
    assert.equal(req.username, 'priya');
    assert.equal(req.message, 'Diwali card with diyas');
    assert.deepEqual(req.size, { key: 'card', label: 'Greeting card (5×7 in)', width: 1500, height: 2100 });
    assert.equal(req.saveImageTo, `clients/priya/images/${id}.png`);
    assert.match(fs.readFileSync(path.join(s.studioDir, 'clients/priya/priya.txt'), 'utf8'), /\] priya: Diwali card with diyas\n$/);
    assert.equal((await s.call('/api/send', { text: 'another', chatId })).status, 409, 'one reply at a time per chat');

    const ev = await s.events();
    // Cowork picks it up...
    writeReq(s.studioDir, { ...req, status: 'working', startedAt: new Date().toISOString() });
    assert.ok(await waitFor(() => ev.got.some((e) => e.message?.status === 'working')));
    // ...marks it done before the image exists (must not deliver yet)...
    writeReq(s.studioDir, { ...req, status: 'done', image: req.saveImageTo, reply: 'Here is your Diwali card!', canvaDesignId: 'DAF123', canvaUrl: 'https://www.canva.com/design/DAF123/edit' });
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(!ev.got.some((e) => e.message?.status === 'done'));
    // ...then the image lands.
    fs.writeFileSync(path.join(s.studioDir, req.saveImageTo), PNG);
    assert.ok(await waitFor(() => ev.got.some((e) => e.message?.status === 'done')));
    const done = ev.got.find((e) => e.message?.status === 'done').message;
    assert.equal(done.image, `images/${id}.png`);
    assert.equal(done.text, 'Here is your Diwali card!');
    assert.equal(done.canvaDesignId, 'DAF123');
    ev.close();

    const img = await s.call(`/api/images/${id}?download=1`, undefined, { raw: true });
    assert.equal(img.headers.get('content-type'), 'image/png');
    assert.match(img.headers.get('content-disposition'), /attachment/);
    assert.deepEqual(Buffer.from(await img.arrayBuffer()), PNG);
    assert.match(fs.readFileSync(path.join(s.studioDir, 'clients/priya/priya.txt'), 'utf8'), /studio: Here is your Diwali card!\n {4}\[image: images\//);

    // Follow-up in the same chat = modify the last design, with conversation context.
    const again = await s.call('/api/send', { text: 'make the text silver', chatId });
    req = readReq(s.studioDir, again.data.messages[1].requestId);
    assert.deepEqual(req.modify, { requestId: id, canvaDesignId: 'DAF123', canvaUrl: 'https://www.canva.com/design/DAF123/edit', image: `clients/priya/images/${id}.png` });
    assert.equal(req.conversation.length, 2);
    assert.equal(req.conversation[1].canvaDesignId, 'DAF123');
    assert.equal(req.size.key, 'card', 'chat keeps its size');

    // A failure reaches the chat with Cowork's message.
    writeReq(s.studioDir, { ...req, status: 'failed', error: 'Canva was unavailable.' });
    assert.ok(await waitFor(async () => (await s.call(`/api/chats/${chatId}`)).data.messages.at(-1).status === 'failed'));
    assert.equal((await s.call(`/api/chats/${chatId}`)).data.messages.at(-1).error, 'Canva was unavailable.');

    // Switching the designer applies to the next message, without a restart.
    fs.writeFileSync(path.join(s.studioDir, 'studio.json'), '{ "designer": "gemini" }');
    const g = await s.call('/api/send', { text: 'phone wallpaper, mountains', size: 'phone' });
    assert.equal(readReq(s.studioDir, g.data.messages[1].requestId).designer, 'gemini');
    assert.equal((await s.call('/api/chats')).data.chats.length, 2);

    // Other clients can't see priya's chats or images; bad image paths are ignored.
    const other = { cookie: '' };
    await s.call('/api/register', { username: 'rahul', password: 'secret2' }, { as: other });
    assert.equal((await s.call(`/api/images/${id}`, undefined, { as: other })).status, 404);
    assert.equal((await s.call(`/api/chats/${chatId}`, undefined, { as: other })).status, 404);
    const r2 = await s.call('/api/send', { text: 'x' }, { as: other });
    const evil = readReq(s.studioDir, r2.data.messages[1].requestId);
    writeReq(s.studioDir, { ...evil, status: 'done', image: '../priya/images/' + `${id}.png`, reply: '' });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal((await s.call(`/api/chats/${r2.data.chat.id}`, undefined, { as: other })).data.messages.at(-1).status, 'working');
  } finally { s.stop(); }
});

test('Gemini designer answers requests addressed to it, including edits of the previous image', async () => {
  const s = await start();
  const calls = [];
  const fakeFetch = async (url, opts) => {
    calls.push({ url, headers: opts.headers, body: JSON.parse(opts.body) });
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [
      { text: 'A misty mountain sunrise.' }, { inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } },
    ] } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const worker = startGeminiWorker({ studioDir: s.studioDir, apiKey: 'test-key', intervalMs: 100, fetchImpl: fakeFetch });
  try {
    await s.call('/api/register', { username: 'meera', password: 'secret1' });
    // Addressed to cowork: Gemini leaves it alone.
    const c = await s.call('/api/send', { text: 'for cowork' });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(readReq(s.studioDir, c.data.messages[1].requestId).status, 'pending');
    assert.equal(calls.length, 0);

    fs.writeFileSync(path.join(s.studioDir, 'studio.json'), '{ "designer": "gemini" }');
    const sent = await s.call('/api/send', { text: 'phone wallpaper, misty mountains', size: 'phone' });
    const chatId = sent.data.chat.id;
    assert.ok(await waitFor(async () => (await s.call(`/api/chats/${chatId}`)).data.messages.at(-1).status === 'done'));
    const msg = (await s.call(`/api/chats/${chatId}`)).data.messages.at(-1);
    assert.equal(msg.text, 'A misty mountain sunrise.');
    assert.match(msg.image, /^images\/.+\.png$/);
    assert.match(calls[0].url, /models\/gemini-2\.5-flash-image:generateContent$/);
    assert.equal(calls[0].headers['x-goog-api-key'], 'test-key');
    assert.equal(calls[0].body.generationConfig.imageConfig.aspectRatio, '9:16');
    assert.equal(calls[0].body.contents[0].parts.length, 1);

    await s.call('/api/send', { text: 'add a crescent moon', chatId });
    assert.ok(await waitFor(() => calls.length === 2));
    const edit = calls[1].body.contents[0].parts;
    assert.match(edit[0].text, /Edit the attached design[\s\S]*add a crescent moon/);
    assert.equal(edit[1].inline_data.mime_type, 'image/png');
    assert.equal(edit[1].inline_data.data, PNG.toString('base64'));
  } finally { worker.stop(); s.stop(); }
});

test('Gemini helpers: square/auto sizing and blocked responses', () => {
  const body = buildGeminiBody({ message: 'x', size: { key: 'auto' }, conversation: [] }, null);
  assert.equal(body.generationConfig.imageConfig, undefined);
  assert.deepEqual(buildGeminiBody({ message: 'x', size: { key: 'square' } }, null).generationConfig.imageConfig, { aspectRatio: '1:1' });
  assert.equal(readGeminiResponse({ promptFeedback: { blockReason: 'SAFETY' } }).blocked, 'SAFETY');
  assert.deepEqual(readGeminiResponse({ candidates: [{ content: { parts: [{ text: 'Which colours?' }] } }] }), { image: null, text: 'Which colours?', blocked: null });
});
