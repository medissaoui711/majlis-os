import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';

const port = 4182;
const base = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, ['server/index.mjs'], {
  env: { ...process.env, PORT: String(port) }, stdio: 'ignore',
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
try {
  let health;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try { health = await fetch(`${base}/api/health`); if (health.ok) break; } catch { /* wait for startup */ }
    await sleep(200);
  }
  assert.ok(health?.ok, 'server starts');
  assert.deepEqual(await health.json(), { ok: true, app: 'majlis-os', councils: { marketing: 8, security: 12 }, storage: 'memory-only' });

  const councils = await (await fetch(`${base}/api/councils`)).json();
  assert.equal(councils.marketing.length, 8);
  assert.equal(councils.marketing[0], 'Chief of Staff');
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
  assert.equal(created.storage, 'memory-only');

  const duplicateResponse = await fetch(`${base}/api/review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  assert.equal(duplicateResponse.status, 200, 'duplicate idempotency key is not inserted twice');
  const duplicate = await duplicateResponse.json();
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.review.id, created.review.id);

  const listed = await (await fetch(`${base}/api/reviews`)).json();
  assert.equal(listed.reviews.length, 1, 'reviews are listed from process memory');
  assert.equal(listed.reviews[0].id, created.review.id);

  const marketing = await (await fetch(`${base}/api/review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'Marketing launch review', description: 'Review the campaign launch plan and messaging.',
      scope: 'Assess positioning, channel plan, and launch readiness.', council: 'marketing',
      stack: [], idempotencyKey: 'intake-test-key-002',
    }),
  })).json();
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
  await fetch(`${base}/api/review/action`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'external-send', approved: false }),
  });
  for (let attempt = 0; attempt < 20 && !messages.some((event) => event.type === 'review.decision'); attempt += 1) await sleep(50);
  assert.ok(messages.some((event) => event.type === 'system.connected'));
  assert.ok(messages.some((event) => event.type === 'review.intake' && event.payload.id === liveReview.review.id));
  assert.deepEqual(messages.find((event) => event.type === 'review.decision')?.payload, { action: 'external-send', approved: false });
  socket.close();
  console.log('Majlis OS tests passed: API, validation, in-memory listing, idempotency, council routing, and WebSocket events.');
} finally {
  server.kill();
}
