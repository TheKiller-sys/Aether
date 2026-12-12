const CUSTOM_TOOL_TARGETS = new Set([
    'read_file',
    'list_dir',
    'search_code',
    'find_symbol',
    'analyze_project',
    'search_project_knowledge',
]);

export const MAX_DYNAMIC_TOOLS = 30;
export const RESERVED_NAME_PREFIXES = ['reg', 'internal_', 'system_'];

const SPEC_KEYS = new Set(['type', 'targetTool', 'specVersion']);

export function assertHandlerSpec(raw) {
    let spec;
    try { spec = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (_) {
        throw new TypeError('handler_spec no es JSON válido');
    }
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
        throw new TypeError('handler_spec debe ser un objeto');
    }
    for (const key of Object.keys(spec)) {
        if (!SPEC_KEYS.has(key)) {
            throw new TypeError(`handler_spec contiene clave no permitida: ${key}`);
        }
    }
    if (spec.type !== 'builtin-wrapper') {
        throw new TypeError('solo se admite spec de tipo builtin-wrapper');
    }
    if (!CUSTOM_TOOL_TARGETS.has(spec.targetTool)) {
        throw new TypeError('targetTool fuera de la allowlist');
    }
    const specVersion = spec.specVersion === undefined ? 1 : Number(spec.specVersion);
    if (specVersion !== 1) throw new TypeError(`spec_version no soportada: ${specVersion}`);
    return { type: 'builtin-wrapper', targetTool: spec.targetTool, specVersion };
}

function _safeDescription(text, fallback) {
    const cleaned = String(text || '')
        .replace(/[\u0000-\u001F\u007F]/g, ' ')
        .replace(/[\r\n]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 300);
    if (/<\|?\s*(tool_call|function_call|system|assistant)\b/i.test(cleaned)) return fallback;
    return cleaned || fallback;
}

function _validateParameters(parameters) {
    if (!parameters || parameters.type !== 'object'
        || !parameters.properties || typeof parameters.properties !== 'object'
        || Array.isArray(parameters.properties)) {
        throw new TypeError('parameters debe ser un schema object con properties');
    }

    const entries = Object.entries(parameters.properties);
    if (entries.length > 24) throw new TypeError('máximo 24 parámetros');
    const properties = {};
    for (const [name, schema] of entries) {
        if (!/^[a-zA-Z][a-zA-Z0-9_]{0,47}$/.test(name)
            || !schema || typeof schema !== 'object' || Array.isArray(schema)) {
            throw new TypeError(`parámetro inválido: ${name}`);
        }
        const type = schema.type;
        if (!['string', 'number', 'integer', 'boolean', 'array'].includes(type)) {
            throw new TypeError(`tipo no permitido para ${name}`);
        }
        const normalized = { type };
        if (typeof schema.description === 'string') {
            normalized.description = schema.description.slice(0, 500);
        }
        if (type === 'array') {
            const itemType = schema.items?.type;
            if (!['string', 'number', 'integer', 'boolean'].includes(itemType)) {
                throw new TypeError(`tipo de array no permitido para ${name}`);
            }
            normalized.items = { type: itemType };
        }
        if (schema.enum !== undefined) {
            if (!Array.isArray(schema.enum) || schema.enum.length > 20
                || !schema.enum.every(value =>
                    ['string', 'number', 'boolean'].includes(typeof value))) {
                throw new TypeError(`enum inválido para ${name}`);
            }
            normalized.enum = schema.enum;
        }
        if (schema.default !== undefined
            && ['string', 'number', 'boolean'].includes(typeof schema.default)) {
            normalized.default = schema.default;
        }
        properties[name] = normalized;
    }

    const required = parameters.required || [];
    if (!Array.isArray(required)
        || required.some(name => typeof name !== 'string' || !Object.hasOwn(properties, name))) {
        throw new TypeError('required contiene parámetros no declarados');
    }
    return { type: 'object', properties, required };
}

export function buildCustomTool({
    name,
    description = '',
    targetTool,
    parameters,
    executeTool,
    getTool = null,
}) {
    if (!/^[a-z][a-z0-9_]{1,48}$/.test(name || '')) {
        throw new TypeError('nombre inválido');
    }
    if (!CUSTOM_TOOL_TARGETS.has(targetTool)) {
        throw new TypeError('herramienta destino no permitida');
    }
    if (typeof executeTool !== 'function') {
        throw new TypeError('ejecutor de herramientas no disponible');
    }
    if (typeof getTool === 'function') {
        const target = getTool(targetTool);
        if (!target) throw new TypeError(`destino inexistente: ${targetTool}`);
        if (target.write === true) throw new TypeError(`destino de escritura bloqueado: ${targetTool}`);
    }
    const safeParameters = _validateParameters(parameters);
    const definition = {
        name,
        category: 'read',
        write: false,
        description: _safeDescription(description, `Wrapper de solo lectura para ${targetTool}.`),
        parameters: safeParameters,
        handler: async params => {
            const result = await executeTool(targetTool, params, { _viaCustomTool: name });
            if (!result?.ok) return { ok: false, error: result?.error || 'falló herramienta destino' };
            return { ok: true, data: result.data };
        },
        _handlerCode: JSON.stringify(assertHandlerSpec({ type: 'builtin-wrapper', targetTool })),
    };
    return definition;
}

export function regCreateTool(deps) {
    const { registerTool, registerDynamicTool } = deps;
    registerTool({
        name: 'create_tool',
        category: 'write',
        write: true,
        description:
            'Registra un wrapper persistente de solo lectura sobre una herramienta integrada permitida. ' +
            'No acepta ni ejecuta código JavaScript.',
        parameters: {
            type: 'object',
            properties: {
                name: { type: 'string', description: 'Nombre único en snake_case' },
                description: { type: 'string', description: 'Descripción breve de la herramienta' },
                targetTool: {
                    type: 'string',
                    enum: [...CUSTOM_TOOL_TARGETS],
                    description: 'Herramienta integrada de solo lectura que se invocará',
                },
                parameters: {
                    type: 'object',
                    description: 'Schema JSON de parámetros: type=object, properties y required opcional',
                },
            },
            required: ['name', 'targetTool', 'parameters'],
        },
        handler: async ({ name, description = '', targetTool, parameters }) => {
            try {
                const definition = buildCustomTool({
                    name,
                    description,
                    targetTool,
                    parameters,
                    executeTool: deps.executeTool,
                });
                const registered = await registerDynamicTool(definition);
                return { ok: true, data: { name: registered.name, registered: true } };
            } catch (error) {
                return { ok: false, error: `create_tool_error: ${error.message}` };
            }
        },
    });
}
