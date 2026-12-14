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

const PLUGIN_VERSION = '1.2.7'; // package.json 버전과 같이 올릴 것
const HOME = os.homedir();
const EXTRA_PATHS = [
    path.dirname(process.execPath),
    '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin',
    path.join(HOME, '.npm-global', 'bin'), path.join(HOME, '.local', 'bin'),
    path.join(HOME, '.volta', 'bin'), path.join(HOME, '.bun', 'bin'),
    ...(process.env.APPDATA ? [path.join(process.env.APPDATA, 'npm')] : []),
];
const ENV = { ...process.env, PATH: [process.env.PATH || '', ...EXTRA_PATHS].filter(Boolean).join(path.delimiter) };
const CODEX = process.env.CODEX_BIN || 'codex';
const IS_WIN = process.platform === 'win32';
/** 윈도우는 codex가 codex.cmd라 그냥은 실행이 안 됨 → npm 전역 폴더의 codex.js를 node로 직접 실행 */
function codexCommand(args) {
    if (IS_WIN && !process.env.CODEX_BIN) {
        const roots = [process.env.APPDATA && path.join(process.env.APPDATA, 'npm', 'node_modules'), process.env.npm_config_prefix && path.join(process.env.npm_config_prefix, 'node_modules')].filter(Boolean);
        for (const r of roots) {
            const js = path.join(r, '@openai', 'codex', 'bin', 'codex.js');
            if (fs.existsSync(js)) return { cmd: process.execPath, args: [js, ...args], shell: false };
        }
        return { cmd: 'codex.cmd', args, shell: true };
    }
    return { cmd: CODEX, args, shell: false };
}

function run(args, { cwd, timeout = 240000 } = {}) {
    return new Promise((resolve) => {
        let out = '';
        let done = false;
        let child;
        try {
            const c = codexCommand(args);
            child = spawn(c.cmd, c.args, { cwd, env: ENV, stdio: ['ignore', 'pipe', 'pipe'], shell: c.shell, windowsHide: true });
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

async function generate(prompt, refs = []) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ism-img-'));
    const outFile = path.join(tmp, 'out.png');
    const started = Date.now() - 1000;
    // 레퍼런스(프사) 이미지 → 임시 파일로 저장해서 codex에 첨부
    const refFiles = [];
    for (const [i, r] of (Array.isArray(refs) ? refs : []).slice(0, 3).entries()) {
        const m = String(r?.data || '').match(/^data:image\/(png|jpe?g|webp);base64,(.+)$/);
        if (!m) continue;
        const f = path.join(tmp, `ref${i + 1}.${m[1].replace('jpeg', 'jpg')}`);
        try { fs.writeFileSync(f, Buffer.from(m[2], 'base64')); refFiles.push({ f, name: String(r.name || '').slice(0, 60) }); } catch { /* ignore */ }
    }
    const refText = refFiles.length ? [
        '',
        'Reference images are attached: ' + refFiles.map((r, i) => `image ${i + 1} = ${r.name || 'a person'}'s profile picture`).join('; ') + '.',
        'For each depicted person with a reference, preserve their facial identity, facial features and hair from their own reference so they are clearly recognizable as the same person.',
        'Use the reference for face and hair only. For height, physique, muscle mass, shoulder width, body proportions, tattoos and scars, follow that person’s established textual description above, even if the reference suggests a different build. If a body feature is unspecified in text, use visible reference evidence if available, otherwise use natural proportions; do not infer physique from a face-only crop. Keep marks visible only where the pose and clothing allow. Apply the correct details to each person.',
        'But make a NEW photo exactly as described (pose, outfit, place, framing) — do not copy the reference picture itself. If the reference is a drawing, keep the person recognizable but render them as described.',
    ] : [];
    const task = [
        'Use your built-in image_gen tool to generate exactly ONE image from the description below.',
        `Then copy the generated image file to ${outFile} . Do not ask questions, do not edit anything else, do not explain.`,
        '',
        `Image description: ${prompt}`,
        '',
        'Default look (unless the description says otherwise): a candid, realistic photo taken on a smartphone and sent in a text message — natural light, casual framing, not a studio shot, no text overlays, no borders.',
        'Poses are natural and low-key, like a quick everyday snap a normal person sends a friend: relaxed posture, simple framing, a small natural expression.',
        'Every person in the photo looks very attractive — beautiful or handsome face, flattering angle and light, well-groomed — while still looking like a real phone photo of that person.',
        'For depicted adult men, default to tall stature, broad shoulders, a small face, long legs and a well-proportioned, model-like build when compatible with their established textual physique. Explicit character-specific body details override this default. Keep realistic proportions and do not add people or change the requested framing to show the body.',
        ...refText,
    ].join('\n');
    try {
        const args = ['exec', '--skip-git-repo-check', '-s', 'workspace-write', '-C', tmp, '-c', 'model_reasoning_effort="low"'];
        for (const r of refFiles) args.push(`--image=${r.f}`);
        args.push('--', task);
        const r = await run(args, { cwd: tmp });
        let file = fs.existsSync(outFile) ? outFile : newestGenerated(started);
        if (!file) throw new Error('이미지가 만들어지지 않았어요: ' + r.out.trim().split('\n').slice(-6).join(' | ').slice(0, 400));
        const buf = fs.readFileSync(file);
        const ext = path.extname(file).slice(1).toLowerCase().replace('jpg', 'jpeg');
        return { mime: `image/${ext || 'png'}`, data: buf.toString('base64') };
    } finally {
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
}

/** 사진 설명 (메인 API가 사진을 못 볼 때 대신 봐줌) */
async function describe(data) {
    const m = String(data || '').match(/^data:image\/(png|jpe?g|webp|gif);base64,(.+)$/);
    if (!m) throw new Error('image data is invalid');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ism-see-'));
    const img = path.join(tmp, 'photo.' + m[1].replace('jpeg', 'jpg'));
    const out = path.join(tmp, 'answer.txt');
    try {
        fs.writeFileSync(img, Buffer.from(m[2], 'base64'));
        const task = 'Look at the attached photo (someone sent it in a text message). Describe what is actually in it in 2-4 plain English sentences: the main subject, notable details (objects, text you can read, food, place, people and what they are doing, mood, time of day). No intro, no guessing beyond what is visible. Do not use any tools, do not create files; just answer.';
        const r = await run(['exec', '--skip-git-repo-check', '-s', 'read-only', '-C', tmp, '-c', 'model_reasoning_effort="low"', `--image=${img}`, `--output-last-message=${out}`, '--', task], { cwd: tmp, timeout: 120000 });
        let text = fs.existsSync(out) ? fs.readFileSync(out, 'utf8').trim() : '';
        if (!text) throw new Error('사진 설명을 못 받았어요: ' + r.out.trim().split('\n').slice(-4).join(' | ').slice(0, 300));
        return text.slice(0, 1200);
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
        res.json({ ok: r.code === 0, version: r.out.trim().slice(0, 80), login: st.out.trim().slice(0, 120), pluginVersion: PLUGIN_VERSION });
    });
    router.post('/generate', async (req, res) => {
        const body = await readJson(req);
        const prompt = String(body?.prompt || '').trim().slice(0, 2000);
        if (!prompt) { res.status(400).json({ error: 'prompt is empty' }); return; }
        const refs = Array.isArray(body?.refs) ? body.refs : [];
        const job = chain.then(() => generate(prompt, refs));
        chain = job.catch(() => {});
        try {
            res.json(await job);
        } catch (e) {
            console.warn('[imessage-img]', e?.message || e);
            res.status(500).json({ error: String(e?.message || e) });
        }
    });
    router.post('/describe', async (req, res) => {
        const body = await readJson(req);
        try {
            res.json({ text: await describe(body?.image) });
        } catch (e) {
            console.warn('[imessage-img] describe', e?.message || e);
            res.status(500).json({ error: String(e?.message || e) });
        }
    });
    console.log('[imessage-img] ready (Codex CLI image_gen + describe)');
}

export async function exit() { /* nothing */ }
