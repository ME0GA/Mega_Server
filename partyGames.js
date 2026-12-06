'use strict';
// Server-authoritative Ludo, Racing (tap race), Domino, Jackaroo, Tarneeb, Backgammon and 8 Ball Pool for Kivoo rooms.
const { randomUUID, randomInt } = require('crypto');
const poolPhysics = require('./poolPhysics');
const STARTS = [0, 13, 26, 39];
const SAFE = new Set([0, 8, 13, 21, 26, 34, 39, 47]);
const HOME = 56;
const RACE_LENGTH = 80;
const RACE_TAP_GAP_MS = 70;
const KEEP_MS = 48 * 60 * 60 * 1000;

module.exports = function createPartyGames(io) {
  const ludo = new Map();
  const race = new Map();
  const domino = new Map();
  const jackaroo = new Map();
  const tarneeb = new Map();
  const backgammon = new Map();
  const pool = new Map();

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

  // ---------- Domino ----------
  // Classic block dominoes, double-six set, 2-4 players, 7 tiles each.
  // The boneyard (2p: 14, 3p: 7) is out of play — no drawing. The server
  // auto-plays the highest double (else the highest-pip tile) at start so
  // the game can never stall on a disconnected opening-tile holder.
  // Hands are private: state is built per player and emitted to each
  // player's socket id individually, never broadcast with all hands.
  const DOMINO_HAND = 7;
  function dominoTiles() {
    const tiles = [];
    for (let a = 0; a <= 6; a++)
      for (let b = a; b <= 6; b++) tiles.push([a, b]);
    return tiles;
  }
  function dominoShuffle(tiles) {
    for (let i = tiles.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [tiles[i], tiles[j]] = [tiles[j], tiles[i]];
    }
    return tiles;
  }
  function dominoPips(hand) {
    return hand.reduce((s, t) => s + t[0] + t[1], 0);
  }
  function dominoFits(tile, end) {
    return tile[0] === end || tile[1] === end;
  }
  function dominoLegal(g, s) {
    if (g.result || s !== g.turn) return [];
    const out = [];
    g.hands[s].forEach((t, i) => {
      if (dominoFits(t, g.board.left) || dominoFits(t, g.board.right))
        out.push(i);
    });
    return out;
  }
  function dominoStateFor(code, g, s) {
    return {
      roomCode: code,
      gameId: g.id,
      players: g.players.map((p, i) => ({
        id: p.id,
        name: p.name,
        uid: p.uid,
        color: p.color,
        gone: p.gone,
        tiles: g.hands[i].length,
        hand: i === s ? g.hands[i].map((t) => [t[0], t[1]]) : undefined,
      })),
      board: {
        tiles: g.board.tiles.map((t) => [t[0], t[1]]),
        left: g.board.left,
        right: g.board.right,
      },
      turn: g.turn,
      passes: g.passes,
      legal: dominoLegal(g, s),
      result: g.result,
      lastEvent: g.lastEvent,
    };
  }
  const dominoEmit = (code, g) => {
    g.players.forEach((p, i) => {
      io.to(p.id).emit('dominoState', dominoStateFor(code, g, i));
    });
  };
  const dominoErr = (socket, code) =>
    socket.emit('dominoError', { message: code });
  function dominoNext(g) {
    for (let k = 1; k <= g.players.length; k++) {
      const i = (g.turn + k) % g.players.length;
      if (!g.players[i].gone) {
        g.turn = i;
        return;
      }
    }
  }
  function dominoFinish(code, g, result) {
    if (g.result) return;
    g.result = result;
    dominoEmit(code, g);
    keep(domino, code, g);
  }
  function dominoStart(code, players) {
    code = String(code);
    if (!Array.isArray(players) || players.length < 2 || players.length > 4)
      return false;
    const deck = dominoShuffle(dominoTiles());
    const hands = players.map((_, i) =>
      deck.slice(i * DOMINO_HAND, (i + 1) * DOMINO_HAND)
    );
    let bestSeat = -1;
    let bestTile = null;
    let bestKey = -1;
    hands.forEach((hand, s) => {
      hand.forEach((t) => {
        // Any double beats any non-double; otherwise highest pip sum.
        const key = t[0] === t[1] ? 100 + t[0] : t[0] + t[1];
        if (key > bestKey) {
          bestKey = key;
          bestSeat = s;
          bestTile = t;
        }
      });
    });
    const g = {
      id: randomUUID(),
      players: players.map((p, i) => pick(p, i)),
      hands,
      board: {
        tiles: [[bestTile[0], bestTile[1]]],
        left: bestTile[0],
        right: bestTile[1],
      },
      turn: (bestSeat + 1) % players.length,
      passes: 0,
      result: null,
      lastEvent: {
        type: 'start',
        seat: bestSeat,
        tile: [bestTile[0], bestTile[1]],
      },
    };
    const hi = g.hands[bestSeat].findIndex(
      (t) => t[0] === bestTile[0] && t[1] === bestTile[1]
    );
    if (hi >= 0) g.hands[bestSeat].splice(hi, 1);
    domino.set(code, g);
    return true;
  }
  function dominoPlay(code, g, socket, tile, end) {
    if (g.result) return;
    const s = seat(g, socket);
    if (s < 0 || s !== g.turn) return dominoErr(socket, 'not-your-turn');
    const t = Array.isArray(tile) ? [Number(tile[0]), Number(tile[1])] : null;
    if (
      !t ||
      t.some((v) => !Number.isInteger(v) || v < 0 || v > 6) ||
      (end !== 'left' && end !== 'right')
    )
      return dominoErr(socket, 'illegal-tile');
    const hi = g.hands[s].findIndex(
      (x) =>
        (x[0] === t[0] && x[1] === t[1]) || (x[0] === t[1] && x[1] === t[0])
    );
    if (hi < 0) return dominoErr(socket, 'illegal-tile');
    const held = g.hands[s][hi];
    const edge = end === 'left' ? g.board.left : g.board.right;
    if (!dominoFits(held, edge)) return dominoErr(socket, 'illegal-tile');
    // Orient the tile so the matching value touches the board.
    let placed;
    if (end === 'left') {
      placed = held[0] === edge ? [held[1], held[0]] : [held[0], held[1]];
      g.board.tiles.unshift(placed);
      g.board.left = placed[0];
    } else {
      placed = held[0] === edge ? [held[0], held[1]] : [held[1], held[0]];
      g.board.tiles.push(placed);
      g.board.right = placed[1];
    }
    g.hands[s].splice(hi, 1);
    g.passes = 0;
    const me = g.players[s];
    g.lastEvent = { type: 'play', seat: s, tile: [placed[0], placed[1]], end };
    if (g.hands[s].length === 0)
      return dominoFinish(code, g, {
        winner: s,
        uid: me.uid,
        reason: 'empty-hand',
      });
    dominoNext(g);
    dominoEmit(code, g);
  }
  function dominoPass(code, g, socket) {
    if (g.result) return;
    const s = seat(g, socket);
    if (s < 0 || s !== g.turn) return dominoErr(socket, 'not-your-turn');
    if (dominoLegal(g, s).length) return dominoErr(socket, 'pass-with-move');
    g.passes++;
    g.lastEvent = { type: 'pass', seat: s };
    const alive = g.players.filter((p) => !p.gone);
    if (g.passes >= alive.length) {
      // Blocked: fewest pips in hand wins; ties go to the lowest seat.
      let winner = -1;
      let fewest = Infinity;
      g.players.forEach((p, i) => {
        if (p.gone) return;
        const pips = dominoPips(g.hands[i]);
        if (pips < fewest) {
          fewest = pips;
          winner = i;
        }
      });
      return dominoFinish(code, g, {
        winner,
        uid: g.players[winner].uid,
        reason: 'blocked',
      });
    }
    dominoNext(g);
    dominoEmit(code, g);
  }
  function dominoLeave(code, socket, reason) {
    const g = domino.get(code);
    if (!g || g.result) return;
    const s = seat(g, socket);
    if (s < 0 || g.players[s].gone) return;
    g.players[s].gone = true;
    g.lastEvent = { type: 'left', seat: s, reason };
    const alive = g.players.filter((p) => !p.gone);
    if (alive.length === 1)
      return dominoFinish(code, g, {
        winner: g.players.indexOf(alive[0]),
        uid: alive[0].uid,
        reason: 'last-player',
      });
    if (g.turn === s) dominoNext(g);
    dominoEmit(code, g);
  }

  // ---------- Jackaroo ----------
  // Standard 4-player, 2-team Jackaroo (partners opposite: seats 0&2 vs
  // 1&3). Shared 52-cell ring, starts at 0/13/26/39, 5-cell home stretch
  // each, journey 56 (progress 0..50 ring, 51..55 home, 56 finished).
  // Deck 54 (52 + 2 jokers), 4 cards each, redeal on empty hand. The
  // server rolls the die (1-6) at the start of every turn; a 6 or 1 may
  // bring a marble out of base and the card is still played. A=1/11,
  // J swaps track marbles, Q=12, K=13 or bring out, Joker=15 or bring
  // out. Landing on an opponent on the ring kills (never on safe start
  // cells, never in the home stretch); bringing a marble out kills
  // opponents on the start cell, the one exception to safe starts.
  // Hands are private: state is built per player and emitted to each
  // player's socket id individually, never broadcast with all hands.
  const JACKAROO_HAND = 4;
  const JACKAROO_STARTS = [0, 13, 26, 39];
  const JACKAROO_SAFE = new Set([0, 13, 26, 39]);
  function jackarooDeck() {
    const deck = [];
    const ranks = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
    for (const s of ['S', 'H', 'D', 'C'])
      for (const r of ranks) deck.push(r + s);
    deck.push('Joker1', 'Joker2');
    return deck;
  }
  function jackarooRank(card) {
    if (card === 'Joker1' || card === 'Joker2') return 'Joker';
    return String(card).slice(0, -1);
  }
  function jackarooCardSteps(rank) {
    if (rank === 'Q') return 12;
    if (rank === 'K') return 13;
    if (rank === 'Joker') return 15;
    const n = Number(rank);
    return Number.isInteger(n) && n >= 2 && n <= 10 ? n : 0;
  }
  // Ring cell for a marble, or -1 when it is in base, home or finished.
  function jackarooAbs(seat, progress) {
    if (progress < 0 || progress > 50) return -1;
    return (JACKAROO_STARTS[seat] + progress) % 52;
  }
  function jackarooCounts(marbles) {
    let base = 0, home = 0, finished = 0;
    for (const p of marbles) {
      if (p === -1) base++;
      else if (p >= 51 && p <= 55) home++;
      else if (p === 56) finished++;
    }
    return { base, home, finished };
  }
  function jackarooAllHome(marbles) {
    return marbles.every((p) => p === 56);
  }
  function jackarooIsOpponent(seat, other) {
    return seat % 2 !== other % 2;
  }
  function jackarooStartBlocked(g, s) {
    const start = JACKAROO_STARTS[s];
    for (let k = 0; k < 4; k++)
      if (jackarooAbs(s, g.marbles[s][k]) === start) return true;
    return false;
  }
  function jackarooCanBringOut(g, s) {
    if (g.die !== 1 && g.die !== 6) return false;
    if (!g.marbles[s].includes(-1)) return false;
    return !jackarooStartBlocked(g, s);
  }
  // Bring one marble out of base onto the start cell. Kills opponents
  // standing on the start cell; a marble of my own on the start blocks
  // the exit entirely. marbleIndex < 0 brings out the first base marble.
  function jackarooBringOut(g, s, marbleIndex) {
    const marbles = g.marbles[s];
    const i = marbleIndex >= 0 ? marbleIndex : marbles.indexOf(-1);
    if (i < 0 || marbles[i] !== -1) return 0;
    if (jackarooStartBlocked(g, s)) return 0;
    marbles[i] = 0;
    const start = JACKAROO_STARTS[s];
    let killed = 0;
    for (let o = 0; o < 4; o++) {
      if (!jackarooIsOpponent(s, o)) continue;
      for (let k = 0; k < 4; k++) {
        if (jackarooAbs(o, g.marbles[o][k]) === start) {
          g.marbles[o][k] = -1;
          killed++;
        }
      }
    }
    return killed;
  }
  // One legal play. `card` is the index into the player's hand; `kind`
  // is 'move' | 'bringOut' | 'swap'. `dieBringOut` means the die (6/1)
  // brings a marble out first, then the card action runs.
  function jackarooAction(card, kind, fields) {
    return {
      card,
      kind,
      marble: fields.marble ?? -1,
      steps: fields.steps ?? 0,
      aceChoice: fields.aceChoice ?? 0,
      targetSeat: fields.targetSeat ?? -1,
      targetMarble: fields.targetMarble ?? -1,
      dieBringOut: fields.dieBringOut === true,
    };
  }
  function jackarooLegal(g, s) {
    if (g.result || s !== g.turn || !g.die) return [];
    const out = [];
    const marbles = g.marbles[s];
    const dieOut = jackarooCanBringOut(g, s);
    const startFree = !jackarooStartBlocked(g, s);
    const hasBase = marbles.includes(-1);
    g.hands[s].forEach((card, ci) => {
      const rank = jackarooRank(card);
      if (rank === 'J') {
        // Swap one of my track marbles with any opponent track marble
        // (neither in base nor in the home stretch).
        for (let m = 0; m < 4; m++) {
          const p = marbles[m];
          if (p < 0 || p > 50) continue;
          const myAbs = jackarooAbs(s, p);
          for (let o = 0; o < 4; o++) {
            if (!jackarooIsOpponent(s, o)) continue;
            for (let k = 0; k < 4; k++) {
              const q = g.marbles[o][k];
              if (q < 0 || q > 50) continue;
              const oppAbs = jackarooAbs(o, q);
              // The cell just before a start is the home-entry gap: it
              // has no progress value, so a swap landing there is illegal.
              if ((oppAbs - JACKAROO_STARTS[s] + 52) % 52 === 51) continue;
              if ((myAbs - JACKAROO_STARTS[o] + 52) % 52 === 51) continue;
              out.push(jackarooAction(ci, 'swap', { marble: m, targetSeat: o, targetMarble: k }));
              if (dieOut)
                out.push(jackarooAction(ci, 'swap', { marble: m, targetSeat: o, targetMarble: k, dieBringOut: true }));
            }
          }
        }
        return;
      }
      const stepsList = rank === 'A' ? [1, 11] : [jackarooCardSteps(rank)];
      for (const steps of stepsList) {
        if (!steps) continue;
        for (let m = 0; m < 4; m++) {
          const p = marbles[m];
          if (p >= 0 && p <= 55 && p + steps <= 56) {
            out.push(jackarooAction(ci, 'move', { marble: m, steps, aceChoice: rank === 'A' ? steps : 0 }));
            if (dieOut)
              out.push(jackarooAction(ci, 'move', { marble: m, steps, aceChoice: rank === 'A' ? steps : 0, dieBringOut: true }));
          } else if (p === -1 && dieOut) {
            // A base marble moves only via the die bring-out, then the card.
            out.push(jackarooAction(ci, 'move', { marble: m, steps, aceChoice: rank === 'A' ? steps : 0, dieBringOut: true }));
          }
        }
      }
      // Bring a marble out as the card's own effect (K / Joker), or spend
      // any card on the die bring-out when the exit is open. Either way
      // exactly one marble comes out and the card is consumed.
      if (hasBase && startFree && ((rank === 'K' || rank === 'Joker') || dieOut))
        out.push(jackarooAction(ci, 'bringOut', {}));
    });
    return out;
  }
  function jackarooNormalizeAction(a) {
    a = a && typeof a === 'object' ? a : {};
    const kind = a.kind === 'move' || a.kind === 'swap' || a.kind === 'bringOut' ? a.kind : '';
    return jackarooAction(-1, kind, {
      marble: Number.isInteger(a.marble) ? a.marble : -1,
      steps: Number.isInteger(a.steps) ? a.steps : 0,
      aceChoice: a.aceChoice === 1 || a.aceChoice === 11 ? a.aceChoice : 0,
      targetSeat: Number.isInteger(a.targetSeat) ? a.targetSeat : -1,
      targetMarble: Number.isInteger(a.targetMarble) ? a.targetMarble : -1,
      dieBringOut: a.dieBringOut === true,
    });
  }
  function jackarooSameAction(a, b) {
    return a.kind === b.kind && a.marble === b.marble && a.steps === b.steps &&
      a.aceChoice === b.aceChoice && a.targetSeat === b.targetSeat &&
      a.targetMarble === b.targetMarble && a.dieBringOut === b.dieBringOut;
  }
  // Applies a legal action to a copy of nothing: mutates g.marbles in
  // place (the caller already validated the action). Returns kills.
  function jackarooApply(g, s, a) {
    let killed = 0;
    if (a.dieBringOut) {
      const baseMarble = g.marbles[s][a.marble] === -1 ? a.marble : -1;
      killed += jackarooBringOut(g, s, baseMarble);
    }
    if (a.kind === 'bringOut') {
      killed += jackarooBringOut(g, s, -1);
    } else if (a.kind === 'move') {
      let p = g.marbles[s][a.marble];
      if (p === -1) p = 0; // just brought out by the die
      const next = p + a.steps;
      g.marbles[s][a.marble] = next;
      if (next <= 50) {
        const abs = jackarooAbs(s, next);
        if (!JACKAROO_SAFE.has(abs)) {
          for (let o = 0; o < 4; o++) {
            if (!jackarooIsOpponent(s, o)) continue;
            for (let k = 0; k < 4; k++) {
              if (jackarooAbs(o, g.marbles[o][k]) === abs) {
                g.marbles[o][k] = -1;
                killed++;
              }
            }
          }
        }
      }
    } else if (a.kind === 'swap') {
      const myAbs = jackarooAbs(s, g.marbles[s][a.marble]);
      const oppAbs = jackarooAbs(a.targetSeat, g.marbles[a.targetSeat][a.targetMarble]);
      g.marbles[s][a.marble] = (oppAbs - JACKAROO_STARTS[s] + 52) % 52;
      g.marbles[a.targetSeat][a.targetMarble] = (myAbs - JACKAROO_STARTS[a.targetSeat] + 52) % 52;
    }
    return killed;
  }
  function jackarooDraw(g, n) {
    const out = [];
    for (let i = 0; i < n; i++) {
      if (!g.deck.length) {
        if (!g.discard.length) break;
        g.deck = dominoShuffle(g.discard.splice(0));
        g.discard = [];
      }
      out.push(g.deck.pop());
    }
    return out;
  }
  function jackarooRefill(g, s) {
    if (g.hands[s].length === 0) g.hands[s] = jackarooDraw(g, JACKAROO_HAND);
  }
  function jackarooWinnerTeam(g) {
    for (let t = 0; t < 2; t++) {
      const seats = t === 0 ? [0, 2] : [1, 3];
      let alive = false;
      let allHome = true;
      for (const s of seats) {
        if (g.players[s].gone) continue;
        alive = true;
        if (!jackarooAllHome(g.marbles[s])) allHome = false;
      }
      if (alive && allHome) return t;
    }
    return -1;
  }
  function jackarooRoll(g) {
    g.die = 1 + randomInt(6);
  }
  function jackarooNext(g) {
    // Next player still in the game and not already all-home (a player
    // with all 4 marbles home auto-passes); roll a fresh die for them.
    for (let k = 1; k <= 4; k++) {
      const i = (g.turn + k) % 4;
      if (g.players[i].gone) continue;
      if (jackarooAllHome(g.marbles[i])) continue;
      g.turn = i;
      jackarooRoll(g);
      return;
    }
  }
  function jackarooStateFor(code, g, s) {
    const legalCards = [...new Set(jackarooLegal(g, s).map((a) => a.card))];
    return {
      roomCode: code,
      gameId: g.id,
      players: g.players.map((p, i) => {
        const c = jackarooCounts(g.marbles[i]);
        return {
          id: p.id,
          name: p.name,
          uid: p.uid,
          color: p.color,
          gone: p.gone,
          team: p.team,
          base: c.base,
          home: c.home,
          finished: c.finished,
          hand: i === s ? g.hands[i].slice() : undefined,
        };
      }),
      marbles: g.marbles.map((m) => m.slice()),
      die: g.die,
      turn: g.turn,
      legal: legalCards,
      result: g.result,
      lastEvent: g.lastEvent,
    };
  }
  const jackarooEmit = (code, g) => {
    g.players.forEach((p, i) => {
      io.to(p.id).emit('jackarooState', jackarooStateFor(code, g, i));
    });
  };
  const jackarooErr = (socket, code) =>
    socket.emit('jackarooError', { message: code });
  function jackarooFinish(code, g, result) {
    if (g.result) return;
    g.result = result;
    g.die = 0;
    jackarooEmit(code, g);
    keep(jackaroo, code, g);
  }
  function jackarooStart(code, players) {
    code = String(code);
    if (!Array.isArray(players) || players.length !== 4) return false;
    const deck = dominoShuffle(jackarooDeck());
    const hands = players.map((_, i) =>
      deck.slice(i * JACKAROO_HAND, (i + 1) * JACKAROO_HAND)
    );
    const g = {
      id: randomUUID(),
      players: players.map((p, i) => ({ ...pick(p, i), team: i % 2 })),
      marbles: [[-1, -1, -1, -1], [-1, -1, -1, -1], [-1, -1, -1, -1], [-1, -1, -1, -1]],
      hands,
      deck: deck.slice(4 * JACKAROO_HAND),
      discard: [],
      turn: 0,
      die: 0,
      result: null,
      ply: 0,
      lastEvent: { type: 'start', seat: 0 },
    };
    jackaroo.set(code, g);
    jackarooRoll(g);
    return true;
  }
  function jackarooPlay(code, g, socket, cardId, action) {
    if (g.result) return;
    const s = seat(g, socket);
    if (s < 0 || s !== g.turn) return jackarooErr(socket, 'not-your-turn');
    const want = jackarooNormalizeAction(action);
    const found = jackarooLegal(g, s).find((a) => jackarooSameAction(a, want));
    if (!found) return jackarooErr(socket, 'illegal-card');
    const card = g.hands[s][found.card];
    if (card !== cardId) return jackarooErr(socket, 'illegal-card');
    const killed = jackarooApply(g, s, found);
    const hi = g.hands[s].indexOf(card);
    if (hi >= 0) g.hands[s].splice(hi, 1);
    g.discard.push(card);
    g.ply++;
    g.lastEvent = { type: 'play', seat: s, card, kind: found.kind, killed };
    jackarooRefill(g, s);
    const winner = jackarooWinnerTeam(g);
    if (winner !== -1)
      return jackarooFinish(code, g, {
        winnerTeam: winner,
        winnerSeats: winner === 0 ? [0, 2] : [1, 3],
        reason: 'all-home',
      });
    jackarooNext(g);
    jackarooEmit(code, g);
    jackarooMaybeAutoPass(code, g);
  }
  function jackarooPass(code, g, socket) {
    if (g.result) return;
    const s = seat(g, socket);
    if (s < 0 || s !== g.turn) return jackarooErr(socket, 'not-your-turn');
    if (jackarooLegal(g, s).length) return jackarooErr(socket, 'pass-with-move');
    g.ply++;
    g.lastEvent = { type: 'pass', seat: s };
    jackarooNext(g);
    jackarooEmit(code, g);
    jackarooMaybeAutoPass(code, g);
  }
  // No legal move: the turn must not stall on a player with nothing to
  // do (same 1.5s backstop shape as Ludo's no-move advance). The ply
  // guard cancels it if a play lands first.
  function jackarooMaybeAutoPass(code, g) {
    if (g.result) return;
    if (jackarooLegal(g, g.turn).length) return;
    const ply = g.ply;
    const t = setTimeout(() => {
      if (g.result || g.ply !== ply) return;
      g.ply++;
      g.lastEvent = { type: 'pass', seat: g.turn };
      jackarooNext(g);
      jackarooEmit(code, g);
      jackarooMaybeAutoPass(code, g);
    }, 1500);
    t.unref?.();
  }
  function jackarooLeave(code, socket, reason) {
    const g = jackaroo.get(code);
    if (!g || g.result) return;
    const s = seat(g, socket);
    if (s < 0 || g.players[s].gone) return;
    g.players[s].gone = true;
    g.marbles[s] = [-2, -2, -2, -2];
    g.lastEvent = { type: 'left', seat: s, reason };
    g.ply++;
    const winner = jackarooWinnerTeam(g);
    if (winner !== -1)
      return jackarooFinish(code, g, {
        winnerTeam: winner,
        winnerSeats: winner === 0 ? [0, 2] : [1, 3],
        reason: 'all-home',
      });
    const aliveTeams = [0, 1].filter((t) => {
      const seats = t === 0 ? [0, 2] : [1, 3];
      return seats.some((i) => !g.players[i].gone);
    });
    if (aliveTeams.length === 1) {
      const w = aliveTeams[0];
      return jackarooFinish(code, g, {
        winnerTeam: w,
        winnerSeats: w === 0 ? [0, 2] : [1, 3],
        reason: 'last-player',
      });
    }
    if (g.turn === s) jackarooNext(g);
    jackarooEmit(code, g);
    jackarooMaybeAutoPass(code, g);
  }

  // ---------- Tarneeb ----------
  // Classic Tarneeb: 4 players, 2 teams (partners opposite: seats 0&2 vs
  // 1&3), 52-card deck, 13 cards each, A high. Bidding starts after the
  // dealer and goes clockwise, minimum 7, each bid strictly higher
  // (max 13); 3 passes in a row after a bid end the bidding, the highest
  // bidder picks the trump suit and leads the first trick. Players must
  // follow the led suit if they have it; highest trump wins the trick,
  // else highest card of the led suit. Bidding team takes >= bid tricks
  // -> +bid match points, else the other team scores +bid. First team to
  // 41 match points wins. A hand with no bid at all (4 passes) is
  // redealt by the next dealer. A player who leaves mid-hand forfeits it
  // for their team (other team +bid, or +7 with no bid); the next hand
  // only starts when all four seats are still filled, otherwise the
  // match ends 'last-player' at the next-hand boundary.
  // Hands are private: state is built per player and emitted to each
  // player's socket id individually, never broadcast with all hands.
  const TARNEED_MIN_BID = 7;
  const TARNEED_MAX_BID = 13;
  const TARNEED_TARGET = 41;
  const TARNEED_HAND_CARDS = 13;
  const TARNEED_NEXT_HAND_MS = 8000;
  const TARNEED_SUITS = ['spades', 'hearts', 'diamonds', 'clubs'];
  const TARNEED_SUIT_LETTERS = { spades: 'S', hearts: 'H', diamonds: 'D', clubs: 'C' };
  function tarneebDeck() {
    const deck = [];
    const ranks = ['A', 'K', 'Q', 'J', '10', '9', '8', '7', '6', '5', '4', '3', '2'];
    for (const s of ['S', 'H', 'D', 'C'])
      for (const r of ranks) deck.push(r + s);
    return deck;
  }
  function tarneebRank(card) {
    return String(card).slice(0, -1);
  }
  function tarneebSuit(card) {
    return String(card).slice(-1);
  }
  function tarneebRankValue(card) {
    const r = tarneebRank(card);
    if (r === 'A') return 14;
    if (r === 'K') return 13;
    if (r === 'Q') return 12;
    if (r === 'J') return 11;
    return Number(r);
  }
  function tarneebTrumpLetter(suit) {
    return TARNEED_SUIT_LETTERS[suit] || '';
  }
  // Index of the winning play in a complete trick: highest trump wins,
  // else highest card of the led suit.
  function tarneebTrickWinnerIndex(trick, trump) {
    const trumpLetter = tarneebTrumpLetter(trump);
    const led = tarneebSuit(trick[0].card);
    let best = 0;
    for (let i = 1; i < trick.length; i++) {
      const c = trick[i].card;
      const b = trick[best].card;
      const cSuit = tarneebSuit(c);
      const bSuit = tarneebSuit(b);
      const cTrump = cSuit === trumpLetter;
      const bTrump = bSuit === trumpLetter;
      if (cTrump && !bTrump) {
        best = i;
        continue;
      }
      if (!cTrump && bTrump) continue;
      if (cTrump && bTrump) {
        if (tarneebRankValue(c) > tarneebRankValue(b)) best = i;
        continue;
      }
      if (cSuit === led && bSuit !== led) {
        best = i;
        continue;
      }
      if (cSuit === led && bSuit === led && tarneebRankValue(c) > tarneebRankValue(b))
        best = i;
    }
    return best;
  }
  function tarneebTeamOf(seat) {
    return seat % 2;
  }
  // Winner when the match ends because seats are gone: the team with
  // more players still in; 1v1 falls back to the higher match score,
  // tie goes to team 0.
  function tarneebLastPlayerWinner(g) {
    const alive = (team) =>
      (team === 0 ? [0, 2] : [1, 3]).filter((i) => !g.players[i].gone).length;
    const a0 = alive(0);
    const a1 = alive(1);
    if (a0 !== a1) return a0 > a1 ? 0 : 1;
    if (g.scores[0] !== g.scores[1]) return g.scores[0] > g.scores[1] ? 0 : 1;
    return 0;
  }
  function tarneebStateFor(code, g, s) {
    return {
      roomCode: code,
      gameId: g.id,
      phase: g.phase,
      players: g.players.map((p, i) => ({
        id: p.id,
        name: p.name,
        uid: p.uid,
        color: p.color,
        gone: p.gone,
        team: p.team,
        tricks: g.trickWins[i],
        hand: i === s ? [...g.hands[i]] : undefined,
      })),
      dealer: g.dealer,
      turn: g.turn,
      currentBid: g.currentBid,
      currentBidder: g.currentBidder,
      trump: g.trump,
      currentTrick: g.currentTrick.map((t) => ({ seat: t.seat, card: t.card })),
      tricksTaken: [...g.tricksTaken],
      scores: [...g.scores],
      handResult: g.handResult,
      result: g.result,
      lastEvent: g.lastEvent,
      nextHandInMs: g.phase === 'hand-over' ? TARNEED_NEXT_HAND_MS : 0,
    };
  }
  const tarneebEmit = (code, g) => {
    g.players.forEach((p, i) => {
      io.to(p.id).emit('tarneebState', tarneebStateFor(code, g, i));
    });
  };
  const tarneebErr = (socket, code) =>
    socket.emit('tarneebError', { message: code, code });
  function tarneebClearTimer(g) {
    if (g.nextHandTimer) {
      clearTimeout(g.nextHandTimer);
      g.nextHandTimer = null;
    }
  }
  function tarneebFinish(code, g, result) {
    if (g.result) return;
    tarneebClearTimer(g);
    g.result = result;
    g.phase = 'match-over';
    g.nextHandInMs = 0;
    tarneebEmit(code, g);
    keep(tarneeb, code, g);
  }
  // Deal a fresh hand. [dealer] rotates each hand; bidding starts with
  // the player after the dealer.
  function tarneebDealHand(g, dealer) {
    const deck = dominoShuffle(tarneebDeck());
    g.hands = [0, 1, 2, 3].map((i) =>
      deck.slice(i * TARNEED_HAND_CARDS, (i + 1) * TARNEED_HAND_CARDS)
    );
    g.dealer = dealer;
    g.phase = 'bidding';
    g.turn = (dealer + 1) % 4;
    g.currentBid = 0;
    g.currentBidder = -1;
    g.passes = 0;
    g.trump = null;
    g.currentTrick = [];
    g.tricksTaken = [0, 0];
    g.trickWins = [0, 0, 0, 0];
    g.handResult = null;
    g.nextHandInMs = 0;
  }
  function tarneebStart(code, players) {
    code = String(code);
    if (!Array.isArray(players) || players.length !== 4) return false;
    const g = {
      id: randomUUID(),
      players: players.map((p, i) => ({ ...pick(p, i), team: i % 2 })),
      hands: [[], [], [], []],
      dealer: 0,
      phase: 'bidding',
      turn: 1,
      currentBid: 0,
      currentBidder: -1,
      passes: 0,
      trump: null,
      currentTrick: [],
      tricksTaken: [0, 0],
      trickWins: [0, 0, 0, 0],
      scores: [0, 0],
      handResult: null,
      result: null,
      lastEvent: { type: 'start', seat: 0 },
      nextHandInMs: 0,
      nextHandTimer: null,
    };
    tarneebDealHand(g, 0);
    g.lastEvent = { type: 'start', seat: 0 };
    tarneeb.set(code, g);
    return true;
  }
  function tarneebScheduleNextHand(code, g) {
    tarneebClearTimer(g);
    g.nextHandInMs = TARNEED_NEXT_HAND_MS;
    const t = setTimeout(() => {
      g.nextHandTimer = null;
      if (g.result || g.phase !== 'hand-over') return;
      // A hand needs all four seats: a gone player ends the match here.
      const anyGone = g.players.some((p) => p.gone);
      if (anyGone) {
        const w = tarneebLastPlayerWinner(g);
        return tarneebFinish(code, g, {
          winnerTeam: w,
          winnerSeats: w === 0 ? [0, 2] : [1, 3],
          reason: 'last-player',
        });
      }
      tarneebDealHand(g, (g.dealer + 1) % 4);
      g.lastEvent = { type: 'new-hand', seat: g.dealer };
      tarneebEmit(code, g);
    }, TARNEED_NEXT_HAND_MS);
    t.unref?.();
    g.nextHandTimer = t;
  }
  // Scores one finished hand. [forfeit] is {leftSeat} when a leave ended
  // the hand, else null for a normally played hand.
  function tarneebEndHand(code, g, forfeit) {
    const bidTeam = g.currentBidder >= 0 ? tarneebTeamOf(g.currentBidder) : -1;
    let scoredTeam;
    let points;
    if (forfeit) {
      scoredTeam = 1 - tarneebTeamOf(forfeit.leftSeat);
      points = bidTeam >= 0 ? g.currentBid : 7;
    } else {
      points = g.currentBid;
      scoredTeam =
        g.tricksTaken[bidTeam] >= g.currentBid ? bidTeam : 1 - bidTeam;
    }
    g.scores[scoredTeam] += points;
    g.handResult = {
      bidder: g.currentBidder,
      bid: g.currentBid,
      tricksTaken: [...g.tricksTaken],
      scoredTeam,
      points,
      forfeit: !!forfeit,
      leftSeat: forfeit ? forfeit.leftSeat : -1,
    };
    g.lastEvent = { type: 'hand-over', team: scoredTeam, points };
    if (g.scores[scoredTeam] >= TARNEED_TARGET) {
      return tarneebFinish(code, g, {
        winnerTeam: scoredTeam,
        winnerSeats: scoredTeam === 0 ? [0, 2] : [1, 3],
        reason: 'target-41',
      });
    }
    g.phase = 'hand-over';
    tarneebEmit(code, g);
    tarneebScheduleNextHand(code, g);
  }
  function tarneebBid(code, g, socket, bid, pass) {
    if (g.result || g.phase !== 'bidding')
      return tarneebErr(socket, 'illegal-bid');
    const s = seat(g, socket);
    if (s < 0 || s !== g.turn) return tarneebErr(socket, 'not-your-turn');
    if (pass === true) {
      g.passes++;
      g.lastEvent = { type: 'pass', seat: s };
      if (g.currentBidder < 0 && g.passes >= 4) {
        // Nobody bid at all: redeal by the next dealer.
        tarneebDealHand(g, (g.dealer + 1) % 4);
        g.lastEvent = { type: 'redeal', seat: g.dealer };
        return tarneebEmit(code, g);
      }
      if (g.currentBidder >= 0 && g.passes >= 3) {
        g.phase = 'trump-pick';
        g.turn = g.currentBidder;
        g.lastEvent = {
          type: 'bid-won',
          seat: g.currentBidder,
          bid: g.currentBid,
        };
        return tarneebEmit(code, g);
      }
      g.turn = (g.turn + 1) % 4;
      return tarneebEmit(code, g);
    }
    const b = Number(bid);
    if (
      !Number.isInteger(b) ||
      b < TARNEED_MIN_BID ||
      b > TARNEED_MAX_BID ||
      b <= g.currentBid
    )
      return tarneebErr(socket, 'illegal-bid');
    g.currentBid = b;
    g.currentBidder = s;
    g.passes = 0;
    g.lastEvent = { type: 'bid', seat: s, bid: b };
    g.turn = (g.turn + 1) % 4;
    tarneebEmit(code, g);
  }
  function tarneebTrump(code, g, socket, suit) {
    if (g.result || g.phase !== 'trump-pick')
      return tarneebErr(socket, 'illegal-trump');
    const s = seat(g, socket);
    if (s < 0 || s !== g.currentBidder)
      return tarneebErr(socket, 'not-your-turn');
    if (!TARNEED_SUITS.includes(suit))
      return tarneebErr(socket, 'illegal-trump');
    g.trump = suit;
    g.phase = 'playing';
    g.turn = g.currentBidder;
    g.lastEvent = { type: 'trump', seat: s, suit };
    tarneebEmit(code, g);
  }
  function tarneebPlay(code, g, socket, cardId) {
    if (g.result || g.phase !== 'playing')
      return tarneebErr(socket, 'not-your-turn');
    const s = seat(g, socket);
    if (s < 0 || s !== g.turn) return tarneebErr(socket, 'not-your-turn');
    const id = String(cardId || '');
    const hi = g.hands[s].indexOf(id);
    if (hi < 0) return tarneebErr(socket, 'illegal-card');
    if (g.currentTrick.length > 0) {
      const led = tarneebSuit(g.currentTrick[0].card);
      const hasLed = g.hands[s].some((c) => tarneebSuit(c) === led);
      if (hasLed && tarneebSuit(id) !== led)
        return tarneebErr(socket, 'must-follow-suit');
    }
    g.hands[s].splice(hi, 1);
    g.currentTrick.push({ seat: s, card: id });
    g.lastEvent = { type: 'play', seat: s, card: id };
    if (g.currentTrick.length === 4) {
      const wi = tarneebTrickWinnerIndex(g.currentTrick, g.trump);
      const winner = g.currentTrick[wi].seat;
      g.trickWins[winner]++;
      g.tricksTaken[tarneebTeamOf(winner)]++;
      g.lastEvent = {
        type: 'trick',
        seat: winner,
        cards: g.currentTrick.map((t) => t.card),
      };
      g.currentTrick = [];
      g.turn = winner;
      if (g.hands.every((h) => h.length === 0)) {
        return tarneebEndHand(code, g, null);
      }
      return tarneebEmit(code, g);
    }
    g.turn = (g.turn + 1) % 4;
    tarneebEmit(code, g);
  }
  function tarneebLeave(code, socket, reason) {
    const g = tarneeb.get(code);
    if (!g || g.result) return;
    const s = seat(g, socket);
    if (s < 0 || g.players[s].gone) return;
    g.players[s].gone = true;
    g.lastEvent = { type: 'left', seat: s, reason };
    const aliveTeams = [0, 1].filter((t) =>
      (t === 0 ? [0, 2] : [1, 3]).some((i) => !g.players[i].gone)
    );
    if (aliveTeams.length === 1) {
      const w = aliveTeams[0];
      return tarneebFinish(code, g, {
        winnerTeam: w,
        winnerSeats: w === 0 ? [0, 2] : [1, 3],
        reason: 'last-player',
      });
    }
    if (
      g.phase === 'bidding' ||
      g.phase === 'trump-pick' ||
      g.phase === 'playing'
    ) {
      return tarneebEndHand(code, g, { leftSeat: s });
    }
    // Between hands there is no hand to forfeit, but the next hand needs
    // four seats — the match cannot continue.
    if (g.phase === 'hand-over') {
      const w = tarneebLastPlayerWinner(g);
      return tarneebFinish(code, g, {
        winnerTeam: w,
        winnerSeats: w === 0 ? [0, 2] : [1, 3],
        reason: 'last-player',
      });
    }
    tarneebEmit(code, g);
  }

  // ---------- Backgammon ----------
  // Standard 2-player Backgammon, server-authoritative. Points are stored
  // 1..24 in [points] (index 0 = point 1). Seat 0 ("White") moves 24 -> 1
  // (decreasing index); seat 1 ("Black") moves 1 -> 24 (increasing
  // index). All checkers are public, so one [backgammonState] is
  // broadcast to the whole room. No Crawford rule in v1; a single game
  // per room (no multi-game match).
  function backgammonInitialPoints() {
    const pts = Array.from({ length: 24 }, () => ({ owner: null, count: 0 }));
    const put = (idx, owner, count) => {
      pts[idx] = { owner, count };
    };
    put(23, 0, 2);
    put(12, 0, 5);
    put(7, 0, 3);
    put(5, 0, 5);
    put(0, 1, 2);
    put(11, 1, 5);
    put(16, 1, 3);
    put(18, 1, 5);
    return pts;
  }
  // Die value needed to bear a checker off point [point] (1-based) exactly.
  const backgammonBearNeed = (seat, point) =>
    seat === 0 ? point : 25 - point;
  // Is every checker of [seat] in the home board (or already borne off)?
  function backgammonAllInHome(g, seat) {
    let home = 0;
    for (let i = 0; i < 24; i++) {
      const inHome = seat === 0 ? i < 6 : i >= 18;
      if (inHome && g.points[i].owner === seat) home += g.points[i].count;
    }
    return home + g.off[seat] === 15;
  }
  // The occupied point with the largest bear-off need (the "highest"
  // point): the largest point number for seat 0, the smallest for seat 1.
  function backgammonHighestPoint(g, seat) {
    let best = -1;
    let bestNeed = -1;
    for (let i = 0; i < 24; i++) {
      const p = g.points[i];
      if (!p.owner || p.owner !== seat || p.count === 0) continue;
      const need = backgammonBearNeed(seat, i + 1);
      if (need > bestNeed) {
        bestNeed = need;
        best = i + 1;
      }
    }
    return best;
  }
  // Every (from, to) move [seat] can make with one die value, ignoring
  // the must-use-both / higher-die rule. [from] is 'bar' or a point
  // number 1..24; [to] is a point number or 'off'.
  function backgammonMovesForDie(g, seat, die) {
    const out = [];
    const pts = g.points;
    if (g.bar[seat] > 0) {
      const entry = seat === 0 ? 25 - die : die;
      const t = pts[entry - 1];
      if (!t.owner || t.owner === seat || t.count < 2)
        out.push({ from: 'bar', to: entry, die });
      return out;
    }
    const homeAll = backgammonAllInHome(g, seat);
    const highest = homeAll ? backgammonHighestPoint(g, seat) : -1;
    for (let i = 0; i < 24; i++) {
      const p = pts[i];
      if (!p.owner || p.owner !== seat || p.count === 0) continue;
      const point = i + 1;
      const dest = seat === 0 ? i - die : i + die;
      if (dest >= 0 && dest < 24) {
        const t = pts[dest];
        if (!t.owner || t.owner === seat || t.count < 2)
          out.push({ from: point, to: dest + 1, die });
      } else if (homeAll) {
        const need = backgammonBearNeed(seat, point);
        if (need === die) out.push({ from: point, to: 'off', die });
        else if (point === highest && die > need)
          out.push({ from: point, to: 'off', die });
      }
    }
    return out;
  }
  // Raw moves for every distinct remaining die (no ordering rule).
  function backgammonRawMoves(g, seat) {
    const out = [];
    for (const d of [...new Set(g.remaining)])
      out.push(...backgammonMovesForDie(g, seat, d));
    return out;
  }
  function backgammonCloneBoard(g) {
    return {
      points: g.points.map((p) => ({ owner: p.owner, count: p.count })),
      bar: [...g.bar],
      off: [...g.off],
    };
  }
  // Apply [mv] to a board-shaped object ({points, bar, off}); returns
  // true when a blot was hit. Used on clones for look-ahead and on the
  // live game for real moves.
  function backgammonApplyMove(b, seat, mv) {
    if (mv.from === 'bar') b.bar[seat]--;
    else {
      const p = b.points[mv.from - 1];
      p.count--;
      if (p.count === 0) p.owner = null;
    }
    if (mv.to === 'off') {
      b.off[seat]++;
      return false;
    }
    const t = b.points[mv.to - 1];
    if (t.owner !== null && t.owner !== seat && t.count === 1) {
      t.owner = seat;
      t.count = 1;
      b.bar[1 - seat]++;
      return true;
    }
    t.owner = seat;
    t.count++;
    return false;
  }
  // Can [seat] play both dice (in either order) from this position?
  function backgammonCanUseBoth(g, seat, d1, d2) {
    for (const mv of backgammonMovesForDie(g, seat, d1)) {
      const clone = backgammonCloneBoard(g);
      backgammonApplyMove(clone, seat, mv);
      if (backgammonMovesForDie(clone, seat, d2).length) return true;
    }
    for (const mv of backgammonMovesForDie(g, seat, d2)) {
      const clone = backgammonCloneBoard(g);
      backgammonApplyMove(clone, seat, mv);
      if (backgammonMovesForDie(clone, seat, d1).length) return true;
    }
    return false;
  }
  // Legal moves honouring the ordering rules: both dice must be used when
  // legally possible (a first move must leave the other die playable);
  // when both cannot be used, only the higher die may be played.
  function backgammonLegalMoves(g, seat) {
    const rem = g.remaining;
    if (!rem.length) return [];
    const distinct = [...new Set(rem)];
    if (distinct.length === 1) return backgammonMovesForDie(g, seat, distinct[0]);
    const [d1, d2] = distinct;
    if (!backgammonCanUseBoth(g, seat, d1, d2)) {
      // Only one die can be played: it must be the higher one — unless
      // the higher die has no move at all, then the lower one plays.
      const hi = Math.max(d1, d2);
      const hiMoves = backgammonMovesForDie(g, seat, hi);
      if (hiMoves.length) return hiMoves;
      return backgammonMovesForDie(g, seat, Math.min(d1, d2));
    }
    const out = [];
    for (const d of distinct) {
      const other = d === d1 ? d2 : d1;
      for (const mv of backgammonMovesForDie(g, seat, d)) {
        const clone = backgammonCloneBoard(g);
        backgammonApplyMove(clone, seat, mv);
        if (backgammonMovesForDie(clone, seat, other).length) out.push(mv);
      }
    }
    return out;
  }
  function backgammonState(code, g) {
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
      points: g.points,
      bar: [...g.bar],
      off: [...g.off],
      turn: g.turn,
      dice: [...g.dice],
      remaining: [...g.remaining],
      phase: g.phase,
      cube: { value: g.cube.value, owner: g.cube.owner },
      doublePending: g.doublePending,
      hasRolled: g.hasRolled,
      result: g.result,
      lastEvent: g.lastEvent,
      ply: g.ply,
    };
  }
  const backgammonEmit = (code, g) =>
    io.to(code).emit('backgammonState', backgammonState(code, g));
  const backgammonErr = (socket, code) =>
    socket.emit('backgammonError', { message: code, code });
  function backgammonNext(g) {
    g.turn = 1 - g.turn;
    g.dice = [0, 0];
    g.remaining = [];
    g.hasRolled = false;
    g.doublePending = -1;
    g.ply++;
  }
  function backgammonFinish(code, g, winnerSeat, typeOverride) {
    if (g.result) return;
    const loser = 1 - winnerSeat;
    let type = typeOverride || 'single';
    let points = g.cube.value;
    if (!typeOverride && g.off[loser] === 0) {
      const inWinnerHome = g.points.some((p, i) => {
        const inHome = winnerSeat === 0 ? i < 6 : i >= 18;
        return inHome && p.owner === loser && p.count > 0;
      });
      if (g.bar[loser] > 0 || inWinnerHome) {
        type = 'backgammon';
        points = g.cube.value * 3;
      } else {
        type = 'gammon';
        points = g.cube.value * 2;
      }
    }
    g.result = {
      winner: winnerSeat,
      uid: g.players[winnerSeat].uid,
      points,
      type,
    };
    g.dice = [0, 0];
    g.remaining = [];
    backgammonEmit(code, g);
    keep(backgammon, code, g);
  }
  function backgammonStart(code, players) {
    code = String(code);
    if (!Array.isArray(players) || players.length !== 2) return false;
    const g = {
      id: randomUUID(),
      players: players.map((p, i) => pick(p, i)),
      points: backgammonInitialPoints(),
      bar: [0, 0],
      off: [0, 0],
      turn: 0,
      dice: [0, 0],
      remaining: [],
      phase: 'opening',
      cube: { value: 1, owner: -1 },
      doublePending: -1,
      hasRolled: false,
      result: null,
      ply: 0,
      lastEvent: null,
    };
    backgammon.set(code, g);
    backgammonOpeningRoll(code, g);
    return true;
  }
  // Opening: each player rolls one die; the higher starts and plays the
  // two rolled values as the first roll. Ties re-roll both dice.
  function backgammonOpeningRoll(code, g) {
    let a = 1 + randomInt(6);
    let b = 1 + randomInt(6);
    while (a === b) {
      a = 1 + randomInt(6);
      b = 1 + randomInt(6);
    }
    const starter = a > b ? 0 : 1;
    g.turn = starter;
    g.dice = [a, b];
    g.remaining = [a, b];
    g.hasRolled = true;
    g.phase = 'playing';
    g.lastEvent = { type: 'opening-roll', rolls: [a, b], seat: starter };
    g.ply++;
    backgammonEmit(code, g);
  }
  function backgammonRoll(code, g, socket) {
    if (g.result) return;
    const s = seat(g, socket);
    if (s < 0 || s !== g.turn) return backgammonErr(socket, 'not-your-turn');
    if (g.doublePending >= 0) return backgammonErr(socket, 'double-pending');
    if (g.hasRolled) return backgammonErr(socket, 'already-rolled');
    const d1 = 1 + randomInt(6);
    const d2 = 1 + randomInt(6);
    g.dice = [d1, d2];
    g.remaining = d1 === d2 ? [d1, d1, d1, d1] : [d1, d2];
    g.hasRolled = true;
    g.ply++;
    if (!backgammonLegalMoves(g, s).length) {
      g.lastEvent = { type: 'no-move', seat: s, roll: [d1, d2] };
      backgammonEmit(code, g);
      const ply = g.ply;
      const t = setTimeout(() => {
        if (g.result || g.ply !== ply) return;
        backgammonNext(g);
        backgammonEmit(code, g);
      }, 1200);
      t.unref?.();
      return;
    }
    g.lastEvent = { type: 'rolled', seat: s, roll: [d1, d2] };
    backgammonEmit(code, g);
  }
  const backgammonSameMove = (m, from, to) => {
    const fromOk =
      m.from === 'bar' ? from === 'bar' : Number(from) === m.from;
    const toOk = m.to === 'off' ? to === 'off' : Number(to) === m.to;
    return fromOk && toOk;
  };
  // No legal move left with the remaining dice: the turn passes after a
  // short beat so the client can show the no-move event.
  function backgammonMaybeAutoPass(code, g) {
    if (g.result || !g.remaining.length) return;
    if (backgammonLegalMoves(g, g.turn).length) return;
    g.lastEvent = { type: 'no-move', seat: g.turn };
    backgammonEmit(code, g);
    const ply = g.ply;
    const t = setTimeout(() => {
      if (g.result || g.ply !== ply) return;
      backgammonNext(g);
      backgammonEmit(code, g);
    }, 1200);
    t.unref?.();
  }
  function backgammonMove(code, g, socket, from, to) {
    if (g.result) return;
    const s = seat(g, socket);
    if (s < 0 || s !== g.turn) return backgammonErr(socket, 'not-your-turn');
    if (g.doublePending >= 0) return backgammonErr(socket, 'double-pending');
    if (!g.hasRolled || !g.remaining.length)
      return backgammonErr(socket, 'not-rolled');
    if (g.bar[s] > 0 && from !== 'bar')
      return backgammonErr(socket, 'must-enter-first');
    const legal = backgammonLegalMoves(g, s);
    const matches = legal.filter((m) => backgammonSameMove(m, from, to));
    if (!matches.length) {
      const raw = backgammonRawMoves(g, s).filter((m) =>
        backgammonSameMove(m, from, to)
      );
      if (raw.length) {
        const hi = Math.max(...g.remaining);
        if (
          raw.every((m) => m.die < hi) &&
          legal.some((m) => m.die === hi)
        )
          return backgammonErr(socket, 'must-use-higher-die');
      }
      return backgammonErr(socket, 'illegal-move');
    }
    // The same (from, to) can be made with more than one die when bearing
    // off with a larger die: spend the smallest die that works, so the
    // larger one stays available for another move.
    matches.sort((a, b) => a.die - b.die);
    const mv = matches[0];
    const captured = backgammonApplyMove(g, s, mv);
    g.remaining.splice(g.remaining.indexOf(mv.die), 1);
    g.ply++;
    g.lastEvent = {
      type: 'move',
      seat: s,
      from,
      to,
      die: mv.die,
      captured,
    };
    if (g.off[s] === 15) return backgammonFinish(code, g, s);
    if (!g.remaining.length) {
      backgammonNext(g);
      return backgammonEmit(code, g);
    }
    backgammonEmit(code, g);
    backgammonMaybeAutoPass(code, g);
  }
  function backgammonDouble(code, g, socket) {
    if (g.result) return;
    const s = seat(g, socket);
    if (s < 0 || s !== g.turn) return backgammonErr(socket, 'not-your-turn');
    if (g.doublePending >= 0) return backgammonErr(socket, 'double-pending');
    if (g.hasRolled) return backgammonErr(socket, 'no-double');
    if (g.cube.value >= 64) return backgammonErr(socket, 'no-double');
    if (g.cube.owner === s) return backgammonErr(socket, 'no-double');
    g.doublePending = s;
    g.ply++;
    g.lastEvent = { type: 'double-offered', seat: s, value: g.cube.value * 2 };
    backgammonEmit(code, g);
  }
  function backgammonDoubleResponse(code, g, socket, accept) {
    if (g.result) return;
    const s = seat(g, socket);
    if (g.doublePending < 0)
      return backgammonErr(socket, 'no-double-pending');
    if (s < 0 || s === g.doublePending)
      return backgammonErr(socket, 'not-your-turn');
    const offerer = g.doublePending;
    g.doublePending = -1;
    g.ply++;
    if (accept === true) {
      g.cube = { value: g.cube.value * 2, owner: s };
      g.lastEvent = { type: 'double-accepted', seat: s, value: g.cube.value };
      backgammonEmit(code, g);
    } else {
      // Declining loses at the CURRENT cube value (not the doubled one).
      g.lastEvent = { type: 'double-declined', seat: s };
      backgammonFinish(code, g, offerer, 'declined-double');
    }
  }
  function backgammonLeave(code, socket, reason) {
    const g = backgammon.get(code);
    if (!g || g.result) return;
    const s = seat(g, socket);
    if (s < 0 || g.players[s].gone) return;
    g.players[s].gone = true;
    g.lastEvent = { type: 'left', seat: s, reason };
    g.ply++;
    backgammonFinish(code, g, 1 - s, 'last-player');
  }

  // ---------- 8 Ball Pool ----------
  // Miniclip-style 8 Ball Pool, server-authoritative. The physics lives
  // in poolPhysics.js (same constants + sim + legality rules as the
  // client's lib/pool/pool_engine.dart, which is used for tests and the
  // aim guide only). The client sends ONLY the shot intent (angle,
  // power, spin); the server runs the full sim and broadcasts the
  // sampled trajectory, which the client plays back. All balls are
  // public, so one [poolState] is broadcast to the whole room. Single
  // game per room in v1 (no rematch).
  //
  // CALL-POCKET (server-adjudicated): the client sends `calledPocket`
  // (pocket index, lib/services/pool_online.dart) with each shot; the
  // server enforces it in poolAnalyzeShot — 8 in the wrong pocket =
  // LOSS ('wrong-pocket'), a ball pocketed with nothing in the called
  // pocket = foul ('wrong-pocket') when the "Call Pocket on All Shots"
  // variant is on. A missing call is NOT punished (old clients never
  // send one). The variant flag + venue travel on the game record:
  // `poolState` carries `callPocketAllShots` and `venueId`, set from
  // the room's `gameOptions` / `venueId` at start (server.js). Until
  // the client sends them at room creation, online play is 8-only
  // call-pocket with no venue.
  function poolState(code, g) {
    return {
      roomCode: code,
      gameId: g.id,
      // Ranked-venue context: '' when this room has no venue (casual
      // room games). The client uses it for PoolRings.recordMatch at
      // match end — no venue means no ring.
      venueId: g.venueId || '',
      // Event variant flag: true only when the room was created with
      // gameOptions.callPocketAllShots. The client also reads it to
      // show the call UI on every shot (not just on the 8).
      callPocketAllShots: !!g.callPocketAllShots,
      players: g.players.map((p) => ({
        id: p.id,
        name: p.name,
        uid: p.uid,
        color: p.color,
        gone: p.gone,
      })),
      balls: g.balls.map((b) => ({
        n: b.n,
        x: Math.round(b.x * 1000) / 1000,
        y: Math.round(b.y * 1000) / 1000,
        pocketed: !!b.pocketed,
      })),
      groups: { seat0: g.groups.seat0, seat1: g.groups.seat1 },
      turn: g.turn,
      phase: g.phase,
      ballInHandSeat: g.ballInHandSeat,
      trajectory: g.trajectory || [],
      shotEvents: g.shotEvents,
      result: g.result,
      lastEvent: g.lastEvent,
      ply: g.ply,
    };
  }
  const poolEmit = (code, g) =>
    io.to(code).emit('poolState', poolState(code, g));
  const poolErr = (socket, code) =>
    socket.emit('poolError', { message: code, code });
  function poolFinish(code, g, winnerSeat, reason) {
    if (g.result) return;
    g.result = {
      winner: winnerSeat,
      uid: g.players[winnerSeat].uid,
      reason,
    };
    g.phase = 'over';
    g.ballInHandSeat = -1;
    poolEmit(code, g);
    keep(pool, code, g);
  }
  function poolStart(code, players, options = {}) {
    code = String(code);
    if (!Array.isArray(players) || players.length !== 2) return false;
    const g = {
      id: randomUUID(),
      players: players.map((p, i) => pick(p, i)),
      balls: poolPhysics.poolRackedBalls(),
      groups: { seat0: null, seat1: null },
      // Venue + variant, from the room (server.js startGame). Both
      // default off: casual rooms have no venue and 8-only calls.
      venueId: (options && options.venueId) || '',
      callPocketAllShots: !!(options && options.callPocketAllShots),
      turn: 0,
      phase: 'break',
      ballInHandSeat: -1,
      trajectory: [],
      shotEvents: {},
      result: null,
      lastEvent: { type: 'started' },
      ply: 0,
    };
    pool.set(code, g);
    poolEmit(code, g);
    return true;
  }
  function poolShoot(code, g, socket, angle, power, spin, calledPocket) {
    if (g.result) return;
    const s = seat(g, socket);
    if (s < 0 || s !== g.turn) return poolErr(socket, 'not-your-turn');
    if (g.phase === 'ball-in-hand') return poolErr(socket, 'place-cue-first');
    const a = Number(angle);
    const p = Number(power);
    if (!Number.isFinite(a) || !Number.isFinite(p)) {
      return poolErr(socket, 'illegal-shot');
    }
    const sx = spin && Number.isFinite(Number(spin.x)) ? Number(spin.x) : 0;
    const sy = spin && Number.isFinite(Number(spin.y)) ? Number(spin.y) : 0;
    // The called pocket (index into POOL_POCKETS, 0-5). Anything else
    // is treated as "no call" — old clients never send one, and a
    // missing call is never punished (see poolAnalyzeShot).
    const cp = Number(calledPocket);
    const call = Number.isInteger(cp) && cp >= 0 && cp < 6 ? cp : null;
    const shooterGroup = g.groups['seat' + s];
    const shooterOnEight = poolPhysics.poolIsOnEight(shooterGroup, g.balls);
    const isBreak = g.phase === 'break';
    const sim = poolPhysics.poolSimulate(g.balls, {
      angle: a,
      power: p,
      spinX: sx,
      spinY: sy,
    });
    const out = poolPhysics.poolAnalyzeShot({
      shooterSeat: s,
      shooterGroup,
      isBreak,
      shooterOnEight,
      sim,
      calledPocket: call,
      // A call is required on the 8, or on every shot when the room's
      // "Call Pocket on All Shots" variant is on. Never on the break.
      callPocketRequired: (shooterOnEight || g.callPocketAllShots) && !isBreak,
    });
    // Apply the sim's final state (jumped balls stay down: pocketed).
    g.balls = sim.balls.map((b) => ({
      n: b.n,
      x: b.x,
      y: b.y,
      vx: 0,
      vy: 0,
      pocketed: !!b.pocketed || !!b.offTable,
      offTable: !!b.offTable,
    }));
    if (out.assignedGroup) {
      g.groups['seat' + s] = out.assignedGroup;
      g.groups['seat' + (1 - s)] =
        out.assignedGroup === 'solids' ? 'stripes' : 'solids';
    }
    g.shotEvents = {
      firstContact: sim.firstContact,
      pocketed: sim.pocketed,
      pocketedPockets: sim.pocketedPockets || [],
      eightPocketIndex: out.eightPocketIndex ?? null,
      calledPocket: call,
      jumped: sim.jumped,
      foul: out.foul,
      foulReason: out.foulReason,
    };
    g.trajectory = sim.trajectory;
    g.ply++;
    g.lastEvent = {
      type: 'shot',
      seat: s,
      pocketed: sim.pocketed,
      foul: out.foul,
      foulReason: out.foulReason,
    };
    if (out.shooterWins || out.shooterLoses) {
      const winner = out.shooterWins ? s : 1 - s;
      return poolFinish(code, g, winner, out.endReason);
    }
    if (out.foul) {
      // Foul: the opponent gets ball in hand anywhere on the table.
      g.turn = 1 - s;
      g.phase = 'ball-in-hand';
      g.ballInHandSeat = 1 - s;
    } else if (out.shooterContinues) {
      g.turn = s;
      g.phase = 'playing';
    } else {
      g.turn = 1 - s;
      g.phase = 'playing';
    }
    poolEmit(code, g);
  }
  function poolPlace(code, g, socket, x, y) {
    if (g.result) return;
    const s = seat(g, socket);
    if (s < 0 || s !== g.turn) return poolErr(socket, 'not-your-turn');
    if (g.phase !== 'ball-in-hand' || g.ballInHandSeat !== s) {
      return poolErr(socket, 'place-cue-first');
    }
    const px = Number(x);
    const py = Number(y);
    if (!Number.isFinite(px) || !Number.isFinite(py)) {
      return poolErr(socket, 'bad-placement');
    }
    if (!poolPhysics.poolPlacementValid(g.balls, px, py)) {
      return poolErr(socket, 'bad-placement');
    }
    const cue = g.balls.find((b) => b.n === 0);
    cue.x = px;
    cue.y = py;
    cue.vx = 0;
    cue.vy = 0;
    cue.pocketed = false;
    cue.offTable = false;
    g.phase = 'playing';
    g.ballInHandSeat = -1;
    g.trajectory = [];
    g.ply++;
    g.lastEvent = { type: 'placed', seat: s };
    poolEmit(code, g);
  }
  function poolLeave(code, socket, reason) {
    const g = pool.get(code);
    if (!g || g.result) return;
    const s = seat(g, socket);
    if (s < 0 || g.players[s].gone) return;
    g.players[s].gone = true;
    g.lastEvent = { type: 'left', seat: s, reason };
    g.ply++;
    poolFinish(code, g, 1 - s, 'last-player');
  }

  // ---------- wiring ----------
  function start(type, code, players, options = {}) {
    if (type === 'Ludo') return ludoStart(code, players);
    if (type === 'Racing') return raceStart(code, players);
    if (type === 'Domino') return dominoStart(code, players);
    if (type === 'Jackaroo') return jackarooStart(code, players);
    if (type === 'Tarneeb') return tarneebStart(code, players);
    if (type === 'Backgammon') return backgammonStart(code, players);
    if (type === '8 Ball Pool') return poolStart(code, players, options);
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
    socket.on('dominoSync', (d = {}) => {
      const code = String(d.roomCode || '');
      const g = domino.get(code);
      if (!g) return;
      const s = seat(g, socket);
      if (s < 0) return;
      g.players[s].id = socket.id;
      socket.join(code);
      socket.emit('dominoState', dominoStateFor(code, g, s));
    });
    socket.on('dominoPlay', (d = {}) => {
      const code = String(d.roomCode || '');
      const g = domino.get(code);
      if (g) dominoPlay(code, g, socket, d.tile, d.end);
    });
    socket.on('dominoPass', (d = {}) => {
      const code = String(d.roomCode || '');
      const g = domino.get(code);
      if (g) dominoPass(code, g, socket);
    });
    socket.on('dominoLeave', (d = {}) => dominoLeave(String(d.roomCode || ''), socket, 'left'));
    socket.on('jackarooSync', (d = {}) => {
      const code = String(d.roomCode || '');
      const g = jackaroo.get(code);
      if (!g) return;
      const s = seat(g, socket);
      if (s < 0) return;
      g.players[s].id = socket.id;
      socket.join(code);
      socket.emit('jackarooState', jackarooStateFor(code, g, s));
    });
    socket.on('jackarooPlay', (d = {}) => {
      const code = String(d.roomCode || '');
      const g = jackaroo.get(code);
      if (g) jackarooPlay(code, g, socket, d.cardId, d.action);
    });
    socket.on('jackarooPass', (d = {}) => {
      const code = String(d.roomCode || '');
      const g = jackaroo.get(code);
      if (g) jackarooPass(code, g, socket);
    });
    socket.on('jackarooLeave', (d = {}) => jackarooLeave(String(d.roomCode || ''), socket, 'left'));
    socket.on('tarneebSync', (d = {}) => {
      const code = String(d.roomCode || '');
      const g = tarneeb.get(code);
      if (!g) return;
      const s = seat(g, socket);
      if (s < 0) return;
      g.players[s].id = socket.id;
      socket.join(code);
      socket.emit('tarneebState', tarneebStateFor(code, g, s));
    });
    socket.on('tarneebBid', (d = {}) => {
      const code = String(d.roomCode || '');
      const g = tarneeb.get(code);
      if (g) tarneebBid(code, g, socket, d.bid, d.pass);
    });
    socket.on('tarneebTrump', (d = {}) => {
      const code = String(d.roomCode || '');
      const g = tarneeb.get(code);
      if (g) tarneebTrump(code, g, socket, d.suit);
    });
    socket.on('tarneebPlay', (d = {}) => {
      const code = String(d.roomCode || '');
      const g = tarneeb.get(code);
      if (g) tarneebPlay(code, g, socket, d.cardId);
    });
    socket.on('tarneebLeave', (d = {}) => tarneebLeave(String(d.roomCode || ''), socket, 'left'));
    socket.on('backgammonSync', (d = {}) => {
      const code = String(d.roomCode || '');
      const g = backgammon.get(code);
      if (!g) return;
      const s = seat(g, socket);
      if (s < 0) return;
      g.players[s].id = socket.id;
      socket.join(code);
      socket.emit('backgammonState', backgammonState(code, g));
    });
    socket.on('backgammonRoll', (d = {}) => {
      const code = String(d.roomCode || '');
      const g = backgammon.get(code);
      if (g) backgammonRoll(code, g, socket);
    });
    socket.on('backgammonMove', (d = {}) => {
      const code = String(d.roomCode || '');
      const g = backgammon.get(code);
      if (g) backgammonMove(code, g, socket, d.from, d.to);
    });
    socket.on('backgammonDouble', (d = {}) => {
      const code = String(d.roomCode || '');
      const g = backgammon.get(code);
      if (g) backgammonDouble(code, g, socket);
    });
    socket.on('backgammonDoubleResponse', (d = {}) => {
      const code = String(d.roomCode || '');
      const g = backgammon.get(code);
      if (g) backgammonDoubleResponse(code, g, socket, d.accept);
    });
    socket.on('backgammonLeave', (d = {}) => backgammonLeave(String(d.roomCode || ''), socket, 'left'));
    socket.on('poolSync', (d = {}) => {
      const code = String(d.roomCode || '');
      const g = pool.get(code);
      if (!g) return;
      const s = seat(g, socket);
      if (s < 0) return;
      g.players[s].id = socket.id;
      socket.join(code);
      socket.emit('poolState', poolState(code, g));
    });
    socket.on('poolShoot', (d = {}) => {
      const code = String(d.roomCode || '');
      const g = pool.get(code);
      if (g) poolShoot(code, g, socket, d.angle, d.power, d.spin, d.calledPocket);
    });
    socket.on('poolPlace', (d = {}) => {
      const code = String(d.roomCode || '');
      const g = pool.get(code);
      if (g) poolPlace(code, g, socket, d.x, d.y);
    });
    socket.on('poolLeave', (d = {}) => poolLeave(String(d.roomCode || ''), socket, 'left'));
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
    dominoLeave(code, socket, 'left');
    jackarooLeave(code, socket, 'left');
    tarneebLeave(code, socket, 'left');
    backgammonLeave(code, socket, 'left');
    poolLeave(code, socket, 'left');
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
    for (const [code, g] of domino) {
      if (g.result) continue;
      const s = seat(g, socket);
      if (s < 0) continue;
      const oldId = socket.id;
      const t = setTimeout(() => {
        if (!g.result && g.players[s].id === oldId) dominoLeave(code, { id: oldId, identity: null }, 'disconnected');
      }, 60000);
      t.unref?.();
    }
    for (const [code, g] of jackaroo) {
      if (g.result) continue;
      const s = seat(g, socket);
      if (s < 0) continue;
      const oldId = socket.id;
      const t = setTimeout(() => {
        if (!g.result && g.players[s].id === oldId) jackarooLeave(code, { id: oldId, identity: null }, 'disconnected');
      }, 60000);
      t.unref?.();
    }
    for (const [code, g] of tarneeb) {
      if (g.result) continue;
      const s = seat(g, socket);
      if (s < 0) continue;
      const oldId = socket.id;
      const t = setTimeout(() => {
        if (!g.result && g.players[s].id === oldId) tarneebLeave(code, { id: oldId, identity: null }, 'disconnected');
      }, 60000);
      t.unref?.();
    }
    for (const [code, g] of backgammon) {
      if (g.result) continue;
      const s = seat(g, socket);
      if (s < 0) continue;
      const oldId = socket.id;
      const t = setTimeout(() => {
        if (!g.result && g.players[s].id === oldId) backgammonLeave(code, { id: oldId, identity: null }, 'disconnected');
      }, 60000);
      t.unref?.();
    }
    for (const [code, g] of pool) {
      if (g.result) continue;
      const s = seat(g, socket);
      if (s < 0) continue;
      const oldId = socket.id;
      const t = setTimeout(() => {
        if (!g.result && g.players[s].id === oldId) poolLeave(code, { id: oldId, identity: null }, 'disconnected');
      }, 60000);
      t.unref?.();
    }
  }
  return { start, attach, leave, disconnect, _ludo: ludo, _race: race, _domino: domino, _jackaroo: jackaroo, _tarneeb: tarneeb, _backgammon: backgammon, _pool: pool };
};
