import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPushRoutes } from './index.js';
import { validateFirstSnapshot } from './st-backend.mjs';
const dir=mkdtempSync(join(tmpdir(),'ism-background-'));
const routes={},pushes=[],calls=[];
const router={get:(p,h)=>routes['GET '+p]=h,post:(p,h)=>routes['POST '+p]=h};
const webpush={generateVAPIDKeys:()=>({publicKey:'test',privateKey:'test'}),setVapidDetails(){},async sendNotification(sub,data){pushes.push({sub,data:JSON.parse(data)});}};
let time=Date.parse('2026-12-16T09:00:00Z'),validateExtra=null,firstSnapshot=null,afterGenerate=null;
const opts={webpush,dataDir:dir,now:()=>time,autoTick:false,backgroundValidate:async job=>job.kind==='first'?validateFirstSnapshot(job,firstSnapshot?.setting,firstSnapshot?.box,firstSnapshot?.box.threads[job.tid]):validateExtra,backgroundGenerate:async(handle,payload)=>{calls.push({handle,payload});if(afterGenerate)afterGenerate();if(payload.messages[0].content.includes('silent'))return '[NO_REPLY]';return '<sms>\n[TIME: 18:07]\nhey! ||| 안녕!\n</sms>';}};
let bg;
async function call(path,body,user='alice'){
 let status=200,output;
 await routes['POST '+path]({user:user?{profile:{handle:user}}:null,body},{status(n){status=n;return this;},json(v){output=v;return this;},send(v){output=v;return this;}});
 return {status,output};
}
const endpoint='https://web.push.apple.com/device';
const sub={endpoint,keys:{p256dh:Buffer.concat([Buffer.from([4]),Buffer.alloc(64,1)]).toString('base64url'),auth:Buffer.alloc(16,2).toString('base64url')}};
const base={mailbox:'box:a',reservation:'first',tid:'char:Andrew Jones.png',lastId:'latest',dueAt:time+420000,revision:time,endpoint,tz:'Asia/Seoul',lang:'en',clockRevision:0,chatRef:{chat:'Chat 1',avatar:'Andrew Jones.png',group:false},members:[{id:'char:Andrew Jones.png',name:'Andrew'}],title:'Andrew',replyIds:['latest'],payload:{chat_completion_source:'custom',model:'gemini-test',stream:false,messages:[{role:'user',content:'[[ISM_SERVER_DEVICE_TIME]] private prompt'}],proxy_password:'private-token'}};
try{
 bg=await createPushRoutes(router,opts);
 await call('/subscribe',{subscription:sub});
 assert.equal((await call('/background/reserve',base,null)).status,401);
 assert.equal((await call('/background/reserve',base,'bob')).status,403);
 assert.equal((await call('/background/reserve',base)).status,200);
 assert.equal((await call('/background/status',{mailbox:'box:a'},'bob')).output.jobs.length,0);
 const jobFile=readdirSync(join(dir,'background')).find(x=>x.endsWith('.job'));
 assert(!readFileSync(join(dir,'background',jobFile)).includes(Buffer.from('private-token')));
 await bg.tick();assert.equal(calls.length,0);
 bg.stop();bg=await createPushRoutes(router,opts); // restart before due
 validateExtra={lastId:'newer',replyIds:['newer'],text:'additional user text'};
 time+=420000;
 await Promise.all([bg.tick(),bg.tick()]);
 assert.equal(calls.length,1);assert.equal(pushes.length,1);
 assert(calls[0].payload.messages[0].content.includes('2026-12-16 18:07'));
 assert(calls[0].payload.messages[0].content.includes('additional user text'));
 const result=(await call('/background/status',{mailbox:'box:a'})).output.jobs[0];
 assert.equal(result.state,'done');assert.equal(result.lastId,'newer');assert.equal(result.messages[0].text,'hey!');
 assert.equal(pushes[0].data.route.id,result.messages[0].id);
 assert.equal(pushes[0].data.route.linked,false);
 assert.equal((await call('/background/reserve',base)).output.state,'done');
 await bg.tick();assert.equal(calls.length,1);assert.equal(pushes.length,1);
 validateExtra=null;
 await call('/background/reserve',{...base,reservation:'silent',dueAt:time,payload:{...base.payload,messages:[{role:'user',content:'[[ISM_SERVER_DEVICE_TIME]] silent'}]}});
 await bg.tick();assert.equal(calls.length,2);assert.equal(pushes.length,1);
 await call('/background/reserve',{...base,reservation:'cancelled',dueAt:time});
 await call('/background/cancel',{mailbox:'box:a',reservation:'cancelled'});
 await bg.tick();assert.equal(calls.length,2);
 bg.stop();bg=await createPushRoutes(router,opts);
 await bg.tick();assert.equal(calls.length,2);
 console.log('PASS: scheduled time, durable restart, account isolation, encrypted snapshot, additional texts, no duplicate generation/push, NO_REPLY, cancellation, exact notification message ID.');
 // Independent proactive reservation; a newly contacted character may have no messages.
 const makeFirst=(reservation,extra={})=>{
   const first={...base,kind:'first',reservation,basis:time-600000,lastId:'__empty__',dueAt:time+60000,revision:time,...extra};
   const setting={injectToMain:false,autoFirst:true,outputLang:'en'};
   const box={backgroundMailbox:first.mailbox,idleSince:first.basis,threads:{[first.tid]:{messages:[]}},
     backgroundFirst:{state:'waiting',id:reservation,tid:first.tid,basis:first.basis,settingsKey:JSON.stringify(['','en',true,true])}};
   firstSnapshot={setting,box};
   return first;
 };
 let first=makeFirst('proactive');
 assert.equal((await call('/background/reserve',first)).output.kind,'first');
 await bg.tick();assert.equal(calls.length,2);
 bg.stop();bg=await createPushRoutes(router,opts);
 time+=60000;
 await Promise.all([bg.tick(),bg.tick()]);
 assert.equal(calls.length,3);assert.equal(pushes.length,2);
 const proactive=(await call('/background/status',{mailbox:'box:a'})).output.jobs.find(j=>j.reservation==='proactive');
 assert.equal(proactive.kind,'first');assert.equal(proactive.state,'done');assert.equal(proactive.messages.length,1);
 assert.equal((await call('/background/reserve',first)).output.state,'done');
 await bg.tick();assert.equal(calls.length,3);
 first=makeFirst('proactive-silent',{payload:{...base.payload,messages:[{role:'user',content:'[[ISM_SERVER_DEVICE_TIME]] silent'}]}});
 await call('/background/reserve',first);time+=60000;await bg.tick();
 assert.equal(calls.length,4);assert.equal(pushes.length,2);
 for(const [name,change] of [
   ['new-activity',()=>{firstSnapshot.box.lastRealAt=time+1;}],
   ['user-pending',()=>{firstSnapshot.box.threads[base.tid].pending=true;}],
   ['toggle-off',()=>{firstSnapshot.setting.autoFirst=false;}],
   ['mode-on',()=>{firstSnapshot.setting.injectToMain=true;}],
   ['profile-changed',()=>{firstSnapshot.setting.connectionProfile='another';}],
   ['removed-thread',()=>{delete firstSnapshot.box.threads[base.tid];}]
 ]){
   first=makeFirst(name);await call('/background/reserve',first);change();time+=60000;await bg.tick();
   assert.equal(calls.length,4,name);assert.equal(pushes.length,2,name);
 }
 first=makeFirst('replaced-first');await call('/background/reserve',first);
 first=makeFirst('new-first');await call('/background/reserve',first);
 const history=(await call('/background/status',{mailbox:'box:a'})).output.jobs;
 assert.equal(history.find(j=>j.reservation==='replaced-first').state,'cancelled');
 assert.equal(history.find(j=>j.reservation==='new-first').state,'waiting');
 // A reply reservation supersedes old proactive timing.
 await call('/background/reserve',{...base,reservation:'reply-priority',dueAt:time+120000});
 assert.equal((await call('/background/status',{mailbox:'box:a'})).output.jobs.find(j=>j.reservation==='new-first').state,'cancelled');
 await call('/background/cancel',{mailbox:'box:a',reservation:'reply-priority'});
 first=makeFirst('unsubscribed');await call('/background/reserve',first);await call('/unsubscribe',{endpoint});time+=60000;await bg.tick();
 assert.equal(calls.length,4);assert.equal(pushes.length,2);
 await call('/subscribe',{subscription:sub});
 first=makeFirst('changed-during-generation');await call('/background/reserve',first);
 afterGenerate=()=>{firstSnapshot.box.lastRealAt=time+1;};time+=60000;await bg.tick();afterGenerate=null;
 assert.equal(calls.length,5);assert.equal(pushes.length,2);
 first=makeFirst('stale');await call('/background/reserve',first);time+=31*60000+60000;await bg.tick();
 assert.equal(calls.length,5);assert.equal(pushes.length,2);
 console.log('PASS: proactive future-only scheduling, restart, exact-once first message, silence, activity/settings/profile cancellation, empty threads, one active reservation, reply priority, unsubscribe, changed snapshot during generation, stale reservation.');

}finally{bg?.stop();rmSync(dir,{recursive:true,force:true});}
