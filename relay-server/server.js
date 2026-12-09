import { createServer } from 'http';
import { WebSocketServer, WebSocket } from 'ws';

const HOST = process.env.HOST || '127.0.0.1';
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 8080;
const MAX_CONNECTIONS = process.env.MAX_CONNECTIONS ? parseInt(process.env.MAX_CONNECTIONS, 10) : 100;
const MAX_PAYLOAD_BYTES = process.env.MAX_PAYLOAD_BYTES ? parseInt(process.env.MAX_PAYLOAD_BYTES, 10) : 16 * 1024 * 1024;
const MAX_TOPICS_PER_CLIENT = process.env.MAX_TOPICS_PER_CLIENT ? parseInt(process.env.MAX_TOPICS_PER_CLIENT, 10) : 5;
const TOPIC_PREFIX = process.env.TOPIC_PREFIX ?? 'webadb-';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const PING_INTERVAL_MS = 25000;

// topic -> Set<WebSocket>
const topics = new Map();

function isOriginAllowed(origin) {
  if (ALLOWED_ORIGINS.length === 0) return true;
  if (!origin) return false;
  return ALLOWED_ORIGINS.some((allowed) => origin === allowed || origin.startsWith(allowed + ':'));
}

function isValidTopic(topic) {
  return (
    typeof topic === 'string' &&
    topic.length > TOPIC_PREFIX.length &&
    topic.length <= 128 &&
    topic.startsWith(TOPIC_PREFIX)
  );
}

function unsubscribeAll(ws) {
  for (const topic of ws._topics) {
    const subs = topics.get(topic);
    if (subs) {
      subs.delete(ws);
      if (subs.size === 0) topics.delete(topic);
    }
  }
  ws._topics.clear();
}

const httpServer = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('web-adb-inspector relay: ok\n');
});

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: MAX_PAYLOAD_BYTES,
});

httpServer.on('upgrade', (req, socket, head) => {
  if (wss.clients.size >= MAX_CONNECTIONS) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  const origin = req.headers.origin;
  if (!isOriginAllowed(origin)) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
});

wss.on('connection', (ws) => {
  ws._isAlive = true;
  ws._topics = new Set();

  ws.on('pong', () => {
    ws._isAlive = true;
  });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch (_) {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    const { type, topic, payload } = msg;
    if (!isValidTopic(topic)) return;

    if (type === 'subscribe') {
      if (ws._topics.has(topic)) return;
      if (ws._topics.size >= MAX_TOPICS_PER_CLIENT) return;
      ws._topics.add(topic);
      let subs = topics.get(topic);
      if (!subs) {
        subs = new Set();
        topics.set(topic, subs);
      }
      subs.add(ws);
      return;
    }

    if (type === 'unsubscribe') {
      ws._topics.delete(topic);
      const subs = topics.get(topic);
      if (subs) {
        subs.delete(ws);
        if (subs.size === 0) topics.delete(topic);
      }
      return;
    }

    if (type === 'publish' && payload !== undefined) {
      const subs = topics.get(topic);
      if (!subs || subs.size === 0) return;
      const out = JSON.stringify({ topic, payload });
      for (const client of subs) {
        if (client !== ws && client.readyState === WebSocket.OPEN) {
          client.send(out);
        }
      }
    }
  });

  ws.on('close', () => unsubscribeAll(ws));
  ws.on('error', () => unsubscribeAll(ws));
});

const pingTimer = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws._isAlive) {
      unsubscribeAll(ws);
      ws.terminate();
      continue;
    }
    ws._isAlive = false;
    try { ws.ping(); } catch (_) {}
  }
}, PING_INTERVAL_MS);

const statsTimer = setInterval(() => {
  console.log(`[relay] clients=${wss.clients.size} topics=${topics.size}`);
}, 60000);

httpServer.listen(PORT, HOST, () => {
  console.log(`[relay] listening on ${HOST}:${PORT} (maxConnections=${MAX_CONNECTIONS}, maxPayload=${MAX_PAYLOAD_BYTES})`);
});

function shutdown() {
  clearInterval(pingTimer);
  clearInterval(statsTimer);
  for (const ws of wss.clients) {
    try { ws.close(1001, 'server shutting down'); } catch (_) {}
  }
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
