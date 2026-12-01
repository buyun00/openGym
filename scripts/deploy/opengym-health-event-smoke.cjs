const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

const date = '2026-10-01';
const otherDate = '2026-09-30';
const uid = 'smoke-user';
const common = { sleep_hours: 6.25, deep_min: 48, resting_hr: 61, hrv_ms: 33.2, steps: 5678 };
const untouched = { sleep_hours: 8.2, feel: 2, steps: 4567 };
const t = Date.parse(date + 'T09:00:00+08:00');
const oldWeight = { d: date, w: 68.1, t: t - 1 };
const otherWeight = { d: otherDate, w: 68.1, t: t + 1 };
const testCases = [
  { name: 'weight-only', payload: { weight_kg: 70.2 }, entries: [oldWeight], weight: 70.2, sleep: 6.25 },
  { name: 'sleep-only', payload: { sleep: 7 }, entries: [otherWeight], weight: null, sleep: 7, seededFeel: 4, feel: 4 },
  { name: 'sleep-weight-feel', payload: { sleep: 7.5, weight_kg: 70.3, feel: 3 }, entries: [oldWeight], weight: 70.3, sleep: 7.5, seededFeel: 4, feel: 3 },
  { name: 'sleep-only-carry', payload: { sleep_hours: 7.2 }, entries: [{ d: date, w: 84.9, t }, otherWeight, oldWeight], weight: 84.9, sleep: 7.2, carry: true },
  { name: 'sleep-only-carry-lb', payload: { sleep_hours: 7.4 }, unit: 'lb', entries: [{ d: date, w: 187.2, t }], weight: 84.9, sleep: 7.4, carry: true },
];

const loopbackOnly = [
  "import { Server } from 'node:net';",
  'const listen = Server.prototype.listen;',
  'Server.prototype.listen = function (port, ...rest) {',
  "  return typeof port === 'number' ? listen.call(this, port, '127.0.0.1', ...rest) : listen.call(this, port, ...rest);",
  '};',
].join('\n');

async function waitFor(get, failure) {
  const deadline = Date.now() + 6000;
  do {
    const value = get();
    if (value !== undefined) return value;
    await delay(25);
  } while (Date.now() < deadline);
  throw new Error(failure);
}

async function run(item) {
  const hits = [];
  const stub = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    const hit = { method: req.method, url: req.url, type: req.headers['x-opengym-event'] };
    try {
      hit.event = JSON.parse(body);
      hit.status = 204;
    } catch {
      hit.body = body;
      hit.status = 400;
    }
    hits.push(hit);
    res.writeHead(hit.status).end();
  });
  const tempRoot = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(tempRoot, 'opengym-health-event-'));
  const healthFile = path.join(dir, 'health-' + uid + '.json');
  const stateFile = path.join(dir, 'state-' + uid + '.json');
  const actual = { scenario: item.name };
  let child;
  let done;
  let log = '';
  try {
    stub.listen(0, '127.0.0.1');
    await once(stub, 'listening');
    const token = crypto.randomUUID();
    const prior = { ...common, t: 1 };
    if (item.seededFeel !== undefined) prior.feel = item.seededFeel;
    const seed = { unit: item.unit ?? 'kg', bodyweight: item.entries, _rev: 1 };
    fs.writeFileSync(path.join(dir, 'secret'), crypto.randomBytes(32).toString('hex'));
    fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ users: [{ id: uid, name: 'Local smoke' }], creds: [], subs: [] }));
    fs.writeFileSync(healthFile, JSON.stringify({ [otherDate]: untouched, [date]: prior }));
    fs.writeFileSync(stateFile, JSON.stringify(seed));
    const oldStateBytes = fs.readFileSync(stateFile);
    const oldHealthBytes = fs.readFileSync(healthFile);

    const localEnv = Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP']
      .filter(k => process.env[k]).map(k => [k, process.env[k]]));
    child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(loopbackOnly), 'server.js'], {
      cwd: process.env.OPENGYM_SMOKE_API_DIR || path.resolve(__dirname, '../../api'),
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...localEnv, PORT: '0', DATA_DIR: dir, REQUIRE_API_TOKEN: '1', COACH_DISABLED: '1',
        WEIGHT_HOOK_TOKEN: token, WEIGHT_HOOK_UID: uid,
        WORKOUT_WEBHOOK_URL: 'http://127.0.0.1:' + stub.address().port + '/stub',
      },
    });
    done = once(child, 'exit').catch(err => { log += err.message; });
    child.stdout.on('data', d => log += d);
    child.stderr.on('data', d => log += d);
    const port = await waitFor(() => /gym-api on :(\d+)/.exec(log)?.[1], 'API startup failed');
    const beforePost = Date.now();
    const response = await fetch('http://127.0.0.1:' + port + '/api/hook/body', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ date, ...item.payload }), signal: AbortSignal.timeout(4000),
    });
    const afterPost = Date.now();
    actual.HTTP = response.status;
    actual.response = await response.text();
    const result = actual.response = JSON.parse(actual.response);
    assert.equal(response.status, 200);
    assert.equal(result.ok, true);
    assert.equal(Object.hasOwn(result, 'weight_kg'), item.payload.weight_kg != null);
    assert.equal(Object.hasOwn(result, 'weight_source'), false);
    await waitFor(() => log.includes(' -> 204 (attempt 1)') || undefined, 'stub delivery failed');
    await delay(125);
    assert.equal(hits.length, 1);
    const received = hits[0];
    assert.equal(received.status, 204);
    assert.equal(received.event.id, result.event_id);
    assert.equal(received.event.type, 'health.daily');
    assert.equal(received.type, 'health.daily');
    assert.equal(received.method, 'POST');
    assert.equal(received.url, '/stub');
    const occurredAt = Date.parse(received.event.occurred_at);
    assert.ok(occurredAt >= beforePost && occurredAt <= afterPost, 'occurred_at must fall within the upload');

    const healthBytes = fs.readFileSync(healthFile);
    const stateBytes = fs.readFileSync(stateFile);
    const health = JSON.parse(healthBytes);
    const state = JSON.parse(stateBytes);
    const day = health[date];
    const data = received.event.data;
    const healthUnchanged = oldHealthBytes.equals(healthBytes);
    const stateUnchanged = oldStateBytes.equals(stateBytes);
    actual.health = health;
    actual.state = state;
    actual.healthByteUnchanged = healthUnchanged;
    actual.stateByteUnchanged = stateUnchanged;
    assert.deepEqual(health[otherDate], untouched);
    for (const [key, value] of Object.entries(common)) {
      const expected = key === 'sleep_hours' ? item.sleep : value;
      assert.equal(day[key], expected, 'health file: ' + key);
      assert.equal(data[key], expected, 'event: ' + key);
    }
    assert.equal(Object.hasOwn(day, 'feel'), item.feel !== undefined);
    assert.equal(day.feel, item.feel);
    assert.equal(data.feel, item.feel ?? null);
    assert.equal(Object.hasOwn(day, 'weight_kg'), false);
    assert.equal(Object.hasOwn(day, 'weight_source'), false);
    assert.equal(data.date, date);
    if (item.unit === 'lb') {
      assert.equal(typeof data.weight_kg, 'number');
      assert.ok(Math.abs(data.weight_kg - item.weight) <= 0.05);
    } else {
      assert.equal(data.weight_kg, item.weight);
    }
    if (item.carry) assert.equal(data.weight_source, 'carry');
    else assert.equal('weight_source' in data, false);
    assert.equal(data.lean_mass_kg, null);
    assert.equal(data.body_fat_pct, null);
    assert.equal(Object.hasOwn(data, 't'), false);
    const sameDay = state.bodyweight.filter(entry => entry.d === date);
    if (item.payload.weight_kg != null) {
      assert.equal(sameDay.length, 1);
      assert.equal(sameDay[0].w, item.payload.weight_kg);
    }
    assert.equal(healthUnchanged, item.name === 'weight-only');
    assert.equal(stateUnchanged, item.payload.weight_kg == null);
    return {
      scenario: item.name, HTTP: response.status, stubHTTP: received.status, events: hits.length,
      health: { sleep_hours: day.sleep_hours, feel: day.feel ?? '<absent>', byteUnchanged: healthUnchanged },
      state: { unit: state.unit, sameDay, byteUnchanged: stateUnchanged },
      occurred_at: received.event.occurred_at, eventData: data, otherDateUnchanged: true,
    };
  } catch (error) {
    console.error(JSON.stringify({ ...actual, stub: hits, error: error.message, log }));
    throw error;
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    await done;
    await new Promise(resolve => stub.close(resolve));
    if (path.dirname(fs.realpathSync(dir)) === tempRoot) fs.rmSync(dir, { recursive: true, force: true });
  }
}

(async () => {
  for (const item of testCases) console.log(JSON.stringify(await run(item)));
})().catch(error => { console.error(error); process.exitCode = 1; });
