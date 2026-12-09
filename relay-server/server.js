import { createServer } from 'http';
import { timingSafeEqual } from 'crypto';
import { appendFileSync, existsSync, mkdirSync } from 'fs';
import { dirname } from 'path';
import { WebSocketServer, WebSocket } from 'ws';

const HOST = process.env.HOST || '127.0.0.1';
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 8080;
const MAX_CONNECTIONS = process.env.MAX_CONNECTIONS ? parseInt(process.env.MAX_CONNECTIONS, 10) : 100;
const MAX_CONNECTIONS_PER_IP = process.env.MAX_CONNECTIONS_PER_IP ? parseInt(process.env.MAX_CONNECTIONS_PER_IP, 10) : 10;
const MAX_PAYLOAD_BYTES = process.env.MAX_PAYLOAD_BYTES ? parseInt(process.env.MAX_PAYLOAD_BYTES, 10) : 16 * 1024 * 1024;
const MAX_TOPICS_PER_CLIENT = process.env.MAX_TOPICS_PER_CLIENT ? parseInt(process.env.MAX_TOPICS_PER_CLIENT, 10) : 5;
const SUBSCRIBE_TIMEOUT_MS = process.env.SUBSCRIBE_TIMEOUT_MS ? parseInt(process.env.SUBSCRIBE_TIMEOUT_MS, 10) : 10000;
const TOPIC_PREFIX = process.env.TOPIC_PREFIX ?? 'webadb-';
const RELAY_TOKEN = (process.env.RELAY_TOKEN || '').trim();
const RELAY_TOKEN_BUF = RELAY_TOKEN ? Buffer.from(RELAY_TOKEN, 'utf8') : null;
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const TRAFFIC_LOG_PATH = process.env.TRAFFIC_LOG_PATH || '';
const PING_INTERVAL_MS = 25000;

const CSV_HEADER =
  'record_type,start_time,end_time,duration_sec,topic,client_ip,peer_ips,origin,user_agent,msgs_in,msgs_out,bytes_in,bytes_out\n';

function csvEscape(val) {
  const s = val == null ? '' : String(val);
  if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

function appendTrafficRow(fields) {
  if (!TRAFFIC_LOG_PATH) return;
  try {
    if (!existsSync(TRAFFIC_LOG_PATH)) {
      mkdirSync(dirname(TRAFFIC_LOG_PATH), { recursive: true });
      appendFileSync(TRAFFIC_LOG_PATH, CSV_HEADER, 'utf8');
    }
    appendFileSync(TRAFFIC_LOG_PATH, fields.map(csvEscape).join(',') + '\n', 'utf8');
  } catch (err) {
    console.error('[relay] failed to write traffic log:', err.message);
  }
}

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function isTokenValid(req) {
  if (!RELAY_TOKEN_BUF) return true;
  let token = '';
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    token = url.searchParams.get('token') || '';
  } catch (_) {
    return false;
  }
  const providedBuf = Buffer.from(token, 'utf8');
  if (providedBuf.length !== RELAY_TOKEN_BUF.length) return false;
  return timingSafeEqual(providedBuf, RELAY_TOKEN_BUF);
}

// topic -> Set<WebSocket>
const topics = new Map();
// topic -> { startTime, ips: Set<string>, msgs: number, bytes: number }
const roomStats = new Map();
// ip -> active socket count
const connectionsByIp = new Map();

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

function flushRoomIfEmpty(topic) {
  const subs = topics.get(topic);
  if (subs && subs.size > 0) return;
  topics.delete(topic);
  const stats = roomStats.get(topic);
  if (stats) {
    roomStats.delete(topic);
    const endTime = new Date();
    const durationSec = Math.max(0, Math.round((endTime - stats.startTime) / 1000));
    const ips = Array.from(stats.ips);
    appendTrafficRow([
      'room',
      stats.startTime.toISOString(),
      endTime.toISOString(),
      durationSec,
      topic,
      ips[0] || '',
      ips.join(' <-> '),
      '',
      '',
      stats.msgs,
      stats.msgs,
      stats.bytes,
      stats.bytes,
    ]);
  }
}

function cleanupClient(ws) {
  if (ws._cleanedUp) return;
  ws._cleanedUp = true;
  if (ws._subTimer) {
    clearTimeout(ws._subTimer);
    ws._subTimer = null;
  }

  const prevIpCount = connectionsByIp.get(ws._clientIp) || 0;
  if (prevIpCount <= 1) connectionsByIp.delete(ws._clientIp);
  else connectionsByIp.set(ws._clientIp, prevIpCount - 1);

  const endTime = new Date();
  const durationSec = Math.max(0, Math.round((endTime - ws._startTime) / 1000));
  const joinedTopics = Array.from(ws._topics);
  const peerIps = new Set();
  for (const topic of joinedTopics) {
    const rs = roomStats.get(topic);
    if (rs) {
      for (const ip of rs.ips) {
        if (ip !== ws._clientIp) peerIps.add(ip);
      }
    }
  }

  appendTrafficRow([
    'client',
    ws._startTime.toISOString(),
    endTime.toISOString(),
    durationSec,
    joinedTopics.join(';'),
    ws._clientIp,
    Array.from(peerIps).join(';'),
    ws._origin,
    ws._userAgent,
    ws._msgsIn,
    ws._msgsOut,
    ws._bytesIn,
    ws._bytesOut,
  ]);

  for (const topic of joinedTopics) {
    const subs = topics.get(topic);
    if (subs) {
      subs.delete(ws);
      flushRoomIfEmpty(topic);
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
  const ip = getClientIp(req);
  if (wss.clients.size >= MAX_CONNECTIONS) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  if ((connectionsByIp.get(ip) || 0) >= MAX_CONNECTIONS_PER_IP) {
    console.warn(`[relay] rejected per-ip limit ip=${ip}`);
    socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  if (!isTokenValid(req)) {
    console.warn(`[relay] rejected invalid/missing token ip=${ip}`);
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  const origin = req.headers.origin;
  if (!isOriginAllowed(origin)) {
    console.warn(`[relay] rejected origin=${origin || '(none)'} ip=${ip}`);
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
});

wss.on('connection', (ws, req) => {
  const ip = getClientIp(req);
  connectionsByIp.set(ip, (connectionsByIp.get(ip) || 0) + 1);

  ws._isAlive = true;
  ws._cleanedUp = false;
  ws._topics = new Set();
  ws._startTime = new Date();
  ws._clientIp = ip;
  ws._origin = req.headers.origin || '';
  ws._userAgent = (req.headers['user-agent'] || '').slice(0, 120);
  ws._msgsIn = 0;
  ws._msgsOut = 0;
  ws._bytesIn = 0;
  ws._bytesOut = 0;

  // Drop idle/unsubscribed sockets that never join a valid room
  ws._subTimer = setTimeout(() => {
    if (ws._topics.size === 0) {
      cleanupClient(ws);
      try { ws.close(1008, 'subscribe timeout'); } catch (_) {}
    }
  }, SUBSCRIBE_TIMEOUT_MS);

  ws.on('pong', () => {
    ws._isAlive = true;
  });

  ws.on('message', (raw) => {
    const rawBytes = Buffer.isBuffer(raw) ? raw.length : Buffer.byteLength(String(raw));
    ws._msgsIn++;
    ws._bytesIn += rawBytes;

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
      if (ws._subTimer) {
        clearTimeout(ws._subTimer);
        ws._subTimer = null;
      }
      let subs = topics.get(topic);
      if (!subs) {
        subs = new Set();
        topics.set(topic, subs);
      }
      subs.add(ws);
      let rs = roomStats.get(topic);
      if (!rs) {
        rs = { startTime: new Date(), ips: new Set(), msgs: 0, bytes: 0 };
        roomStats.set(topic, rs);
      }
      rs.ips.add(ws._clientIp);
      return;
    }

    if (type === 'unsubscribe') {
      ws._topics.delete(topic);
      const subs = topics.get(topic);
      if (subs) {
        subs.delete(ws);
        flushRoomIfEmpty(topic);
      }
      return;
    }

    if (type === 'publish' && payload !== undefined) {
      const subs = topics.get(topic);
      if (!subs || subs.size === 0) return;
      const out = JSON.stringify({ topic, payload });
      const outBytes = Buffer.byteLength(out);
      const rs = roomStats.get(topic);
      if (rs) {
        rs.msgs++;
        rs.bytes += outBytes;
      }
      for (const client of subs) {
        if (client !== ws && client.readyState === WebSocket.OPEN) {
          client.send(out);
          client._msgsOut++;
          client._bytesOut += outBytes;
        }
      }
    }
  });

  ws.on('close', () => cleanupClient(ws));
  ws.on('error', () => cleanupClient(ws));
});

const pingTimer = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws._isAlive) {
      cleanupClient(ws);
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
  console.log(
    `[relay] listening on ${HOST}:${PORT} (auth=${RELAY_TOKEN_BUF ? 'token' : 'open'}, maxConn=${MAX_CONNECTIONS}, maxPerIp=${MAX_CONNECTIONS_PER_IP}, trafficLog=${TRAFFIC_LOG_PATH || 'disabled'})`
  );
});

function shutdown() {
  clearInterval(pingTimer);
  clearInterval(statsTimer);
  for (const ws of wss.clients) {
    cleanupClient(ws);
    try { ws.close(1001, 'server shutting down'); } catch (_) {}
  }
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
