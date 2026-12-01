// Local voice connections require Unix sockets and POSIX ownership/permissions.
const test=process.platform==='win32'?require('node:test').skip:require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const os=require('node:os');const path=require('node:path');const net=require('node:net');const crypto=require('node:crypto');const Module=require('node:module');
const source=require('esbuild').buildSync({entryPoints:['electron/main/services/GlassVoiceService.ts'],bundle:true,platform:'node',format:'cjs',write:false}).outputFiles[0].text;
const loaded=new Module(__filename,module);loaded._compile(source,__filename);const {GlassVoiceService}=loaded.exports;
const until=async fn=>{for(let i=0;i<100;i++){if(fn())return;await new Promise(r=>setTimeout(r,10));}assert.fail('Fixture did not settle');};
async function fixture(t,respond){
 const dir=fs.mkdtempSync('/tmp/om-glass-');fs.chmodSync(dir,0o700);const token=crypto.randomBytes(32).toString('hex'),calls=[],mic=[],present=[];
 const server=net.createServer(socket=>{let body='';socket.on('error',()=>{});socket.on('data',async chunk=>{body+=chunk;if(!body.includes('\n'))return;const value=JSON.parse(body.split('\n')[0]);body='';assert.equal(value.token,token);calls.push(value.op);const reply=await respond?.(value);socket.end(JSON.stringify({ok:true,ready:true,accepted:true,microphone:false,active:true,state:'prepared',sessionId:value.sessionId,...reply})+'\n');});});
 await new Promise(r=>server.listen(path.join(dir,'bridge.sock'),r));fs.chmodSync(path.join(dir,'bridge.sock'),0o600);fs.writeFileSync(path.join(dir,'bridge.json'),JSON.stringify({version:1,pid:process.pid,token,socket:path.join(dir,'bridge.sock')}),{mode:0o600});
 const failures=[];const record=path.join(dir,'session.json');const service=new GlassVoiceService(async paused=>{mic.push(paused);},active=>present.push(active),message=>failures.push(message),record,dir);
 t.after(async()=>{await service.cancel();await new Promise(r=>server.close(r));fs.rmSync(dir,{recursive:true,force:true});});return{dir,calls,mic,present,service,record,failures};
}
test('held Glass message pauses input before one accepted submission and resumes after stop proof',async t=>{
 const f=await fixture(t);f.service.begin('capture',{x:500,y:900});await f.service.serial;
 assert.equal(await f.service.submit('capture','literal first message'),true);assert.deepEqual(f.mic,[true]);
 assert.equal(await f.service.submit('capture','duplicate'),false);assert.equal(f.calls.filter(x=>x==='submit').length,1);
 await f.service.cancel();assert.deepEqual(f.mic,[true,false]);assert.equal(fs.existsSync(f.record),false);
});
test('Glass gets the activation snapshot with speech even after the foreground page changes',async t=>{
 let submitted;const f=await fixture(t,req=>{if(req.op==='submit')submitted=req.text;});
 const initial={appName:'Safari',windowTitle:'Open ASR Leaderboard',bundleId:'com.apple.Safari',documentUrl:'https://huggingface.co/spaces/hf-audio/open_asr_leaderboard'};
 let foreground=initial,captures=0;
 f.service.captureContext=async()=>{captures++;return foreground;};
 f.service.begin('capture',{x:0,y:0});
 foreground={...initial,windowTitle:'Another tab',documentUrl:'https://example.org/other'};
 await f.service.serial;
 assert.deepEqual(await f.service.applicationContext('capture'),initial);
 assert.equal(await f.service.applicationContext('stale-capture'),undefined);
 assert.equal(await f.service.submit('capture','Walk me through the model architectures of the top ten open source ones here.'),true);
 assert.equal(captures,1);assert.match(submitted,/^Walk me through/);
 assert.match(submitted,/https:\/\/huggingface.co\/spaces\/hf-audio\/open_asr_leaderboard/);
 assert.doesNotMatch(submitted,/example.org|Another tab/);
 await f.service.cancel();assert.equal(await f.service.applicationContext('capture'),undefined);
});
test('context failure never prevents sending the spoken message',async t=>{
 let submitted;const f=await fixture(t,req=>{if(req.op==='submit')submitted=req.text;});
 f.service.captureContext=async()=>{throw Error('Accessibility unavailable');};
 f.service.begin('capture',{x:0,y:0});await f.service.serial;
 assert.equal(await f.service.submit('capture','speech without context'),true);
 assert.equal(submitted,'speech without context');assert.deepEqual(f.failures,[]);
});
test('cancelling during a slow context capture cannot submit its result',async t=>{
 const f=await fixture(t);let release;f.service.captureContext=()=>new Promise(r=>release=r);
 f.service.begin('capture',{x:0,y:0});await f.service.serial;
 const submitting=f.service.submit('capture','cancelled text');await f.service.cancel();
 release({appName:'Safari',windowTitle:'Old tab'});
 assert.equal(await submitting,false);assert.equal(f.calls.includes('submit'),false);
});
test('cancel during microphone handoff revokes the held message',async t=>{
 const f=await fixture(t);let release;const gate=new Promise(r=>release=r);f.service.microphone=async paused=>{f.mic.push(paused);if(paused)await gate;};
 f.service.begin('capture',{x:0,y:0});await f.service.serial;const submit=f.service.submit('capture','cancelled text');await until(()=>f.mic.includes(true));await f.service.cancel();release();assert.equal(await submit,false);assert.equal(f.calls.includes('submit'),false);
});
test('cancelled preparation never submits or leaves the orb active',async t=>{
 let release,received=false;const gate=new Promise(r=>release=r);const f=await fixture(t,async req=>{if(req.op==='prepare'){received=true;await gate;}});
 f.service.begin('capture',{x:0,y:0});await until(()=>received);const cancel=f.service.cancel();release();await cancel;assert.equal(f.service.session,null);assert.equal(f.present.includes(true),false);assert.equal(f.calls.includes('submit'),false);
});
test('restart reconciles the durable Glass owner before input may reopen',async t=>{
 const f=await fixture(t);f.service.begin('capture',{x:0,y:0});await f.service.serial;await f.service.submit('capture','message');clearInterval(f.service.timer);
 const next=new GlassVoiceService(async paused=>f.mic.push(paused),()=>{},()=>{},f.record,f.dir);await next.recover();assert.equal(next.session,null);assert.equal(f.mic.at(-1),false);assert.equal(fs.existsSync(f.record),false);
});
test('insecure bridge descriptor cannot authorize speech',async t=>{
 const f=await fixture(t);fs.chmodSync(path.join(f.dir,'bridge.json'),0o644);assert.equal(await f.service.probe(),false);assert.equal(f.calls.length,0);fs.chmodSync(path.join(f.dir,'bridge.json'),0o600);
});

for(const missing of ['directory','descriptor','socket'])test(`missing Glass ${missing} reports connection guidance without taking the microphone`,async t=>{
 const f=await fixture(t);const descriptor=path.join(f.dir,'bridge.json');
 if(missing==='directory')f.service.directory=path.join(f.dir,'not-running');
 if(missing==='descriptor')fs.unlinkSync(descriptor);
 if(missing==='socket')f.service.directory=path.join(f.dir,'no-socket');
 if(missing==='socket'){fs.mkdirSync(f.service.directory,{mode:0o700});const value=JSON.parse(fs.readFileSync(descriptor));value.socket=path.join(f.service.directory,'bridge.sock');fs.writeFileSync(path.join(f.service.directory,'bridge.json'),JSON.stringify(value),{mode:0o600});}
 assert.equal(await f.service.probe(),false);
 f.service.begin('capture',{x:0,y:0});await f.service.serial;
 assert.match(f.failures[0],/Glass voice is not connected/);assert.match(f.failures[0],/Settings → Voice/);
 assert.doesNotMatch(f.failures.join('\n'),/ENOENT|lstat|bridge\.json/);
 assert.deepEqual(f.mic,[]);assert.equal(f.service.session,null);assert.equal(fs.existsSync(f.record),false);assert.deepEqual(f.calls,[]);
});

test('a disappearing bridge is not proof that an active Glass microphone stopped',async t=>{
 const f=await fixture(t);f.service.begin('capture',{x:0,y:0});await f.service.serial;
 await f.service.submit('capture','message');clearInterval(f.service.timer);
 const descriptor=path.join(f.dir,'bridge.json'),saved=fs.readFileSync(descriptor);fs.unlinkSync(descriptor);
 try{await f.service.poll();assert.deepEqual(f.mic,[true]);assert.ok(f.service.session);assert.ok(fs.existsSync(f.record));assert.match(f.failures[0],/Glass voice is not connected/);}
 finally{fs.writeFileSync(descriptor,saved,{mode:0o600});}
 await f.service.cancel();assert.deepEqual(f.mic,[true,false]);
});
