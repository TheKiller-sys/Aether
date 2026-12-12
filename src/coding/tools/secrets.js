import fs from 'fs';
import path from 'path';
import { tuning } from '../../config/tuning.js';
import { resolvePath, readFileSafe, listDirSafe, deleteFileSafe } from '../sandbox.js';
import { isSecretPath, maskValue, parseEnvFile } from '../SecretPolicy.js';
import { toolLog } from './log.js';

export function regListSecrets(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'list_secrets',
        category: 'read',
        write: false,
        description:
            'Lista rutas de archivos que pueden contener secretos sin leer su contenido. ' +
            'Usa read_env para inspeccionar variables (enmascaradas por defecto).',
        parameters: {
            type: 'object',
            properties: {
                maxFiles: { type: 'integer', default: 200, minimum: 1, maximum: 1000 },
                includeExamples: { type: 'boolean', default: false },
            },
        },
        handler: ({ maxFiles = 200, includeExamples = false } = {}) => {
            const { abs: root, rel: rootRel } = resolvePath('.');
            const ignored = new Set([
                'node_modules', '.git', '.next', 'dist', 'build', 'out',
                'coverage', '.turbo', '.cache', 'vendor', 'target', '__pycache__', '.venv',
            ]);
            const requestedMax = Number(maxFiles);
            const limit = Math.min(
                Math.max(Number.isFinite(requestedMax) ? Math.trunc(requestedMax) : 200, 1),
                1000
            );
            const maxDepth = Math.min(
                Math.max(Number(tuning('sandbox.maxDirDepth', 20)) || 20, 1),
                20
            );
            const files = [];
            const inaccessible = [];
            let visited = 0;
            let truncated = false;
            const visit = (dirAbs, dirRel, depth) => {
                if (depth > maxDepth || visited >= 20000 || files.length >= limit) {
                    truncated = true;
                    return;
                }
                let entries;
                try {
                    entries = fs.readdirSync(dirAbs, { withFileTypes: true });
                } catch (error) {
                    inaccessible.push({ path: dirRel || '.', error: error.code || 'read_failed' });
                    return;
                }
                for (const entry of entries) {
                    visited += 1;
                    if (visited >= 20000 || files.length >= limit) {
                        truncated = true;
                        return;
                    }
                    if (ignored.has(entry.name)) continue;
                    const childAbs = path.join(dirAbs, entry.name);
                    const childRel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
                    if (entry.isDirectory()) {
                        visit(childAbs, childRel, depth + 1);
                        if (truncated && files.length >= limit) return;
                        continue;
                    }
                    const example = /\.(example|sample|template|dist|defaults)$/i.test(entry.name);
                    const secretPath = example
                        ? childRel.replace(/\.(example|sample|template|dist|defaults)$/i, '')
                        : childRel;
                    if (!entry.isFile() || !isSecretPath(secretPath)) continue;
                    if (example && !includeExamples) continue;
                    let size;
                    try {
                        size = fs.statSync(childAbs).size;
                    } catch (error) {
                        inaccessible.push({ path: childRel, error: error.code || 'stat_failed' });
                        continue;
                    }
                    files.push({
                        path: childRel,
                        size,
                        kind: example ? 'example' : 'secret',
                        readWith: 'read_env',
                    });
                }
            };

            visit(root, '', 0);
            return {
                ok: true,
                data: {
                    root: rootRel || '.',
                    count: files.length,
                    files,
                    truncated,
                    inaccessible: inaccessible.slice(0, 20),
                    hint: files.length === 0
                        ? 'No se detectaron archivos de secretos en el proyecto activo.'
                        : 'Usa read_env({ path }) para ver claves con valores enmascarados.',
                },
            };
        },
    });
}

export function regReadEnv(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'read_env',
        category: 'read',
        write: false,
        description:
            'Lee variables de un archivo de secretos. Enmascara valores por defecto; ' +
            'mode="reveal" requiere AGENT_CHAT_SECRETS_REVEAL=1.',
        parameters: {
            type: 'object',
            properties: {
                path: { type: 'string', default: '.env', description: 'Ruta relativa al proyecto activo.' },
                mode: { type: 'string', enum: ['masked', 'reveal'], default: 'masked' },
                keys: { type: 'array', items: { type: 'string' } },
            },
        },
        handler: async ({ path: filePath = '.env', mode = 'masked', keys = null } = {}) => {
            if (mode !== 'masked' && mode !== 'reveal') {
                return { ok: false, error: 'invalid_secret_mode' };
            }
            const { content, rel } = readFileSafe(filePath);
            if (!isSecretPath(rel)) {
                return { ok: false, error: 'not_a_secret_file' };
            }
            const revealAllowed = tuning('security.chatSecretsReveal', false) === true;
            if (mode === 'reveal' && !revealAllowed) {
                return {
                    ok: false,
                    error: 'secrets_reveal_disabled',
                    hint: 'Define AGENT_CHAT_SECRETS_REVEAL=1 (o security.chatSecretsReveal) para ver valores reales.',
                };
            }
            const filter = Array.isArray(keys) && keys.length > 0
                ? new Set(keys.filter(key => typeof key === 'string'))
                : null;
            const entries = parseEnvFile(content)
                .filter(item => !filter || filter.has(item.key))
                .map(item => ({
                    key: item.key,
                    line: item.line,
                    masked: mode !== 'reveal',
                    value: mode === 'reveal' ? item.value : maskValue(item.value),
                    length: item.value.length,
                }));

            toolLog('warn', `[secret-read] path=${rel} mode=${mode} keys=${entries.length}`);
            return {
                ok: true,
                data: {
                    path: rel,
                    mode,
                    count: entries.length,
                    entries,
                    disclaimer: mode === 'reveal'
                        ? 'Los valores reales se han enviado al modelo.'
                        : 'Valores enmascarados; el modelo no ve los secretos.',
                },
            };
        },
    });
}

export function regDeletePath(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'delete_path',
        category: 'write',
        write: true,
        description:
            'Borra un archivo o directorio dentro del proyecto activo. Bloquea rutas protegidas ' +
            'y la raíz del proyecto. Requiere confirmación.',
        parameters: {
            type: 'object',
            properties: {
                path: { type: 'string', description: 'Ruta relativa al proyecto activo.' },
                recursive: { type: 'boolean', default: true },
            },
            required: ['path'],
        },
        handler: ({ path: targetPath, recursive = true }) => {
            const protectedPaths = new Set([
                '.git', '.github', 'node_modules', 'src', 'app', 'pages', 'public',
                'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock',
                'tsconfig.json', 'next.config.js', 'next.config.mjs', 'vite.config.js',
                'vite.config.ts', 'README.md', '.env', '.env.local',
            ]);
            const { abs, rel } = resolvePath(targetPath, { forWrite: true });
            const segments = rel.split(/[\\/]/).filter(Boolean);
            if (segments.length === 0) {
                return { ok: false, error: 'delete_root_blocked: no se permite borrar la raíz del proyecto' };
            }
            const blocked = segments.find(segment => protectedPaths.has(segment.toLowerCase()));
            if (blocked) {
                return { ok: false, error: `delete_protected_path: "${blocked}" está protegido` };
            }
            if (!fs.existsSync(abs)) return { ok: false, error: `not_found: ${rel}` };
            const stat = fs.lstatSync(abs);
            if (stat.isSymbolicLink()) return { ok: false, error: 'delete_symlink_blocked' };
            if (stat.isDirectory() && !recursive) {
                return { ok: false, error: 'is_directory: usa recursive=true' };
            }
            const topLevelEntries = stat.isDirectory() ? fs.readdirSync(abs).length : 1;
            try {
                fs.rmSync(abs, {
                    recursive: stat.isDirectory(),
                    force: false,
                    maxRetries: 3,
                    retryDelay: 100,
                });
            } catch (error) {
                return { ok: false, error: `delete_failed: ${error.message}` };
            }
            return {
                ok: true,
                data: { path: rel, recursive: stat.isDirectory(), topLevelEntries },
            };
        },
    });
}

