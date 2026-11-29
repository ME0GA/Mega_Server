// Tile Match online race (up to 4 players, one big level, same seed for all).
// Self-contained: server.js only calls attach() on every socket and start()
// when a room launches Tile Match.

const MAX_PLAYERS = 4;
const RACE_SECONDS = 900;        // length of the big level
const GO_DELAY_MS = 3000;        // countdown shown on the clients
const READY_TIMEOUT_MS = 120000; // start anyway if someone stays in the tutorial
const END_GRACE_MS = 8000;       // after the clock, wait a bit for last results
const MAX_SNAP_BYTES = 40000;

module.exports = function createTileMatchOnline(io) {
  const races = new Map(); // roomCode -> race

  function publicPlayers(race) {
    return race.players.map(p => ({ id: p.id, name: p.name, state: p.state }));
  }

  function findPlayer(race, socketId) {
    return race.players.find(p => p.id === socketId) || null;
  }

  function isWatcherAllowed(race, socketId) {
    const p = findPlayer(race, socketId);
    return !p || p.state !== 'playing';
  }

  function start(roomCode, members) {
    const old = races.get(roomCode);
    if (old) clearRace(roomCode);
    const list = (members || []).map(m => ({
      id: m.id,
      playerId: m.playerId,
      name: String(m.name || 'Player').slice(0, 30)
    }));
    const race = {
      roomCode,
      seed: Math.floor(Math.random() * 2147483646) + 1,
      status: 'waiting', // waiting -> racing -> done
      players: list.slice(0, MAX_PLAYERS).map(m => ({
        ...m, ready: false, progress: 0, state: 'playing', rank: 0, finishOrder: 0, snap: null
      })),
      extraIds: new Set(list.slice(MAX_PLAYERS).map(m => m.id)),
      watchers: new Map(), // watcher socket id -> target id
      winners: 0,
      startAt: 0,
      timers: []
    };
    race.timers.push(setTimeout(() => go(race), READY_TIMEOUT_MS));
    races.set(roomCode, race);
    return race;
  }

  function clearRace(roomCode) {
    const race = races.get(roomCode);
    if (!race) return;
    race.timers.forEach(t => clearTimeout(t));
    races.delete(roomCode);
  }

  function go(race) {
    if (race.status !== 'waiting') return;
    race.status = 'racing';
    race.startAt = Date.now() + GO_DELAY_MS;
    io.to(race.roomCode).emit('tileMatchGo', {
      roomCode: race.roomCode,
      seed: race.seed,
      durationSec: RACE_SECONDS,
      goInMs: GO_DELAY_MS
    });
    race.timers.push(setTimeout(() => {
      // Clock ran out: everyone still playing is out of time.
      race.players.forEach(p => {
        if (p.state === 'playing') markDone(race, p, 'lost');
      });
      checkEnd(race);
    }, GO_DELAY_MS + RACE_SECONDS * 1000 + END_GRACE_MS));
  }

  function markDone(race, player, state) {
    if (player.state !== 'playing') return;
    player.state = state;
    if (state === 'won') {
      race.winners += 1;
      player.rank = race.winners;
      player.progress = 1;
      if (race.winners === 1) {
        io.to(race.roomCode).emit('tileMatchWinner', { id: player.id, name: player.name });
      }
    }
    io.to(race.roomCode).emit('tileMatchPlayerDone', {
      id: player.id, name: player.name, state, rank: player.rank, progress: player.progress
    });
  }

  function ranking(race) {
    const winners = race.players.filter(p => p.state === 'won').sort((a, b) => a.rank - b.rank);
    const rest = race.players.filter(p => p.state !== 'won').sort((a, b) => b.progress - a.progress);
    return [...winners, ...rest].map((p, i) => ({
      id: p.id, name: p.name, rank: i + 1, progress: p.progress, state: p.state
    }));
  }

  function checkEnd(race) {
    if (race.status === 'done') return;
    if (race.status === 'racing' && race.players.every(p => p.state !== 'playing')) {
      race.status = 'done';
      io.to(race.roomCode).emit('tileMatchResult', { roomCode: race.roomCode, ranks: ranking(race) });
      race.timers.push(setTimeout(() => clearRace(race.roomCode), 60000));
    } else if (race.players.every(p => p.state === 'left')) {
      clearRace(race.roomCode);
    }
  }

  function leave(socket, roomCode) {
    const race = races.get(roomCode);
    if (!race) return;
    race.watchers.delete(socket.id);
    race.extraIds.delete(socket.id);
    const p = findPlayer(race, socket.id);
    if (!p) return;
    if (race.status === 'waiting') {
      race.players = race.players.filter(x => x !== p);
      io.to(race.roomCode).emit('tileMatchPlayerDone', { id: p.id, name: p.name, state: 'left', rank: 0, progress: p.progress });
      if (race.players.length === 0) return clearRace(roomCode);
      if (race.players.every(x => x.ready)) go(race);
      return;
    }
    if (p.state === 'playing') {
      markDone(race, p, 'left');
    }
    checkEnd(race);
  }

  function attach(socket) {
    const raceOf = (data) => races.get(String((data && data.roomCode) || '').trim());

    socket.on('tileMatchJoin', (data = {}) => {
      const race = raceOf(data);
      if (!race) return socket.emit('tileMatchError', { message: 'no race' });
      const me = findPlayer(race, socket.id);
      const role = me ? 'player' : 'spectator';
      if (!me && !race.extraIds.has(socket.id)) {
        // Not a member of the launched room: only room members may join.
        return socket.emit('tileMatchError', { message: 'not in room' });
      }
      socket.emit('tileMatchInit', {
        roomCode: race.roomCode,
        seed: race.seed,
        durationSec: RACE_SECONDS,
        status: race.status,
        role,
        me: socket.id,
        players: publicPlayers(race),
        remainingSec: race.status === 'racing'
          ? Math.max(0, Math.round((race.startAt + RACE_SECONDS * 1000 - Date.now()) / 1000))
          : RACE_SECONDS
      });
      if (race.status === 'racing') {
        socket.emit('tileMatchGo', {
          roomCode: race.roomCode, seed: race.seed, durationSec: RACE_SECONDS,
          goInMs: Math.max(0, race.startAt - Date.now()), late: true
        });
      }
    });

    socket.on('tileMatchReady', (data = {}) => {
      const race = raceOf(data);
      if (!race || race.status !== 'waiting') return;
      const me = findPlayer(race, socket.id);
      if (!me) return;
      me.ready = true;
      io.to(race.roomCode).emit('tileMatchReadyCount', {
        ready: race.players.filter(p => p.ready).length,
        total: race.players.length
      });
      if (race.players.every(p => p.ready)) go(race);
    });

    socket.on('tileMatchState', (data = {}) => {
      const race = raceOf(data);
      if (!race || race.status !== 'racing') return;
      const me = findPlayer(race, socket.id);
      if (!me || me.state !== 'playing') return;
      const cleared = Number(data.cleared);
      const total = Number(data.total);
      if (!(total > 0) || !(cleared >= 0)) return;
      me.progress = Math.min(1, cleared / total);
      let snap = null;
      if (data.snap && typeof data.snap === 'object') {
        try {
          if (JSON.stringify(data.snap).length <= MAX_SNAP_BYTES) snap = data.snap;
        } catch (_) { /* ignore */ }
      }
      if (snap) me.snap = snap;
      io.to(race.roomCode).emit('tileMatchProgress', { id: me.id, progress: me.progress });
      if (snap) {
        race.watchers.forEach((target, watcherId) => {
          if (target === me.id) io.to(watcherId).emit('tileMatchSnap', { id: me.id, snap });
        });
      }
    });

    socket.on('tileMatchFinished', (data = {}) => {
      const race = raceOf(data);
      if (!race || race.status !== 'racing') return;
      const me = findPlayer(race, socket.id);
      if (!me || me.state !== 'playing') return;
      if (data.won === true) {
        // A win needs the declared progress to be complete.
        if (!(Number(data.cleared) >= Number(data.total)) || !(Number(data.total) > 0)) return;
        markDone(race, me, 'won');
      } else {
        markDone(race, me, 'lost');
      }
      checkEnd(race);
    });

    socket.on('tileMatchWatch', (data = {}) => {
      const race = raceOf(data);
      if (!race) return;
      if (!isWatcherAllowed(race, socket.id)) return socket.emit('tileMatchError', { message: 'finish first' });
      const target = findPlayer(race, String(data.targetId || ''));
      if (!target) return;
      race.watchers.set(socket.id, target.id);
      socket.emit('tileMatchSnap', { id: target.id, snap: target.snap, progress: target.progress });
    });

    socket.on('tileMatchLeave', (data = {}) => leave(socket, String((data && data.roomCode) || '').trim()));
    socket.on('leaveVoiceRoom', (data = {}) => leave(socket, String((data && data.roomCode) || '').trim()));
    socket.on('disconnect', () => {
      for (const code of Array.from(races.keys())) leave(socket, code);
    });
  }

  return { attach, start, _races: races, RACE_SECONDS };
};
