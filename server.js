'use strict';

const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_MINUTES = 24 * 60;

const USERS = [
  { name: process.env.USER1_NAME || 'Me',  code: process.env.USER1_CODE || '' },
  { name: process.env.USER2_NAME || 'Her', code: process.env.USER2_CODE || '' },
];

if (USERS.some((u) => u.code.length < 12)) {
  console.error('Set USER1_CODE and USER2_CODE in .env (at least 12 characters each).');
  process.exit(1);
}

// Constant-time code check
function findUser(code) {
  if (typeof code !== 'string' || !code) return -1;
  const given = Buffer.from(code);
  let found = -1;
  USERS.forEach((u, i) => {
    const expected = Buffer.from(u.code);
    if (given.length === expected.length && crypto.timingSafeEqual(given, expected)) found = i;
  });
  return found;
}

function validCoords(lat, lng, acc) {
  return (
    Number.isFinite(lat) && Number.isFinite(lng) &&
    Math.abs(lat) <= 90 && Math.abs(lng) <= 180 &&
    (acc === undefined || (Number.isFinite(acc) && acc >= 0 && acc < 100000))
  );
}

// ---------- HTTP ----------
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1kb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/login', (req, res) => {
  const idx = findUser(req.body && req.body.code);
  if (idx < 0) return res.status(401).json({ error: 'Invalid code' });
  res.json({ ok: true });
});

const server = http.createServer(app);

// ---------- Realtime ----------
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });

// shares[i] = { mode, lat, lng, accuracy, ts, expiresAt } or null
const shares = [null, null];
const timers = [null, null];
const sockets = [new Set(), new Set()];

function sendTo(ws, obj) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function publish(idx) {
  const payload = {
    type: 'share',
    who: idx,
    name: USERS[idx].name,
    share: shares[idx],
    now: Date.now(),
  };
  for (const set of sockets) for (const ws of set) sendTo(ws, payload);
}

function setShare(idx, share) {
  clearTimeout(timers[idx]);
  timers[idx] = null;
  shares[idx] = share;

  if (share) {
    // Auto-expire: the server enforces the time limit, not just the phone
    timers[idx] = setTimeout(() => {
      timers[idx] = null;
      shares[idx] = null;
      publish(idx);
    }, Math.max(0, share.expiresAt - Date.now()));
  }
  publish(idx);
}

wss.on('connection', (ws) => {
  let me = -1;
  let lastLocationAt = 0;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    // First message must authenticate
    if (me < 0) {
      if (msg.type !== 'auth') return ws.close(4000, 'auth required');
      const idx = findUser(msg.code);
      if (idx < 0) return ws.close(4001, 'unauthorized');

      me = idx;
      sockets[me].add(ws);
      sendTo(ws, { type: 'hello', me, name: USERS[me].name, partner: USERS[1 - me].name, now: Date.now() });
      for (let i = 0; i < 2; i++) {
        sendTo(ws, { type: 'share', who: i, name: USERS[i].name, share: shares[i], now: Date.now() });
      }
      return;
    }

    const now = Date.now();

    switch (msg.type) {
      case 'share:start': {
        const minutes = Math.round(Number(msg.minutes));
        const mode = msg.mode === 'live' ? 'live' : 'once';
        if (!validCoords(msg.lat, msg.lng, msg.accuracy)) return;
        if (!(minutes >= 1 && minutes <= MAX_MINUTES)) return;

        setShare(me, {
          mode,
          lat: msg.lat,
          lng: msg.lng,
          accuracy: msg.accuracy ?? null,
          ts: now,
          expiresAt: now + minutes * 60 * 1000,
        });
        break;
      }

      case 'location': {
        // Only live shares accept position updates
        if (!shares[me] || shares[me].mode !== 'live') return;
        if (now - lastLocationAt < 2000) return; // basic rate limit
        if (!validCoords(msg.lat, msg.lng, msg.accuracy)) return;

        lastLocationAt = now;
        Object.assign(shares[me], {
          lat: msg.lat,
          lng: msg.lng,
          accuracy: msg.accuracy ?? null,
          ts: now,
        });
        publish(me);
        break;
      }

      case 'share:stop':
        setShare(me, null);
        break;
    }
  });

  ws.on('close', () => {
    if (me >= 0) sockets[me].delete(ws);
  });
});

server.listen(PORT, () => console.log(`Us is running on port ${PORT}`));
