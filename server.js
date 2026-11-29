const express = require('express');
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const { Server } = require('socket.io');
const multer = require('multer');
const uno = require('./uno');

const app = express();
const server = http.createServer(app);
app.set('trust proxy', 1);

// ---------- إعدادات قابلة للتغيير من متغيرات البيئة ----------
const ROOM_CODE_LENGTH = 6; // أكواد الغرف 6 أرقام بدل 4
const SESSION_GRACE_MS = Number(process.env.SESSION_GRACE_MS) || 25000; // مهلة إعادة الاتصال
const MUSIC_MAX_FILE_BYTES = 25 * 1024 * 1024;
const MUSIC_MAX_FILES = Number(process.env.MUSIC_MAX_FILES) || 30;
const MUSIC_MAX_TOTAL_BYTES = (Number(process.env.MUSIC_MAX_TOTAL_MB) || 150) * 1024 * 1024;
const MUSIC_TTL_MS = (Number(process.env.MUSIC_TTL_MINUTES) || 120) * 60 * 1000;
// لو عايز تسمح برفع الموسيقى من غير socket id (غير مفضل): ROOM_MUSIC_OPEN_UPLOAD=true
const MUSIC_OPEN_UPLOAD = process.env.ROOM_MUSIC_OPEN_UPLOAD === 'true';

const MUSIC_TYPES = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.flac': 'audio/flac',
  '.webm': 'audio/webm'
};

// ---------- Rate limiter بسيط في الذاكرة ----------
function createLimiter(max, windowMs) {
  const hits = new Map();
  return {
    // true لو لسه مسموح (من غير ما يسجل محاولة)
    allowed(key) {
      const now = Date.now();
      const list = (hits.get(key) || []).filter(t => now - t < windowMs);
      hits.set(key, list);
      return list.length < max;
    },
    record(key) {
      const now = Date.now();
      const list = (hits.get(key) || []).filter(t => now - t < windowMs);
      list.push(now);
      hits.set(key, list);
    },
    // يسجل ويرجع هل مسموح
    hit(key) {
      if (!this.allowed(key)) return false;
      this.record(key);
      return true;
    },
    sweep() {
      const now = Date.now();
      for (const [key, list] of hits) {
        const fresh = list.filter(t => now - t < windowMs);
        if (fresh.length === 0) hits.delete(key);
        else hits.set(key, fresh);
      }
    }
  };
}

const joinFailLimiter = createLimiter(8, 5 * 60 * 1000); // 8 محاولات فاشلة / 5 دقايق
const uploadLimiter = createLimiter(6, 60 * 1000); // 6 رفعات / دقيقة
const tileLimiter = createLimiter(30, 10 * 1000);
setInterval(() => {
  joinFailLimiter.sweep();
  uploadLimiter.sweep();
  tileLimiter.sweep();
}, 60 * 1000).unref();

function clientKey(socketOrReq) {
  if (socketOrReq.handshake) {
    const fwd = socketOrReq.handshake.headers['x-forwarded-for'];
    if (fwd) return String(fwd).split(',')[0].trim();
    return socketOrReq.handshake.address || 'unknown';
  }
  return socketOrReq.ip || 'unknown';
}

// ---------- رفع الموسيقى ----------
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MUSIC_MAX_FILE_BYTES, files: 1 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const okMime = /^audio\//.test(file.mimetype || '');
    if (MUSIC_TYPES[ext] || okMime) return cb(null, true);
    cb(new Error('UNSUPPORTED_AUDIO_TYPE'));
  }
});
const musicFiles = new Map();
let musicTotalBytes = 0;

function deleteMusic(id) {
  const m = musicFiles.get(id);
  if (m) {
    musicTotalBytes -= m.buffer.length;
    musicFiles.delete(id);
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [id, m] of musicFiles) {
    if (now - m.createdAt > MUSIC_TTL_MS) deleteMusic(id);
  }
}, 10 * 60 * 1000).unref();

// إعدادات CORS (تطبيق الموبايل مش بيبعت Origin أصلاً). لتقييدها: ALLOWED_ORIGINS=https://a.com,https://b.com
const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim()).filter(Boolean)
  : '*';

const io = new Server(server, {
  cors: {
    origin: allowedOrigins,
    methods: ['GET', 'POST']
  },
  maxHttpBufferSize: 1e6
});

// مسار رئيسي للتأكد أن السيرفر شغال لما تفتحه في المتصفح
app.get('/', (req, res) => {
  res.send('🚀 Mega Server is running perfectly!');
});

function requireMusicUploader(req, res, next) {
  if (!uploadLimiter.hit(clientKey(req))) {
    return res.status(429).json({ error: 'Too many uploads, try again later' });
  }
  if (!MUSIC_OPEN_UPLOAD) {
    const sock = io.sockets.sockets.get(String(req.get('x-socket-id') || ''));
    if (!sock || !sock.voiceRoomCode || !voiceRooms[sock.voiceRoomCode]) {
      return res.status(403).json({ error: 'Join a voice room to upload music' });
    }
  }
  const declared = Number(req.get('content-length')) || 0;
  if (declared > MUSIC_MAX_FILE_BYTES + 1024 * 1024) {
    return res.status(413).json({ error: 'File too large' });
  }
  if (musicFiles.size >= MUSIC_MAX_FILES || musicTotalBytes + declared > MUSIC_MAX_TOTAL_BYTES) {
    return res.status(503).json({ error: 'Server music storage is full, try later' });
  }
  next();
}

app.post('/api/room-music', requireMusicUploader, (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (err) {
      const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      return res.status(status).json({ error: err.message === 'UNSUPPORTED_AUDIO_TYPE' ? 'Unsupported audio type' : 'Upload failed' });
    }
    next();
  });
}, (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Audio file is required' });
  if (musicFiles.size >= MUSIC_MAX_FILES || musicTotalBytes + req.file.size > MUSIC_MAX_TOTAL_BYTES) {
    return res.status(503).json({ error: 'Server music storage is full, try later' });
  }

  const id = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;
  const ext = path.extname(req.file.originalname || '').toLowerCase();
  const contentType = MUSIC_TYPES[ext] || (/^audio\//.test(req.file.mimetype || '') ? req.file.mimetype : 'audio/mpeg');
  musicFiles.set(id, {
    buffer: req.file.buffer,
    contentType,
    name: req.file.originalname,
    createdAt: Date.now()
  });
  musicTotalBytes += req.file.buffer.length;

  const baseUrl = process.env.PUBLIC_SERVER_URL || `${req.protocol}://${req.get('host')}`;
  res.json({
    id,
    name: req.file.originalname,
    url: `${baseUrl}/room-music/${id}`
  });
});

app.get('/room-music/:id', (req, res) => {
  const music = musicFiles.get(req.params.id);
  if (!music) return res.status(404).send('Music file not found');
  const total = music.buffer.length;
  res.set('Content-Type', music.contentType);
  res.set('Accept-Ranges', 'bytes');
  res.set('X-Content-Type-Options', 'nosniff');

  const range = /^bytes=(\d*)-(\d*)$/.exec(req.get('range') || '');
  if (range && (range[1] !== '' || range[2] !== '')) {
    let start;
    let end;
    if (range[1] === '') {
      start = Math.max(total - Number(range[2]), 0);
      end = total - 1;
    } else {
      start = Number(range[1]);
      end = range[2] === '' ? total - 1 : Math.min(Number(range[2]), total - 1);
    }
    if (start > end || start >= total) {
      res.set('Content-Range', `bytes */${total}`);
      return res.status(416).end();
    }
    res.status(206);
    res.set('Content-Range', `bytes ${start}-${end}/${total}`);
    res.set('Content-Length', String(end - start + 1));
    return res.end(music.buffer.subarray(start, end + 1));
  }
  res.send(music.buffer);
});

const rooms = {};
const voiceRooms = {};

function generateUniqueRoomCode() {
  let roomCode = generateRoomCode();
  while (rooms[roomCode] || voiceRooms[roomCode]) {
    roomCode = generateRoomCode();
  }
  return roomCode;
}

function voiceRoomSnapshot(room) {
  return {
    roomCode: room.roomCode,
    roomName: room.roomName,
    roomType: room.roomType,
    gameType: room.gameType,
    maxMembers: room.maxMembers,
    isPublic: room.isPublic,
    music: room.music || null,
    members: room.members
  };
}

function emitVoiceRoomState(roomCode) {
  const room = voiceRooms[roomCode];
  if (room) {
    io.to(roomCode).emit('voiceRoomState', voiceRoomSnapshot(room));
  }
}

function generatePlayerId() {
  return Math.floor(10000000 + Math.random() * 90000000).toString();
}

// بنك أسئلة تجريبي لـ Quiz Game
const sampleQuestions = [
  {
    question: 'ما هي عاصمة مصر؟',
    options: ['الأسكندرية', 'القاهرة', 'الجيزة', 'أسوان'],
    correctIndex: 1
  },
  {
    question: 'ما هو الكوكب الملقب بالكوكب الأحمر؟',
    options: ['الزهرة', 'المشتري', 'المريخ', 'زحل'],
    correctIndex: 2
  },
  {
    question: 'كم عدد أضلاع المثلث؟',
    options: ['3', '4', '5', '6'],
    correctIndex: 0
  }
];

function generateRoomCode() {
  const min = 10 ** (ROOM_CODE_LENGTH - 1);
  const max = 10 ** ROOM_CODE_LENGTH;
  return crypto.randomInt(min, max).toString();
}

// يخفي الحقول الداخلية (timers وغيرها) قبل الإرسال للعملاء
function publicRoom(room) {
  const { timer, nextTimer, tileMatch, uno: unoGame, ...rest } = room;
  return rest;
}

// ---------- كلمات مرور الغرف الصوتية (hash بدل نص عادي) ----------
function hashRoomPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 32);
}
function makePasswordRecord(password) {
  const value = String(password || '');
  if (!value) return null;
  const salt = crypto.randomBytes(16).toString('hex');
  return { salt, hash: hashRoomPassword(value, salt) };
}
function passwordMatches(record, password) {
  if (!record) return String(password || '') === '';
  const candidate = hashRoomPassword(String(password || ''), record.salt);
  return crypto.timingSafeEqual(candidate, record.hash);
}

// ---------- جلسات إعادة الاتصال ----------
const unoLimiter = createLimiter(20, 5 * 1000);

// كل لاعب بيستلم حالة UNO بتاعته هو بس (إيده هو، وعدد كروت الباقي)
function emitUnoState(roomCode) {
  const room = rooms[roomCode];
  if (!room || !room.uno) return;
  for (const p of room.players) {
    io.to(p.id).emit('unoState', uno.publicState(room.uno, p.playerId));
  }
}

function unoPlayerLeft(room, player) {
  if (!room.uno || !player) return;
  uno.removePlayer(room.uno, player.playerId);
}

const sessions = new Map(); // token -> { socketId, playerId, graceTimer, voiceRoomCode }

function cleanName(value, fallback, max = 30) {
  const name = String(value == null ? '' : value).trim().slice(0, max);
  return name || fallback;
}

// دالة إظهار النتيجة والانتقال للسؤال التالي
function revealAnswerAndNext(roomCode) {
  const room = rooms[roomCode];
  if (!room || room.status !== 'playing') return;

  if (room.timer) clearTimeout(room.timer);

  const currentQ = room.questions[room.currentQuestionIndex];

  // 1. إرسال الإجابة الصحيحة للجميع
  io.to(roomCode).emit('answerResult', {
    correctIndex: currentQ.correctIndex
  });

  // 2. الانتظار 3 ثوانٍ ثم الانتقال للسؤال التالي
  room.nextTimer = setTimeout(() => {
    if (rooms[roomCode]) {
      rooms[roomCode].currentQuestionIndex++;
      startQuestionTimer(roomCode);
    }
  }, 3000);
}

// دالة مساعدة لإرسال الأسئلة بالتتابع وإدارة العداد
function startQuestionTimer(roomCode) {
  const room = rooms[roomCode];
  if (!room) return;

  const currentQ = room.questions[room.currentQuestionIndex];

  if (!currentQ) {
    // انتهت الأسئلة -> إرسال النتائج النهائية
    endGame(roomCode);
    return;
  }

  // إعادة تصفير استجابات الأسئلة لهذه الدورة
  room.answersCount = 0;
  room.players.forEach(p => p.hasAnswered = false);

  // إرسال السؤال لجميع اللاعبين
  io.to(roomCode).emit('nextQuestion', {
    question: currentQ.question,
    options: currentQ.options,
    questionIndex: room.currentQuestionIndex + 1,
    totalQuestions: room.questions.length
  });

  // ⏱️ العداد التنازلي في السيرفر (30 ثانية لتطابق الفلاتر)
  room.timer = setTimeout(() => {
    revealAnswerAndNext(roomCode);
  }, 30000);
}

// لو لاعب خرج في نص السؤال والباقي جاوبوا، كمّل بدل ما تستنى 30 ثانية
function maybeAdvanceQuestion(roomCode) {
  const room = rooms[roomCode];
  if (!room || room.status !== 'playing' || room.players.length === 0) return;
  room.answersCount = room.players.filter(p => p.hasAnswered).length;
  if (room.answersCount >= room.players.length && room.questions[room.currentQuestionIndex]) {
    revealAnswerAndNext(roomCode);
  }
}

function clearRoomTimers(room) {
  if (room.timer) clearTimeout(room.timer);
  if (room.nextTimer) clearTimeout(room.nextTimer);
}

function endGame(roomCode) {
  const room = rooms[roomCode];
  if (!room) return;

  if (room.timer) clearTimeout(room.timer);

  // ترتيب اللاعبين حسب النقاط
  const sortedScores = room.players
    .map(p => ({ name: p.name, score: p.score || 0 }))
    .sort((a, b) => b.score - a.score);

  io.to(roomCode).emit('gameOver', { scores: sortedScores });

  // إرجاع حالة الغرفة لمرحلة اللوبي
  room.status = 'lobby';
  room.currentQuestionIndex = 0;
}

io.on('connection', (socket) => {
  console.log('⚡ Player connected:', socket.id);

  // --- 0. إنشاء وإرسال Player ID فريد للعميل عند الاتصال ---
  const playerId = generatePlayerId();
  socket.playerId = playerId;
  const sessionToken = crypto.randomBytes(16).toString('hex');
  socket.sessionToken = sessionToken;
  sessions.set(sessionToken, { socketId: socket.id, playerId, graceTimer: null, disconnected: false, voiceRoomCode: null });
  socket.emit('your_player_id', { playerId: socket.playerId, sessionToken });

  socket.on('createVoiceRoom', (data = {}) => {
    const roomCode = generateUniqueRoomCode();
    const room = {
      roomCode,
      roomName: cleanName(data.roomName, 'Voice Room', 40),
      roomType: String(data.roomType || 'عادي'),
      gameType: String(data.gameType || 'Quiz Game'),
      password: makePasswordRecord(data.password),
      maxMembers: Math.min(Math.max(Number(data.maxMembers) || 2, 2), 10),
      isPublic: data.isPublic !== false,
      music: null,
      host: socket.id,
      members: [{
        id: socket.id,
        playerId: socket.playerId,
        name: cleanName(data.playerName, 'Guest'),
        isHost: true,
        isMuted: false,
        isSpeaking: false
      }]
    };

    voiceRooms[roomCode] = room;
    socket.join(roomCode);
    socket.voiceRoomCode = roomCode;
    socket.emit('voiceRoomCreated', voiceRoomSnapshot(room));
    emitVoiceRoomState(roomCode);
    console.log(`🎙️ Voice room ${roomCode} created by ${room.members[0].name}`);
  });

  socket.on('joinVoiceRoom', (data = {}) => {
    const roomCode = String(data.roomCode || '').trim();
    if (!joinFailLimiter.allowed(clientKey(socket))) {
      return socket.emit('voiceRoomError', 'محاولات كتير، استنى شوية وجرب تاني');
    }
    const room = voiceRooms[roomCode];
    if (!room) {
      joinFailLimiter.record(clientKey(socket));
      return socket.emit('voiceRoomError', 'الغرفة الصوتية غير موجودة');
    }
    if (room.members.some(item => item.id === socket.id)) {
      return socket.emit('voiceRoomJoined', voiceRoomSnapshot(room));
    }
    if (!passwordMatches(room.password, data.password)) {
      joinFailLimiter.record(clientKey(socket));
      return socket.emit('voiceRoomError', 'كلمة مرور الغرفة غير صحيحة');
    }
    if (room.members.length >= room.maxMembers) {
      return socket.emit('voiceRoomError', 'الغرفة الصوتية مكتملة');
    }

    const member = {
      id: socket.id,
      playerId: socket.playerId,
      name: cleanName(data.playerName, 'Guest'),
      isHost: false,
      isMuted: false,
      isSpeaking: false
    };
    room.members.push(member);
    socket.join(roomCode);
    socket.voiceRoomCode = roomCode;
    socket.emit('voiceRoomJoined', voiceRoomSnapshot(room));
    socket.to(roomCode).emit('voiceRoomMemberJoined', member);
    emitVoiceRoomState(roomCode);
  });

  socket.on('voiceRoomAction', (data = {}) => {
    const roomCode = String(data.roomCode || '').trim();
    const room = voiceRooms[roomCode];
    const member = room?.members.find(item => item.id === socket.id);
    if (!room || !member) return socket.emit('voiceRoomError', 'لست داخل هذه الغرفة');

    const action = data.action;
    if (action === 'toggleMic') {
      member.isMuted = data.isMuted === true;
      emitVoiceRoomState(roomCode);
      return;
    }

    if (action === 'transferHost') {
      if (room.host !== socket.id) {
        return socket.emit('voiceRoomError', 'المالك الحالي فقط يستطيع نقل الملكية');
      }
      const nextHost = room.members.find(item => item.id === String(data.memberId || ''));
      if (!nextHost) return;
      room.members.forEach(item => { item.isHost = item.id === nextHost.id; });
      room.host = nextHost.id;
      emitVoiceRoomState(roomCode);
      return;
    }

    if (action === 'changeRoomType') {
      if (room.host !== socket.id) {
        return socket.emit('voiceRoomError', 'المالك فقط يستطيع تغيير نوع الغرفة');
      }
      room.roomType = String(data.roomType || room.roomType);
      io.to(roomCode).emit('voiceRoomRoomTypeChanged', {
        roomType: room.roomType,
        gameType: room.gameType
      });
      emitVoiceRoomState(roomCode);
      return;
    }

    if (action === 'sendMessage') {
      const message = String(data.message || '').trim().slice(0, 300);
      if (message) {
        io.to(roomCode).emit('voiceRoomMessage', {
          senderId: socket.id,
          senderName: member.name,
          message,
          timestamp: Date.now()
        });
      }
      return;
    }

    if (action === 'musicChanged') {
      if (room.host !== socket.id) {
        return socket.emit('voiceRoomError', 'المضيف فقط يستطيع التحكم في موسيقى الغرفة');
      }
      room.music = {
        senderId: socket.id,
        track: data.track || null,
        isPlaying: data.isPlaying === true,
        positionMs: Number(data.positionMs) || 0,
        sentAt: Date.now()
      };
      io.to(roomCode).emit('voiceRoomMusicChanged', room.music);
      emitVoiceRoomState(roomCode);
      return;
    }

    if (action === 'launchGame') {
      if (room.host !== socket.id) {
        return socket.emit('voiceRoomError', 'المالك فقط يستطيع بدء اللعبة');
      }
      room.gameType = String(data.gameType || room.gameType || 'Quiz Game');
      if (room.gameType === 'Quiz Game') {
        rooms[roomCode] = {
          host: room.host,
          gameType: room.gameType,
          maxPlayers: room.maxMembers,
          allowChat: true,
          allowMic: true,
          isPublic: room.isPublic,
          status: 'playing',
          currentQuestionIndex: 0,
          answersCount: 0,
          questions: [...sampleQuestions],
          players: room.members.map(member => ({
            id: member.id,
            playerId: member.playerId,
            name: member.name,
            isHost: member.isHost,
            isReady: true,
            score: 0,
            hasAnswered: false
          }))
        };
      }
      io.to(roomCode).emit('voiceRoomGameStarted', {
        roomCode,
        gameType: room.gameType
      });
      if (room.gameType === 'Quiz Game') {
        setTimeout(() => startQuestionTimer(roomCode), 1000);
      }
      return;
    }

    if (action === 'requestMusicUpload') {
      if (room.host === socket.id) return;
      io.to(room.host).emit('voiceRoomMusicRequest', {
        requesterId: socket.id,
        requesterName: member.name
      });
      return;
    }

    if (action === 'musicRequestDecision') {
      if (room.host !== socket.id) return;
      const requesterId = String(data.requesterId || '');
      if (requesterId) {
        io.to(requesterId).emit('voiceRoomMusicDecision', {
          approved: data.approved === true,
          requesterId,
          message: data.approved === true
            ? 'تمت الموافقة على إضافة الموسيقى'
            : 'رفض المضيف إضافة الموسيقى'
        });
      }
      return;
    }

    if (['voiceOffer', 'voiceAnswer', 'voiceIceCandidate'].includes(action)) {
      const targetId = String(data.targetId || '');
      if (targetId) {
        io.to(targetId).emit(action, {
          senderId: socket.id,
          payload: data.payload
        });
      }
    }
  });

  socket.on('leaveVoiceRoom', (data = {}) => {
    removeVoiceMember(socket, String(data.roomCode || '').trim());
  });

  // 1. إنشاء غرفة
  socket.on('createRoom', (data = {}) => {
    const roomCode = generateUniqueRoomCode();
    const playerName = cleanName(data.playerName, 'Player 1');

    rooms[roomCode] = {
      host: socket.id,
      gameType: String(data.gameType || 'Default Game').slice(0, 40),
      maxPlayers: Math.min(Math.max(Number(data.maxPlayers) || 4, 2), 10),
      allowChat: data.allowChat ?? true,
      allowMic: data.allowMic ?? false,
      isPublic: data.isPublic ?? true,
      status: 'lobby',
      currentQuestionIndex: 0,
      answersCount: 0,
      questions: [],
      players: [
        { 
          id: socket.id, 
          playerId: socket.playerId,
          name: playerName, 
          isHost: true, 
          isReady: true, 
          score: 0, 
          hasAnswered: false 
        }
      ]
    };

    socket.join(roomCode);

    socket.emit('roomCreated', {
      roomCode: roomCode,
      roomConfig: publicRoom(rooms[roomCode]),
      players: rooms[roomCode].players
    });

    console.log(`🎉 Room ${roomCode} Created (${data.gameType}) by ${playerName} (ID: ${socket.playerId})`);
  });

  // 2. الانضمام لغرفة
  socket.on('joinRoom', (data = {}) => {
    const roomCode = String(data.roomCode || '').trim();
    const playerName = data.playerName;
    if (!joinFailLimiter.allowed(clientKey(socket))) {
      return socket.emit('error', 'محاولات كتير، استنى شوية وجرب تاني');
    }
    const room = rooms[roomCode];

    if (!room) {
      joinFailLimiter.record(clientKey(socket));
      return socket.emit('error', 'الغرفة غير موجودة!');
    }

    if (room.players.some(p => p.id === socket.id)) {
      return socket.emit('roomJoined', {
        roomCode,
        roomConfig: publicRoom(room),
        players: room.players
      });
    }

    if (room.players.length >= room.maxPlayers) {
      return socket.emit('error', 'الغرفة مكتملة العدد!');
    }

    const newPlayer = {
      id: socket.id,
      playerId: socket.playerId,
      name: cleanName(playerName, 'Guest'),
      isHost: false,
      isReady: false,
      score: 0,
      hasAnswered: false
    };

    room.players.push(newPlayer);
    socket.join(roomCode);

    io.to(roomCode).emit('updatePlayers', room.players);
    socket.emit('roomJoined', {
      roomCode,
      roomConfig: publicRoom(room),
      players: room.players
    });
  });

  // 3. تغيير حالة Ready
  socket.on('toggleReady', (data = {}) => {
    const roomCode = String(data.roomCode || '').trim();
    const room = rooms[roomCode];
    if (room) {
      const player = room.players.find(p => p.id === socket.id);
      if (player && !player.isHost) {
        player.isReady = !player.isReady;
        io.to(roomCode).emit('updatePlayers', room.players);
      }
    }
  });

  // 4. خروج اللاعب
  socket.on('leaveRoom', (data = {}) => {
    const roomCode = String(data.roomCode || '').trim();
    const room = rooms[roomCode];
    if (room) {
      socket.leave(roomCode);
      unoPlayerLeft(room, room.players.find(p => p.id === socket.id));
      room.players = room.players.filter(p => p.id !== socket.id);

      if (room.players.length === 0) {
        clearRoomTimers(room);
        delete rooms[roomCode];
      } else {
        if (room.host === socket.id) {
          room.host = room.players[0].id;
          room.players[0].isHost = true;
          room.players[0].isReady = true;
        }
        io.to(roomCode).emit('updatePlayers', room.players);
        emitUnoState(roomCode);
        maybeAdvanceQuestion(roomCode);
      }
    }
  });

  // 5. بدء اللعبة
  socket.on('startGame', (data = {}) => {
    const roomCode = String(data.roomCode || '').trim();
    const room = rooms[roomCode];

    if (!room) return;

    if (room.host !== socket.id) {
      return socket.emit('error', 'الهوست فقط هو من يستطيع بدء اللعبة!');
    }

    const allReady = room.players.every(p => p.isHost || p.isReady);
    if (!allReady) {
      return socket.emit('error', 'يجب أن يكون جميع اللاعبين جاهزين (Ready) لبدء اللعبة!');
    }

    room.status = 'playing';
    room.currentQuestionIndex = 0;
    room.questions = [...sampleQuestions];
    room.players.forEach(p => {
      p.score = 0;
      p.hasAnswered = false;
    });

    io.to(roomCode).emit('gameStarted', {
      roomCode: roomCode,
      gameType: room.gameType
    });

    console.log(`🚀 Game Started in Room: ${roomCode}`);

    setTimeout(() => {
      startQuestionTimer(roomCode);
    }, 2000);
  });

  // 6. استقبال إجابات اللاعبين وحساب النتائج فوراً
  socket.on('submitAnswer', (data = {}) => {
    const roomCode = String(data.roomCode || '').trim();
    const answerIndex = data.answerIndex;
    const room = rooms[roomCode];

    if (!room || room.status !== 'playing') return;

    const player = room.players.find(p => p.id === socket.id);
    const currentQ = room.questions[room.currentQuestionIndex];

    if (player && !player.hasAnswered && currentQ) {
      player.hasAnswered = true;
      room.answersCount++;

      if (answerIndex === currentQ.correctIndex) {
        player.score = (player.score || 0) + 10;
      }

      if (room.answersCount >= room.players.length) {
        revealAnswerAndNext(roomCode);
      }
    }
  });

  // ---------- Tile Match (تبادل العناصر بين اللاعبين) ----------
  socket.on('tileMatchAction', (data = {}) => {
    const roomCode = String(data.roomCode || '').trim();
    if (!tileLimiter.hit(socket.id)) {
      return socket.emit('tileMatchError', { message: 'بطّأ شوية' });
    }
    const gameRoom = rooms[roomCode];
    const voiceRoom = voiceRooms[roomCode];
    const list = gameRoom
      ? gameRoom.players
      : voiceRoom
        ? voiceRoom.members
        : null;
    const owner = gameRoom || voiceRoom;
    if (!list || !list.some(p => p.id === socket.id)) {
      return socket.emit('tileMatchError', { message: 'لست داخل هذه الغرفة' });
    }

    if (data.action !== 'send_item') {
      return socket.emit('tileMatchError', { message: 'إجراء غير معروف' });
    }
    const item = String(data.item == null ? '' : data.item).trim();
    if (!item || item.length > 16) {
      return socket.emit('tileMatchError', { message: 'عنصر غير صالح' });
    }
    const targetIndex = Number.isInteger(data.targetIndex) ? data.targetIndex : -1;
    const target = list[targetIndex];
    if (!target || target.id === socket.id) {
      return socket.emit('tileMatchError', { message: 'اللاعب المستهدف غير موجود' });
    }

    if (!owner.tileMatch) owner.tileMatch = { boxes: {} };
    const box = owner.tileMatch.boxes[target.id] || (owner.tileMatch.boxes[target.id] = []);
    box.push(item);
    if (box.length > 50) box.shift();

    io.to(target.id).emit('tileMatchState', { boxes: [box] });
    socket.emit('tileMatchActionResult', { message: `تم إرسال ${item} إلى ${target.name}` });
  });

  // ---------- استرجاع الجلسة بعد انقطاع قصير ----------
  // ===== UNO على السيرفر: الخلط والتوزيع والأدوار كلها هنا =====
  function unoContext(data) {
    const roomCode = String(data.roomCode || '').trim();
    const room = rooms[roomCode];
    if (!room || !room.uno) return null;
    const me = room.players.find((p) => p.id === socket.id);
    if (!me) return null;
    return { roomCode, room, me };
  }

  socket.on('unoStart', (data = {}) => {
    const roomCode = String(data.roomCode || '').trim();
    const room = rooms[roomCode];
    if (!room) return socket.emit('unoError', { message: 'الغرفة مش موجودة' });
    if (room.host !== socket.id) {
      return socket.emit('unoError', { message: 'الهوست بس يبدأ اللعبة' });
    }
    if (room.players.length < 2) {
      return socket.emit('unoError', { message: 'محتاج لاعبين على الأقل' });
    }
    room.uno = uno.createGame(room.players.map((p) => ({ id: p.playerId, name: p.name })));
    room.status = 'playing';
    emitUnoState(roomCode);
  });

  socket.on('unoPlay', (data = {}) => {
    if (!unoLimiter.allowed(clientKey(socket))) return;
    const ctx = unoContext(data);
    if (!ctx) return socket.emit('unoError', { message: 'مفيش لعبة UNO' });
    const res = uno.play(ctx.room.uno, ctx.me.playerId, String(data.cardId || ''), data.chosenColor);
    if (!res.ok) return socket.emit('unoError', { message: res.error });
    emitUnoState(ctx.roomCode);
  });

  socket.on('unoDraw', (data = {}) => {
    if (!unoLimiter.allowed(clientKey(socket))) return;
    const ctx = unoContext(data);
    if (!ctx) return socket.emit('unoError', { message: 'مفيش لعبة UNO' });
    const res = uno.draw(ctx.room.uno, ctx.me.playerId);
    if (!res.ok) return socket.emit('unoError', { message: res.error });
    emitUnoState(ctx.roomCode);
  });

  socket.on('unoSync', (data = {}) => {
    const ctx = unoContext(data);
    if (!ctx) return;
    socket.emit('unoState', uno.publicState(ctx.room.uno, ctx.me.playerId));
  });

  socket.on('resumeSession', (data = {}) => {
    const token = String(data.token || '');
    const session = sessions.get(token);
    if (!session || !session.disconnected || session.socketId === socket.id) return;

    const oldId = session.socketId;
    if (session.graceTimer) clearTimeout(session.graceTimer);

    // الجلسة الجديدة المؤقتة تتشال، واللاعب يكمل بنفس الـ token والـ playerId
    sessions.delete(socket.sessionToken);
    socket.sessionToken = token;
    socket.playerId = session.playerId;
    session.socketId = socket.id;
    session.disconnected = false;
    session.graceTimer = null;

    const resumed = { roomCode: null, voiceRoomCode: null };

    for (const code in rooms) {
      const room = rooms[code];
      const player = room.players.find(p => p.id === oldId);
      if (!player) continue;
      player.id = socket.id;
      player.playerId = socket.playerId;
      if (room.host === oldId) room.host = socket.id;
      socket.join(code);
      resumed.roomCode = code;
      io.to(code).emit('updatePlayers', room.players);
      emitUnoState(code);
    }

    const vCode = session.voiceRoomCode;
    const vRoom = vCode ? voiceRooms[vCode] : null;
    const member = vRoom && vRoom.members.find(m => m.id === oldId);
    if (member) {
      member.id = socket.id;
      member.playerId = socket.playerId;
      if (vRoom.host === oldId) vRoom.host = socket.id;
      socket.join(vCode);
      socket.voiceRoomCode = vCode;
      resumed.voiceRoomCode = vCode;
      // الباقي يشوفوه كأنه خرج ودخل تاني، فيعيدوا اتصال الصوت بالـ id الجديد
      socket.to(vCode).emit('voiceRoomMemberLeft', oldId);
      socket.to(vCode).emit('voiceRoomMemberJoined', member);
      emitVoiceRoomState(vCode);
    }

    socket.emit('sessionResumed', {
      ...resumed,
      oldSocketId: oldId,
      voiceRoom: member ? voiceRoomSnapshot(vRoom) : null
    });
  });

  socket.on('disconnect', () => {
    const session = sessions.get(socket.sessionToken);
    const inGameRoom = Object.values(rooms).some(r => r.players.some(p => p.id === socket.id));
    const inVoiceRoom = !!(socket.voiceRoomCode && voiceRooms[socket.voiceRoomCode]);

    if (!session || (!inGameRoom && !inVoiceRoom)) {
      if (session) sessions.delete(socket.sessionToken);
      removeSocketFromRooms(socket.id, socket.voiceRoomCode, socket);
      return;
    }

    // مهلة قصيرة عشان لو النت قطع لحظة يرجع لنفس مكانه
    const socketId = socket.id;
    const voiceRoomCode = socket.voiceRoomCode;
    session.disconnected = true;
    session.voiceRoomCode = voiceRoomCode;
    session.graceTimer = setTimeout(() => {
      sessions.delete(socket.sessionToken);
      removeSocketFromRooms(socketId, voiceRoomCode, null);
    }, SESSION_GRACE_MS);
  });
});

function removeSocketFromRooms(socketId, voiceRoomCode, socket) {
  removeVoiceMemberById(socketId, voiceRoomCode, socket);
  for (const code in rooms) {
    const room = rooms[code];
    const playerIndex = room.players.findIndex(p => p.id === socketId);

    if (playerIndex !== -1) {
      unoPlayerLeft(room, room.players[playerIndex]);
      room.players.splice(playerIndex, 1);

      if (room.players.length === 0) {
        clearRoomTimers(room);
        delete rooms[code];
      } else {
        if (room.host === socketId) {
          room.host = room.players[0].id;
          room.players[0].isHost = true;
          room.players[0].isReady = true;
        }
        io.to(code).emit('updatePlayers', room.players);
        emitUnoState(code);
        maybeAdvanceQuestion(code);
      }
    }
  }
}

function removeVoiceMember(socket, roomCode) {
  removeVoiceMemberById(socket.id, roomCode, socket);
}

function removeVoiceMemberById(socketId, roomCode, socket) {
  const room = voiceRooms[roomCode];
  if (!room) return;

  room.members = room.members.filter(member => member.id !== socketId);
  if (socket) {
    socket.leave(roomCode);
    socket.voiceRoomCode = null;
  }

  if (room.members.length === 0) {
    delete voiceRooms[roomCode];
    return;
  }

  if (room.host === socketId) {
    const nextHost = room.members[Math.floor(Math.random() * room.members.length)];
    room.host = nextHost.id;
    room.members.forEach(member => { member.isHost = member.id === nextHost.id; });
  }
  io.to(roomCode).emit('voiceRoomMemberLeft', socketId);
  emitVoiceRoomState(roomCode);
}

// ✅ التعديل المهم جداً لبيئة Railway: إضافة '0.0.0.0'
const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 Server running on port ${PORT}`);
});
