'use strict';
// Authoritative chess rules from chess.js 1.4.0, BSD-2-Clause (CHESS-LICENSE).
const { Chess } = require('./chessEngine');
const { randomUUID } = require('crypto');
module.exports = function createChessOnline(io) {
  const games = new Map();
  function color(g, socket) {
    return ['w','b'].find(c => g.players[c].id === socket.id ||
      (socket.identity && socket.identity.uid && g.players[c].uid === socket.identity.uid)) || '';
  }
  function state(code, g) {
    const legal = {};
    if (!g.result) for (const m of g.chess.moves({ verbose:true })) (legal[m.from] ||= []).push(m.to);
    return { roomCode:code, gameId:g.id, board:g.chess.board(), turn:g.chess.turn(),
      fen:g.chess.fen(), check:g.chess.isCheck(), legal, players:g.players,
      result:g.result, ply:g.chess.history().length, lastMove:g.lastMove };
  }
  function emit(code,g) { io.to(code).emit('chessState',state(code,g)); }
  function finish(code,g,result) {
    if(g.result) return;
    g.result=result; emit(code,g);
    const t=setTimeout(()=>{if(games.get(code)===g) games.delete(code);},48*60*60*1000);
    t.unref?.();
  }
  function start(code, players) {
    code=String(code);
    if (!Array.isArray(players) || players.length !== 2) return false;
    const pick=p=>({id:p.id,uid:p.uid||'',name:String(p.name||'Player').slice(0,60)});
    games.set(code,{id:randomUUID(),chess:new Chess(),players:{w:pick(players[0]),b:pick(players[1])},result:null,lastMove:null});
    return true;
  }
  function attach(socket) {
    socket.on('chessSync',(d={})=>{
      const code=String(d.roomCode||''),g=games.get(code); if(!g)return;
      const c=color(g,socket); if(!c)return;
      g.players[c].id=socket.id; socket.join(code); socket.emit('chessState',state(code,g));
    });
    socket.on('chessMove',(d={})=>{
      const code=String(d.roomCode||''),g=games.get(code); if(!g||g.result)return;
      const c=color(g,socket); if(!c||c!==g.chess.turn()||d.ply!==g.chess.history().length)return;
      try {
        const m=g.chess.move({from:d.from,to:d.to,promotion:['q','r','b','n'].includes(d.promotion)?d.promotion:'q'});
        if(!m)return; g.lastMove={from:m.from,to:m.to};
        if(g.chess.isCheckmate()) return finish(code,g,{winner:c,reason:'checkmate'});
        if(g.chess.isDraw()) return finish(code,g,{winner:'',reason:g.chess.isStalemate()?'stalemate':'draw'});
        emit(code,g);
      } catch (_) { socket.emit('chessState',state(code,g)); }
    });
    socket.on('chessResign',(d={})=>leave(String(d.roomCode||''),socket,'resign'));
    socket.on('connect_error',()=>{});
  }
  function leave(code,socket,reason='left') {
    code=String(code);const g=games.get(code);if(!g||g.result)return;
    const c=color(g,socket);if(c)finish(code,g,{winner:c==='w'?'b':'w',reason});
  }
  function disconnect(socket) {
    for(const [code,g] of games) {
      if(g.result)continue;const c=color(g,socket);if(!c)continue;
      const oldId=socket.id;
      const t=setTimeout(()=>{if(!g.result && g.players[c].id===oldId)finish(code,g,{winner:c==='w'?'b':'w',reason:'disconnected'});},60000);
      t.unref?.();
    }
  }
  return {start,attach,leave,disconnect};
};
