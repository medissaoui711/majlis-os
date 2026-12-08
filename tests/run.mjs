import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const port = 4182;
const base = `http://127.0.0.1:${port}`;
const dataDirectory = mkdtempSync(path.join(os.tmpdir(), 'majlis-os-agency-storage-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let server;

async function startServer() {
  const child = spawn(process.execPath, ['server/index.mjs'], {
    env: { ...process.env, PORT: String(port), MAJLIS_DATA_DIR: dataDirectory },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let startupOutput = '';
  child.stdout.on('data', (chunk) => { startupOutput += String(chunk); });
  child.stderr.on('data', (chunk) => { startupOutput += String(chunk); });
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const health = await fetch(`${base}/api/health`);
      if (health.ok) return { child, health };
    } catch { /* wait for startup */ }
    await sleep(200);
  }
  child.kill('SIGTERM');
  if (child.exitCode === null && child.signalCode === null) await Promise.race([once(child, 'exit'), sleep(1000)]);
  throw new Error('Server did not become healthy. Startup output:\n' + startupOutput);
}

async function stopServer(child) {
  if (child.exitCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  await Promise.race([exited, sleep(5000).then(() => { throw new Error('Server did not shut down after SIGTERM.'); })]);
}

try {
  let started = await startServer();
  server = started.child;
  const expectedHealth = { ok: true, app: 'majlis-os', team: { marketing: 8 }, storage: 'sqlite-local' };
  assert.deepEqual(await started.health.json(), expectedHealth);
  
  const unauthenticatedMe = await fetch(`${base}/api/auth/me`);
  assert.equal(unauthenticatedMe.status, 401, 'authentication identity endpoint rejects missing sessions');

  const unconfiguredLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ email: 'owner@example.test', password: 'not-a-real-password' }),
  });
  assert.equal(unconfiguredLogin.status, 503, 'authentication fails closed when the external security anchor is not configured');

  const teams = await (await fetch(`${base}/api/councils`)).json();
  assert.deepEqual(Object.keys(teams), ['marketing']);
  assert.equal(teams.marketing.length, 8);
  assert.equal(teams.marketing[0], 'Chief of Staff');

  const retiredSecurity = await fetch(`${base}/api/review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'Legacy security request',
      description: 'This security request is no longer supported.',
      scope: 'The retired security intake must be rejected by the agency API.',
      council: 'security', stack: [], idempotencyKey: 'retired-security-001',
    }),
  });
  assert.equal(retiredSecurity.status, 400, 'new security-council requests are rejected');

  const invalid = await fetch(`${base}/api/review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'x', description: 'short', scope: '', council: 'unknown', stack: [], idempotencyKey: 'bad-key' }),
  });
  assert.equal(invalid.status, 400, 'invalid agency intake is rejected');
  assert.ok((await invalid.json()).fields.title);

  const payload = {
    title: 'Review restaurant campaign',
    description: 'Assess the restaurant campaign before the next launch.',
    scope: 'Review positioning, target audience, content, and paid media plan.',
    council: 'marketing',
    stack: ['Instagram', 'Google Ads'],
    idempotencyKey: 'agency-intake-test-001',
  };
  const createdResponse = await fetch(`${base}/api/review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json();
  assert.equal(created.review.council, 'marketing');
  assert.ok(created.review.experts.includes('Strategist'));
  assert.equal(created.review.experts.includes('Chief Security Architect'), false);
  assert.equal(created.storage, 'sqlite-local');

  const duplicateResponse = await fetch(`${base}/api/review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  assert.equal(duplicateResponse.status, 200);
  const duplicate = await duplicateResponse.json();
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.review.id, created.review.id);

  const listed = await (await fetch(`${base}/api/reviews`)).json();
  assert.equal(listed.reviews.length, 1);
  assert.equal(listed.reviews[0].id, created.review.id);

  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/events`);
  const messages = [];
  socket.on('message', (message) => messages.push(JSON.parse(String(message))));
  await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  const liveResponse = await fetch(`${base}/api/review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'Live agency request',
      description: 'Verify realtime delivery for a new agency request.',
      scope: 'Confirm the server broadcasts a newly created marketing request.',
      council: 'marketing', stack: [], idempotencyKey: 'agency-live-event-002',
    }),
  });
  const live = await liveResponse.json();
  assert.equal(liveResponse.status, 201);
  await fetch(`${base}/api/review/action`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'external-send', approved: false }),
  });
  for (let attempt = 0; attempt < 20 && !messages.some((event) => event.type === 'review.decision'); attempt += 1) await sleep(50);
  assert.ok(messages.some((event) => event.type === 'system.connected'));
  assert.ok(messages.some((event) => event.type === 'review.intake' && event.payload.id === live.review.id));
  assert.deepEqual(messages.find((event) => event.type === 'review.decision')?.payload, { action: 'external-send', approved: false });
  socket.close();
  await once(socket, 'close');

  await stopServer(server);
  server = undefined;
  started = await startServer();
  server = started.child;
  assert.deepEqual(await started.health.json(), expectedHealth);
  const afterRestart = await (await fetch(`${base}/api/reviews`)).json();
  assert.equal(afterRestart.reviews.length, 2, 'agency requests survive a server restart');
  assert.ok(afterRestart.reviews.some((review) => review.id === created.review.id));

  const duplicateAfterRestart = await fetch(`${base}/api/review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  assert.equal(duplicateAfterRestart.status, 200, 'idempotency survives a server restart');
  assert.equal((await duplicateAfterRestart.json()).duplicate, true);

  for (let index = 0; index < 201; index += 1) {
    const response = await fetch(`${base}/api/review`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: `Retention boundary request ${index}`,
        description: 'Exercise the configured agency request retention boundary.',
        scope: 'Verify that only the newest two hundred agency requests remain.',
        council: 'marketing', stack: [], idempotencyKey: `agency-retention-${String(index).padStart(4, '0')}`,
      }),
    });
    assert.equal(response.status, 201);
  }
  const retained = await (await fetch(`${base}/api/reviews`)).json();
  assert.equal(retained.reviews.length, 200);
  assert.ok(!retained.reviews.some((review) => review.id === created.review.id));
  const reusedPrunedKey = await fetch(`${base}/api/review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  assert.equal(reusedPrunedKey.status, 201);

  console.log('Majlis OS tests passed: marketing-only agency intake, retired security intake rejection, SQLite persistence, migrations, validation, idempotency, retention, and WebSocket events.');
} finally {
  if (server) await stopServer(server);
  rmSync(dataDirectory, { recursive: true, force: true });
}
