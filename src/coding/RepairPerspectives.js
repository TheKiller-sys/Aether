// Escalera de perspectivas para auto-fix. Módulo puro sin imports internos.

export const PERSPECTIVE_LEVELS = Object.freeze([
    { level: 0, id: 'direct', label: 'Fix directo' },
    { level: 1, id: 'read_full', label: 'Releer archivo completo + configuración' },
    { level: 2, id: 'hypothesis', label: 'Cambio de hipótesis (causa alternativa)' },
    { level: 3, id: 'tool_switch', label: 'Cambio de herramienta de verificación' },
    { level: 4, id: 'rewrite_file', label: 'Reescritura completa del archivo' },
    { level: 5, id: 'isolate', label: 'Aislar y explicar' },
]);

export function signatureOfErrors(errors = []) {
    return (Array.isArray(errors) ? errors : [])
        .map(e => [
            e.type || '',
            e.file || '',
            e.line || '',
            e.code || '',
            String(e.message || '').substring(0, 120),
        ].join('|'))
        .sort()
        .join('||');
}

const ERROR_HINTS = {
    TS2307: [
        'El archivo EXISTE pero tsconfig.json no declara compilerOptions.paths (p. ej. "@/*").',
        'El archivo EXISTE con otro case (SocialLinks vs sociallinks) — Windows no distingue, Linux sí.',
        'El archivo NO existe donde el import lo busca (ruta relativa mal calculada).',
        'El archivo existe pero no exporta con ese nombre (default vs named).',
        'package.json no tiene la dependencia importada.',
    ],
    TS2339: [
        'El tipo real es más estrecho de lo que asumes: lee la definición del tipo.',
        'El campo vive en otro nivel del objeto (data.items vs items).',
        'Falta una guarda (undefined posible) antes del acceso.',
    ],
    ENOENT: [
        'NO es un bug del proyecto: el binario no existe en PATH o el cwd es incorrecto.',
        'Revisa el nombre exacto del script en package.json antes de tocar código fuente.',
        'En Windows los binarios son shims .cmd: requieren shell.',
    ],
    MODULE_NOT_FOUND: [
        'Dependencia no instalada (node_modules incompleto) — no lo arregla editar código.',
        'El paquete está en devDependencies y se usa en runtime.',
    ],
    EADDRINUSE: [
        'El puerto está ocupado por otra instancia: el fix es liberar el puerto, no editar la app.',
    ],
};

export function hintsForErrors(errors = []) {
    const found = new Set();
    for (const e of Array.isArray(errors) ? errors : []) {
        const code = String(e.code || '');
        if (ERROR_HINTS[code]) found.add(code);
        const msg = String(e.message || '');
        for (const key of Object.keys(ERROR_HINTS)) {
            if (msg.includes(key)) found.add(key);
        }
    }
    return [...found].flatMap(code => ERROR_HINTS[code].map(hint => ({ code, hint })));
}

/**
 * Decide el siguiente nivel y si debe limpiarse el contador de errores repetidos.
 */
export function nextPerspective({ level = 0, history = [], maxLevel = 5 } = {}) {
    const hist = Array.isArray(history) ? history : [];
    const last = hist[hist.length - 1];
    const prev = hist[hist.length - 2];

    let next = level;

    if (!last) {
        next = 0;
    } else if (last.delta === 'worsened') {
        next = Math.max(2, level + 1);
    } else if (last.delta === 'same') {
        next = level + 1;
    } else if (last.delta === 'improved' || last.delta === 'changed') {
        next = Math.max(1, Math.min(level, 2));
    } else {
        next = level + 1;
    }

    if (prev && prev.delta === 'same' && next < 2) next = 2;

    next = Math.max(0, Math.min(next, maxLevel));
    const meta = PERSPECTIVE_LEVELS.find(p => p.level === next) || PERSPECTIVE_LEVELS[0];

    return {
        level: next,
        id: meta.id,
        label: meta.label,
        reason: last ? `delta=${last.delta} (nivel ${level} → ${next})` : 'primer intento',
        resetStreak: next >= 2,
        allowWrite: next >= 0,
        allowRewrite: next >= 4,
        readOnly: next === 3,
    };
}

export function buildPerspectiveBlock({ perspective, errors = [], history = [] } = {}) {
    if (!perspective) return '';
    const lines = [];
    lines.push('═══════════ PERSPECTIVA ACTUAL ═══════════');
    lines.push(`Nivel ${perspective.level}: ${perspective.label}. ${perspective.reason}`);
    lines.push('');

    if (perspective.level >= 1) {
        lines.push('REGLA: NO propongas el mismo enfoque que en intentos anteriores.');
        lines.push('Primero LEE; edita solo cuando tengas la causa raíz confirmada.');
        lines.push('');
    }

    if (perspective.level >= 2) {
        lines.push('⚠️ El MISMO error persiste. Tu modelo mental actual es incorrecto.');
        lines.push('Hipótesis alternativas por código de error:');
        const hints = hintsForErrors(errors);
        if (hints.length === 0) {
            lines.push('  · ¿La causa está en un archivo DISTINTO al que reporta el error?');
            lines.push('  · ¿Falta configuración (tsconfig / package.json) en lugar de código?');
        } else {
            for (const { code, hint } of hints.slice(0, 8)) {
                lines.push(`  · [${code}] ${hint}`);
            }
        }
        lines.push('');
    }

    if (perspective.readOnly) {
        lines.push('MODO DIAGNÓSTICO: prohibido proponer edits en este turno.');
        lines.push('Devuelve SOLO steps de lectura (read) que demuestren la causa raíz.');
        lines.push('Termina con task_done explicando qué archivo y qué línea es la causa.');
        lines.push('');
    }

    if (perspective.allowRewrite) {
        lines.push('ÚLTIMA OPCIÓN: puedes REESCRIBIR el archivo completo (write con contenido íntegro).');
        lines.push('Es preferible una reescritura correcta a un tercer parche incremental fallido.');
        lines.push('');
    }

    if (history.length > 0) {
        lines.push(`Intentos previos en este run: ${history.length}. No los repitas.`);
        lines.push('');
    }
    return lines.join('\n');
}

/** Steps de lectura deterministas (0 llamadas LLM) para el nivel L1+. */
export function choosePreReadSteps({ errors = [], perspective, maxReads = 5 } = {}) {
    if (!perspective || perspective.level < 1) return [];
    const steps = [];
    const seen = new Set();
    const push = p => {
        const rel = String(p || '').replace(/\\/g, '/');
        if (!rel || seen.has(rel)) return;
        seen.add(rel);
        steps.push({ kind: 'read', path: rel, limit: 400, reason: 'perspective_read' });
    };
    for (const e of errors || []) if (e.file) push(e.file);
    for (const cfg of ['tsconfig.json', 'package.json', 'next.config.js', 'vite.config.ts']) push(cfg);
    return steps.slice(0, maxReads);
}

export function buildFailureExplanation({
    lastError,
    errors = [],
    history = [],
    filesTouched = [],
    attempts = 0,
    projectRoot = null,
} = {}) {
    const sig = signatureOfErrors(errors);
    const perspectivesTried = [
        ...new Set((history || []).map(h => h.perspectiveLevel).filter(n => typeof n === 'number')),
    ];
    const codes = [...new Set((errors || []).map(e => e.code).filter(Boolean))];
    const isEnv = codes.some(c => ['ENOENT', 'EADDRINUSE', 'MODULE_NOT_FOUND'].includes(c));

    return {
        reason: lastError || 'sin_error_específico',
        errorCodes: codes,
        errorCount: (errors || []).length,
        lastSignature: sig || null,
        attempts,
        perspectivesTried,
        filesTouched: [...new Set(filesTouched || [])].slice(0, 20),
        rootCauseClass: isEnv ? 'environment' : 'code',
        suggestion: isEnv
            ? 'El fallo parece de ENTORNO (binario/puerto/dependencia), no del código. ' +
              'Revisa PATH, el script de package.json y node_modules antes de reintentar.'
            : 'El error persiste tras varias perspectivas. Revisa la causa raíz en el archivo ' +
              'indicado con el bloque de verificación completo adjunto.',
        nextSteps: isEnv
            ? ['Verificar binario en PATH', 'Reinstalar dependencias', 'Revisar script de start/build']
            : ['Revisar los archivos tocados', 'Ejecutar la verificación manualmente', 'Adjuntar el error completo'],
        projectRoot,
    };
}

export const __testing = { ERROR_HINTS, PERSPECTIVE_LEVELS };
