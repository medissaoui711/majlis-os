import express from 'express';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer as createViteServer } from 'vite';
import { createReviewStore } from './storage/review-store.mjs';

const app = express();
const server = createServer(app);
const sockets = new Set();
const reviewStore = await createReviewStore();
const broadcast = (type, payload = {}) => {
  const message = JSON.stringify({ type, at: new Date().toISOString(), payload });
  for (const socket of sockets) if (socket.readyState === WebSocket.OPEN) socket.send(message);
};
const webSockets = new WebSocketServer({ noServer: true });
server.on('upgrade', (request, socket, head) => {
  if (request.url !== '/api/events') return socket.destroy();
  webSockets.handleUpgrade(request, socket, head, (client) => webSockets.emit('connection', client, request));
});
webSockets.on('connection', (socket) => {
  sockets.add(socket);
  socket.send(JSON.stringify({ type: 'system.connected', at: new Date().toISOString(), payload: {} }));
  socket.on('close', () => sockets.delete(socket));
});

app.use(express.json({ limit: '32kb' }));
app.get('/api/health', (_req, res) => res.json({ ok: true, app: 'majlis-os', councils: { marketing: 8, security: 12 }, storage: reviewStore.kind }));
app.get('/api/councils', (_req, res) => res.json({
  marketing: ['Chief of Staff', 'Researcher', 'Strategist', 'Copywriter', 'Designer', 'Media Buyer', 'Sales', 'Support'],
  security: ['Chief Security Architect', 'Vibe Coding Security', 'Application Security', 'Ethical Penetration Tester', 'Red Team', 'Blue Team', 'API Security', 'Cloud & Infra', 'DevSecOps & Supply Chain', 'AI & LLM Security', 'OWASP Auditor', 'Risk & Remediation'],
}));
app.get('/api/reviews', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ reviews: reviewStore.listReviews(), storage: reviewStore.kind });
});
app.post('/api/review', (req, res) => {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const { title, description, scope, council, stack, idempotencyKey } = body;
  const errors = {};
  if (typeof title !== 'string' || title.trim().length < 3 || title.trim().length > 120) errors.title = 'Title must contain 3 to 120 characters.';
  if (typeof description !== 'string' || description.trim().length < 10 || description.trim().length > 2000) errors.description = 'Description must contain 10 to 2000 characters.';
  if (typeof scope !== 'string' || scope.trim().length < 10 || scope.trim().length > 2000) errors.scope = 'Scope must contain 10 to 2000 characters.';
  if (!['marketing', 'security'].includes(council)) errors.council = 'Council must be marketing or security.';
  if (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length < 8 || idempotencyKey.length > 128) errors.idempotencyKey = 'A valid idempotency key is required.';
  if (stack !== undefined && (!Array.isArray(stack) || stack.length > 20 || stack.some((item) => typeof item !== 'string' || item.trim().length === 0 || item.trim().length > 40))) errors.stack = 'Technologies must be a list of up to 20 non-empty values (40 characters maximum each).';
  if (Object.keys(errors).length) return res.status(400).json({ error: 'Invalid review intake.', fields: errors });

  const key = idempotencyKey.trim();
  const technologies = [...new Set((stack || []).map((item) => item.trim()).filter(Boolean))];
  const experts = council === 'security'
    ? ['Chief Security Architect', 'Vibe Coding Security', 'Application Security', 'API Security', 'OWASP Auditor', 'Risk & Remediation']
    : ['Chief of Staff', 'Researcher', 'Strategist', 'Copywriter', 'Designer', 'Media Buyer', 'Sales', 'Support'];
  if (council === 'security' && technologies.some((item) => /^(ai|llm)$/i.test(item)) && !experts.includes('AI & LLM Security')) experts.push('AI & LLM Security');

  const review = {
    id: randomUUID(),
    title: title.trim(),
    description: description.trim(),
    scope: scope.trim(),
    council,
    stack: technologies,
    status: 'intake',
    experts,
    createdAt: new Date().toISOString(),
  };
  const saved = reviewStore.createReview(review, key);
  if (saved.duplicate) return res.status(200).json({ review: saved.review, duplicate: true, storage: reviewStore.kind });

  broadcast('review.intake', saved.review);
  res.status(201).json({ review: saved.review, duplicate: false, storage: reviewStore.kind });
});
app.post('/api/review/action', (req, res) => {
  const { action, approved } = req.body || {};
  if (typeof action !== 'string' || typeof approved !== 'boolean') return res.status(400).json({ error: 'action and boolean approved are required' });
  broadcast('review.decision', { action, approved });
  res.json({ ok: true });
});

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
if (process.env.NODE_ENV === 'production') {
  app.use(express.static(path.join(root, 'dist')));
  app.get('*', (_req, res) => res.sendFile(path.join(root, 'dist', 'index.html')));
} else {
  const vite = await createViteServer({ configFile: path.join(root, 'vite.config.ts'), server: { middlewareMode: true }, appType: 'spa' });
  app.use(vite.middlewares);
}

const PORT = process.env.PORT || 4181;
server.listen(PORT, '127.0.0.1', () => console.log('Majlis OS on http://127.0.0.1:' + PORT));

const shutdown = () => {
  for (const socket of sockets) socket.close(1001, 'Server shutting down');
  webSockets.close();
  server.close(() => {
    reviewStore.close();
    process.exit(0);
  });
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
