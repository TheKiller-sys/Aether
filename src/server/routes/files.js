import path from 'path';
import { resolvePath, statFile } from '../../coding/sandbox.js';

const RAW_IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif']);
const RAW_IMAGE_MIME = Object.freeze({
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif',
});

export function registerFilesRoute(app, dependencies, routeIndex) {
    const {
        _logHttp, _shouldExcludeFromZip, archiver, getProjectRoot, projectManager,
        projectMemory, readFileSafe,
    } = dependencies;
    switch (routeIndex) {
        case 0: {
            app.get('/api/files', (req, res) => {

                    try {
                        const files = projectMemory.getAllFiles().map(f => ({
                            path: f.rel, size: f.size, language: f.language, mtime: f.mtimeMs,
                        }));
                        res.json({ ok: true, files, projectRoot: getProjectRoot() });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 1: {
            app.get('/api/files/recent', (req, res) => {
                    try {
                        const sinceMs = Math.min(
                            24 * 60 * 60 * 1000,
                            Math.max(1000, Number(req.query.sinceMs) || 3600000)
                        );
                        const requestedMax = Math.min(200, Math.max(1, Number(req.query.max) || 20));
                        const withContent = req.query.withContent === 'true';
            
                        const effectiveMax = withContent
                            ? Math.min(5, requestedMax)
                            : requestedMax;
            
                        let files = [];
                        try {
                            if (typeof projectMemory.getRecentFiles === 'function') {
                                files = projectMemory.getRecentFiles({ sinceMs, max: effectiveMax });
                            } else {
                                files = (projectMemory.getAllFiles() || [])
                                    .filter(f => Date.now() - (f.mtimeMs || 0) <= sinceMs)
                                    .sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0))
                                    .slice(0, effectiveMax)
                                    .map(f => ({
                                        path: f.rel,
                                        size: f.size,
                                        language: f.language,
                                        mtimeMs: f.mtimeMs,
                                        ageMs: Date.now() - (f.mtimeMs || 0),
                                    }));
                            }
                        } catch (_) {}
            
                        if (withContent) {
                            const CAP_PER_FILE = 20000;
                            const MAX_TOTAL_BYTES = 200000;
                            let totalBytes = 0;
            
                            files = files.map(f => {
                                if (totalBytes >= MAX_TOTAL_BYTES) {
                                    return {
                                        ...f,
                                        content: '',
                                        contentSkipped: true,
                                        contentSkipReason: 'max_total_bytes_exceeded',
                                    };
                                }
                                try {
                                    const { content } = readFileSafe(f.path, { maxBytes: 5 * 1024 * 1024 });
                                    const truncated = content.length > CAP_PER_FILE;
                                    const finalContent = truncated
                                        ? content.substring(0, CAP_PER_FILE) + '\n…[truncado]'
                                        : content;
                                    totalBytes += finalContent.length;
                                    return { ...f, content: finalContent, contentTruncated: truncated };
                                } catch (err) {
                                    return { ...f, contentError: err.message };
                                }
                            });
                        }
            
                        res.json({
                            ok: true,
                            files,
                            count: files.length,
                            sinceMs,
                            requestedMax,
                            effectiveMax,
                            cappedByContent: withContent && requestedMax > effectiveMax,
                            withContent,
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 2: {
            app.get('/api/files/content', (req, res) => {
                    try {
                        const filePath = req.query.path;
                        if (!filePath) return res.status(400).json({ ok: false, error: 'path requerido' });
                        const { content, rel, size } = readFileSafe(filePath);
                        res.json({ ok: true, path: rel, content, size });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 3: {
            app.get('/api/download/zip', (req, res) => {
                    try {
                        const projectId = req.query.projectId;
                        let targetRoot;
                        let targetLabel;
            
                        if (projectId) {
                            const project = projectManager.get(projectId);
                            if (!project) {
                                return res.status(404).json({ ok: false, error: 'proyecto no encontrado' });
                            }
                            targetRoot = project.path;
                            targetLabel = project.id;
                        } else {
                            targetRoot = getProjectRoot();
                            targetLabel = projectManager.isInitialized()
                                ? projectManager.getActiveId() : 'active';
                        }
            
                        const archive = archiver('zip', { zlib: { level: 9 } });
                        res.attachment(`aethercode-${targetLabel}.zip`);
            
                        let includedFiles = 0;
                        let skippedFiles = 0;
                        let includedScreenshots = 0;
                        let includedManifest = false;
            
                        archive.on('warning', (err) => {
                            if (err.code === 'ENOENT') return;
                            console.warn('⚠️ ZIP warning:', err.message);
                        });
                        archive.on('error', (err) => {
                            console.error('❌ ZIP error:', err.message);
                            if (!res.headersSent) res.status(500).json({ ok: false, error: err.message });
                            else try { res.end(); } catch (_) {}
                        });
            
                        archive.pipe(res);
                        archive.directory(targetRoot, false, (entry) => {
                            const rel = entry.name || '';
                            if (_shouldExcludeFromZip(rel)) {
                                skippedFiles++;
                                return false;
                            }
                            includedFiles++;
                            if (rel.startsWith('.aether/screenshots/')) includedScreenshots++;
                            if (rel === '.aether/manifest.json') includedManifest = true;
                            return entry;
                        });
            
                        archive.on('end', () => {
                            _logHttp('info',
                                `ZIP · proyecto=${targetLabel} · incluidos=${includedFiles} ` +
                                `(screenshots=${includedScreenshots}, ` +
                                `manifest=${includedManifest ? 'sí' : 'no'}) · ` +
                                `excluidos=${skippedFiles}`
                            );
                        });
            
                        archive.finalize();
                    } catch (err) {
                        if (!res.headersSent) {
                            res.status(500).json({ ok: false, error: err.message });
                        }
                    }
                });
            break;
        }
        case 4: {
            // Sirve un archivo binario del proyecto (imágenes generadas, adjuntos).
            // Read-only, sandboxed por resolvePath, solo extensiones de imagen.
            app.get('/api/files/raw', (req, res) => {
                try {
                    const filePath = req.query.path;
                    if (!filePath) return res.status(400).json({ ok: false, error: 'path requerido' });
                    const ext = path.extname(String(filePath)).toLowerCase();
                    if (!RAW_IMAGE_EXT.has(ext)) {
                        return res.status(415).json({ ok: false, error: `extensión no servible: ${ext || '(ninguna)'}` });
                    }
                    const { abs, rel } = resolvePath(filePath);
                    const stat = statFile(rel);
                    if (!stat.exists || !stat.isFile) {
                        return res.status(404).json({ ok: false, error: 'archivo no encontrado' });
                    }
                    res.setHeader('Content-Type', RAW_IMAGE_MIME[ext]);
                    res.setHeader('Cache-Control', 'no-cache');
                    res.setHeader('Content-Length', stat.size);
                    return res.sendFile(abs);
                } catch (err) {
                    const status = err?.code === 'path_escape' ? 403 : 500;
                    return res.status(status).json({ ok: false, error: err.message });
                }
            });
            break;
        }
        default:
            throw new RangeError('Unknown files route index: ' + routeIndex);
    }
}
