// Tile Match online: a pre-game lobby (up to 4 players, invites) plus the
// race itself (one big level, same seed for all).
// Self-contained: server.js calls attach() on every socket, openLobby() when
// the room owner picks Tile Match, and addMember/removeMember as people enter
// or leave the voice room.

const MAX_PLAYERS = 8;
const MIN_PLAYERS = 2;
const DEFAULT_PLAYERS = 4;
const RACE_SECONDS = 900;        // length of the big level
const GO_DELAY_MS = 3000;        // countdown shown on the clients
const READY_TIMEOUT_MS = 120000; // start anyway if someone stays in the tutorial
const END_GRACE_MS = 8000;       // after the clock, wait a bit for last results
const MAX_SNAP_BYTES = 40000;

module.exports = function createTileMatchOnline(io, deps = {}) {
  const getVoiceRoom = deps && typeof deps.getVoiceRoom === 'function'
    ? deps.getVoiceRoom
    : () => null;
  const races = new Map();    // roomCode -> race
  const lobbies = new Map();  // roomCode -> lobby

  // ---------------------------------------------------------------- helpers

  function publicPlayers(race) {
    return race.players.map(p => ({ id: p.id, name: p.name, state: p.state, team: p.team || '' }));
  }

  function findPlayer(race, socketId) {
    return race.players.find(p => p.id === socketId) || null;
  }

  function isWatcherAllowed(race, socketId) {
    const p = findPlayer(race, socketId);
    return !p || p.state !== 'playing';
  }

  function cleanName(name) {
    return String(name || 'Player').trim().slice(0, 30) || 'Player';
  }

  /** The player count the leader picked for a game: 2 to 8. */
  function clampPlayers(value) {
    const n = Math.floor(Number(value));
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_PLAYERS;
    return Math.min(MAX_PLAYERS, Math.max(MIN_PLAYERS, n));
  }

  // ----------------------------------------------------------------- teams

  /** The two sides a room is split into. Every race is side against side,
   *  even when only two people are in the room. */
  const TEAM_IDS = ['A', 'B'];

  /** Splits a roster into the two teams by join order: seats alternate A, B,
   *  A, B. The order is the join order, so a new arrival only ever fills the
   *  shorter side instead of moving somebody who is already seated. */
  function assignTeams(players) {
    (players || []).forEach((p, i) => {
      p.team = TEAM_IDS[i % TEAM_IDS.length];
    });
    return players;
  }

  /** The team list the clients draw their HUD from: the side id and who is on
   *  it, in join order. */
  function teamsOf(players) {
    return TEAM_IDS.map(id => ({
      id,
      players: (players || []).filter(p => p.team === id).map(p => p.id)
    }));
  }

  /** How far each side is through the level: the average progress of its
   *  members, so a side of two with one finished player and one at 40% reads
   *  70%. A side with nobody on it reads 0. */
  function teamProgressOf(race) {
    const out = {};
    TEAM_IDS.forEach(id => {
      const members = race.players.filter(p => p.team === id);
      out[id] = members.length
        ? members.reduce((sum, p) => sum + (p.progress || 0), 0) / members.length
        : 0;
    });
    return out;
  }

  /** The queue each side plays its boxes in. The server owns it so every
   *  member of a side sees the same order on their own phone: a client may
   *  propose one, the server checks it belongs to that side and relays it. */
  function teamOrderOf(race) {
    const out = {};
    TEAM_IDS.forEach(id => { out[id] = ((race.teamOrder && race.teamOrder[id]) || []).slice(); });
    return out;
  }

  function orderView(race) {
    return { order: teamOrderOf(race), done: Array.from(race.doneOrder || []) };
  }

  function broadcastOrder(race) {
    io.to(race.roomCode).emit('tileMatchOrder', { roomCode: race.roomCode, ...orderView(race) });
  }

  /** Takes a member who left the room out of his side's queue. */
  function dropFromOrder(race, id) {
    TEAM_IDS.forEach(t => {
      if (race.teamOrder && race.teamOrder[t]) {
        race.teamOrder[t] = race.teamOrder[t].filter(x => x !== id);
      }
    });
    if (race.doneOrder) race.doneOrder.delete(id);
  }

  // ----------------------------------------------------------------- lobby

  function lobbyView(lobby) {
    return {
      roomCode: lobby.roomCode,
      status: lobby.status, // lobby -> started
      // The client only offers a rematch button when the server says it can
      // put the room back in its lobby.
      canRematch: true,
      hostId: lobby.hostId,
      maxPlayers: lobby.maxPlayers,
      teams: teamsOf(lobby.players),
      players: lobby.players.map(p => ({
        id: p.id,
        name: p.name,
        ready: p.ready === true,
        team: p.team || '',
        isHost: p.id === lobby.hostId
      }))
    };
  }

  function broadcastLobby(lobby) {
    io.to(lobby.roomCode).emit('tileMatchLobby', lobbyView(lobby));
  }

  function openLobby(roomCode, members, hostId, maxPlayers) {
    const seats = clampPlayers(maxPlayers);
    const list = (members || []).slice(0, seats).map(m => ({
      id: m.id,
      playerId: m.playerId,
      name: cleanName(m.name),
      ready: m.id === hostId
    }));
    assignTeams(list);
    const lobby = {
      roomCode,
      hostId: hostId || (list[0] && list[0].id) || '',
      status: 'lobby',
      maxPlayers: seats,
      players: list
    };
    lobbies.set(roomCode, lobby);
    broadcastLobby(lobby);
    return lobby;
  }

  function addMember(roomCode, member) {
    const lobby = lobbies.get(roomCode);
    if (!lobby || !member || !member.id) return null;
    if (lobby.players.some(p => p.id === member.id)) return lobby;
    if (lobby.players.length >= lobby.maxPlayers) return lobby;
    lobby.players.push({
      id: member.id,
      playerId: member.playerId,
      name: cleanName(member.name),
      ready: lobby.status !== 'lobby'
    });
    assignTeams(lobby.players);
    broadcastLobby(lobby);
    return lobby;
  }

  function removeMember(roomCode, memberId) {
    const lobby = lobbies.get(roomCode);
    if (!lobby) return null;
    const before = lobby.players.length;
    const gone = lobby.players.find(p => p.id === memberId);
    lobby.players = lobby.players.filter(p => p.id !== memberId);
    if (lobby.players.length === before) return lobby;
    if (lobby.players.length === 0) {
      lobbies.delete(roomCode);
      return null;
    }
    // Everyone still in the room hears that this player left, so the seats
    // update for them straight away instead of on their next reload.
    if (gone) {
      io.to(roomCode).emit('tileMatchNotice', { kind: 'left', id: gone.id, name: gone.name });
    }
    if (lobby.hostId === memberId) {
      // Host order is join order: players are appended as they join and the
      // filter above keeps that order, so players[0] is the player who joined
      // right after the old host. If that one leaves later this runs again and
      // hands the room to the next in line, so leadership walks down the list.
      const nextHost = lobby.players[0];
      lobby.hostId = nextHost.id;
      nextHost.ready = true;
      io.to(roomCode).emit('tileMatchNotice', { kind: 'host', id: nextHost.id, name: nextHost.name });
    }
    assignTeams(lobby.players);
    broadcastLobby(lobby);
    return lobby;
  }

  /** Leadership moved in the voice room: the lobby's owner moves with it, so
   *  the same person controls the room and the game. */
  function setLobbyHost(roomCode, hostId) {
    const lobby = lobbies.get(roomCode);
    if (!lobby || !hostId || lobby.hostId === hostId) return lobby || null;
    if (!lobby.players.some(p => p.id === hostId)) return lobby;
    lobby.hostId = hostId;
    lobby.players.forEach(p => { if (p.id === hostId) p.ready = true; });
    broadcastLobby(lobby);
    return lobby;
  }

  function setLobbyReady(roomCode, memberId, ready) {
    const lobby = lobbies.get(roomCode);
    if (!lobby || lobby.status !== 'lobby') return;
    const player = lobby.players.find(p => p.id === memberId);
    if (!player) return;
    player.ready = ready === true || memberId === lobby.hostId;
    broadcastLobby(lobby);
  }

  function startLobby(roomCode, requesterId) {
    const lobby = lobbies.get(roomCode);
    if (!lobby) return { error: 'no lobby' };
    if (lobby.status !== 'lobby') return { error: 'already started' };
    if (lobby.hostId !== requesterId) return { error: 'only host' };
    if (lobby.players.length === 0) return { error: 'no players' };
    lobby.status = 'started';
    const race = start(roomCode, lobby.players, lobby.maxPlayers);
    io.to(roomCode).emit('tileMatchStart', {
      roomCode,
      seed: race.seed,
      durationSec: RACE_SECONDS,
      teams: teamsOf(race.players),
      players: race.players.map(p => ({ id: p.id, name: p.name, team: p.team || '' }))
    });
    broadcastLobby(lobby);
    go(race);
    return { ok: true };
  }

  function closeLobby(roomCode) {
    lobbies.delete(roomCode);
  }

  /** Rematch: back to the pre-game lobby, never straight into another race.
   *  Anyone still in the room can ask for it; the host presses Start after. */
  function resetLobby(roomCode, requesterId) {
    const lobby = lobbies.get(roomCode);
    if (!lobby) return { error: 'no lobby' };
    if (!lobby.players.some(p => p.id === requesterId)) return { error: 'not in lobby' };
    clearRace(roomCode);
    lobby.status = 'lobby';
    lobby.players.forEach(p => { p.ready = p.id === lobby.hostId; });
    broadcastLobby(lobby);
    return { ok: true };
  }

  function hasLobby(roomCode) {
    return lobbies.has(roomCode);
  }

  // ------------------------------------------------------------------ race

  function start(roomCode, members, maxPlayers) {
    const seats = clampPlayers(maxPlayers);
    const old = races.get(roomCode);
    if (old) clearRace(roomCode);
    const list = (members || []).map(m => ({
      id: m.id,
      playerId: m.playerId,
      name: cleanName(m.name),
      team: m.team || ''
    }));
    // A race started straight from the voice room has no lobby roster behind
    // it, so the sides are assigned here instead.
    if (list.some(m => !m.team)) assignTeams(list);
    const race = {
      roomCode,
      seed: Math.floor(Math.random() * 2147483646) + 1,
      status: 'waiting', // waiting -> racing -> done
      players: list.slice(0, seats).map(m => ({
        ...m, ready: false, progress: 0, state: 'playing', rank: 0, finishOrder: 0, snap: null
      })),
      extraIds: new Set(list.slice(seats).map(m => m.id)),
      watchers: new Map(), // watcher socket id -> target id
      winners: 0,
      startAt: 0,
      timers: []
    };
    race.timers.push(setTimeout(() => go(race), READY_TIMEOUT_MS));
    race.teamOrder = {};
    TEAM_IDS.forEach(id => {
      race.teamOrder[id] = race.players.filter(p => p.team === id).map(p => p.id);
    });
    race.doneOrder = new Set();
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
      ...orderView(race),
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
      id: player.id, name: player.name, state, rank: player.rank,
      progress: player.progress, team: player.team || '',
      teamProgress: teamProgressOf(race)
    });
  }

  function ranking(race) {
    const winners = race.players.filter(p => p.state === 'won').sort((a, b) => a.rank - b.rank);
    const rest = race.players.filter(p => p.state !== 'won').sort((a, b) => b.progress - a.progress);
    return [...winners, ...rest].map((p, i) => ({
      id: p.id, name: p.name, rank: i + 1, progress: p.progress, state: p.state,
      team: p.team || ''
    }));
  }

  function checkEnd(race) {
    if (race.status === 'done') return;
    if (race.status === 'racing' && race.players.every(p => p.state !== 'playing')) {
      race.status = 'done';
      io.to(race.roomCode).emit('tileMatchResult', {
        roomCode: race.roomCode,
        ranks: ranking(race),
        canRematch: true
      });
      race.timers.push(setTimeout(() => clearRace(race.roomCode), 60000));
    } else if (race.players.every(p => p.state === 'left')) {
      clearRace(race.roomCode);
    }
  }

  function leave(socket, roomCode) {
    removeMember(roomCode, socket.id);
    const race = races.get(roomCode);
    if (!race) return;
    race.watchers.delete(socket.id);
    race.extraIds.delete(socket.id);
    const p = findPlayer(race, socket.id);
    if (!p) return;
    dropFromOrder(race, p.id);
    broadcastOrder(race);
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
    // A race with one player left has nobody to race against: that player
    // takes it by walkover so the room ends on a result instead of hanging.
    const stillPlaying = race.players.filter(x => x.state === 'playing');
    if (race.status === 'racing' && stillPlaying.length === 1 && race.players.length > 1) {
      markDone(race, stillPlaying[0], 'won');
    }
    checkEnd(race);
  }

  // --------------------------------------------------------------- sockets

  function attach(socket) {
    const raceOf = (data) => races.get(String((data && data.roomCode) || '').trim());
    const lobbyOf = (data) => lobbies.get(String((data && data.roomCode) || '').trim());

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
        ...orderView(race),
        roomCode: race.roomCode,
        seed: race.seed,
        durationSec: RACE_SECONDS,
        status: race.status,
        role,
        me: socket.id,
        teams: teamsOf(race.players),
        teamProgress: teamProgressOf(race),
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

    // ---- lobby events
    socket.on('tileMatchLobbyJoin', (data = {}) => {
      const lobby = lobbyOf(data);
      if (!lobby) return socket.emit('tileMatchError', { message: 'no lobby' });
      socket.emit('tileMatchLobby', lobbyView(lobby));
      if (lobby.status === 'started') {
        const race = raceOf(data);
        socket.emit('tileMatchStart', {
          roomCode: lobby.roomCode,
          seed: race ? race.seed : 0,
          durationSec: RACE_SECONDS,
          teams: race ? teamsOf(race.players) : [],
          players: race
            ? race.players.map(p => ({ id: p.id, name: p.name, team: p.team || '' }))
            : [],
          late: true
        });
      }
    });

    socket.on('tileMatchLobbyReady', (data = {}) => {
      const lobby = lobbyOf(data);
      if (!lobby) return;
      setLobbyReady(lobby.roomCode, socket.id, data.ready !== false);
    });

    socket.on('tileMatchLobbyStart', (data = {}) => {
      const code = String((data && data.roomCode) || '').trim();
      let lobby = lobbies.get(code);
      if (!lobby) {
        // The lobby can vanish (server restart, or everyone briefly
        // disconnecting) while the voice room lives on: reopen it on the fly
        // so the leader's start button never dies without a word.
        const room = getVoiceRoom(code);
        if (room && room.host === socket.id && room.gameType === 'Tile Match') {
          lobby = openLobby(code, room.members, room.host, room.gamePlayers);
        }
      }
      if (!lobby) return socket.emit('tileMatchError', { message: 'no lobby' });
      let result = startLobby(lobby.roomCode, socket.id);
      if (result.error === 'only host') {
        // Lobby leadership can lag the voice room's after a reconnect
        // (socket ids change): when the room says this player leads, sync.
        const room = getVoiceRoom(lobby.roomCode);
        if (room && room.host === socket.id) {
          setLobbyHost(lobby.roomCode, socket.id);
          result = startLobby(lobby.roomCode, socket.id);
        }
      }
      if (result.error) socket.emit('tileMatchError', { message: result.error });
    });

    socket.on('tileMatchEmote', (data = {}) => {
      const code = String((data && data.roomCode) || '').trim();
      if (!code) return;
      const emoji = String((data && data.emoji) || '').slice(0, 8);
      if (!emoji) return;
      const lobby = lobbies.get(code);
      const race = races.get(code);
      // Only a player of that room may post into it: the code comes from the
      // client, so anyone could otherwise spray emotes into any room.
      const inLobby = lobby && lobby.players.some(p => p.id === socket.id);
      const inRace = race && race.players.some(p => p.id === socket.id);
      if (!inLobby && !inRace) return;
      const me = lobby && lobby.players.find(p => p.id === socket.id);
      io.to(code).emit('tileMatchEmote', {
        id: socket.id,
        name: me ? me.name : '',
        emoji
      });
    });

    socket.on('tileMatchLobbyReset', (data = {}) => {
      const code = String((data && data.roomCode) || '').trim();
      let lobby = lobbies.get(code);
      if (!lobby) {
        // A race can be launched straight from the voice room, so no lobby
        // exists yet. Rebuild it from the room (members only) so the rematch
        // lands everyone in a waiting lobby.
        const room = getVoiceRoom(code);
        if (room && room.gameType === 'Tile Match' &&
            (room.members || []).some(m => m.id === socket.id)) {
          lobby = openLobby(code, room.members, room.host, room.gamePlayers);
        }
      }
      if (!lobby) return socket.emit('tileMatchError', { message: 'no lobby' });
      const result = resetLobby(lobby.roomCode, socket.id);
      if (result.error) socket.emit('tileMatchError', { message: result.error });
    });

    socket.on('tileMatchLobbyLeave', (data = {}) => {
      const lobby = lobbyOf(data);
      if (lobby) removeMember(lobby.roomCode, socket.id);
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
      io.to(race.roomCode).emit('tileMatchProgress', {
        id: me.id,
        progress: me.progress,
        team: me.team || '',
        teamProgress: teamProgressOf(race)
      });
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

    // ---- shared team order: one queue per side, the same on every phone
    socket.on('tileMatchOrderSet', (data = {}) => {
      const race = raceOf(data);
      if (!race || race.status !== 'racing') return;
      const me = findPlayer(race, socket.id);
      if (!me || !me.team) return;
      const ids = Array.isArray(data.order) ? data.order.map(String) : [];
      const mates = race.players.filter(p => p.team === me.team).map(p => p.id);
      const seen = new Set();
      const next = [];
      ids.forEach(id => {
        if (mates.indexOf(id) >= 0 && !seen.has(id)) { seen.add(id); next.push(id); }
      });
      // Nobody on the side can be dropped from his own queue by a client.
      mates.forEach(id => { if (!seen.has(id)) next.push(id); });
      race.teamOrder[me.team] = next;
      broadcastOrder(race);
    });

    socket.on('tileMatchOrderBump', (data = {}) => {
      const race = raceOf(data);
      if (!race || race.status !== 'racing') return;
      const me = findPlayer(race, socket.id);
      if (!me || !me.team) return;
      const target = findPlayer(race, String((data && data.targetId) || ''));
      if (!target || target.team !== me.team) return;
      const list = (race.teamOrder[me.team] || []).filter(x => x !== target.id);
      list.push(target.id);
      race.teamOrder[me.team] = list;
      broadcastOrder(race);
    });

    socket.on('tileMatchOrderDone', (data = {}) => {
      const race = raceOf(data);
      if (!race || race.status !== 'racing') return;
      const me = findPlayer(race, socket.id);
      if (!me || !me.team) return;
      const target = findPlayer(race, String((data && data.targetId) || socket.id));
      if (!target || target.team !== me.team) return;
      race.doneOrder.add(target.id);
      const list = (race.teamOrder[me.team] || []).filter(x => x !== target.id);
      list.push(target.id);
      race.teamOrder[me.team] = list;
      broadcastOrder(race);
    });

    // ---- a help handed to a teammate: relayed to the room, and a deposit in
    //      an out teammate's box brings him back on the same board.
    socket.on('tileMatchGift', (data = {}) => {
      const race = raceOf(data);
      if (!race || race.status !== 'racing') return;
      const me = findPlayer(race, socket.id);
      if (!me || me.state !== 'playing') return;
      const to = findPlayer(race, String((data && data.toId) || ''));
      if (!to || to.id === me.id) return;
      const kind = String((data && data.kind) || 'help').slice(0, 16);
      const amount = Math.max(0, Math.min(99, Math.floor(Number(data.amount) || 1)));
      io.to(race.roomCode).emit('tileMatchGift', {
        roomCode: race.roomCode,
        fromId: me.id, fromName: me.name,
        toId: to.id, toName: to.name,
        team: me.team || '', kind, amount
      });
      // Only a box deposit resumes somebody, only his own side, and only
      // while the race is still running.
      if (kind === 'box' && to.state === 'lost' && to.team === me.team) {
        to.state = 'playing';
        if (!(to.progress >= 0 && to.progress < 1)) to.progress = 0;
        io.to(race.roomCode).emit('tileMatchPlayerState', {
          id: to.id, name: to.name, state: 'playing', team: to.team || '',
          progress: to.progress, teamProgress: teamProgressOf(race)
        });
        io.to(race.roomCode).emit('tileMatchResume', {
          roomCode: race.roomCode, id: to.id, name: to.name,
          by: me.id, byName: me.name, team: to.team || ''
        });
      }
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
      for (const code of Array.from(lobbies.keys())) removeMember(code, socket.id);
    });
  }

  return {
    attach,
    start,
    openLobby,
    closeLobby,
    addMember,
    removeMember,
    setLobbyHost,
    startLobby,
    resetLobby,
    hasLobby,
    clampPlayers,
    teamOrderOf,
    _races: races,
    _lobbies: lobbies,
    RACE_SECONDS,
    MAX_PLAYERS,
    MIN_PLAYERS,
    DEFAULT_PLAYERS
  };
};


