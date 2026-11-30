const assert=require('node:assert/strict');
const events=[],io={to:()=>({emit:(e,d)=>events.push({e,d})})};
const game=require('./chessOnline')(io);
function socket(id){const h={};return {id,identity:{uid:id},h,on:(e,f)=>h[e]=f,emit:(e,d)=>events.push({e,d}),join:()=>{}};}
const a=socket('a'),b=socket('b'),x=socket('x');for(const s of [a,b,x])game.attach(s);
assert.equal(game.start('qa',[{id:'a',uid:'a'},{id:'b',uid:'b'}]),true);
const move=(s,from,to,ply)=>s.h.chessMove({roomCode:'qa',from,to,ply});
move(x,'e2','e4',0);assert.equal(events.length,0);
move(b,'e7','e5',0);assert.equal(events.length,0);
move(a,'e2','e5',0);assert.equal(events.at(-1).d.ply,0);
move(a,'f2','f3',0);move(b,'e7','e5',1);move(a,'g2','g4',2);move(b,'d8','h4',3);
assert.equal(events.at(-1).d.result.reason,'checkmate');assert.equal(events.at(-1).d.result.winner,'b');
move(a,'e2','e4',4);assert.equal(events.at(-1).d.ply,4);
assert.equal(game.start('one',[{id:'a'}]),false);
game.start('resign',[{id:'a',uid:'a'},{id:'b',uid:'b'}]);a.h.chessResign({roomCode:'resign'});assert.equal(events.at(-1).d.result.winner,'b');
console.log('PASS illegal/out-of-turn/outsider rejection, Fool\'s mate, game-over lock, two-player requirement, resignation');
