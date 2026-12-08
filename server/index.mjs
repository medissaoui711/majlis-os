import express from 'express';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer as createViteServer } from 'vite';

const app = express();
const server = createServer(app);
const sockets = new Set();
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

app.use(express.json());
app.get('/api/health', (_req, res) => res.json({ ok: true, app: 'majlis-os', councils: { marketing: 8, security: 12 } }));
app.get('/api/councils', (_req, res) => res.json({
  marketing: ['Chief of Staff', 'Researcher', 'Strategist', 'Copywriter', 'Designer', 'Media Buyer', 'Sales', 'Support'],
  security: ['Chief Security Architect', 'Vibe Coding Security', 'Application Security', 'Ethical Penetration Tester', 'Red Team', 'Blue Team', 'API Security', 'Cloud & Infra', 'DevSecOps & Supply Chain', 'AI & LLM Security', 'OWASP Auditor', 'Risk & Remediation'],
}));
app.post('/api/review', (req, res) => {
  const { project, stack } = req.body || {};
  const experts = ['Chief Security Architect', 'Vibe Coding Security', 'Application Security', 'API Security', 'OWASP Auditor', 'Risk & Remediation'];
  if (stack?.includes('ai')) experts.push('AI & LLM Security');
  const result = { project: project || 'unnamed', phase: 'intake', experts, gate: 'Approve / Discard required before pentest/deploy', note: 'No single expert issues final verdict.' };
  broadcast('review.intake', { project: result.project });
  res.json(result);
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
