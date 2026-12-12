import fs from 'fs';
import path from 'path';
import { readFileSafe } from './sandbox.js';
import { dependencyGraph } from './DependencyGraph.js';

const IMG_EXT = /\.(png|jpe?g|gif|webp|svg|avif)$/i;
const IGNORED_DIRS = new Set([
    'node_modules', '.git', 'dist', 'build', '.next', '.svelte-kit', 'coverage',
]);

function _walk(root, out = [], depth = 0) {
    if (depth > 8) return out;
    let entries = [];
    try {
        entries = fs.readdirSync(root, { withFileTypes: true });
    } catch (_) {
        return out;
    }
    for (const entry of entries) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        const full = path.join(root, entry.name);
        if (entry.isDirectory()) _walk(full, out, depth + 1);
        else if (entry.isFile()) out.push(full);
    }
    return out;
}

function _rel(root, full) {
    return path.relative(root, full).replace(/\\/g, '/');
}

function _occurrences(text, value) {
    let count = 0;
    let offset = 0;
    while ((offset = text.indexOf(value, offset)) !== -1) {
        count++;
        offset += value.length;
    }
    return count;
}

function _editFixes(file, content, replacements) {
    const fixes = [];
    const seen = new Set();
    for (const { old, new: next } of replacements) {
        if (!old || old === next || seen.has(old) || _occurrences(content, old) !== 1) {
            return [];
        }
        seen.add(old);
        fixes.push({ kind: 'edit', path: file, old, new: next });
    }
    return fixes;
}

export class OptimizationAdvisor {
    constructor() {
        this.metrics = { analyzes: 0, recommendations: 0 };
    }

    async analyze({ projectRoot, task: _task = null } = {}) {
        if (!projectRoot || typeof projectRoot !== 'string') {
            throw new TypeError('projectRoot requerido');
        }
        this.metrics.analyzes++;
        const root = path.resolve(projectRoot);
        const files = _walk(root);
        const recommendations = [];
        const next = rec => recommendations.push({ id: recommendations.length + 1, ...rec });

        for (const full of files) {
            if (!IMG_EXT.test(full)) continue;
            let stat;
            try {
                stat = fs.statSync(full);
            } catch (_) {
                continue;
            }
            if (stat.size > 500 * 1024) {
                const file = _rel(root, full);
                next({
                    category: 'media',
                    title: `Imagen pesada: ${file}`,
                    file,
                    evidence: `${(stat.size / 1024).toFixed(0)} KB`,
                    suggestion: 'Comprime o redimensiona; para web rara vez necesitas >500KB.',
                    impact: 'alto',
                    effort: 'medio',
                    autoFixable: false,
                });
            }
        }

        for (const full of files) {
            if (!/\.(html|jsx|tsx|vue|svelte|astro)$/i.test(full)) continue;
            const file = _rel(root, full);
            let content;
            let canProposeEdits = false;
            try {
                const stat = fs.statSync(full);
                canProposeEdits = stat.size <= 180000;
                content = readFileSafe(file, { maxBytes: 300000 }).content;
            } catch (_) {
                continue;
            }
            const tags = content.match(/<img\b[^>]*>/gi) || [];
            const lazyTags = tags.filter(tag =>
                !/\bloading\s*=\s*["']lazy["']/i.test(tag)
            );
            if (lazyTags.length === 0) continue;

            const proposedFixes = canProposeEdits
                ? _editFixes(file, content, lazyTags.map(old => ({
                    old,
                    new: /\bloading\s*=/.test(old)
                        ? old.replace(/\bloading\s*=\s*(["'])[^"']*\1/i, 'loading="lazy"')
                        : old.replace(/\/?>$/, ending => ` loading="lazy"${ending}`),
                })))
                : [];
            next({
                category: 'media',
                title: `Imágenes sin lazy-loading en ${file}`,
                file,
                evidence: `${lazyTags.length} <img> sin loading="lazy"`,
                suggestion: 'Añade loading="lazy"; define width/height cuando conozcas las dimensiones.',
                impact: 'medio',
                effort: 'bajo',
                autoFixable: proposedFixes.length > 0,
                ...(proposedFixes.length > 0 ? { proposedFixes } : {}),
            });
        }

        let pkg = {};
        try {
            pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
        } catch (_) {}
        const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
        const sourceFiles = files.filter(file =>
            /\.(js|jsx|ts|tsx|mjs|cjs|vue|svelte|astro)$/i.test(file)
        );
        const sourceContents = sourceFiles.map(file => {
            try {
                return readFileSafe(_rel(root, file), { maxBytes: 500000 }).content;
            } catch (_) {
                return '';
            }
        });
        if (dependencyGraph.getStats().filesInGraph === 0) {
            dependencyGraph.build();
        }

        for (const full of sourceFiles) {
            const file = _rel(root, full);
            const dependencies = dependencyGraph.getDependencies(file);
            if (dependencies.length > 8) {
                next({
                    category: 'coupling',
                    title: `Alto acoplamiento en ${file}`,
                    file,
                    evidence: `${dependencies.length} dependencias salientes`,
                    suggestion: 'Divide el módulo o agrupa responsabilidades.',
                    impact: 'alto',
                    effort: 'medio',
                    autoFixable: false,
                });
            }
        }

        let totalSourceBytes = 0;
        for (const full of sourceFiles) {
            try { totalSourceBytes += fs.statSync(full).size; } catch (_) {}
        }
        if (totalSourceBytes > 200 * 1024) {
            next({
                category: 'bundle',
                title: 'Tamaño de código fuente elevado (proxy de bundle)',
                evidence: `${(totalSourceBytes / 1024).toFixed(0)} KB en archivos fuente`,
                suggestion: 'Revisa dependencias, división de chunks y módulos no utilizados.',
                impact: 'medio',
                effort: 'medio',
                autoFixable: false,
            });
        }

        for (const dep of Object.keys(deps)) {
            if (dep.startsWith('@types/')) continue;
            const escaped = dep.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const needle = new RegExp(
                `(from\\s+["']${escaped}|require\\(["']${escaped}|import\\s*\\(["']${escaped})`
            );
            if (!sourceContents.some(content => needle.test(content))) {
                next({
                    category: 'deps',
                    title: `Dependencia aparentemente sin uso: ${dep}`,
                    file: 'package.json',
                    evidence: 'sin imports/requires en el código fuente',
                    suggestion: `Confirma y elimina "${dep}" para reducir bundle e install time.`,
                    impact: 'medio',
                    effort: 'bajo',
                    autoFixable: false,
                });
            }
        }

        for (const full of files) {
            if (!/\.(js|jsx|ts|tsx|vue|svelte)$/i.test(full)) continue;
            if (/\.(test|spec)\./.test(full)) continue;
            const file = _rel(root, full);
            let content;
            let canProposeEdits = false;
            try {
                canProposeEdits = fs.statSync(full).size <= 180000;
                content = readFileSafe(file, { maxBytes: 300000 }).content;
            } catch (_) {
                continue;
            }
            const lines = content.split(/\r?\n/);
            const logLines = lines.filter(line =>
                /^\s*console\.log\s*\(.*\)\s*;?\s*$/.test(line)
            );
            const count = (content.match(/\bconsole\.log\s*\(/g) || []).length;
            if (count === 0) continue;
            const proposedFixes = canProposeEdits && logLines.length === count
                ? _editFixes(file, content, logLines.map(old => ({ old, new: '' })))
                : [];
            next({
                category: 'cleanup',
                title: `console.log de producción en ${file}`,
                file,
                evidence: `${count} llamada(s) console.log`,
                suggestion: 'Elimina logs de producción o usa un logger condicional.',
                impact: 'bajo',
                effort: 'bajo',
                autoFixable: proposedFixes.length > 0,
                ...(proposedFixes.length > 0 ? { proposedFixes } : {}),
            });
        }

        for (let i = 0; i < sourceFiles.length; i++) {
            const content = sourceContents[i];
            const file = _rel(root, sourceFiles[i]);
            const branches = (content.match(/\b(?:if|for|while|case|catch)\b|&&|\|\||\?/g) || []).length;
            if (branches > 30) {
                next({
                    category: 'complexity',
                    title: `Complejidad alta en ${file}`,
                    file,
                    evidence: `${branches} puntos de decisión`,
                    suggestion: 'Extrae funciones puras y reduce el anidamiento.',
                    impact: 'medio',
                    effort: 'medio',
                    autoFixable: false,
                });
            }
            if (/\beval\s*\(/.test(content)) {
                next({
                    category: 'security',
                    title: `Uso de eval() en ${file}`,
                    file,
                    evidence: 'eval() detectado',
                    suggestion: 'Elimina eval(); usa JSON.parse o un intérprete acotado.',
                    impact: 'alto',
                    effort: 'bajo',
                    autoFixable: false,
                });
            }
        }

        this.metrics.recommendations += recommendations.length;
        return { recommendations, generatedAt: Date.now(), projectRoot: root };
    }

    getState() { return { metrics: { ...this.metrics } }; }
    update() { return this.getState(); }
    updateSlow() {}
    exportData() { return this.getState(); }
    importData() { return true; }
    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {}
}

export const optimizationAdvisor = new OptimizationAdvisor();
export const __testing = { _walk, _rel, _editFixes };
