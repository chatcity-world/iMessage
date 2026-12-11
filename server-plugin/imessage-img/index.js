// SillyTavern 서버 플러그인: Codex CLI(ChatGPT 로그인)의 내장 이미지 생성(image_gen)으로 사진을 만들어 돌려줌
// 설치: SillyTavern/plugins/imessage-img/ 에 이 폴더를 넣고, config.yaml 에서 enableServerPlugins: true
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const info = {
    id: 'imessage-img',
    name: 'iMessage Image (Codex)',
    description: 'Generates photos for the iMessage extension with Codex CLI image_gen (ChatGPT login, no API key).',
};

const HOME = os.homedir();
const EXTRA_PATHS = [
    path.dirname(process.execPath),
    '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin',
    path.join(HOME, '.npm-global', 'bin'), path.join(HOME, '.local', 'bin'),
    path.join(HOME, '.volta', 'bin'), path.join(HOME, '.bun', 'bin'),
];
const ENV = { ...process.env, PATH: [process.env.PATH || '', ...EXTRA_PATHS].filter(Boolean).join(path.delimiter) };
const CODEX = process.env.CODEX_BIN || 'codex';

function run(args, { cwd, timeout = 240000 } = {}) {
    return new Promise((resolve) => {
        let out = '';
        let done = false;
        let child;
        try {
            child = spawn(CODEX, args, { cwd, env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e) { resolve({ code: -1, out: String(e?.message || e) }); return; }
        const t = setTimeout(() => { if (!done) { out += '\n[timeout]'; child.kill('SIGKILL'); } }, timeout);
        child.stdout.on('data', d => { out += d; if (out.length > 200000) out = out.slice(-100000); });
        child.stderr.on('data', d => { out += d; if (out.length > 200000) out = out.slice(-100000); });
        child.on('error', e => { done = true; clearTimeout(t); resolve({ code: -1, out: out + '\n' + String(e?.message || e) }); });
        child.on('close', code => { done = true; clearTimeout(t); resolve({ code, out }); });
    });
}

/** ~/.codex/generated_images 에서 since 이후에 생긴 가장 최근 이미지 */
function newestGenerated(since) {
    const root = path.join(process.env.CODEX_HOME || path.join(HOME, '.codex'), 'generated_images');
    let best = null;
    const walk = (dir, depth) => {
        let ents = [];
        try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of ents) {
            const p = path.join(dir, e.name);
            if (e.isDirectory() && depth < 4) walk(p, depth + 1);
            else if (/\.(png|jpe?g|webp)$/i.test(e.name)) {
                try { const st = fs.statSync(p); if (st.mtimeMs >= since && (!best || st.mtimeMs > best.t)) best = { p, t: st.mtimeMs }; } catch { /* ignore */ }
            }
        }
    };
    walk(root, 0);
    return best?.p || null;
}

let chain = Promise.resolve();

async function generate(prompt) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ism-img-'));
    const outFile = path.join(tmp, 'out.png');
    const started = Date.now() - 1000;
    const task = [
        'Use your built-in image_gen tool to generate exactly ONE image from the description below.',
        `Then copy the generated image file to ${outFile} . Do not ask questions, do not edit anything else, do not explain.`,
        '',
        `Image description: ${prompt}`,
        '',
        'Default look (unless the description says otherwise): a candid, realistic photo taken on a smartphone and sent in a text message — natural light, casual framing, not a studio shot, no text overlays, no borders.',
    ].join('\n');
    try {
        const r = await run(['exec', '--skip-git-repo-check', '-s', 'workspace-write', '-C', tmp, '-c', 'model_reasoning_effort="low"', task], { cwd: tmp });
        let file = fs.existsSync(outFile) ? outFile : newestGenerated(started);
        if (!file) throw new Error('이미지가 만들어지지 않았어요: ' + r.out.trim().split('\n').slice(-6).join(' | ').slice(0, 400));
        const buf = fs.readFileSync(file);
        const ext = path.extname(file).slice(1).toLowerCase().replace('jpg', 'jpeg');
        return { mime: `image/${ext || 'png'}`, data: buf.toString('base64') };
    } finally {
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
}

async function readJson(req) {
    if (req.body && typeof req.body === 'object' && Object.keys(req.body).length) return req.body;
    const chunks = [];
    for await (const c of req) chunks.push(c);
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return {}; }
}

export async function init(router) {
    router.get('/ping', async (_req, res) => {
        const r = await run(['--version'], { timeout: 15000 });
        const st = r.code === 0 ? await run(['login', 'status'], { timeout: 15000 }) : { out: '' };
        res.json({ ok: r.code === 0, version: r.out.trim().slice(0, 80), login: st.out.trim().slice(0, 120) });
    });
    router.post('/generate', async (req, res) => {
        const body = await readJson(req);
        const prompt = String(body?.prompt || '').trim().slice(0, 2000);
        if (!prompt) { res.status(400).json({ error: 'prompt is empty' }); return; }
        const job = chain.then(() => generate(prompt));
        chain = job.catch(() => {});
        try {
            res.json(await job);
        } catch (e) {
            console.warn('[imessage-img]', e?.message || e);
            res.status(500).json({ error: String(e?.message || e) });
        }
    });
    console.log('[imessage-img] ready (Codex CLI image_gen)');
}

export async function exit() { /* nothing */ }
