import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPushRoutes } from './index.js';
const dataDir = mkdtempSync(join(tmpdir(), 'ism-push-test-'));
const routes = {}, deliveries = [];
const router = { get: (p,h) => routes['GET '+p]=h, post: (p,h) => routes['POST '+p]=h };
const webpush = {
  generateVAPIDKeys: () => ({ publicKey: 'test-public', privateKey: 'test-private' }),
  setVapidDetails: () => {},
  sendNotification: async (sub, data) => {
    deliveries.push({ endpoint: sub.endpoint, payload: JSON.parse(data) });
    if (sub.endpoint.endsWith('/expired')) throw Object.assign(new Error('gone'), { statusCode: 410 });
  },
};
const key = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString('base64url');
const auth = Buffer.alloc(16,2).toString('base64url');
const subscription = endpoint => ({ endpoint, keys: { p256dh: key, auth } });
const a = 'https://web.push.apple.com/device-a';
const b = 'https://fcm.googleapis.com/fcm/send/device-b';
const c = 'https://web.push.apple.com/device-c';
const expired = 'https://web.push.apple.com/expired';
const route = { tid: 'char:andrew', id: 'msg-1', linked: false };
async function call(method, path, user, body) {
  let status=200, output;
  const req={ user: user ? { profile: { handle: user } } : undefined, body };
  const res={ status(n){status=n;return this;}, set(){return this;}, json(v){output=v;return this;}, send(v){output=v;return this;} };
  await routes[method+' '+path](req,res);
  return {status, output};
}
try {
  await createPushRoutes(router, { webpush, dataDir });
  assert.equal((await call('GET','/ping',null)).status,401);
  assert.equal((await call('POST','/subscribe','alice',{subscription:subscription('https://localhost/private')})).status,400);
  assert.equal((await call('POST','/subscribe','alice',{subscription:subscription(a)})).status,200);
  await call('POST','/subscribe','alice',{subscription:subscription(b)});
  await call('POST','/subscribe','bob',{subscription:subscription(c)});
  assert.equal((await call('POST','/status','bob',{endpoint:a})).output.enabled,false);
  const result=await call('POST','/message','alice',{route,title:'Andrew',body:'hey!',exclude:a});
  assert.deepEqual(result.output,{sent:1,failed:0});
  assert.equal(deliveries.at(-1).endpoint,b);assert.equal(deliveries.at(-1).payload.route.linked,false);
  assert.equal((await call('POST','/message','alice',{route,title:'Andrew',body:'hey!'})).output.duplicate,true);
  assert.equal((await call('POST','/test','bob',{endpoint:a})).status,404);
  assert.equal((await call('POST','/message','bob',{route,title:'Andrew',body:'hey!'})).output.sent,1);
  assert.equal(deliveries.at(-1).endpoint,c);
  await call('POST','/subscribe','alice',{subscription:subscription(expired)});
  const test=await call('POST','/test','alice',{endpoint:expired});
  assert.equal(test.output.failed,1);
  assert.equal((await call('POST','/status','alice',{endpoint:expired})).output.enabled,false);
  await call('POST','/unsubscribe','alice',{endpoint:a});
  assert.equal((await call('POST','/status','alice',{endpoint:a})).output.enabled,false);
  assert.equal((await call('GET','/ping','alice')).output.count,1);
  assert.equal((await call('GET','/ping','bob')).output.count,1);
  const worker=await call('GET','/sw.js');
  assert(worker.output.includes('notificationclick'));
  assert(!worker.output.includes("addEventListener('fetch'"));
  console.log('PASS: authentication, subscription, cross-account isolation, SSRF rejection, one-device exclusion, deduplication, expired endpoint cleanup, unsubscribe, isolated service worker.');
} finally { rmSync(dataDir,{recursive:true,force:true}); }
