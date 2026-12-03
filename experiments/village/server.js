// Beanpaw 마을 시험판 멀티플레이 서버.
// 설치할 것 없이 Node만 있으면 된다:  node experiments/village/server.js
// 게임 화면(index.html)을 내려 주고, 접속한 사람들의 위치와 모습을 서로에게 전달한다.
// 시험용이라 로그인과 저장이 없고, 서버를 끄면 접속 정보는 모두 사라진다.
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 8787;
const MAX_PLAYERS = 16;
const MAX_MESSAGES_PER_SECOND = 40;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const clients = new Map();
let nextId = 1;

/* ---------- 받은 값 다듬기: 믿을 수 없는 입력이므로 형식이 맞는 것만 통과시킨다 ---------- */
const num = (v, lo, hi, d) => (typeof v === 'number' && isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d);
const col = (v, d) => (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v) ? v : d);
const word = (v, d) => (typeof v === 'string' && /^[a-z]{1,10}$/.test(v) ? v : d);
function profile(m) {
  const l = m.look && typeof m.look === 'object' ? m.look : {};
  const name = typeof m.name === 'string' ? m.name.replace(/[<>&"'\u0000-\u001f]/g, '').trim().slice(0, 8) : '';
  return {
    name: name || '친구',
    ribbon: col(m.ribbon, null),
    dogCol: col(m.dogCol, '#f3ead8'),
    dogCol2: col(m.dogCol2, '#ffffff'),
    look: {
      hair: word(l.hair, 'short'), hairCol: col(l.hairCol, '#5a3a2a'), skin: col(l.skin, '#ffd9b8'),
      top: word(l.top, 'tee'), topCol: col(l.topCol, '#ff8a5c'), botCol: col(l.botCol, '#4f6596'),
      hat: word(l.hat, 'none'), hatCol: col(l.hatCol, '#e8565b'),
    },
  };
}
function state(m) {
  return {
    x: num(m.x, 0, 768, 184), y: num(m.y, 0, 640, 256), dir: m.dir < 0 ? -1 : 1,
    face: ['up', 'down', 'side'].includes(m.face) ? m.face : 'down', mv: !!m.mv,
    dx: num(m.dx, 0, 768, 184), dy: num(m.dy, 0, 640, 256), dd: m.dd < 0 ? -1 : 1, dm: !!m.dm,
    sc: m.sc === 'h' ? 'h' : 'v',
  };
}

/* ---------- 웹소켓 프레임 ---------- */
function frame(payload, op = 1) {
  const len = payload.length;
  let head;
  if (len < 126) head = Buffer.from([0x80 | op, len]);
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([head, payload]);
}
const send = (c, obj) => { if (!c.sock.destroyed) c.sock.write(frame(Buffer.from(JSON.stringify(obj)))); };
const cast = (from, obj) => { for (const c of clients.values()) if (c !== from && c.p) send(c, obj); };

function drop(c) {
  if (!clients.delete(c.id)) return;
  if (c.p) { cast(c, { t: 'leave', id: c.id }); console.log(`나감: ${c.p.name} (남은 인원 ${countPlayers()}명)`); }
  c.sock.destroy();
}
const countPlayers = () => [...clients.values()].filter(c => c.p).length;

function onMessage(c, text) {
  const now = Date.now();
  if (now - c.tick > 1000) { c.tick = now; c.n = 0; }
  if (++c.n > MAX_MESSAGES_PER_SECOND) return;
  let m;
  try { m = JSON.parse(text); } catch (e) { return; }
  if (!m || typeof m !== 'object') return;

  if (m.t === 'hello') {
    if (c.p) return;
    c.p = { id: c.id, ...profile(m), ...state(m) };
    send(c, { t: 'welcome', id: c.id, players: [...clients.values()].filter(o => o.p && o !== c).map(o => o.p) });
    cast(c, { t: 'join', p: c.p });
    console.log(`들어옴: ${c.p.name} (현재 ${countPlayers()}명)`);
  } else if (!c.p) {
    return;
  } else if (m.t === 's') {
    const s = state(m); Object.assign(c.p, s); cast(c, { t: 's', id: c.id, ...s });
  } else if (m.t === 'look') {
    const p = profile(m); Object.assign(c.p, p); cast(c, { t: 'look', id: c.id, ...p });
  } else if (m.t === 'emote') {
    cast(c, { t: 'emote', id: c.id, to: typeof m.to === 'string' ? m.to.slice(0, 8) : '' });
  }
}

function onData(c, chunk) {
  c.buf = Buffer.concat([c.buf, chunk]);
  if (c.buf.length > 65536) { drop(c); return; }
  for (;;) {
    const b = c.buf;
    if (b.length < 2) return;
    const fin = b[0] & 0x80, op = b[0] & 0x0f, masked = b[1] & 0x80;
    let len = b[1] & 0x7f, off = 2;
    if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) { drop(c); return; }           // 이 게임에는 이렇게 큰 메시지가 없다
    if (!masked) { drop(c); return; }                    // 브라우저가 보내는 프레임은 항상 마스크가 있다
    if (b.length < off + 4 + len) return;
    const mask = b.subarray(off, off + 4);
    const payload = Buffer.from(b.subarray(off + 4, off + 4 + len));
    for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
    c.buf = b.subarray(off + 4 + len);
    if (op === 8) { drop(c); return; }                   // 닫기
    if (op === 9) { c.sock.write(frame(payload, 10)); continue; }   // 핑 → 퐁
    if (op === 1 && fin) onMessage(c, payload.toString('utf8'));
  }
}

/* ---------- HTTP: 게임 화면 내려 주기 ---------- */
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/' || url === '/index.html') {
    fs.readFile(path.join(__dirname, 'index.html'), (err, buf) => {
      if (err) { res.writeHead(500); res.end('error'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(buf);
    });
  } else if (url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok');
  } else {
    res.writeHead(404); res.end('not found');
  }
});

server.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key'];
  const isWs = (req.headers.upgrade || '').toLowerCase() === 'websocket';
  if (req.url.split('?')[0] !== '/ws' || !key || !isWs) { sock.destroy(); return; }
  if (clients.size >= MAX_PLAYERS) { sock.end('HTTP/1.1 503 Service Unavailable\r\n\r\n'); return; }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  sock.setNoDelay(true);
  const c = { id: String(nextId++), sock, buf: Buffer.alloc(0), p: null, n: 0, tick: Date.now() };
  clients.set(c.id, c);
  sock.on('data', d => onData(c, d));
  sock.on('close', () => drop(c));
  sock.on('error', () => drop(c));
});

// 중간 장비가 조용한 연결을 끊지 않도록 가끔 핑을 보낸다
setInterval(() => { for (const c of clients.values()) if (!c.sock.destroyed) c.sock.write(frame(Buffer.alloc(0), 9)); }, 25000);

server.listen(PORT, () => {
  console.log(`Beanpaw 마을 서버가 켜졌습니다: http://localhost:${PORT}`);
  console.log('같은 와이파이의 다른 기기에서는 이 컴퓨터의 IP 주소로 접속하세요. 예: http://192.168.0.10:' + PORT);
});
