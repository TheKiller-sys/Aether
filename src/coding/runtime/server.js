import net from 'net';
import path from 'path';
import { resolveDevCommand } from '../LanguageProfiles.js';
import { killProcessGroup, spawnPlatform, describeSpawnError, waitProcessDead } from './install.js';
import { buildSandboxEnv } from '../sandbox.js';

export async function findFreePort(start, end, excludePorts = []) {
    const exclude = new Set(excludePorts.map(Number));
    for (let port = start; port <= end; port++) {
        if (exclude.has(port)) continue;
        const free = await new Promise(resolve => {
            const server = net.createServer();
            server.unref();
            server.once('error', () => resolve(false));
            server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
        });
        if (free) return port;
    }
    return null;
}

export async function probeHttp(port, timeoutMs = 1500) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(`http://127.0.0.1:${port}/`, { signal: controller.signal, headers: { 'User-Agent': 'aethercode-probe' } });
        return response.status > 0;
    } catch (_) { return false; }
    finally { clearTimeout(timer); }
}

export async function pollUntilUp(port, timeoutMs, isCancelled = () => false) {
    const startedAt = Date.now();
    while (!isCancelled() && Date.now() - startedAt < timeoutMs) {
        if (await probeHttp(port)) return true;
        await new Promise(resolve => setTimeout(resolve, 400));
    }
    return false;
}

export function projectPortRange(deps) {
    const start = Number(deps.tuning('sandbox.projectPortRangeStart', 3001));
    const end = Number(deps.tuning('sandbox.projectPortRangeEnd', 3006));
    return Number.isInteger(start) && Number.isInteger(end) && start > 0 && end <= 65535 && start <= end
        ? { start, end } : { start: 3001, end: 3006 };
}

export function detectDevCommand(projectRoot, polyglotEnabled, deps) {
    if (polyglotEnabled) return resolveDevCommand(deps.languageManifests(projectRoot));
    const denoJsonPath = ['deno.json', 'deno.jsonc'].map(f => deps.path.join(projectRoot, f)).find(deps.fs.existsSync);
    if (denoJsonPath) {
        try {
            const raw = deps.fs.readFileSync(denoJsonPath, 'utf8').replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
            const tasks = JSON.parse(raw).tasks || {};
            for (const name of ['dev', 'start', 'serve']) if (tasks[name]) return { cmd: 'deno', args: ['task', name] };
        } catch (_) {}
        for (const f of ['main.ts', 'mod.ts', 'server.ts']) if (deps.fs.existsSync(deps.path.join(projectRoot, f))) return { cmd: 'deno', args: ['run', '-A', f] };
        return null;
    }
    const pkgPath = deps.path.join(projectRoot, 'package.json');
    if (!deps.fs.existsSync(pkgPath)) return null;
    let runner = 'npm';
    if (deps.fs.existsSync(deps.path.join(projectRoot, 'pnpm-lock.yaml'))) runner = 'pnpm';
    else if (deps.fs.existsSync(deps.path.join(projectRoot, 'yarn.lock'))) runner = 'yarn';
    else if (deps.fs.existsSync(deps.path.join(projectRoot, 'bun.lockb')) || deps.fs.existsSync(deps.path.join(projectRoot, 'bun.lock'))) runner = 'bun';
    try {
        const pkg = JSON.parse(deps.fs.readFileSync(pkgPath, 'utf8'));
        const scripts = pkg.scripts || {};
        const depsMap = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
        const isNext = !!depsMap.next, isVite = !!depsMap.vite || !!depsMap['@vitejs/plugin-react'], isSvelteKit = !!depsMap['@sveltejs/kit'];
        const isFramework = isNext || isVite || isSvelteKit;
        const buildCmd = name => runner === 'pnpm' ? { cmd: 'pnpm', args: ['run', name] } : runner === 'yarn' ? { cmd: 'yarn', args: [name] } : runner === 'bun' ? { cmd: 'bun', args: ['run', name] } : { cmd: 'npm', args: ['run', name] };
        if (isFramework && scripts.dev) return buildCmd('dev');
        if (isFramework && !scripts.dev) {
            if (isNext) return { cmd: 'npx', args: ['next', 'dev'] };
            if (isVite) return { cmd: 'npx', args: ['vite'] };
            if (isSvelteKit) return { cmd: 'npx', args: ['vite', 'dev'] };
        }
        const hasProdBuild = deps.fs.existsSync(deps.path.join(projectRoot, '.next')) || deps.fs.existsSync(deps.path.join(projectRoot, 'dist')) || deps.fs.existsSync(deps.path.join(projectRoot, 'build')) || deps.fs.existsSync(deps.path.join(projectRoot, '.svelte-kit', 'output'));
        if (scripts.start && (!isFramework || hasProdBuild)) return buildCmd('start');
        if (scripts.dev) return buildCmd('dev');
        if (scripts.serve) return buildCmd('serve');
        if (scripts.preview) return buildCmd('preview');
    } catch (_) {}
    return null;
}

export async function startServer(projectRoot, stack, polyglotEnabled, options, deps) {
    const devCmd = detectDevCommand(projectRoot, polyglotEnabled, deps);
    if (!devCmd) return { ok: false, error: 'No hay script dev/start en package.json', stdout: '', stderr: '', command: null, durationMs: 0, pid: null, url: null, port: null };
    const { start, end } = projectPortRange(deps);
    const freePort = await findFreePort(start, end, options.excludePorts || []);
    if (!freePort) return { ok: false, error: `No hay puertos libres en rango ${start}-${end}. Cierra procesos ocupando esos puertos o amplía PORT_RANGE.`, stdout: '', stderr: '', command: null, durationMs: 0, pid: null, url: null, port: null };
    const frameworkName = String(stack?.framework || '').toLowerCase();
    const isNext = frameworkName.startsWith('next') || devCmd.cmd === 'npx' && devCmd.args[0] === 'next';
    const isVite = ['react','vue','svelte','sveltekit'].includes(frameworkName) || frameworkName.includes('vite') || devCmd.cmd === 'npx' && devCmd.args[0] === 'vite';
    let cmd = devCmd.cmd, args = devCmd.args.slice();
    if (polyglotEnabled && !isNext && !isVite) {
        args = args.map(arg => String(arg).replace(/127\.0\.0\.1:8000/g, `127.0\.0\.1:${freePort}`).replace(/8000/g, String(freePort)));
        if (cmd === 'mvn' && args[0] === 'spring-boot:run') args.push(`-Dspring-boot.run.arguments=--server.port=${freePort}`);
    }
    if (isNext) { cmd = 'npx'; args = ['next', 'dev', '-p', String(freePort)]; }
    else if (isVite) {
        if (cmd === 'npm' && args[0] === 'run') args = [...args, '--', '--port', String(freePort)];
        else if (cmd === 'pnpm' && args[0] === 'run') args = [...args, '--port', String(freePort)];
        else if (cmd === 'yarn' && args[0] === 'dev') args = [...args, '--port', String(freePort)];
        else { const i = args.indexOf('--port'); if (i >= 0) args[i + 1] = String(freePort); else args.push('--port', String(freePort)); }
    }
    const startupTimeout = deps.startupTimeoutMs();
    const t0 = Date.now();
    const result = { ok: false, command: `${cmd} ${args.join(' ')}`, port: freePort, url: null, pid: null, stdout: '', stderr: '', durationMs: 0, error: null, attemptedPort: freePort };
    deps.log('info', `server starting: ${result.command} (port=${freePort}, timeout=${startupTimeout}ms)`);
    return new Promise(resolve => {
        let child, settled = false;
        const finish = patch => {
            if (settled) return;
            settled = true;
            result.durationMs = Date.now() - t0;
            Object.assign(result, patch);
            if (result.ok && child?.pid) {
                result.pid = child.pid;
                deps.setActiveServer({ pid: child.pid, startedAt: Date.now(), port: freePort });
                deps.metrics.serversStarted++;
                deps.log('ok', `server started on ${result.url} (pid=${child.pid}, ${result.durationMs}ms)`);
            } else if (!result.ok) { deps.metrics.serversFailed++; deps.log('warn', `server FAILED: ${result.error || 'unknown'} (${result.durationMs}ms)`); }
            resolve(result);
        };
        try { child = spawnPlatform(cmd, args, { cwd: projectRoot, env: buildSandboxEnv({ PORT: String(freePort) }), stdio: ['ignore','pipe','pipe'] }); }
        catch (err) { finish({ ok: false, error: `spawn: ${describeSpawnError(err, cmd)}` }); return; }
        const onChunk = chunk => {
            if (/EADDRINUSE|address already in use/i.test(chunk.toString('utf8'))) {
                finish({ ok: false, error: `EADDRINUSE en puerto ${freePort}. Reintentar con otro puerto.`, eaddrinuse: true, retryPort: freePort + 1 });
                killProcessGroup(child.pid, 'SIGKILL');
            }
        };
        child.stdout.on('data', chunk => { result.stdout = (result.stdout + chunk.toString('utf8')).slice(-16000); onChunk(chunk); });
        child.stderr.on('data', chunk => { result.stderr = (result.stderr + chunk.toString('utf8')).slice(-16000); onChunk(chunk); });
        child.on('exit', code => {
            if (settled) {
                result._diedAfterStart = { code, at: Date.now() };
                return;
            }
            const tail = String(result.stderr || '').slice(-2000).trim();
            finish({
                ok: false,
                exitCode: code,
                error: code === 0
                    ? `Servidor terminó limpiamente (código 0) antes de exponer HTTP${tail ? ` · stderr: ${tail}` : ''}`
                    : `Servidor salió (código ${code})${tail ? ` · stderr: ${tail}` : ''}`,
            });
        });
        child.on('error', err => !settled && finish({ ok: false, error: `spawn: ${describeSpawnError(err, cmd)}` }));
        (async () => {
            const up = await pollUntilUp(freePort, startupTimeout, () => settled);
            if (up && child.exitCode === null && !child.killed) finish({ ok: true, url: `http://127.0.0.1:${freePort}` });
            else if (up) { finish({ ok: false, error: `Puerto ${freePort} responde pero el child no vive (server ajeno)`, eaddrinuse: true, attemptedPort: freePort, retryPort: freePort + 1 }); killProcessGroup(child.pid, 'SIGKILL'); }
            else if (!settled) { finish({ ok: false, error: `Timeout ${startupTimeout}ms esperando HTTP en puerto ${freePort}` }); killProcessGroup(child.pid, 'SIGTERM'); setTimeout(() => killProcessGroup(child.pid, 'SIGKILL'), 2000).unref?.(); }
        })();
    });
}

export async function stopServer(pid, deps) {
    if (!pid) return;
    deps.log('info', `stopping server pid=${pid}`);
    killProcessGroup(pid, 'SIGTERM');
    let died = await waitProcessDead(pid, 1500);
    if (!died) {
        killProcessGroup(pid, 'SIGKILL');
        died = await waitProcessDead(pid, 1500);
        if (!died) { deps.metrics.serverKillFailed++; deps.log('error', `server pid=${pid} NO murió tras SIGKILL`); }
    }
    deps.setActiveServer(null);
}

export function discoverRoutes(projectRoot, stack, deps) {
    const routes = new Set(['/']);
    const fw = String(stack?.framework || '').toLowerCase();
    const isNext = fw.startsWith('nextjs') || fw.startsWith('next');
    if (isNext) {
        for (const dir of ['app', 'src/app']) {
            const abs = deps.path.join(projectRoot, dir);
            if (deps.fs.existsSync(abs)) walkNextApp(abs, '', routes, deps.fs);
        }
        for (const dir of ['pages', 'src/pages']) {
            const abs = deps.path.join(projectRoot, dir);
            if (deps.fs.existsSync(abs)) walkNextPages(abs, '', routes, deps.fs);
        }
    }
    return [...routes].sort((a,b) => a.length-b.length).slice(0, deps.tuning('verifier.runtime.maxRoutes', 20));
}

function walkNextApp(dir, prefix, routes, fs) {
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
        if (entry.name.startsWith('_') || entry.name === 'api') continue;
        if (entry.name.startsWith('[')) continue;
        const abs = path.join(dir, entry.name);
        if (entry.name.startsWith('(') && entry.name.endsWith(')')) { if (entry.isDirectory()) walkNextApp(abs, prefix, routes, fs); continue; }
        if (entry.isDirectory()) walkNextApp(abs, prefix + '/' + entry.name, routes, fs);
        else if (/^page\.(tsx|jsx|ts|js)$/.test(entry.name)) routes.add(prefix || '/');
    }
}
function walkNextPages(dir, prefix, routes, fs) {
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
        if (entry.name.startsWith('_') || entry.name === 'api' || entry.name.startsWith('[')) continue;
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) walkNextPages(abs, prefix + '/' + entry.name, routes, fs);
        else if (/\.(tsx|jsx|ts|js)$/.test(entry.name)) { const name = entry.name.replace(/\.(tsx|jsx|ts|js)$/,''); routes.add(name === 'index' ? (prefix || '/') : (prefix ? prefix : '') + '/' + name); }
    }
}

export async function httpCheck(baseUrl, routes, deps) {
    const checks = [], timeoutMs = deps.httpTimeoutMs();
    for (const route of routes) {
        const url = baseUrl.replace(/\/$/, '') + route;
        deps.metrics.httpChecks++;
        const c = { url, route, ok:false, status:0, bodyLength:0, bodySnippet:'', extractedText:'', empty:false, error:null, redirects:0 };
        try {
            let currentUrl = url, finalR = null;
            for (let i = 0; i <= 3; i++) {
                const ctrl = new AbortController();
                const timer = setTimeout(() => ctrl.abort(), timeoutMs);
                let r;
                try { r = await fetch(currentUrl, { signal:ctrl.signal, redirect:'manual', headers:{'User-Agent':'aethercode/2.6.0-runtime'} }); }
                finally { clearTimeout(timer); }
                finalR = r;
                if (r.status >= 300 && r.status < 400) {
                    const loc = r.headers.get('location');
                    if (!loc) break;
                    try { currentUrl = new URL(loc, currentUrl).toString(); } catch (_) { break; }
                    c.redirects++; continue;
                }
                break;
            }
            if (!finalR) { c.error='no_response'; deps.metrics.httpErrors++; checks.push(c); continue; }
            c.status = finalR.status;
            let body = ''; try { body = await finalR.text(); } catch (_) {}
            c.bodyLength = body.length; c.bodySnippet = body.substring(0,800); c.extractedText = extractText(body).substring(0,1200);
            c.ok = finalR.status >= 200 && finalR.status < 400 && body.trim().length > 0;
            c.empty = finalR.status >= 200 && finalR.status < 400 && body.trim().length === 0;
            if (!c.ok) { deps.metrics.httpErrors++; deps.log('warn', `http ${c.status} ${c.empty?'(empty body)':''} → ${url}`); }
        } catch (err) { c.error = err.name === 'AbortError' ? 'timeout' : err.message; deps.metrics.httpErrors++; deps.log('warn', `http throw ${url}: ${c.error}`); }
        checks.push(c);
    }
    return { ok: checks.every(c=>c.ok), checks };
}

export function extractText(html) {
    if (!html) return '';
    return html.replace(/<script[\s\S]*?<\/script>/gi,' ').replace(/<style[\s\S]*?<\/style>/gi,' ').replace(/<noscript[\s\S]*?<\/noscript>/gi,' ').replace(/<svg[\s\S]*?<\/svg>/gi,' ').replace(/<[^>]+>/g,' ').replace(/&nbsp;/g,' ').replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/\s+/g,' ').trim();
}
