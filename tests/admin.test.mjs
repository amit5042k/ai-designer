import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStudioServer } from '../lib/studio.js';

async function start(opts = {}) {
  const studioDir = opts.studioDir || fs.mkdtempSync(path.join(os.tmpdir(), 'studio-admin-'));
  const server = createStudioServer({ studioDir, pollMs: 1000, adminUsername: 'boss', adminPassword: 'adm1n-secret', ...opts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (jar, p, body) => {
    const r = await fetch(base + p, body === undefined ? { headers: { cookie: jar.cookie || '' } }
      : { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: jar.cookie || '' }, body: JSON.stringify(body) });
    const sc = r.headers.get('set-cookie');
    if (sc) jar.cookie = sc.split(';')[0];
    return { status: r.status, data: await r.json().catch(() => ({})) };
  };
  const stop = (keep = false) => new Promise((r) => { server.closeAllConnections(); server.close(r); if (!keep) fs.rmSync(studioDir, { recursive: true, force: true }); });
  return { studioDir, call, stop };
}

test('admin creates client accounts in bulk, resets passwords, removes accounts and closes sign-up', async () => {
  const s = await start();
  const admin = {}; const client = {};
  try {
    assert.equal((await s.call(admin, '/api/admin/users')).status, 401);
    assert.equal((await s.call(admin, '/api/admin/login', { username: 'boss', password: 'wrong' })).status, 401);
    assert.equal((await s.call(admin, '/api/admin/login', { username: 'BOSS', password: 'adm1n-secret' })).status, 200);

    const made = await s.call(admin, '/api/admin/users', { accounts: 'priya\nrahul  Rahul2026!\nbad name\npriya\nboss' });
    const byName = Object.fromEntries(made.data.results.slice().reverse().map((r) => [r.username, r])); // first result per name
    assert.match(byName.priya.password, /^[A-Za-z0-9]{12}$/);
    assert.equal(byName.rahul.password, 'Rahul2026!');
    assert.ok(byName.bad.error);
    assert.equal(made.data.results.filter((r) => r.username === 'priya')[1].error, 'That username is already taken');
    assert.equal(byName.boss.error, 'That username is already taken', 'admin name is reserved');
    assert.ok(!fs.readFileSync(path.join(s.studioDir, '.users.json'), 'utf8').includes('Rahul2026!'), 'passwords are hashed');

    // The admin session is not a client session, and clients can't use admin endpoints.
    assert.equal((await s.call(admin, '/api/me')).status, 401);
    assert.equal((await s.call(client, '/api/login', { username: 'rahul', password: 'Rahul2026!' })).status, 200);
    assert.equal((await s.call(client, '/api/admin/users')).status, 401);
    await s.call(client, '/api/send', { text: 'birthday card' });

    const list = (await s.call(admin, '/api/admin/users')).data.users;
    assert.deepEqual(list.map((u) => [u.username, u.chats, u.createdBy]), [['priya', 0, 'admin'], ['rahul', 1, 'admin']]);

    // Reset signs the client out; the new password works, the old one doesn't.
    const reset = await s.call(admin, '/api/admin/reset-password', { username: 'rahul' });
    assert.equal((await s.call(client, '/api/me')).status, 401);
    assert.equal((await s.call(client, '/api/login', { username: 'rahul', password: 'Rahul2026!' })).status, 401);
    assert.equal((await s.call(client, '/api/login', { username: 'rahul', password: reset.data.password })).status, 200);

    // Removing an account signs them out and keeps their files; re-creating restores the chats.
    await s.call(admin, '/api/admin/delete-user', { username: 'rahul' });
    assert.equal((await s.call(client, '/api/me')).status, 401);
    assert.ok(fs.existsSync(path.join(s.studioDir, 'clients/rahul/rahul.txt')));
    assert.equal((await s.call({}, '/api/register', { username: 'rahul', password: 'secret1' })).status, 409, 'self sign-up can’t take a removed name');
    await s.call(admin, '/api/admin/users', { accounts: 'rahul again123' });
    const back = {};
    await s.call(back, '/api/login', { username: 'rahul', password: 'again123' });
    assert.equal((await s.call(back, '/api/chats')).data.chats.length, 1);

    // Settings: close sign-up and switch designer.
    assert.equal((await s.call({}, '/api/config')).data.allowSignup, true);
    const set = await s.call(admin, '/api/admin/settings', { allowSignup: false, designer: 'gemini' });
    assert.equal(set.data.designer, 'gemini');
    assert.equal((await s.call({}, '/api/config')).data.allowSignup, false);
    assert.equal((await s.call({}, '/api/register', { username: 'newbie', password: 'secret1' })).status, 403);
    assert.equal(JSON.parse(fs.readFileSync(path.join(s.studioDir, 'studio.json'), 'utf8')).designer, 'gemini');
    assert.equal((await s.call(admin, '/api/admin/settings', { designer: 'Bad Name!' })).status, 400);
  } finally { await s.stop(); }
});

test('sign-ins survive a restart; admin is off without ADMIN_PASSWORD; repeated wrong passwords are throttled', async () => {
  const a = await start();
  const jar = {};
  await a.call(jar, '/api/register', { username: 'meera', password: 'secret1' });
  await a.stop(true);
  const b = await start({ studioDir: a.studioDir });
  try {
    assert.equal((await b.call(jar, '/api/me')).data.username, 'meera');
    assert.ok(!fs.readFileSync(path.join(a.studioDir, '.sessions.json'), 'utf8').includes(jar.cookie.slice(4)), 'only hashes are stored');
    for (let i = 0; i < 10; i++) await b.call({}, '/api/login', { username: 'meera', password: 'nope123' });
    assert.equal((await b.call({}, '/api/login', { username: 'meera', password: 'secret1' })).status, 429);
  } finally { await b.stop(); }

  const c = await start({ adminPassword: '' });
  try {
    const r = await c.call({}, '/api/admin/login', { username: 'admin', password: '' });
    assert.equal(r.status, 503);
    assert.match(r.data.error, /ADMIN_PASSWORD/);
  } finally { await c.stop(); }
});
