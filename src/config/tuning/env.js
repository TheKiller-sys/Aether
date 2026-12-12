import path from 'path';
import { fileURLToPath } from 'url';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));

export function envStr(name, fallback = null) {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return fallback;
    return String(raw).trim() || fallback;
}

export function envInt(name, fallback) {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return fallback;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) ? n : fallback;
}

export function envFloat(name, fallback) {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return fallback;
    const n = Number.parseFloat(raw);
    return Number.isFinite(n) ? n : fallback;
}

export function envList(name, fallback) {
    const raw = process.env[name];
    if (!raw) return fallback;
    return raw.split(',').map(s => s.trim()).filter(Boolean);
}

export function envBool(name, fallback) {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return fallback;
    return raw === '1' || raw.toLowerCase() === 'true';
}

export function parseTrustProxy() {
    const raw = process.env.AGENT_TRUST_PROXY;
    if (raw === undefined || raw === '') return false;
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n) && String(n) === raw.trim()) return n;
    return raw.trim();
}

export function resolveWorkspaceRoot() {
    const envProjectRoot = process.env.AGENT_PROJECT_ROOT;
    const envWorkspaceRoot = process.env.AGENT_WORKSPACE_ROOT;

    if (envProjectRoot && !envWorkspaceRoot) {
        return path.resolve(envProjectRoot);
    }
    if (envWorkspaceRoot) {
        return path.resolve(envWorkspaceRoot);
    }
    const defaultWorkspaceRoot = process.platform === 'win32'
        ? 'D:\\SandBox Aether'
        : path.join(REPO_ROOT, 'workspace');
    return path.resolve(defaultWorkspaceRoot);
}
