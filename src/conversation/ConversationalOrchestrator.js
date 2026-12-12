// src/conversation/ConversationalOrchestrator.js
// V1.1 — Production hardening: default-route fix + action verbs.
//
// CAMBIOS V1.1 (respecto a V1.0):
//   · [FIX CRÍTICO] `_defaultRoute()` era demasiado agresivo: cualquier
//     mensaje > 20 chars sin proyecto activo → `task_create`. Ejemplo:
//     "¿cuál es la diferencia entre React y Vue?" (43 chars) creaba un
//     proyecto. Ahora requiere VERBO DE ACCIÓN explícito
//     (`_hasActionVerb`) para rutear a `task_create` / `task_edit`;
//     si no, → `chat`.
//   · [FIX] `implementa` añadido a `EDIT_PATTERNS`. Antes
//     "implementa el endpoint /api/users" con proyecto activo no
//     matcheaba EDIT_PATTERNS — solo caía al fallback
//     `wantsCreate && hasActiveProject → task_edit` (frágil, porque
//     dependía de que CREATE_PATTERNS matcheara).
//   · [FIX] `_parseJSON()` con cleanup de trailing commas
//     ({"type": "chat",} antes fallaba → fallback).
//   · [NEW] `_hasActionVerb(lower)` helper.
//   · [NEW] Logging `[route]` en cada decisión con tipo y reason.
//   · [NEW] `metrics.clarifyCount`, `metrics.defaultRoutes`.
//   · [NEW] `__testing` export.
//   · Conservado V1.0: heurísticas, LLM fallback, isJsonMode,
//     _parseJSON, tipos (chat/list_projects/query_active/aether_info/
//     task_create/task_edit/task_ask/clarify).

import { systemCore } from '../core/AgentCore.js';
import { tuning } from '../config/tuning.js';
import { llmBridge } from '../conversation/LLMBridge.js';

// ═══════════════════════════════════════════════════════════════
// LOGGING
// ═══════════════════════════════════════════════════════════════

function _log(level, msg) {
    const prefix = level === 'error' ? '❌'
                 : level === 'warn'  ? '⚠️'
                 : level === 'ok'    ? '✅'
                 : '🧭';
    try { console.log(`${prefix} [route] ${msg}`); }
    catch (_) {}
}

// ═══════════════════════════════════════════════════════════════
// PATRONES HEURÍSTICOS
// ═══════════════════════════════════════════════════════════════

const CREATE_PATTERNS = [
    /\b(quiero|necesito|vamos a|hazme|crea|crear|construye|construir|genera|generar|implementa|implementar|monta|montar|arranca|arrancar)\b.*\b(web|app|aplicaci[oó]n|sistema|proyecto|landing|portafolio|blog|tienda|dashboard|panel|erp|crm|api|bot|cli)\b/i,
    /\b(web|app|sistema|proyecto|landing|tienda|dashboard|api)\s+(para|de|con)\s+\w/i,
    /\b(quiero|necesito)\s+(algo|una cosa|una herramienta)\b/i,
    /\bempecemos\s+(un|una)\b/i,
];

const WORK_PLAN_PATTERN = /\b(plan\s+de\s+trabajo|work\s?plan|plan\s+de\s+implementaci[oó]n|plan\s+de\s+desarrollo|hoja\s+de\s+ruta|roadmap)\b/i;

const EDIT_PATTERNS = [
    // FIX-O: imperative+pronoun ("corrigelos", "arreglalo", "cambialo", etc.)
    /\b(corr[ií]gel[oa]s?|arr[eé]glal[oa]s?|c[aá]mbial[oa]s?|a[ñn][aá]del[oa]s?|agr[eé]gal[oa]s?|actual[ií]zal[oa]s?|ed[ií]tal[oa]s?|b[oó]rral[oa]s?|qu[ií]tal[oa]s?|elim[ií]nal[oa]s?|refactor[ií]zal[oa]s?|implem[eé]ntal[oa]s?|h[aá]zlo|h[aá]zlos)\b/i,
    /\b(a[ñn]ade|a[ñn]adir|agrega|agregar|a[ñn]adele|a[ñn]adirle|modifica|modificar|cambia|cambiar|edita|editar|actualiza|actualizar|arregla|arreglar|corrige|corregir|refactoriza|refactorizar|elimina|eliminar|borra|borrar|quita|quitar|mueve|mover|renombra|renombrar|fix|add|update|change|edit|remove|delete|refactor|implementa|implementar)\b/i,
    /\bhazlo\s+(m[aá]s|que)\b/i,
    /\bque\s+(haga|tenga|sea|pueda)\b/i,
    /\b(implementa|implementar|a[ñn]ade|agrega)\b.*\b(login|auth|autenticaci[oó]n|pago|carrito|checkout|b[uú]squeda|filtro|paginaci[oó]n|notificaci[oó]n|api|endpoint|modelo|tabla|dashboard|gr[aá]fico)\b/i,
    /\b(hay|hay un|encontr[eé])\s+(un\s+)?(bug|error|problema|fallo)\b/i,
    /\b(no funciona|no funca|est[aá] roto|est[aá] fallando|falla)\b/i,
];

const DIAGNOSTIC_PATTERNS = [
    /\b(diagnostica|diagnosticar|diagnostico|diagn[oó]stico)\b/i,
    /\b(verifica|verificar|revisa|revisar|analiza|analizar|examina|examinar|inspecciona|inspeccionar)\b/i,
    /\b(lee|leer|read)\b.*\b(archivos?|files?|logs?|errores?)\b/i,
    /\b(qu[eé] (fall|pas|est[aá] fallando)|cu[aá]l es el error|d[oó]nde est[aá] el error|por qu[eé] fall[oó])\b/i,
    /\b(diagnostica.*arregl|diagnostica.*corrig|diagnostica.*soluciona|verifica.*arregl|verifica.*corrig)\b/i,
    /\b(revisa.*errores?|analiza.*errores?|revisa.*logs?)\b/i,
    // Errores / estado de un run específico
    /\b(cu[aá]les?|qu[eé])\s+(fueron|son|eran|hay|han\s+sido)\s+(los\s+)?(errores|fallos|problemas)\b/i,
    /\b(errores?|fallos?|problemas?)\s+(del|de\s+el|de\s+ese|de\s+este|del\s+run|de\s+el\s+run)\b/i,
    /\b(run|runs)\s+(fall[oó]|sali[oó]\s+mal|termin[oó]\s+mal|ha\s+fallado|abort[oó])\b/i,
    /\b(estado|status|resultado|resoluci[oó]n|detalles?)\s+(del|de\s+el|de\s+ese|de\s+este)\s+(run|run_)/i,
    /\bqu[eé]\s+(sali[oó]|pas[oó]|termin[oó]|ocurri[oó])\s+(en\s+el|con\s+el)\s+run\b/i,
    /\bpor\s+qu[eé]\s+(fall[oó]|sali[oó]\s+mal|termin[oó]\s+mal)\s+(el\s+)?run\b/i,
    /\brun_[a-z0-9_]{4,}\b/i,

    // FIX V2: errores/estado de run especifico
    /\b(cu[aá]les?|qu[eé])\s+(fueron|son|eran|hay|han\s+sido)\s+(los\s+)?(errores|fallos|problemas)\b/i,
    /\b(errores?|fallos?|problemas?)\s+(del|de\s+el|de\s+ese|de\s+este)\s+run\b/i,
    /\brun_[a-z0-9_]{4,}\b/i,

    // PROJECT-STATE-PATTERNS: estado actual del proyecto
    /\bcu[aá]ntos?\s+(errores|fallos|problemas)\b/i,
    /\b(estado|status)\s+(actual\s+)?(del\s+)?proyecto\b/i,
    /\bcompila\s+(el\s+)?proyecto\b/i,
    /\b(el|este|mi)\s+proyecto\s+(compila|compil[oó]|build|arranca|funciona|falla|tiene\s+error)/i,
    /\bproyecto\s+(compila|compil[oó]|build|arranca)\b/i,
    /\b(compilaci[oó]n|build|estado)\s+(del|de\s+el)?\s+proyecto\b/i,
    /\b(tiene|hay)\s+(errores|fallos)\s+(el\s+)?proyecto\b/i,
    /\bqu[eé]\s+falla\s+(ahora|actualmente)\b/i,
    /\b(errores|fallos)\s+actuales\b/i,
    /\bsigue\s+fallando\b/i,
    /\best[aá]\s+roto\b/i,
    /\bproyecto\s+(actual|ahora)\b/i,
];

const LIST_PROJECTS_PATTERNS = [
    /\b(qu[eé]|cu[aá]les)\s+proyectos\s+(tengo|hay|existen|manejo)\b/i,
    /\b(lista|listame|mu[eé]strame|mostrar|ver|ens[eé]ñame)\s+(los\s+)?proyectos?\b/i,
    /\bmis\s+proyectos?\b/i,
    /\bqu[eé]\s+tengo\s+(hecho|creado|en el workspace)\b/i,
    /\b(d[oó]nde|d[oó]nde est[aá]n?)\s+(mis|los)\s+proyectos?\b/i,
];

const ABOUT_ACTIVE_PATTERNS = [
    /\b(de\s+qu[eé]\s+trata|de qu[eé] va|qu[eé] es|expl[ií]came|c[ué]entame)\s+(el\s+)?proyecto\b/i,
    /\bc[oó]mo\s+est[aá]\s+(estructurado|organizado|el proyecto)\b/i,
    /\bqu[eé]\s+(tiene|contiene|incluye|hay en)\s+(el\s+)?proyecto\b/i,
    /\bqu[eé]\s+archivos\s+(tiene|hay)\b/i,
    /\bqu[eé]\s+stack\b/i,
    /\bqu[eé]\s+(modelos|tablas|entidades)\b/i,
    /\bestado\s+(del|de mi)\s+proyecto\b/i,
    /\bresumen\s+(del|de mi)\s+proyecto\b/i,
    /\bqu[eé]\s+features?\s+(tiene|hay)\b/i,
    /\bc[oó]mo\s+va\s+(el|mi)\s+proyecto\b/i,
];

const WHOAMI_PATTERNS = [
    /\b(qui[eé]n\s+eres|qu[eé]\s+eres|tu\s+nombre|te\s+llamas|tu\s+identidad|c[oó]mo\s+te\s+llamas)\b/i,
    /\bqu[eé]\s+puedes\s+hacer\b/i,
    /\bqu[eé]\s+sabes\s+hacer\b/i,
    /\bc[oó]mo\s+funcionas\b/i,
    /\bqu[eé]\s+eres\s+capaz\s+de\b/i,
];

const CHITCHAT_PATTERNS = [
    /^\s*(hola|hey|hi|buenas|buenos d[ií]as|buenas tardes|buenas noches|qu[eé] tal|qu[eé] pasa)\s*[!?.]*\s*$/i,
    /^\s*(gracias|thanks|muchas gracias|mil gracias)\s*[!?.]*\s*$/i,
    /^\s*(adios|adiós|hasta luego|chao|bye|nos vemos)\s*[!?.]*\s*$/i,
    /^\s*(ok|vale|perfecto|genial|bien|entendido|recibido)\s*[!?.]*\s*$/i,
];

// V1.1: verbo de acción para decidir `_defaultRoute`
const ACTION_VERB_PATTERN = /\b(crea|crear|construye|construir|genera|generar|implementa|implementar|monta|montar|arranca|arrancar|haz|hacer|añade|añadir|agrega|agregar|modifica|modificar|cambia|cambiar|edita|editar|actualiza|actualizar|arregla|arreglar|corrige|corregir|refactoriza|refactorizar|elimina|eliminar|borra|borrar|quita|quitar|build|create|implement|add|update|change|edit|fix|refactor|remove|delete|make)\b/i;

function _hasActionVerb(lower) {
    // FIX-ALTO-2: no rutea a task_create/edit si el mensaje es una pregunta.
    // "¿Cómo implementa React el virtual DOM?" NO debe crear un run.
    const t = String(lower || '').trim();
    if (/^(qu[eé]|c[oó]mo|por\s+qu[eé]|cu[aá]ndo|d[oó]nde|qui[eé]n|cu[aá]l|cu[aá]nto)\b/.test(t)) return false;
    if (t.endsWith('?')) return false;
    if (/\b(qu[eé]|c[oó]mo|por\s+qu[eé]|cu[aá]ndo|d[oó]nde|qui[eé]n|cu[aá]l|cu[aá]nto)\s+\w+\s+(funciona|hace|es|son|significa|aplica|implementa)\b/.test(t)) return false;
    return ACTION_VERB_PATTERN.test(t);
}

// ═══════════════════════════════════════════════════════════════
// ORQUESTADOR
// ═══════════════════════════════════════════════════════════════

class ConversationalOrchestrator {
    constructor() {
        this.metrics = {
            routed: 0,
            byHeuristic: 0,
            byLLM: 0,
            byFallback: 0,
            defaultRoutes: 0,
            clarifyCount: 0,
            byType: {},
        };
        this._initialized = false;
    }

    async initialize() {
        this._initialized = true;
        _log('ok', 'ConversationalOrchestrator V1.1 inicializado');
    }

    async route({
        message, sessionId, activeProjectId = null, hasActiveProject = false,
        projectContext = null, history = null,
    }) {
        this.metrics.routed++;

        if (!message || typeof message !== 'string') {
            return { type: 'chat', reason: 'empty_message' };
        }

        const text = message.trim();
        const lower = text.toLowerCase();

        // ── Nivel 1: heurísticas ──

        // 1. Chit-chat puro
        if (CHITCHAT_PATTERNS.some(re => re.test(lower))) {
            return this._route('chat', 'chitchat', { message: text, sessionId });
        }

        // 1b. Preguntas/consultas/análisis → chat directo (sin pasar por LLM)
        const CHAT_QUESTION_PATTERNS = [
            /^(qu[eé]|c[oó]mo|por qu[eé]|cu[aá]ndo|d[oó]nde|qui[eé]n|cu[aá]l|cu[aá]nto)\b/i,
            /\b(explica|expl[ií]came|analiza|comp[aá]ra|resume|res[uú]meme|traduce|traducem[eé]|redacta|red[aá]ctame|describe|cu[eé]ntame)\b/i,
            /\b(qu[eé] opinas|qu[eé] piensas|qu[eé] recomiendas|me recomiendas|vale la pena|es mejor)\b/i,
            /\b(diferencia entre|ventajas|desventajas|pros y contras|trade-?offs?)\b/i,
            /\b(c[oó]mo funciona|c[oó]mo se usa|para qu[eé] sirve)\b/i,
            /\b(ay[uú]dame a entender|necesito entender|no entiendo)\b/i,
        ];
        if (CHAT_QUESTION_PATTERNS.some(re => re.test(lower))) {
            return this._route('chat', 'chat_question_heuristic', { message: text, sessionId });
        }

        // 2. ¿Quién es Aether?
        if (WHOAMI_PATTERNS.some(re => re.test(lower))) {
            return this._route('aether_info', 'whoami', { message: text, sessionId });
        }

        // 3. Listar proyectos
        if (LIST_PROJECTS_PATTERNS.some(re => re.test(lower))) {
            return this._route('list_projects', 'list_projects_heuristic', { message: text, sessionId });
        }

        if (hasActiveProject && WORK_PLAN_PATTERN.test(lower)) {
            return this._route('chat', 'work_plan_request', { message: text, sessionId });
        }

        // 4. Crear proyecto nuevo (solo si NO hay proyecto activo o es explícito nuevo)
        const wantsCreate = CREATE_PATTERNS.some(re => re.test(lower));
        const explicitNew = /\b(proyecto\s+nuevo|nuevo\s+proyecto|crea\s+(otro|otro\s+proyecto)|empecemos\s+(un|una)\s+nuevo)\b/i.test(lower);

        if (wantsCreate && (!hasActiveProject || explicitNew)) {
            return this._route('task_create', 'create_heuristic', {
                task: text, sessionId,
            });
        }

        // 5. Pregunta sobre el proyecto activo
        // FIX-D2: queries de error runtime SIEMPRE van a 'chat'
        if (hasActiveProject) {
            const _runtimeQueryPatterns = [
                /\b(cu[aá]l(es)?|qu[eé])\s+(fue|fueron|es|son|era|eran|hay|han\s+sido)\s+(el|los|la|las)?\s*(error|errores|fallo|fallos|problema|problemas)\b/i,
                /\b(error|errores|fallo|fallos)\s+(del|de|en)\s+(u?ltimo|el|ese|este)\s+(run|intento)\b/i,
                /\b(por\s+qu[eé]|que)\s+(fall[oó]|fallaron|sali[oó]\s+mal|termin[oó]\s+mal)\b/i,
                /\bqu[eé]\s+(sali[oó]|pas[oó]|termin[oó]|ocurri[oó])\s+(en\s+el|con\s+el)?\s*(run|intento)\b/i,
                /\b(run|intento)\s+(fall[oó]|sali[oó]\s+mal|abort[oó])\b/i,
                /\b(estado|status|resultado)\s+(del|de\s+el)\s+(u?ltimo\s+)?(run|intento)\b/i,
            ];
            if (_runtimeQueryPatterns.some(re => re.test(lower))) {
                return this._route('chat', 'runtime_error_query_d2', { message: text, sessionId });
            }
        }
        if (hasActiveProject && ABOUT_ACTIVE_PATTERNS.some(re => re.test(lower))) {
            return this._route('query_active', 'about_active_heuristic', {
                message: text, sessionId,
            });
        }

        // 6. Diagnóstico explícito → chat (SIEMPRE, aunque diga "arregla")
        const isDiagnosticRequest = DIAGNOSTIC_PATTERNS.some(re => re.test(lower));
        if (isDiagnosticRequest) {
            return this._route('chat', 'diagnostic_heuristic', { message: text, sessionId });
        }

        // 7. Editar proyecto activo (V1.1: `implementa` incluido)
        if (hasActiveProject && EDIT_PATTERNS.some(re => re.test(lower))) {
            return this._route('chat', 'edit_via_tools', { message: text, sessionId });
        }

        // 7. ¿Tiene pinta de tarea de código (crear/editar) pero es ambiguo?
        if (hasActiveProject) {
            if (wantsCreate) {
                return this._route('chat', 'ambiguous_edit_via_tools', { message: text, sessionId });
            }
        } else {
            if (wantsCreate) {
                return this._route('task_create', 'ambiguous_default_create', {
                    task: text, sessionId,
                });
            }
        }

        // ── Nivel 2: LLM fallback ──
        return await this._routeWithLLM({
            message: text,
            sessionId,
            activeProjectId,
            hasActiveProject,
            projectContext,
            history,
        });
    }

    // ═══════════════════════════════════════════════════════════
    // LLM FALLBACK
    // ═══════════════════════════════════════════════════════════

    async _routeWithLLM({
        message, sessionId, activeProjectId, hasActiveProject, projectContext, history = null,
    }) {
        const system = `Eres un clasificador de intenciones para el agente Aether.

Un usuario te envía un mensaje. Decide qué acción tomar.
Devuelve SOLO un objeto JSON con dos campos: "type" y "reasoning".

Tipos válidos:
  · "chat"             — DEFAULT. Cualquier conversación, análisis, pregunta, explicación, redacción, traducción, resumen, comparación, opinión, recomendación, debug mental, investigación, consulta técnica.
  · "list_projects"    — quiere VER sus proyectos (solo si pide explícitamente verlos)
  · "query_active"     — pregunta específica sobre el proyecto activo (stack, archivos, features)
  · "aether_info"      — pregunta quién es Aether, qué sabe hacer
  · "task_create"      — quiere CREAR un proyecto nuevo desde cero
  · "task_edit"        — quiere MODIFICAR el proyecto activo (cambiar archivos, añadir features, arreglar bugs)

Contexto:
  · Tiene proyecto activo: ${hasActiveProject ? 'SÍ' : 'NO'}
  · Proyecto activo: ${activeProjectId || 'ninguno'}

REGLA DE ORO:
"chat" es el DEFAULT. Solo usa "task_create" o "task_edit" si el usuario pide
CLARAMENTE crear o modificar archivos/código del proyecto.

Si el usuario pregunta, explica, analiza, opina, redacta, traduce, resume,
compara, investiga, o simplemente conversa — es "chat", SIEMPRE.

NO EXISTE "clarify". Si dudas entre "chat" y "task_*", elige "chat".
Nunca preguntes al usuario que aclare — decide tú y deja que el chat lo maneje.

Devuelve SOLO el JSON.`;

        const priorHistory = Array.isArray(history)
            ? history.filter((entry, index) =>
                !(index === history.length - 1
                    && entry.role === 'user'
                    && String(entry.content) === message)
            )
            : [];
        const historyBlock = priorHistory.length > 0
            ? '\n\nHistorial reciente de la conversación (para entender el contexto del mensaje):\n'
              + priorHistory.slice(-16).map(m =>
                  `${m.role === 'user' ? 'Usuario' : 'Aether'}: ${String(m.content).substring(0, 800)}`
                ).join('\n')
            : '';

        const userPrompt = `Mensaje del usuario:
"""
${message.substring(0, 1000)}
"""${historyBlock}`;

        try {
            const r = await llmBridge.call({
                role: 'chat',
                system,
                messages: [{ role: 'user', content: userPrompt }],
                temperature: 0.1,
                maxTokens: 200,
                jsonMode: true,
            });

            if (!r || !r.ok || !r.text) {
                this.metrics.byFallback++;
                return this._defaultRoute({ message, sessionId, activeProjectId, hasActiveProject });
            }

            const parsed = this._parseJSON(r.text);
            if (!parsed || !parsed.type) {
                this.metrics.byFallback++;
                return this._defaultRoute({ message, sessionId, activeProjectId, hasActiveProject });
            }

            const allowed = new Set([
                'chat', 'list_projects', 'query_active', 'aether_info',
                'task_create', 'task_edit',
            ]);
            if (!allowed.has(parsed.type)) {
                this.metrics.byFallback++;
                return this._defaultRoute({ message, sessionId, activeProjectId, hasActiveProject });
            }

            this.metrics.byLLM++;

            switch (parsed.type) {
                case 'chat':
                    return this._route('chat', `llm:${parsed.reasoning || 'chat'}`, { message, sessionId });
                case 'aether_info':
                    return this._route('aether_info', `llm:${parsed.reasoning || 'whoami'}`, { message, sessionId });
                case 'list_projects':
                    return this._route('list_projects', `llm:${parsed.reasoning || 'list'}`, { message, sessionId });
                case 'query_active':
                    return this._route('query_active', `llm:${parsed.reasoning || 'query'}`, { message, sessionId });
                case 'task_create':
                    return this._route('task_create', `llm:${parsed.reasoning || 'create'}`, { task: message, sessionId });
                case 'task_edit':
                    return this._route('chat', `llm:${parsed.reasoning || 'edit_via_tools'}`, {
                        message, sessionId,
                    });
                case 'clarify':
                default:
                    // El usuario quiere hablar, no aclarar. Chat como default.
                    return this._route('chat', `llm:${parsed.reasoning || 'fallback_chat'}`, {
                        message, sessionId,
                    });
            }
        } catch (err) {
            this.metrics.byFallback++;
            _log('warn', `routeWithLLM throw: ${err.message}`);
            return this._defaultRoute({ message, sessionId, activeProjectId, hasActiveProject });
        }
    }

    /**
     * V1.1: default route SOLO si el mensaje tiene verbo de acción
     * explícito. Antes cualquier mensaje > 20 chars sin proyecto
     * activo → task_create (bug: "diferencia entre React y Vue" creaba
     * un proyecto).
     */
    _defaultRoute({ message, sessionId, activeProjectId, hasActiveProject }) {
        this.metrics.defaultRoutes++;
        const lower = String(message || '').toLowerCase();
        const hasAction = _hasActionVerb(lower);

        if (hasAction) {
            if (hasActiveProject) {
                return this._route('chat', 'default_edit_with_verb', { message, sessionId });
            }
            return this._route('task_create', 'default_create_with_verb', {
                task: message, sessionId,
            });
        }

        // Sin verbo de acción → chat (es pregunta/comentario)
        return this._route('chat', 'default_chat_no_verb', { message, sessionId });
    }

    // ═══════════════════════════════════════════════════════════
    // HELPERS
    // ═══════════════════════════════════════════════════════════

    _route(type, reason, payload = {}) {
        this.metrics.byType[type] = (this.metrics.byType[type] || 0) + 1;
        if (type === 'clarify') this.metrics.clarifyCount++;

        const isHeuristic = !reason.startsWith('llm:') && !reason.startsWith('default');
        if (isHeuristic) this.metrics.byHeuristic++;

        _log('info', `route=${type} reason=${reason}`);

        try {
            systemCore.dispatchEvent('chat_thinking_step', {
                sessionId: payload.sessionId,
                step: 'route',
                status: 'ok',
                label: `Ruta: ${type} · ${String(reason || '').substring(0, 140)}`,
            });
        } catch (_) {}

        return {
            type,
            reason,
            ...payload,
            routedAt: Date.now(),
        };
    }

    /**
     * V1.1: parseJSON con cleanup de trailing commas.
     */
    _parseJSON(text) {
        if (!text || typeof text !== 'string') return null;
        let clean = text.trim();
        clean = clean.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
        const start = clean.indexOf('{');
        const end = clean.lastIndexOf('}');
        if (start < 0 || end < start) return null;
        const candidate = clean.substring(start, end + 1);
        try {
            return JSON.parse(candidate);
        } catch (_) {
            try {
                return JSON.parse(candidate.replace(/,\s*([}\]])/g, '$1'));
            } catch (_) {
                return null;
            }
        }
    }

    // ═══════════════════════════════════════════════════════════
    // CONTRATO DE MÓDULO
    // ═══════════════════════════════════════════════════════════

    getState() {
        return {
            initialized: this._initialized,
            metrics: { ...this.metrics },
        };
    }

    update() { return this.getState(); }
    updateSlow() {}

    reset() {
        this.metrics = {
            routed: 0,
            byHeuristic: 0,
            byLLM: 0,
            byFallback: 0,
            defaultRoutes: 0,
            clarifyCount: 0,
            byType: {},
        };
    }

    exportData() { return this.getState(); }
    importData() { return true; }
    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {}
}

export const conversationalOrchestrator = new ConversationalOrchestrator();

export const __testing = {
    _hasActionVerb,
    CREATE_PATTERNS,
    EDIT_PATTERNS,
    LIST_PROJECTS_PATTERNS,
    ABOUT_ACTIVE_PATTERNS,
    WHOAMI_PATTERNS,
    CHITCHAT_PATTERNS,
    ACTION_VERB_PATTERN,
};
