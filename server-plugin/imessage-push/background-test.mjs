import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPushRoutes } from './index.js';
const dir=mkdtempSync(join(tmpdir(),'ism-background-'));
const routes={},pushes=[],calls=[];
const router={get:(p,h)=>routes['GET '+p]=h,post:(p,h)=>routes['POST '+p]=h};
const webpush={generateVAPIDKeys:()=>({publicKey:'test',privateKey:'test'}),setVapidDetails(){},async sendNotification(sub,data){pushes.push({sub,data:JSON.parse(data)});}};
let time=Date.parse('2026-12-16T09:00:00Z'),validateExtra=null;
const opts={webpush,dataDir:dir,now:()=>time,autoTick:false,backgroundValidate:async()=>validateExtra,backgroundGenerate:async(handle,payload)=>{calls.push({handle,payload});if(payload.messages[0].content.includes('silent'))return '[NO_REPLY]';return '<sms>\n[TIME: 18:07]\nhey! ||| 안녕!\n</sms>';}};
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
}finally{bg?.stop();rmSync(dir,{recursive:true,force:true});}
