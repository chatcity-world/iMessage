import { createBackground } from './background.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const info = { id: 'imessage-push', name: 'iMessage Push', description: 'Optional notifications for iMessage messages only.' };
const root = dirname(fileURLToPath(import.meta.url));
const sha = value => createHash('sha256').update(value).digest('hex');
const allowedHost = host => host === 'fcm.googleapis.com' ||
  host === 'updates.push.services.mozilla.com' ||
  host === 'web.push.apple.com' || host.endsWith('.push.apple.com') ||
  host === 'notify.windows.com' || host.endsWith('.notify.windows.com') ||
  host === 'push.microsoft.com' || host.endsWith('.push.microsoft.com');
function endpointOK(value) {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password && !u.port && !u.hash && allowedHost(u.hostname);
  } catch { return false; }
}
function keyOK(value, length) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]+={0,2}$/.test(value) && Buffer.from(value, 'base64url').length === length;
}
function cleanSubscription(value) {
  if (!endpointOK(value?.endpoint) || !keyOK(value?.keys?.p256dh, 65) || !keyOK(value?.keys?.auth, 16)) return null;
  if (Buffer.from(value.keys.p256dh, 'base64url')[0] !== 4) return null;
  return { endpoint: value.endpoint, keys: { p256dh: value.keys.p256dh, auth: value.keys.auth } };
}
function readJSON(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}
function writeJSON(path, value) {
  const temp = path + '.' + randomUUID() + '.tmp';
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  renameSync(temp, path);
}
function line(value, max) {
  return typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max) : '';
}
function cleanRoute(value) {
  if (!value || typeof value !== 'object') return null;
  const tid = line(value.tid, 200);
  const id = line(value.id, 100);
  if (!tid || !id || typeof value.linked !== 'boolean') return null;
  return { tid, id, linked: value.linked };
}

// All API routes (except the non-sensitive worker script) require a SillyTavern user.
// No caller-supplied user IDs; all subscriptions are scoped to the authenticated account.
export async function createPushRoutes(router, { webpush, dataDir = join(root, '.data'), now = Date.now, backgroundGenerate = null, backgroundValidate = undefined, autoTick = true } = {}) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const keyFile = join(dataDir, 'vapid.json');
  let keys = readJSON(keyFile, null);
  if (!keys) { keys = webpush.generateVAPIDKeys(); writeJSON(keyFile, keys); }
  const subject = process.env.IMESSAGE_PUSH_VAPID_SUBJECT || 'https://github.com/chatcity-world/iMessage';
  webpush.setVapidDetails(subject, keys.publicKey, keys.privateKey);
  const worker = readFileSync(join(root, 'sw.js'), 'utf8');
  const recent = new Map();
  const limits = new Map();

  function account(req) {
    const handle = req.user?.profile?.handle;
    return typeof handle === 'string' && handle.length ? sha(handle) : null;
  }
  function userPath(user) { return join(dataDir, 'subscriptions-' + user + '.json'); }
  function load(user) { return readJSON(userPath(user), {}); }
  function save(user, subs) { writeJSON(userPath(user), subs); }
  function auth(handler) {
    return async (req, res) => {
      const user = account(req);
      if (!user) return res.status(401).json({ error: 'SillyTavern login required' });
      try { return await handler(req, res, user); }
      catch (e) {
        // Never log push subscription endpoints, chat contents or private keys.
        console.error('[iMessage Push]', e?.code || e?.name || 'error');
        return res.status(500).json({ error: 'iMessage Push server error' });
      }
    };
  }
  function rate(user, max = 60) {
    const t = now();
    for (const [k, v] of limits) if (v.until <= t) limits.delete(k);
    const v = limits.get(user) || { count: 0, until: t + 60000 };
    limits.set(user, v);
    return ++v.count <= max;
  }
  function dedup(user, id) {
    const t = now(), key = user + ':' + id;
    for (const [k, until] of recent) if (until <= t) recent.delete(k);
    if (recent.has(key)) return true;
    recent.set(key, t + 86400000);
    if (recent.size > 10000) recent.delete(recent.keys().next().value);
    return false;
  }
  async function deliver(user, targets, payload) {
    const outcomes = await Promise.all(Object.entries(targets).map(async ([id, sub]) => {
      try {
        await webpush.sendNotification(sub, JSON.stringify(payload), { TTL: 300, urgency: 'normal', timeout: 12000 });
        return { id, ok: true };
      } catch (e) {
        return { id, ok: false, expired: e.statusCode === 404 || e.statusCode === 410 };
      }
    }));
    const expired = outcomes.filter(x => x.expired);
    if (expired.length) {
      const live = load(user);
      for (const x of expired) {
        // Don't delete a newly renewed subscription when an earlier send expires.
        if (JSON.stringify(live[x.id]) === JSON.stringify(targets[x.id])) delete live[x.id];
      }
      save(user, live);
    }
    return { sent: outcomes.filter(x => x.ok).length, failed: outcomes.filter(x => !x.ok).length };
  }

  const background = backgroundGenerate ? createBackground({ router, auth, dataDir, now, autoTick, generate: backgroundGenerate, validate: backgroundValidate,
    hasSubscription: (user,endpoint) => endpointOK(endpoint) && !!load(user)[sha(endpoint)],
    sendPush: (user,payload) => deliver(user,load(user),{...payload,title:line(payload.title,80),body:line(payload.body,220)})
  }) : null;
  router.get('/sw.js', (req, res) => {
    res.set('Cache-Control', 'no-cache, no-store');
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.send(worker);
  });
  router.get('/ping', auth((req, res, user) => {
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, version: '1.2.0', background: !!backgroundGenerate, proactive: !!backgroundGenerate, publicKey: keys.publicKey, count: Object.keys(load(user)).length });
  }));
  router.post('/subscribe', auth((req, res, user) => {
    const sub = cleanSubscription(req.body?.subscription);
    if (!sub) return res.status(400).json({ error: 'Unsupported or invalid push subscription' });
    const id = sha(sub.endpoint), subs = load(user);
    if (!subs[id] && Object.keys(subs).length >= 10) return res.status(409).json({ error: 'Maximum of 10 devices' });
    subs[id] = sub;
    save(user, subs);
    res.json({ ok: true, id });
  }));
  router.post('/status', auth((req, res, user) => {
    const endpoint = req.body?.endpoint;
    if (!endpointOK(endpoint)) return res.status(400).json({ error: 'Invalid endpoint' });
    res.json({ enabled: !!load(user)[sha(endpoint)] });
  }));
  router.post('/unsubscribe', auth((req, res, user) => {
    const endpoint = req.body?.endpoint;
    if (!endpointOK(endpoint)) return res.status(400).json({ error: 'Invalid endpoint' });
    const subs = load(user);
    delete subs[sha(endpoint)];
    save(user, subs);
    res.json({ ok: true });
  }));
  router.post('/test', auth(async (req, res, user) => {
    if (!rate(user)) return res.status(429).json({ error: 'Too many notifications' });
    const endpoint = req.body?.endpoint;
    const id = endpointOK(endpoint) ? sha(endpoint) : '';
    const sub = load(user)[id];
    if (!sub) return res.status(404).json({ error: 'Subscribe this device first' });
    res.json(await deliver(user, { [id]: sub }, { title: 'iMessage', body: '알림 테스트가 도착했어요.', route: null, tag: 'imessage-test' }));
  }));
  router.post('/message', auth(async (req, res, user) => {
    const route = cleanRoute(req.body?.route);
    const title = line(req.body?.title, 80);
    const body = line(req.body?.body, 220);
    if (!route || !title || !body) return res.status(400).json({ error: 'Invalid iMessage notification' });
    if (!rate(user)) return res.status(429).json({ error: 'Too many notifications' });
    if (dedup(user, route.id)) return res.json({ sent: 0, duplicate: true });
    const targets = load(user);
    // Exclude a device only if it already used the in-app banner for this delivery.
    if (endpointOK(req.body?.exclude)) delete targets[sha(req.body.exclude)];
    const payload = { title, body, route, tag: 'imessage-' + sha(route.tid + ':' + route.linked).slice(0, 24) };
    res.json(await deliver(user, targets, payload));
  }));
  return background;
}
let background,backend;
export async function init(router) {
  const { default: webpush } = await import('web-push');
  try { backend=await (await import('./st-backend.mjs')).createSTBackend(); }
  catch(e) { console.warn('[iMessage Push] background generation unavailable; normal push still works:',e?.name); }
  background=await createPushRoutes(router, { webpush, backgroundGenerate: backend?.generate, backgroundValidate: backend?.validate });
  console.log('[iMessage Push] ready (iMessage-only)');
}
export async function exit() { background?.stop(); backend?.stop(); }
