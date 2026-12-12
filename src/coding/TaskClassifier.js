// src/coding/TaskClassifier.js
// V1.2 — Clasificador de tareas. Cache por hash + especificidad primero.
//
// CAMBIOS V1.2 (respecto a V1.1):
//   · [NEW] Cache de clasificaciones por hash SHA-1 del texto normalizado.
//     TTL 1h, LRU 200 entradas. Un mensaje ambiguo idéntico dentro de la
//     misma hora → respuesta determinística sin gastar LLM.
//     Sin esto, un usuario activo podía gastar $0.50/día solo clasificando.
//   · [NEW] `metrics.cacheHits` — cuenta de hits.
//   · [NEW] `_hashText()` helper (SHA-1 16 chars).
//   · [NEW] `_cacheClassifyResult()` — gestiona LRU + TTL.
//   · [FIX] `reset()` limpia el cache.
//   · Conservado V1.1: especificidad por regex count, orden de precedencia,
//     hints, LLM fallback, complexity estimation.

import crypto from 'crypto';
import { systemCore } from '../core/AgentCore.js';
import { llmBridge } from '../conversation/LLMBridge.js';

const TASK_KINDS = Object.freeze({
    FIX_BUG: 'fix_bug',
    ADD_FEATURE: 'add_feature',
    REFACTOR: 'refactor',
    EXPLAIN: 'explain',
    WRITE_TEST: 'write_test',
    REVIEW: 'review',
    INVESTIGATE: 'investigate',
    DOCS: 'docs',
    PERF: 'perf',
    OTHER: 'other',
});

// V1.2: hash helper para cache
function _hashText(text) {
    return crypto.createHash('sha1')
        .update(String(text || '').trim())
        .digest('hex')
        .substring(0, 16);
}

// ═══════════════════════════════════════════════════════════════
// PATRONES
// ═══════════════════════════════════════════════════════════════
//
// El ORDEN del array = precedencia en caso de empate.
// Dentro de cada patrón, regexes MÁS específicos primero.
// Cada regex que matchea suma 1 a la specificity del patrón.

const PATTERNS = [
    // ═══════ 1. write_test (antes que add_feature) ═══════
    {
        kind: TASK_KINDS.WRITE_TEST,
        weight: 0.92,
        regex: [
            /\b(crea|crear|escribe|escribir|a[ñn]ade|a[ñn]adir|genera|generar|write|add|create|generate)\s+(un[oa]?\s+|el\s+|la\s+|los\s+|las\s+|some\s+|the\s+|a\s+)?\b(test|tests|prueba|pruebas|spec|specs)\b/i,
            /\b(test|tests|prueba|pruebas|spec|specs)\s+(para|for|de|del|of)\s+\w/i,
            /\b(escribe|escribir|write)\s+.*\b(test|spec)/i,
            /\b(a[ñn]ade|a[ñn]adir|add|improve)\b.*\b(cobertura|coverage)\b/i,
        ],
    },

    // ═══════ 2. fix_bug ═══════
    {
        kind: TASK_KINDS.FIX_BUG,
        weight: 0.9,
        regex: [
            /\b(arregla|arreglar|fix|soluciona|solucionar|corrige|corregir|repara|reparar)\b/i,
            /\b(bug|error|fallo|excepci[oó]n|exception|crash|stack\s?trace|no funciona|no funca|falla|failing|broken)\b/i,
            /\b(test|tests|spec|specs)\b.*\b(falla|fallan|fallando|roto|rotos|broken|fail|failing)\b/i,
            /\b(el|la|los|las)\s+(test|tests?)\s+(no\s+)?(pasa|pasan|pasa|corre)/i,
        ],
    },

    // ═══════ 3. docs ═══════
    {
        kind: TASK_KINDS.DOCS,
        weight: 0.87,
        regex: [
            /\b(documenta|documentar|documentaci[oó]n|docstring|docs?|README)\b/i,
            /\b(write|add|update|create)\b.*\b(docs?|readme|comments?)\b/i,
            /\b(a[ñn]ade|a[ñn]adir|agrega|agregar)\b.*\b(comentarios?|docstrings?|docs?)\b/i,
        ],
    },

    // ═══════ 4. perf ═══════
    {
        kind: TASK_KINDS.PERF,
        weight: 0.87,
        regex: [
            /\b(optimiza|optimizar|optimizaci[oó]n|performance|rendimiento|lento|r[aá]pido)\b/i,
            /\b(haz|hacer|make|improve)\b.*\b(m[aá]s\s+r[aá]pido|faster|m[aá]s\s+eficiente)\b/i,
            /\b(reduce|reducir|lower|bajar)\b.*\b(memoria|memory|tiempo|time|latencia|latency)\b/i,
        ],
    },

    // ═══════ 5. refactor ═══════
    {
        kind: TASK_KINDS.REFACTOR,
        weight: 0.88,
        regex: [
            /\b(refactor|refactoriza|refactorizar|reorganiza|reorganizar)\b/i,
            /\b(limpia|limpiar|simplifica|simplificar|extrae|extraer|renombra|renombrar)\b.*\b(c[oó]digo|funci[oó]n|m[eé]todo|clase|archivo|variable)\b/i,
            /\b(refactor|clean\s?up|simplify|extract|rename)\b/i,
            /\b(mueve|mover|move)\s+.*\b(a|to)\s+\w+/i,
        ],
    },

    // ═══════ 6. review ═══════
    {
        kind: TASK_KINDS.REVIEW,
        weight: 0.88,
        regex: [
            /\b(revisa|revisar|revisi[oó]n|review|audita|auditar|critica|criticar)\b/i,
            /\b(qu[eé] opinas de|qu[eé] te parece|what do you think of)\b.*\b(c[oó]digo|funci[oó]n|implementaci[oó]n|PR)\b/i,
            /\b(encuentra|busca|detecta|find|detect)\b.*\b(problema|problemas|issue|issues|bug|bugs|security|vulnerability)\b/i,
        ],
    },

    // ═══════ 7. investigate ═══════
    {
        kind: TASK_KINDS.INVESTIGATE,
        weight: 0.85,
        regex: [
            /\b(investiga|investigar|averigua|averiguar|descubre|descubrir|indaga|indagar)\b/i,
            /\b(por qu[eé]|why)\b.*\b(pasa|ocurre|falla|aparece|sale|happens|fails|occurs)\b/i,
            /\b(d[oó]nde est[aá] definido|d[oó]nde se usa|qui[eé]n llama|where is|who calls)\b/i,
        ],
    },

    // ═══════ 8. explain ═══════
    {
        kind: TASK_KINDS.EXPLAIN,
        weight: 0.88,
        regex: [
            /\b(explica|explicar|expl[ií]came|cu[eé]ntame qu[eé] hace|qu[eé] hace|what does .* do)\b/i,
            /\b(c[oó]mo funciona|c[oó]mo est[aá] implementado|c[oó]mo se usa|how does .* work)\b/i,
            /\b(explain|describe|explícame)\b/i,
            /\bpara qu[eé] sirve\b/i,
        ],
    },

    // ═══════ 9. add_feature (catch-all de features) ═══════
    {
        kind: TASK_KINDS.ADD_FEATURE,
        weight: 0.85,
        regex: [
            /\b(a[ñn]ade|a[ñn]adir|agrega|agregar|implementa|implementar|construye|construir|crea|crear|genera|generar|monta|montar)\b(?!.*\b(test|tests|pruebas?|specs?)\b)/i,
            /\b(crea|crear)\b(?!.*\b(test|tests|pruebas?|specs?)\b).*\b(feature|funcionalidad|funci[oó]n|endpoint|componente|clase|m[oó]dulo|pantalla|vista|sitio|web|app|aplicaci[oó]n|website|site|p[aá]gina)\b/i,
            /\b(add|implement|create|build|new)\b.*\b(feature|function|endpoint|component|class|module|screen|view)\b/i,
            /\bnecesito\b.*\b(que|qu[eé])\b.*\b(haga|hacer|do)\b/i,
            /\b(modifica|modificar|cambia|cambiar|actualiza|actualizar|conecta|conectar|usa|usar|haz\s+que|hacer\s+que)\b/i,
        ],
    },
];

// ═══════════════════════════════════════════════════════════════
// CLASIFICADOR
// ═══════════════════════════════════════════════════════════════
class TaskClassifier {
    constructor() {
        this.metrics = {
            total: 0,
            byRegex: 0,
            byLLM: 0,
            byFallback: 0,
            byKind: {},
            byRule: {},
            cacheHits: 0,
        };
        this._initialized = false;

        // V1.2: cache de clasificaciones
        this._classifyCache = new Map();
        this._classifyCacheMax = 200;
        this._classifyCacheTtlMs = 3600000; // 1h
    }

    async initialize() {
        this._initialized = true;
        systemCore.logSystem(
            '🏷️ TaskClassifier V1.2 inicializado · ' +
            'specificity-aware · llm-fallback · ' +
            `cache=${this._classifyCacheMax}·${this._classifyCacheTtlMs / 60000}min`
        );
    }

    async classify(task) {
        if (!task || typeof task !== 'string') {
            return {
                kind: hints.filesMentioned.length || hints.symbolsMentioned.length
                    ? TASK_KINDS.ADD_FEATURE
                    : TASK_KINDS.OTHER,
                confidence: 0,
                source: 'fallback',
                hints: {},
                complexity: 0,
            };
        }

        const text = task.trim();

        // V1.2: cache hit → respuesta determinística sin gastar LLM
        const cacheKey = _hashText(text);
        const cached = this._classifyCache.get(cacheKey);
        if (cached && Date.now() - cached.at < this._classifyCacheTtlMs) {
            this.metrics.cacheHits++;
            this.metrics.total++;
            return { ...cached.result, _cached: true };
        }

        this.metrics.total++;

        const hints = this._extractHints(text);

        // ── Nivel 1: regex con SPECIFICITY SCORING ──
        const matches = [];
        for (const p of PATTERNS) {
            let matchedCount = 0;
            let matchedRule = null;
            for (const re of p.regex) {
                if (re.test(text)) {
                    matchedCount++;
                    if (!matchedRule) matchedRule = re.source;
                }
            }
            if (matchedCount > 0) {
                matches.push({
                    kind: p.kind,
                    weight: p.weight,
                    specificity: matchedCount,
                    rule: matchedRule,
                });
            }
        }

        let result;
        if (matches.length > 0) {
            // Ordenar por: specificity DESC, weight DESC
            matches.sort((a, b) => {
                if (b.specificity !== a.specificity) return b.specificity - a.specificity;
                if (b.weight !== a.weight) return b.weight - a.weight;
                return 0;
            });

            const winner = matches[0];
            const baseConf = Math.min(0.95, 0.8 + (winner.specificity - 1) * 0.05);
            const penalty = Math.max(0, (matches.length - 1) * 0.03);

            result = {
                kind: winner.kind,
                confidence: Math.max(0.4, baseConf - penalty),
                source: 'regex',
                rule: winner.rule,
                competing: matches.slice(1).map(m => ({
                    kind: m.kind, specificity: m.specificity,
                })),
            };

            this.metrics.byRule[winner.rule] = (this.metrics.byRule[winner.rule] || 0) + 1;
        } else {
            // ── Nivel 2: LLM fallback ──
            const llmResult = await this._classifyWithLLM(text, hints).catch(() => null);
            if (llmResult) {
                result = llmResult;
            } else {
                result = {
                    kind: TASK_KINDS.OTHER,
                    confidence: 0.2,
                    source: 'fallback',
                };
            }
        }

        // ── Métricas ──
        if (result.source === 'regex') this.metrics.byRegex++;
        else if (result.source === 'llm') this.metrics.byLLM++;
        else this.metrics.byFallback++;
        this.metrics.byKind[result.kind] = (this.metrics.byKind[result.kind] || 0) + 1;

        // ── Complexity ──
        const complexity = this._estimateComplexity(text, hints, result.kind);

        // ── Log de decisión (verbose) ──
        if (process.env.VERBOSE_LOGS === 'true') {
            systemCore.logSystem(
                `🏷️ classify → kind=${result.kind} conf=${result.confidence.toFixed(2)} ` +
                `src=${result.source} complexity=${complexity.toFixed(2)} ` +
                `(competing=${(result.competing || []).map(c => c.kind).join(',') || 'none'})`
            );
        }

        const finalResult = {
            ...result,
            hints,
            complexity,
        };

        // V1.2: guardar en cache
        this._cacheClassifyResult(cacheKey, finalResult);

        return finalResult;
    }

    async _classifyWithLLM(taskText, hints) {
        const system = `Eres un clasificador de tareas de código. Devuelve SOLO un JSON válido, sin markdown.

Categorías posibles: fix_bug, add_feature, refactor, explain, write_test, review, investigate, docs, perf, other.

Reglas:
- fix_bug: la tarea pide ARREGLAR algo roto (test que falla, error, crash).
- add_feature: la tarea pide AÑADIR funcionalidad nueva.
- refactor: la tarea pide mejorar estructura SIN cambiar comportamiento.
- explain: la tarea pide ENTENDER qué hace un código.
- write_test: la tarea pide ESCRIBIR tests (no arreglarlos).
- review: la tarea pide AUDITAR / señalar problemas.
- investigate: la tarea pide AVERIGUAR algo (dónde está definido, quién lo llama, por qué falla).
- docs: la tarea pide DOCUMENTAR (README, docstrings, comentarios).
- perf: la tarea pide OPTIMIZAR (más rápido, menos memoria).
- other: lo que no encaje.

Devuelve: {"kind": "...", "confidence": 0.0-1.0}`;

        const user = `Tarea:\n"""${taskText}"""`;

        const r = await llmBridge.call({
            role: 'analyst',
            system,
            messages: [{ role: 'user', content: user }],
            temperature: 0.1,
            maxTokens: 300,
            jsonMode: true,
        });

        if (!r || !r.ok || !r.text) return null;

        try {
            const parsed = JSON.parse(r.text);
            const allowed = Object.values(TASK_KINDS);
            if (!allowed.includes(parsed.kind)) return null;
            const confidence = Math.max(0, Math.min(1, Number(parsed.confidence) || 0.5));
            return { kind: parsed.kind, confidence, source: 'llm' };
        } catch (_) {
            return null;
        }
    }

    _extractHints(text) {
        const filesMentioned = [];
        const symbolsMentioned = [];
        const keywords = [];

        const pathRegex = /\b([a-zA-Z0-9_\-./]+\.(?:js|ts|jsx|tsx|py|rs|go|java|rb|php|md|json|yaml|yml|css|html|vue|svelte))\b/g;
        let m;
        while ((m = pathRegex.exec(text)) !== null) {
            if (filesMentioned.length < 20) filesMentioned.push(m[1]);
        }

        const symRegex = /[`"']([a-zA-Z_][a-zA-Z0-9_]{2,60})[`"']/g;
        while ((m = symRegex.exec(text)) !== null) {
            if (symbolsMentioned.length < 20) symbolsMentioned.push(m[1]);
        }

        const stop = new Set([
            'the', 'and', 'for', 'que', 'los', 'las', 'una', 'con', 'del', 'por',
            'esta', 'este', 'como', 'pero', 'mas', 'más', 'sin', 'sobre', 'todo',
            'hacer', 'haz', 'añade', 'agrega', 'crea', 'modifica', 'cambia',
            'arregla', 'please', 'necesito', 'quiero', 'tengo', 'tiene', 'ser',
            'está', 'esta', 'esto', 'eso', 'esa', 'ese',
        ]);
        const tokens = text.toLowerCase()
            .replace(/[^a-záéíóúñ0-9_\s]/g, ' ')
            .split(/\s+/)
            .filter(t => t.length >= 4 && !stop.has(t));
        for (const t of [...new Set(tokens)].slice(0, 20)) {
            keywords.push(t);
        }

        return { filesMentioned, symbolsMentioned, keywords };
    }

    _estimateComplexity(text, hints, kind) {
        let c = 0.2;
        c += Math.min(0.3, text.length / 800);
        c += Math.min(0.2, hints.filesMentioned.length * 0.05);
        c += Math.min(0.15, hints.symbolsMentioned.length * 0.05);

        if (kind === TASK_KINDS.REFACTOR) c += 0.15;
        if (kind === TASK_KINDS.ADD_FEATURE) c += 0.1;
        if (kind === TASK_KINDS.INVESTIGATE) c += 0.05;
        if (kind === TASK_KINDS.PERF) c += 0.15;

        return Math.max(0, Math.min(1, c));
    }

    // V1.2: gestiona el cache (LRU + TTL)
    _cacheClassifyResult(key, result) {
        if (!key || !result) return;
        this._classifyCache.set(key, { at: Date.now(), result });
        if (this._classifyCache.size > this._classifyCacheMax) {
            // Evict oldest por `at`
            const oldest = [...this._classifyCache.entries()]
                .sort((a, b) => a[1].at - b[1].at)[0];
            if (oldest) this._classifyCache.delete(oldest[0]);
        }
    }

    getState() {
        return {
            initialized: this._initialized,
            cachedClassifications: this._classifyCache.size,
            cacheMax: this._classifyCacheMax,
            cacheTtlMs: this._classifyCacheTtlMs,
            metrics: { ...this.metrics },
        };
    }
    update() { return this.getState(); }
    updateSlow() {}
    reset() {
        this.metrics = {
            total: 0, byRegex: 0, byLLM: 0, byFallback: 0,
            byKind: {}, byRule: {}, cacheHits: 0,
        };
        this._classifyCache.clear();
    }
    exportData() { return this.getState(); }
    importData() { return true; }
    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {}
}

export const taskClassifier = new TaskClassifier();
export { TASK_KINDS };
