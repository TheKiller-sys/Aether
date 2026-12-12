import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

export const SECRET_FILENAMES = Object.freeze([
    '.env', '.env.local', '.env.development', '.env.development.local',
    '.env.production', '.env.production.local', '.env.test', '.env.test.local',
    '.npmrc', '.netrc', '.pgpass', '.htpasswd', '.git-credentials',
    'id_rsa', 'id_ed25519', 'id_ecdsa',
    'credentials', 'credentials.json', 'secrets', 'secrets.json',
]);

const EXAMPLE_RE = /\.(example|sample|template|dist|defaults)$/i;
const SECRET_EXT_RE = /\.(pem|key|p12|pfx|keystore|jks|ppk|asc)$/i;
const SECRET_NAME_RE = /^(secrets?|credentials?)([.-].*)?$/i;

export function isSecretPath(relPath) {
    const raw = String(relPath || '');
    if (!raw) return false;
    const base = path.basename(raw.replace(/\\/g, '/')).toLowerCase();
    if (!base || EXAMPLE_RE.test(base)) return false;
    if (SECRET_FILENAMES.includes(base)) return true;
    if (/^\.env(\..+)?$/.test(base)) return true;
    if (SECRET_EXT_RE.test(base) || SECRET_NAME_RE.test(base)) return true;
    const normalized = raw.replace(/\\/g, '/').toLowerCase();
    return /(^|\/)\.aws\/credentials$/.test(normalized)
        || /(^|\/)\.ssh\/(id_[a-z0-9_]+)$/.test(normalized);
}

export function maskValue(value) {
    const text = value === null || value === undefined ? '' : String(value);
    if (text.length === 0) return '<empty>';
    const digest = crypto.createHash('sha1').update(text, 'utf8').digest('hex').slice(0, 8);
    return `<redacted:${digest}:len${text.length}>`;
}

export function parseEnvFile(content) {
    const entries = [];
    const lines = String(content || '').split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
        const match = lines[index].match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/);
        if (!match) continue;
        let value = match[2].trim();
        const quote = value[0];
        if ((quote === '"' || quote === "'") && value.endsWith(quote) && value.length >= 2) {
            value = value.slice(1, -1);
        }
        entries.push({ key: match[1], value, line: index + 1 });
    }
    return entries;
}

export function maskEnvFile(content) {
    return String(content || '')
        .split(/\r?\n/)
        .map(line => {
            const match = line.match(/^(\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*)(.*)$/);
            if (!match) return line;
            const value = match[3].trim().replace(/^(['"])(.*)\1$/, '$2');
            return `${match[1]}${maskValue(value)}`;
        })
        .join('\n');
}

export function redactSecrets(text) {
    return String(text || '')
        .replace(/((?:api[_-]?key|token|password|passwd|secret|bearer)\s*[=:]\s*)(\S+)/gi, '$1<redacted>')
        .replace(/((--[^\s=]*(?:token|auth|registry|pass(?:word)?)[^\s=]*=))\S+/gi, '$1<redacted>')
        .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1<redacted>@')
        .replace(/(bearer\s+)(\S+)/gi, '$1<redacted>');
}

export function readProjectEnv(rootAbs) {
    const env = Object.create(null);
    if (!rootAbs) return env;
    const root = fs.realpathSync(rootAbs);
    for (const name of ['.env', '.env.local']) {
        const file = path.join(root, name);
        if (!fs.existsSync(file)) continue;
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 262144) continue;
        const realFile = fs.realpathSync(file);
        const relative = path.relative(root, realFile);
        if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
            continue;
        }
        const content = fs.readFileSync(realFile, 'utf8');
        for (const { key, value } of parseEnvFile(content)) {
            if (!(key in env)) env[key] = value;
        }
    }
    return env;
}

export const __testing = { EXAMPLE_RE, SECRET_EXT_RE, SECRET_NAME_RE };
