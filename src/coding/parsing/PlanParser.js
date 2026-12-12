// JSON parsing helpers for EditPlanner responses.

export function _extractJSONCandidate(text) {
    if (!text || typeof text !== 'string') return null;
    let s = text.trim();
    s = s.replace(/^```(?:json|JSON)?\s*/i, '').replace(/```\s*$/, '').trim();
    const firstBrace = s.indexOf('{');
    if (firstBrace < 0) return null;
    const lastBrace = s.lastIndexOf('}');
    if (lastBrace > firstBrace) {
        return s.substring(firstBrace, lastBrace + 1);
    }
    return s.substring(firstBrace);
}

export function _repairCommonJSONIssues(s) {
    if (!s || typeof s !== 'string') return s;
    let out = s;
    out = out.replace(/,\s*([}\]])/g, '$1');
    out = out.replace(/:\s*True\b/g, ': true');
    out = out.replace(/:\s*False\b/g, ': false');
    out = out.replace(/:\s*None\b/g, ': null');
    out = out.replace(/,\s*True\b/g, ', true');
    out = out.replace(/,\s*False\b/g, ', false');
    out = out.replace(/,\s*None\b/g, ', null');
    out = out.replace(/^\s*\/\/.*$/gm, '');
    out = out.replace(/^\s*#.*$/gm, '');

    const opens = { '{': 0, '[': 0 };
    let inString = false;
    let escaped = false;
    for (let i = 0; i < out.length; i++) {
        const c = out[i];
        if (escaped) { escaped = false; continue; }
        if (c === '\\') { escaped = true; continue; }
        if (c === '"') { inString = !inString; continue; }
        if (inString) continue;
        if (c === '{') opens['{']++;
        else if (c === '}') opens['{']--;
        else if (c === '[') opens['[']++;
        else if (c === ']') opens['[']--;
    }
    if (inString) out += '"';
    while (opens['['] > 0) { out += ']'; opens['[']--; }
    while (opens['{'] > 0) { out += '}'; opens['{']--; }
    return out;
}

export function parseJSONAggressive(text) {
    if (!text || typeof text !== 'string') {
        return { ok: false, error: 'texto vacío o no-string', stage: 'pre' };
    }
    try {
        return { ok: true, data: JSON.parse(text), stage: 'raw' };
    } catch (_) {}
    const candidate = _extractJSONCandidate(text);
    if (!candidate) {
        return { ok: false, error: 'no se encontró bloque JSON', stage: 'extract' };
    }
    try {
        return { ok: true, data: JSON.parse(candidate), stage: 'candidate' };
    } catch (_) {}
    const repaired = _repairCommonJSONIssues(candidate);
    try {
        return { ok: true, data: JSON.parse(repaired), stage: 'repaired' };
    } catch (err) {
        return {
            ok: false,
            error: err.message,
            stage: 'repaired',
            candidateSnippet: candidate.substring(0, 500),
            repairedSnippet: repaired.substring(0, 500),
        };
    }
}

// ═══════════════════════════════════════════════════════════════


export const _parseJSONAggressive = parseJSONAggressive;
