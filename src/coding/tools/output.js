const TRUNCATION_MARK = '\n…[truncado]';

const MARK_BYTES = Buffer.byteLength(TRUNCATION_MARK, 'utf8');
const FALLBACK_MAX_BYTES = 65536;

function fitPrefix(value, budget) {
    let cut = value.substring(0, budget);
    while (Buffer.byteLength(cut, 'utf8') > budget) cut = cut.substring(0, cut.length - 1);
    if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.substring(0, cut.length - 1);
    return cut;
}

function fitSuffix(value, budget) {
    let cut = value.substring(Math.max(0, value.length - budget));
    while (Buffer.byteLength(cut, 'utf8') > budget) cut = cut.substring(1);
    if (/^[\uDC00-\uDFFF]/.test(cut)) cut = cut.substring(1);
    return cut;
}

export function truncateOutput(value, maxBytes) {
    if (typeof value !== 'string') return '';
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) return truncateOutput(value, FALLBACK_MAX_BYTES);
    if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
    return fitPrefix(value, Math.max(0, maxBytes - MARK_BYTES)) + TRUNCATION_MARK;
}

// Conserva cabeza y cola: en salidas de procesos el error suele estar al final.
export function truncateTail(value, maxBytes) {
    if (typeof value !== 'string') return '';
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) return truncateTail(value, FALLBACK_MAX_BYTES);
    const total = Buffer.byteLength(value, 'utf8');
    if (total <= maxBytes) return value;
    const mark = `\n…[${total - maxBytes} bytes omitidos]…\n`;
    const budget = maxBytes - Buffer.byteLength(mark, 'utf8');
    if (budget <= 0) return truncateOutput(value, maxBytes);
    const headBudget = Math.floor(budget * 0.6);
    return fitPrefix(value, headBudget) + mark + fitSuffix(value, budget - headBudget);
}
