// src/conversation/ChatToolsExtra.js
// Tools adicionales para el chat de Aether (framework-agnostic).
// Se mezclan con las tools de ChatToolRunner via spread.

import path from 'path';
import fs from 'fs';
import { projectManager } from '../core/ProjectManager.js';
import { systemCore } from '../core/AgentCore.js';
import { blackboard } from '../core/Blackboard.js';
import { projectMemory } from '../coding/ProjectMemory.js';
import { buildSandboxEnv, readFileSafe } from '../coding/sandbox.js';
import { spawnPlatform, killTree } from '../core/processSpawn.js';
import { tuning } from '../config/tuning.js';
import { autonomyEnabled } from '../coding/AutonomyPolicy.js';
import { resolveTsc, tscCommand } from '../coding/runtime/tscResolver.js';
import {
    validateStepShapes, hasMutatingStep, hasSyntaxOnlySteps, normalizeWorkMode, capWorkPlan,
} from './WorkPlanValidator.js';
import {
    detectLanguageProfiles,
    isRuntimeProjectType,
    resolveBuildCheck,
    resolveDevCommand,
} from '../coding/LanguageProfiles.js';

// FIX-CACHE-1: cache keyed por projectId (evita devolver datos del proyecto anterior)
const _VERIFY_CACHE = { at: 0, ttlMs: 30000, byProject: new Map() };
const _maxAnalysisFiles = () =>
    Math.max(1, Number(tuning('persona.maxAnalysisFiles', 500)) || 500);
const _maxFixesPerRun = () =>
    Math.max(1, Math.min(20000, Number(tuning('persona.maxFixesPerRun', 15)) || 15));
const _maxPhaseRunsPerPhase = () =>
    Math.max(1, Math.min(50, Number(tuning('persona.maxPhaseRuns', 8)) || 8));

function _splitFixesIntoRuns(fixes, perRun) {
    const groups = [];
    const byPath = new Map();
    const _pathGroup = (fix) => {
        const key = fix.path ? String(fix.path).replace(/\\/g, '/') : `__step_${groups.length}`;
        let group = byPath.get(key);
        if (!group) {
            group = [];
            byPath.set(key, group);
            groups.push(group);
        }
        return group;
    };
    for (const fix of fixes) {
        if (!fix || typeof fix !== 'object') continue;
        if (fix.kind === 'shell' || fix.kind === 'verify' || fix.kind === 'task_done') {
            groups.push([fix]);
            continue;
        }
        _pathGroup(fix).push(fix);
    }

    const runs = [];
    let current = [];
    for (const group of groups) {
        if (group.length > perRun) {
            if (current.length) runs.push(current);
            current = [];
            for (let i = 0; i < group.length; i += perRun) {
                runs.push(group.slice(i, i + perRun));
            }
        } else if (current.length + group.length <= perRun) {
            current.push(...group);
        } else {
            runs.push(current);
            current = group.slice();
        }
    }
    if (current.length) runs.push(current);
    return runs;
}

function _safeGetActiveRoot() {
    try {
        if (!projectManager.isInitialized?.()) return null;
        return projectManager.getActiveRoot();
    } catch (_) {
        return null;
    }
}

function _safeGetActiveId() {
    try {
        if (!projectManager.isInitialized?.()) return null;
        return projectManager.getActiveId();
    } catch (_) {
        return null;
    }
}

function _walkSourceFiles(root) {
    const files = [];
    const IGNORED = ['node_modules','.git','.next','dist','build','.venv','__pycache__','coverage','.turbo','vendor','target','.cache','out'];
    const walk = (dir, depth) => {
        if (depth > 12) return;
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
        for (const e of entries) {
            if (IGNORED.includes(e.name)) continue;
            if (e.name.startsWith('.') && e.name !== '.env.example') continue;
            const full = path.join(dir, e.name);
            if (e.isDirectory()) { walk(full, depth + 1); continue; }
            if (!/\.(tsx?|jsx?|mjs|cjs|py|rs|go|java|rb|php|vue|svelte)$/i.test(e.name)) continue;
            files.push(path.relative(root, full).replace(/\\/g, '/'));
        }
    };
    walk(root, 0);
    return files;
}

export const agentBudget = { iterationsLeft: 0, planCorrectionsLeft: 0 };

export const extraTools = {
    get_orphan_confirmation_result: {
        schema: {
            type: 'function',
            function: {
                name: 'get_orphan_confirmation_result',
                description: 'Recupera los resultados recientes de herramientas confirmadas que ya no tenían un run pausado asociado, incluyendo stdout, stderr y exitCode.',
                parameters: {
                    type: 'object',
                    properties: {
                        actionId: { type: 'string', description: 'ID de acción opcional para filtrar un resultado.' },
                    },
                    required: [],
                },
            },
        },
        execute: async ({ actionId = null } = {}) => {
            const stored = blackboard.read('notes', 'confirmation_orphan_results', []);
            const results = Array.isArray(stored) ? stored : [];
            const filtered = actionId
                ? results.filter(item => item?.actionId === actionId)
                : results;
            return {
                ok: true,
                data: {
                    results: filtered.slice(-10),
                    count: filtered.length,
                },
            };
        },
    },

    get_server_logs: {
        schema: {
            type: 'function',
            function: {
                name: 'get_server_logs',
                description: 'Obtiene los logs recientes de AgentCore y stderr del proceso servidor.',
                parameters: {
                    type: 'object',
                    properties: {
                        limit: { type: 'integer', default: 100 },
                        type: { type: 'string', description: 'Filtra logs de AgentCore por tipo.' },
                    },
                },
            },
        },
        execute: async ({ limit = 100, type = null } = {}) => {
            const requestedLimit = Number(limit);
            const safeLimit = Number.isFinite(requestedLimit)
                ? Math.min(500, Math.max(1, Math.trunc(requestedLimit)))
                : 100;
            return {
                ok: true,
                data: {
                    system: systemCore.getLogs(safeLimit, type),
                    stderr: systemCore.getStderrLogs(safeLimit),
                    timestamp: Date.now(),
                },
            };
        },
    },

    optimization_options: {
        schema: {
            type: 'function',
            function: {
                name: 'optimization_options',
                description: 'Analiza el proyecto activo y devuelve recomendaciones de optimización basadas en archivos reales (imágenes pesadas, lazy-loading, dependencias sin uso y logs). No modifica archivos.',
                parameters: { type: 'object', properties: {}, required: [] },
            },
        },
        execute: async () => {
            const root = _safeGetActiveRoot();
            if (!root) return { ok: false, error: 'no hay proyecto activo' };
            try {
                const { optimizationAdvisor } = await import('../coding/OptimizationAdvisor.js');
                const result = await optimizationAdvisor.analyze({ projectRoot: root });
                return { ok: true, data: result };
            } catch (error) {
                return {
                    ok: false,
                    error: `optimization_options_error: ${String(error.message || error).slice(0, 300)}`,
                };
            }
        },
    },

    apply_optimizations: {
        schema: {
            type: 'function',
            function: {
                name: 'apply_optimizations',
                description: 'Prepara un run confirmado para aplicar recomendaciones de optimization_options. Usa únicamente los IDs seleccionados por el usuario.',
                parameters: {
                    type: 'object',
                    properties: {
                        ids: {
                            type: 'array',
                            items: { type: 'number' },
                            description: 'IDs seleccionados de optimization_options.',
                        },
                        summary: {
                            type: 'string',
                            description: 'Resumen legible de los cambios.',
                        },
                    },
                    required: ['ids'],
                },
            },
        },
        execute: async ({ ids, summary = 'Aplicar optimizaciones seleccionadas' }) => {
            const root = _safeGetActiveRoot();
            const projectId = _safeGetActiveId();
            if (!root || !projectId) return { ok: false, error: 'no hay proyecto activo' };
            if (!Array.isArray(ids) || ids.length === 0
                || ids.some(id => !Number.isInteger(id) || id < 1)) {
                return { ok: false, error: 'ids requerido (array no vacío de IDs enteros positivos)' };
            }
            if (new Set(ids).size !== ids.length) {
                return { ok: false, error: 'ids no puede contener valores repetidos' };
            }
            if (ids.length > _maxFixesPerRun()) {
                return {
                    ok: false,
                    error: `Máximo ${_maxFixesPerRun()} recomendaciones por run.`,
                };
            }

            try {
                const { optimizationAdvisor } = await import('../coding/OptimizationAdvisor.js');
                const { recommendations } = await optimizationAdvisor.analyze({ projectRoot: root });
                const selectedIds = new Set(ids);
                const chosen = recommendations.filter(rec => selectedIds.has(rec.id));
                if (chosen.length !== selectedIds.size) {
                    const availableIds = recommendations.map(rec => rec.id);
                    return {
                        ok: false,
                        error: `IDs inválidos o repetidos. Disponibles: ${availableIds.join(', ')}`,
                    };
                }

                const unsupported = chosen.filter(rec =>
                    !rec.autoFixable || !Array.isArray(rec.proposedFixes)
                        || rec.proposedFixes.length === 0
                );
                if (unsupported.length > 0) {
                    return {
                        ok: false,
                        error: 'Estas recomendaciones requieren revisión manual: ' +
                            unsupported.map(rec => `${rec.id}: ${rec.title}`).join('; '),
                    };
                }

                const proposedFixes = chosen.flatMap(rec => rec.proposedFixes);
                if (proposedFixes.length > _maxFixesPerRun()) {
                    return {
                        ok: false,
                        error: `Los cambios seleccionados exceden el límite de ${_maxFixesPerRun()} steps.`,
                    };
                }
                return {
                    ok: true,
                    action: 'launch_run',
                    mode: 'edit',
                    projectId,
                    task: `${String(summary).slice(0, 300)}: ${chosen.map(rec => rec.title).join('; ')}`,
                    proposedFixes,
                    ready: true,
                };
            } catch (error) {
                return {
                    ok: false,
                    error: `apply_optimizations_error: ${String(error.message || error).slice(0, 300)}`,
                };
            }
        },
    },

    propose_fix_run: {
        schema: {
            type: 'function',
            function: {
                name: 'propose_fix_run',
                description: 'Propone UN run con fixes concretos. proposedFixes es obligatorio y debe contener todos los cambios ejecutables en una sola llamada. Antes de proponer un edit, lee el archivo existente y copia en old el fragmento exacto; usa new con el reemplazo exacto. Usa edit_by_range con líneas verificadas si no puedes identificar un fragmento exacto. Usa write para archivos nuevos; para REEMPLAZAR un archivo existente que ya leíste, usa write con overwrite:true y content completo. No inventes rutas, contenido ni pasos basados solo en un resumen. El run ejecuta estos pasos directamente, sin re-planificar. Si la respuesta trae rejectedCount>0, corrige el plan antes de afirmar que está completo. ÚSALA solo cuando el usuario pida explícitamente arreglar; NO la uses si solo pregunta.',
                parameters: {
                    type: 'object',
                    properties: {
                        task: { type: 'string', description: 'Descripción COMPLETA y específica del fix.' },
                        mode: { type: 'string', enum: ['create', 'edit', 'syntax'], description: 'edit (default), create o syntax (solo verificación de sintaxis, sin modificar archivos).' },
                        diagnosis: {
                            type: 'array',
                            description: 'Errores detectados. Cada item: {file, line, column, code, message}.',
                            items: {
                                type: 'object',
                                properties: {
                                    file: { type: 'string' },
                                    line: { type: 'number' },
                                    column: { type: 'number' },
                                    code: { type: 'string' },
                                    message: { type: 'string' },
                                },
                            },
                        },
                        proposedFixes: {
                            type: 'array',
                            description: 'OBLIGATORIO, no vacío. Steps concretos verificados contra los archivos actuales: edit requiere path+old exacto+new; edit_by_range requiere path+fromLine+toLine+newContent; write requiere path+content (overwrite:true si el archivo ya existe y lo reemplazas entero); delete requiere path; shell requiere command. Incluye todos los cambios del run. No sustituyas estos pasos por una descripción general en task.',
                            items: {
                                type: 'object',
                                properties: {
                                    kind: { type: 'string', enum: ['write', 'edit', 'edit_by_range', 'delete', 'shell', 'verify', 'task_done'] },
                                    path: { type: 'string' },
                                    content: { type: 'string' },
                                    overwrite: { type: 'boolean', default: false },
                                    old: { type: 'string' },
                                    new: { type: 'string' },
                                    fromLine: { type: 'number' },
                                    toLine: { type: 'number' },
                                    newContent: { type: 'string' },
                                    command: { type: 'string' },
                                    what: { type: 'string', enum: ['syntax', 'tests', 'linter', 'both'] },
                                    summary: { type: 'string' },
                                    reason: { type: 'string' },
                                },
                            },
                        },
                    },
                    required: ['task', 'proposedFixes'],
                },
            },
        },
        execute: async ({ task, mode = 'edit', diagnosis = null, proposedFixes = null }) => {
            if (!task || typeof task !== 'string' || task.trim().length < 10) {
                return { ok: false, error: 'task requerido (mínimo 10 chars)' };
            }
            if (!Array.isArray(proposedFixes) || proposedFixes.length === 0) {
                return {
                    ok: false,
                    error:
                        'proposedFixes requerido y no puede estar vacío. Lee los archivos afectados y ' +
                        'envía pasos concretos con fragmentos old/new verificados o rangos de líneas exactos.',
                };
            }
            const allowedFixKinds = new Set([
                'write', 'edit', 'edit_by_range', 'delete', 'shell', 'verify', 'task_done',
            ]);
            const invalidFix = proposedFixes.find(step => {
                if (!step || typeof step !== 'object' || !allowedFixKinds.has(step.kind)) return true;
                if (['edit', 'edit_by_range', 'write', 'delete'].includes(step.kind)
                    && (typeof step.path !== 'string' || !step.path.trim())) return true;
                if (step.kind === 'edit') {
                    return typeof step.old !== 'string' || step.old.trim().length < 5
                        || typeof step.new !== 'string';
                }
                if (step.kind === 'edit_by_range') {
                    return !Number.isInteger(step.fromLine) || step.fromLine < 1
                        || !Number.isInteger(step.toLine) || step.toLine < step.fromLine
                        || typeof step.newContent !== 'string';
                }
                if (step.kind === 'write') return typeof step.content !== 'string';
                if (step.kind === 'shell') {
                    return typeof step.command !== 'string' || !step.command.trim();
                }
                return false;
            });
            if (invalidFix) {
                return {
                    ok: false,
                    error:
                        'proposedFixes contiene un paso incompleto o inválido. Para editar, usa old y new ' +
                        'exactos; para otros pasos, proporciona los campos requeridos por su kind.',
                };
            }
            // BUG4: normalizar el modo y permitir planes de SOLO sintaxis.
            let _fixMode;
            try {
                _fixMode = normalizeWorkMode(mode);
            } catch (error) {
                return { ok: false, error: error.message, hint: 'Usa mode create, edit o syntax.' };
            }

            if (_fixMode === 'syntax') {
                if (!hasSyntaxOnlySteps(proposedFixes)) {
                    return {
                        ok: false,
                        error: 'mode syntax requiere únicamente pasos verify con what:"syntax"',
                        hint: 'Usa proposedFixes:[{kind:"verify",what:"syntax"}].',
                    };
                }
            } else if (!proposedFixes.some(step =>
                ['write', 'edit', 'edit_by_range', 'delete', 'shell'].includes(step.kind)
            )) {
                return {
                    ok: false,
                    error: 'proposedFixes debe incluir al menos un paso que modifique el proyecto.',
                    hint: 'Añade write/edit/edit_by_range/delete/shell, o usa mode:"syntax" para comprobar sintaxis.',
                };
            }
            const activeId = _safeGetActiveId();
            if (!activeId) return { ok: false, error: 'no hay proyecto activo' };
            const activeRoot = _safeGetActiveRoot();
            if (!activeRoot) return { ok: false, error: 'no hay root de proyecto activo' };

            // FIX-AD (v2): usa projectMemory.getFile() con fallback a fs.existsSync.
            const _CONFIG_WHITELIST = new Set([
                'tsconfig.json', 'package.json', 'next.config.js', 'next.config.mjs',
                'vite.config.ts', 'vite.config.js', 'tailwind.config.js',
                'postcss.config.js', '.eslintrc.json', 'eslint.config.js',
                'svelte.config.js', 'astro.config.mjs', 'deno.json', 'deno.jsonc',
                '.eslintignore', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.yml',
                'eslint.config.mjs', '.prettierrc', '.prettierrc.json',
                '.prettierignore', '.editorconfig', '.babelrc',
                'jest.config.js', 'jest.config.ts', 'vitest.config.ts',
                'components.json', '.npmrc',
            ]);
            let _rejectedAll = [];
            if (Array.isArray(proposedFixes)) {
                const _root = _safeGetActiveRoot();
                const _rejected = [];
                _rejectedAll = _rejected;

                proposedFixes = proposedFixes.filter(f => {
                    if (!_root || !f) return true;

                    if (f.kind === 'edit') {
                        const _rel = String(f.path || '').replace(/\\/g, '/');
                        if (!_rel || typeof f.old !== 'string' || f.old.trim().length < 5) {
                            _rejected.push({ path: _rel, reason: 'edit_sin_old' });
                            return false;
                        }
                        let _content;
                        try {
                            _content = readFileSafe(_rel, { maxBytes: 200000 }).content;
                        } catch (_) {
                            _rejected.push({ path: _rel, reason: 'edit_archivo_ilegible' });
                            return false;
                        }
                        if (!_content.includes(f.old)) {
                            const _replacement = typeof f.content === 'string'
                                ? f.content
                                : (typeof f.new === 'string' ? f.new : null);
                            if (_replacement && _replacement.length > 200) {
                                f.kind = 'write';
                                f.overwrite = true;
                                f.content = _replacement;
                                delete f.old;
                                delete f.new;
                                console.log('[propose_fix_run] edit→write en ' + _rel +
                                    ' (old no encontrado, new_len=' + _replacement.length + ')');
                                return true;
                            }
                            _rejected.push({ path: _rel, reason: 'old_no_encontrado' });
                            return false;
                        }
                        return true;
                    }

                    if (f.kind === 'write' && f.path) {
                        const _rel = String(f.path).replace(/\\/g, '/');
                        const _base = path.basename(_rel);
                        const _existsInIndex = !!projectMemory.getFile(_rel);
                        const _existsOnDisk = fs.existsSync(path.join(_root, _rel));
                        const _exists = _existsInIndex || _existsOnDisk;

                        const _wantsReplace = f.overwrite === true || f.replace === true;
                        if (_exists && !_CONFIG_WHITELIST.has(_base)) {
                            if (!_wantsReplace) {
                                _rejected.push({
                                    path: f.path,
                                    reason: 'write_sobre_existente',
                                    source: _existsInIndex ? 'index' : 'disk',
                                    hint: 'Añade overwrite:true para reemplazar el archivo entero (debes haberlo leído antes), o usa edit_by_range.',
                                });
                                console.log(
                                    '[propose_fix_run] FIX-AD: rechazado write sobre ' +
                                    'existente (' + (_existsInIndex ? 'index' : 'disk') + '): ' +
                                    f.path + '. Añade overwrite:true o usa edit_by_range.'
                                );
                                return false;
                            }
                            if (typeof f.content !== 'string' || f.content.trim().length === 0) {
                                _rejected.push({
                                    path: f.path,
                                    reason: 'write_replace_sin_content',
                                    hint: 'El reemplazo completo requiere content no vacío.',
                                });
                                return false;
                            }
                        }
                    }

                    return true;
                });

                if (_rejected.length > 0) {
                    console.log(
                        '[propose_fix_run] FIX-AD: ' + _rejected.length + ' step(s) ' +
                        'rechazado(s): ' + _rejected.map(item =>
                            item.path + ':' + item.reason
                        ).join(', ')
                    );
                }

                if (proposedFixes.length === 0 && _rejected.length > 0) {
                    return {
                        ok: false,
                        error:
                            'proposedFixes inválidos: todos rechazados (' +
                            _rejected.map(item => item.path + ': ' + item.reason).join(', ') +
                            '). Para archivos EXISTENTES usa "edit" con old+new exactos o ' +
                            '"edit_by_range" con línea. Para configs (tsconfig.json, ' +
                            'package.json) sí puedes usar "write" entero.',
                    };
                }
            }

            // F7: si hay proposedFixes, la task es solo un resumen (skip validación estricta)
            const _hasProposedFixes = Array.isArray(proposedFixes) && proposedFixes.length > 0;
            const t = task.toLowerCase();
            if (!_hasProposedFixes) {
            const genericVerbs = /^(diagnostica|verifica|revisa|analiza|examina|lee|busca los errores)/i;
            const hasGenericDiagnostic = genericVerbs.test(t.trim()) && 
                !/\.(tsx?|jsx?|py|rs|go|java|rb|php|vue|svelte|json|ya?ml|md)\b/.test(t);
            
            if (hasGenericDiagnostic) {
                return {
                    ok: false,
                    error: 'task genérico detectado: parece una instrucción de diagnóstico, no un fix específico. ' +
                           'ANTES de llamar propose_fix_run debes: (1) llamar get_run_verification, ' +
                           '(2) llamar read_file del/los archivo(s) con error, (3) identificar archivo+línea+cambio. ' +
                           'Reformula el task así: "En archivo.ext:línea cambiar X por Y. En archivo2.ext:línea eliminar Z."',
                    hint: 'Ejemplo válido: "En app/layout.tsx:1 cambiar import ../globals.css a ./globals.css. En app/page.tsx:6 eliminar el primer return ( duplicado."',
                };
            }
            
            // Validación adicional: debe mencionar al menos un archivo O una acción concreta
            const hasFileRef = /\.(tsx?|jsx?|py|rs|go|java|rb|php|vue|svelte|json|ya?ml|md|css|html)\b/.test(t);
            const hasSpecificAction = /(cambia|cambiar|elimina|eliminar|borra|borrar|agrega|agregar|a[ñn]ade|a[ñn]adir|reemplaza|reemplazar|mueve|mover|renombra|renombrar)\s+['"]?[a-z]/i.test(t);
            
            if (!hasFileRef && !hasSpecificAction && mode === 'edit') {
                return {
                    ok: false,
                    error: 'task sin archivo ni acción específica. Debe mencionar un archivo (.tsx, .ts, .py, etc.) ' +
                           'o una acción concreta ("cambiar X", "eliminar Y", "agregar Z").',
                    hint: 'Diagnostica primero con get_run_verification y read_file.',
                };
            }
            }

            // FIX-C: si diagnosis está vacío, auto-poblar desde verify_project_now.
            // Esto garantiza que el run SIEMPRE reciba el estado actual del proyecto,
            // aunque el LLM no haya pasado diagnosis (caso "corrígelo" sin detalle).
            let _finalDiagnosis = (Array.isArray(diagnosis) && diagnosis.length > 0)
                ? diagnosis.slice(0, 30)
                : null;

            if (!_finalDiagnosis) {
                try {
                    const _v = await extraTools.verify_project_now.execute({});
                    if (_v && Array.isArray(_v.errors) && _v.errors.length > 0) {
                        _finalDiagnosis = _v.errors.slice(0, 30).map(e => ({
                            file: e.file,
                            line: e.line,
                            column: e.column,
                            code: e.code || null,
                            message: e.message,
                        }));
                        console.log('[propose_fix_run] FIX-C auto-poblado diagnosis con ' + _finalDiagnosis.length + ' errores de verify_project_now');
                    }
                } catch (_autoErr) {
                    console.log('[propose_fix_run] FIX-C auto-populate error: ' + _autoErr.message);
                }
            }

            const _limit = _maxFixesPerRun();
            const _maxRuns = _maxPhaseRunsPerPhase();
            const _phaseCap = _limit * _maxRuns;
            if (Array.isArray(proposedFixes) && proposedFixes.length > _phaseCap) {
                return {
                    ok: false,
                    error:
                        `proposedFixes excede el límite de ${_phaseCap} steps (${proposedFixes.length}) ` +
                        `(${_limit} steps × ${_maxRuns} runs máximo).`,
                    hint: 'Divide el trabajo en fases independientes o agrupa cambios por archivo.',
                };
            }
            const _runs = Array.isArray(proposedFixes)
                ? _splitFixesIntoRuns(proposedFixes, _limit)
                : [];
            if (_runs.length > _maxRuns) {
                return {
                    ok: false,
                    error:
                        `El plan requiere ${_runs.length} runs, pero el máximo por fase es ${_maxRuns}.`,
                    hint: 'Agrupa más cambios del mismo archivo o separa el trabajo en fases.',
                };
            }
            const _isMulti = _runs.length > 1;
            const _kept = _isMulti ? null : (_runs[0] || null);
            const _phaseId = `phase_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            const _taskBudget = Math.max(1, Number(tuning('security.maxTaskLength', 30000)) || 30000);
            const _taskText = task.trim().substring(0, _taskBudget);
            return {
                ok: true, action: 'launch_run',
                phaseId: _phaseId,
                mode: _fixMode,
                projectId: activeId,
                task: _taskText,
                diagnosis: _finalDiagnosis,
                proposedFixes: _kept,
                runs: _isMulti ? _runs.map(run => ({
                    task: _taskText,
                    proposedFixes: run,
                })) : null,
                totalRuns: _runs.length,
                ready: true,
                keptCount: Array.isArray(proposedFixes) ? proposedFixes.length : 0,
                rejectedCount: _rejectedAll.length,
                rejected: _rejectedAll.slice(0, 20).map(item => ({
                    path: item.path, reason: item.reason, source: item.source || null,
                    hint: item.hint || null,
                })),
                truncatedByMaxFixes: false,
                warning: _rejectedAll.length > 0
                    ? `${_rejectedAll.length} paso(s) descartado(s). ` +
                      'Esos cambios no se aplicarán; corrige el plan antes de lanzar el run.'
                    : null,
            };
        },
    },

    run_work_plan: {
        schema: {
            type: 'function',
            function: {
                name: 'run_work_plan',
                description:
                    'VALIDA y ENCOLA un plan para el "Modo Trabajo". NO lo ejecuta: ' +
                    'el orquestador lanza el run después de la validación. ' +
                    'No afirmes que ya se ejecutó ni inventes un runId. ' +
                    'steps es OBLIGATORIO y debe contener pasos concretos: write (path+content, ' +
                    'overwrite:true para reemplazar un archivo existente entero), edit (path+old exacto+new), ' +
                    'edit_by_range (path+fromLine+toLine+newContent), delete (path) o shell (command). ' +
                    'El run ejecuta estos pasos directamente, sin re-planificar ni llamar al arquitecto. ' +
                    'ÚSALA cuando el usuario pida ejecutar un plan de trabajo o comprobar solo sintaxis.',
                parameters: {
                    type: 'object',
                    properties: {
                        task: { type: 'string', description: 'Descripción completa del trabajo.' },
                        mode: { type: 'string', enum: ['create', 'edit', 'syntax'], description: 'edit (default), create o syntax (solo verificación de sintaxis).' },
                        steps: {
                            type: 'array',
                            description: 'OBLIGATORIO, no vacío. Pasos concretos del plan.',
                            items: {
                                type: 'object',
                                properties: {
                                    kind: { type: 'string', enum: ['write', 'edit', 'edit_by_range', 'delete', 'shell', 'verify', 'task_done'] },
                                    path: { type: 'string' },
                                    content: { type: 'string' },
                                    overwrite: { type: 'boolean', default: false },
                                    old: { type: 'string' },
                                    new: { type: 'string' },
                                    fromLine: { type: 'number' },
                                    toLine: { type: 'number' },
                                    newContent: { type: 'string' },
                                    command: { type: 'string' },
                                    what: { type: 'string', enum: ['syntax', 'tests', 'linter', 'both'] },
                                    summary: { type: 'string' },
                                    reason: { type: 'string' },
                                },
                            },
                        },
                    },
                    required: ['task', 'steps'],
                },
            },
        },
        execute: async (args) => {
            try {
                return await (async ({ task, mode = 'edit', steps = null }) => {
            if (!task || typeof task !== 'string' || task.trim().length < 10) {
                return { ok: false, error: 'task requerido (mínimo 10 chars)', hint: 'Describe el trabajo completo en task.' };
            }
            let normalizedMode;
            try {
                normalizedMode = normalizeWorkMode(mode);
            } catch (error) {
                return { ok: false, error: error.message, hint: 'Usa mode create, edit o syntax.' };
            }
            const shape = validateStepShapes(steps);
            if (!shape.ok) return { ok: false, error: shape.error, hint: 'Proporciona steps completos y válidos.' };
            if (normalizedMode === 'syntax' && !hasSyntaxOnlySteps(steps)) {
                return { ok: false, error: 'mode syntax requiere únicamente pasos verify con what:"syntax"',
                    hint: 'Usa steps:[{kind:"verify",what:"syntax"}].' };
            }
            if (normalizedMode !== 'syntax' && !hasMutatingStep(steps)) {
                return { ok: false, error: 'steps debe incluir al menos un paso que modifique el proyecto',
                    hint: 'Añade write/edit/edit_by_range/delete/shell, o usa mode:"syntax" para comprobar sintaxis.' };
            }
            const { limit, count, exceeded } = capWorkPlan(steps);
            if (exceeded) {
                return {
                    ok: false,
                    error: `steps excede el límite de ${limit} pasos para Modo Trabajo (recibidos ${count})`,
                    hint: `Divide el trabajo en bloques de hasta ${limit} pasos.`,
                };
            }
            const activeId = _safeGetActiveId();
            if (!activeId) return { ok: false, error: 'no hay proyecto activo', hint: 'Activa un proyecto primero.' };
            if (!_safeGetActiveRoot()) return { ok: false, error: 'no hay root de proyecto activo', hint: 'Activa un proyecto con raíz válida.' };

            return {
                ok: true,
                action: 'queue_work_plan',
                status: 'queued',
                note: 'Plan validado. El orquestador intentará lanzarlo; no afirmes que ya se ejecutó.',
                source: 'work_mode',
                mode: normalizedMode,
                projectId: activeId,
                task: task.trim(),
                diagnosis: null,
                proposedFixes: steps,
                runs: null,
                totalRuns: 1,
                ready: true,
            };
                })(args);
            } catch (err) {
                return { ok: false, error: 'run_work_plan_exception: ' + (err?.message || err), hint: 'Reintenta o revisa los steps.' };
            }
        },
    },

    verify_project_now: {
        schema: {
            type: 'function',
            function: {
                name: 'verify_project_now',
                description: 'Verificacion COMPLETA del proyecto AHORA: tsc --noEmit + node --check de configs (next.config.js, vite.config.js, etc.) + npm run build (180s). Devuelve buildOk true SOLO si el build paso. USA ESTO SIEMPRE que el usuario pregunte "compila", "funciona", "que errores hay", "sigue fallando", "analiza el proyecto". NUNCA digas "voy a verificar" — los datos ya estan aqui.',
                parameters: { type: 'object', properties: {}, required: [] },
            },
        },
        execute: async () => {
            const root = _safeGetActiveRoot();
            if (!root) return { ok: false, error: 'no hay proyecto activo' };

            const _nowK = Date.now();
            const _pidK = _safeGetActiveId();
            const _cacheKey = _pidK || '_no_project_';
            const _cachedK = _VERIFY_CACHE.byProject.get(_cacheKey);
            if (_cachedK && (_nowK - _cachedK.at) < _VERIFY_CACHE.ttlMs) {
                return Object.assign({}, _cachedK.result, {
                    cached: true,
                    cacheAgeMs: _nowK - _cachedK.at,
                });
            }
            // Purga entradas viejas
            for (const [_k, _v] of _VERIFY_CACHE.byProject) {
                if (_nowK - _v.at > _VERIFY_CACHE.ttlMs * 10) _VERIFY_CACHE.byProject.delete(_k);
            }

            // FIX-K1: full check (tsc + configs + build) - orden correcto
            const _execK = (cmd, args, cwd, timeoutMs) => new Promise((resolve) => {
                let out = '', err = '';
                let done = false;
                let child;
                try {
                    child = spawnPlatform(cmd, args, {
                        cwd,
                        env: buildSandboxEnv(),
                        stdio: ['ignore', 'pipe', 'pipe'],
                        detached: process.platform !== 'win32',
                    });
                } catch (e) {
                    return resolve({ code: -1, out: '', err: 'spawn: ' + e.message });
                }
                const timer = setTimeout(() => {
                    if (!done) {
                        try { killTree(child.pid, 'SIGTERM'); } catch (_) {}
                        setTimeout(() => { try { killTree(child.pid, 'SIGKILL'); } catch (_) {} }, 2000);
                    }
                }, timeoutMs);
                child.stdout.on('data', (d) => { out += d.toString(); });
                child.stderr.on('data', (d) => { err += d.toString(); });
                child.on('exit', (code) => { done = true; clearTimeout(timer); resolve({ code, out, err }); });
                child.on('error', (e) => { done = true; clearTimeout(timer); resolve({ code: -1, out, err: 'spawn: ' + (e?.message || 'error') }); });
            });

            const errors = [];
            let packageJson = {};
            try {
                packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
            } catch (_) {}
            const hasManifest = file => fs.existsSync(path.join(root, file));
            const manifests = {
                has: hasManifest,
                packageJson,
                packageManager: hasManifest('pnpm-lock.yaml') ? 'pnpm'
                    : hasManifest('yarn.lock') ? 'yarn'
                        : hasManifest('bun.lockb') || hasManifest('bun.lock') ? 'bun' : 'npm',
            };
            const profiles = detectLanguageProfiles(manifests);

            // 1. TypeScript check only when the project declares a TypeScript config.
            let tscOk = true;
            if (hasManifest('tsconfig.json')) {
                const { cmd, args } = tscCommand(resolveTsc(root));
                const tscR = await _execK(cmd, args, root, 120000);
                const tscCombined = (tscR.out || '') + '\n' + (tscR.err || '');
                const reTs = /([^\r\n(]+\.(?:tsx?|jsx?))\((\d+),(\d+)\):\s*error\s+(TS\d+):\s*([^\n]+)/g;
                let match;
                while ((match = reTs.exec(tscCombined)) !== null) {
                    const file = match[1].trim().replace(/\\/g, '/');
                    errors.push({ type: 'tsc', file, line: +match[2], column: +match[3], code: match[4], message: match[5].trim() });
                }
                tscOk = tscR.code === 0 && errors.length === 0;
                if (tscR.code !== 0 && errors.length === 0) {
                    errors.push({
                        type: 'tsc',
                        file: 'tsconfig.json',
                        line: null,
                        column: null,
                        code: 'TSC_FAILED',
                        message: (tscR.err || tscR.out || 'tsc falló sin diagnóstico').substring(0, 400),
                    });
                }
            }

            // 2. node --check configs
            const configFiles = [
                'next.config.js', 'next.config.mjs',
                'vite.config.js', 'vite.config.mjs',
                'svelte.config.js', 'svelte.config.mjs',
                'postcss.config.js', 'postcss.config.mjs', 'postcss.config.cjs',
                'tailwind.config.js', 'tailwind.config.mjs', 'tailwind.config.cjs',
                'eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs',
            ];
            let configsOk = true;
            for (const cfg of configFiles) {
                const cfgPath = path.join(root, cfg);
                if (!fs.existsSync(cfgPath)) continue;
                const chk = await _execK('node', ['--check', cfgPath], root, 15000);
                if (chk.code !== 0) {
                    configsOk = false;
                    const combined = (chk.err || '') + (chk.out || '');
                    const mm = combined.match(/(?:^|\n)([^\s:]+):(\d+)\s*\n[\s\S]*?(\w+Error):\s*([^\n]+)/);
                    errors.push({
                        type: 'config_syntax',
                        file: cfg,
                        line: mm ? +mm[2] : null,
                        column: null,
                        code: 'CONFIG_SYNTAX',
                        message: mm ? (mm[3] + ': ' + mm[4].trim()) : 'node --check fallo',
                    });
                }
            }

            // 3. npm run build
            let buildOk = null;
            let buildSkipped = false;
            let buildSkippedReason = null;
            try {
                const pkgPath = path.join(root, 'package.json');
                if (fs.existsSync(pkgPath)) {
                    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
                    const scripts = pkg.scripts || {};
                    if (scripts.build && ['node', 'typescript'].includes(profiles.primary)) {
                        const buildPlan = resolveBuildCheck(manifests);
                        const buildR = await _execK(buildPlan?.cmd || 'npm', buildPlan?.args || ['run', 'build'], root, 180000);
                        buildOk = buildR.code === 0;
                        if (!buildOk) {
                            const combined = ((buildR.err || '') + '\n' + (buildR.out || '')).substring(0, 8000);
                            const depMatch = combined.match(
                                /(?:Cannot find module|Module not found)[^'"]*['"]([^'"]+)['"]/i
                            );
                            const moduleSpecifier = depMatch?.[1];
                            if (moduleSpecifier && !moduleSpecifier.startsWith('.')
                                && !moduleSpecifier.startsWith('/')) {
                                const segments = moduleSpecifier.split('/');
                                const missing = moduleSpecifier.startsWith('@')
                                    ? segments.slice(0, 2).join('/')
                                    : segments[0];
                                if (missing && !fs.existsSync(path.join(root, 'node_modules', missing))) {
                                    errors.push({
                                        type: 'missing_dep',
                                        file: 'package.json',
                                        line: null,
                                        column: null,
                                        code: 'MISSING_DEP',
                                        message: `Dependencia faltante: "${missing}". ` +
                                            `El proyecto importa "${missing}" pero no está instalado. ` +
                                            `Fix sugerido: npm install ${missing}`,
                                    });
                                }
                            }

                            // FIX-ROOT-BUILD: atribuir el error de build a un archivo concreto.
                            // Antes se emitía un único { file: null } → el planner no sabía
                            // qué archivo tocar y solo editaba app/news/page.tsx (el único
                            // con `file`). Ahora se parsea Next/Webpack/SWC/Vite y se busca
                            // el archivo en el stderr; si se encuentra, se emite un error
                            // por archivo con `file` poblado (para que el planner inyecte
                            // su contenido y el LLM sepa qué editar).
                            let attributed = [];
                            try {
                                const { runtimeVerifier: _rvB } = await import('../coding/RuntimeVerifier.js');
                                if (_rvB && typeof _rvB._parseCompileErrors === 'function') {
                                    attributed = _rvB._parseCompileErrors(combined, root) || [];
                                }
                            } catch (_) {}

                            if (Array.isArray(attributed) && attributed.length > 0) {
                                for (const a of attributed.slice(0, 10)) {
                                    errors.push({
                                        type: 'build',
                                        file: a.file || null,
                                        line: Number.isFinite(a.line) ? a.line : null,
                                        column: Number.isFinite(a.column) ? a.column : null,
                                        code: a.code || (a.isSyntax ? 'BUILD_SYNTAX' : 'BUILD_FAIL'),
                                        message: String(a.message || '').substring(0, 400),
                                        stderr: combined.substring(0, 2000),
                                    });
                                }
                            } else {
                                // Fallback 1: buscar referencias sueltas "./app/x/page.tsx" en el stderr
                                const _bareRe = /(?:^|[\s(])(?:\.\/)?((?:app|src|components|pages|lib|types|hooks)\/[^\s:()'"]+\.(?:tsx?|jsx?))/gm;
                                const _bareFiles = new Set();
                                let _bm;
                                while ((_bm = _bareRe.exec(combined)) !== null) { _bareFiles.add(_bm[1]); }

                                if (_bareFiles.size > 0) {
                                    for (const _bf of _bareFiles) {
                                        const _lineM = combined.match(new RegExp(_bf.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ':(\\d+)'));
                                        errors.push({
                                            type: 'build',
                                            file: _bf,
                                            line: _lineM ? Number(_lineM[1]) : null,
                                            column: null,
                                            code: 'BUILD_FAIL',
                                            message: 'build failed — archivo detectado en stderr (revisa el contenido inyectado)',
                                            stderr: combined.substring(0, 2000),
                                        });
                                    }
                                } else {
                                    // Fallback 2: sin atribución posible
                                    const firstErr = (combined.split('\n').filter(l => /error|Error|failed|Failed/.test(l))[0] || '').trim();
                                    errors.push({
                                        type: 'build',
                                        file: null, line: null, column: null,
                                        code: 'BUILD_FAIL',
                                        message: (firstErr || 'build failed (exit ' + buildR.code + ')').substring(0, 400),
                                        stderr: combined.substring(0, 2000),
                                    });
                                }
                            }
                        }
                    } else {
                        buildSkipped = true;
                        buildSkippedReason = 'no "build" script en package.json';
                    }
                } else {
                    buildSkipped = true;
                    buildSkippedReason = 'no package.json';
                }
            } catch (e) {
                // FIX-BUILD-1: excepción real ≠ build omitido
                buildOk = false;
                buildSkipped = false;
                errors.push({
                    type: 'build_exception',
                    file: null, line: null, column: null,
                    code: 'BUILD_EXCEPTION',
                    message: 'Excepción al ejecutar build: ' + String(e.message).substring(0, 300),
                });
            }

            if (profiles.primary && !['node', 'typescript'].includes(profiles.primary)) {
                const buildPlan = resolveBuildCheck(manifests);
                if (!buildPlan) {
                    buildOk = null;
                    buildSkipped = true;
                    buildSkippedReason = `no build/syntax command para "${profiles.primary}"`;
                } else {
                    buildSkipped = false;
                    let buildR = { code: 0, out: '', err: '' };
                    if (buildPlan.kind === 'php' || buildPlan.kind === 'ruby') {
                        const extension = buildPlan.kind === 'php' ? '.php' : '.rb';
                        const files = _walkSourceFiles(root)
                            .filter(file => path.extname(file).toLowerCase() === extension);
                        const checkedFiles = files.slice(0, _maxAnalysisFiles());
                        const results = [];
                        for (const file of checkedFiles) {
                            results.push(await _execK(
                                buildPlan.cmd,
                                [...buildPlan.args, file],
                                root,
                                15000,
                            ));
                        }
                        buildR = {
                            code: results.every(result => result.code === 0) ? 0 : 1,
                            out: results.map(result => result.out).join('\n').substring(0, 8000),
                            err: results.map(result => result.err).join('\n').substring(0, 8000),
                        };
                        if (files.length > checkedFiles.length) {
                            errors.push({
                                type: 'build_check_truncated',
                                file: null,
                                line: null,
                                column: null,
                                code: 'BUILD_CHECK_TRUNCATED',
                                message: `Verificación limitada a ${checkedFiles.length} de ${files.length} archivos ${extension}.`,
                            });
                        } else if (files.length === 0) {
                            buildR = { code: 0, out: '', err: '' };
                            buildSkipped = true;
                            buildSkippedReason = `no hay archivos ${extension}`;
                        }
                    } else if (Array.isArray(buildPlan.steps) && buildPlan.steps.length > 0) {
                        // FIX(cpp-multistep): CMake necesita configure + build como
                        // comandos separados. Ejecutamos en secuencia y cortamos al
                        // primer fallo, acumulando stdout/stderr de todos los pasos.
                        const outs = [];
                        const errs = [];
                        let lastCode = 0;
                        for (const step of buildPlan.steps) {
                            const stepR = await _execK(step.cmd, step.args, root, 300000);
                            outs.push(`$ ${step.cmd} ${step.args.join(' ')}\n${stepR.out || ''}`);
                            errs.push(`$ ${step.cmd} ${step.args.join(' ')}\n${stepR.err || ''}`);
                            lastCode = stepR.code;
                            if (stepR.code !== 0) break;
                        }
                        buildR = {
                            code: lastCode,
                            out: outs.join('\n').substring(0, 16000),
                            err: errs.join('\n').substring(0, 16000),
                        };
                    } else {
                        buildR = await _execK(buildPlan.cmd, buildPlan.args, root, 300000);
                    }
                    buildOk = buildR.code === 0;
                    if (!buildOk) {
                        const combined = `${buildR.err || ''}\n${buildR.out || ''}`.substring(0, 8000);
                        let attributed = [];
                        try {
                            const { runtimeVerifier } = await import('../coding/RuntimeVerifier.js');
                            attributed = runtimeVerifier._parseCompileErrors(combined, root);
                        } catch (_) {}
                        if (attributed.length) {
                            for (const error of attributed.slice(0, 30)) {
                                errors.push({
                                    type: `build_${buildPlan.kind || profiles.primary}`,
                                    file: error.file,
                                    line: error.line,
                                    column: error.column,
                                    code: error.code || null,
                                    message: error.message,
                                });
                            }
                        } else {
                            errors.push({
                                type: `build_${buildPlan.kind || profiles.primary}`,
                                file: null,
                                line: null,
                                column: null,
                                code: 'BUILD_FAILED',
                                message: combined.split('\n').find(line => /error|failed|exception/i.test(line))?.trim()
                                    || `${buildPlan.label} falló (exit ${buildR.code})`,
                            });
                        }
                    }
                }
            }

            let runtime = { ok: null, skipped: true, reason: 'no hay comando de servidor detectado' };
            const activeProject = projectManager.getActiveProject?.();
            const projectType = activeProject?.projectType || activeProject?.type
                || (['node', 'typescript'].includes(profiles.primary) ? 'web_app' : 'api');
            if (isRuntimeProjectType(projectType) && resolveDevCommand(manifests)) {
                try {
                    const { runtimeVerifier } = await import('../coding/RuntimeVerifier.js');
                    const result = await runtimeVerifier.verify({
                        projectRoot: root,
                        projectType,
                        stack: {},
                        runId: `chat_verify_${Date.now()}`,
                        skipInstall: true,
                        skipVisual: true,
                        skipBuildCheck: true,
                        polyglotEnabled: true,
                    });
                    runtime = {
                        ok: result.ok,
                        skipped: false,
                        skippedServer: result.skippedServer,
                        checks: {
                            serverStartup: result.checks.serverStartup,
                            http: result.checks.http,
                        },
                        errors: result.errors.slice(0, 20),
                    };
                    if (!runtime.ok) {
                        for (const error of runtime.errors) {
                            errors.push({
                                type: `runtime_${error.type || 'verification'}`,
                                file: error.file || null,
                                line: error.line || null,
                                code: error.code || null,
                                message: String(error.message || 'runtime verification failed').substring(0, 500),
                            });
                        }
                    }
                } catch (error) {
                    runtime = { ok: false, skipped: false, error: error.message };
                    errors.push({
                        type: 'runtime_verification',
                        file: null,
                        line: null,
                        code: 'RUNTIME_VERIFICATION_FAILED',
                        message: String(error.message).substring(0, 500),
                    });
                }
            }

            // 4. resultado FINAL (despues de todos los checks)
            // FIX-NOTE-V3a: allOk requiere tscOk también
            const allOk = errors.length === 0 && tscOk
                && (buildOk === true || buildSkipped)
                && (runtime.skipped || runtime.ok === true);
            // FIX-CRITICO-1c: publicar diagnosis en ContextWindow para que EditPlanner lo lea
            try {
                const { contextWindow: _cw } = await import('../coding/ContextWindow.js');
                if (errors.length > 0) {
                    _cw.set('diagnosis:latest', JSON.stringify(errors.slice(0, 30)), 'note');
                    _cw.set('diagnosis:projectId', String(_pidK || '_no_project_'), 'note');
                } else {
                    _cw.remove('diagnosis:latest');
                    _cw.remove('diagnosis:projectId');
                }
            } catch (_) {}

            // FIX-NOTE-V3b: note honesto (distingue tsc-fail / build-fail / ok)
            let _note;
            if (!tscOk && errors.length === 0) {
                _note = 'tsc FALLO (npx tsc no disponible o spawn error). NO se pudo verificar compilacion.';
            } else if (errors.length > 0) {
                _note = 'Hay ' + errors.length + ' error(es) reales. El proyecto NO pasó la verificación.';
            } else if (buildOk === false) {
                _note = 'tsc OK pero BUILD FAIL. Revisa stderr del build.';
            } else if (buildSkipped) {
                _note = `Verificación estática OK. Build no aplica (${buildSkippedReason}).` +
                    (runtime.skipped ? ` Runtime omitido (${runtime.reason}).` : ' Runtime OK.');
            } else {
                _note = runtime.skipped
                    ? 'Verificación de tipos/configuración/build OK. Runtime no verificado: ' + runtime.reason
                    : 'Verificación de tipos/configuración/build y runtime OK.';
            }

            // FIX-AA (v2): projectSnapshot construido con projectMemory.getAllFiles().
            // getAllFiles() incluye .css/.json/.env que _walkSourceFiles omite.
            const _projectSnapshot = {
                fileCount: 0,
                files: [],
                filesTruncated: false,
                hasGlobalsCss: false,
                globalsCssLocation: null,
                hasTsconfig: false,
                hasBaseUrl: false,
                hasAtAlias: false,
                tsconfigPaths: null,
                keyFiles: {},
            };

            try {
                const _allEntries = projectMemory.getAllFiles?.() || [];
                const _allRels = _allEntries.map(file => file.rel);
                _projectSnapshot.fileCount = _allRels.length;

                const _errorPaths = new Set(
                    errors.map(error => error.file
                        ? path.relative(
                            root,
                            path.isAbsolute(error.file) ? error.file : path.resolve(root, error.file)
                        ).replace(/\\/g, '/')
                        : null).filter(Boolean)
                );
                const _priority = _allRels.filter(rel =>
                    _errorPaths.has(rel) || /globals|layout|config|\.env|package\.json/i.test(rel)
                );
                const _combined = [...new Set([..._priority, ..._allRels])];
                _projectSnapshot.files = _combined.slice(0, _maxAnalysisFiles());
                _projectSnapshot.filesTruncated = _combined.length > _maxAnalysisFiles();

                for (const candidate of [
                    'app/globals.css', 'src/app/globals.css', 'styles/globals.css', 'globals.css',
                ]) {
                    const exists = !!projectMemory.getFile(candidate) ||
                        fs.existsSync(path.join(root, candidate));
                    if (exists) {
                        _projectSnapshot.hasGlobalsCss = true;
                        _projectSnapshot.globalsCssLocation = candidate;
                        break;
                    }
                }

                const tsconfigEntry = projectMemory.getFile('tsconfig.json');
                const tsconfigPath = path.join(root, 'tsconfig.json');
                if (tsconfigEntry || fs.existsSync(tsconfigPath)) {
                    _projectSnapshot.hasTsconfig = true;
                    try {
                        const raw = readFileSafe('tsconfig.json', { maxBytes: 50000 }).content;
                        const parsed = JSON.parse(raw);
                        const compilerOptions = parsed.compilerOptions || {};
                        _projectSnapshot.hasBaseUrl = typeof compilerOptions.baseUrl === 'string';
                        _projectSnapshot.tsconfigPaths = compilerOptions.paths || null;
                        _projectSnapshot.hasAtAlias =
                            !!(compilerOptions.paths && Array.isArray(compilerOptions.paths['@/*']));
                        _projectSnapshot.keyFiles['tsconfig.json'] = raw.substring(0, 2500);
                    } catch (_) {}
                }

                if (projectMemory.getFile('package.json') ||
                    fs.existsSync(path.join(root, 'package.json'))) {
                    try {
                        const raw = readFileSafe('package.json', { maxBytes: 50000 }).content;
                        _projectSnapshot.keyFiles['package.json'] = raw.substring(0, 2000);
                    } catch (_) {}
                }
            } catch (_) {}

            // FIX-K: incluir contenido actual de los archivos con errores.
            const _errorFiles = {};
            try {
                const _brokenPaths = [...new Set(
                    errors.map(e => e.file).filter(Boolean)
                )].slice(0, 4);
                for (const _p of _brokenPaths) {
                    try {
                        const _content = readFileSafe(_p, { maxBytes: 20000 }).content;
                        const _lines = _content.split('\n');
                        const _errLines = errors
                            .filter(e => e.file === _p)
                            .map(e => e.line)
                            .filter(Number.isInteger);
                        _errorFiles[_p] = {
                            content: _content,
                            totalLines: _lines.length,
                            errorLines: _errLines,
                        };
                    } catch (_) {}
                }
            } catch (_) {}

            _VERIFY_CACHE.byProject.set(_cacheKey, {
                at: Date.now(),
                result: {
                    ok: allOk,
                    source: 'live_full_check',
                    tscOk,
                    configsOk,
                    buildOk,
                    buildSkipped,
                    buildSkippedReason,
                    runtime,
                    errorsCount: errors.length,
                    errors,
                    errorFiles: _errorFiles,
                    projectSnapshot: _projectSnapshot,
                    note: _note,
                },
            });
            return _VERIFY_CACHE.byProject.get(_cacheKey).result;
        },
    },
    find_import_target: {
        schema: {
            type: 'function',
            function: {
                name: 'find_import_target',
                description: 'Dado un import specifier, devuelve DÓNDE está realmente el archivo y sugiere el fix. ÚSALA cuando veas "Module not found: ./X" antes de proponer crear archivos.',
                parameters: {
                    type: 'object',
                    properties: {
                        importingFile: { type: 'string' },
                        specifier: { type: 'string' },
                    },
                    required: ['importingFile', 'specifier'],
                },
            },
        },
        execute: async ({ importingFile, specifier }) => {
            if (!importingFile || !specifier) return { ok: false, error: 'importingFile y specifier requeridos' };
            const root = _safeGetActiveRoot();
            if (!root) return { ok: false, error: 'no hay proyecto activo' };

            let base;
            if (specifier.startsWith('@/')) {
                base = path.join(root, specifier.slice(2));
            } else if (specifier.startsWith('.')) {
                const dir = path.dirname(path.join(root, importingFile));
                base = path.resolve(dir, specifier);
            } else {
                return { ok: true, resolved: false, reason: 'external_package' };
            }

            const exts = ['', '.tsx', '.ts', '.jsx', '.js', '.mjs', '.cjs', '/index.tsx', '/index.ts', '/index.jsx', '/index.js'];
            let resolved = null;
            for (const ext of exts) {
                const c = base + ext;
                if (fs.existsSync(c) && fs.statSync(c).isFile()) { resolved = c; break; }
            }

            const baseName = path.basename(specifier).replace(/\.(tsx?|jsx?)$/, '');
            const candidates = [];
            if (!resolved) {
                for (const f of _walkSourceFiles(root)) {
                    const nameNoExt = path.basename(f).replace(/\.(tsx?|jsx?|mjs|cjs)$/, '');
                    if (nameNoExt === baseName) candidates.push(f);
                }
            }

            const relResolved = resolved ? path.relative(root, resolved).replace(/\\/g, '/') : null;
            let suggestedFix;
            if (!relResolved && candidates.length > 0) {
                const best = candidates[0];
                const suggested = (best.startsWith('components/') || best.startsWith('lib/') || best.startsWith('types/') || best.startsWith('src/'))
                    ? '@/' + best.replace(/\.(tsx?|jsx?)$/, '')
                    : './' + path.relative(path.dirname(path.join(root, importingFile)), path.join(root, best)).replace(/\\/g, '/').replace(/\.(tsx?|jsx?)$/, '');
                suggestedFix = { action: 'fix_import', currentSpecifier: specifier, newSpecifier: suggested, actualFile: best };
            } else if (relResolved) {
                suggestedFix = { action: 'none', note: 'Resuelve a ' + relResolved };
            } else {
                suggestedFix = { action: 'create_file', note: 'No existe en ninguna ruta. Crear con write.' };
            }

            return { ok: true, importingFile, specifier, resolved: !!relResolved, actualPath: relResolved, otherCandidates: candidates, suggestedFix };
        },
    },

    list_all_components: {
        schema: {
            type: 'function',
            function: {
                name: 'list_all_components',
                description: 'Lista TODOS los archivos fuente del proyecto (tsx, ts, jsx, js, py, rs, go, etc.). ÚSALA antes de decir "X no existe".',
                parameters: {
                    type: 'object',
                    properties: {
                        filter: { type: 'string', description: 'Filtro por nombre (case-insensitive).' },
                    },
                },
            },
        },
        execute: async ({ filter = null }) => {
            const root = _safeGetActiveRoot();
            if (!root) return { ok: false, error: 'no hay proyecto activo' };
            const files = _walkSourceFiles(root);
            let filtered = files;
            if (filter) {
                const f = String(filter).toLowerCase();
                filtered = files.filter(r => r.toLowerCase().includes(f));
            }
            return {
                ok: true,
                totalFiles: files.length,
                filter: filter || null,
                matches: filtered.slice(0, _maxAnalysisFiles()),
                matchesCount: filtered.length,
            };
        },
    },

    aether_self_check: {
        schema: {
            type: 'function',
            function: {
                name: 'aether_self_check',
                description: 'Autoinspección: qué puedo hacer, qué no, qué he leído, presupuesto restante ' +
                    'y estado del último run. Úsalo antes de afirmar que lanzaste algo o de dar un diagnóstico.',
                parameters: { type: 'object', properties: {}, required: [] },
            },
        },
        execute: async () => {
            let lastRun = null;
            let pendingActions = 0;
            try {
                const { codingLoop } = await import('../coding/CodingLoop.js');
                lastRun = codingLoop.getState?.()?.lastRun || null;
            } catch (_) {}
            try {
                const { codingToolRegistry } = await import('../coding/CodingToolRegistry.js');
                const list = codingToolRegistry.listPendingActions?.();
                pendingActions = Array.isArray(list) ? list.length : 0;
            } catch (_) {}
            return {
                ok: true,
                data: {
                    capabilities: {
                        shell: autonomyEnabled()
                            ? 'autonomous'
                            : 'confirm_required (usa shell_probe para solo lectura)',
                        vision: false,
                        fileWrite: autonomyEnabled() ? 'autonomous' : 'confirm_required',
                        canRunTests: true,
                        canReadFiles: true,
                        canSearchCode: true,
                    },
                    limitations: autonomyEnabled() ? [
                        'No tengo visión: no puedo "ver" imágenes; analizo artefactos como texto.',
                        'La autonomía está limitada al workspace y proyectos autorizados por el sandbox.',
                        'No consulto a otros agentes; razono solo con el contexto y las tools.',
                        'El contexto puede comprimirse: confío en la memoria persistida.',
                    ] : [
                        'No tengo visión: no puedo "ver" imágenes; analizo artefactos como texto.',
                        'run_shell/terminal_run requieren confirmación del usuario.',
                        'No puedo ejecutar código arbitrario sin confirmación.',
                        'No consulto a otros agentes; razono solo con el contexto y las tools.',
                        'El contexto puede comprimirse: confío en la memoria persistida.',
                    ],
                    budget: {
                        maxToolCallIterations: tuning('persona.maxToolCallIterations', 20000),
                        iterationsLeft: Math.max(0, agentBudget.iterationsLeft),
                        planCorrectionsLeft: Math.max(0, agentBudget.planCorrectionsLeft),
                    },
                    knowledge: {
                        filesRead: projectMemory.listReadState?.() || [],
                        diagnostics: projectMemory.getDiagnostics?.(null, 10) || [],
                        lastRun,
                    },
                    pendingActions,
                },
            };
        },
    },
};
