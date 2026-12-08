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
  assert.deepEqual(await health.json(), { ok: true, app: 'majlis-os', councils: { marketing: 8, security: 12 } });

  const councils = await (await fetch(`${base}/api/councils`)).json();
  assert.equal(councils.marketing.length, 8);
  assert.equal(councils.marketing[0], 'Chief of Staff');
  assert.equal(councils.security.length, 12);
  assert.equal(councils.security[0], 'Chief Security Architect');

  const review = await (await fetch(`${base}/api/review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: 'demo', stack: ['ai'] }),
  })).json();
  assert.ok(review.experts.includes('AI & LLM Security'));
  assert.match(review.gate, /Approve \/ Discard/);

  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/events`);
  const messages = [];
  socket.on('message', (message) => messages.push(JSON.parse(String(message))));
  await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  await fetch(`${base}/api/review`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: 'live-test', stack: [] }),
  });
  await fetch(`${base}/api/review/action`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'external-send', approved: false }),
  });
  for (let attempt = 0; attempt < 20 && (!messages.some((event) => event.type === 'review.decision') || !messages.some((event) => event.type === 'review.intake')); attempt += 1) await sleep(50);
  assert.ok(messages.some((event) => event.type === 'system.connected'));
  assert.ok(messages.some((event) => event.type === 'review.intake'));
  assert.deepEqual(messages.find((event) => event.type === 'review.decision')?.payload, { action: 'external-send', approved: false });
  socket.close();
  console.log('Majlis OS tests passed: API, council counts, AI distribution, review gate, WebSocket events.');
} finally {
  server.kill();
}
