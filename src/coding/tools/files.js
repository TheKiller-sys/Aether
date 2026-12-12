import fs from 'fs';
import path from 'path';
import { tuning } from '../../config/tuning.js';
import { projectManager } from '../../core/ProjectManager.js';
import { projectIndex } from '../ProjectIndex.js';
import { eventBus } from '../../core/EventBus.js';
import { SandboxError, resolvePath, resolveAbsoluteReadPath, resolveAbsoluteWritePath, getReadRoots, statFile, readFileSafe, writeFileSafe, deleteFileSafe, listDirSafe, mkdirSafe, touchSafe, copySafe, moveSafe, getWorkspaceRoot, getProjectRoot, runShellSafe } from '../sandbox.js';
import { isSecretPath, maskValue, parseEnvFile, redactSecrets } from '../SecretPolicy.js';
import { projectMemory } from '../ProjectMemory.js';
import { truncateOutput } from './output.js';

function _numberedLines(content, offset = 1, limit = 200) {
    const lines = content.split('\n');
    const start = Math.max(0, offset - 1);
    const end = Math.min(lines.length, start + limit);
    const out = [];
    for (let i = start; i < end; i++) {
        out.push(`${i + 1}\t${lines[i]}`);
    }
    return {
        lines: out,
        startLine: start + 1,
        endLine: end,
        totalLines: lines.length,
        truncated: end < lines.length,
    };
}

// Recorta el contenido devuelto por read_file respetando el tope de caracteres
// configurado. Devuelve el texto y cuántas líneas se pudieron entregar.
function _capReadContent(lines, maxChars) {
    const full = lines.join('\n');
    if (!Number.isFinite(maxChars) || maxChars <= 0) return { content: full, lines: lines.length, truncatedByChars: false };
    if (full.length <= maxChars) return { content: full, lines: lines.length, truncatedByChars: false };
    const out = [];
    let used = 0;
    for (const line of lines) {
        const cost = line.length + (out.length ? 1 : 0);
        if (used + cost > maxChars) break;
        out.push(line);
        used += cost;
    }
    if (out.length === 0) {
        return { content: truncateOutput(lines[0] || '', maxChars), lines: out.length, truncatedByChars: true };
    }
    return { content: out.join('\n'), lines: out.length, truncatedByChars: true };
}

function _fuzzyFindOld(content, oldStr) {
    if (!content || !oldStr) return { found: false, tried: 'none' };

    const contentLines = content.split('\n');
    const oldLines = oldStr.split('\n');

    try {
        const trimmedContentLines = contentLines.map(l => l.trim());
        const trimmedOldLines = oldLines.map(l => l.trim());
        const trimmedContentJoined = trimmedContentLines.join('\n');
        const trimmedOldJoined = trimmedOldLines.join('\n');

        const trimmedIdx = trimmedContentJoined.indexOf(trimmedOldJoined);

        if (trimmedIdx >= 0) {
            const before = trimmedContentJoined.substring(0, trimmedIdx);
            const lineOffset = before.split('\n').length - 1;
            const lineCount = trimmedOldLines.length;

            const originalBlock = contentLines
                .slice(lineOffset, lineOffset + lineCount)
                .join('\n');

            const occurrences = trimmedContentJoined.split(trimmedOldJoined).length - 1;
            if (occurrences === 1 && originalBlock.length > 0) {
                return {
                    found: true,
                    matched: originalBlock,
                    strategy: 'line-trim',
                    confidence: 0.95,
                    tried: 'line-trim',
                };
            }
            if (occurrences > 1) {
                return {
                    found: false,
                    ambiguous: true,
                    occurrences,
                    strategy: 'line-trim',
                    tried: 'line-trim (ambiguo)',
                };
            }
        }
    } catch (_) {}

    try {
        const normalizeWs = (s) => s
            .split('\n')
            .map(l => l.replace(/[ \t]+/g, ' ').trimEnd())
            .join('\n');

        const normContent = normalizeWs(content);
        const normOld = normalizeWs(oldStr);

        if (normContent !== content) {
            const normIdx = normContent.indexOf(normOld);
            if (normIdx >= 0) {
                const before = normContent.substring(0, normIdx);
                const lineOffset = before.split('\n').length - 1;
                const lineCount = normOld.split('\n').length;

                const originalBlock = contentLines
                    .slice(lineOffset, lineOffset + lineCount)
                    .join('\n');

                const occurrences = normContent.split(normOld).length - 1;
                if (occurrences === 1 && originalBlock.length > 0) {
                    return {
                        found: true,
                        matched: originalBlock,
                        strategy: 'normalized-ws',
                        confidence: 0.85,
                        tried: 'normalized-ws',
                    };
                }
                if (occurrences > 1) {
                    return {
                        found: false,
                        ambiguous: true,
                        occurrences,
                        strategy: 'normalized-ws',
                        tried: 'normalized-ws (ambiguo)',
                    };
                }
            }
        }
    } catch (_) {}

    try {
        const trimmedContentLines = contentLines.map(l => l.trim());
        const trimmedOldLines = oldLines.map(l => l.trim());
        const lowerTrimmedContent = trimmedContentLines.join('\n').toLowerCase();
        const lowerTrimmedOld = trimmedOldLines.join('\n').toLowerCase();

        const caseIdx = lowerTrimmedContent.indexOf(lowerTrimmedOld);
        if (caseIdx >= 0) {
            const before = lowerTrimmedContent.substring(0, caseIdx);
            const lineOffset = before.split('\n').length - 1;
            const lineCount = trimmedOldLines.length;

            const originalBlock = contentLines
                .slice(lineOffset, lineOffset + lineCount)
                .join('\n');

            const occurrences = lowerTrimmedContent.split(lowerTrimmedOld).length - 1;
            if (occurrences === 1 && originalBlock.length > 0) {
                return {
                    found: true,
                    matched: originalBlock,
                    strategy: 'case-insensitive',
                    confidence: 0.7,
                    tried: 'case-insensitive',
                };
            }
            if (occurrences > 1) {
                return {
                    found: false,
                    ambiguous: true,
                    occurrences,
                    strategy: 'case-insensitive',
                    tried: 'case-insensitive (ambiguo)',
                };
            }
        }
    } catch (_) {}

    return {
        found: false,
        tried: 'line-trim,normalized-ws,case-insensitive',
    };
}

export function regReadFile(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'read_file',
        category: 'read',
        write: false,
        description:
            'Lee un archivo del proyecto activo. Devuelve las líneas con número. ' +
            'Usa offset/limit para archivos grandes. Límite 4GB y 40000 líneas por llamada.',
        parameters: {
            type: 'object',
            properties: {
                path:   { type: 'string', description: 'Ruta relativa al proyecto activo' },
                offset: { type: 'number', description: 'Línea inicial (1-based)', default: 1 },
                limit:  { type: 'number', description: 'Número de líneas (máx. 40000)', default: 2000 },
                projectId: {
                    type: 'string',
                    description: 'Opcional: lee de otro proyecto sin cambiar el activo (id de list_projects).',
                },
                mode: {
                    type: 'string',
                    enum: ['masked', 'raw'],
                    default: 'masked',
                    description:
                        'masked (por defecto) enmascara valores de archivos de secretos (.env, claves). ' +
                        'raw devuelve el contenido en claro para poder editarlo con precisión.',
                },
            },
            required: ['path'],
        },
        handler: ({ path: p, offset = 1, limit = 2000, projectId = null, mode = 'masked' }) => {
            let content, rel, size, cached = false;
            try {
                const _key = String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
                // Cache de lectura solo válida para el proyecto activo.
                const _hit = projectId ? null : projectMemory.getCachedRead(_key);
                if (_hit !== null && _hit !== undefined) {
                    content = _hit; rel = _key; size = Buffer.byteLength(_hit, 'utf8'); cached = true;
                } else {
                    ({ content, rel, size } = readFileSafe(p, projectId ? { projectId } : {}));
                    if (!projectId) projectMemory.cacheRead(rel, content);
                }
            } catch (err) {
                if (err instanceof SandboxError && err.code === 'not_found') {
                    return {
                        ok: false,
                        error: 'not_found',
                        notFound: true,
                        data: {
                            notFound: true,
                            path: String(p || '').replace(/\\/g, '/'),
                            hint: 'El archivo no existe todavía. Si vas a crearlo, usa write_file.',
                        },
                    };
                }
                throw err;
            }
            const _isSecret = isSecretPath(rel);
            const _redact = _isSecret && mode !== 'raw' && tuning('security.secretRedactReadFile', true) !== false;
            if (_redact) {
                const masked = parseEnvFile(content)
                    .map(item => `${item.key}=${maskValue(item.value)}`)
                    .join('\n');
                return {
                    ok: true,
                    data: {
                        path: rel,
                        size,
                        secret: true,
                        redacted: true,
                        totalLines: masked ? masked.split('\n').length : 0,
                        content: masked,
                        hint:
                            'Archivo de secretos enmascarado. Para verlo en claro y editarlo con precisión: ' +
                            `read_file({ path: "${rel}", mode: "raw" }).`,
                    },
                };
            }
            const numbered = _numberedLines(content, offset, Math.min(tuning('sandbox.maxReadLines', 40000), limit));
            const _capped = _capReadContent(numbered.lines, tuning('sandbox.maxReadChars', 4000000));
            const _charsCut = _capped.truncatedByChars;
            const _endLine = _charsCut ? numbered.startLine + Math.max(0, _capped.lines - 1) : numbered.endLine;
            const _nextOffset = (numbered.truncated || _charsCut) ? _endLine + 1 : null;
            return {
                ok: true,
                data: {
                    path: rel, size, cached,
                    totalLines: numbered.totalLines,
                    lineCount: numbered.totalLines,
                    startLine: numbered.startLine,
                    endLine: _endLine,
                    truncated: numbered.truncated || _charsCut,
                    truncatedByChars: _charsCut || undefined,
                    nextOffset: _nextOffset,
                    secret: _isSecret || undefined,
                    redacted: _isSecret ? false : undefined,
                    hint: _charsCut
                        ? `Leíste las líneas ${numbered.startLine}-${_endLine} de ${numbered.totalLines}. ` +
                          `Cortado por el tope de ${tuning('sandbox.maxReadChars', 4000000)} caracteres: ` +
                          `llama read_file({ path: "${rel}", offset: ${_nextOffset} }). ` +
                          'NO afirmes haber leído el archivo completo.'
                        : numbered.truncated
                        ? `Leíste las líneas ${numbered.startLine}-${numbered.endLine} de ${numbered.totalLines}. ` +
                          `Faltan ${numbered.totalLines - numbered.endLine}: llama read_file({ path: "${rel}", offset: ${_nextOffset} }). ` +
                          'NO afirmes haber leído el archivo completo.'
                        : null,
                    content: _capped.content,
                },
            };
        },
    });
}

export function regReadFileAbsolute(deps) {
    const { registerTool, metrics = {} } = deps;

    registerTool({
        name: 'read_file_absolute',
        category: 'read',
        write: false,
        description:
            'Lee un archivo con RUTA ABSOLUTA fuera del proyecto activo (p. ej. el .env del servidor, ' +
            'logs de AetherCode). Restringido a AGENT_READ_ROOTS (por defecto: workspace raíz + ' +
            'instalación de AetherCode). Bloquea C:\\Windows, .ssh, .aws, claves y credenciales. ' +
            'Los archivos de secretos se devuelven enmascarados salvo que mode="raw".',
        parameters: {
            type: 'object',
            properties: {
                path:   { type: 'string', description: 'Ruta ABSOLUTA (ej: D:\\SandBox Aether\\.env)' },
                offset: { type: 'number', description: 'Línea inicial (1-based)', default: 1 },
                limit:  { type: 'number', description: 'Número de líneas (máx. 40000)', default: 2000 },
                mode:   {
                    type: 'string',
                    enum: ['masked', 'raw'],
                    default: 'masked',
                    description: 'masked (por defecto) enmascara valores de secretos; raw los muestra en claro',
                },
            },
            required: ['path'],
        },
        handler: ({ path: p, offset = 1, limit = 2000, mode = 'masked' }) => {
            let resolved;
            try {
                resolved = resolveAbsoluteReadPath(p);
            } catch (err) {
                if (err instanceof SandboxError) {
                    return {
                        ok: false,
                        error: err.code,
                        data: {
                            error: err.code,
                            message: err.message,
                            allowedRoots: getReadRoots(),
                            hint: err.code === 'not_absolute'
                                ? 'Usa read_file para rutas relativas al proyecto activo.'
                                : 'Configura AGENT_READ_ROOTS en el .env del servidor para ampliar el alcance.',
                        },
                    };
                }
                throw err;
            }

            const { abs } = resolved;
            let stat;
            try {
                stat = fs.statSync(abs);
            } catch (_) {
                return {
                    ok: false,
                    error: 'not_found',
                    notFound: true,
                    data: { notFound: true, path: abs, hint: 'El archivo no existe en esa ruta absoluta.' },
                };
            }
            if (!stat.isFile()) {
                return { ok: false, error: 'not_a_file', data: { path: abs, hint: 'La ruta no es un archivo.' } };
            }
            const maxBytes = tuning('sandbox.maxFileBytes', 4294967296);
            if (stat.size > maxBytes) {
                return {
                    ok: false,
                    error: 'file_too_large',
                    data: { path: abs, size: stat.size, maxBytes },
                };
            }
            const buf = fs.readFileSync(abs);
            if (buf.subarray(0, 8192).includes(0)) {
                return { ok: false, error: 'binary_file', data: { path: abs, hint: 'El archivo parece binario.' } };
            }
            const raw = buf.toString('utf8');
            const secret = isSecretPath(abs);
            const redacted = secret && mode !== 'raw';
            let content = raw;
            if (redacted) {
                const entries = parseEnvFile(raw);
                content = entries.length
                    ? entries.map(item => `${item.key}=${maskValue(item.value)}`).join('\n')
                    : redactSecrets(raw);
            }
            const numbered = _numberedLines(content, offset, Math.min(tuning('sandbox.maxReadLines', 40000), limit));
            const capped = _capReadContent(numbered.lines, tuning('sandbox.maxReadChars', 4000000));
            const charsCut = capped.truncatedByChars;
            const endLine = charsCut ? numbered.startLine + Math.max(0, capped.lines - 1) : numbered.endLine;
            const nextOffset = (numbered.truncated || charsCut) ? endLine + 1 : null;
            return {
                ok: true,
                data: {
                    path: abs,
                    absolute: true,
                    size: stat.size,
                    secret,
                    redacted,
                    totalLines: numbered.totalLines,
                    startLine: numbered.startLine,
                    endLine,
                    truncated: numbered.truncated || charsCut,
                    truncatedByChars: charsCut || undefined,
                    nextOffset,
                    hint: charsCut
                        ? `Leíste las líneas ${numbered.startLine}-${endLine} de ${numbered.totalLines}. ` +
                          `Cortado por el tope de ${tuning('sandbox.maxReadChars', 4000000)} caracteres: ` +
                          `llama read_file_absolute({ path: "${abs.replace(/\\/g, '\\\\')}", offset: ${nextOffset} }).`
                        : numbered.truncated
                        ? `Leíste las líneas ${numbered.startLine}-${numbered.endLine} de ${numbered.totalLines}. ` +
                          `Faltan ${numbered.totalLines - numbered.endLine}: llama read_file_absolute({ path: "${abs.replace(/\\/g, '\\\\')}", offset: ${nextOffset} }).`
                        : null,
                    content: capped.content,
                },
            };
        },
    });
}

export function regWriteFileAbsolute(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'write_file_absolute',
        category: 'write',
        write: true,
        description:
            'Crea o sobreescribe un archivo con RUTA ABSOLUTA fuera del proyecto activo ' +
            '(p. ej. el .env del servidor en D:\\SandBox Aether\\.env). ' +
            'Mismas restricciones que read_file_absolute: AGENT_READ_ROOTS + blocklist de rutas ' +
            'sensibles (C:\\Windows, .ssh, .aws, claves). No escribe en .git/ ni sobre la raíz de una root. ' +
            'Crea los directorios padres si no existen.',
        parameters: {
            type: 'object',
            properties: {
                path:    { type: 'string', description: 'Ruta ABSOLUTA (ej: D:\\SandBox Aether\\.env)' },
                content: { type: 'string', description: 'Contenido completo del archivo' },
            },
            required: ['path', 'content'],
        },
        handler: ({ path: p, content }) => {
            if (typeof content !== 'string') {
                return { ok: false, error: 'content debe ser un string' };
            }
            let resolved;
            try {
                resolved = resolveAbsoluteWritePath(p);
            } catch (err) {
                if (err instanceof SandboxError) {
                    return {
                        ok: false,
                        error: err.code,
                        data: {
                            error: err.code,
                            message: err.message,
                            allowedRoots: getReadRoots(),
                            hint: 'Configura AGENT_READ_ROOTS en el .env del servidor para ampliar el alcance.',
                        },
                    };
                }
                throw err;
            }

            const { abs } = resolved;
            const maxBytes = tuning('sandbox.maxFileBytes', 4294967296);
            const bytes = Buffer.byteLength(content, 'utf8');
            if (bytes > maxBytes) {
                return { ok: false, error: 'file_too_large', data: { path: abs, bytes, maxBytes } };
            }

            const dir = path.dirname(abs);
            if (!fs.existsSync(dir)) {
                try { fs.mkdirSync(dir, { recursive: true }); }
                catch (err) {
                    return { ok: false, error: 'mkdir_failed', data: { path: dir, message: err.message } };
                }
            }

            const existed = fs.existsSync(abs);
            try {
                fs.writeFileSync(abs, content, 'utf8');
            } catch (err) {
                return { ok: false, error: 'write_failed', data: { path: abs, message: err.message } };
            }

            try { invalidateProjectCaches?.(); } catch (_) {}

            return {
                ok: true,
                data: {
                    path: abs,
                    absolute: true,
                    bytes,
                    created: !existed,
                    overwritten: existed,
                    secret: isSecretPath(abs) || undefined,
                },
            };
        },
    });
}

export function regEditFileAbsolute(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'edit_file_absolute',
        category: 'write',
        write: true,
        description:
            'Edita un archivo con RUTA ABSOLUTA fuera del proyecto reemplazando un bloque exacto. ' +
            'Mismas restricciones que read_file_absolute. ' +
            'El campo "old" debe coincidir EXACTAMENTE (incluida indentación) y ser ÚNICO. ' +
            'Lee antes con read_file_absolute({ mode: "raw" }) si el archivo es de secretos.',
        parameters: {
            type: 'object',
            properties: {
                path: { type: 'string', description: 'Ruta ABSOLUTA' },
                old:  { type: 'string', description: 'Fragmento exacto a reemplazar (debe ser único)' },
                new:  { type: 'string', description: 'Reemplazo exacto' },
            },
            required: ['path', 'old', 'new'],
        },
        handler: ({ path: p, old: oldStr, new: newStr }) => {
            if (!oldStr || oldStr.length === 0) {
                return { ok: false, error: 'old vacío' };
            }
            if (typeof newStr !== 'string') {
                return { ok: false, error: 'new debe ser un string' };
            }
            let resolved;
            try {
                resolved = resolveAbsoluteWritePath(p);
            } catch (err) {
                if (err instanceof SandboxError) {
                    return {
                        ok: false,
                        error: err.code,
                        data: { error: err.code, message: err.message, allowedRoots: getReadRoots() },
                    };
                }
                throw err;
            }

            const { abs } = resolved;
            let content;
            try {
                content = fs.readFileSync(abs, 'utf8');
            } catch (err) {
                return {
                    ok: false,
                    error: 'not_found',
                    notFound: true,
                    data: { path: abs, message: err.message, hint: 'Usa write_file_absolute para crearlo.' },
                };
            }

            if (!content.includes(oldStr)) {
                return {
                    ok: false,
                    error: 'old_not_found',
                    data: {
                        path: abs,
                        hint: 'El fragmento no aparece literalmente. Lee el archivo con read_file_absolute({ mode: "raw" }) y copia el texto exacto.',
                    },
                };
            }
            const occurrences = content.split(oldStr).length - 1;
            if (occurrences > 1) {
                return {
                    ok: false,
                    error: `old aparece ${occurrences} veces. Debe ser único. Añade más contexto.`,
                    data: { path: abs, occurrences },
                };
            }

            const updated = content.replace(oldStr, newStr);
            try {
                fs.writeFileSync(abs, updated, 'utf8');
            } catch (err) {
                return { ok: false, error: 'write_failed', data: { path: abs, message: err.message } };
            }

            try { invalidateProjectCaches?.(); } catch (_) {}

            return {
                ok: true,
                data: {
                    path: abs,
                    absolute: true,
                    bytes: Buffer.byteLength(updated, 'utf8'),
                    replacedChars: oldStr.length,
                    newChars: newStr.length,
                    secret: isSecretPath(abs) || undefined,
                },
            };
        },
    });
}

export function regReadRecentFiles(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'read_recent_files',
        category: 'read',
        write: false,
        description:
            'Lista (y opcionalmente lee) los archivos modificados recientemente en el proyecto activo. ' +
            'Útil para releer lo que acabas de escribir o lo que el usuario cambió hace poco. ' +
            'Por defecto solo devuelve metadata (path, size, mtime, ageMs). ' +
            'Con withContent=true incluye el contenido (cap 20KB por archivo, MÁXIMO 5 archivos).',
        parameters: {
            type: 'object',
            properties: {
                sinceMs: {
                    type: 'number',
                    description: 'Ventana de tiempo en ms (default 3600000 = 1h). Máximo 24h.',
                    default: 3600000,
                },
                max: {
                    type: 'number',
                    description:
                        'Máximo de archivos a devolver. Sin contenido: cap 100. ' +
                        'Con withContent=true: cap 5 (para no inflar el context window).',
                    default: 20,
                },
                language: {
                    type: 'string',
                    description: 'Filtrar por lenguaje (ej: typescript, javascript, python). Opcional.',
                },
                withContent: {
                    type: 'boolean',
                    description:
                        'Si true, incluye el contenido de cada archivo (cap 20KB por archivo). ' +
                        'OJO: con withContent=true el máximo de archivos es 5.',
                    default: false,
                },
            },
            required: [],
        },
        handler: async ({ sinceMs = 3600000, max = 20, language = null, withContent = false }) => {
            metrics.recentFilesCalls++;
            if (withContent) metrics.recentFilesWithContentCalls++;

            const effectiveSince = Math.min(
                24 * 3600 * 1000,
                Math.max(1000, Number(sinceMs) || 3600000)
            );

            const effectiveMax = withContent
                ? Math.min(5, Math.max(1, Number(max) || 5))
                : Math.min(100, Math.max(1, Number(max) || 20));

            let files;
            try {
                files = projectMemory.getRecentFiles({
                    sinceMs: effectiveSince,
                    max: effectiveMax,
                    language: language || null,
                });
            } catch (err) {
                return { ok: false, error: `recent_files_error: ${err.message}` };
            }

            if (!Array.isArray(files)) files = [];

            const list = files.map(f => ({
                path: f.path,
                size: f.size,
                language: f.language,
                ageMs: f.ageMs,
                mtimeMs: f.mtimeMs,
                isFresh: !!f.isFresh,
            }));

            if (!withContent) {
                return {
                    ok: true,
                    data: {
                        count: list.length,
                        sinceMs: effectiveSince,
                        files: list,
                        note: list.length === 0
                            ? 'No hay archivos modificados en esta ventana. Usa read_file o search_code.'
                            : `${list.length} archivo(s) modificados. Si vas a editarlos, llama read_file para ver el contenido real antes de editar.`,
                    },
                };
            }

            // withContent=true → leer cada archivo (máx 5)
            const CAP_PER_FILE = 20000;
            const out = [];
            let totalBytes = 0;
            const MAX_TOTAL_BYTES = 200000;

            for (const f of list) {
                if (totalBytes >= MAX_TOTAL_BYTES) break;
                try {
                    const { content } = readFileSafe(f.path, { maxBytes: 5 * 1024 * 1024 });
                    const truncated = content.length > CAP_PER_FILE;
                    const finalContent = truncated
                        ? content.substring(0, CAP_PER_FILE) + '\n…[truncado]'
                        : content;
                    out.push({
                        ...f,
                        content: finalContent,
                        contentTruncated: truncated,
                    });
                    totalBytes += finalContent.length;
                } catch (err) {
                    out.push({
                        ...f,
                        contentError: err.message,
                    });
                }
            }

            return {
                ok: true,
                data: {
                    count: out.length,
                    sinceMs: effectiveSince,
                    requestedMax: Number(max) || 20,
                    effectiveMax,
                    cappedByContent: withContent && (Number(max) || 20) > 5,
                    files: out,
                },
            };
        },
    });
}

export function regListDir(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'list_dir',
        category: 'read',
        write: false,
        description:
            'Lista archivos y carpetas. Ignora node_modules/.git/dist/build. ' +
            'Con recursive=true explora hasta maxDepth niveles (default 20).',
        parameters: {
            type: 'object',
            properties: {
                path:      { type: 'string', description: 'Ruta relativa', default: '.' },
                recursive: { type: 'boolean', description: 'Recursivo', default: false },
                maxDepth:  { type: 'number', description: 'Profundidad', default: 20 },
                projectId: {
                    type: 'string',
                    description: 'Opcional: lista otro proyecto sin cambiar el activo (id de list_projects).',
                },
            },
            required: [],
        },
        handler: ({ path: p = '.', recursive = false, maxDepth = 20, projectId = null }) => {
            try {
                const result = listDirSafe(p, { recursive, maxDepth, ...(projectId ? { projectId } : {}) });
                return { ok: true, data: result };
                return { ok: true, data: result };
            } catch (err) {
                if (err instanceof SandboxError && err.code === 'not_found') {
                    return {
                        ok: false,
                        error: 'not_found',
                        data: {
                            path: String(p || '.').replace(/\\/g, '/'),
                            hint: 'El directorio no existe todavía. Puedes crearlo con mkdir_dir, ' +
                                  'o directamente con write_file (crea los directorios padres automáticamente).',
                        },
                    };
                }
                throw err;
            }
        },
    });
}

export function regSearchCode(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'search_code',
        category: 'read',
        write: false,
        description:
            'Busca texto/regex en el proyecto activo (ripgrep si disponible, ' +
            'fallback JS). Devuelve path:line:content.',
        parameters: {
            type: 'object',
            properties: {
                pattern:       { type: 'string' },
                path:          { type: 'string', default: '.' },
                fileGlob:      { type: 'string', default: null },
                maxResults:    { type: 'number', default: 100 },
                isRegex:       { type: 'boolean', default: false },
                caseSensitive: { type: 'boolean', default: false },
                projectId: {
                    type: 'string',
                    description: 'Opcional: busca en otro proyecto sin cambiar el activo (id de list_projects).',
                },
            },
            required: ['pattern'],
        },
        handler: async ({ pattern, path: p = '.', fileGlob = null, maxResults = 100, isRegex = false, caseSensitive = false, projectId = null }) => {
            // resolvePath lanza SandboxError('path_escape') si p escapa del proyecto.
            // NO lo capturamos: el error debe propagarse (antes se silenciaba y devolvía []).
            const { abs } = resolvePath(p, projectId ? { projectId } : {});
            const max = Math.min(1000, Math.max(1, maxResults));

            if (!pattern || typeof pattern !== 'string') {
                return { ok: false, error: 'pattern vacío o inválido' };
            }

            const matches = [];
            const needle = caseSensitive ? pattern : pattern.toLowerCase();
            let re = null;
            if (isRegex) {
                try {
                    re = caseSensitive ? new RegExp(pattern) : new RegExp(pattern, 'i');
                } catch (err) {
                    return { ok: false, error: `regex inválida: ${err.message}` };
                }
            }

            const IGNORE_DIRS = new Set([
                'node_modules', '.git', 'dist', 'build', '__pycache__',
                '.venv', '.next', 'target', 'coverage', '.cache', '.turbo',
            ]);

            let scanned = 0;
            let skippedBinary = 0;

            const walk = (dirAbs, dirRel, depth) => {
                if (depth > 16 || matches.length >= max) return;
                let entries;
                try { entries = fs.readdirSync(dirAbs, { withFileTypes: true }); }
                catch (_) { return; }
                for (const entry of entries) {
                    if (matches.length >= max) return;
                    if (IGNORE_DIRS.has(entry.name)) continue;
                    const childAbs = path.join(dirAbs, entry.name);
                    const childRel = path.join(dirRel, entry.name);
                    if (entry.isDirectory()) { walk(childAbs, childRel, depth + 1); continue; }
                    if (fileGlob) {
                        const glob = fileGlob.replace(/^\*\*\//, '');
                        const suffix = glob.replace(/^\*/, '');
                        if (!entry.name.endsWith(suffix)) continue;
                    }
                    let content;
                    try {
                        const stat = fs.statSync(childAbs);
                        if (stat.size > 5000000) continue;
                        content = fs.readFileSync(childAbs, 'utf8');
                    } catch (_) { continue; }
                    // Heurística binaria: si hay null bytes en los primeros 8KB, saltar.
                    if (content.slice(0, 8192).includes('\u0000')) { skippedBinary++; continue; }
                    scanned++;
                    const lines = content.split('\n');
                    for (let i = 0; i < lines.length && matches.length < max; i++) {
                        const line = lines[i];
                        const hit = re ? re.test(line) : (
                            caseSensitive ? line.includes(needle) : line.toLowerCase().includes(needle)
                        );
                        if (hit) {
                            matches.push({
                                path: childRel.split(path.sep).join('/'),
                                line: i + 1,
                                content: line.substring(0, 300),
                            });
                        }
                    }
                }
            };

            walk(abs, '.', 0);

            return {
                ok: true,
                data: {
                    pattern,
                    matches,
                    source: 'js-fallback',
                    engine: 'js',
                    scannedFiles: scanned,
                    skippedBinary,
                    truncated: matches.length >= max,
                    // Honestidad: distinguimos "buscado y vacío" de "no pude buscar".
                    warning: scanned === 0
                        ? `no se escaneó ningún archivo en ${abs} (¿path vacío o todo ignorado?)`
                        : null,
                },
            };
        },
    });
}

export function regAnalyzeProject(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'analyze_project',
        category: 'read',
        write: false,
        description:
            'Índice paginado del proyecto completo (hasta 500 archivos por defecto). ' +
            'Recorre las páginas con offset/nextOffset; nunca devuelve más de 100 archivos. ' +
            'mode: tree=rutas, index=metadata, symbols=+símbolos, imports=+dependencias, full=todo.',
        parameters: {
            type: 'object',
            properties: {
                mode: { type: 'string', enum: ['tree', 'index', 'symbols', 'imports', 'full'], default: 'index' },
                offset: { type: 'number', default: 0 },
                limit: { type: 'number', default: 25, description: 'Máximo 100' },
                language: { type: 'string', description: 'Filtra por lenguaje detectado' },
                pathPrefix: { type: 'string', description: 'Prefijo de ruta, por ejemplo src/' },
                filter: { type: 'string', description: 'Substring del path, sin distinguir mayúsculas' },
                includeContent: {
                    type: 'boolean',
                    default: false,
                    description: 'Incluye contenido con límite por archivo; requiere limit <= 20',
                },
            },
            required: [],
        },
        handler: async ({
            mode = 'index', offset = 0, limit = 25,
            language = null, pathPrefix = null, filter = null,
            includeContent = false,
        }) => {
            const cap = Math.max(
                1,
                Number(tuning('coding.analysisMaxPageSize', 100)) || 100
            );
            const safeLimit = Math.min(cap, Math.max(1, Math.floor(Number(limit) || 25)));
            if (includeContent && safeLimit > 20) {
                return { ok: false, error: 'analysis_error: includeContent requiere limit <= 20' };
            }
            try {
                const page = projectIndex.getPage({
                    mode, offset, limit: safeLimit, language, pathPrefix, filter, includeContent,
                });
                metrics.toolCallsAnalyze = (metrics.toolCallsAnalyze || 0) + 1;
                return { ok: true, data: page };
            } catch (error) {
                return {
                    ok: false,
                    error: `analysis_error: ${String(error.message || error).slice(0, 300)}`,
                };
            }
        },
    });
}

export function regFindSymbol(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'find_symbol',
        category: 'read',
        write: false,
        description:
            'Localiza definiciones de un símbolo (función, clase, variable, import). ' +
            'Devuelve path, línea y el fragmento.',
        parameters: {
            type: 'object',
            properties: {
                name: { type: 'string' },
                kind: { type: 'string', enum: ['any', 'function', 'class', 'var', 'import'], default: 'any' },
            },
            required: ['name'],
        },
        handler: async ({ name, kind = 'any' }) => {
            const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const patterns = {
                function: [
                    `function\\s+${escaped}\\b`,
                    `const\\s+${escaped}\\s*=\\s*(?:async\\s*)?\\(`,
                    `def\\s+${escaped}\\b`,
                    `fn\\s+${escaped}\\b`,
                ],
                class: [
                    `class\\s+${escaped}\\b`,
                    `interface\\s+${escaped}\\b`,
                    `type\\s+${escaped}\\b`,
                ],
                var: [`(?:const|let|var)\\s+${escaped}\\b`],
                import: [`import[^'"]*['"][^'"]*\\b${escaped}\\b`],
                any: [
                    `(?:function|class|const|let|var|interface|type|def|fn)\\s+${escaped}\\b`,
                    `import[^'"]*['"][^'"]*\\b${escaped}\\b`,
                ],
            };
            const plist = patterns[kind] || patterns.any;
            const combined = plist.join('|');
            const matches = [];
            const max = 50;
            const root = getProjectRoot();

            const walk = (dirAbs, dirRel, depth) => {
                if (depth > 12 || matches.length >= max) return;
                let entries;
                try { entries = fs.readdirSync(dirAbs, { withFileTypes: true }); }
                catch (_) { return; }
                for (const entry of entries) {
                    if (matches.length >= max) return;
                    if (['node_modules', '.git', 'dist', 'build', '__pycache__', '.venv', 'target', 'coverage'].includes(entry.name)) continue;
                    const childAbs = path.join(dirAbs, entry.name);
                    const childRel = path.join(dirRel, entry.name);
                    if (entry.isDirectory()) { walk(childAbs, childRel, depth + 1); continue; }
                    if (!/\.(js|mjs|cjs|ts|tsx|jsx|py|rs|go|java|rb|php|vue|svelte)$/i.test(entry.name)) continue;
                    let content;
                    try {
                        const stat = fs.statSync(childAbs);
                        if (stat.size > 5000000) continue;
                        content = fs.readFileSync(childAbs, 'utf8');
                    } catch (_) { continue; }
                    const re = new RegExp(combined);
                    const lines = content.split('\n');
                    for (let i = 0; i < lines.length && matches.length < max; i++) {
                        if (re.test(lines[i])) {
                            matches.push({
                                path: childRel, line: i + 1,
                                content: lines[i].trim().substring(0, 300),
                            });
                        }
                    }
                }
            };
            walk(root, '', 0);
            return { ok: true, data: { name, kind, matches, projectRoot: root } };
        },
    });
}

export function regGitStatus(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'git_status',
        category: 'git',
        write: false,
        description: 'Estado actual del repositorio git del proyecto activo.',
        parameters: { type: 'object', properties: {}, required: [] },
        handler: async () => {
            const result = await runShellSafe('git status --short --branch', { timeoutMs: 15000 });
            return {
                ok: true,
                data: {
                    stdout: truncateOutput(result.stdout, 20000),
                    clean: result.stdout.trim().split('\n').length <= 1,
                    spawnError: result.spawnError || null,
                },
            };
        },
    });
}

export function regGitDiff(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'git_diff',
        category: 'git',
        write: false,
        description: 'Diff entre referencias git o contra working tree.',
        parameters: {
            type: 'object',
            properties: {
                from: { type: 'string', default: 'HEAD' },
                to:   { type: 'string', description: 'Si null, diff contra working tree' },
                path: { type: 'string', description: 'Limitar a una ruta' },
            },
            required: [],
        },
        handler: async ({ from = 'HEAD', to = null, path: p = null }) => {
            const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
            let cmd = `git diff ${quote(from)}`;
            if (to) cmd += ` ${quote(to)}`;
            if (p) cmd += ` -- ${quote(p)}`;
            const result = await runShellSafe(cmd, { timeoutMs: 30000 });
            return {
                ok: true,
                data: {
                    stdout: truncateOutput(result.stdout, 40000),
                    hasChanges: result.stdout.trim().length > 0,
                    spawnError: result.spawnError || null,
                },
            };
        },
    });
}

export function regWriteFile(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'write_file',
        category: 'write',
        write: true,
        description:
            'Crea o sobreescribe un archivo completo. Sin límite de líneas. ' +
            'Crea los directorios padres automáticamente si no existen. ' +
            'Para cambios pequeños en archivos existentes, prefiere edit_file.',
        parameters: {
            type: 'object',
            properties: {
                path:    { type: 'string' },
                content: { type: 'string' },
            },
            required: ['path', 'content'],
        },
        handler: ({ path: p, content }) => {
            const result = writeFileSafe(p, content);
            return {
                ok: true,
                data: {
                    path: result.rel,
                    bytes: result.bytes,
                    created: true,
                },
            };
        },
    });
}

export function regEditFile(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'edit_file',
        category: 'write',
        write: true,
        description:
            'Edita un archivo reemplazando un bloque exacto. El campo "old" ' +
            'debe coincidir EXACTAMENTE (incluida indentación) y ser ÚNICO. ' +
            'Si no coincide exactamente, intenta fuzzy match automático ' +
            '(line-trim, normalized-ws, case-insensitive).',
        parameters: {
            type: 'object',
            properties: {
                path: { type: 'string' },
                old:  { type: 'string' },
                new:  { type: 'string' },
            },
            required: ['path', 'old', 'new'],
        },
        handler: ({ path: p, old: oldStr, new: newStr }) => {
            const { content, rel } = readFileSafe(p);
            if (!oldStr || oldStr.length === 0) {
                return { ok: false, error: 'old vacío' };
            }

            if (content.includes(oldStr)) {
                const occurrences = content.split(oldStr).length - 1;
                if (occurrences > 1) {
                    return {
                        ok: false,
                        error: `old aparece ${occurrences} veces. Debe ser único. Añade más contexto.`,
                    };
                }
                const updated = content.replace(oldStr, newStr);
                const result = writeFileSafe(p, updated);
                return {
                    ok: true,
                    data: {
                        path: result.rel,
                        bytes: result.bytes,
                        replacedChars: oldStr.length,
                        newChars: newStr.length,
                        matchType: 'exact',
                    },
                };
            }

            const fuzzy = _fuzzyFindOld(content, oldStr);

            if (fuzzy.found) {
                if (fuzzy.strategy === 'case-insensitive') {
                    if (fuzzy.matched.toLowerCase() !== oldStr.toLowerCase()) {
                        return {
                            ok: false,
                            error:
                                'fuzzy match case-insensitive pero el contenido difiere más allá del case. ' +
                                'Usa read_file y copia el bloque exacto.',
                        };
                    }
                    const occurrences = content.split(fuzzy.matched).length - 1;
                    if (occurrences > 1) {
                        return {
                            ok: false,
                            error: `matched ambiguous (${occurrences} occurrences)`,
                        };
                    }
                    const updated = content.replace(fuzzy.matched, newStr);
                    const result = writeFileSafe(p, updated);
                    metrics.editFuzzyRescues++;
                    return {
                        ok: true,
                        data: {
                            path: result.rel,
                            bytes: result.bytes,
                            matchType: 'fuzzy',
                            fuzzyStrategy: 'case-insensitive',
                            confidence: fuzzy.confidence,
                            warning: 'Reemplazo case-insensitive — verifica manualmente que el case sea el esperado.',
                        },
                    };
                }
                const occurrences = content.split(fuzzy.matched).length - 1;
                if (occurrences > 1) {
                    return {
                        ok: false,
                        error:
                            `old coincide vagamente ${occurrences} veces ` +
                            `(strategy=${fuzzy.strategy}). Añade más contexto.`,
                    };
                }
                const updated = content.replace(fuzzy.matched, newStr);
                const result = writeFileSafe(p, updated);
                metrics.editFuzzyRescues++;
                return {
                    ok: true,
                    data: {
                        path: result.rel,
                        bytes: result.bytes,
                        replacedChars: fuzzy.matched.length,
                        newChars: newStr.length,
                        matchType: 'fuzzy',
                        fuzzyStrategy: fuzzy.strategy,
                        confidence: fuzzy.confidence,
                    },
                };
            }

            const oldLen = oldStr.length;
            const firstChunk = oldStr.split('\n')[0].substring(0, 60);
            const contentHasFirstLine = content.includes(firstChunk);

            if (fuzzy.ambiguous) {
                return {
                    ok: false,
                    error:
                        `old es ambiguo: fuzzy (${fuzzy.strategy}) encontró ` +
                        `${fuzzy.occurrences} coincidencias. Añade más contexto.`,
                };
            }

            const _oldLines = oldStr.split('\n').map(line => line.trim()).filter(Boolean);
            const _contentLines = content.split('\n');
            let _bestIdx = -1;
            let _bestScore = 0;

            // MEJORA-1: fallback replace_block si no hay match exacto/fuzzy.
            if (oldStr.length >= 20 && newStr.length >= 20) {
                if (_oldLines.length >= 2) {
                    for (let _i = 0; _i <= _contentLines.length - _oldLines.length; _i++) {
                        let _matched = 0;
                        for (let _j = 0; _j < _oldLines.length; _j++) {
                            if (_contentLines[_i + _j] && _contentLines[_i + _j].trim() === _oldLines[_j]) {
                                _matched++;
                            }
                        }
                        const _score = _matched / _oldLines.length;
                        if (_score > _bestScore) {
                            _bestScore = _score;
                            _bestIdx = _i;
                        }
                    }

                    if (_bestScore >= 0.9 && _bestIdx >= 0) {
                        const _before = _contentLines.slice(0, _bestIdx).join('\n');
                        const _after = _contentLines.slice(_bestIdx + _oldLines.length).join('\n');
                        const _updated = _before + (_before ? '\n' : '') + newStr + (_after ? '\n' : '') + _after;
                        const _result = writeFileSafe(p, _updated);
                        metrics.editFuzzyRescues++;
                        return {
                            ok: true,
                            data: {
                                path: _result.rel,
                                bytes: _result.bytes,
                                matchType: 'replace_block',
                                confidence: _bestScore,
                                matchedLines: Math.round(_oldLines.length * _bestScore),
                                totalLines: _oldLines.length,
                            },
                        };
                    }
                }
            }

            if (_bestIdx >= 0 && _bestScore > 0) {
                return {
                    ok: false,
                    error: `old no encontrado (mejor coincidencia ${(_bestScore * 100).toFixed(0)}% en la línea ${_bestIdx + 1}). ` +
                           'Corrige "old" con el texto exacto del bloque de abajo.',
                    data: {
                        nearLine: _bestIdx + 1,
                        nearBlock: _contentLines.slice(_bestIdx, _bestIdx + _oldLines.length).join('\n'),
                    },
                };
            }

            return {
                ok: false,
                error:
                    `old no encontrado. Verifica contenido exacto (incluida indentación). ` +
                    `Intenté fuzzy match (${fuzzy.tried}) sin éxito. ` +
                    `old_len=${oldLen}, ` +
                    `first_line_present=${contentHasFirstLine}, ` +
                    `file_bytes=${content.length}. ` +
                    `Sugerencia: usa "read_file" para ver el contenido actual, copia el bloque exacto (con indentación), ` +
                    `y reintenta edit. NO uses "write_file" — reemplaza el archivo entero y pierdes código sano.`,
            };
        },
    });
}

export function regEditFileByRange(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'edit_file_by_range',
        category: 'write',
        write: true,
        description: 'Reemplaza las lineas fromLine-toLine (1-based) de un archivo con newContent. NO requiere old. Ideal para fixes quirurgicos cuando el error de tsc ya dice la linea exacta.',
        parameters: {
            type: 'object',
            properties: {
                path: { type: 'string' },
                fromLine: { type: 'number', description: 'Primera linea (1-based, inclusive)' },
                toLine: { type: 'number', description: 'Ultima linea (1-based, inclusive)' },
                newContent: { type: 'string', description: 'Reemplazo COMPLETO de las lineas' },
            },
            required: ['path', 'fromLine', 'toLine', 'newContent'],
        },
        handler: async ({ path: p, fromLine, toLine, newContent }) => {
            const info = statFile(p);
            if (!info.exists) return { ok: false, error: 'not_found: ' + p };
            if (!info.isFile) return { ok: false, error: 'not_a_file: ' + p };
            const content = fs.readFileSync(info.abs, 'utf8');
            const lines = content.split(String.fromCharCode(10));
            const from = Number(fromLine);
            const to = Number(toLine);
            if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to > lines.length || from > to) {
                return { ok: false, error: 'rango_invalido: ' + from + '-' + to + ' (archivo ' + lines.length + ' lineas)' };
            }
            if (typeof newContent !== 'string') {
                return { ok: false, error: 'newContent debe ser string' };
            }
            const before = lines.slice(0, from - 1);
            const after = lines.slice(to);
            const newLines = newContent.split(String.fromCharCode(10));
            const updated = before.concat(newLines).concat(after).join(String.fromCharCode(10));
            try { fs.writeFileSync(info.abs + '.bak-range', content, 'utf8'); } catch (_) {}
            fs.writeFileSync(info.abs, updated, 'utf8');

            // ROOTFIX-VERIFY: correr tsc tras el edit y revertir si el error persiste
            let verifyError = null;
            try {
                const tscRes = await runShellSafe('npx tsc --noEmit --pretty false', { timeoutMs: 90000 });
                const combined = (tscRes.stdout || '') + '\n' + (tscRes.stderr || '');
                const relEsc = info.rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const re = new RegExp('(?:^|\\s)' + relEsc + '\\((\\d+),\\d+\\):\\s*error\\s+TS\\d+:', 'm');
                const m = combined.match(re);
                if (m) {
                    const errLine = parseInt(m[1], 10);
                    if (errLine >= from - 2 && errLine <= to + newLines.length + 2) {
                        verifyError = combined.split('\n').filter(function(l) { return l.indexOf(info.rel) >= 0; }).slice(0, 5).join('\n');
                    }
                }
            } catch (_) { /* si tsc falla, no bloquear */ }

            if (verifyError) {
                try { fs.writeFileSync(info.abs, content, 'utf8'); } catch (_) {}
                return {
                    ok: false,
                    error: 'edit_by_range_no_fix: el error persiste tras el write. Revertido. Detalle:\n' + verifyError,
                    reverted: true,
                    backup: info.abs + '.bak-range',
                };
            }

            // éxito: no dejar basura en el proyecto
            try { fs.unlinkSync(info.abs + '.bak-range'); } catch (_) {}

            return { ok: true, data: { path: info.rel, fromLine: from, toLine: to, replacedLines: to - from + 1, newLines: newLines.length } };
        },
    });
}

export function regApplyPatch(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'apply_patch',
        category: 'write',
        write: true,
        description: 'Aplica un patch unificado al proyecto activo.',
        parameters: {
            type: 'object',
            properties: { patch: { type: 'string' } },
            required: ['patch'],
        },
        handler: async ({ patch }) => {
            if (!patch || typeof patch !== 'string') {
                return { ok: false, error: 'patch vacío' };
            }
            const tmpPath = path.join(getProjectRoot(), '.agent-patch.diff');
            try {
                fs.writeFileSync(tmpPath, patch, 'utf8');
                const check = await runShellSafe(`git apply --check .agent-patch.diff`, { timeoutMs: 15000 });
                if (!check.ok) {
                    return {
                        ok: false,
                        error: `patch no aplica limpiamente: ${check.stderr.substring(0, 500)}`,
                    };
                }
                const apply = await runShellSafe(`git apply .agent-patch.diff`, { timeoutMs: 60000 });
                return {
                    ok: apply.ok,
                    data: { applied: apply.ok, stderr: apply.stderr.substring(0, 500) },
                    error: apply.ok ? null : `git apply falló: ${apply.stderr.substring(0, 500)}`,
                };
            } finally {
                try { fs.unlinkSync(tmpPath); } catch (_) {}
            }
        },
    });
}

export function regDeleteFile(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'delete_file',
        category: 'write',
        write: true,
        description: 'Borra un archivo del proyecto activo.',
        parameters: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
        },
        handler: ({ path: p }) => {
            const result = deleteFileSafe(p);
            return { ok: true, data: { path: result.rel, deleted: true } };
        },
    });
}

export function regMkdirDir(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'mkdir_dir',
        category: 'write',
        write: true,
        description: 'Crea un directorio (recursivo por defecto).',
        parameters: {
            type: 'object',
            properties: {
                path:      { type: 'string' },
                recursive: { type: 'boolean', default: true },
            },
            required: ['path'],
        },
        handler: ({ path: p, recursive = true }) => {
            const result = mkdirSafe(p, { recursive });
            return {
                ok: true,
                data: { path: result.rel, existed: result.existed },
            };
        },
    });
}

export function regTouchFile(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'touch_file',
        category: 'write',
        write: true,
        description: 'Crea un archivo vacío (o actualiza mtime si existe).',
        parameters: {
            type: 'object',
            properties: {
                path:    { type: 'string' },
                content: { type: 'string', default: '' },
            },
            required: ['path'],
        },
        handler: ({ path: p, content = '' }) => {
            const result = touchSafe(p, content);
            return {
                ok: true,
                data: { path: result.rel, created: result.created },
            };
        },
    });
}

export function regCopyFile(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'copy_file',
        category: 'write',
        write: true,
        description: 'Copia un archivo o directorio.',
        parameters: {
            type: 'object',
            properties: {
                src:       { type: 'string' },
                dst:       { type: 'string' },
                overwrite: { type: 'boolean', default: false },
                recursive: { type: 'boolean', default: false },
            },
            required: ['src', 'dst'],
        },
        handler: ({ src, dst, overwrite = false, recursive = false }) => {
            const result = copySafe(src, dst, { overwrite, recursive });
            return { ok: true, data: result };
        },
    });
}

export function regMoveFile(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'move_file',
        category: 'write',
        write: true,
        description: 'Mueve/renombra un archivo o directorio.',
        parameters: {
            type: 'object',
            properties: {
                src:       { type: 'string' },
                dst:       { type: 'string' },
                overwrite: { type: 'boolean', default: false },
            },
            required: ['src', 'dst'],
        },
        handler: ({ src, dst, overwrite = false }) => {
            const result = moveSafe(src, dst, { overwrite });
            return { ok: true, data: result };
        },
    });
}

export function regSetEnvironment(deps) {
    const { registerTool, metrics = {} } = deps;

    registerTool({
        name: 'set_environment',
        category: 'write',
        write: true,
        description:
            'Guarda en la memoria del proyecto el entorno VERIFICADO (toolchains, rutas, variables) ' +
            'para no re-descubrirlo en sesiones futuras. Se inyecta automáticamente en el contexto. ' +
            'Solo guarda datos que hayas comprobado realmente.',
        parameters: {
            type: 'object',
            properties: {
                toolchains: {
                    type: 'object',
                    description: 'Mapa nombre→ruta. Ej: {"g++": "C:\\\\msys64\\\\ucrt64\\\\bin\\\\g++.exe", "cmake": "..."}',
                },
                paths: {
                    type: 'object',
                    description: 'Rutas relevantes. Ej: {"msys2": "C:\\\\msys64", "build": "build/"}',
                },
                vars: {
                    type: 'object',
                    description: 'Variables de entorno verificadas. Ej: {"AGENT_EXTRA_PATH": "C:\\\\msys64\\\\ucrt64\\\\bin"}',
                },
                projectId: {
                    type: 'string',
                    description: 'Opcional: guarda para otro proyecto (por defecto el activo).',
                },
            },
            required: [],
        },
        handler: ({ toolchains = null, paths = null, vars = null, projectId = null }) => {
            if (!toolchains && !paths && !vars) {
                return { ok: false, error: 'nada que guardar: pasa toolchains, paths o vars' };
            }
            const saved = projectMemory.setEnvironment({ toolchains, paths, vars }, projectId);
            return {
                ok: true,
                data: {
                    projectId: projectId || (() => { try { return projectManager.getActiveId(); } catch (_) { return 'default'; } })(),
                    environment: saved,
                    note: 'Guardado. Se inyectará en el contexto de las próximas sesiones.',
                },
            };
        },
    });
}
