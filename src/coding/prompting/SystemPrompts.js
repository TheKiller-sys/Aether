import fs from 'fs';
import path from 'path';
import { buildPerspectiveBlock } from '../RepairPerspectives.js';
import { contractToPromptBlock } from '../ExecutionContract.js';

export const MAX_FILES_IN_PROMPT = 50;

export function createSystemPrompts(dependencies = {}) {
    const {
        tuning, contextWindow, projectMemory, projectManager, readFileSafe, statFile,
        formatPartForPrompt, toPublicUrl, detectLanguageProfiles, getProjectRootSafe,
        getContract,
    } = dependencies;

function _polyglotContext(projectContext) {
    if (tuning('coding.polyglotEnabled', false) !== true || !projectContext?.projectRoot) return '';
    const knownFiles = new Set((projectContext.files || [])
        .map(file => file?.rel || file?.path)
        .filter(Boolean)
        .map(file => String(file).replace(/\\/g, '/')));
    const profiles = detectLanguageProfiles({
        has: (file) => knownFiles.has(file)
            || fs.existsSync(path.join(projectContext.projectRoot, file)),
    });
    if (!profiles.polyglot) return '';
    return `Perfiles de lenguaje detectados: ${profiles.layers.join(', ')}. ` +
        'Respeta las herramientas y manifiestos de cada lenguaje; evita mezclar comandos o dependencias entre capas.';
}

function _appendProjectInventory(lines, exploration) {
    const maxIndexFiles = Math.max(
        1,
        Number(tuning('coding.maxIndexFiles', 500)) || 500
    );
    const files = Array.isArray(exploration?.indexedFiles)
        ? exploration.indexedFiles.slice(0, maxIndexFiles)
        : [];
    if (files.length === 0) return;

    const maxChars = 40000;
    const detailLimit = 50;
    const symbolsByFile = new Map(
        (Array.isArray(exploration.symbols) ? exploration.symbols : [])
            .map(entry => [entry.file, entry.symbols])
    );
    lines.push('═══════════ INVENTARIO DEL PROYECTO ═══════════');
    lines.push(
        `Total indexado: ${files.length} archivos; los primeros ${Math.min(files.length, detailLimit)} ` +
        'se muestran en detalle. Usa analyze_project para recorrer el índice completo.'
    );
    let usedChars = 0;
    let included = 0;
    for (const file of files.slice(0, detailLimit)) {
        const symbols = (symbolsByFile.get(file) || [])
            .map(symbol => symbol?.name)
            .filter(Boolean)
            .slice(0, 6)
            .join(', ');
        const line = `${file}${symbols ? ` :: ${symbols}` : ''}`;
        if (usedChars + line.length + 1 > maxChars) break;
        lines.push(line);
        usedChars += line.length + 1;
        included++;
    }
    if (included < files.length) {
        lines.push(
            `… ${files.length - included} archivos omitidos. Usa analyze_project ` +
            `{mode:"index", offset:${included}, limit:100} y sigue nextOffset hasta null.`
        );
    }
    lines.push('');
}

function _appendAnalyzeProjectInstructions(lines) {
    lines.push('Antes de proponer steps, si el inventario está truncado, recorre el resto con');
    lines.push('analyze_project {mode:"index", offset:<n>, limit:100} hasta nextOffset=null.');
    lines.push('No asumas que un archivo no existe sin comprobarlo con analyze_project.');
}

function _appendExecutionContract(lines, getContract) {
    const contract = typeof getContract === 'function' ? getContract() : null;
    if (!contract) return;
    const block = contractToPromptBlock(contract, 4000);
    if (block) {
        lines.push(block);
        lines.push('');
    }
}

function _appendMediaAssets(lines, mediaAssets, { framework = '', projectType = '' } = {}) {
    const assets = Array.isArray(mediaAssets)
        ? mediaAssets.filter(asset => asset?.path)
        : [];
    if (assets.length === 0) return;
    lines.push('═══════════ MEDIOS YA DESCARGADOS ═══════════');
    lines.push('Estos archivos YA existen en el proyecto. Usa sus rutas exactas;');
    lines.push('no vuelvas a buscarlos ni inventes rutas.');
    for (const asset of assets.slice(0, 20)) {
        const publicUrl = asset.publicUrl || toPublicUrl(asset.path, {
            framework: framework || asset.framework || '',
            projectType: projectType || asset.projectType || '',
        });
        lines.push(`  · ${asset.query || ''} → path="${asset.path}" url="${publicUrl}"`);
    }
    lines.push('');
}

// ═══════════════════════════════════════════════════════════════

// FIX-STDERR-FILE: intenta extraer el archivo de un error de diagnóstico.
// Primero usa e.file; si es null, parsea e.stderr buscando "./app/x/page.tsx"
// o "app/x/page.tsx:10:5". Se usa en _buildUserPrompt / _buildReplanPrompt /
// _buildPartUserPrompt para inyectar el contenido del archivo aunque el error
// de build haya llegado sin `file`.
function _extractFileFromDiagnosis(e) {
    if (!e || typeof e !== 'object') return null;
    if (typeof e.file === 'string' && e.file.length > 0) return e.file;
    const txt = String(e.stderr || e.message || '');
    if (!txt) return null;
    const validateCandidate = candidate => {
        if (!candidate || candidate.includes('node_modules')) return null;
        try {
            const info = statFile(candidate);
            return info.exists && info.isFile ? candidate : null;
        } catch (_) {
            return null;
        }
    };

    let m = txt.match(/(?:^|[\s"'\x60.(])((?:app|src|components|pages|lib|types|hooks)\/[^\s:()'"]+\.(?:tsx?|jsx?))(?:[:(](\d+))?/);
    if (m && m[1]) {
        const candidate = validateCandidate(m[1]);
        if (candidate) return candidate;
    }
    m = txt.match(/\/((?:app|src|components|pages|lib|types|hooks)\/[^\s:()'"]+\.(?:tsx?|jsx?))/);
    if (m && m[1]) {
        const candidate = validateCandidate(m[1]);
        if (candidate) return candidate;
    }
    return null;
}

function _appendSyntaxRepairGuidance(lines, diagnosis) {
    const syntaxErrors = diagnosis.filter(e =>
        /^TS1\d{3}$/.test(e?.code || '') ||
        e?.code === 'CONFIG_SYNTAX' ||
        e?.code === 'BUILD_FAIL' ||
        e?.code === 'BUILD_SYNTAX'
    );
    if (syntaxErrors.length === 0) return;

    const brokenFiles = [...new Set(
        syntaxErrors.map(e => e.file || _extractFileFromDiagnosis(e)).filter(Boolean)
    )];
    const syntaxErrorsWithLine = (diagnosis || []).filter(e =>
        /^TS1\d{3}$/.test(e?.code || '') && typeof e.line === 'number' && e.file
    );
    lines.push('');
    lines.push('═══════════ REGLA CRÍTICA — ERRORES DE SINTAXIS ═══════════');
    lines.push('Los siguientes archivos tienen ERRORES DE SINTAXIS:');
    for (const file of brokenFiles) {
        const hasExactSyntaxLine = syntaxErrorsWithLine.some(error => error.file === file);
        try {
            const fileInfo = statFile(file);
            if (!fileInfo.exists || !fileInfo.isFile) {
                throw new Error('archivo no disponible');
            }
            const content = readFileSafe(file).content;
            const lineCount = content.split('\n').length;
            lines.push(`  · ${file} (${lineCount} líneas)`);
            if (hasExactSyntaxLine) {
                lines.push('    → Usa "edit_by_range" alrededor de la línea exacta. NO uses "edit".');
            } else if (lineCount < 500) {
                lines.push('    → REGENERA EL ARCHIVO COMPLETO con "write". NO uses "edit".');
                lines.push('      El "old" exacto es imposible de acertar en archivos rotos.');
            } else {
                lines.push('    → Usa "edit_by_range" con fromLine/toLine del error. NO uses "edit".');
            }
        } catch (_) {
            lines.push(`  · ${file} (no se pudo leer — ${hasExactSyntaxLine ? 'usa "edit_by_range" en la línea exacta' : 'usa "write" para regenerar'})`);
        }
    }
    lines.push('');

    if (syntaxErrorsWithLine.length > 0) {
        lines.push('═══════════ HERRAMIENTA RECOMENDADA — edit_by_range ═══════════');
        lines.push('Los siguientes errores tienen línea EXACTA:');
        for (const error of syntaxErrorsWithLine.slice(0, 8)) {
            lines.push(`  · ${error.file}:${error.line} ${error.code} "${String(error.message || '').substring(0, 100)}"`);
        }
        lines.push('');
        lines.push('USA "edit_by_range" en lugar de "edit" para estos archivos:');
        lines.push('  { "kind": "edit_by_range", "path": "app/page.tsx", "fromLine": 11, "toLine": 13, "newContent": "líneas correctas" }');
        lines.push('');
        lines.push('edit_by_range NO requiere "old", valida con tsc después del cambio y revierte si el error persiste.');
        lines.push('');
    }
}

function _appendWritePreferenceGuidance(lines, diagnosis) {
    const syntaxErrors = (diagnosis || []).filter(error =>
        /^TS1\d{3}$/.test(error.code || '') ||
        error.code === 'CONFIG_SYNTAX' ||
        error.code === 'BUILD_SYNTAX'
    );
    if (syntaxErrors.length === 0) return;

    const brokenFiles = [...new Set(
        syntaxErrors.map(error => error.file || _extractFileFromDiagnosis(error)).filter(Boolean)
    )];

    lines.push('');
    lines.push('═══════════ REGLA: ERRORES DE SINTAXIS → USAR write ═══════════');
    lines.push('Los siguientes archivos tienen SYNTAX ERRORS. El "old" de un edit');
    lines.push('es imposible de acertar en archivos rotos. Usa "write" para');
    lines.push('regenerar el archivo completo correcto:');
    for (const file of brokenFiles) {
        try {
            const content = readFileSafe(file, { maxBytes: 200000 }).content;
            const lineCount = content.split('\n').length;
            if (lineCount < 500) {
                lines.push(`  · ${file} (${lineCount} líneas) → REGENERA CON "write"`);
            } else {
                lines.push(`  · ${file} (${lineCount} líneas) → usa "edit_by_range" en la línea del error`);
            }
        } catch (_) {
            lines.push(`  · ${file} → usa "write" para regenerar`);
        }
    }
    lines.push('');
}

// ═══════════════════════════════════════════════════════════════
// EDIT PLANNER
// ═══════════════════════════════════════════════════════════════



    class PromptBuilder {
    _buildSystemPrompt(mode = 'create') {
        const modeBlock = mode === 'edit'
            ? `═══════════ MODO EDICIÓN (CRÍTICO) ═══════════
Estás editando un proyecto que YA EXISTE. Lee con atención el bloque
de CONTEXTO DEL PROYECTO que viene en el prompt del usuario.

Reglas duras:
  1. NO crees archivos base que ya existen (package.json, tsconfig.json,
     next.config.js, etc.). Modificar esos archivos con "write" los
     sobrescribe y rompe el proyecto.
  2. Los archivos listados en "Archivos existentes" YA ESTÁN en el
     proyecto. Usa "edit" para modificarlos (con old+new exactos).
  3. Usa "write" SOLO para archivos NUEVOS que no existen todavía.
  4. Sigue las convenciones detectadas del proyecto (naming, imports,
     estructura de directorios).
  5. NO dupliques lógica existente. Si hay un helper o componente que
     hace lo que necesitas, reutilízalo.
  6. Antes de hacer "edit" sobre un archivo del que no conoces el
     contenido exacto, incluye un step "read" primero.
  7. Si modificas el schema de Prisma (prisma/schema.prisma), añade un
     step "shell" con "npx prisma generate" para regenerar el cliente.
`
            : '';

        return `Eres un ingeniero de software senior. Produces PLANES de edición en JSON estricto.

${modeBlock}
═══════════ FORMATO ═══════════
{
  "reasoning": "razonamiento breve de tu estrategia",
  "confidence": 0.0-1.0,
  "steps": [
    { "kind": "read",  "path": "src/x.js", "limit": 500, "reason": "..." },
    { "kind": "write", "path": "src/y.js", "content": "...", "reason": "..." },
    { "kind": "edit",  "path": "src/z.js", "old": "...", "new": "...", "reason": "..." },
    { "kind": "edit_by_range", "path": "src/z.js", "fromLine": 1, "toLine": 2, "newContent": "...", "reason": "..." },
    { "kind": "delete","path": "src/old.js", "reason": "..." },
    { "kind": "shell", "command": "npm install foo", "cwd": ".", "reason": "..." },
    { "kind": "verify","what": "syntax"|"tests"|"linter"|"both", "reason": "..." },
    { "kind": "ask",   "question": "...", "options": ["a","b"], "reason": "..." },
    { "kind": "note",  "note": "...", "reason": "..." },
    { "kind": "task_done", "summary": "...", "filesChanged": [...], "testsRun": true, "testsPassed": true }
  ]
}

═══════════ REGLAS GENERALES ═══════════
1. Devuelve SOLO el objeto JSON. Sin markdown, sin \`\`\`, sin texto antes ni después.
2. Usa "read" antes de "edit" si no conoces el contenido exacto.
3. En "edit", el campo "old" debe coincidir EXACTAMENTE con el archivo (incluida indentación) y ser ÚNICO.
4. Usa "write" para crear archivos nuevos o reescrituras completas.
5. Usa "shell" SOLO para comandos de la allowlist (npm, npx, node, python, pytest, cargo, go, git, rg, ls, cat, mkdir, cp, mv, find, grep).
6. Termina SIEMPRE con un step "task_done" cuando el objetivo esté cumplido.
   CRÍTICO: salvo que la tarea sea EXPLÍCITAMENTE de solo lectura
   (explicar / revisar / investigar), el plan DEBE incluir al menos UN step
   que MODIFIQUE archivos o estado: "write", "edit", "edit_by_range",
   "delete" o "shell".
   Un plan con solo "read"/"note"/"task_done" es INVÁLIDO y será rechazado.
7. FIX-V: NO ask with diagnosis.
   Si el prompt incluye un bloque "ERRORES ACTUALES" con archivo:línea:error,
   NUNCA uses "ask" para preguntar "¿qué cambios específicos en archivo X?".
   La respuesta está IMPLÍCITA en el diagnóstico. Debes:
     1. READ el archivo completo (o el bloque de la línea con error)
     2. ANALYZE el código alrededor de esa línea
     3. EDIT con el fix concreto
   Solo usa "ask" para decisiones de PRODUCTO (ej: "¿quieres A o B en el diseño?").
   Un error de compilación NUNCA requiere preguntar al usuario qué hacer.
8. Máximo ${tuning('planner.maxStepsPerPlan', 50)} steps.
9. Sé conciso en "reasoning" (máx 3 frases).
10. NUNCA uses paths absolutos, "~", ni "..". Todos los paths son relativos al root del proyecto.

Trabajas sobre el proyecto en ${getProjectRootSafe()}.`;
    }

    _buildUserPrompt({
        task, classification, exploration, diagnosis = null, mediaAssets = null,
        framework = '', projectType = '',
    }) {
        const lines = [];
        lines.push('═══════════ TAREA ═══════════');
        lines.push(task);
        lines.push('');

        if (classification) {
            lines.push('═══════════ CLASIFICACIÓN ═══════════');
            lines.push(`kind: ${classification.kind || '?'}`);
            lines.push(`confidence: ${Number(classification.confidence || 0).toFixed(2)}`);
            lines.push(`complexity: ${Number(classification.complexity || 0).toFixed(2)}`);
            const hints = classification.hints || {};
            if (hints.filesMentioned?.length > 0) {
                lines.push(`archivos mencionados: ${hints.filesMentioned.slice(0, 10).join(', ')}`);
            }
            if (hints.symbolsMentioned?.length > 0) {
                lines.push(`símbolos mencionados: ${hints.symbolsMentioned.slice(0, 10).join(', ')}`);
            }
            if (hints.keywords?.length > 0) {
                lines.push(`keywords: ${hints.keywords.slice(0, 12).join(', ')}`);
            }
            lines.push('');
        }

        if (exploration && Array.isArray(exploration.files) && exploration.files.length > 0) {
            lines.push('═══════════ ARCHIVOS RELEVANTES ═══════════');
            for (const f of exploration.files.slice(0, 20)) {
                lines.push(`  · ${f}`);
            }
            lines.push('');
        }

        if (exploration?.degraded) {
            lines.push('⚠️ Exploración degradada: algunos archivos pueden faltar.');
            lines.push('');
        }

        // FIX-W: inject diagnosis content
        if (Array.isArray(diagnosis) && diagnosis.length > 0) {
            lines.push('═══════════ ERRORES ACTUALES DEL PROYECTO ═══════════');
            lines.push('El sistema ya ejecutó tsc + node --check + npm run build ANTES de este plan.');
            lines.push('Estos son los errores REALES AHORA. NO uses "ask" para preguntar qué cambiar.');
            lines.push('');
            for (const e of diagnosis.slice(0, 15)) {
                const _df = e.file || _extractFileFromDiagnosis(e) || '?';
                const _loc = _df + (e.line ? ':' + e.line : '') + (e.column ? ':' + e.column : '');
                lines.push('  - [' + (e.type || 'tsc') + '] ' + _loc + ' ' + (e.code || '') + ' ' + String(e.message || '').substring(0, 200));
                if (!e.file && e.stderr) {
                    const _st = String(e.stderr).split('\n').filter(l => l.trim()).slice(-6).join(' | ').substring(0, 500);
                    if (_st) lines.push('      stderr: ' + _st);
                }
            }
            if (diagnosis.length > 15) lines.push('  ... +' + (diagnosis.length - 15) + ' más');
            lines.push('');
            _appendSyntaxRepairGuidance(lines, diagnosis);
            _appendWritePreferenceGuidance(lines, diagnosis);

            // ─── NUEVO V3.0: missing deps en el plan inicial ───
            try {
                const _hasMissingDep = (diagnosis || []).some(e =>
                    e.code === 'MISSING_DEP' ||
                    (/TS2307/.test(e.code || '') && !/['"]@\//.test(String(e.message || '')))
                );
                if (_hasMissingDep) {
                    const _firstMissing = (diagnosis || []).find(e =>
                        e.code === 'MISSING_DEP' ||
                        (/TS2307/.test(e.code || '') && !/['"]@\//.test(String(e.message || '')))
                    );
                    const _m = String(_firstMissing?.message || '').match(
                        /(?:Cannot find module|Module not found|Dependencia faltante:)\s*['":]?\s*['"]?([a-z@][a-z0-9._\-\/@]+)['"]?/i
                    );
                    const _pkg = _m?.[1];
                    if (_pkg) {
                        const _cleanPkg = _pkg.startsWith('@')
                            ? _pkg.split('/').slice(0, 2).join('/')
                            : _pkg.split('/')[0];
                        lines.push('');
                        lines.push('═══════════ MÓDULO EXTERNO FALTANTE (SHELL OBLIGATORIO) ═══════════');
                        lines.push(`El error NO es de código. El paquete "${_cleanPkg}" NO está en node_modules/.`);
                        lines.push('EL PRIMER STEP DEBE SER:');
                        lines.push(`  { "kind": "shell", "command": "npm install ${_cleanPkg}", "timeoutMs": 180000 }`);
                        lines.push('NO edites los .tsx: el import está bien, falta el paquete.');
                        lines.push('');
                    }
                }

                // Prisma
                const _hasPrisma = (diagnosis || []).some(e =>
                    /@prisma\/client.*did not initialize|prisma generate/i.test(
                        String(e.message || '') + ' ' + String(e.stderr || '')
                    )
                );
                if (_hasPrisma) {
                    lines.push('');
                    lines.push('═══════════ PRISMA CLIENT NO INICIALIZADO ═══════════');
                    lines.push('EL PRIMER STEP DEBE SER: { "kind": "shell", "command": "npx prisma generate" }');
                    lines.push('');
                }
            } catch (_) {}

            try {
                const _diagFilesW = new Set();
                for (const _eW of diagnosis) {
                    const _fW2 = _eW.file || _extractFileFromDiagnosis(_eW);
                    if (_fW2) _diagFilesW.add(_fW2);
                }
                const _maxFilesW = 4;
                const _fileListW = Array.from(_diagFilesW).slice(0, _maxFilesW);
                if (_fileListW.length > 0) {
                    lines.push('═══════════ CONTENIDO DE ARCHIVOS CON ERROR ═══════════');
                    lines.push('(líneas con >>> contienen el error reportado)');
                    lines.push('');
                    for (const _fW of _fileListW) {
                        try {
                            const _resW = readFileSafe(_fW, { maxBytes: 200000 });
                            const _linesW = _resW.content.split('\n');
                            const _errLnsW = diagnosis
                                .filter(_e => {
                                    const _ef = _e.file || _extractFileFromDiagnosis(_e);
                                    return _ef === _fW && typeof _e.line === 'number';
                                })
                                .map(_e => _e.line);
                            lines.push('──── ' + _fW + ' (' + _linesW.length + ' líneas) ────');
                            const _maxLnsW = 300;
                            for (let _iW = 0; _iW < Math.min(_linesW.length, _maxLnsW); _iW++) {
                                const _mkW = _errLnsW.includes(_iW + 1) ? '>>>' : '   ';
                                lines.push(_mkW + String(_iW + 1).padStart(4) + ' | ' + _linesW[_iW]);
                            }
                            if (_linesW.length > _maxLnsW) lines.push('... (' + (_linesW.length - _maxLnsW) + ' líneas más)');
                            lines.push('──── FIN ' + _fW + ' ────');
                            lines.push('');
                        } catch (_readErrW) {
                            lines.push('  (no pude leer ' + _fW + ': ' + _readErrW.message + ')');
                            lines.push('');
                        }
                    }
                }
            } catch (_wErr) {}
        }
        lines.push('═══════════ CONTEXTO DE ARCHIVOS ═══════════');
        const snap = contextWindow.snapshot({ maxChars: 40000 });
        lines.push(snap || '(vacío)');
        lines.push('');
        _appendProjectInventory(lines, exploration);
        _appendAnalyzeProjectInstructions(lines);
        _appendExecutionContract(lines, getContract);
        _appendMediaAssets(lines, mediaAssets, { framework, projectType });

        lines.push('Produce el PLAN de steps. Recuerda: solo el JSON.');
        return lines.join('\n');
    }

    _buildReplanPrompt({
        task, failedStep, error, exploration,
        userAnswers = [], remainingSteps = null, isUserAnswerReplan = false,
        diagnosis = null,   // ← FIX-REF: faltaba esta declaración
        previousAttempts = [],
        perspective = null,
        mediaAssets = null,
        framework = '',
        projectType = '',
    }) {
        const lines = [];
        lines.push('═══════════ TAREA ═══════════');
        lines.push(task);
        lines.push('');

        // Fix B: si el error es de INSTALACION, priorizar dependencias
        const _errStrB = (typeof error !== 'undefined') ? String(error || '') : '';
        if (/\[install_failed\]|install failed|npm ERR!|ERESOLVE|ETARGET|EJSONPARSE|EACCES.*install|E404.*install/i.test(_errStrB)) {
            lines.push('═══════════ ERROR DE INSTALACION - PRIORIDAD MAXIMA ═══════════');
            lines.push('El error NO es de codigo. Es de npm install. NO toques componentes, layouts ni imports.');
            lines.push('  - ETARGET    -> version no existe. EDIT package.json.');
            lines.push('  - ERESOLVE   -> conflicto peer deps. EDIT versiones o shell "rm -rf node_modules package-lock.json && npm install --legacy-peer-deps".');
            lines.push('  - EJSONPARSE -> package.json roto. Shell "rm -rf node_modules package-lock.json && npm install".');
            lines.push('  - E404       -> paquete no existe. EDIT: elimina o renombra el import.');
            lines.push('  - EACCES     -> permisos. Shell "chmod -R 775 node_modules; rm -rf node_modules && npm install".');
            lines.push('  - network    -> Shell "npm install --prefer-offline --no-audit --no-fund".');
            lines.push('Si es ambiguo: shell "rm -rf node_modules package-lock.json && npm install" (timeoutMs 240000).');
            lines.push('NUNCA edites fuentes React/Next para "arreglar" un error de npm install.');
            lines.push('');
        }

        // ─── NUEVO V3.0: módulo externo faltante → SHELL obligatorio ───
        const _ts2307 = _errStrB.match(
            /(?:Cannot find module|Module not found)[^'"]*['"]([^'"]+)['"]/i
        );
        if (_ts2307 && _ts2307[1]) {
            const spec = _ts2307[1];
            const isExternal = !spec.startsWith('.') && !spec.startsWith('/') && !spec.startsWith('@/');
            if (isExternal) {
                const pkg = spec.startsWith('@')
                    ? spec.split('/').slice(0, 2).join('/')
                    : spec.split('/')[0];

                // Detectar package manager por lockfile
                let addCmd = `npm install ${pkg}`;
                try {
                    const _root = projectManager.isInitialized?.() ? projectManager.getActiveRoot() : null;
                    if (_root) {
                        if (fs.existsSync(path.join(_root, 'pnpm-lock.yaml'))) {
                            addCmd = `pnpm add ${pkg}`;
                        } else if (fs.existsSync(path.join(_root, 'yarn.lock'))) {
                            addCmd = `yarn add ${pkg}`;
                        } else if (
                            fs.existsSync(path.join(_root, 'bun.lockb')) ||
                            fs.existsSync(path.join(_root, 'bun.lock'))
                        ) {
                            addCmd = `bun add ${pkg}`;
                        }
                    }
                } catch (_) {}

                lines.push('');
                lines.push('═══════════ MÓDULO EXTERNO FALTANTE — SHELL OBLIGATORIO ═══════════');
                lines.push(`El error es: "Cannot find module '${spec}'"`);
                lines.push(`"${pkg}" es un PAQUETE EXTERNO. El import en el .tsx está BIEN.`);
                lines.push(`El paquete NO está en node_modules/.`);
                lines.push('');
                lines.push('EL PRIMER STEP DEL NUEVO PLAN **DEBE** SER:');
                lines.push('  {');
                lines.push('    "kind": "shell",');
                lines.push(`    "command": "${addCmd}",`);
                lines.push('    "timeoutMs": 180000,');
                lines.push(`    "reason": "instalar ${pkg} (no está en node_modules/)"`);
                lines.push('  }');
                lines.push('');
                lines.push('PROHIBIDO editar los .tsx para "arreglar el import":');
                lines.push('no cambiará nada. El import es correcto. Falta el paquete.');
                lines.push('');
                lines.push('Solo DESPUÉS de que el install termine, verifica con tsc:');
                lines.push('  { "kind": "shell", "command": "npx tsc --noEmit", "timeoutMs": 120000 }');
                lines.push('');
            }
        }

        // ─── NUEVO V3.0: prisma client sin generar ───
        if (/@prisma\/client.*did not initialize|prisma generate|prisma migrate/i.test(_errStrB)) {
            lines.push('');
            lines.push('═══════════ PRISMA CLIENT NO INICIALIZADO ═══════════');
            lines.push('EL PRIMER STEP DEL NUEVO PLAN DEBE SER:');
            lines.push('  { "kind": "shell", "command": "npx prisma generate", "timeoutMs": 120000 }');
            lines.push('NO edites los .tsx: el código de Prisma es correcto, falta el cliente generado.');
            lines.push('');
        }

        lines.push('═══════════ CONTEXTO DEL REPLAN ═══════════');
        if (isUserAnswerReplan) {
            lines.push('Motivo: el usuario respondió a una pregunta del agente.');
            lines.push(`Pregunta previa: ${failedStep?.question || '(desconocida)'}`);
            lines.push(`Respuesta del usuario: ${String(error).replace(/^user_answer:\s*/, '')}`);
        } else {
            lines.push(`Step fallido: kind=${failedStep?.kind} path=${failedStep?.path || ''} cmd=${failedStep?.command || ''}`);
            lines.push(`Error: ${error}`);
        }
        lines.push('');

        const fileList = this._getExistingFilesList();
        if (fileList.total > 0) {
            lines.push('═══════════ ARCHIVOS EXISTENTES EN EL PROYECTO ═══════════');
            for (const f of fileList.files) {
                lines.push(`  · ${f.rel} (${f.language}, ${f.size}B)`);
            }
            if (fileList.truncated > 0) {
                lines.push(`  … y ${fileList.truncated} más (omitidos por brevedad)`);
            }
            lines.push('');
            lines.push('⚠️ IMPORTANTE: Solo puedes usar "edit" en archivos de esta lista.');
            lines.push('   Para crear un archivo que NO está en esta lista, usa "write" con el contenido completo.');
            lines.push('');
        } else {
            lines.push('═══════════ ARCHIVOS EXISTENTES EN EL PROYECTO ═══════════');
            lines.push('  (el proyecto está vacío — usa "write" para crear todo)');
            lines.push('');
        }

        if (userAnswers.length > 0) {
            lines.push('═══════════ RESPUESTAS PREVIAS DEL USUARIO ═══════════');
            for (const ua of userAnswers.slice(-5)) {
                lines.push(`P: ${ua.question || ''}`);
                lines.push(`R: ${ua.answer || ''}`);
                lines.push('');
            }
        }

        if (Array.isArray(remainingSteps) && remainingSteps.length > 0) {
            lines.push('═══════════ STEPS RESTANTES (ya planeados) ═══════════');
            for (let i = 0; i < remainingSteps.length; i++) {
                const s = remainingSteps[i];
                lines.push(`  [${i}] ${s.kind}${s.path ? ' ' + s.path : ''}${s.command ? ' ' + s.command : ''}`);
            }
            lines.push('');
            lines.push('Decide: mantener, modificar o reemplazar estos steps.');
            lines.push('');
        }

        if (exploration && Array.isArray(exploration.files) && exploration.files.length > 0) {
            lines.push('═══════════ ARCHIVOS RELEVANTES ═══════════');
            for (const f of exploration.files.slice(0, 10)) lines.push(`  · ${f}`);
            lines.push('');
        }

        // FIX-W: inject diagnosis content
        if (Array.isArray(diagnosis) && diagnosis.length > 0) {
            lines.push('═══════════ ERRORES ACTUALES DEL PROYECTO ═══════════');
            lines.push('El sistema ya ejecutó tsc + node --check + npm run build ANTES de este plan.');
            lines.push('Estos son los errores REALES AHORA. NO uses "ask" para preguntar qué cambiar.');
            lines.push('');
            for (const e of diagnosis.slice(0, 15)) {
                const _df = e.file || _extractFileFromDiagnosis(e) || '?';
                const _loc = _df + (e.line ? ':' + e.line : '') + (e.column ? ':' + e.column : '');
                lines.push('  - [' + (e.type || 'tsc') + '] ' + _loc + ' ' + (e.code || '') + ' ' + String(e.message || '').substring(0, 200));
                if (!e.file && e.stderr) {
                    const _st = String(e.stderr).split('\n').filter(l => l.trim()).slice(-6).join(' | ').substring(0, 500);
                    if (_st) lines.push('      stderr: ' + _st);
                }
            }
            if (diagnosis.length > 15) lines.push('  ... +' + (diagnosis.length - 15) + ' más');
            lines.push('');
            _appendSyntaxRepairGuidance(lines, diagnosis);

            try {
                const _diagFilesW = new Set();
                for (const _eW of diagnosis) {
                    const _fW2 = _eW.file || _extractFileFromDiagnosis(_eW);
                    if (_fW2) _diagFilesW.add(_fW2);
                }
                const _maxFilesW = 4;
                const _fileListW = Array.from(_diagFilesW).slice(0, _maxFilesW);
                if (_fileListW.length > 0) {
                    lines.push('═══════════ CONTENIDO DE ARCHIVOS CON ERROR ═══════════');
                    lines.push('(líneas con >>> contienen el error reportado)');
                    lines.push('');
                    for (const _fW of _fileListW) {
                        try {
                            const _resW = readFileSafe(_fW, { maxBytes: 200000 });
                            const _linesW = _resW.content.split('\n');
                            const _errLnsW = diagnosis
                                .filter(_e => {
                                    const _ef = _e.file || _extractFileFromDiagnosis(_e);
                                    return _ef === _fW && typeof _e.line === 'number';
                                })
                                .map(_e => _e.line);
                            lines.push('──── ' + _fW + ' (' + _linesW.length + ' líneas) ────');
                            const _maxLnsW = 300;
                            for (let _iW = 0; _iW < Math.min(_linesW.length, _maxLnsW); _iW++) {
                                const _mkW = _errLnsW.includes(_iW + 1) ? '>>>' : '   ';
                                lines.push(_mkW + String(_iW + 1).padStart(4) + ' | ' + _linesW[_iW]);
                            }
                            if (_linesW.length > _maxLnsW) lines.push('... (' + (_linesW.length - _maxLnsW) + ' líneas más)');
                            lines.push('──── FIN ' + _fW + ' ────');
                            lines.push('');
                        } catch (_readErrW) {
                            lines.push('  (no pude leer ' + _fW + ': ' + _readErrW.message + ')');
                            lines.push('');
                        }
                    }
                }
            } catch (_wErr) {}
        }
        lines.push('═══════════ CONTEXTO DE ARCHIVOS ═══════════');
        const snap = contextWindow.snapshot({ maxChars: 30000 });
        lines.push(snap || '(vacío)');
        lines.push('');
        _appendProjectInventory(lines, exploration);
        _appendAnalyzeProjectInstructions(lines);
        _appendExecutionContract(lines, getContract);
        _appendMediaAssets(lines, mediaAssets, { framework, projectType });

        if (Array.isArray(previousAttempts) && previousAttempts.length > 0) {
            lines.push('═══════════ INTENTOS PREVIOS (NO REPETIR) ═══════════');
            lines.push(`Este run ya intentó ${previousAttempts.length} step(s) que fallaron. NO propongas los mismos.`);
            lines.push('');

            for (const attempt of previousAttempts.slice(-8)) {
                if (typeof attempt.stepsSummary === 'string') {
                    lines.push(`── Intento runtime ${attempt.attempt} · ${attempt.stepsProposed} step(s) ──`);
                    lines.push(`   Steps: ${attempt.stepsSummary || '(sin resumen)'}`);
                    lines.push(`   Errores ANTES: ${attempt.errorBefore?.join(', ') || 'ninguno'}`);
                    lines.push(`   Errores DESPUÉS: ${attempt.errorAfter?.join(', ') || 'ninguno'}`);
                    lines.push(`   Resultado: ${attempt.delta || 'desconocido'}`);
                    lines.push('');
                    continue;
                }
                lines.push(`── Step ${attempt.stepIndex + 1} · ${attempt.kind} ${attempt.path || attempt.command || ''} ──`);
                if (attempt.oldPreview) lines.push(`   old: "${attempt.oldPreview}..."`);
                if (attempt.newPreview) lines.push(`   new: "${attempt.newPreview}..."`);
                lines.push(`   Error: ${attempt.error}`);
                lines.push('');
            }

        }

        const _perspectiveBlock = buildPerspectiveBlock({
            perspective,
            errors: perspective?.errors || [],
            history: previousAttempts,
        });
        if (_perspectiveBlock) {
            lines.push(_perspectiveBlock);
        } else if (Array.isArray(previousAttempts) && previousAttempts.length > 0) {
            lines.push('═══════════ INSTRUCCIÓN DE ALTERNATIVA ═══════════');
            lines.push('Ya has intentado resolver esto y falló. Considera:');
            lines.push('  · ¿La causa está en un archivo DISTINTO al que intentaste editar?');
            lines.push('  · ¿Necesitas LEER más archivos antes de editar?');
            lines.push('  · ¿El error es del SÍNTOMA o de la CAUSA?');
            lines.push('NO propongas el mismo edit que ya falló.');
            lines.push('');
        }

        lines.push('═══════════ REGLA OBLIGATORIA DEL REPLAN ═══════════');
        lines.push('NO cambies los pasos ya planificados ni replanifiques la tarea completa.');
        lines.push('Corrige EXCLUSIVAMENTE el paso que falló. Los pasos restantes se ejecutarán después, intactos.');
        lines.push('NUNCA propongas una solución alternativa a un paso que ya estaba decidido:');
        lines.push('si el paso 2 falló, repara el paso 2 con el MISMO objetivo original.');

        if (Array.isArray(remainingSteps) && remainingSteps.length > 0) {
            lines.push('ESTE ES UN REPLAN QUIRÚRGICO, NO UN PLAN COMPLETO.');
            lines.push('Debes corregir SOLO el step fallido. Los pasos restantes del plan original se ejecutarán después.');
            lines.push('NUNCA incluyas task_done. NUNCA repitas los steps restantes como si fueran nuevos.');
            lines.push('');
        }

        lines.push('El NUEVO plan DEBE contener al menos UN step que MODIFIQUE estado:');
        lines.push('"write", "edit", "edit_by_range", "delete" o "shell".');
        lines.push('Un replan de solo lectura (read/note/task_done) será RECHAZADO.');
        lines.push('Produce SOLO los steps de reparación. Solo el JSON.');
        return lines.join('\n');
    }

    _getExistingFilesList() {
        try {
            const all = projectMemory.getAllFiles() || [];
            const sorted = all
                .slice()
                .sort((a, b) => a.rel.localeCompare(b.rel));
            const files = sorted.slice(0, MAX_FILES_IN_PROMPT).map(f => ({
                rel: f.rel,
                language: f.language || 'unknown',
                size: f.size || 0,
            }));
            return {
                files,
                total: all.length,
                truncated: Math.max(0, all.length - MAX_FILES_IN_PROMPT),
            };
        } catch (_) {
            return { files: [], total: 0, truncated: 0 };
        }
    }

    _buildPartSystemPrompt(part, mode = 'create') {
        const lang = part.tech?.language || 'javascript';
        const framework = part.tech?.framework || null;
        const files = (part.files || []).map(f => f.path).join(', ') || '(ninguno especificado)';

        const modeBlock = mode === 'edit'
            ? `═══════════ MODO EDICIÓN (CRÍTICO) ═══════════
Estás editando un proyecto existente. El bloque "CONTEXTO DEL PROYECTO"
que aparece en el prompt del usuario lista:
  · Archivos que YA EXISTEN
  · Features ya implementadas
  · Convenciones del proyecto

Reglas duras:
  1. NO sobrescribas archivos base existentes con "write".
  2. Para archivos que ya existen, usa "edit" (con old+new exactos).
  3. Para archivos nuevos de esta feature, usa "write".
  4. Reutiliza helpers, tipos y componentes existentes.
  5. Sigue las convenciones (naming PascalCase/camelCase, alias @/).

`
            : '';

        return `Eres un ingeniero de software experto implementando UNA PARTE de un proyecto.

${modeBlock}═══════════════════ FORMATO ═══════════════════
{
  "reasoning": "razonamiento breve",
  "confidence": 0.0-1.0,
  "steps": [
    { "kind": "write", "path": "src/x.js", "content": "...", "reason": "..." },
    { "kind": "edit",  "path": "src/y.js", "old": "...", "new": "...", "reason": "..." },
    { "kind": "read",  "path": "src/z.js", "reason": "..." },
    { "kind": "shell", "command": "npm install foo", "cwd": ".", "reason": "..." },
    { "kind": "verify", "what": "tests"|"syntax", "reason": "..." },
    { "kind": "task_done", "summary": "Parte completada" }
  ]
}

═══════════════════ REGLAS CRÍTICAS ═══════════════════
1. Devuelve SOLO el objeto JSON completo. Sin markdown. Sin \`\`\`. Sin texto antes ni después.
2. Cierra TODAS las llaves y comillas. Si el JSON es largo, prioriza cerrarlo correctamente.
3. Implementa EXACTAMENTE la especificación. No añadas features no pedidas.
4. CRÍTICO: Debes incluir al menos UN step "write", "edit", "edit_by_range", "delete" o "shell" que MODIFIQUE el proyecto.
5. Cada archivo listado en "files" de la parte debe crearse con "write" o modificarse con "edit".
6. Si el archivo que quieres modificar NO existe (no está en ARCHIVOS EXISTENTES del bloque de contexto), usa "write" en lugar de "edit".
7. Si usas "edit", DEBES incluir SIEMPRE "old" (texto exacto) y "new" (texto nuevo). Si no conoces el contenido, usa "read" primero.
8. Termina con "task_done" cuando la parte esté completa.
9. Máximo 15 steps. Sé conciso en "reasoning" (máx 2 frases).
10. NUNCA uses paths absolutos, "~", ni "..". Todos los paths son relativos al root del proyecto.

═══════════════════ CONTEXTO DE LA PARTE ═══════════════════
Parte: ${part.name}
Lenguaje: ${lang}${framework ? ` · Framework: ${framework}` : ''}
Archivos esperados: ${files}
Criterios de aceptación: ${(part.acceptanceCriteria || []).length}

Trabajas sobre el proyecto en ${getProjectRootSafe()}.`;
    }

    _buildPartUserPrompt({
        part, blueprint, task, exploration, diagnosis = null, mediaAssets = null,
    }) {
        const lines = [];

        lines.push('═══════════ TAREA ORIGINAL ═══════════');
        lines.push(task);
        lines.push('');

        lines.push('═══════════ VISIÓN DEL PROYECTO ═══════════');
        const t = blueprint.thinking || {};
        lines.push(`Tipo: ${t.projectType || '?'}`);
        lines.push(`Lenguaje: ${t.language || '?'}${t.framework ? ` · Framework: ${t.framework}` : ''}`);
        if (t.narrative) lines.push('Visión: ' + String(t.narrative).substring(0, 2000));
        lines.push('');

        if (blueprint.crossPartNotes) {
            lines.push('═══════════ NOTAS TRANSVERSALES ═══════════');
            const n = blueprint.crossPartNotes;
            if (n.projectStructure) {
                lines.push('Estructura del proyecto:');
                lines.push(n.projectStructure);
            }
            if (Array.isArray(n.sharedUtilities) && n.sharedUtilities.length > 0) {
                lines.push('Utilidades compartidas:');
                for (const u of n.sharedUtilities) {
                    lines.push(`  · ${u.name} (${u.path}): ${u.signature || ''}`);
                }
            }
            if (Array.isArray(n.sharedTypes) && n.sharedTypes.length > 0) {
                lines.push('Tipos compartidos:');
                for (const ty of n.sharedTypes) {
                    lines.push(`  · ${ty.name} (${ty.path})`);
                }
            }
            if (n.projectWideAesthetics) {
                lines.push('Estética global: ' + JSON.stringify(n.projectWideAesthetics));
            }
            if (Array.isArray(n.installInstructions) && n.installInstructions.length > 0) {
                lines.push('Instalación: ' + n.installInstructions.join(' && '));
            }
            lines.push('');
        }

        lines.push('═══════════ ESPECIFICACIÓN COMPLETA DE LA PARTE ═══════════');
        const thinking = blueprint.thinking || {};
        lines.push(formatPartForPrompt(part, {
            maxChars: 20000,
            framework: thinking.framework || '',
            projectType: thinking.projectType || '',
        }));
        lines.push('');
        _appendMediaAssets(lines, mediaAssets, {
            framework: thinking.framework || '',
            projectType: thinking.projectType || '',
        });

        const fileList = this._getExistingFilesList();
        lines.push('═══════════ ARCHIVOS EXISTENTES EN EL PROYECTO ═══════════');
        if (fileList.total > 0) {
            for (const f of fileList.files) {
                lines.push(`  · ${f.rel} (${f.language}, ${f.size}B)`);
            }
            if (fileList.truncated > 0) {
                lines.push(`  … y ${fileList.truncated} más (omitidos por brevedad)`);
            }
            lines.push('');
            lines.push('⚠️ Solo puedes usar "edit" en archivos de esta lista. Para crear uno nuevo, usa "write".');
            lines.push('');
        } else {
            lines.push('  (el proyecto está vacío — usa "write" para crear todo)');
            lines.push('');
        }

        // FIX-W: inject diagnosis content
        if (Array.isArray(diagnosis) && diagnosis.length > 0) {
            lines.push('═══════════ ERRORES ACTUALES DEL PROYECTO ═══════════');
            lines.push('El sistema ya ejecutó tsc + node --check + npm run build ANTES de este plan.');
            lines.push('Estos son los errores REALES AHORA. NO uses "ask" para preguntar qué cambiar.');
            lines.push('');
            for (const e of diagnosis.slice(0, 15)) {
                const _df = e.file || _extractFileFromDiagnosis(e) || '?';
                const _loc = _df + (e.line ? ':' + e.line : '') + (e.column ? ':' + e.column : '');
                lines.push('  - [' + (e.type || 'tsc') + '] ' + _loc + ' ' + (e.code || '') + ' ' + String(e.message || '').substring(0, 200));
                if (!e.file && e.stderr) {
                    const _st = String(e.stderr).split('\n').filter(l => l.trim()).slice(-6).join(' | ').substring(0, 500);
                    if (_st) lines.push('      stderr: ' + _st);
                }
            }
            if (diagnosis.length > 15) lines.push('  ... +' + (diagnosis.length - 15) + ' más');
            lines.push('');
            _appendSyntaxRepairGuidance(lines, diagnosis);

            try {
                const _diagFilesW = new Set();
                for (const _eW of diagnosis) {
                    const _fW2 = _eW.file || _extractFileFromDiagnosis(_eW);
                    if (_fW2) _diagFilesW.add(_fW2);
                }
                const _maxFilesW = 4;
                const _fileListW = Array.from(_diagFilesW).slice(0, _maxFilesW);
                if (_fileListW.length > 0) {
                    lines.push('═══════════ CONTENIDO DE ARCHIVOS CON ERROR ═══════════');
                    lines.push('(líneas con >>> contienen el error reportado)');
                    lines.push('');
                    for (const _fW of _fileListW) {
                        try {
                            const _resW = readFileSafe(_fW, { maxBytes: 200000 });
                            const _linesW = _resW.content.split('\n');
                            const _errLnsW = diagnosis
                                .filter(_e => {
                                    const _ef = _e.file || _extractFileFromDiagnosis(_e);
                                    return _ef === _fW && typeof _e.line === 'number';
                                })
                                .map(_e => _e.line);
                            lines.push('──── ' + _fW + ' (' + _linesW.length + ' líneas) ────');
                            const _maxLnsW = 300;
                            for (let _iW = 0; _iW < Math.min(_linesW.length, _maxLnsW); _iW++) {
                                const _mkW = _errLnsW.includes(_iW + 1) ? '>>>' : '   ';
                                lines.push(_mkW + String(_iW + 1).padStart(4) + ' | ' + _linesW[_iW]);
                            }
                            if (_linesW.length > _maxLnsW) lines.push('... (' + (_linesW.length - _maxLnsW) + ' líneas más)');
                            lines.push('──── FIN ' + _fW + ' ────');
                            lines.push('');
                        } catch (_readErrW) {
                            lines.push('  (no pude leer ' + _fW + ': ' + _readErrW.message + ')');
                            lines.push('');
                        }
                    }
                }
            } catch (_wErr) {}
        }
        lines.push('═══════════ CONTEXTO DE ARCHIVOS ═══════════');
        const ctxSnap = contextWindow.snapshot({ maxChars: 40000 });
        lines.push(ctxSnap || '(vacío)');
        lines.push('');
        _appendProjectInventory(lines, exploration);
        _appendAnalyzeProjectInstructions(lines);
        _appendExecutionContract(lines, getContract);
        lines.push('Produce el PLAN de steps para esta parte. Recuerda: solo el JSON completo y bien cerrado.');

        return lines.join('\n');
    }

    // ═══════════════════════════════════════════════════════════
        polyglotContext(projectContext) {
            return _polyglotContext(projectContext);
        }
    }

    return new PromptBuilder();
}
