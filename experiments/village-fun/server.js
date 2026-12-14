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
const cleanName = v => (typeof v === 'string' ? v.replace(/[<>&"'\u0000-\u001f]/g, '').trim().slice(0, 8) : '');
// 강아지의 생김새와 성향. 어떤 값이 실제로 쓰이는지는 받는 쪽(index.html의 cleanDna)이 다시 확인한다
function dogDna(v) {
  v = v && typeof v === 'object' ? v : {};
  const st = v.stats && typeof v.stats === 'object' ? v.stats : {};
  const stats = {};
  for (const k of ['sta', 'nose', 'swim', 'smart', 'charm', 'brave']) stats[k] = Math.round(num(st[k], 1, 10, 5));
  return {
    c1: col(v.c1, '#d9a55f'), c2: col(v.c2, '#ffffff'), c3: col(v.c3, '#3a302c'),
    ear: word(v.ear, 'up'), tail: word(v.tail, 'curl'), fur: word(v.fur, 'short'), mark: word(v.mark, 'none'),
    socks: v.socks ? 1 : 0, blaze: v.blaze ? 1 : 0, tip: v.tip ? 1 : 0, darkEar: v.darkEar ? 1 : 0,
    size: num(v.size, 0.7, 1.25, 1), leg: num(v.leg, 0.5, 1.25, 1), body: num(v.body, 0.85, 1.35, 1),
    seed: Math.floor(num(v.seed, 1, 4294967295, 1)),
    traits: (Array.isArray(v.traits) ? v.traits : []).filter(t => typeof t === 'string' && /^[a-z]{1,10}$/.test(t)).slice(0, 2),
    stats, sex: v.sex === '암컷' ? '암컷' : '수컷', age: Math.round(num(v.age, 0, 20, 2)), name: cleanName(v.name),
  };
}
function profile(m) {
  const l = m.look && typeof m.look === 'object' ? m.look : {};
  return {
    name: cleanName(m.name) || '친구',
    ribbon: col(m.ribbon, null),
    dog: dogDna(m.dog),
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
    dx: num(m.dx, 0, 768, 184), dy: num(m.dy, 0, 640, 256), dd: m.dd < 0 ? -1 : 1, dm: !!m.dm, ds: !!m.ds,
    sc: m.sc === 'h' ? 'h' : m.sc === 'f' ? 'f' : 'v',   // 집 / 마을 밖 / 마을
    b: m.b ? 1 : 0,                                      // 배틀 중인지
    // 이 사람을 쫓는 개장수: [x, y, 방향, 움직이는지, 상태(1 달려들 준비, 2 멈칫)] 또는 0
    ck: Array.isArray(m.ck) ? [num(m.ck[0], 0, 768, 0), num(m.ck[1], 0, 640, 0), m.ck[2] < 0 ? -1 : 1, m.ck[3] ? 1 : 0, Math.round(num(m.ck[4], 0, 2, 0))] : 0,
  };
}

/* ---------- 떨어진 물건: 서버가 번호를 붙여 관리하고, 먼저 주웠다고 알린 사람에게만 준다 ---------- */
const LOOT_LIFE = 60000;
const LOOT_MAX = 300;
const loot = new Map();
let nextLoot = 1;
function lootItem(v, c) {
  if (!v || typeof v !== 'object') return null;
  const furn = v.k === 'furn';
  if (furn && !(typeof v.f === 'string' && /^[a-z]{1,10}$/.test(v.f))) return null;
  return {
    id: 'S' + nextLoot++, k: furn ? 'furn' : 'treat', f: furn ? v.f : undefined,
    n: furn ? 1 : Math.round(num(v.n, 1, 9999, 1)),
    x: num(v.x, 0, 768, 0), y: num(v.y, 0, 640, 0),
    owner: c.id, who: c.p.name, at: Date.now(),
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
const castAll = obj => cast(null, obj);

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
    send(c, { t: 'welcome', id: c.id, players: [...clients.values()].filter(o => o.p && o !== c).map(o => o.p), loot: [...loot.values()] });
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
  } else if (m.t === 'drop') {
    // 개장수에게 잡혀 떨어트린 물건. 시험판이라 간식 수는 보낸 사람의 말을 믿고, 너무 자주·많이 보내는 것만 막는다
    if (now - (c.lastDrop || 0) < 4000 || !Array.isArray(m.items)) return;
    c.lastDrop = now;
    const list = m.items.slice(0, 40).map(v => lootItem(v, c)).filter(Boolean).slice(0, Math.max(0, LOOT_MAX - loot.size));
    list.forEach(it => loot.set(it.id, it));
    if (list.length) castAll({ t: 'loot', list });
  } else if (m.t === 'pick') {
    const it = typeof m.id === 'string' ? loot.get(m.id) : null;
    if (!it) { send(c, { t: 'gone', ids: [String(m.id).slice(0, 12)] }); return; }
    loot.delete(it.id);                                  // 먼저 도착한 요청만 받는다
    castAll({ t: 'got', id: it.id, by: c.id, name: c.p.name });
  }
}

// 오래된 물건은 치운다
setInterval(() => {
  const now = Date.now(), ids = [];
  for (const it of loot.values()) if (now - it.at > LOOT_LIFE) { loot.delete(it.id); ids.push(it.id); }
  if (ids.length) castAll({ t: 'gone', ids });
}, 2000);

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
