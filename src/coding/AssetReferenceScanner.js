import path from 'path';
import { tuning } from '../config/tuning.js';
import { readFileSafe, statFile } from './sandbox.js';
import { isWebishMediaTarget } from './MediaUrls.js';

const ASSET_EXT = /\.(?:png|jpe?g|gif|webp|avif|ico|svg|bmp|tiff?|mp4|webm|mov|mp3|wav|ogg|woff2?|ttf|otf|eot)$/i;
const SOURCE_EXT = /\.(?:html?|css|scss|sass|less|js|mjs|cjs|jsx|ts|tsx|vue|svelte|astro)$/i;
const SKIP_URL = /^(?:https?:|data:|blob:|mailto:|tel:|javascript:|#|\/\/)/i;

function _normalizeRef(value) {
    const raw = String(value || '').trim();
    const ref = raw.split(/[?#]/, 1)[0];
    if (!ref || SKIP_URL.test(ref)) return null;
    return ASSET_EXT.test(ref) ? raw : null;
}

export function scanAssetRefs(content) {
    const refs = new Set();
    const text = String(content || '');
    const add = value => {
        const ref = _normalizeRef(value);
        if (ref) refs.add(ref);
    };

    for (const match of text.matchAll(/\b(?:src|poster|data-src|data-bg|data-poster)\s*=\s*["']([^"']+)["']/gi)) {
        add(match[1]);
    }
    for (const match of text.matchAll(/\b(?:srcset|imagesrcset)\s*=\s*["']([^"']+)["']/gi)) {
        for (const candidate of match[1].split(',')) add(candidate.trim().split(/\s+/)[0]);
    }
    for (const match of text.matchAll(/<link\b[^>]*\bhref\s*=\s*["']([^"']+)["']/gi)) add(match[1]);
    for (const match of text.matchAll(/url\(\s*["']?([^)"']+)["']?\s*\)/gi)) add(match[1]);
    for (const match of text.matchAll(/@import\s+(?:url\()?["']([^"']+)["']/gi)) add(match[1]);
    for (const match of text.matchAll(/(?:from\s+|require\(\s*|import\(\s*)(['"`])([^'"`\n]+)\1/g)) {
        add(match[2]);
    }
    for (const match of text.matchAll(/(['"`])((?:\.{0,2}\/|\/)[^'"`\n]*?\.(?:png|jpe?g|gif|webp|avif|ico|svg|mp4|webm|woff2?|ttf|otf))\1/gi)) {
        add(match[2]);
    }
    return refs;
}

function _statSafe(rel, root) {
    try {
        return { info: statFile(rel, root ? { root } : {}), error: null };
    } catch (error) {
        return { info: null, error };
    }
}

export function resolveAssetPath(ref, {
    file = '', framework = '', projectType = '', root = null,
} = {}) {
    const raw = String(ref || '').trim();
    if (!raw) return { ok: false, path: null, candidates: [], error: 'empty_reference' };

    const norm = raw.split(/[?#]/, 1)[0].replace(/\\/g, '/');
    const candidates = [];
    if (norm.startsWith('/')) {
        const bare = norm.replace(/^\/+/, '');
        if (isWebishMediaTarget({ framework, projectType })) {
            candidates.push(`public/${bare}`, bare, `src/${bare}`);
        } else {
            candidates.push(bare, `public/${bare}`, `src/${bare}`);
        }
    } else {
        const dir = path.posix.dirname(String(file || '').replace(/\\/g, '/'));
        if (dir && dir !== '.') candidates.push(path.posix.normalize(path.posix.join(dir, norm)));
        candidates.push(path.posix.normalize(norm));
    }

    const ordered = [];
    let escapedCandidate = false;
    for (const candidate of candidates) {
        if (!candidate || candidate === '.') continue;
        if (candidate === '..' || candidate.startsWith(`..${path.posix.sep}`)) {
            escapedCandidate = true;
            continue;
        }
        if (!ordered.includes(candidate)) ordered.push(candidate);
    }

    let firstError = escapedCandidate ? new Error('path_escape') : null;
    for (const candidate of ordered) {
        const { info, error } = _statSafe(candidate, root);
        if (error) {
            firstError = firstError || error;
            continue;
        }
        if (info?.exists && info.isFile) {
            return { ok: true, path: candidate, candidates: ordered, error: null };
        }
    }
    return {
        ok: false,
        path: null,
        candidates: ordered,
        error: firstError ? 'invalid_path' : 'not_found',
        cause: firstError?.message || null,
    };
}

export function assetCacheKey(run) {
    return [
        run?.id || 'run',
        (run?.editsApplied || []).length,
        (run?.mediaAssets || []).length,
        run?.autoFixResult?.iterations || 0,
        run?.partsCompleted || 0,
    ].join('|');
}

export function _sourceFiles(run) {
    const maxFiles = Number(tuning('verifier.assets.maxFiles', 200)) || 200;
    const files = [...new Set((run?.editsApplied || [])
        .filter(edit => edit && typeof edit.path === 'string' && SOURCE_EXT.test(edit.path))
        .map(edit => edit.path))];
    return files.length > maxFiles ? files.slice(-maxFiles) : files;
}

export async function verifyReferencedAssets(run, {
    framework = '', projectType = '', root = null,
} = {}) {
    if (!tuning('verifier.assets.enabled', true)) {
        return { ok: true, errors: [], warnings: [], checked: 0, skipped: 'disabled' };
    }

    const key = assetCacheKey(run);
    if (run._assetCheckKey === key && run._assetCheckResult) return run._assetCheckResult;

    const maxErrors = Number(tuning('verifier.assets.maxErrors', 20)) || 20;
    const errors = [];
    const warnings = [];
    const referencedBasenames = new Set();
    let checked = 0;
    let truncated = false;

    for (const file of _sourceFiles(run)) {
        let content;
        try {
            content = readFileSafe(file, { root: root || undefined }).content;
        } catch (_) {
            continue;
        }
        for (const assetUrl of scanAssetRefs(content)) {
            const cleanAssetUrl = assetUrl.split(/[?#]/, 1)[0];
            referencedBasenames.add(path.posix.basename(cleanAssetUrl).toLowerCase());
            if (errors.length >= maxErrors) {
                truncated = true;
                break;
            }
            checked++;
            const verdict = resolveAssetPath(assetUrl, { file, framework, projectType, root });
            if (verdict.ok) continue;

            if (verdict.error === 'invalid_path') {
                errors.push({
                    type: 'asset_url_invalid',
                    code: 'ASSET_URL_INVALID',
                    file,
                    assetUrl,
                    expectedPath: verdict.candidates[0] || null,
                    candidates: verdict.candidates,
                    message: `La referencia local "${assetUrl}" no es una ruta válida: ${verdict.cause || 'sandbox'}`,
                });
            } else {
                errors.push({
                    type: 'asset_missing',
                    code: 'ASSET_MISSING',
                    file,
                    assetUrl,
                    expectedPath: verdict.candidates[0] || null,
                    candidates: verdict.candidates,
                    message: `El código referencia "${assetUrl}" pero no existe: ${verdict.candidates.join(' | ')}`,
                });
            }
        }
        if (truncated) break;
    }

    const unused = [];
    for (const asset of run.mediaAssets || []) {
        const base = path.posix.basename(String(asset?.path || asset?.publicUrl || '')).toLowerCase();
        if (base && !referencedBasenames.has(base)) {
            unused.push({
                path: asset.path || null,
                publicUrl: asset.publicUrl || null,
                query: asset.query || null,
            });
        }
    }
    if (unused.length > 0) {
        warnings.push({
            type: 'media_unreferenced',
            code: 'MEDIA_UNREFERENCED',
            file: null,
            message: `${unused.length} medio(s) descargados no se referencian en el código escrito`,
            assets: unused,
        });
    }

    const result = { ok: errors.length === 0, errors, warnings, checked, unused, truncated, cacheKey: key };
    run._assetCheckKey = key;
    run._assetCheckResult = result;
    return result;
}

export const __testing = { scanAssetRefs, resolveAssetPath, assetCacheKey, _sourceFiles };
