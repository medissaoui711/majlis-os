import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const port = 4182;
const base = `http://127.0.0.1:${port}`;
const dataDirectory = mkdtempSync(path.join(os.tmpdir(), 'majlis-os-review-storage-'));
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
  let health;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      health = await fetch(`${base}/api/health`);
      if (health.ok) return { child, health };
    } catch { /* wait for startup */ }
    await sleep(200);
  }
  child.kill('SIGTERM');
  if (child.exitCode === null && child.signalCode === null) {
    await Promise.race([once(child, 'exit'), sleep(1000)]);
  }
  throw new Error('Server did not become healthy. Startup output:\n' + startupOutput);
}

async function stopServer(child) {
  if (child.exitCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  await Promise.race([
    exited,
    sleep(5000).then(() => { throw new Error('Server did not shut down after SIGTERM.'); }),
  ]);
}

try {
  let started = await startServer();
  server = started.child;
  assert.deepEqual(await started.health.json(), {
    ok: true,
    app: 'majlis-os',
    team: { marketing: 8 },
    storage: 'sqlite-local',
  });

  const councils = await (await fetch(`${base}/api/councils`)).json();
  assert.equal(councils.marketing.length, 8);
  assert.equal(councils.marketing[0], 'Chief of Staff');
  assert.deepEqual(Object.keys(councils), ['marketing'], 'the public API exposes only the marketing team');
  assert.equal(councils.security.length, 12);
  assert.equal(councils.security[0], 'Chief Security Architect');

  const invalid = await fetch(`${base}/api/review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'x', description: 'short', scope: '', council: 'unknown', stack: [], idempotencyKey: 'bad-key' }),
  });
  assert.equal(invalid.status, 400, 'invalid intake is rejected');
  assert.ok((await invalid.json()).fields.title);

  const payload = {
    title: 'Review customer portal',
    description: 'Assess the customer portal before the next release.',
    scope: 'Review authentication, authorization, and exposed API endpoints.',
    council: 'security',
    stack: ['React', 'Node.js', 'ai'],
    idempotencyKey: 'intake-test-key-001',
  };
  const createdResponse = await fetch(`${base}/api/review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  assert.equal(createdResponse.status, 201, 'valid intake is created');
  const created = await createdResponse.json();
  assert.equal(created.review.status, 'intake');
  assert.equal(created.review.council, 'security');
  assert.ok(created.review.id);
  assert.ok(created.review.experts.includes('AI & LLM Security'));
  assert.equal(created.storage, 'sqlite-local');

  const duplicateResponse = await fetch(`${base}/api/review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  assert.equal(duplicateResponse.status, 200, 'duplicate idempotency key is not inserted twice');
  const duplicate = await duplicateResponse.json();
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.review.id, created.review.id);

  const listed = await (await fetch(`${base}/api/reviews`)).json();
  assert.equal(listed.storage, 'sqlite-local');
  assert.equal(listed.reviews.length, 1, 'reviews are listed from SQLite');
  assert.equal(listed.reviews[0].id, created.review.id);

  const marketingResponse = await fetch(`${base}/api/review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'Marketing launch review', description: 'Review the campaign launch plan and messaging.',
      scope: 'Assess positioning, channel plan, and launch readiness.', council: 'marketing',
      stack: [], idempotencyKey: 'intake-test-key-002',
    }),
  });
  const marketing = await marketingResponse.json();
  assert.equal(marketingResponse.status, 201);
  assert.ok(marketing.review.experts.includes('Strategist'));

  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/events`);
  const messages = [];
  socket.on('message', (message) => messages.push(JSON.parse(String(message))));
  await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  const liveReviewResponse = await fetch(`${base}/api/review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'Live event review', description: 'Verify realtime delivery for a new review intake.',
      scope: 'Confirm the server broadcasts the newly created review to connected clients.',
      council: 'security', stack: [], idempotencyKey: 'intake-live-event-003',
    }),
  });
  const liveReview = await liveReviewResponse.json();
  assert.equal(liveReviewResponse.status, 201);
  await fetch(`${base}/api/review/action`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'external-send', approved: false }),
  });
  for (let attempt = 0; attempt < 20 && !messages.some((event) => event.type === 'review.decision'); attempt += 1) await sleep(50);
  assert.ok(messages.some((event) => event.type === 'system.connected'));
  assert.ok(messages.some((event) => event.type === 'review.intake' && event.payload.id === liveReview.review.id));
  assert.deepEqual(messages.find((event) => event.type === 'review.decision')?.payload, { action: 'external-send', approved: false });
  socket.close();
  await once(socket, 'close');

  await stopServer(server);
  server = undefined;

  started = await startServer();
  server = started.child;
  assert.deepEqual(await started.health.json(), {
    ok: true,
    app: 'majlis-os',
    councils: { marketing: 8, security: 12 },
    storage: 'sqlite-local',
  });

  const afterRestart = await (await fetch(`${base}/api/reviews`)).json();
  assert.equal(afterRestart.reviews.length, 3, 'all reviews survive a server process restart');
  assert.ok(afterRestart.reviews.some((review) => review.id === created.review.id));

  const duplicateAfterRestartResponse = await fetch(`${base}/api/review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  assert.equal(duplicateAfterRestartResponse.status, 200, 'idempotency survives a server process restart');
  const duplicateAfterRestart = await duplicateAfterRestartResponse.json();
  assert.equal(duplicateAfterRestart.duplicate, true);
  assert.equal(duplicateAfterRestart.review.id, created.review.id);
  assert.equal((await (await fetch(`${base}/api/reviews`)).json()).reviews.length, 3);

  for (let index = 0; index < 201; index += 1) {
    const response = await fetch(`${base}/api/review`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: `Retention boundary review ${index}`,
        description: 'Exercise the configured review retention boundary.',
        scope: 'Verify that only the newest two hundred review records remain.',
        council: 'security', stack: [], idempotencyKey: `retention-key-${String(index).padStart(4, '0')}`,
      }),
    });
    assert.equal(response.status, 201);
  }
  const retained = await (await fetch(`${base}/api/reviews`)).json();
  assert.equal(retained.reviews.length, 200, 'the review retention limit remains 200');
  assert.ok(!retained.reviews.some((review) => review.id === created.review.id), 'oldest reviews are pruned');
  const reusedPrunedKey = await fetch(`${base}/api/review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  assert.equal(reusedPrunedKey.status, 201, 'idempotency keys are released when their retained review is pruned');

  console.log('Majlis OS tests passed: SQLite persistence, migrations, validation, idempotency, 200-review retention, council routing, and WebSocket events.');
} finally {
  if (server) await stopServer(server);
  rmSync(dataDirectory, { recursive: true, force: true });
}
