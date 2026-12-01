'use strict';
// Server-authoritative Ludo and Racing (tap race) for Kivoo rooms.
const { randomUUID, randomInt } = require('crypto');
const STARTS = [0, 13, 26, 39];
const SAFE = new Set([0, 8, 13, 21, 26, 34, 39, 47]);
const HOME = 56;
const RACE_LENGTH = 80;
const RACE_TAP_GAP_MS = 70;
const KEEP_MS = 48 * 60 * 60 * 1000;

module.exports = function createPartyGames(io) {
  const ludo = new Map();
  const race = new Map();

  const pick = (p, i) => ({
    id: p.id,
    uid: p.uid || '',
    name: String(p.name || 'Player').slice(0, 60),
    color: i,
    gone: false,
  });
  const seat = (g, socket) =>
    g.players.findIndex(
      (p) =>
        p.id === socket.id ||
        (socket.identity && socket.identity.uid && p.uid === socket.identity.uid)
    );
  const keep = (map, code, g) => {
    const t = setTimeout(() => {
      if (map.get(code) === g) map.delete(code);
    }, KEEP_MS);
    t.unref?.();
  };

  // ---------- Ludo ----------
  function colorsFor(n) {
    return n === 2 ? [0, 2] : n === 3 ? [0, 1, 2] : [0, 1, 2, 3];
  }
  function absolute(color, p) {
    return p >= 0 && p <= 50 ? (STARTS[color] + p) % 52 : -1;
  }
  function ludoLegal(g) {
    if (g.result || !g.dice) return [];
    const me = g.players[g.turn];
    const out = [];
    g.tokens[me.color].forEach((p, i) => {
      if (p === -1) {
        if (g.dice === 6) out.push(i);
      } else if (p < HOME && p + g.dice <= HOME) out.push(i);
    });
    return out;
  }
  function ludoState(code, g) {
    return {
      roomCode: code,
      gameId: g.id,
      players: g.players.map((p) => ({
        id: p.id,
        name: p.name,
        uid: p.uid,
        color: p.color,
        gone: p.gone,
      })),
      tokens: g.tokens,
      turn: g.turn,
      dice: g.dice,
      legal: ludoLegal(g),
      result: g.result,
      ply: g.ply,
      lastEvent: g.lastEvent,
    };
  }
  const ludoEmit = (code, g) => io.to(code).emit('ludoState', ludoState(code, g));
  function ludoNext(g) {
    g.dice = 0;
    g.sixes = 0;
    for (let k = 1; k <= g.players.length; k++) {
      const i = (g.turn + k) % g.players.length;
      if (!g.players[i].gone) {
        g.turn = i;
        return;
      }
    }
  }
  function ludoFinish(code, g, result) {
    if (g.result) return;
    g.result = result;
    g.dice = 0;
    ludoEmit(code, g);
    keep(ludo, code, g);
  }
  function ludoAlone(code, g) {
    const alive = g.players.filter((p) => !p.gone);
    if (alive.length === 1)
      ludoFinish(code, g, {
        winner: g.players.indexOf(alive[0]),
        uid: alive[0].uid,
        reason: 'last-player',
      });
  }
  function ludoStart(code, players) {
    code = String(code);
    if (!Array.isArray(players) || players.length < 2 || players.length > 4)
      return false;
    const cols = colorsFor(players.length);
    const g = {
      id: randomUUID(),
      players: players.map((p, i) => pick(p, cols[i])),
      tokens: {},
      turn: 0,
      dice: 0,
      sixes: 0,
      result: null,
      ply: 0,
      lastEvent: null,
    };
    cols.forEach((c) => (g.tokens[c] = [-1, -1, -1, -1]));
    ludo.set(code, g);
    return true;
  }
  function ludoRoll(code, g, socket) {
    if (g.result || g.dice) return;
    const s = seat(g, socket);
    if (s < 0 || s !== g.turn) return;
    g.dice = 1 + randomInt(6);
    g.ply++;
    g.sixes = g.dice === 6 ? g.sixes + 1 : 0;
    if (g.sixes === 3) {
      g.lastEvent = { type: 'triple-six', seat: g.turn };
      ludoNext(g);
      return ludoEmit(code, g);
    }
    const legal = ludoLegal(g);
    if (!legal.length) {
      g.lastEvent = { type: 'no-move', seat: g.turn, roll: g.dice };
      ludoEmit(code, g);
      const ply = g.ply;
      const t = setTimeout(() => {
        if (g.result || g.ply !== ply) return;
        ludoNext(g);
        g.ply++;
        ludoEmit(code, g);
      }, 1200);
      t.unref?.();
      return;
    }
    g.lastEvent = { type: 'rolled', seat: g.turn, roll: g.dice };
    ludoEmit(code, g);
  }
  function ludoMove(code, g, socket, tokenIndex) {
    if (g.result || !g.dice) return;
    const s = seat(g, socket);
    if (s < 0 || s !== g.turn) return;
    const i = Number(tokenIndex);
    if (!ludoLegal(g).includes(i)) return;
    const me = g.players[g.turn];
    const toks = g.tokens[me.color];
    const roll = g.dice;
    const next = toks[i] === -1 ? 0 : toks[i] + roll;
    toks[i] = next;
    let captured = false;
    if (next <= 50) {
      const abs = absolute(me.color, next);
      if (!SAFE.has(abs)) {
        for (const p of g.players) {
          if (p.color === me.color) continue;
          const ot = g.tokens[p.color];
          for (let k = 0; k < 4; k++)
            if (absolute(p.color, ot[k]) === abs) {
              ot[k] = -1;
              captured = true;
            }
        }
      }
    }
    g.ply++;
    g.lastEvent = { type: 'move', seat: g.turn, token: i, roll, captured };
    if (toks.every((p) => p === HOME))
      return ludoFinish(code, g, {
        winner: g.turn,
        uid: me.uid,
        reason: 'all-home',
      });
    if (roll === 6 || captured || next === HOME) {
      g.dice = 0;
    } else {
      ludoNext(g);
    }
    ludoEmit(code, g);
  }
  function ludoLeave(code, socket, reason) {
    const g = ludo.get(code);
    if (!g || g.result) return;
    const s = seat(g, socket);
    if (s < 0 || g.players[s].gone) return;
    g.players[s].gone = true;
    g.tokens[g.players[s].color] = [-1, -1, -1, -1];
    g.lastEvent = { type: 'left', seat: s, reason };
    g.ply++;
    ludoAlone(code, g);
    if (g.result) return;
    if (g.turn === s) ludoNext(g);
    ludoEmit(code, g);
  }

  // ---------- Racing ----------
  function raceState(code, g) {
    return {
      roomCode: code,
      gameId: g.id,
      length: RACE_LENGTH,
      startsInMs: Math.max(0, g.startAt - Date.now()),
      players: g.players.map((p) => ({
        id: p.id,
        name: p.name,
        uid: p.uid,
        color: p.color,
        progress: p.progress,
        gone: p.gone,
      })),
      result: g.result,
    };
  }
  const raceEmit = (code, g) => io.to(code).emit('raceState', raceState(code, g));
  function raceStart(code, players) {
    code = String(code);
    if (!Array.isArray(players) || players.length < 2 || players.length > 4)
      return false;
    race.set(code, {
      id: randomUUID(),
      startAt: Date.now() + 4000,
      players: players.map((p, i) => ({
        ...pick(p, i),
        progress: 0,
        lastTap: 0,
      })),
      result: null,
    });
    return true;
  }
  function raceFinish(code, g, winnerSeat, reason) {
    if (g.result) return;
    const order = g.players
      .map((p, i) => ({ i, progress: p.progress }))
      .sort((a, b) => b.progress - a.progress)
      .map((x) => x.i);
    g.result = {
      winner: winnerSeat,
      uid: g.players[winnerSeat].uid,
      order,
      reason,
    };
    raceEmit(code, g);
    keep(race, code, g);
  }
  function raceTap(code, g, socket) {
    if (g.result || Date.now() < g.startAt) return;
    const s = seat(g, socket);
    if (s < 0) return;
    const p = g.players[s];
    const now = Date.now();
    if (p.gone || now - p.lastTap < RACE_TAP_GAP_MS) return;
    p.lastTap = now;
    p.progress++;
    if (p.progress >= RACE_LENGTH) return raceFinish(code, g, s, 'finish');
    raceEmit(code, g);
  }
  function raceLeave(code, socket, reason) {
    const g = race.get(code);
    if (!g || g.result) return;
    const s = seat(g, socket);
    if (s < 0 || g.players[s].gone) return;
    g.players[s].gone = true;
    const alive = g.players.filter((p) => !p.gone);
    if (alive.length === 1) return raceFinish(code, g, g.players.indexOf(alive[0]), 'last-player');
    raceEmit(code, g);
  }

  // ---------- wiring ----------
  function start(type, code, players) {
    if (type === 'Ludo') return ludoStart(code, players);
    if (type === 'Racing') return raceStart(code, players);
    return true;
  }
  function attach(socket) {
    socket.on('ludoSync', (d = {}) => {
      const code = String(d.roomCode || '');
      const g = ludo.get(code);
      if (!g) return;
      const s = seat(g, socket);
      if (s < 0) return;
      g.players[s].id = socket.id;
      socket.join(code);
      socket.emit('ludoState', ludoState(code, g));
    });
    socket.on('ludoRoll', (d = {}) => {
      const code = String(d.roomCode || '');
      const g = ludo.get(code);
      if (g) ludoRoll(code, g, socket);
    });
    socket.on('ludoMove', (d = {}) => {
      const code = String(d.roomCode || '');
      const g = ludo.get(code);
      if (g) ludoMove(code, g, socket, d.token);
    });
    socket.on('ludoLeave', (d = {}) => ludoLeave(String(d.roomCode || ''), socket, 'left'));
    socket.on('raceSync', (d = {}) => {
      const code = String(d.roomCode || '');
      const g = race.get(code);
      if (!g) return;
      const s = seat(g, socket);
      if (s < 0) return;
      g.players[s].id = socket.id;
      socket.join(code);
      socket.emit('raceState', raceState(code, g));
    });
    socket.on('raceTap', (d = {}) => {
      const code = String(d.roomCode || '');
      const g = race.get(code);
      if (g) raceTap(code, g, socket);
    });
    socket.on('raceLeave', (d = {}) => raceLeave(String(d.roomCode || ''), socket, 'left'));
  }
  function leave(code, socket) {
    code = String(code);
    ludoLeave(code, socket, 'left');
    raceLeave(code, socket, 'left');
  }
  function disconnect(socket) {
    for (const [code, g] of ludo) {
      if (g.result) continue;
      const s = seat(g, socket);
      if (s < 0) continue;
      const oldId = socket.id;
      const t = setTimeout(() => {
        if (!g.result && g.players[s].id === oldId) ludoLeave(code, { id: oldId, identity: null }, 'disconnected');
      }, 60000);
      t.unref?.();
    }
    for (const [code, g] of race) {
      if (g.result) continue;
      const s = seat(g, socket);
      if (s < 0) continue;
      const oldId = socket.id;
      const t = setTimeout(() => {
        if (!g.result && g.players[s].id === oldId) raceLeave(code, { id: oldId, identity: null }, 'disconnected');
      }, 60000);
      t.unref?.();
    }
  }
  return { start, attach, leave, disconnect, _ludo: ludo, _race: race };
};
