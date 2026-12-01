import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { boundPort } from './helpers.mjs';
import { createPersonalConfig } from '../ios-personal.js';

test('strict gate blocks anonymous routes, bounds failures and preserves credential scopes', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-gate-'));
  const secret = crypto.randomBytes(32).toString('hex');
  const user = { id: 'private-user', name: 'Private' };
  fs.writeFileSync(path.join(dir, 'secret'), secret);
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ users: [user], creds: [], subs: [] }));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: '0', DATA_DIR: dir, REQUIRE_API_TOKEN: '1', TRUST_PROXY: '0',
      WEIGHT_HOOK_TOKEN: 'test-hook-token', WEIGHT_HOOK_UID: user.id, COACH_DISABLED: '1' }
  });
  t.after(async () => { const stopped = once(child, 'exit'); child.kill(); await stopped; fs.rmSync(dir, { recursive: true, force: true }); });
  let log = ''; child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d);
  const base = `http://127.0.0.1:${await boundPort(child, () => log)}`;
  for (const route of ['/api/config', '/api/data', '/api/register/options', '/unknown', '/api/health']) {
    assert.equal((await fetch(base + route, { headers: { 'X-Forwarded-For': '1.2.3.4' } })).status, 401);
  }
  const locked = await fetch(base + '/api/config', { headers: { 'X-Forwarded-For': '9.8.7.6' } });
  assert.equal(locked.status, 429); assert.ok(Number(locked.headers.get('retry-after')) >= 60);
  const token = createPersonalConfig([user], secret, 'https://example.com').token;
  const headers = { Authorization: `Bearer ${token}` };
  assert.equal((await fetch(base + '/api/me', { headers })).status, 200);
  assert.equal((await fetch(base + '/api/data', { headers })).status, 200);
  assert.equal((await fetch(base + '/api/admin/users', { headers })).status, 429);
  assert.equal((await fetch(base + '/api/data', { headers: { Authorization: 'Bearer test-hook-token' } })).status, 429);
  assert.equal((await fetch(base + '/api/hook/equipment', { headers: { Authorization: 'Bearer test-hook-token' } })).status, 200);
  assert.equal((await fetch(base + '/api/health')).status, 200);
  assert.equal((await fetch(base + '/api/data', { method: 'OPTIONS' })).status, 204);
  const payload = `${user.id}:${Date.now() + 60000}:0`;
  const session = payload + '.' + crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  assert.equal((await fetch(base + '/api/config', { headers: { Authorization: `Bearer ${session}` } })).status, 200);
});
