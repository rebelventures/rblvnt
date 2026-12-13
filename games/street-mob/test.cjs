// Run from the repository root: node games/street-mob/test.cjs
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const html=fs.readFileSync(path.join(__dirname,'index.html'),'utf8');
const js=html.split('<script>')[1].split('</script>')[0];
new Function(js);
const engine=js.split('// ENGINE_START')[1].split('// ENGINE_END')[0].split('\n').slice(1).join('\n');
const {Battle,LEVELS,MAX_BLUE,MAX_RED}=new Function(engine+'\nreturn {Battle,LEVELS,MAX_BLUE,MAX_RED}')();
for(let i=0;i<LEVELS.length;i++){
 for(const seed of [42,456]){
 const b=new Battle(i,seed);
 for(let f=0;f<2700&&b.status==='live';f++){b.aim=Math.sin(b.t*1.8)*6;if(b.charge>=100)b.blast();b.step(1/30);b.events.length=0;assert(b.blue.length<=MAX_BLUE);assert(b.red.length<=MAX_RED+1);assert(b.hp>=0&&b.hp<=100);assert(b.blue.every(u=>Number.isFinite(u.x)&&Number.isFinite(u.z)))}
 assert.equal(b.status,'won','sweeping policy must clear district '+i);
 assert(b.cloned>0);assert(b.broken>0);assert(b.blasts>0);assert(b.kills>=850);assert(b.peak>=1000);console.log('District',i+1,'seed',seed,'won; peak',b.peak,'health',b.hp);
 }
}
const loss=new Battle(0,42);for(let f=0;f<2700&&loss.status==='live';f++){loss.aim=6.3;loss.step(1/30);loss.events.length=0}assert.equal(loss.status,'lost');
const gate=new Battle(0,1);gate.red=[];gate.t=1;gate.fire=-100;gate.blue=[gate.unit(gate.gates[0].base+Math.sin(gate.t*gate.gates[0].speed)*gate.gates[0].amp,10.04)];gate.step(1/30);assert.equal(gate.blue.length,3);assert.equal(gate.cloned,2);gate.step(1/30);assert.equal(gate.blue.length,3);
console.log('All simulation tests passed.');
