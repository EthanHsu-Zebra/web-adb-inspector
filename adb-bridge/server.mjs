#!/usr/bin/env node
import { createServer } from 'http';
import { createConnection } from 'net';
import { WebSocketServer, WebSocket } from 'ws';

const BRIDGE_HOST = '127.0.0.1';
const BRIDGE_PORT = process.env.BRIDGE_PORT ? parseInt(process.env.BRIDGE_PORT, 10) : 5038;
const ADB_HOST = process.env.ADB_HOST || '127.0.0.1';
const ADB_PORT = process.env.ADB_PORT ? parseInt(process.env.ADB_PORT, 10) : 5037;

const ALLOWED_ORIGINS = (
  process.env.ALLOWED_ORIGINS ||
  'https://ethanhsu.github.io,https://ethanhsu-zebra.github.io,http://localhost,http://127.0.0.1'
)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

function isOriginAllowed(origin) {
  if (!origin) return true; // allow local CLI/health checks
  return ALLOWED_ORIGINS.some((allowed) => origin === allowed || origin.startsWith(allowed + ':'));
}

const httpServer = createServer((req, res) => {
  const origin = req.headers.origin || '';
  const headers = { 'content-type': 'application/json', 'cache-control': 'no-store' };
  if (origin && isOriginAllowed(origin)) {
    headers['access-control-allow-origin'] = origin;
    headers['vary'] = 'Origin';
  }
  if (req.method === 'OPTIONS') {
    headers['access-control-allow-methods'] = 'GET, OPTIONS';
    res.writeHead(204, headers);
    res.end();
    return;
  }
  if (origin && !isOriginAllowed(origin)) {
    res.writeHead(403, headers);
    res.end(JSON.stringify({ ok: false, error: 'origin_not_allowed' }));
    return;
  }
  res.writeHead(200, headers);
  res.end(JSON.stringify({ ok: true, adb: `${ADB_HOST}:${ADB_PORT}` }));
});

const wss = new WebSocketServer({ noServer: true });

httpServer.on('upgrade', (req, socket, head) => {
  const origin = req.headers.origin;
  if (!isOriginAllowed(origin)) {
    console.warn(`[adb-bridge] rejected origin=${origin}`);
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
});

wss.on('connection', (ws) => {
  const tcp = createConnection({ host: ADB_HOST, port: ADB_PORT });
  const pendingToTcp = [];
  let tcpReady = false;

  tcp.on('connect', () => {
    tcpReady = true;
    while (pendingToTcp.length) {
      tcp.write(pendingToTcp.shift());
    }
  });

  tcp.on('data', (chunk) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(chunk, { binary: true });
    }
  });

  tcp.on('end', () => {
    if (ws.readyState === WebSocket.OPEN) ws.close(1000, 'adb closed');
  });

  tcp.on('error', (err) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.close(1011, err.message.slice(0, 100));
    }
  });

  ws.on('message', (data) => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (tcpReady) {
      if (!tcp.destroyed) tcp.write(buf);
    } else {
      pendingToTcp.push(buf);
    }
  });

  ws.on('close', () => {
    if (!tcp.destroyed) tcp.end();
  });

  ws.on('error', () => {
    if (!tcp.destroyed) tcp.destroy();
  });
});

httpServer.listen(BRIDGE_PORT, BRIDGE_HOST, () => {
  console.log(`[adb-bridge] listening on ws://${BRIDGE_HOST}:${BRIDGE_PORT} -> adb tcp://${ADB_HOST}:${ADB_PORT}`);
  console.log(`[adb-bridge] allowed origins: ${ALLOWED_ORIGINS.join(', ')}`);
});
