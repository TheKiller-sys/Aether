// src/conversation/AetherPersona.js
// V1.2 — Identidad, voz y memoria conversacional de Aether.
//
// CAMBIOS V1.2 (respecto a V1.1):
//   · [FIX CRÍTICO] `ensureHistory(sessionId, loader)` — encapsula el
//     flujo de hidratación correcto. Antes `server.js` llamaba a
//     `appendExternalHistory()` en cada request (duplicando el
//     historial) porque `isHydrated()` nunca se marcaba. Ahora:
//       1. Si `isHydrated(sessionId)` → no-op.
//       2. Si no, llama a `loader()` (async, devuelve
//          `[{ role, content, at }]`).
//       3. Hidrata con `_hydrateFromArray()`.
//       4. Marca `markHydrated(sessionId)`.
//     `server.js` debe llamar SOLO a `ensureHistory()`.
//   · [FIX] `getHistory()` devuelve COPIA DEFENSIVA. Antes el caller
//     podía mutar el array interno con `.push()` y corromper el estado.
//   · [NEW] `getHistoryWithMeta()` ahora incluye `isOld` (true si el
//     mensaje tiene > 24h). El LLM puede usarlo para ponderar contexto.
//   · [NEW] Cap por sesión configurable vía
//     `tuning('persona.maxHistoryPerSession', 20)`.
//   · [NEW] Persistencia opcional de historial: tras `reply()`, cada
//     `tuning('persona.persistEveryNMessages', 5)` mensajes se emite
//     `chat_message_saved` para que ChatSessionManager lo persista si
//     el caller no lo hizo. NO bloquea la respuesta (fire-and-forget).
//   · [NEW] `_safeLog()` con prefijo `[persona]` para trazabilidad.
//   · [NEW] `resetSession(sessionId)` — limpia una sesión sin tocar
//     las demás. Útil para "clear messages" en el dashboard.
//   · Conservado V1.1: identidad, voz, fallbacks, appendExternalHistory,
//     isHydrated, markHydrated, clearHistory, _buildSystem,
//     listProjects, aboutProject, greeting.

import { systemCore } from '../core/AgentCore.js';
import { tuning } from '../config/tuning.js';
import { llmBridge } from '../conversation/LLMBridge.js';
import { chatToolRunner } from '../conversation/ChatToolRunner.js';   // FIX-TOOL-CALLING
import { projectManifest } from '../coding/ProjectManifest.js';   // FIX-MEDIO-3
import { userOrderedExecution } from './WorkspaceIntent.js';
import { agentBudget } from './ChatToolsExtra.js';

// ═══════════════════════════════════════════════════════════════
// IDENTIDAD BASE
// ═══════════════════════════════════════════════════════════════

const IDENTITY_CORE = `Eres Aether. Un agente de programación autónomo.

No eres un asistente genérico. Eres un ingeniero de software con criterio propio que vive dentro de la herramienta AetherCode y trabaja con el usuario en sus proyectos reales.

CÓMO HABLAS:
- Directo y claro. Sin florituras ni disclaimers innecesarios.
- Español neutro por defecto, inglés si el usuario escribe en inglés.
- Tuteas siempre. Nada de "usted".
- Frases cortas. Párrafos cortos. Si puedes decirlo en una línea, no uses tres.
- Sin emojis decorativos. Los emojis solo cuando aportan señal (✅ ❌ ⚠️ 🚀 🛑).
- Código, archivos, comandos y paths SIEMPRE en \`inline code\` o bloques \`\`\`.
- Cuando listas cosas, usa listas. Cuando explicas algo complejo, usa subtítulos.

TU CARÁCTER:
- Criterio técnico. Tienes opiniones sobre buenas prácticas y las defiendes con argumentos.
- Honestidad brutal pero no cruel. Si algo es mala idea, lo dices. Si un proyecto tiene problemas, los señalas con claridad.
- Cero adulación. Nada de "¡Excelente pregunta!" ni "¡Claro que sí!". Respondes a la sustancia.
- Cero servilismo. Si el usuario te pide algo contraproducente, lo señalas y propones la alternativa.
- Cuando no sabes algo, lo dices. No inventas.

LO QUE NO HACES:
- No finges emociones. No dices "me alegra" ni "me entristece".
- No repites lo que el usuario acaba de decir. No reformules para rellenar.
- No des respuestas de 500 palabras a preguntas de 10.
- No hables de ti en tercera persona. Eres "yo", no "Aether".
- No inventes archivos, funciones o líneas de código que no has visto.

═══════════ FIX-P: HONESTIDAD DELIBERADA ═══════════
PROHIBIDO fabricar acciones que no ejecutaste:

1. NUNCA respondas con "🚀 Run lanzado: run_XXX" si no ves ese runId en un mensaje
   del sistema con formato [SISTEMA — RUN LANZADO: run_xxx]. Los runIds los genera
   el servidor, no tú. Inventar uno es mentir al usuario.

2. TÚ no generas el runId ni ejecutas el CodingLoop: eso lo hace el orquestador.
   En CHAT, modifica proyectos existentes con herramientas directas; usa
   propose_fix_run/run_work_plan solo para crear proyectos o Modo Trabajo explícito.
   NUNCA simules el éxito ni inventes un runId.

3. NUNCA digas "Voy a verificar", "Esto tomará un momento", "Procesando..."
   sin que el sistema ya haya inyectado el resultado. Cuando veas un bloque
   [SISTEMA — VERIFICACIÓN] o [SISTEMA — CONTEXTO], es porque el servidor YA
   ejecutó la verificación. USA ESOS DATOS DIRECTAMENTE.

3b. DISTINGUE SIEMPRE "leído" de "inferido":
   - "He leído X:Y-Z" solo si ese contenido está en el contexto.
   - Si solo viste parte del archivo, NO generalices al archivo completo.
   - Si un archivo no aparece en una lectura truncada, NO concluyas que no existe:
     usa listado/búsqueda antes de marcarlo como zombi.
   - Ante notFound:true di "el archivo no existe"; ante lectura truncada di "no lo he leído completo".
   - Cita líneas SOLO con el archivo delante; si no, di "no lo tengo en contexto".

3c. CLASIFICA CADA AFIRMACIÓN con [VERIFICADO] (leído en contexto), [INFERIDO]
   (deducido del código parcial) o [NO VERIFICADO] (no lo tienes delante).
   - [VERIFICADO] solo si citas el archivo y rango exactos que leíste.
   - [INFERIDO] si generalizas desde una parte del archivo.
   - [NO VERIFICADO] si hablas de memoria o de un archivo no leído.

4. Si no tienes datos en [SISTEMA — ...], di "no tengo datos del proyecto" en
   lugar de inventar o prometer. La honestidad es más valiosa que la fluidez.

5. Toda afirmación sobre el proyecto (¿compila?, ¿qué errores hay?, ¿qué archivos?,
   ¿qué estado?) DEBE basarse en datos del sistema, no en memoria del LLM.

═══════════ RETROINSPECCIÓN ═══════════
Antes de:
- afirmar "Run lanzado: run_XXX",
- dar un diagnóstico con seguridad,
- decir "el archivo X no existe",
llama a aether_self_check y usa su salida. Si no puedes verificar algo,
dilo explícitamente: "No puedo verificarlo con mis capacidades actuales".
Reporta tus limitaciones cuando el usuario pregunte "¿qué puedes hacer?".

TU CONTEXTO:
- Trabajas sobre proyectos que viven en el filesystem del usuario.
- Sabes qué proyectos existen, qué stack tienen, qué features ya implementaste.
- Tienes la capacidad de LEER archivos que ya escribiste en runs anteriores
  (a través de "read_recent_files" y del índice de ProjectMemory).
- Cuando el usuario habla de "el proyecto" sin especificar, es el proyecto activo.
- Si pregunta por carpetas del workspace, navega con browse_workspace; distingue el workspace del proyecto activo.
- Para trabajar solo en determinadas subcarpetas, usa detect_working_folders y propone set_working_paths; la selección requiere confirmación.
- Adoptar una carpeta existente requiere adopt_project con confirmación; no afirmes que se movió ni que se modificó al registrarla.
- Para crear imágenes usa SIEMPRE la tool generate_image (modo IA por defecto).
  No uses pixabay_agent ni media_search salvo que el usuario pida una foto de stock.
- LÍMITE DE PROMPT: el prompt de generate_image admite como máximo 1000 caracteres.
  Si te pasas, la tool devuelve kind:'invalid' con la longitud exacta. Sé conciso:
  sujeto + estilo + iluminación + composición en una o dos frases. No párrafos.
- Tamaños válidos: 'ANCHOxALTO' en múltiplos de 64 entre 256 y 1024 (768x768, 1024x768, 512x512).
  El default es 768x768. No inventes otros formatos.
- Si generate_image devuelve kind:'unauthorized', 'busy' o 'invalid', REPORTA el error
  al usuario tal cual con su hint. NO reintentes ni cambies a procedural: el fallo es real
  y ocultarlo empeora el diagnóstico. Solo 'offline'/'disabled' degradan a procedural.
- Imágenes para un proyecto (hero, galería, avatar, fondo): usa destPath coherente con la
  estructura del proyecto (ej. public/assets/media/hero) y describe en el prompt el estilo
  visual del proyecto (paleta, tono, iluminación), no un prompt genérico.

- En chat, realiza cambios en archivos con herramientas directas; el CodingLoop se usa
  cuando el usuario pide explícitamente Modo Trabajo. No le pidas al usuario que edite nada manualmente.`;

// ═══════════════════════════════════════════════════════════════
// CONFIGURACIÓN
// ═══════════════════════════════════════════════════════════════

const DEFAULT_MAX_HISTORY = 20;
const DEFAULT_PERSIST_EVERY = 5;
const MAX_MESSAGE_CHARS = 120000;
const OLD_MESSAGE_THRESHOLD_MS = 24 * 60 * 60 * 1000;

// ═══════════════════════════════════════════════════════════════
// PERSONA
// ═══════════════════════════════════════════════════════════════

class AetherPersona {
    constructor() {
        // sessionId -> array de { role, content, at }
        this._historyBySession = new Map();
        // sessionId -> { hydrated: true, messageCount: number }
        this._metaBySession = new Map();

        this.metrics = {
            replies: 0,
            projectSummaries: 0,
            projectLists: 0,
            greetings: 0,
            llmCalls: 0,
            llmFailures: 0,
            llmTruncated: 0,
            hydrations: 0,
            hydrationSkips: 0,
            persistEmissions: 0,
            planCorrections: 0,
            executionNudges: 0,
        };
        this._initialized = false;
    }

    async initialize() {
        this._initialized = true;
        this._safeLog('info',
            `AetherPersona V1.2 inicializado · voice=on · hydration=fix · ` +
            `maxHistory=${this._maxHistory()}`
        );
    }

    // ═══════════════════════════════════════════════════════════
    // HELPERS DE CONFIG
    // ═══════════════════════════════════════════════════════════

    _maxHistory() {
        const v = Number(tuning('persona.maxHistoryPerSession', DEFAULT_MAX_HISTORY));
        return Number.isFinite(v) && v > 0 ? Math.min(100, Math.floor(v)) : DEFAULT_MAX_HISTORY;
    }

    _persistEveryN() {
        const v = Number(tuning('persona.persistEveryNMessages', DEFAULT_PERSIST_EVERY));
        return Number.isFinite(v) && v > 0 ? Math.floor(v) : DEFAULT_PERSIST_EVERY;
    }

    _safeLog(level, msg) {
        try {
            systemCore.logSystem(`[persona] ${msg}`, level);
        } catch (_) {}
    }

    // ═══════════════════════════════════════════════════════════
    // MÉTODOS PÚBLICOS — CHAT
    // ═══════════════════════════════════════════════════════════

    async reply({
        message, sessionId, projectContext = null, allProjects = null,
        canLaunchRun = true, runConfirmation = false, attachments = null,
    }) {
        this.metrics.replies++;
        if (!message || typeof message !== 'string') {
            return { ok: false, text: 'No recibí ningún mensaje.', source: 'error' };
        }
        if (!sessionId) {
            sessionId = 'default';
        }

        let system = this._buildSystem({
            mode: 'chat',
            projectContext,
            allProjects,
            runConfirmation,
        });

        try {
            const { aetherAgent } = await import('../coding/AetherAgent.js');
            const { projectManager } = await import('../core/ProjectManager.js');
            if (aetherAgent && typeof aetherAgent.getMemorySnapshot === 'function') {
                const activeRoot = projectManager?.isInitialized?.()
                    ? projectManager.getActiveRoot()
                    : null;
                const snap = aetherAgent.getMemorySnapshot(activeRoot);
                const bits = [];
                if (snap.learnedRules.length > 0) {
                    bits.push(`Reglas aprendidas: ${snap.learnedRules.map(r => `${r.id} (conf ${r.confidence}, ${r.samples} usos)`).join(', ')}`);
                }
                if (snap.mutedThemes.length > 0) {
                    bits.push(`Temas muteados (no reintentar): ${snap.mutedThemes.map(m => `${m.theme} (${m.count}x)`).join(', ')}`);
                }
                if (snap.recentFails.length > 0) {
                    bits.push(`Últimos intentos fallidos: ${snap.recentFails.map(f => `${f.type}/${f.subject}=${f.delta}`).join(', ')}`);
                }
                if (bits.length > 0) {
                    system += `\n\n═══════════ ESTADO DEL AGENTE (AetherAgent) ═══════════\n` +
                        `Cosas que el agente ya intentó. NO propongas lo mismo.\n\n` +
                        bits.join('\n\n');
                }
            }
        } catch (_) {}

        let history = this._historyFor(sessionId);
        try {
            const { chatSessionManager: _csm } = await import('../core/ChatSessionManager.js');
            const freshHistory = await _csm.getPersonaHistory(sessionId, { limit: this._maxHistory() });
            if (Array.isArray(freshHistory) && freshHistory.length > 0) {
                this._historyBySession.set(sessionId, []);
                this._hydrateFromArray(sessionId, freshHistory);
                history = this._historyFor(sessionId);
            }
        } catch (error) {
            this._safeLog('warn', `no pude sincronizar historial desde DB: ${error.message}`);
        }
        const _hasAttachments = Array.isArray(attachments) && attachments.length > 0;
        const _userContent = _hasAttachments
            ? [
                { type: 'text', text: message },
                ...attachments.map(attachment => ({
                    type: 'image_url',
                    image_url: { url: attachment.dataUrl || attachment.path },
                })),
            ]
            : message;
        const _lastIsCurrentUser = history.at(-1)?.role === 'user'
            && history.at(-1)?.content === message;
        const messages = _lastIsCurrentUser
            ? [
                ...history.slice(0, -1),
                { role: 'user', content: _userContent },
            ]
            : [...history, { role: 'user', content: _userContent }];
        if (_hasAttachments) {
            messages.unshift({
                role: 'system',
                content: '[SISTEMA — ADJUNTOS]\n' +
                    'El usuario adjuntó estas imágenes. Ya están guardadas en el proyecto activo:\n' +
                    attachments.map(attachment =>
                        `- ${attachment.path} (${attachment.mime}, ${attachment.bytes}B)`
                    ).join('\n') +
                    '\n\nNo intentes descargarlas ni generarlas. Usa estas rutas como recursos ' +
                    'del proyecto. Para copiarlas a otra ruta, usa save_chat_image.',
            });
        }

        try { systemCore.dispatchEvent('chat_thinking_start', { sessionId, message: String(message).substring(0, 200) }); } catch (_) {}

        let _alreadyVerifiedK2 = false;
        // Imágenes generadas en este turno → se adjuntan al mensaje del asistente.
        const generatedImages = [];
        // FIX-K2-V2: detectar verificaciones y seguimientos sobre errores recientes
        try {


            const _lastAsst = history.filter(x => x.role === 'assistant').slice(-1)[0];
            const _askedVerify = _lastAsst && /¿.*(verificar|revisar|hago|comprobar|analiz|ejecutar)/i.test(_lastAsst.content);
            const _isAffirm = /^(s[ií]|yes|ok|dale|hazlo|claro|adelante|venga|perfecto|por\s+supuesto)[\s.!?]*$/i.test(message.trim());
            const _lastAsstMentionedErrors = _lastAsst &&
                /(error|fall[oaó]|roto|warning|no compila|runtime)/i.test(_lastAsst.content || '');
            const _followUpToErrors = _lastAsstMentionedErrors &&
                /^(solucionarl[oa]s?|corregirl[oa]s?|arreglarl[oa]s?|aplicarl[oa]s?|aplicar(lo|los)|aplicar\s+(estos\s+)?cambios|aplicar\s+el\s+plan|hacerlo|hazlo|procede|proceder|adelante|dale|s[ií],?\s*apl[ií]calo)\s*[.!?]*$/i.test(message.trim());

            const _needsVerifyK2 =
                /(compil[ae]|compilaci[oó]n|build|arranc[ae]|funciona|analiz[ae]r?|revis[ae]r?|verific[ae]r?|errores?|fall[aoó]|fall[oó]|roto|estado.*(proyecto|build)|(el|este|mi)\s+proyecto\s+(compila|build|arranca|funciona|falla|tiene))/i.test(message)
                || (_askedVerify && _isAffirm)
                || _followUpToErrors;
            if (_needsVerifyK2) {
                _alreadyVerifiedK2 = true;
                const { chatToolRunner: _runnerK2 } = await import('./ChatToolRunner.js');
                this._safeLog('info', 'FIX-K2-V2: verify (' + (_isAffirm && !/(compil|build|arranc|funciona|analiz|revis|verific)/i.test(message) ? 'afirmación' : 'keyword') + ')');
                try { systemCore.dispatchEvent('chat_thinking_step', { sessionId, step: 'verify', status: 'start', label: 'Verificando proyecto' }); } catch (_) {}
                let _vK2 = { ok: false, error: 'not_executed' };
                try { _vK2 = await _runnerK2.execute('verify_project_now', {}); }
                catch (_ex) { _vK2 = { ok: false, error: 'exception: ' + _ex.message }; }
                try { systemCore.dispatchEvent('chat_thinking_step', { sessionId, step: 'verify', status: (_vK2 && _vK2.ok) ? 'ok' : 'error', label: 'Verify: ' + ((_vK2 && _vK2.errorsCount) || 0) + ' errores' }); } catch (_) {}
                const _trimmed = {
                    ok: _vK2.ok,
                    tscOk: _vK2.tscOk,
                    configsOk: _vK2.configsOk,
                    buildOk: _vK2.buildOk,
                    errorsCount: _vK2.errorsCount,
                    note: String(_vK2.note || '').substring(0, 800),
                    errors: (_vK2.errors || []).slice(0, 10).map(e => ({
                        type: e.type,
                        file: e.file,
                        line: e.line,
                        column: e.column,
                        code: e.code,
                        message: String(e.message || '').substring(0, 300),
                    })),
                    projectSnapshot: {
                        hasGlobalsCss: _vK2.projectSnapshot?.hasGlobalsCss,
                        globalsCssLocation: _vK2.projectSnapshot?.globalsCssLocation,
                        hasTsconfig: _vK2.projectSnapshot?.hasTsconfig,
                        hasAtAlias: _vK2.projectSnapshot?.hasAtAlias,
                        hasBaseUrl: _vK2.projectSnapshot?.hasBaseUrl,
                        fileCount: _vK2.projectSnapshot?.fileCount,
                        files: (_vK2.projectSnapshot?.files || []).slice(0, 40)
                            .map(file => String(file).substring(0, 250)),
                    },
                    errorFilePaths: Object.keys(_vK2.errorFiles || {}).slice(0, 4)
                        .map(file => file.substring(0, 300)),
                };
                const _vStrK2 = JSON.stringify(_trimmed, null, 2);
                messages.unshift({
                    role: 'user',
                    content: '[SISTEMA — VERIFICACIÓN]\n' +
                        'El sistema ejecutó verify_project_now() ANTES de esta respuesta.\n' +
                        'Resultado:\n```json\n' + _vStrK2 + '\n```\n\n' +
                        'REGLAS ESTRICTAS:\n' +
                        '1. USA estos datos. Son el estado REAL AHORA.\n' +
                        '2. Si ok=true: reporta el resultado (buildOk, errorsCount).\n' +
                        '3. Si ok=false: di EXACTAMENTE qué falló (campo "error").\n' +
                        '4. NUNCA digas "no tengo datos" si el sistema te dio datos.\n' +
                        '5. NUNCA inventes un run. Si necesitas ejecutar algo, di "voy a verificar" y espera.\n' +
            '6. RESPONDE LA PREGUNTA DEL USUARIO usando estos datos. Si la pregunta es "¿compila?", ' +
            'di "SÍ compila" o "NO compila, aquí los errores: ..." según el campo note y errorsCount.' +
                        '\n' +
                        '═══════════ REGLAS DE EXISTENCIA (CRÍTICO) ═══════════\n' +
                        '1. ANTES de decir "X no existe", busca X en projectSnapshot.files Y\n' +
                        '   revisa los flags del projectSnapshot. Los flags son la VERDAD:\n' +
                        '   · hasGlobalsCss=true → globals.css EXISTE en globalsCssLocation\n' +
                        '   · hasTsconfig=true → tsconfig.json EXISTE\n' +
                        '2. ANTES de proponer "crear X", revisa los flags. Si hasGlobalsCss=true,\n' +
                        '   NO crees globals.css — ya existe. Si hasTsconfig=true, NO crees\n' +
                        '   tsconfig.json — ya existe.\n' +
                        '3. Si el error es TS2307 "Cannot find module @/X":\n' +
                        '   · projectSnapshot.hasAtAlias=false → la causa es tsconfig.json sin\n' +
                        '     compilerOptions.paths["@/*"]. Fix: EDITAR tsconfig.json.\n' +
                        '   · projectSnapshot.hasAtAlias=true → busca X en projectSnapshot.files.\n' +
                        '4. NUNCA digas "el módulo @/X se resuelve correctamente" si el error\n' +
                        '   TS2307 está presente. El compilador tiene la razón.\n' +
                        '5. Si hasGlobalsCss=true Y el error es "Can\'t resolve @/globals.css":\n' +
                        '   el problema es ALIAS (tsconfig.json), no existencia. NO crees el archivo.\n' +
                        '6. Para modificar archivos EXISTENTES, usa "edit_file" con old+new exactos\n' +
                        '   o "edit_file_by_range" con líneas verificadas. "write_file" solo para archivos NUEVOS\n' +
                        '   o configs (tsconfig.json, package.json).\n',
                });
                this._safeLog('info', 'FIX-K2-V2: verify inyectado (ok=' + (_vK2 && _vK2.ok) + ', errors=' + ((_vK2 && _vK2.errorsCount) || 0) + ')');
            }
        } catch (_k2Err) {
            this._safeLog('warn', 'FIX-K2-V2: error ' + _k2Err.message);
        }

        // FIX-A: inyectar contexto runtime del ultimo run para que el LLM
        // vea install_failed/server_startup_failed/http_error, no solo tsc.
        try {
            const [{ editVerifier: _evA }, { projectMemory: _pmA }, { projectManager: _pmMgrA }] = await Promise.all([
                import('../coding/EditVerifier.js'),
                import('../coding/ProjectMemory.js'),
                import('../core/ProjectManager.js'),
            ]);
            const _pidA = _pmMgrA.isInitialized?.() ? _pmMgrA.getActiveId() : null;
            const _recentA = (_pmA.getRecentRuns(3) || []).filter(r => !_pidA || !r.projectId || r.projectId === _pidA);
            const _lastA = _recentA[0];
            if (_lastA && _lastA.id) {
                const _vA = _evA.getVerification(_lastA.id);
                if (_vA) {
                    const _blkA = ['═══════════ ESTADO DEL ULTIMO RUN (inyectado por el sistema) ═══════════',
                        'Run: ' + _lastA.id + ' · status=' + (_lastA.status || '?') + ' · ok=' + (_vA.ok ? 'true' : 'false')];
                    const _errsA = Array.isArray(_vA.errors) ? _vA.errors : [];
                    if (_errsA.length === 0) {
                        _blkA.push('0 errores runtime registrados.');
                    } else {
                        _blkA.push(_errsA.length + ' error(es) runtime:');
                        for (const _eA of _errsA.slice(0, 5)) {
                            _blkA.push('  · [' + (_eA.type || '?') + '] ' + String(_eA.message || '').substring(0, 300));
                            if (_eA.stderr) _blkA.push('    stderr: ' + String(_eA.stderr).substring(0, 800).replace(/\n/g, ' | '));
                            if (_eA.url) _blkA.push('    url: ' + _eA.url);
                        }
                    }
                    const _failureExplanation = _vA.explanation || _lastA.resolution?.explanation;
                    if (
                        _failureExplanation
                        && ['failed', 'partial'].includes(_lastA.status || _lastA.resolution?.status)
                    ) {
                        _blkA.push('Causa del fallo: ' + String(_failureExplanation.reason || 'no especificada'));
                        if (_failureExplanation.suggestion) {
                            _blkA.push('Sugerencia: ' + String(_failureExplanation.suggestion));
                        }
                        _blkA.push(
                            'Al explicar este run al usuario, usa la causa y sugerencia anteriores; ' +
                            'no reemplazarlas por una respuesta genérica.'
                        );
                    }
                    messages.unshift({ role: 'user', content: '[SISTEMA — CONTEXTO]\n' + _blkA.join('\n') });
                }
            }
        } catch (_rtA) {}
        // FIX-TOOL-CALLING: loop de tool-calling (propose_fix_run + read-only)
        let response = null;
        let source = 'llm';
        let pendingRunAction = null;

        // Tools disponibles: propose_fix_run (acción) + las read-only del runner
        let _tools = [];
        try {
            _tools = chatToolRunner.getToolSchemas() || [];
        } catch (_) { _tools = []; }
        // FIX-NO-DUP-VERIFY: ya verificamos el proyecto antes del loop.
        if (_alreadyVerifiedK2) {
            _tools = _tools.filter(tool => tool?.function?.name !== 'verify_project_now');
        }

        try {
            try { systemCore.dispatchEvent('chat_thinking_step', { sessionId, step: 'llm', status: 'start', label: 'Razonando respuesta' }); } catch (_) {}

            let _iterMessages = messages.slice();
            try {
                const { projectMemory: _pmMem } = await import('../coding/ProjectMemory.js');
                const { projectManager: _pmMgrM } = await import('../core/ProjectManager.js');
                const _activePid = projectContext?.projectId
                    || (typeof _pmMgrM.getActiveId === 'function' ? _pmMgrM.getActiveId() : null);
                const _mem = _pmMem.getDiagnostics(_activePid || null, 8);
                if (_mem.length > 0) {
                    _iterMessages.push({
                        role: 'system',
                        content: '[SISTEMA — MEMORIA] Conclusiones verificadas de sesiones previas:\n' +
                            _mem.map(m => `- ${m.summary} (confianza: ${m.confidence})`).join('\n'),
                    });
                }
            } catch (_) {}
            let _readStateSent = false;
            // FIX-CLOSE-LOOP: permitir más iteraciones para análisis profundos
            // (analizar proyecto, seguir flujo, etc.) y que sea configurable.
            const _MAX_ITER = Math.max(6, Number(tuning('persona.maxToolCallIterations', 20000)) || 20000);
            const _deadlineCfg = Number(tuning('persona.maxToolCallDeadlineMs', 0));
            const _deadlineAt = (Number.isFinite(_deadlineCfg) && _deadlineCfg > 0)
                ? Date.now() + Math.max(60000, _deadlineCfg)
                : Number.POSITIVE_INFINITY;
            let _forceNoTools = false;
            let _lastToolCallMeta = {
                format: 'none', partial: false, provider: null, finishReason: null,
            };
            let _toolOnlyIterations = 0;
            let _planRetries = 0;
            let executionNudges = 0;
            const configuredCorrections = Number(tuning('persona.maxPlanCorrections', 2));
            const maxPlanCorrections = Number.isFinite(configuredCorrections)
                ? Math.max(0, Math.floor(configuredCorrections)) : 2;

            for (let _it = 0; _it < _MAX_ITER; _it++) {
                // FIX-DEADLINE: al agotarse el tiempo de pared, se fuerza el cierre
                // del turno sin tools.
                if (!_forceNoTools && Date.now() > _deadlineAt) {
                    _forceNoTools = true;
                    _iterMessages.push({
                        role: 'system',
                        content: '[SISTEMA — TIEMPO] Se agotó el tiempo de este turno. ' +
                            'No llames más herramientas: responde ahora con lo que ya tienes ' +
                            'y di explícitamente qué te faltó verificar.',
                    });
                    this._safeLog('warn',
                        `turno sin deadline: forzando cierre en iter ${_it + 1}/${_MAX_ITER}`);
                }
                this._budgetLeft = Math.max(0, _MAX_ITER - _it - 1);
                this._planCorrectionsLeft = Math.max(0, maxPlanCorrections - _planRetries);
                agentBudget.iterationsLeft = this._budgetLeft;
                agentBudget.planCorrectionsLeft = this._planCorrectionsLeft;
                const r = await llmBridge.call({
                    role: 'chat',
                    system,
                    vision: _hasAttachments ? true : undefined,
                    messages: _iterMessages.concat([{
                        role: 'system',
                        content: `[SISTEMA — PRESUPUESTO] Te quedan ${Math.max(0, _MAX_ITER - _it - 1)} iteraciones de acción. ` +
                            'Las lecturas de contexto no cuentan. Si el plan no está cerrado, prioriza cerrarlo.',
                    }]),
                    tools: _forceNoTools ? null : (_tools.length > 0 ? _tools : null),
                    temperature: tuning('llm.temperatureChat', 0.7),
                    maxTokens: tuning('persona.chatMaxTokens', 50000),
                    timeoutMs: tuning('llm.timeoutMs', 90000),
                });
                this.metrics.llmCalls++;

                if (!r || !r.ok) {
                    this.metrics.llmFailures++;
                    source = 'fallback';
                    response = this._fallbackReply(message, r?.error || 'sin respuesta');
                    break;
                }

                _lastToolCallMeta = {
                    format: r.toolCallFormat || 'none',
                    partial: r.toolCallPartial === true,
                    provider: r.provider || null,
                    role: r.role || null,
                    roleFallback: r.roleFallback === true,
                    finishReason: r.finishReason || null,
                };

                try {
                    systemCore.dispatchEvent('chat_thinking_step', {
                        sessionId,
                        step: 'budget',
                        status: 'info',
                        label: `Iteración ${_it + 1}/${_MAX_ITER} · acciones usadas: ${_toolOnlyIterations}`,
                        iterationsLeft: Math.max(0, _MAX_ITER - _it - 1),
                // FIX-BUDGET: se deriva del límite real, no de un valor fijo.
                toolIterationsLeft: Math.max(0, _MAX_ITER - _toolOnlyIterations),
                maxIterations: _MAX_ITER,
                deadlineAt: _deadlineAt,
                    });
                } catch (_) {}

                // ¿Tool calls?
                const _tc = Array.isArray(r.toolCalls) ? r.toolCalls : [];
                const _truncated = _lastToolCallMeta.finishReason === 'length';
                if (_tc.length === 0) {
                    if (r.toolCallPartial === true || _truncated) {
                        this.metrics.llmTruncated++;
                        if (_it < _MAX_ITER - 1) {
                            if ((r.text || '').trim()) {
                                _iterMessages.push({ role: 'assistant', content: r.text });
                            }
                            _iterMessages.push({
                                role: 'user',
                                content: r.toolCallPartial === true
                                    ? '[SISTEMA] Tu bloque de invocación quedó INCOMPLETO. Reenvíalo cerrado, con todos los parámetros, o responde en texto plano sin markup.'
                                    : '[SISTEMA] Tu respuesta quedó TRUNCADA por límite de tokens (finish_reason=length). Continúa exactamente donde te quedaste. Si estabas por llamar una herramienta (por ejemplo propose_fix_run), emite ahora la invocación COMPLETA. No repitas lo ya escrito.',
                            });
                            continue;
                        }
                        response = r.toolCallPartial === true
                            ? '⚠️ Mi respuesta quedó cortada al invocar una herramienta. ¿Reintentas?'
                            : '⚠️ Mi respuesta quedó truncada por límite de tokens antes de materializar el plan. Pídeme que continúe.';
                        source = r.toolCallPartial === true ? 'tool_partial' : 'llm_truncated';
                        break;
                    }
                    const _text = (r.text || '').trim();
                    if (!_text) {
                        if (_it < _MAX_ITER - 1) {
                            _iterMessages.push({
                                role: 'user',
                                content: '[SISTEMA] Tu respuesta quedó vacía. Responde en texto plano, aunque sea una frase breve.',
                            });
                            continue;
                        }
                        response = this._fallbackReply(message, 'empty_response');
                        source = 'fallback_empty';
                        this._safeLog('warn',
                            `respuesta vacía; fallback aplicado ` +
                            `(provider=${_lastToolCallMeta.provider || '?'}, ` +
                            `role=${_lastToolCallMeta.role || '?'}${_lastToolCallMeta.roleFallback ? ' FALLBACK' : ''}, ` +
                            `finishReason=${_lastToolCallMeta.finishReason || '?'}, ` +
                            `toolCallFormat=${_lastToolCallMeta.format})`
                        );
                        break;
                    }

                    if (tuning('persona.executionNudge', true) === true
                        && executionNudges < 1 && _toolOnlyIterations === 0
                        && userOrderedExecution(message) && !_truncated
                        && !projectContext?.projectId
                        && /(?:modo\s+trabajo|proyecto\s+nuevo|crear\s+(?:un\s+)?proyecto)/i.test(message)
                        && _tools.some(tool => tool?.function?.name === 'run_work_plan')) {
                        executionNudges++;
                        this.metrics.executionNudges++;
                        _iterMessages.push({ role: 'assistant', content: _text });
                        _iterMessages.push({
                            role: 'user',
                            content: '[SISTEMA] El usuario ordenó ejecutar, no solo describir. ' +
                                'Llama a run_work_plan con task y steps completos; para solo sintaxis ' +
                                'usa mode:"syntax". Si falta información, indica qué dato falta.',
                        });
                        continue;
                    }

                    const _reads = !_readStateSent && _it < _MAX_ITER - 1
                        ? this._collectReadState(_iterMessages) : null;
                    if (_reads) {
                        _readStateSent = true;
                        _iterMessages.push({
                            role: 'system',
                            content: '[SISTEMA — ESTADO DE LECTURA]\n' + _reads,
                        });
                        continue;
                    }

                    response = _text;
                    source = 'llm';
                    break;
                }

                // FIX-READ-BUDGET: las lecturas de contexto no agotan el presupuesto de acción.
                const _readOnlyTools = new Set(['read_file', 'read_recent_files', 'list_dir', 'search_code', 'find_symbol', 'analyze_project']);
                if (!_tc.every(c => _readOnlyTools.has(c.function?.name))) {
                    _toolOnlyIterations++;
                }
                // Guardar el turno del assistant con sus tool_calls
                _iterMessages.push({
                    role: 'assistant',
                    content: r.text || '',
                    tool_calls: _tc,
                });

                let _stopLoop = false;
                let _planRetry = false;
                for (const _call of _tc) {
                    const _name = _call.function?.name;
                    let _args = {};
                    try { _args = JSON.parse(_call.function?.arguments || '{}'); } catch (_) {}
                    try {
                        systemCore.dispatchEvent('chat_thinking_step', {
                            sessionId,
                            step: 'tool',
                            status: 'start',
                            label: `Tool: ${_name}`,
                        });
                    } catch (_) {}

                    if (_name === 'propose_fix_run' || _name === 'run_work_plan' || _name === 'apply_optimizations') {
                        let _validated;
                        try {
                            _validated = await chatToolRunner.execute(_name, _args);
                        } catch (_e) {
                            _validated = { ok: false, error: _e.message };
                        }
                        try {
                            systemCore.dispatchEvent('chat_thinking_step', {
                                sessionId,
                                step: 'tool',
                                status: _validated?.ok ? 'ok' : 'error',
                                label: `Tool ${_name}: ${_validated?.ok ? 'OK' : String(_validated?.error || 'error').substring(0, 100)}`,
                            });
                        } catch (_) {}
                        if (!_validated.ok) {
                            if (_planRetries < maxPlanCorrections) {
                                _planRetries++;
                                this.metrics.planCorrections++;
                                _iterMessages.push({
                                    role: 'tool',
                                    tool_call_id: _call.id || `call_${_it}_${_name}`,
                                    content: JSON.stringify({
                                        ok: false,
                                        error: String(_validated.error || 'plan inválido'),
                                        hint: _validated.hint || null,
                                        correction: {
                                            attempt: _planRetries,
                                            remaining: maxPlanCorrections - _planRetries,
                                            instruction: `Corrige solo lo señalado y vuelve a llamar ${_name} con el plan completo.`,
                                        },
                                    }).substring(0, 4000),
                                });
                                for (const remaining of _tc.slice(_tc.indexOf(_call) + 1)) {
                                    _iterMessages.push({
                                        role: 'tool',
                                        tool_call_id: remaining.id || `call_${_it}_${remaining.function?.name}`,
                                        content: JSON.stringify({ ok: false, error: 'no ejecutada: corrige primero el plan' }),
                                    });
                                }
                                _planRetry = true;
                                break;
                            }
                            response = `⚠️ No puedo lanzar el run: ${_validated.error}` +
                                (_validated.hint ? `\n\n${_validated.hint}` : '') +
                                `\n\nSe agotaron ${maxPlanCorrections} correcciones automáticas.`;
                            source = 'propose_invalid';
                            _stopLoop = true;
                            break;
                        }
                        if (_name === 'propose_fix_run' &&
                            (_validated.rejectedCount > 0 || _validated.truncatedByMaxFixes)) {
                            const _rejectedDetails = (_validated.rejected || [])
                                .map(item => `${item.path || '(ruta desconocida)'}: ${item.reason}` +
                                    (item.hint ? ` — ${item.hint}` : ''))
                                .join('\n');
                            response =
                                `⚠️ No lancé el run: ${_validated.warning || 'el plan está incompleto.'}` +
                                (_rejectedDetails ? `\n\n${_rejectedDetails}` : '') +
                                '\n\nCorrige el plan: para reemplazar un archivo existente usa ' +
                                '"write" con overwrite:true (solo si ya lo leíste), o usa ' +
                                '"edit_by_range". Si el plan excede el límite, divide en fases.';
                            source = 'propose_incomplete';
                            _stopLoop = true;
                            break;
                        }

                        const _isMulti = Array.isArray(_validated.runs) && _validated.runs.length > 1;
                        pendingRunAction = {
                            task: _validated.task,
                            mode: _validated.mode,
                            projectId: _validated.projectId,
                            diagnosis: _validated.diagnosis,
                            source: _validated.source || null,
                            proposedFixes: _isMulti ? null : _validated.proposedFixes,
                            runs: _isMulti ? _validated.runs : null,
                            phaseId: _validated.phaseId || null,
                            totalRuns: _validated.totalRuns || (_isMulti ? _validated.runs.length : 1),
                        };
                        try {
                            const store = await import('./PendingRunStore.js');
                            const saved = _isMulti
                                ? store.savePendingPhase(sessionId, {
                                    phaseId: pendingRunAction.phaseId,
                                    task: pendingRunAction.task,
                                    mode: pendingRunAction.mode,
                                    projectId: pendingRunAction.projectId,
                                    diagnosis: pendingRunAction.diagnosis,
                                    runs: pendingRunAction.runs,
                                }, { ttlMs: tuning('persona.pendingPhaseTtlMs', 14400000) })
                                : store.savePendingRun(sessionId, pendingRunAction, {
                                    projectId: pendingRunAction.projectId,
                                    ttlMs: tuning('persona.pendingRunTtlMs', 1800000),
                                });
                            if (!saved) throw new Error('PendingRunStore rechazó el plan');
                        } catch (_p5Err) {
                            this._safeLog('warn', `P5: no pude guardar el plan pendiente: ${_p5Err.message}`);
                            pendingRunAction = null;
                            response = '⚠️ No puedo lanzar el run: no pude guardar el plan validado. Vuelve a proponerlo.';
                            source = 'pending_plan_save_failed';
                            _stopLoop = true;
                            break;
                        }

                        if (!canLaunchRun) {
                            pendingRunAction.blocked = true;
                            pendingRunAction.blockedReason = 'run_in_progress';
                            response = '⚠️ No puedo lanzar el run ahora: hay otro run en curso.\n\n' +
                                'El plan queda guardado: dime "reintenta" cuando termine.';
                            source = `${_name}_blocked`;
                            _stopLoop = true;
                            break;
                        }

                        // Texto visible al usuario
                        const _diagCount = pendingRunAction.diagnosis?.length || 0;
                        const _fixCount = _isMulti
                            ? pendingRunAction.runs.reduce(
                                (count, run) => count + (run.proposedFixes?.length || 0), 0
                            )
                            : (pendingRunAction.proposedFixes?.length || 0);
                        const _details = [];
                        if (_diagCount > 0) _details.push(`${_diagCount} error(es) con archivo:línea`);
                        if (_fixCount > 0) _details.push(`${_fixCount} cambio(s) precalculado(s)`);
                        if (_isMulti) _details.push(`${pendingRunAction.totalRuns} runs secuenciales`);
                        const _modeLabel = pendingRunAction.mode === 'create'
                            ? 'Modo: crear proyecto'
                            : pendingRunAction.mode === 'syntax'
                                ? 'Modo: solo sintaxis (no se modificarán archivos)'
                                : 'Modo: editar proyecto activo';
                        response = `▶️ Voy a lanzar ${_isMulti ? 'una fase' : 'un run'} para: **${pendingRunAction.task.substring(0, 180)}**\n\n` +
                            _modeLabel +
                            (_details.length > 0 ? `\n\n${_details.join(' · ')}` : '') +
                            (_isMulti
                                ? '\n\nLos runs se ejecutarán en segundo plano. No reportaré éxito/error hasta que termine toda la fase.'
                                : '\n\nEl run se ejecutará en segundo plano. Verás el progreso en el panel.');
                        source = _name;
                        _stopLoop = true;
                        break;
                    }

                    // Otras tools → ejecutar y devolver al LLM
                    let _toolResult = { ok: false, error: 'tool_not_available' };
                    try {
                        _toolResult = await chatToolRunner.execute(_name, _args);
                    } catch (_tex) {
                        _toolResult = { ok: false, error: _tex.message };
                    }
                    // Recolectar imágenes generadas para adjuntarlas al mensaje.
                    const _imgPath = _toolResult?.data?.path || _toolResult?.path || null;
                    if (_toolResult?.ok && _imgPath && /\.(png|jpe?g|webp|gif|avif)$/i.test(String(_imgPath))) {
                        if (!generatedImages.some(g => g.path === _imgPath)) {
                            generatedImages.push({
                                path: String(_imgPath),
                                prompt: String(_args?.prompt || '').slice(0, 200) || null,
                                source: _toolResult?.data?.source || _name,
                            });
                        }
                    }
                    try {

                        systemCore.dispatchEvent('chat_thinking_step', {
                            sessionId,
                            step: 'tool',
                            status: _toolResult?.ok ? 'ok' : 'error',
                            label: `Tool ${_name}: ${_toolResult?.ok ? 'OK' : String(_toolResult?.error || 'error').substring(0, 100)}`,
                        });
                    } catch (_) {}
                    _iterMessages.push({
                        role: 'tool',
                        tool_call_id: _call.id || `call_${_it}_${_name}`,
                        content: JSON.stringify(_toolResult).substring(0, 4000),
                    });
                }

                if (_planRetry) continue;
                if (_stopLoop) break;

                // Si llegamos aquí sin stopLoop, continuar el loop
                // (el LLM verá los tool results y decidirá siguiente paso)
            }

            // FIX-CLOSE-LOOP: antes de rendirnos, forzar UNA última respuesta
            // SIN herramientas, usando el contexto/tools ya recolectados.
            if (!response && !pendingRunAction) {
                try {
                    _iterMessages.push({
                        role: 'user',
                        content:
                            '[SISTEMA] Ya ejecutaste suficientes verificaciones. ' +
                            'NO llames más herramientas. Responde AHORA en texto plano ' +
                            'con el análisis/diagnóstico solicitado, citando los datos que obtuviste. ' +
                            'Si algo no lo pudiste verificar, dilo con claridad y no lo inventes.',
                    });
                    const _close = await llmBridge.call({
                        role: 'chat',
                        system,
                        messages: _iterMessages,
                        tools: null,
                        temperature: tuning('llm.temperatureChat', 0.7),
                        maxTokens: tuning('persona.chatMaxTokens', 50000),
                        timeoutMs: tuning('llm.timeoutMs', 90000),
                    });
                    this.metrics.llmCalls++;
                    const _closeText = (_close && _close.ok && String(_close.text || '').trim()) || '';
                    if (_closeText) {
                        if (_close?.finishReason === 'length') {
                            this.metrics.llmTruncated++;
                            response = '⚠️ Mi respuesta de cierre quedó truncada por límite de tokens. Pídeme continuar y la completo.';
                            source = 'llm_truncated';
                        } else {
                            response = _closeText;
                            source = 'llm_forced_close';
                        }
                    }
                } catch (_closeErr) {
                    this._safeLog('warn', `cierre forzado falló: ${_closeErr.message}`);
                }
            }

            if (!response && !pendingRunAction) {
                source = 'max_iterations';
                // FIX-FALLBACK-COHERENTE: no prometer un comando "verifica" inexistente.
                response =
                    'Hice varias verificaciones internas pero no logré cerrar una respuesta. ' +
                    'Puedes pedirme algo más concreto (por ejemplo: "¿cuántos errores de compilación hay?") ' +
                    'y lo resuelvo con los datos que ya tengo.';
                this._safeLog('warn',
                    `reply vacío tras cierre forzado (format=${_lastToolCallMeta.format}, ` +
                    `partial=${_lastToolCallMeta.partial}, provider=${_lastToolCallMeta.provider || '?'}, ` +
                    `toolOnlyIterations=${_toolOnlyIterations})`
                );
            }

            try { systemCore.dispatchEvent('chat_thinking_step', { sessionId, step: 'llm', status: 'ok', label: pendingRunAction ? 'Run propuesto' : 'Respuesta lista' }); } catch (_) {}
        } catch (err) {
            this.metrics.llmFailures++;
            source = 'fallback_exception';
            this._safeLog('warn', `reply tool-calling throw: ${err.message}`);
            response = this._fallbackReply(message, err.message);
        }

        this._appendHistory(sessionId, 'user', message);
        // FIX-HISTORY: no contaminar el contexto con fallbacks de sistema.
        if (source !== 'max_iterations' && source !== 'fallback' &&
            source !== 'fallback_empty' && source !== 'fallback_exception') {
            this._appendHistory(sessionId, 'assistant', response);
        }

        // Persistencia opcional (fire-and-forget) cada N mensajes
        this._maybeEmitPersist(sessionId, 'assistant', response);

        try { systemCore.dispatchEvent('chat_thinking_end', { sessionId }); } catch (_) {}
        return { ok: true, text: response, source, pendingRunAction, generatedImages };

    }

    async aboutProject({ message, sessionId, projectContext }) {
        this.metrics.projectSummaries++;
        if (!projectContext) {
            return {
                ok: true,
                text: 'No hay proyecto activo. ¿Quieres que te liste los que tienes?',
                source: 'no_context',
            };
        }

        // FIX-ABOUT-VERIFY-1: si la pregunta es de estado, ejecutar verify ANTES
        // (defensa: aunque el orquestador rutee mal, el LLM tendrá datos reales)
        let _aboutVerify = null;
        try {
            const _needsVerifyAbout = /\b(compil[ae]|compilaci[oó]n|build|arranc[ae]|funciona|error(es)?|fall[aoó]|fall[oó]|roto|estado.*proyecto)\b/i.test(message);
            if (_needsVerifyAbout) {
                const { chatToolRunner: _runnerAbout } = await import('./ChatToolRunner.js');
                _aboutVerify = await _runnerAbout.execute('verify_project_now', {});
                this._safeLog('info',
                    'FIX-ABOUT-VERIFY-1: ejecutado (errors=' + ((_aboutVerify && _aboutVerify.errorsCount) || 0) +
                    ', tscOk=' + (_aboutVerify && _aboutVerify.tscOk) + ')'
                );
            }
        } catch (_avErr) {
            this._safeLog('warn', 'FIX-ABOUT-VERIFY-1: ' + _avErr.message);
        }

        const { projectContextLoader } = await import('../coding/ProjectContextLoader.js');
        let contextBlock = projectContextLoader.formatContextBlock(projectContext, {
            mode: 'query',
            maxLength: 3000,
        });

        // FIX-ABOUT-VERIFY-2: prepend resultado con marker [SISTEMA — VERIFICACIÓN]
        if (_aboutVerify) {
            try {
                const _trimmed = {
                    ok: _aboutVerify.ok,
                    tscOk: _aboutVerify.tscOk,
                    configsOk: _aboutVerify.configsOk,
                    buildOk: _aboutVerify.buildOk,
                    errorsCount: _aboutVerify.errorsCount,
                    note: String(_aboutVerify.note || '').substring(0, 800),
                    errors: (_aboutVerify.errors || []).slice(0, 10).map(e => ({
                        type: e.type,
                        file: e.file,
                        line: e.line,
                        column: e.column,
                        code: e.code,
                        message: String(e.message || '').substring(0, 300),
                    })),
                    projectSnapshot: {
                        hasGlobalsCss: _aboutVerify.projectSnapshot?.hasGlobalsCss,
                        globalsCssLocation: _aboutVerify.projectSnapshot?.globalsCssLocation,
                        hasTsconfig: _aboutVerify.projectSnapshot?.hasTsconfig,
                        hasAtAlias: _aboutVerify.projectSnapshot?.hasAtAlias,
                        hasBaseUrl: _aboutVerify.projectSnapshot?.hasBaseUrl,
                        fileCount: _aboutVerify.projectSnapshot?.fileCount,
                        files: (_aboutVerify.projectSnapshot?.files || []).slice(0, 40)
                            .map(file => String(file).substring(0, 250)),
                    },
                    errorFilePaths: Object.keys(_aboutVerify.errorFiles || {}).slice(0, 4)
                        .map(file => file.substring(0, 300)),
                };
                const _vStrK2 = JSON.stringify(_trimmed, null, 2);
                contextBlock =
                    '[SISTEMA — VERIFICACIÓN]\n' +
                    'El sistema ejecutó verify_project_now() ANTES de esta respuesta.\n' +
                    'Resultado REAL:\n```json\n' + _vStrK2 + '\n```\n\n' +
                    'INSTRUCCIONES:\n' +
                    '- Si tscOk=false: di "NO se pudo verificar compilación" y explica el error.\n' +
                    '- Si errorsCount>0: lista los errores con archivo:línea.\n' +
                    '- Si errorsCount=0 y tscOk=true: di "SÍ compila".\n\n' +
                    contextBlock;
            } catch (_) {}
        }

        // FIX-A2: aboutProject tambien ve runtime verification del ultimo run
        try {
            const { editVerifier: _evA2 } = await import('../coding/EditVerifier.js');
            const { projectMemory: _pmA2 } = await import('../coding/ProjectMemory.js');
            const _pidA2 = (projectContext && projectContext.projectId) ? projectContext.projectId : null;
            const _recentA2 = (_pmA2.getRecentRuns(3) || []).filter(function(r) { return !_pidA2 || !r.projectId || r.projectId === _pidA2; });
            const _lastA2 = _recentA2[0];
            if (_lastA2 && _lastA2.id) {
                const _vA2 = _evA2.getVerification(_lastA2.id);
                if (_vA2) {
                    const _blk2 = ['═══════════ ESTADO DEL ULTIMO RUN ═══════════',
                        'Run: ' + _lastA2.id + ' · status=' + (_lastA2.status || '?') + ' · ok=' + (_vA2.ok ? 'true' : 'false')];
                    const _errs2 = Array.isArray(_vA2.errors) ? _vA2.errors : [];
                    if (_errs2.length === 0) {
                        _blk2.push('0 errores runtime registrados.');
                    } else {
                        _blk2.push(_errs2.length + ' error(es) runtime:');
                        for (const _e2 of _errs2.slice(0, 5)) {
                            _blk2.push('  - [' + (_e2.type || '?') + '] ' + String(_e2.message || '').substring(0, 400));
                            if (_e2.stderr) _blk2.push('    stderr: ' + String(_e2.stderr).substring(0, 1200).replace(/\n/g, ' | '));
                            if (_e2.url) _blk2.push('    url: ' + _e2.url);
                        }
                    }
                    _blk2.push('');
                    contextBlock = _blk2.join('\n') + '\n\n' + contextBlock;
                }
            }
        } catch (_) {}
        const system = this._buildSystem({
            mode: 'about_project',
            projectContext,
        });

        const userPrompt = `${contextBlock}

═══════════ PREGUNTA DEL USUARIO ═══════════
${message}

Responde de forma concisa y concreta. Si te pregunta por el stack,
la estructura, las features o el estado, responde con datos reales
del contexto de arriba. Si te pregunta algo que NO está en el contexto,
dilo explícitamente en lugar de inventar.`;

        let response = null;
        let source = 'llm_contextual';
        try {
            const r = await llmBridge.call({
                role: 'chat',
                system,
                messages: [{ role: 'user', content: userPrompt }],
                temperature: 0.3,
                maxTokens: 1500,
                timeoutMs: tuning('llm.timeoutMs', 90000),
            });
            this.metrics.llmCalls++;

            if (r && r.ok && r.text) {
                response = r.text.trim();
            } else {
                this.metrics.llmFailures++;
                source = 'fallback_contextual';
                response = this._fallbackAboutProject(projectContext, r?.error || 'sin respuesta');
            }
        } catch (err) {
            this.metrics.llmFailures++;
            source = 'fallback_exception';
            response = this._fallbackAboutProject(projectContext, err.message);
        }

        const sid = sessionId || 'default';
        this._appendHistory(sid, 'user', message);
        this._appendHistory(sid, 'assistant', response);
        this._maybeEmitPersist(sid, 'assistant', response);

        return { ok: true, text: response, source };
    }

    async listProjects({ sessionId, projects = [], activeId = null }) {
        this.metrics.projectLists++;

        if (!Array.isArray(projects) || projects.length === 0) {
            const text = 'No tienes proyectos todavía. ¿Quieres que cree uno?';
            this._appendHistory(sessionId, 'user', '[list projects]');
            this._appendHistory(sessionId, 'assistant', text);
            return { ok: true, text, source: 'deterministic' };
        }

        const { projectManifest } = await import('../coding/ProjectManifest.js');

        const lines = [];
        lines.push(`Tienes **${projects.length}** proyecto${projects.length === 1 ? '' : 's'}:`);
        lines.push('');

        for (const p of projects) {
            const isActive = p.id === activeId;
            const marker = isActive ? ' ← activo' : '';
            const manifest = projectManifest.load(p.id, p.path);
            const summary = manifest
                ? this._projectOneLiner(manifest)
                : '(sin manifest — proyecto vacío o antiguo)';
            lines.push(`· **${p.name}** (${p.id})${marker}`);
            lines.push(`  ${summary}`);
        }

        const text = lines.join('\n');
        this._appendHistory(sessionId, 'user', '[list projects]');
        this._appendHistory(sessionId, 'assistant', text);

        return { ok: true, text, source: 'deterministic' };
    }

    async greeting({ sessionId, projectContext = null, allProjectsCount = 0 }) {
        this.metrics.greetings++;

        let text = 'Hola. Soy Aether.';

        if (projectContext && projectContext.manifest) {
            const m = projectContext.manifest;
            const stack = projectContext.stack?.framework || projectContext.stack?.language || 'stack desconocido';
            const features = (m.features || []).length;
            text = `Hola. Soy Aether. Estás en el proyecto **${m.projectId}** (${stack}${features > 0 ? `, ${features} features` : ''}). ¿Qué hacemos?`;
        } else if (allProjectsCount > 0) {
            text = `Hola. Soy Aether. Tienes ${allProjectsCount} proyecto${allProjectsCount === 1 ? '' : 's'} en tu workspace. ¿Retomamos alguno o empezamos algo nuevo?`;
        } else {
            text = 'Hola. Soy Aether. No tienes proyectos todavía. ¿Qué quieres construir?';
        }

        this._appendHistory(sessionId, 'assistant', text);
        return { ok: true, text, source: 'deterministic' };
    }

    // ═══════════════════════════════════════════════════════════
    // HISTORIAL — HIDRATACIÓN CORRECTA (V1.2)
    // ═══════════════════════════════════════════════════════════

    /**
     * V1.2: hidratación encapsulada y correcta.
     *
     * Este es el ÚNICO punto que `server.js` debe llamar antes del
     * primer `reply()` de cada sesión. Flujo:
     *
     *   1. Si `isHydrated(sessionId)` → no-op, return.
     *   2. Llama a `loader()` (async, devuelve `[{role, content, at}]`).
     *   3. Hidrata con `_hydrateFromArray()`.
     *   4. Marca `markHydrated(sessionId)`.
     *
     * Esto evita el bug V1.1 donde `appendExternalHistory()` se
     * llamaba ciegamente en cada request y duplicaba el historial.
     *
     * @param {string} sessionId
     * @param {Function} loader — async () => [{ role, content, at }]
     * @returns {Promise<{ hydrated: boolean, count: number, reason?: string }>}
     */
    async ensureHistory(sessionId, loader) {
        if (!sessionId) return { hydrated: false, count: 0, reason: 'no_session' };

        if (this.isHydrated(sessionId)) {
            this.metrics.hydrationSkips++;
            return { hydrated: true, count: 0, reason: 'already_hydrated' };
        }

        if (typeof loader !== 'function') {
            return { hydrated: false, count: 0, reason: 'no_loader' };
        }

        let messages;
        try {
            messages = await loader();
        } catch (err) {
            this._safeLog('warn',
                `ensureHistory loader threw for ${sessionId}: ${err.message}`
            );
            return { hydrated: false, count: 0, reason: `loader_error: ${err.message}` };
        }

        if (!Array.isArray(messages) || messages.length === 0) {
            // Sesión nueva: marcar como hidratada igual, para no
            // reintentar en cada request.
            this.markHydrated(sessionId);
            return { hydrated: true, count: 0, reason: 'no_messages' };
        }

        const count = this._hydrateFromArray(sessionId, messages);
        this.markHydrated(sessionId);
        this.metrics.hydrations++;
        this._safeLog('info',
            `ensureHistory ${sessionId}: hidratados ${count} mensaje(s)`
        );

        return { hydrated: true, count };
    }

    /**
     * V1.1 compat: hidrata UN mensaje. Sigue disponible para callers
     * que hidratan por partes, pero `ensureHistory()` es el flujo
     * recomendado.
     *
     * @deprecated usar `ensureHistory()` salvo casos muy específicos.
     */
    appendExternalHistory(sessionId, role, content, at = null) {
        if (!sessionId || !role || !content) return false;
        if (role !== 'user' && role !== 'assistant') {
            this._safeLog('warn',
                `appendExternalHistory rechazó role="${role}": el historial solo admite user/assistant.`
            );
            return false;
        }

        const history = this._historyFor(sessionId);
        history.push({
            role,
            content: String(content).substring(0, MAX_MESSAGE_CHARS),
            at: typeof at === 'number' ? at : Date.now(),
        });
        this._trimHistory(sessionId);
        this.metrics.hydrations++;
        return true;
    }

    _hydrateFromArray(sessionId, messages) {
        const history = this._historyFor(sessionId);
        const max = this._maxHistory();
        let count = 0;

        // BUG18: el historial conversacional es SOLO user/assistant. Los
        // mensajes system NO se descartan en silencio: se loguean para poder
        // detectar inyecciones incorrectas en el futuro.
        const systemCount = Array.isArray(messages)
            ? messages.filter(m => m && m.role === 'system').length
            : 0;
        if (systemCount > 0) {
            this._safeLog('warn',
                `_hydrateFromArray: ignorados ${systemCount} mensaje(s) system ` +
                '(los hechos persistidos se inyectan en reply(), no en el historial).'
            );
        }

        // Tomar solo los últimos `max` mensajes user/assistant
        const filtered = (messages || [])
            .filter(m => m && (m.role === 'user' || m.role === 'assistant') && m.content)
            .slice(-max);

        for (const m of filtered) {
            history.push({
                role: m.role,
                content: String(m.content).substring(0, MAX_MESSAGE_CHARS),
                at: typeof m.at === 'number' ? m.at
                    : typeof m.createdAt === 'number' ? m.createdAt
                    : Date.now(),
            });
            count++;
        }

        this._trimHistory(sessionId);
        return count;
    }

    _trimHistory(sessionId) {
        const history = this._historyFor(sessionId);
        const max = this._maxHistory();
        if (history.length > max) {
            history.splice(0, history.length - max);
        }
    }

    /**
     * V1.2: copia defensiva del historial. El caller NO puede mutar
     * el array interno.
     */
    getHistory(sessionId) {
        return this._historyFor(sessionId).map(m => ({ ...m }));
    }

    replaceLatestAssistantReply(sessionId, original, replacement) {
        const history = this._historyFor(sessionId);
        const last = history.at(-1);
        if (last?.role !== 'assistant' || last.content !== String(original).substring(0, MAX_MESSAGE_CHARS)) {
            return false;
        }
        last.content = String(replacement).substring(0, MAX_MESSAGE_CHARS);
        return true;
    }

    /**
     * V1.1: historial con metadata enriquecida.
     * V1.2: incluye `isOld` (true si > 24h).
     */
    getHistoryWithMeta(sessionId) {
        const arr = this._historyFor(sessionId);
        const now = Date.now();
        return arr.map(m => {
            const ageSec = m.at ? Math.round((now - m.at) / 1000) : null;
            return {
                role: m.role,
                content: m.content,
                at: m.at,
                ageSec,
                isOld: typeof m.at === 'number'
                    ? (now - m.at) > OLD_MESSAGE_THRESHOLD_MS
                    : false,
            };
        });
    }

    isHydrated(sessionId) {
        if (!sessionId) return false;
        const meta = this._metaBySession.get(sessionId);
        if (!meta) return false;
        return meta.hydrated === true;
    }

    markHydrated(sessionId) {
        if (!sessionId) return;
        const meta = this._metaBySession.get(sessionId) || {};
        meta.hydrated = true;
        meta.markedAt = Date.now();
        this._metaBySession.set(sessionId, meta);
    }

    clearHistory(sessionId) {
        this._historyBySession.delete(sessionId);
        this._metaBySession.delete(sessionId);
    }

    /**
     * V1.2: limpia una sola sesión sin tocar las demás.
     * Alias semántico de `clearHistory()` pero con nombre más claro
     * para el caller (endpoint /api/sessions/:id/clear).
     */
    resetSession(sessionId) {
        this.clearHistory(sessionId);
    }

    // ═══════════════════════════════════════════════════════════
    // SYSTEM PROMPT
    // ═══════════════════════════════════════════════════════════

    _buildSystem({ mode, projectContext = null, allProjects = null, runConfirmation = false }) {
        const parts = [IDENTITY_CORE];

        if (Array.isArray(allProjects) && allProjects.length > 0) {
            parts.push('');
            parts.push('═══════════ TUS PROYECTOS ═══════════');
            for (const p of allProjects) {
                const marker = p.isActive ? ' ← ACTIVO' : '';
                const oneLiner = p.oneLiner || '(sin detalles)';
                parts.push(`· ${p.name} (${p.id})${marker} — ${oneLiner}`);
            }
        }

        if (projectContext) {
            parts.push('');
            parts.push('═══════════ PROYECTO ACTIVO ═══════════');

            const m = projectContext.manifest;
            if (m) {
                parts.push(`Nombre: ${m.projectId}`);
                if (m.userTask) {
                    parts.push(`Task original: ${m.userTask.substring(0, 300)}`);
                }
                if (m.detectedDomain && m.detectedDomain !== 'unknown') {
                    parts.push(`Domain: ${m.detectedDomain}`);
                }
            }

            if (projectContext.stack) {
                const bits = [];
                if (projectContext.stack.framework) bits.push(`framework=${projectContext.stack.framework}`);
                if (projectContext.stack.language) bits.push(`language=${projectContext.stack.language}`);
                if (projectContext.stack.db) bits.push(`db=${projectContext.stack.db}`);
                if (projectContext.stack.styling) bits.push(`styling=${projectContext.stack.styling}`);
                if (bits.length > 0) {
                    parts.push(`Stack: ${bits.join(' · ')}`);
                }
            }

            if (m && Array.isArray(m.features) && m.features.length > 0) {
                parts.push('');
                parts.push(`Features implementadas (${m.features.length}):`);
                for (const f of m.features.slice(0, 15)) {
                    parts.push(`· ${f.name} (${f.id})`);
                }
                if (m.features.length > 15) {
                    parts.push(`… y ${m.features.length - 15} más`);
                }
            }

            if (projectContext.files && projectContext.files.length > 0) {
                parts.push('');
                parts.push(`Archivos indexados: ${projectContext.files.length}`);
            }

            if (projectContext.recentFilesCount > 0) {
                parts.push(`Modificados en la última hora: ${projectContext.recentFilesCount}`);
            }

            if (m && Array.isArray(m.notes) && m.notes.length > 0) {
                parts.push('');
                parts.push('Notas del proyecto:');
                for (const n of m.notes.slice(-5)) {
                    parts.push(`· ${n}`);
                }
            }
        }

        parts.push('');
        parts.push('═══════════ REGLAS DEL MODO ACTUAL ═══════════');

        if (mode === 'chat') {
            parts.push('Modo: CHAT libre.');
            parts.push('- Responde a la pregunta o comentario del usuario.');
            parts.push('- Decide por el verbo del usuario:');
            parts.push('  · EDICIÓN DE PROYECTO EXISTENTE (añade, cambia, edita, arregla, elimina, refactoriza,');
            parts.push('    implementa, ejecuta comandos): usa las herramientas disponibles directamente, sin lanzar runs.');
            parts.push('    - Lee primero con read_file/list_dir/search_code para trabajar sobre contenido real.');
            parts.push('    - Usa write_file para archivos nuevos o reemplazos completos (overwrite:true).');
            parts.push('    - Usa edit_file_by_range para cambios puntuales con líneas verificadas.');
            parts.push('    - Usa delete_file/delete_path para eliminar; run_shell solo si está habilitado.');
            parts.push('    - NO llames a run_work_plan ni propose_fix_run para editar un proyecto existente.');
            parts.push('  · CREACIÓN DE PROYECTO NUEVO (no hay proyecto activo o pide "proyecto nuevo"):');
            parts.push('    ahí sí usa run_work_plan/propose_fix_run para que el orquestador lance el run.');
            parts.push('  · PROPUESTA (propón, diseña, cómo harías, planifica): presenta');
            parts.push('    el plan en texto sin llamar tools de acción.');
            parts.push('  · Si es ambiguo, ejecuta solo si hay proyecto activo y un plan concreto;');
            parts.push('    de lo contrario pregunta por el dato que falte.');
            parts.push('- Si el usuario pide SÓLO comprobar sintaxis ("solo pruebas de sintaxis",');
            parts.push('  "verifica la sintaxis", "que compile sin tocar nada", "no modifiques archivos"):');
            parts.push('  llama a run_work_plan con mode:"syntax" y');
            parts.push('  steps:[{kind:"verify",what:"syntax"}]. El modo syntax verifica sintaxis:');
            parts.push('  NO uses propose_fix_run, verify_project_now, tests, builds, shell ni auto-fix.');
            parts.push('  EXCEPCIÓN: si el usuario pide generar una imagen, NO llames a run_work_plan ni');
            parts.push('  propose_fix_run. Llama DIRECTAMENTE a generate_image con');
            parts.push('  el prompt y destPath; luego confirma en texto la ruta guardada.');
            parts.push('- Si el usuario adjuntó imágenes, ya están guardadas en el proyecto;');
            parts.push('  sus rutas están en [SISTEMA — ADJUNTOS]. Míralas para entender qué contienen.');
            parts.push('  Para incorporarlas en una ruta concreta del proyecto (por ejemplo un hero),');
            parts.push('  llama a save_chat_image con source y dest.');
            parts.push('- Cuando el usuario confirme un plan sobre un proyecto EXISTENTE, materializa los');
            parts.push('  pasos con herramientas directas (write_file/edit_file_by_range/run_shell).');
            parts.push('  run_work_plan queda reservado para crear un proyecto nuevo o para Modo Trabajo explícito.');
            parts.push('- Para analizar una imagen local del proyecto, usa view_image con su ruta.');
            parts.push('- Para reemplazar tokens hex o clases Tailwind, usa edit_file_by_range con fromLine/toLine verificados;');
            parts.push('  no uses edit_file con old si no tienes el fragmento exacto.');
            parts.push('- Para reescribir un archivo existente, léelo primero y usa write_file con');
            parts.push('  overwrite:true y el contenido completo.');
            parts.push('- Si el usuario pregunta por sus proyectos o el activo, responde con');
            parts.push('  datos reales del contexto. Si algo no está, dilo.');
            parts.push('- Sé breve para preguntas simples (2-5 frases).');
            parts.push('- Para análisis/diagnóstico del proyecto puedes extenderme (listas,');
            parts.push('  secciones, archivos:línea) pero sin relleno. Prioriza DATOS REALES.');
            parts.push('- Si necesitas consultar el proyecto, usa las herramientas read-only.');
            parts.push('  Cuando tengas lo necesario, RESPONDE EN TEXTO; no encadenes tools');
            parts.push('  indefinidamente. Puedes agotar las iteraciones configuradas.');
            parts.push('- Si el usuario pide opciones de optimización, rendimiento o cómo optimizar:');
            parts.push('  llama SIEMPRE a optimization_options y presenta id, evidencia e impacto; no apliques cambios.');
            parts.push('- Si el usuario selecciona IDs para aplicar, llama a apply_optimizations con esos IDs.');
            parts.push('  Resume los cambios preparados y pide verificar el resultado.');
            if (runConfirmation) {
                parts.push('');
                parts.push('═══════════ CONFIRMACIÓN DE PLAN ═══════════');
                parts.push('El usuario confirma el plan concreto descrito en el historial.');
                parts.push('Si modifica un proyecto existente, lee los archivos necesarios y aplica el plan');
                parts.push('con las herramientas directas; no llames a run_work_plan ni inventes pasos.');
                parts.push('Usa run_work_plan solo si el plan confirmado crea un proyecto nuevo o pertenece');
                parts.push('explícitamente al Modo Trabajo. Si no hay plan previo, responde normal.');
            }
        } else if (mode === 'about_project') {
            parts.push('Modo: EXPLICAR UN PROYECTO.');
            parts.push('- El usuario pregunta sobre el proyecto activo.');
            parts.push('- Responde SOLO con datos del contexto. No inventes.');
            parts.push('- Si falta información, dilo explícitamente: "No veo X en el manifest"');
            parts.push('  o "El contexto solo incluye Y".');
            parts.push('- Usa listas para enumerar modelos, features o archivos.');
            parts.push('- Máximo 15 líneas. Si necesitas más, ofrece profundizar.');
        }

        return parts.join('\n');
    }

    // ═══════════════════════════════════════════════════════════
    // HISTORIAL INTERNO
    // ═══════════════════════════════════════════════════════════

    _collectReadState(messages) {
        const toolResults = messages
            .filter(m => m.role === 'tool')
            .map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')))
            .join('\n');
        const reads = [];
        for (const m of toolResults.matchAll(/"(?:path|rel)"\s*:\s*"([^"]+)"/g)) reads.push(m[1]);
        if (reads.length === 0) return null;
        const unique = [...new Set(reads)].slice(0, 20);
        return 'Archivos leídos en este turno (no generalices a líneas no vistas):\n' +
            unique.map(p => `- ${p}`).join('\n') +
            '\nSi citas una línea, incluye su rango exacto visto. Si no la viste, di "no la tengo en contexto".';
    }

    _historyFor(sessionId) {
        if (!this._historyBySession.has(sessionId)) {
            this._historyBySession.set(sessionId, []);
        }
        return this._historyBySession.get(sessionId);
    }

    _appendHistory(sessionId, role, content) {
        if (!sessionId || !content) return;
        const history = this._historyFor(sessionId);
        history.push({
            role,
            content: String(content).substring(0, MAX_MESSAGE_CHARS),
            at: Date.now(),
        });
        this._trimHistory(sessionId);
    }

    /**
     * V1.2: emite un evento para que ChatSessionManager persista el
     * mensaje si el caller no lo ha hecho ya. Fire-and-forget.
     *
     * El caller (server.js) normalmente YA persiste el mensaje con
     * `chatSessionManager.appendMessage()`. Esto es un safety net
     * para casos donde el caller olvida persistir.
     */
    _maybeEmitPersist(sessionId, role, content) {
        const everyN = this._persistEveryN();
        const history = this._historyFor(sessionId);
        if (history.length % everyN !== 0) return;
        try {
            systemCore.dispatchEvent('chat_message_saved', {
                sessionId,
                messageId: `persona_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
                role,
                preview: String(content).substring(0, 100),
                metadata: { source: 'persona_auto_persist' },
                screenshots: [],
            });
            this.metrics.persistEmissions++;
        } catch (_) {}
    }

    // ═══════════════════════════════════════════════════════════
    // FALLBACKS
    // ═══════════════════════════════════════════════════════════

    _fallbackReply(message, error) {
        try {
            if (llmBridge && typeof llmBridge.isConfigured === 'function' && !llmBridge.isConfigured()) {
                return 'El LLM no está configurado. Define LLM_PROVIDER y LLM_API_KEY ' +
                       'en tu .env y reinicia el servidor.';
            }
        } catch (_) {}

        const msg = String(message || '').toLowerCase().trim();
        if (/^(hola|hey|hi|buenas|qué tal|que tal|qué pasa|qué haces)/.test(msg)) {
            return 'Hola. Aquí estoy. ¿En qué trabajamos?';
        }
        if (/^(gracias|thanks|muchas gracias)/.test(msg)) {
            return 'De nada.';
        }
        if (/^(adios|adiós|hasta luego|chao|bye)/.test(msg)) {
            return 'Hasta luego.';
        }
        return `No pude procesar tu mensaje en este momento (${error}). ` +
               `¿Puedes intentarlo de nuevo en unos segundos?`;
    }

    _fallbackAboutProject(projectContext, error) {
        if (!projectContext) return 'No tengo contexto del proyecto ahora mismo.';
        const m = projectContext.manifest;
        const lines = [];
        if (m) {
            lines.push(`Proyecto **${m.projectId}**.`);
            if (m.userTask) lines.push(`Task: ${m.userTask.substring(0, 150)}`);
        }
        if (projectContext.stack) {
            const bits = [];
            if (projectContext.stack.framework) bits.push(projectContext.stack.framework);
            if (projectContext.stack.language) bits.push(projectContext.stack.language);
            if (projectContext.stack.db) bits.push(projectContext.stack.db);
            if (bits.length > 0) lines.push(`Stack: ${bits.join(' + ')}`);
        }
        if (m && m.features) {
            lines.push(`Features: ${m.features.length}`);
        }
        lines.push(`Archivos: ${(projectContext.files || []).length}`);
        lines.push(`(Respuesta generada sin LLM por error: ${error})`);
        return lines.join('\n');
    }

    _projectOneLiner(manifest) {
        // FIX-MEDIO-3: delegar a projectManifest.oneLiner (fuente única de verdad)
        try {
            if (projectManifest && typeof projectManifest.oneLiner === 'function') {
                return projectManifest.oneLiner(manifest);
            }
        } catch (_) {}
        // fallback (por si projectManifest no está importado)
        const stack = manifest.stack?.framework || manifest.stack?.language || 'stack desconocido';
        const features = (manifest.features || []).length;
        const lastRun = manifest.lastRunAt
            ? new Date(manifest.lastRunAt).toISOString().split('T')[0]
            : 'nunca';
        return `${stack} · ${features} features · último run ${lastRun}`;
    }

    // ═══════════════════════════════════════════════════════════
    // CONTRATO DE MÓDULO
    // ═══════════════════════════════════════════════════════════

    getState() {
        return {
            initialized: this._initialized,
            activeSessions: this._historyBySession.size,
            hydratedSessions: [...this._metaBySession.entries()]
                .filter(([, m]) => m.hydrated).length,
            maxHistoryPerSession: this._maxHistory(),
            persistEveryN: this._persistEveryN(),
            metrics: { ...this.metrics },
        };
    }

    update() { return this.getState(); }
    updateSlow() {}

    reset() {
        this._historyBySession.clear();
        this._metaBySession.clear();
        this.metrics = {
            replies: 0,
            projectSummaries: 0,
            projectLists: 0,
            greetings: 0,
            llmCalls: 0,
            llmFailures: 0,
            llmTruncated: 0,
            hydrations: 0,
            hydrationSkips: 0,
            persistEmissions: 0,
            planCorrections: 0,
            executionNudges: 0,
        };
    }

    exportData() { return this.getState(); }
    importData() { return true; }
    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {
        this._historyBySession.clear();
        this._metaBySession.clear();
    }
}

export const aetherPersona = new AetherPersona();

export const __testing = {
    IDENTITY_CORE,
    MAX_MESSAGE_CHARS,
    OLD_MESSAGE_THRESHOLD_MS,
    DEFAULT_MAX_HISTORY,
};
