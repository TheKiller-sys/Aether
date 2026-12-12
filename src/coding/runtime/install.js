import { spawn } from 'child_process';
import { buildSandboxEnv } from '../sandbox.js';

export const isWin = process.platform === 'win32';
export const isUnix = process.platform !== 'win32';

export function winQuote(arg) {
    const s = String(arg);
    return /[\s&|<>^"()]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

export function spawnPlatform(cmd, args, opts = {}) {
    if (isWin) {
        const line = [cmd, ...(args || []).map(winQuote)].join(' ');
        return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line], { ...opts, shell: false, detached: false });
    }
    return spawn(cmd, args, { ...opts, shell: false, detached: isUnix });
}

export function describeSpawnError(err, cmd) {
    return err.code === 'ENOENT'
        ? `No se encontró el binario "${cmd}" en PATH. Verifica que esté instalado y accesible desde el entorno del agente.`
        : err.message;
}

export function killProcessGroup(pid, sig = 'SIGTERM') {
    if (!pid || !Number.isInteger(pid) || pid <= 0) return;
    try {
        if (isUnix) { try { process.kill(-pid, sig); } catch (_) {} }
        else { try { spawn('taskkill', ['/pid', String(pid), '/f', '/t'], { stdio: 'ignore' }); } catch (_) {} }
        try { process.kill(pid, sig); } catch (_) {}
    } catch (_) {}
}

export async function waitProcessDead(pid, timeoutMs = 3000) {
    if (!pid || !Number.isInteger(pid) || pid <= 0) return true;
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try { process.kill(pid, 0); } catch (err) { if (err.code === 'ESRCH') return true; }
        await new Promise(r => setTimeout(r, 100));
    }
    try { process.kill(pid, 0); return false; } catch (err) { return err.code === 'ESRCH'; }
}

export function execCommand(cmd, args, cwd, timeoutMs, deps) {
    return new Promise((resolve) => {
        const t0 = Date.now();
        const res = { ok: false, exitCode: null, stdout: '', stderr: '', durationMs: 0, timedOut: false };
        let child;
        try {
            child = (deps.spawnPlatform || spawnPlatform)(cmd, args, {
                cwd,
                env: buildSandboxEnv(),
                stdio: ['ignore', 'pipe', 'pipe'],
            });
        } catch (err) {
            res.spawnError = { code: err.code || null, message: err.message };
            res.stderr = `spawn: ${(deps.describeSpawnError || describeSpawnError)(err, cmd)}`;
            res.durationMs = Date.now() - t0;
            return resolve(res);
        }
        let settled = false;
        let timer;
        const settle = (patch) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            res.durationMs = Date.now() - t0;
            Object.assign(res, patch);
            resolve(res);
        };
        timer = setTimeout(() => {
            res.timedOut = true;
            deps.log('warn', `exec timeout (${timeoutMs}ms) — matando process group de pid=${child.pid}`);
            (deps.killProcessGroup || killProcessGroup)(child.pid, 'SIGTERM');
            setTimeout(() => (deps.killProcessGroup || killProcessGroup)(child.pid, 'SIGKILL'), 2000).unref?.();
        }, timeoutMs);
        timer.unref?.();
        child.stdout.on('data', c => { res.stdout = (res.stdout + c.toString('utf8')).slice(-20000); });
        child.stderr.on('data', c => { res.stderr = (res.stderr + c.toString('utf8')).slice(-20000); });
        child.on('exit', code => settle({ exitCode: code, ok: code === 0 && !res.timedOut }));
        child.on('error', err => {
            res.spawnError = { code: err.code || null, message: err.message };
            res.stderr = `spawn error: ${(deps.describeSpawnError || describeSpawnError)(err, cmd)}`;
            settle({ ok: false });
        });
    });
}

export async function runInstall(projectRoot, deps) {
    const manifests = deps.languageManifests(projectRoot);
    if (deps.polyglotEnabled()) {
        const resolved = deps.resolveInstall(manifests);
        if (resolved) {
            const result = await execCommand(resolved.cmd, resolved.args, projectRoot, deps.installTimeoutMs(), deps);
            deps.metrics.installsRun++;
            return result;
        }
    }
    let cmd = 'npm';
    let args = ['install', '--no-audit', '--no-fund'];
    if (deps.fs.existsSync(deps.path.join(projectRoot, 'pnpm-lock.yaml'))) { cmd = 'pnpm'; args = ['install']; }
    else if (deps.fs.existsSync(deps.path.join(projectRoot, 'yarn.lock'))) { cmd = 'yarn'; args = ['install']; }
    else if (deps.fs.existsSync(deps.path.join(projectRoot, 'bun.lockb')) || deps.fs.existsSync(deps.path.join(projectRoot, 'bun.lock'))) { cmd = 'bun'; args = ['install']; }
    const r = await execCommand(cmd, args, projectRoot, deps.installTimeoutMs(), deps);
    deps.metrics.installsRun++;
    return r;
}
