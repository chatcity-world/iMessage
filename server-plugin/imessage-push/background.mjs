import { randomBytes, createHash, createCipheriv, createDecipheriv, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
const hash = s => createHash('sha256').update(s).digest('hex');
const DAY=86400000;
const str=(x,n)=>typeof x==='string'&&x.length<=n?x:'';
const id=x=>typeof x==='string'&&x.length>0&&x.length<=200&&!/[\x00-\x1f\x7f]/.test(x);
function stamp(ms,tz){
  const p=Object.fromEntries(new Intl.DateTimeFormat('en-GB',{timeZone:tz,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(ms).map(x=>[x.type,x.value]));
  return p.year+'-'+p.month+'-'+p.day+'T'+p.hour+':'+p.minute;
}
export function parseBackgroundText(raw,job,now){
  const clean=String(raw||'').replace(/<(think|thinking|reasoning)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi,'').trim();
  const body=[...clean.matchAll(/<sms>([\s\S]*?)<\/sms>/gi)].at(-1)?.[1]?.trim()||clean;
  if(/^\[(NO_REPLY|SEEN)\]$/i.test(body))return {messages:[],seen:/SEEN/i.test(body)};
  if(!/<sms>/i.test(clean))throw Error('Invalid reply format');
  const messages=[];
  for(let line of body.split(/\n+/)){
    line=line.trim();
    if(!line||/^\[(TIME|REACT|PIC|PHOTO|WALLPAPER|GROUP_|LEAVE|NO_REPLY|SEEN)/i.test(line))continue;
    let member=job.members[0];
    if(job.group){
      const match=line.match(/^\**([^:：\n]{1,80}?)\**\s*[:：]\s*(.*)$/);
      if(!match)continue;
      member=job.members.find(m=>m.name.toLowerCase()===match[1].trim().toLowerCase());
      if(!member)continue;
      line=match[2];
    }else{
      const prefix=member.name+':';
      if(line.toLowerCase().startsWith(prefix.toLowerCase()))line=line.slice(prefix.length).trim();
    }
    if(/^\[(?!REPLY:)/i.test(line)||/^>>/.test(line)||/[<>]/.test(line))continue;
    const reply=line.match(/^\[REPLY:\s*([^\]\s]+)\]\s*/i);
    if(reply)line=line.slice(reply[0].length);
    const parts=line.split(/\s*\|\|\|\s*/);
    const text=parts[0].trim(),tr=parts.slice(1).join(' ').trim();
    if(!text||text.length>2000||(job.lang==='en'&&!tr))continue;
    messages.push({id:now.toString(36)+randomBytes(4).toString('hex').slice(0,5),sender:member.id,text,...(job.lang==='en'&&tr?{tr}:{}),...(reply&&job.replyIds.includes(reply[1])?{replyTo:reply[1]}:{}),time:stamp(now,job.tz),read:false,clockRevision:job.clockRevision});
    if(messages.length>=(job.group?14:6))break;
  }
  if(!messages.length)throw Error('No valid text bubbles');
  return {messages,seen:false};
}

// Durable, account-scoped outbox/inbox. Only the authenticated owner's existing API connection is used.
// Completed receipts are kept for 14 days to recover if the browser closes before saving metadata.
export function createBackground({router,auth,dataDir,generate,sendPush,hasSubscription,now=Date.now,autoTick=true,validate=async()=>null}){
  const dir=join(dataDir,'background');mkdirSync(dir,{recursive:true,mode:0o700});
  const keyPath=join(dir,'key');
  let key;
  try{key=readFileSync(keyPath);}catch(e){if(e.code!=='ENOENT')throw e;key=randomBytes(32);writeFileSync(keyPath,key,{mode:0o600,flag:'wx'});}
  function seal(x){const iv=randomBytes(12),c=createCipheriv('aes-256-gcm',key,iv);return Buffer.concat([iv,c.update(JSON.stringify(x)),c.final(),c.getAuthTag()]);}
  function unseal(b){const d=createDecipheriv('aes-256-gcm',key,b.subarray(0,12));d.setAuthTag(b.subarray(-16));return JSON.parse(Buffer.concat([d.update(b.subarray(12,-16)),d.final()]));}
  const jobs=new Map(),busy=new Set();
  const path=k=>join(dir,k+'.job');
  function save(j){const f=path(j.key),tmp=f+'.'+randomUUID()+'.tmp';writeFileSync(tmp,seal(j),{mode:0o600,flag:'wx'});renameSync(tmp,f);jobs.set(j.key,j);}
  const jobKey=(user,mailbox,reservation)=>hash(user+':'+mailbox+':'+reservation);
  function finish(j,state,result={}){const next={...j,...result,state,finishedAt:now()};delete next.payload;delete next.handle;save(next);return next;}
  function publicJob(j){return {kind:j.kind||"reply",reservation:j.reservation,tid:j.tid,lastId:j.lastId,state:j.state,dueAt:j.dueAt,messages:j.messages||[],seen:!!j.seen};}
  for(const f of readdirSync(dir)){
    if(!/^[a-f0-9]{64}\.job$/.test(f))continue;
    try{
      const j=unseal(readFileSync(join(dir,f)));
      if(j.key+'.job'!==f)continue;
      // A crash may have happened after the provider charged the request; never re-run it automatically.
      if(j.state==='running')finish(j,'failed');else jobs.set(j.key,j);
    }catch{console.warn('[iMessage Push] unreadable background job');}
  }
  router.post('/background/reserve',auth((req,res,user)=>{
    const b=req.body||{},p=b.payload;
    if(!hasSubscription(user,b.endpoint))return res.status(403).json({error:'Subscribe this device first'});
    if(!b.chatRef||!id(b.chatRef.chat)||typeof b.chatRef.group!=='boolean'||(!b.chatRef.group&&!id(b.chatRef.avatar))||!id(b.mailbox)||!id(b.reservation)||!id(b.tid)||!id(b.lastId)||!Number.isFinite(b.dueAt)||b.dueAt>now()+7*DAY||b.dueAt<now()-7*DAY||!['en','ko'].includes(b.lang)||!Array.isArray(b.members)||!b.members.length||b.members.length>50||b.members.some(m=>!id(m.id)||!str(m.name,100))||!p||p.stream!==false||!str(p.chat_completion_source,80)||!str(p.model,200)||!Array.isArray(p.messages)||p.messages.length!==1||p.messages[0]?.role!=='user'||!str(p.messages[0]?.content,350000)||!p.messages[0].content.includes('[[ISM_SERVER_DEVICE_TIME]]')||JSON.stringify(p).length>500000)return res.status(400).json({error:'Invalid background reservation'});
    try{stamp(now(),b.tz);}catch{return res.status(400).json({error:'Invalid time zone'});}
    const kind=b.kind==='first'?'first':'reply';
    if(kind==='first'&&(!Number.isFinite(b.basis)||b.dueAt>now()+DAY||b.dueAt<now()-30000))return res.status(400).json({error:'Invalid proactive reservation'});
    const k=jobKey(user,b.mailbox,b.reservation),prior=jobs.get(k);
    if(prior&&(prior.kind||'reply')!==kind)return res.status(409).json({error:'Reservation kind mismatch'});
    if(prior&&prior.state!=='waiting')return res.json(publicJob(prior));
    const active=[...jobs.values()].filter(j=>j.user===user&&['waiting','running'].includes(j.state));
    if(!prior&&active.length>=25)return res.status(429).json({error:'Too many reservations'});
    // Do not accept an older refresh of the same reservation.
    if(prior&&Number(b.revision)<prior.revision)return res.json(publicJob(prior));
    if(kind==='first'){
      if(active.some(j=>j.kind==='first'&&j.key!==k&&j.state==='running'))return res.status(409).json({error:'Proactive generation already running'});
      for(const j of active)if(j.kind==='first'&&j.key!==k)finish(j,'cancelled');
    }else{
      for(const j of active)if(j.kind==='first'&&j.mailbox===b.mailbox)finish(j,'cancelled');
    }
    const j={key:k,user,kind,...(kind==='first'?{basis:b.basis,endpoint:b.endpoint}:{}),handle:req.user.profile.handle,mailbox:b.mailbox,chatRef:b.chatRef,reservation:b.reservation,tid:b.tid,lastId:b.lastId,dueAt:Math.max(now(),b.dueAt),revision:Number(b.revision)||0,lang:b.lang,group:!!b.group,title:str(b.title,80)||'iMessage',members:b.members.map(m=>({id:m.id,name:m.name})),tz:b.tz,clockRevision:Number(b.clockRevision)||0,replyIds:Array.isArray(b.replyIds)?b.replyIds.filter(id).slice(-100):[],payload:p,state:'waiting'};
    save(j);res.json(publicJob(j)); 
  }));
  router.post('/background/status',auth((req,res,user)=>{
    if(!id(req.body?.mailbox))return res.status(400).json({error:'Invalid mailbox'});
    res.json({jobs:[...jobs.values()].filter(j=>j.user===user&&j.mailbox===req.body.mailbox).map(publicJob)});
  }));
  router.post('/background/cancel',auth((req,res,user)=>{
    const b=req.body||{};if(!id(b.mailbox))return res.status(400).json({error:'Invalid mailbox'});
    for(const j of jobs.values())if(j.user===user&&j.mailbox===b.mailbox&&(!b.reservation||j.reservation===b.reservation)&&['waiting','running'].includes(j.state))finish(j,'cancelled');
    res.json({ok:true});
  }));
  async function tick(){
    const t=now();
    for(const j of jobs.values())if(j.finishedAt&&t-j.finishedAt>14*DAY){jobs.delete(j.key);try{unlinkSync(path(j.key));}catch{}}
    const due=[...jobs.values()].filter(j=>j.state==='waiting'&&j.dueAt<=t&&!busy.has(j.user)).sort((a,b)=>a.dueAt-b.dueAt);
    await Promise.all(due.filter(j=>{if(busy.size>=3||busy.has(j.user))return false;busy.add(j.user);return true;}).map(async j=>{
      try{
        j={...j,state:'running'};save(j);
        if(j.kind==='first'&&(!hasSubscription(j.user,j.endpoint)||t-j.dueAt>30*60000)){finish(j,'cancelled');return;}
        const payload=structuredClone(j.payload);
        const extra=await validate(j);
        if(extra?.cancel){finish(j,'cancelled');return;}
        if(extra?.lastId)j.lastId=extra.lastId;
        if(extra?.text)payload.messages[0].content+='\n\nAdditional latest user messages sent while waiting (chronological):\n'+extra.text;
        if(extra?.replyIds)j.replyIds=[...new Set([...j.replyIds,...extra.replyIds])].slice(-100);
        payload.messages[0].content=payload.messages[0].content.replaceAll('[[ISM_SERVER_DEVICE_TIME]]',stamp(now(),j.tz).replace('T',' ')+' ('+new Intl.DateTimeFormat('en-GB',{timeZone:j.tz,weekday:'long'}).format(now())+')');
        if(jobs.get(j.key)?.state!=='running')return;
        const raw=await generate(j.handle,payload);
        if(jobs.get(j.key)?.state!=='running')return;
        if(j.kind==='first'){
          const check=await validate(j);
          if(jobs.get(j.key)?.state!=='running')return;
          if(check?.cancel||!hasSubscription(j.user,j.endpoint)){finish(j,'cancelled');return;}
        }
        const result=parseBackgroundText(raw,j,now());
        if(j.kind==='first')result.seen=false;
        const done=finish(j,'done',result);
        const latest=done.messages.at(-1);
        if(latest){const member=done.members.find(m=>m.id===latest.sender);await sendPush(done.user,{title:done.group?done.title+' · '+member.name:member.name,body:latest.tr||latest.text,route:{tid:done.tid,id:latest.id,linked:false},tag:'imessage-'+hash(done.tid+':false').slice(0,24)});}
      }catch(e){if(jobs.get(j.key)?.state==='running')finish(j,'failed');console.warn('[iMessage Push] background reply failed:',e?.name||'error');}
      finally{busy.delete(j.user);}
    }));
  }
  const timer=autoTick?setInterval(()=>void tick().catch(()=>{}),2000):null;timer?.unref();
  return {tick,stop:()=>clearInterval(timer)};
}
