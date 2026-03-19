/**
 * SkullChat backend — HTTP + WebSocket (ws) para chat público único.
 * Compatível com o widget skullchat-widget.js (protocolo JSON definido).
 */

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { WebSocketServer, WebSocket } = require('ws');

// -----------------------------------------------------------------------------
// Config (env)
// -----------------------------------------------------------------------------

function envStr(key, defaultValue) {
  const v = process.env[key];
  if (v === undefined || v === '') return defaultValue;
  return v;
}

function envInt(key, defaultValue) {
  const v = parseInt(process.env[key], 10);
  if (Number.isNaN(v)) return defaultValue;
  return v;
}

function envBool(key, defaultValue) {
  const v = process.env[key];
  if (v === undefined || v === '') return defaultValue;
  return v === '1' || v === 'true' || v === 'yes';
}

const HOST = envStr('HOST', '127.0.0.1');
const PORT = envInt('PORT', 8081);
const WS_PATH = envStr('WS_PATH', '/chat/ws');
const HEALTH_PATH = envStr('HEALTH_PATH', '/chat/health');
const HISTORY_FILE = path.resolve(process.cwd(), envStr('HISTORY_FILE', './data/chat-history.json'));
const HISTORY_LIMIT = envInt('HISTORY_LIMIT', 100);
const MAX_MESSAGE_LENGTH = envInt('MAX_MESSAGE_LENGTH', 500);
const MAX_PAYLOAD_BYTES = envInt('MAX_PAYLOAD_BYTES', 16384);
const RATE_LIMIT_COUNT = envInt('RATE_LIMIT_COUNT', 5);
const RATE_LIMIT_WINDOW_MS = envInt('RATE_LIMIT_WINDOW_MS', 10000);
const LOG_MESSAGES = envBool('LOG_MESSAGES', true);

/** Lista de origins permitidos no upgrade; vazio = qualquer origin */
const ALLOWED_ORIGINS_RAW = envStr('ALLOWED_ORIGINS', '');
const ALLOWED_ORIGINS = ALLOWED_ORIGINS_RAW
  ? ALLOWED_ORIGINS_RAW.split(',').map((s) => s.trim()).filter(Boolean)
  : [];

const USERNAME_RE = /^Skull\d{4}$/;

const startedAt = Date.now();

// -----------------------------------------------------------------------------
// Estado em memória
// -----------------------------------------------------------------------------

/** @type {{ type: string, username: string, color: string, text: string, timestamp: number }[]} */
let historyMessages = [];

// -----------------------------------------------------------------------------
// Utilitários (alinhados ao frontend: hash + hsl)
// -----------------------------------------------------------------------------

function hashString(s) {
  let h = 0;
  const str = String(s);
  for (let i = 0; i < str.length; i++) {
    h = ((h << 5) - h + str.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

function colorFromUsername(username) {
  const hue = hashString(username) % 360;
  return `hsl(${hue}, 70%, 45%)`;
}

function generateFallbackUsername() {
  const n = 1000 + Math.floor(Math.random() * 9000);
  return `Skull${n}`;
}

function normalizeUsername(input) {
  if (typeof input !== 'string') return generateFallbackUsername();
  const t = input.trim();
  if (USERNAME_RE.test(t)) return t;
  return generateFallbackUsername();
}

function getClientIp(req, socket) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.length > 0) {
    const first = xff.split(',')[0].trim();
    if (first) return first;
  }
  if (socket && socket.remoteAddress) return socket.remoteAddress;
  return 'unknown';
}

function requestPathname(req) {
  try {
    return new URL(req.url || '/', 'http://localhost').pathname;
  } catch {
    return '/';
  }
}

function originAllowed(req) {
  if (ALLOWED_ORIGINS.length === 0) return true;
  const origin = req.headers.origin;
  if (!origin) return false;
  return ALLOWED_ORIGINS.includes(origin);
}

// -----------------------------------------------------------------------------
// Persistência do histórico
// -----------------------------------------------------------------------------

function ensureDataDir() {
  const dir = path.dirname(HISTORY_FILE);
  fs.mkdirSync(dir, { recursive: true });
}

function loadHistoryFromDisk() {
  ensureDataDir();
  if (!fs.existsSync(HISTORY_FILE)) {
    historyMessages = [];
    console.log('[SkullChat] histórico: ficheiro inexistente, começando vazio');
    return;
  }
  let raw;
  try {
    raw = fs.readFileSync(HISTORY_FILE, 'utf8');
  } catch (e) {
    console.warn('[SkullChat] histórico: leitura falhou', e.message);
    historyMessages = [];
    return;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    const backup = `${HISTORY_FILE}.corrupt.${Date.now()}`;
    try {
      fs.renameSync(HISTORY_FILE, backup);
      console.warn('[SkullChat] histórico corrompido; renomeado para', backup);
    } catch (e2) {
      console.warn('[SkullChat] não foi possível renomear ficheiro corrompido', e2.message);
    }
    historyMessages = [];
    return;
  }
  const arr = Array.isArray(data) ? data : data && Array.isArray(data.messages) ? data.messages : null;
  if (!arr) {
    console.warn('[SkullChat] histórico: formato inválido, reiniciando vazio');
    historyMessages = [];
    return;
  }
  historyMessages = arr
    .filter((m) => m && m.type === 'message' && typeof m.text === 'string' && typeof m.username === 'string')
    .map((m) => ({
      type: 'message',
      username: m.username,
      color: typeof m.color === 'string' ? m.color : colorFromUsername(m.username),
      text: m.text,
      timestamp: typeof m.timestamp === 'number' ? m.timestamp : Date.now(),
    }))
    .slice(-HISTORY_LIMIT);
  console.log('[SkullChat] histórico carregado:', historyMessages.length, 'mensagens');
}

function saveHistoryToDisk() {
  ensureDataDir();
  const payload = JSON.stringify({ messages: historyMessages }, null, 2);
  try {
    fs.writeFileSync(HISTORY_FILE, payload, 'utf8');
  } catch (e) {
    console.error('[SkullChat] falha ao gravar histórico', e.message);
  }
}

function appendHistoryMessage(msg) {
  historyMessages.push(msg);
  if (historyMessages.length > HISTORY_LIMIT) {
    historyMessages = historyMessages.slice(-HISTORY_LIMIT);
  }
  saveHistoryToDisk();
}

// -----------------------------------------------------------------------------
// WebSocket — sessão por socket
// -----------------------------------------------------------------------------

/**
 * @param {import('ws').WebSocket} ws
 * @param {import('http').IncomingMessage} req
 */
function attachSession(ws, req) {
  const socket = req.socket;
  ws._skull = {
    joined: false,
    username: null,
    color: null,
    rateTimes: [],
    ip: getClientIp(req, socket),
  };
  ws.isAlive = true;
}

/**
 * @param {import('ws').WebSocket} ws
 */
function countJoinedClients(wss) {
  let n = 0;
  for (const c of wss.clients) {
    if (c._skull && c._skull.joined && c.readyState === WebSocket.OPEN) n += 1;
  }
  return n;
}

/**
 * @param {import('ws').WebSocket} ws
 * @param {object} obj
 */
function safeSend(ws, obj) {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(obj));
  } catch (e) {
    console.error('[SkullChat] envio falhou', e.message);
  }
}

/**
 * @param {WebSocketServer} wss
 */
function broadcastPresence(wss) {
  const online = countJoinedClients(wss);
  const payload = { type: 'presence', online };
  const str = JSON.stringify(payload);
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN && client._skull && client._skull.joined) {
      try {
        client.send(str);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * @param {WebSocketServer} wss
 * @param {object} obj
 * @param {(client: import('ws').WebSocket) => boolean} [filter]
 */
function broadcastJson(wss, obj, filter) {
  const str = JSON.stringify(obj);
  for (const client of wss.clients) {
    if (client.readyState !== WebSocket.OPEN || !client._skull || !client._skull.joined) continue;
    if (filter && !filter(client)) continue;
    try {
      client.send(str);
    } catch {
      /* ignore */
    }
  }
}

/**
 * @param {WebSocketServer} wss
 * @param {import('ws').WebSocket} exceptWs
 * @param {string} text
 */
function broadcastSystemToOthers(wss, exceptWs, text) {
  const ts = Date.now();
  const payload = { type: 'system', text, timestamp: ts };
  for (const client of wss.clients) {
    if (client === exceptWs) continue;
    if (client.readyState !== WebSocket.OPEN || !client._skull || !client._skull.joined) continue;
    safeSend(client, payload);
  }
}

/**
 * @param {WebSocketServer} wss
 * @param {import('ws').WebSocket} ws
 */
function handleJoin(wss, ws, data) {
  if (ws._skull.joined) {
    console.log('[SkullChat] join ignorado (já autenticado)', ws._skull.ip);
    return;
  }
  const username = normalizeUsername(data.username);
  const color = colorFromUsername(username);
  ws._skull.joined = true;
  ws._skull.username = username;
  ws._skull.color = color;

  console.log('[SkullChat] join aceito', username, 'ip=', ws._skull.ip);

  safeSend(ws, {
    type: 'history',
    messages: historyMessages.map((m) => ({ ...m })),
  });

  broadcastSystemToOthers(wss, ws, `${username} entrou no chat`);
  broadcastPresence(wss);
}

/**
 * @param {WebSocketServer} wss
 * @param {import('ws').WebSocket} ws
 * @param {object} data
 */
function handleChatMessage(wss, ws, data) {
  if (!ws._skull.joined) return;

  if (data.type !== 'message') return;
  if (typeof data.text !== 'string') return;

  const text = data.text.trim();
  if (!text) return;
  if (text.length > MAX_MESSAGE_LENGTH) return;

  const now = Date.now();
  const times = ws._skull.rateTimes.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  ws._skull.rateTimes = times;

  if (times.length >= RATE_LIMIT_COUNT) {
    console.log('[SkullChat] rate limit', ws._skull.username, 'ip=', ws._skull.ip);
    safeSend(ws, {
      type: 'system',
      text: 'Você está enviando mensagens rápido demais.',
      timestamp: now,
    });
    return;
  }
  times.push(now);
  ws._skull.rateTimes = times;

  const msg = {
    type: 'message',
    username: ws._skull.username,
    color: ws._skull.color,
    text,
    timestamp: now,
  };

  if (LOG_MESSAGES) {
    const preview = text.length > 80 ? `${text.slice(0, 80)}…` : text;
    console.log('[SkullChat] mensagem', ws._skull.username, ':', preview);
  }

  appendHistoryMessage({ ...msg });
  broadcastJson(wss, msg);
}

/**
 * @param {import('ws').WebSocket} ws
 * @param {object} data
 */
function handleJsonPing(ws, data) {
  const ts = typeof data.timestamp === 'number' ? data.timestamp : Date.now();
  safeSend(ws, { type: 'pong', timestamp: ts });
}

/**
 * @param {WebSocketServer} wss
 * @param {import('ws').WebSocket} ws
 * @param {Buffer | ArrayBuffer | Buffer[] | string} raw
 */
function onWsMessage(wss, ws, raw) {
  if (typeof raw !== 'string') return;
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    console.log('[SkullChat] JSON parse erro ip=', ws._skull.ip, e.message);
    return;
  }
  if (!data || typeof data !== 'object' || typeof data.type !== 'string') return;

  switch (data.type) {
    case 'join':
      handleJoin(wss, ws, data);
      break;
    case 'message':
      handleChatMessage(wss, ws, data);
      break;
    case 'ping':
      handleJsonPing(ws, data);
      break;
    default:
      /* ignorar tipos desconhecidos */
      break;
  }
}

/**
 * @param {WebSocketServer} wss
 * @param {import('ws').WebSocket} ws
 */
function onWsClose(wss, ws, code, reason) {
  const wasJoined = ws._skull && ws._skull.joined;
  const uname = wasJoined ? ws._skull.username : null;
  console.log(
    '[SkullChat] conexão encerrada',
    'ip=',
    ws._skull.ip,
    'code=',
    code,
    reason ? String(reason) : ''
  );
  if (wasJoined && uname) {
    broadcastSystemToOthers(wss, ws, `${uname} saiu do chat`);
    broadcastPresence(wss);
  }
}

// -----------------------------------------------------------------------------
// HTTP + upgrade
// -----------------------------------------------------------------------------

function healthJson(wss) {
  return {
    ok: true,
    service: 'skullchat-backend',
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    online: countJoinedClients(wss),
    historyCount: historyMessages.length,
  };
}

function createServer(wss) {
  return http.createServer((req, res) => {
    const pathname = requestPathname(req);
    if (pathname === HEALTH_PATH && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(healthJson(wss)));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });
}

// -----------------------------------------------------------------------------
// Main
// -----------------------------------------------------------------------------

loadHistoryFromDisk();

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: MAX_PAYLOAD_BYTES,
});

const server = createServer(wss);

server.on('upgrade', (request, socket, head) => {
  const pathname = requestPathname(request);
  if (pathname !== WS_PATH) {
    socket.destroy();
    return;
  }
  if (!originAllowed(request)) {
    console.log('[SkullChat] upgrade rejeitado (origin)', request.headers.origin, getClientIp(request, socket));
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(request, socket, head, (ws) => {
    wss.emit('connection', ws, request);
  });
});

wss.on('connection', (ws, req) => {
  attachSession(ws, req);
  console.log('[SkullChat] conexão aberta ip=', ws._skull.ip);

  ws.on('message', (data) => {
    onWsMessage(wss, ws, data);
  });

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('close', (code, reason) => {
    onWsClose(wss, ws, code, reason);
  });

  ws.on('error', (err) => {
    console.log('[SkullChat] erro ws ip=', ws._skull.ip, err.message);
  });
});

/** Heartbeat a nível de protocolo WebSocket (detectar zumbis) */
const WS_PROTOCOL_PING_MS = 30000;
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      console.log('[SkullChat] terminando cliente sem pong ip=', ws._skull && ws._skull.ip);
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch {
      /* ignore */
    }
  }
}, WS_PROTOCOL_PING_MS);

heartbeat.unref();

server.listen(PORT, HOST, () => {
  console.log('[SkullChat] servidor HTTP+WS à escuta em http://' + HOST + ':' + PORT);
  console.log('[SkullChat] health:', HEALTH_PATH, 'websocket:', WS_PATH);
  console.log('[SkullChat] histórico:', HISTORY_FILE, 'limite:', HISTORY_LIMIT);
  if (ALLOWED_ORIGINS.length) {
    console.log('[SkullChat] origins permitidos:', ALLOWED_ORIGINS.join(', '));
  } else {
    console.log('[SkullChat] origins: qualquer (ALLOWED_ORIGINS vazio)');
  }
  broadcastPresence(wss);
});
