// src/coding/ProjectContextLoader.js
// V1.1 — Carga el contexto completo de un proyecto existente.
//
// CAMBIOS V1.1 (respecto a V1.0):
//   · [NEW] `_detectStack` amplía detección a: bun, deno, pnpm, yarn,
//     vite (explicit), astro, remix, hono, solid, qwik, sveltekit.
//     AÃ±ade `packageManager` y `nodeVersion` (.nvmrc / .node-version).
//   · [NEW] Detecta DB más robusta: drizzle, knex, better-sqlite3,
//     mysql2, pg, mongodb, sqlite3, turso, neon, supabase.
//   · [NEW] Detecta styling: unocss, panda, vanilla-extract.
//   Â· [NEW] `_detectEntryPoints` incluye `src/main.tsx`, `src/App.tsx`,
//     `app/layout.tsx`, `pages/index.tsx`, `svelte.config.js`, `deno.json`,
//     `bun.lockb`, `astro.config.mjs`, `vite.config.ts`, etc.
//   Â· [NEW] `_detectFeatures` â€” parsea el Ã¡rbol de `app/` (Next App Router)
//     y `pages/` para listar rutas existentes. Útil para que el agente
//     vea "ya hay /menu, /about" antes de crear otra.
//   Â· [NEW] `summaryText` incluye `recentFilesCount` y `featuresFromFs`.
//   · Conservado V1.0: cache por manifestLastRun, findRelevantFiles,
//     formatContextBlock, _extractConventions.

import fs from 'fs';
import path from 'path';
import { projectManifest } from './ProjectManifest.js';
import { projectMemory } from './ProjectMemory.js';
import { tuning } from '../config/tuning.js';
import { detectLanguageProfiles } from './LanguageProfiles.js';

const MAX_SAMPLE_FILES = 5;
const MAX_RELEVANT_FILES = 25;

export class ProjectContextLoader {
    constructor() {
        this._cache = new Map();
        this.metrics = {
            loads: 0,
            cacheHits: 0,
            detections: 0,
            conventionsExtracted: 0,
        };
    }

    // ═══════════════════════════════════════════════════════════
    // API PRINCIPAL
    // ═══════════════════════════════════════════════════════════

    async load(projectId, projectRoot, options = {}) {
        if (!projectId || !projectRoot) {
            throw new Error('projectId y projectRoot son requeridos');
        }

        this.metrics.loads++;

        const cached = this._cache.get(projectId);
        const manifest = projectManifest.load(projectId, projectRoot);
        const manifestLastRun = manifest?.lastRunAt || 0;

        if (!options.force && cached && cached.projectRoot === projectRoot
            && cached._manifestLastRun === manifestLastRun) {
            this.metrics.cacheHits++;
            return cached;
        }

        const stack = this._detectStack(projectRoot);
        if (tuning('coding.polyglotEnabled', false) === true) {
            stack.languageProfiles = detectLanguageProfiles({
                has: (file) => fs.existsSync(path.join(projectRoot, file)),
            });
        }
        const files = options.includeFiles !== false ? await this._getIndexedFiles(projectRoot) : [];
        const conventions = this._extractConventions(projectRoot, files);
        const entryPoints = this._detectEntryPoints(files);
        const featuresFromFs = this._detectFeatures(projectRoot, stack);
        const recentFiles = this._getRecentFilesCount(projectRoot);

        const context = {
            projectId,
            projectRoot,
            manifest,
            stack,
            files,
            conventions,
            entryPoints,
            featuresFromFs,
            recentFilesCount: recentFiles,
            _manifestLastRun: manifestLastRun,
            _loadedAt: Date.now(),
        };

        context.summaryText = this._buildSummaryText(context);

        this._cache.set(projectId, context);
        return context;
    }

    invalidate(projectId) {
        this._cache.delete(projectId);
    }

    findRelevantFiles(context, task, options = {}) {
        const max = options.max || MAX_RELEVANT_FILES;
        if (!context || !Array.isArray(context.files)) return [];

        const taskLower = String(task || '').toLowerCase();
        const scores = new Map();

        const keywords = this._extractKeywords(taskLower);

        for (const f of context.files) {
            let score = 0;
            const fLower = f.toLowerCase();

            for (const kw of keywords) {
                if (fLower.includes(kw)) score += 10;
            }

            if (/^(app|src|lib|components|pages)\//.test(f)) score += 2;
            if (context.entryPoints.includes(f)) score += 3;

            if (score > 0) scores.set(f, score);
        }

        if (context.manifest && Array.isArray(context.manifest.features)) {
            for (const feature of context.manifest.features) {
                const featureText = `${feature.id} ${feature.name}`.toLowerCase();
                const matches = keywords.some(kw => featureText.includes(kw));
                if (matches) {
                    for (const f of (feature.files || [])) {
                        scores.set(f, (scores.get(f) || 0) + 5);
                    }
                }
            }
        }

        const sorted = [...scores.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, max)
            .map(([f]) => f);

        return sorted;
    }

    formatContextBlock(context, options = {}) {
        if (!context) return '';
        const maxLength = options.maxLength || 4000;
        const mode = options.mode || 'edit';
        const relevantFiles = options.relevantFiles || null;

        const lines = [];
        lines.push('═══════════ CONTEXTO DEL PROYECTO ═══════════');

        if (context.manifest) {
            lines.push(`Proyecto: ${context.manifest.projectId}`);
            if (context.manifest.userTask) {
                lines.push(`Task original del usuario: ${context.manifest.userTask}`);
            }
            if (context.manifest.detectedDomain && context.manifest.detectedDomain !== 'unknown') {
                lines.push(`Domain: ${context.manifest.detectedDomain}`);
            }
        } else {
            lines.push(`Proyecto: ${context.projectId}`);
        }

        if (context.stack) {
            lines.push('');
            lines.push('Stack detectado:');
            if (context.stack.framework) lines.push(`  framework: ${context.stack.framework}`);
            if (context.stack.language) lines.push(`  language: ${context.stack.language}`);
            if (context.stack.packageManager) lines.push(`  package manager: ${context.stack.packageManager}`);
            if (context.stack.db) lines.push(`  database: ${context.stack.db}`);
            if (context.stack.styling) lines.push(`  styling: ${context.stack.styling}`);
            if (context.stack.testRunner) lines.push(`  test runner: ${context.stack.testRunner}`);
            if (context.stack.nodeVersion) lines.push(`  node version: ${context.stack.nodeVersion}`);
        }

        if (context.manifest && Array.isArray(context.manifest.features)
            && context.manifest.features.length > 0) {
            lines.push('');
            lines.push('Features YA implementadas:');
            for (const f of context.manifest.features) {
                const fileCount = (f.files || []).length;
                lines.push(`  Â· ${f.name} (${f.id})${fileCount > 0 ? ` [${fileCount} archivos]` : ''}`);
            }
            if (mode === 'edit') {
                lines.push('');
                lines.push('⚠️ NO dupliques estas features. Si la tarea se relaciona con alguna,');
                lines.push('   EDITA los archivos existentes en lugar de crear nuevos.');
            }
        }

        // Rutas detectadas del filesystem (Next App Router / Pages)
        if (Array.isArray(context.featuresFromFs) && context.featuresFromFs.length > 0) {
            lines.push('');
            lines.push('Rutas YA existentes en el filesystem:');
            for (const r of context.featuresFromFs.slice(0, 30)) {
                lines.push(`  · ${r.route} (${r.file})`);
            }
            if (context.featuresFromFs.length > 30) {
                lines.push(`  … y ${context.featuresFromFs.length - 30} más`);
            }
        }

        if (context.recentFilesCount > 0) {
            lines.push('');
            lines.push(`📝 ${context.recentFilesCount} archivo(s) modificados en la última hora. ` +
                       `Si vas a modificar algo reciente, usa "read" primero.`);
        }

        if (context.conventions) {
            const c = context.conventions;
            const bits = [];
            if (c.naming?.components) bits.push(`componentes=${c.naming.components}`);
            if (c.naming?.hooks) bits.push(`hooks=${c.naming.hooks}`);
            if (c.naming?.services) bits.push(`servicios=${c.naming.services}`);
            if (c.imports?.alias) bits.push(`alias=${c.imports.alias}`);
            if (bits.length > 0) {
                lines.push('');
                lines.push(`Convenciones detectadas: ${bits.join(' · ')}`);
            }
        }

        const filesToShow = relevantFiles || context.files;
        if (Array.isArray(filesToShow) && filesToShow.length > 0) {
            lines.push('');
            lines.push('Archivos existentes' + (relevantFiles ? ' (relevantes a la tarea)' : '') + ':');
            const showMax = Math.min(filesToShow.length, MAX_RELEVANT_FILES);
            for (let i = 0; i < showMax; i++) {
                lines.push(`  · ${filesToShow[i]}`);
            }
            if (filesToShow.length > showMax) {
                lines.push(`  … y ${filesToShow.length - showMax} más`);
            }
        }

        if (Array.isArray(context.entryPoints) && context.entryPoints.length > 0) {
            lines.push('');
            lines.push('Entry points del proyecto:');
            for (const f of context.entryPoints.slice(0, 5)) {
                lines.push(`  · ${f}`);
            }
        }

        if (context.manifest && Array.isArray(context.manifest.notes)
            && context.manifest.notes.length > 0) {
            lines.push('');
            lines.push('Notas del proyecto:');
            for (const n of context.manifest.notes.slice(-5)) {
                lines.push(`  · ${n}`);
            }
        }

        if (mode === 'edit') {
            lines.push('');
            lines.push('═══════════ REGLAS DE EDICIÓN ═══════════');
            lines.push('Estás EDITANDO un proyecto existente, NO creando uno nuevo.');
            lines.push('');
            lines.push('1. Los archivos listados arriba YA EXISTEN. Puedes editarlos con "edit" o sobreescribirlos con "write" si es necesario.');
            lines.push('2. NO crees archivos base que ya existen (package.json, tsconfig.json, etc.).');
            lines.push('3. Reutiliza helpers, componentes, tipos y servicios existentes. NO dupliques lógica.');
            lines.push('4. Sigue las convenciones detectadas (naming, imports, structure).');
            lines.push('5. Si la tarea es añadir una feature, intégrala en la arquitectura actual (no rehagas la estructura).');
            lines.push('6. Antes de hacer "edit" en un archivo, si no conoces su contenido exacto, haz "read" primero.');
            lines.push('7. Si modificas el schema de Prisma, recuerda actualizar el cliente con "npx prisma generate" vía step "shell".');
        }

        let text = lines.join('\n');
        if (text.length > maxLength) {
            text = text.substring(0, maxLength - 50) + '\n…[contexto truncado]';
        }
        return text;
    }

    // ═══════════════════════════════════════════════════════════
    // DETECCIÓN DE STACK
    // ═══════════════════════════════════════════════════════════

    _detectStack(projectRoot) {
        this.metrics.detections++;
        const has = (f) => fs.existsSync(path.join(projectRoot, f));
        const stack = {
            framework: null,
            language: null,
            packageManager: null,
            nodeVersion: null,
            db: null,
            styling: null,
            testRunner: null,
        };

        // ─── package manager ───
        if (has('bun.lockb') || has('bun.lock')) stack.packageManager = 'bun';
        else if (has('pnpm-lock.yaml')) stack.packageManager = 'pnpm';
        else if (has('yarn.lock')) stack.packageManager = 'yarn';
        else if (has('package-lock.json')) stack.packageManager = 'npm';

        // ─── node version ───
        if (has('.nvmrc')) {
            try { stack.nodeVersion = fs.readFileSync(path.join(projectRoot, '.nvmrc'), 'utf8').trim(); } catch (_) {}
        } else if (has('.node-version')) {
            try { stack.nodeVersion = fs.readFileSync(path.join(projectRoot, '.node-version'), 'utf8').trim(); } catch (_) {}
        }

        // ─── deno / bun (prioridad sobre package.json) ───
        if (has('deno.json') || has('deno.jsonc')) {
            stack.language = 'typescript';
            stack.framework = 'deno';
            stack.packageManager = stack.packageManager || 'deno';
        }

        // ─── package.json → framework + language ───
        if (has('package.json')) {
            try {
                const pkg = JSON.parse(
                    fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8')
                );
                const deps = {
                    ...(pkg.dependencies || {}),
                    ...(pkg.devDependencies || {}),
                };

                // Framework
                if (deps.next) stack.framework = 'nextjs';
                else if (deps.nuxt) stack.framework = 'nuxt';
                else if (deps['@sveltejs/kit']) stack.framework = 'sveltekit';
                else if (deps.svelte) stack.framework = 'svelte';
                else if (deps.astro) stack.framework = 'astro';
                else if (deps['@remix-run/react']) stack.framework = 'remix';
                else if (deps.vue) stack.framework = 'vue';
                else if (deps.solid) stack.framework = 'solid';
                else if (deps['@builder.io/qwik']) stack.framework = 'qwik';
                else if (deps.react) stack.framework = 'react';
                else if (deps.express) stack.framework = 'express';
                else if (deps.fastify) stack.framework = 'fastify';
                else if (deps.hono) stack.framework = 'hono';
                else if (deps.koa) stack.framework = 'koa';
                else if (deps['@nestjs/core']) stack.framework = 'nestjs';

                // Language
                if (deps.typescript || has('tsconfig.json')) stack.language = 'typescript';
                else if (has('package.json')) stack.language = 'javascript';

                // DB (más completa)
                if (deps['@prisma/client'] || deps.prisma) stack.db = 'prisma';
                else if (deps['drizzle-orm']) stack.db = 'drizzle';
                else if (deps.knex) stack.db = 'knex';
                else if (deps['better-sqlite3']) stack.db = 'better-sqlite3';
                else if (deps.sqlite3) stack.db = 'sqlite3';
                else if (deps.pg) stack.db = 'postgres';
                else if (deps.mysql2 || deps.mysql) stack.db = 'mysql';
                else if (deps.mongoose || deps.mongodb) stack.db = 'mongodb';
                else if (deps['@libsql/client']) stack.db = 'turso';
                else if (deps['@neondatabase/serverless']) stack.db = 'neon';
                else if (deps['@supabase/supabase-js']) stack.db = 'supabase';

                // Styling
                if (deps.tailwindcss) stack.styling = 'tailwind';
                else if (deps.unocss) stack.styling = 'unocss';
                else if (deps['@pandacss/dev']) stack.styling = 'panda';
                else if (deps['@vanilla-extract/css']) stack.styling = 'vanilla-extract';
                else if (deps['styled-components']) stack.styling = 'styled-components';
                else if (deps['@emotion/react']) stack.styling = 'emotion';
                else if (deps.sass || deps['node-sass']) stack.styling = 'sass';

                // Test runner
                if (deps.vitest) stack.testRunner = 'vitest';
                else if (deps.jest) stack.testRunner = 'jest';
                else if (deps.mocha) stack.testRunner = 'mocha';
                else if (deps.ava) stack.testRunner = 'ava';
                else if (deps['@playwright/test']) stack.testRunner = 'playwright';
            } catch (_) {}
        }

        // ─── Otros lenguajes ───
        if (has('Cargo.toml') && !stack.language) {
            stack.language = 'rust';
            stack.framework = 'cargo';
        }
        if (has('go.mod') && !stack.language) {
            stack.language = 'go';
            stack.framework = 'gomod';
        }
        if ((has('pyproject.toml') || has('requirements.txt')) && !stack.language) {
            stack.language = 'python';
            if (has('manage.py')) stack.framework = 'django';
            else if (has('app/main.py') || has('main.py')) stack.framework = 'fastapi';
            else if (has('flask_app.py')) stack.framework = 'flask';
        }

        // ─── DB detalle (Prisma) ───
        if (stack.db === 'prisma' && has('prisma/schema.prisma')) {
            try {
                const schema = fs.readFileSync(
                    path.join(projectRoot, 'prisma/schema.prisma'),
                    'utf8'
                );
                const providerMatch = schema.match(/provider\s*=\s*"(\w+)"/);
                if (providerMatch) {
                    stack.db = `prisma+${providerMatch[1]}`;
                }
            } catch (_) {}
        }

        // ─── Config específica de Next.js ───
        if (stack.framework === 'nextjs') {
            const isAppRouter = has('app') || has('src/app');
            if (isAppRouter) {
                stack.framework = 'nextjs+app-router';
            } else if (has('pages')) {
                stack.framework = 'nextjs+pages-router';
            }
        }

        return stack;
    }

    // ═══════════════════════════════════════════════════════════
    // ARCHIVOS INDEXADOS
    // ═══════════════════════════════════════════════════════════

    async _getIndexedFiles(projectRoot) {
        const currentRoot = projectMemory.getState().currentRoot;
        if (!currentRoot || path.resolve(projectRoot) !== path.resolve(currentRoot)) {
            const files = await projectMemory.scanRoot(projectRoot);
            return files.map(f => f.rel).sort();
        }
        const all = projectMemory.getAllFiles() || [];
        return all.map(f => f.rel).sort();
    }

    _getRecentFilesCount(projectRoot) {
        try {
            const currentRoot = projectMemory.getState().currentRoot;
            if (!currentRoot || path.resolve(projectRoot) !== path.resolve(currentRoot)) return 0;
            if (typeof projectMemory.getRecentFiles === 'function') {
                return projectMemory.getRecentFiles({ sinceMs: 3600000, max: 500 }).length;
            }
        } catch (_) {}
        return 0;
    }

    // ═══════════════════════════════════════════════════════════
    // FEATURES DESDE EL FILESYSTEM
    // ═══════════════════════════════════════════════════════════

    _detectFeatures(projectRoot, stack) {
        const out = [];
        const fw = String(stack?.framework || '').toLowerCase();

        // Next App Router
        if (fw.startsWith('nextjs') && fw.includes('app-router')) {
            for (const base of ['app', 'src/app']) {
                const dir = path.join(projectRoot, base);
                if (fs.existsSync(dir)) {
                    this._walkAppRouter(dir, '', out, base);
                    // FIX-BAJO-2: API routes (app/api/**/route.ts)
                    const _api = path.join(dir, 'api');
                    if (fs.existsSync(_api)) this._walkNextApiRoutes(_api, '/api', out);
                }
            }
        }

        // Next Pages Router
        if (fw.startsWith('nextjs') && fw.includes('pages-router')) {
            for (const base of ['pages', 'src/pages']) {
                const dir = path.join(projectRoot, base);
                if (fs.existsSync(dir)) {
                    this._walkPagesRouter(dir, '', out, base);
                }
            }
        }

        return out.slice(0, 100);
    }

    _walkAppRouter(dirAbs, prefix, out, base) {
        let entries;
        try { entries = fs.readdirSync(dirAbs, { withFileTypes: true }); }
        catch (_) { return; }
        for (const entry of entries) {
            if (entry.name.startsWith('_') || entry.name === 'api') continue;
            if (entry.name.startsWith('(') && entry.name.endsWith(')')) {
                // Route group — no añade segmento
                if (entry.isDirectory()) {
                    this._walkAppRouter(
                        path.join(dirAbs, entry.name),
                        prefix,
                        out,
                        `${base}/${entry.name}`
                    );
                }
                continue;
            }
            if (entry.name.startsWith('[')) continue;
            const abs = path.join(dirAbs, entry.name);
            if (entry.isDirectory()) {
                this._walkAppRouter(abs, prefix + '/' + entry.name, out, `${base}/${entry.name}`);
            } else if (/^page\.(tsx|jsx|ts|js)$/.test(entry.name)) {
                out.push({ route: prefix || '/', file: `${base}${prefix}/page` });
            }
        }
    }

// FIX-BAJO-2: walker de API routes (app/api/**/route.ts)
    _walkNextApiRoutes(dirAbs, prefix, out) {
        let entries;
        try { entries = fs.readdirSync(dirAbs, { withFileTypes: true }); } catch (_) { return; }
        for (const entry of entries) {
            if (entry.name.startsWith('_') || entry.name.startsWith('[')) continue;
            if (entry.name.startsWith('(') && entry.name.endsWith(')')) {
                if (entry.isDirectory()) {
                    this._walkNextApiRoutes(path.join(dirAbs, entry.name), prefix, out);
                }
                continue;
            }
            const abs = path.join(dirAbs, entry.name);
            if (entry.isDirectory()) this._walkNextApiRoutes(abs, prefix + '/' + entry.name, out);
            else if (/^route\.(ts|js)$/.test(entry.name)) out.push({ route: prefix, file: path.join(dirAbs, entry.name).replace(/\\/g, '/'), isApi: true });
        }
    }

    _walkPagesRouter(dirAbs, prefix, out, base) {
        let entries;
        try { entries = fs.readdirSync(dirAbs, { withFileTypes: true }); }
        catch (_) { return; }
        for (const entry of entries) {
            if (entry.name.startsWith('_') || entry.name === 'api') continue;
            if (entry.name.startsWith('[')) continue;
            const abs = path.join(dirAbs, entry.name);
            if (entry.isDirectory()) {
                this._walkPagesRouter(abs, prefix + '/' + entry.name, out, `${base}/${entry.name}`);
            } else if (/\.(tsx|jsx|ts|js)$/.test(entry.name)) {
                const name = entry.name.replace(/\.(tsx|jsx|ts|js)$/, '');
                if (name === 'index') {
                    out.push({ route: prefix || '/', file: `${base}${prefix}/index` });
                } else {
                    out.push({ route: prefix + '/' + name, file: `${base}${prefix}/${name}` });
                }
            }
        }
    }

    // ═══════════════════════════════════════════════════════════
    // CONVENCIONES
    // ═══════════════════════════════════════════════════════════

    _extractConventions(projectRoot, files) {
        this.metrics.conventionsExtracted++;

        const conventions = {
            naming: { components: null, hooks: null, services: null, utils: null },
            imports: { alias: null, style: null },
            types: '',
            structure: [],
        };

        if (fs.existsSync(path.join(projectRoot, 'tsconfig.json'))) {
            try {
                const tsconfig = JSON.parse(
                    fs.readFileSync(path.join(projectRoot, 'tsconfig.json'), 'utf8')
                );
                const paths = tsconfig.compilerOptions?.paths || {};
                for (const [alias] of Object.entries(paths)) {
                    if (alias.endsWith('/*')) {
                        conventions.imports.alias = alias.slice(0, -2);
                        break;
                    }
                }
            } catch (_) {}
        }

        const pascalCount = files.filter(f => /\/[A-Z][a-zA-Z0-9]*\.(tsx|jsx|vue|svelte)$/.test(f)).length;
        const camelCount = files.filter(f => /\/use[A-Z][a-zA-Z0-9]*\.(ts|tsx|js|jsx)$/.test(f)).length;
        const kebabServiceCount = files.filter(f => /[a-z0-9]-[a-z0-9].*\.service\.(ts|js)$/.test(f)).length;
        const camelServiceCount = files.filter(f => /[a-z][a-zA-Z0-9]*Service\.(ts|js)$/.test(f)).length;

        if (pascalCount > 0) conventions.naming.components = 'PascalCase';
        if (camelCount > 0) conventions.naming.hooks = 'useCamelCase';
        if (kebabServiceCount > camelServiceCount && kebabServiceCount > 0) {
            conventions.naming.services = 'kebab-case.service';
        } else if (camelServiceCount > 0) {
            conventions.naming.services = 'camelCaseService';
        }

        const topDirs = new Set();
        for (const f of files) {
            const parts = f.split('/');
            if (parts.length > 1) topDirs.add(parts[0]);
        }
        conventions.structure = [...topDirs].sort();

        if (topDirs.has('types') || topDirs.has('src/types')) {
            conventions.types = 'types/ directory';
        } else if (files.some(f => f.endsWith('.types.ts'))) {
            conventions.types = 'inline *.types.ts';
        }

        if (files.length > 0) {
            const sampleFiles = files.slice(0, MAX_SAMPLE_FILES);
            let externalFirst = 0;
            let internalFirst = 0;

            for (const rel of sampleFiles) {
                const abs = path.join(projectRoot, rel);
                if (!fs.existsSync(abs)) continue;
                try {
                    const content = fs.readFileSync(abs, 'utf8');
                    const lines = content.split('\n');
                    let firstExternal = -1;
                    let firstInternal = -1;
                    for (let i = 0; i < Math.min(lines.length, 30); i++) {
                        const line = lines[i];
                        if (!line.startsWith('import ')) continue;
                        const isInternal = /from\s+['"]@?\//.test(line);
                        if (isInternal && firstInternal === -1) firstInternal = i;
                        if (!isInternal && firstExternal === -1) firstExternal = i;
                    }
                    if (firstExternal >= 0 && firstInternal >= 0) {
                        if (firstExternal < firstInternal) externalFirst++;
                        else internalFirst++;
                    }
                } catch (_) {}
            }

            if (externalFirst > internalFirst) {
                conventions.imports.style = 'external-first';
            } else if (internalFirst > externalFirst) {
                conventions.imports.style = 'internal-first';
            }
        }

        return conventions;
    }

    // ═══════════════════════════════════════════════════════════
    // ENTRY POINTS
    // ═══════════════════════════════════════════════════════════

    _detectEntryPoints(files) {
        const patterns = [
            /^(src\/)?app\/page\.(tsx|jsx|ts|js)$/,
            /^(src\/)?app\/layout\.(tsx|jsx|ts|js)$/,
            /^(src\/)?pages\/index\.(tsx|jsx|ts|js)$/,
            /^(src\/)?pages\/_app\.(tsx|jsx|ts|js)$/,
            /^(src\/)?main\.(tsx|jsx|ts|js)$/,
            /^(src\/)?index\.(tsx|jsx|ts|js|html)$/,
            /^(src\/)?App\.(tsx|jsx|ts|js|svelte|vue)$/,
            /^index\.html$/,
            /^package\.json$/,
            /^prisma\/schema\.prisma$/,
            /^svelte\.config\.js$/,
            /^deno\.jsonc?$/,
            /^astro\.config\.mjs$/,
            /^vite\.config\.(ts|js|mjs)$/,
            /^next\.config\.(js|mjs)$/,
            /^bun\.lockb?$/,
        ];

        const found = [];
        for (const f of files) {
            for (const pattern of patterns) {
                if (pattern.test(f)) {
                    found.push(f);
                    break;
                }
            }
        }
        return found;
    }

    // ═══════════════════════════════════════════════════════════
    // KEYWORDS
    // ═══════════════════════════════════════════════════════════

    _extractKeywords(taskLower) {
        const stopwords = new Set([
            'the', 'and', 'for', 'con', 'los', 'las', 'una', 'del', 'por',
            'que', 'como', 'pero', 'más', 'sin', 'sobre', 'todo', 'hacer',
            'añade', 'agrega', 'crea', 'modifica', 'cambia', 'arregla',
            'please', 'necesito', 'quiero', 'tengo', 'tiene', 'ser',
            'está', 'esta', 'esto', 'eso', 'esa', 'ese', 'cómo', 'qué',
            'cuál', 'donde', 'dónde', 'cuando', 'cuándo', 'para', 'por',
            'con', 'sin', 'bajo', 'sobre', 'entre', 'hasta', 'desde',
            'este', 'esta', 'estos', 'estas', 'ese', 'esa', 'esos', 'esas',
        ]);

        return String(taskLower || '')
            .replace(/[^a-záéíóúñ0-9_\s-]/g, ' ')
            .split(/\s+/)
            .filter(w => w.length >= 3 && !stopwords.has(w))
            .filter((w, i, arr) => arr.indexOf(w) === i)
            .slice(0, 15);
    }

    // ═══════════════════════════════════════════════════════════
    // RESUMEN
    // ═══════════════════════════════════════════════════════════

    _buildSummaryText(context) {
        if (!context) return '';
        const lines = [];
        lines.push(`Proyecto: ${context.projectId}`);

        if (context.stack) {
            const bits = [];
            if (context.stack.framework) bits.push(context.stack.framework);
            if (context.stack.language) bits.push(context.stack.language);
            if (context.stack.db) bits.push(context.stack.db);
            if (bits.length > 0) lines.push(`Stack: ${bits.join(' + ')}`);
        }

        if (context.manifest) {
            if (context.manifest.userTask) {
                lines.push(`Task: ${context.manifest.userTask.substring(0, 150)}`);
            }
            const featuresCount = (context.manifest.features || []).length;
            if (featuresCount > 0) {
                lines.push(`Features: ${featuresCount}`);
            }
        }

        if (Array.isArray(context.featuresFromFs) && context.featuresFromFs.length > 0) {
            lines.push(`Rutas existentes: ${context.featuresFromFs.length}`);
        }

        lines.push(`Archivos indexados: ${(context.files || []).length}`);
        if (context.recentFilesCount > 0) {
            lines.push(`Modificados última hora: ${context.recentFilesCount}`);
        }

        // FIX(env-memory): entorno verificado persistido entre sesiones.
        try {
            const envText = projectMemory.formatEnvironmentForContext(context.projectId);
            if (envText) lines.push('', envText);
        } catch (_) {}

        return lines.join('\n');
    }

    // ═══════════════════════════════════════════════════════════
    // ESTADO
    // ═══════════════════════════════════════════════════════════

    // ═══════════════════════════════════════════════════════════
    // ESTADO
    // ═══════════════════════════════════════════════════════════

    getState() {
        return {
            cachedContexts: this._cache.size,
            projectIds: [...this._cache.keys()],
            metrics: { ...this.metrics },
        };
    }

    reset() {
        this._cache.clear();
        this.metrics = {
            loads: 0,
            cacheHits: 0,
            detections: 0,
            conventionsExtracted: 0,
        };
    }

    async initialize() { return true; }
    update() { return this.getState(); }
    updateSlow() {}
    exportData() { return this.getState(); }
    importData() { return true; }
    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() { this.reset(); }
}

export const projectContextLoader = new ProjectContextLoader();
