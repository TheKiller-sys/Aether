import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { tuning } from '../config/tuning.js';
import { projectManager } from './ProjectManager.js';
import { spawnPlatform, killTree } from './processSpawn.js';
import { parseShellCommand } from '../coding/sandbox.js';
import { readProjectEnv } from '../coding/SecretPolicy.js';
import { buildSandboxEnv } from '../coding/sandbox.js';

const MAX_BUFFER_BYTES = 200 * 1024;
const MAX_WRITE_BYTES = 64 * 1024;

class RingBuffer {
    constructor(maxBytes) {
        this.maxBytes = maxBytes;
        this.chunks = [];
        this.startOffset = 0;
        this.endOffset = 0;
    }

    append(value) {
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
        if (chunk.length === 0) return;
        this.chunks.push({ start: this.endOffset, data: chunk });
        this.endOffset += chunk.length;

        while (this.endOffset - this.startOffset > this.maxBytes && this.chunks.length > 0) {
            const overflow = this.endOffset - this.startOffset - this.maxBytes;
            const first = this.chunks[0];
            if (overflow >= first.data.length) {
                this.chunks.shift();
                this.startOffset = first.start + first.data.length;
            } else {
                first.data = first.data.subarray(overflow);
                first.start += overflow;
                this.startOffset += overflow;
            }
        }
    }

    read(since = 0) {
        const offset = Number.isSafeInteger(since) && since >= 0 ? since : 0;
        const actualStart = Math.max(offset, this.startOffset);
        const parts = [];
        for (const chunk of this.chunks) {
            const chunkEnd = chunk.start + chunk.data.length;
            if (chunkEnd <= actualStart) continue;
            const startInChunk = Math.max(0, actualStart - chunk.start);
            parts.push(chunk.data.subarray(startInChunk));
        }
        return {
            output: Buffer.concat(parts).toString('utf8'),
            since: actualStart,
            next: this.endOffset,
            truncated: offset < this.startOffset,
        };
    }
}

function isWithin(root, candidate) {
    const relative = path.relative(root, candidate);
    return relative === '' ||
        (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function _defaultShell() {
    return process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
}

export class TerminalManager {
    constructor() {
        this.terminals = new Map();
        this.byProject = new Map();
        this._counter = 0;
    }

    initialize() { return true; }

    async _resolveProjectCwd(projectId, cwd = '.') {
        if (!projectManager.isInitialized()) {
            throw new Error('ProjectManager no está inicializado');
        }
        const project = projectManager.get(projectId);
        if (!project) throw new Error(`proyecto no encontrado: ${projectId}`);
        const root = await fs.promises.realpath(project.path);
        const requested = path.isAbsolute(cwd) ? path.resolve(cwd) : path.resolve(root, cwd);
        const realCwd = await fs.promises.realpath(requested);
        const stat = await fs.promises.stat(realCwd);
        if (!stat.isDirectory() || !isWithin(root, realCwd)) {
            throw new Error('cwd debe ser un directorio dentro del proyecto');
        }
        return { project, root, cwd: realCwd };
    }

    async spawn({ projectId = projectManager.getActiveId(), cwd = '.', shell } = {}) {
        if (!projectId) throw new Error('projectId requerido');
        const { root, cwd: resolvedCwd } = await this._resolveProjectCwd(projectId, cwd);
        const projectTerminals = this.byProject.get(projectId) || new Set();
        const maxPerProject = Math.max(1, Number(tuning('terminal.maxPerProject', 5)) || 5);
        const runningCount = [...projectTerminals]
            .filter(id => this.terminals.get(id)?.status === 'running').length;
        if (runningCount >= maxPerProject) {
            throw new Error(`límite de terminales alcanzado (${maxPerProject})`);
        }
        while (projectTerminals.size >= maxPerProject * 2) {
            const oldestStopped = [...projectTerminals]
                .find(id => this.terminals.get(id)?.status !== 'running');
            if (!oldestStopped) break;
            projectTerminals.delete(oldestStopped);
            this.terminals.delete(oldestStopped);
        }

        let command = _defaultShell();
        let args = process.platform === 'win32' ? ['/Q'] : [];
        if (shell !== undefined && shell !== null && shell !== '') {
            const parsed = parseShellCommand(shell);
            command = parsed.binary;
            args = parsed.args;
        }

        this._counter++;
        const id = `term_${Date.now()}_${this._counter}_${Math.random().toString(36).slice(2, 8)}`;
        const isShellBinary = /^(cmd(\.exe)?|powershell(\.exe)?|pwsh(\.exe)?|bash(\.exe)?|sh)$/i.test(command);
        const projectEnv = readProjectEnv(root);
        const spawnOptions = {
            cwd: resolvedCwd,
            windowsHide: true,
            detached: process.platform !== 'win32',
            stdio: ['pipe', 'pipe', 'pipe'],
            env: buildSandboxEnv(projectEnv),
        };
        const child = process.platform === 'win32' && !isShellBinary
            ? spawnPlatform(command, args, spawnOptions)
            : spawn(command, args, { ...spawnOptions, shell: false });

        const terminal = {
            id,
            projectId,
            cwd: resolvedCwd,
            projectRoot: root,
            shell: command,
            pid: child.pid || null,
            createdAt: Date.now(),
            buffer: new RingBuffer(MAX_BUFFER_BYTES),
            errBuffer: new RingBuffer(MAX_BUFFER_BYTES),
            status: 'running',
            exitCode: null,
            child,
            lastError: null,
        };
        this.terminals.set(id, terminal);
        projectTerminals.add(id);
        this.byProject.set(projectId, projectTerminals);

        child.stdout.on('data', data => terminal.buffer.append(data));
        child.stderr.on('data', data => terminal.errBuffer.append(data));
        child.on('error', error => {
            terminal.lastError = error.message;
            if (terminal.status === 'running') terminal.status = 'exited';
        });
        child.on('exit', code => {
            terminal.exitCode = code;
            if (terminal.status === 'running') {
                terminal.status = 'exited';
            }
        });

        try {
            await new Promise((resolve, reject) => {
                child.once('spawn', resolve);
                child.once('error', reject);
            });
        } catch (error) {
            this.terminals.delete(id);
            projectTerminals.delete(id);
            if (projectTerminals.size === 0) this.byProject.delete(projectId);
            throw error;
        }

        return this._serialize(terminal);
    }

    write(id, data) {
        const terminal = this.get(id);
        if (!terminal) throw new Error('terminal no encontrado');
        if (terminal.status !== 'running' || !terminal.child.stdin.writable) {
            throw new Error('terminal no está en ejecución');
        }
        if (typeof data !== 'string' || Buffer.byteLength(data, 'utf8') > MAX_WRITE_BYTES) {
            throw new Error(`data debe ser texto de hasta ${MAX_WRITE_BYTES} bytes`);
        }
        return new Promise((resolve, reject) => {
            terminal.child.stdin.write(data, 'utf8', error => {
                if (error) reject(error);
                else resolve({ id, writtenBytes: Buffer.byteLength(data, 'utf8') });
            });
        });
    }

    read(id, { since = 0, stderrSince = since } = {}) {
        const terminal = this.get(id);
        if (!terminal) throw new Error('terminal no encontrado');
        const stdout = terminal.buffer.read(since);
        const stderr = terminal.errBuffer.read(stderrSince);
        return {
            ...this._serialize(terminal),
            ...stdout,
            stderr: stderr.output,
            stderrSince: stderr.since,
            stderrNext: stderr.next,
            stderrTruncated: stderr.truncated,
            lastError: terminal.lastError,
        };
    }

    resize(id, cols, rows) {
        if (!this.get(id)) throw new Error('terminal no encontrado');
        return {
            ok: false,
            error: 'resize no disponible sin PTY',
            cols,
            rows,
        };
    }

    async kill(id) {
        const terminal = this.get(id);
        if (!terminal) throw new Error('terminal no encontrado');
        if (terminal.status !== 'running') return this._serialize(terminal);
        try { terminal.child.stdin.end(); } catch (_) {}

        if (terminal.pid && process.platform === 'win32') {
            await new Promise((resolve, reject) => {
                if (terminal.child.exitCode !== null) return resolve();
                const onExit = () => {
                    clearTimeout(timer);
                    resolve();
                };
                const timer = setTimeout(() => {
                    terminal.child.removeListener('exit', onExit);
                    reject(new Error(`No se pudo detener el árbol de procesos de la terminal ${id}`));
                }, 5000);
                terminal.child.once('exit', onExit);
                killTree(terminal.pid);
            });
        } else if (terminal.pid) {
            killTree(terminal.pid, 'SIGTERM');
            await new Promise(resolve => setTimeout(resolve, 250));
            killTree(terminal.pid, 'SIGKILL');
        } else {
            try { terminal.child.kill('SIGKILL'); } catch (_) {}
        }

        if (terminal.child.exitCode === null) terminal.status = 'killed';
        return this._serialize(terminal);
    }

    async killAll(projectId = null) {
        const ids = projectId
            ? [...(this.byProject.get(projectId) || [])]
            : [...this.terminals.keys()];
        const results = [];
        for (const id of ids) results.push(await this.kill(id));
        return results;
    }

    list(projectId = projectManager.getActiveId()) {
        const ids = projectId
            ? [...(this.byProject.get(projectId) || [])]
            : [...this.terminals.keys()];
        return ids.map(id => this._serialize(this.terminals.get(id))).filter(Boolean);
    }

    get(id) {
        return this.terminals.get(id) || null;
    }

    _serialize(terminal) {
        if (!terminal) return null;
        return {
            id: terminal.id,
            projectId: terminal.projectId,
            cwd: terminal.cwd,
            shell: terminal.shell,
            pid: terminal.pid,
            createdAt: terminal.createdAt,
            status: terminal.status,
            exitCode: terminal.exitCode,
            lastError: terminal.lastError,
        };
    }

    reset() {
        this.killAll().then(() => {
            this.terminals.clear();
            this.byProject.clear();
            this._counter = 0;
        }).catch(error => {
            console.error(`TerminalManager: no se pudieron cerrar todos los terminales: ${error.message}`);
        });
    }
}

export const terminalManager = new TerminalManager();
