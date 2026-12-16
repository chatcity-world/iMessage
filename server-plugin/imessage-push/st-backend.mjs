// Use SillyTavern's real backend router and credential store, not a second API key or model.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { createServer } from 'node:http';
// Check the stored independent inbox, not the active browser or main RP.
export function validateFirstSnapshot(job,setting,box,thread){
  if(setting?.enabled===false||setting?.autoFirst===false||setting?.injectToMain!==false)return {cancel:true};
  const r=box?.backgroundFirst;
  const activity=Math.max(box?.idleSince||0,box?.lastRealAt||0);
  const settingsKey=JSON.stringify([setting.connectionProfile??'',setting.outputLang??'ko',setting.detachedKeepRelation??true,setting.detachedLorebook??true]);
  if(box?.backgroundMailbox!==job.mailbox||r?.id!==job.reservation||r.state!=='waiting'||r.tid!==job.tid||r.basis!==job.basis||activity!==job.basis||r.settingsKey!==settingsKey||Object.values(box.threads||{}).some(t=>t.pending)||!thread||thread.pending||(thread.messages?.at(-1)?.id||'__empty__')!==job.lastId)return {cancel:true};
  if(job.group){
    const g=box.groups?.find(g=>'grp:'+g.id===job.tid);
    if(!g||g.members.length!==job.members.length||g.members.some(id=>!job.members.some(m=>m.id===id)))return {cancel:true};
  }
  return null;
}
export async function createSTBackend(){
  const [{default:express},{router},{getUserDirectories,getAllEnabledUsers},{getConfigValue},{DEFAULT_USER}]=await Promise.all([
    import('express'),import('../../src/endpoints/backends/chat-completions.js'),import('../../src/users.js'),import('../../src/util.js'),import('../../src/constants.js')
  ]);
  const app=express(),requests=new Map();
  app.use((req,res,next)=>{
    const token=req.headers.authorization;
    const user=requests.get(token);
    if(!user||req.method!=='POST'||req.path!=='/generate')return res.sendStatus(403);
    requests.delete(token);req.user=user;next();
  });
  app.use(express.json({limit:'2mb'}));app.use(router);
  const server=createServer(app);
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  server.unref();
  const url='http://127.0.0.1:'+server.address().port+'/generate';
  async function owner(handle){
    return getConfigValue('enableUserAccounts',false,'boolean')?(await getAllEnabledUsers()).find(x=>x.handle===handle):handle===DEFAULT_USER.handle?DEFAULT_USER:null;
  }
  return {
    async validate(job){
      const profile=await owner(job.handle);
      if(!profile)return {cancel:true};
      const dirs=getUserDirectories(job.handle);
      const setting=JSON.parse(readFileSync(join(dirs.root,'settings.json'),'utf8')).extension_settings?.iphone_messages;
      if(setting?.enabled===false||(job.kind==='first'?setting?.autoFirst===false:setting?.autoReply===false))return {cancel:true};
      const ref=job.chatRef;
      const filename=ref.chat.endsWith('.jsonl')?ref.chat:ref.chat+'.jsonl';
      // Scope the read to this authenticated user's exact stored chat. Never follow supplied paths.
      if(filename!==basename(filename)||/[\\/]/.test(filename)||(!ref.group&&(ref.avatar!==basename(ref.avatar)||/[\\/]/.test(ref.avatar)||['.','..'].includes(ref.avatar.replace(/\.png$/i,'')))))return {cancel:true};
      const file=ref.group?join(dirs.groupChats,filename):join(dirs.chats,ref.avatar.replace('.png',''),filename);
      let header;
      try{header=JSON.parse(readFileSync(file,'utf8').split('\n',1)[0]);}catch(e){if(e.code==='ENOENT')return {cancel:true};throw e;}
      const box=header.chat_metadata?.iphone_messages_detached,thread=box?.threads?.[job.tid];
      if(job.kind==='first')return validateFirstSnapshot(job,setting,box,thread);
      if(box?.backgroundMailbox!==job.mailbox||thread?.detachedReply?.id!==job.reservation||!thread.pending)return {cancel:true};
      const idx=thread.messages.findIndex(m=>m.id===job.lastId);
      if(idx<0)return {cancel:true};
      const extra=thread.messages.slice(idx+1);
      if(extra.some(m=>m.sender!=='user'||m.img||m.pic))return {cancel:true};
      if(job.group){
        const group=box.groups?.find(g=>'grp:'+g.id===job.tid);
        if(!group||group.members.length!==job.members.length||group.members.some(id=>!job.members.some(m=>m.id===id)))return {cancel:true};
      }
      return extra.length?{lastId:extra.at(-1).id,text:extra.map(m=>String(m.text||'').slice(0,4000)).join('\n'),replyIds:extra.map(m=>m.id)}:null;
    },
    async generate(handle,payload){
      const profile=await owner(handle);
      if(!profile)throw Error('User unavailable');
      const token='Bearer '+randomBytes(32).toString('hex');
      requests.set(token,{profile,directories:getUserDirectories(handle)});
      try{
        const response=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json',Authorization:token},body:JSON.stringify(payload),signal:AbortSignal.timeout(180000)});
        const data=await response.json();
        if(!response.ok||data.error)throw Error('SillyTavern generation failed');
        const content=data.choices?.[0]?.message?.content??data.choices?.[0]?.text;
        if(typeof content!=='string')throw Error('Invalid response');
        return content;
      }finally{requests.delete(token);}
    },
    stop(){server.close();}
  };
}
