// 시설관리실 송년회 게임 서버
// 실행: npm install && npm start
const express = require('express');
const http = require('http');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');
const QRCode = require('qrcode');

const PORT = Number(process.env.PORT) || 3000;
const HOST_KEY = process.env.HOST_KEY || ''; // 설정하면 진행 화면 접속 시 /host?key=값 필요

const app = express();
const server = http.createServer(app);
const io = new Server(server, { pingInterval: 10000, pingTimeout: 20000 });

const PUB = path.join(__dirname, 'public');
app.get('/', (req, res) => res.sendFile(path.join(PUB, 'play.html')));
app.get('/host', (req, res) => res.sendFile(path.join(PUB, 'host.html')));

// ---------- 접속 주소 & QR ----------
function lanIP() {
  const list = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal) list.push(a.address);
    }
  }
  const priv = list.find(ip => /^192\.168\./.test(ip)) ||
               list.find(ip => /^10\./.test(ip)) ||
               list.find(ip => /^172\.(1[6-9]|2\d|3[01])\./.test(ip));
  return priv || list[0] || 'localhost';
}
function joinUrl() {
  const u = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `http://${lanIP()}:${PORT}`;
  return u.replace(/\/$/, '') + '/';
}
app.get('/api/info', async (req, res) => {
  const url = joinUrl();
  const qr = await QRCode.toDataURL(url, { margin: 1, width: 640, errorCorrectionLevel: 'M' });
  res.json({ url, qr });
});

// ---------- 게임 상태 ----------
const EMOJIS = ['🦊','🐻','🐼','🐯','🦁','🐸','🐵','🐧','🐰','🐹','🐨','🐮','🐷','🐔','🦄','🐙',
  '🦖','🐢','🦉','🐳','🦔','🐺','🦝','🦦','🐝','🐞','🦩','🦜','🐬','🦀','🐌','🦥','🐲','🦭','🐫','🦒'];
const BOT_NAMES = ['산타','루돌프','눈사람','트리','선물상자','양말','종소리','썰매','호빵','붕어빵',
  '군고구마','귤','핫초코','목도리','장갑','털모자','캐롤','별','촛불','리본'];

const MAX_TAPS_PER_SEC = 16; // 사람 손가락 한계 근처. 매크로 방지
const players = new Map();   // id -> player
let phase = 'lobby';         // lobby | countdown | race | results
let target = 100;            // 결승선 탭 수
let timeLimit = 30;          // 초
let raceStart = 0, raceEnd = 0, countdownEnd = 0;
let finishOrder = [];
let results = [];
let botSeq = 0;

const clean = s => String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 10);
const now = () => Date.now();
const activePlayers = () => [...players.values()].filter(p => p.connected || p.bot);

function pickEmoji() {
  const used = new Set([...players.values()].map(p => p.emoji));
  const free = EMOJIS.filter(e => !used.has(e));
  const pool = free.length ? free : EMOJIS;
  return pool[Math.floor(Math.random() * pool.length)];
}

function roster() {
  return activePlayers().map(p => ({ id: p.id, name: p.name, emoji: p.emoji, bot: !!p.bot }));
}

function standings() {
  return activePlayers()
    .map(p => ({ id: p.id, name: p.name, emoji: p.emoji, taps: p.taps, fin: p.finishedAt }))
    .sort((a, b) => {
      if (a.fin != null && b.fin != null) return a.fin - b.fin;
      if (a.fin != null) return -1;
      if (b.fin != null) return 1;
      return (b.taps - a.taps) || (a.joinedAt - b.joinedAt);
    });
}

function publicPhase() {
  const t = now();
  return {
    phase, target, timeLimit,
    countdownLeft: phase === 'countdown' ? Math.max(0, countdownEnd - t) : 0,
    raceLeft: phase === 'race' ? Math.max(0, raceEnd - t) : 0,
    count: activePlayers().length,
  };
}

function broadcastPhase() {
  io.emit('phase', publicPhase());
  io.to('host').emit('roster', roster());
  if (phase === 'results') {
    io.to('host').emit('results', results);
    const total = results.length;
    results.forEach((r, i) => {
      const p = players.get(r.id);
      if (p && p.socketId) io.to(p.socketId).emit('myResult', { rank: i + 1, total, taps: r.taps, fin: r.fin });
    });
  }
}

function resetTaps() {
  for (const p of players.values()) { p.taps = 0; p.finishedAt = null; p.bucket = MAX_TAPS_PER_SEC; p.lastRefill = now(); }
  finishOrder = []; results = [];
}

function startCountdown() {
  if (phase === 'countdown' || phase === 'race') return;
  resetTaps();
  phase = 'countdown';
  countdownEnd = now() + 3500;
  broadcastPhase();
  setTimeout(() => {
    if (phase !== 'countdown') return;
    phase = 'race';
    raceStart = now();
    raceEnd = raceStart + timeLimit * 1000;
    for (const p of players.values()) { p.bucket = MAX_TAPS_PER_SEC; p.lastRefill = raceStart; }
    broadcastPhase();
  }, 3500);
}

function endRace() {
  if (phase !== 'race') return;
  phase = 'results';
  results = standings();
  broadcastPhase();
}

function addTaps(p, n) {
  if (phase !== 'race' || p.finishedAt != null) return;
  n = Math.max(0, Math.min(Math.floor(Number(n) || 0), 60));
  if (!n) return;
  const t = now();
  p.bucket = Math.min(MAX_TAPS_PER_SEC * 1.25, p.bucket + ((t - p.lastRefill) / 1000) * MAX_TAPS_PER_SEC);
  p.lastRefill = t;
  const ok = Math.min(n, Math.floor(p.bucket));
  p.bucket -= ok;
  p.taps = Math.min(target, p.taps + ok);
  if (p.taps >= target && p.finishedAt == null) {
    p.finishedAt = t - raceStart;
    finishOrder.push(p.id);
    const need = Math.min(3, activePlayers().length);
    if (finishOrder.length >= need) setTimeout(endRace, 1200); // 3등까지 들어오면 잠깐 뒤 종료
  }
}

// ---------- 소켓 ----------
io.on('connection', socket => {
  socket.on('host:hello', ({ key } = {}) => {
    if (HOST_KEY && key !== HOST_KEY) return socket.emit('host:denied');
    socket.data.host = true;
    socket.join('host');
    socket.emit('host:ok');
    socket.emit('phase', publicPhase());
    socket.emit('roster', roster());
    if (phase === 'results') socket.emit('results', results);
  });

  const isHost = () => socket.data.host === true;
  socket.on('host:start', () => { if (isHost()) startCountdown(); });
  socket.on('host:stop', () => { if (isHost()) endRace(); });
  socket.on('host:lobby', () => {
    if (!isHost()) return;
    phase = 'lobby'; resetTaps(); broadcastPhase();
  });
  socket.on('host:settings', ({ target: tg, timeLimit: tl } = {}) => {
    if (!isHost() || phase === 'race' || phase === 'countdown') return;
    if ([30, 50, 100, 150, 200, 300].includes(Number(tg))) target = Number(tg);
    if ([10, 15, 20, 30, 45, 60].includes(Number(tl))) timeLimit = Number(tl);
    broadcastPhase();
  });
  socket.on('host:addBots', ({ n } = {}) => {
    if (!isHost()) return;
    const k = Math.max(1, Math.min(60, Number(n) || 10));
    for (let i = 0; i < k; i++) {
      const id = 'bot-' + (++botSeq);
      players.set(id, {
        id, name: BOT_NAMES[botSeq % BOT_NAMES.length] + '봇', emoji: pickEmoji(), bot: true,
        speed: 5 + Math.random() * 6, joinedAt: now(), taps: 0, finishedAt: null, connected: true,
        bucket: MAX_TAPS_PER_SEC, lastRefill: now(),
      });
    }
    broadcastPhase();
  });
  socket.on('host:removeBots', () => {
    if (!isHost()) return;
    for (const [id, p] of players) if (p.bot) players.delete(id);
    broadcastPhase();
  });
  socket.on('host:kick', ({ id } = {}) => {
    if (!isHost()) return;
    const p = players.get(id);
    if (!p) return;
    if (p.socketId) io.to(p.socketId).emit('kicked');
    players.delete(id);
    broadcastPhase();
  });

  socket.on('player:join', ({ id, name } = {}) => {
    id = String(id || '').slice(0, 40) || crypto.randomUUID();
    name = clean(name) || '익명';
    let p = players.get(id);
    if (!p) {
      p = { id, name, emoji: pickEmoji(), joinedAt: now(), taps: 0, finishedAt: null, bucket: MAX_TAPS_PER_SEC, lastRefill: now() };
      players.set(id, p);
    }
    p.name = name;
    p.connected = true;
    p.socketId = socket.id;
    socket.data.pid = id;
    socket.emit('welcome', { id, name: p.name, emoji: p.emoji, taps: p.taps });
    socket.emit('phase', publicPhase());
    if (phase === 'results') {
      const i = results.findIndex(r => r.id === id);
      if (i >= 0) socket.emit('myResult', { rank: i + 1, total: results.length, taps: results[i].taps, fin: results[i].fin });
    }
    io.to('host').emit('roster', roster());
    io.emit('count', activePlayers().length);
  });

  socket.on('taps', ({ n } = {}) => {
    const p = players.get(socket.data.pid);
    if (p && p.socketId === socket.id) addTaps(p, n);
  });

  socket.on('disconnect', () => {
    const p = players.get(socket.data.pid);
    if (p && p.socketId === socket.id) {
      p.connected = false;
      io.to('host').emit('roster', roster());
      io.emit('count', activePlayers().length);
    }
  });
});

// ---------- 게임 루프 (10Hz) ----------
let tick = 0;
setInterval(() => {
  tick++;
  if (phase !== 'race') return;
  const t = now();
  for (const p of players.values()) {
    if (p.bot && p.finishedAt == null) {
      const n = Math.random() < 0.9 ? Math.round(p.speed / 10 + Math.random()) : 0;
      addTaps(p, n);
    }
  }
  if (phase !== 'race') return;
  if (t >= raceEnd || activePlayers().every(p => p.finishedAt != null)) return endRace();

  const st = standings();
  io.to('host').emit('race', { left: raceEnd - t, standings: st });

  // 참가자에게는 4Hz로 본인 순위만 보냄 (와이파이 트래픽 절약)
  if (tick % 3 === 0) {
    const total = st.length;
    st.forEach((s, i) => {
      const p = players.get(s.id);
      if (p && p.socketId && p.connected) io.to(p.socketId).emit('me', { taps: s.taps, rank: i + 1, total, left: raceEnd - t });
    });
  }
}, 100);

server.listen(PORT, '0.0.0.0', () => {
  const url = joinUrl();
  console.log('\n🎄 시설관리실 송년회 게임 서버가 켜졌어요!\n');
  console.log(`  진행 화면 (빔프로젝터): http://localhost:${PORT}/host${HOST_KEY ? '?key=' + HOST_KEY : ''}`);
  console.log(`  참가 주소 (QR에 표시됨): ${url}\n`);
  if (/localhost/.test(url)) console.log('  ⚠️  와이파이 IP를 못 찾았어요. 노트북이 와이파이에 연결돼 있는지 확인하세요.\n');
});
