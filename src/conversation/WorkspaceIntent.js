const EXECUTE_ORDER = [
    /^\s*(?:ejecuta|ejecútalo|ejecutalo|lanza|lánzalo|lanzalo|corre|hazlo|aplícalo|aplicalo)\b/i,
    /\b(?:ejecuta|lanza|corre)\s+(?:el|ese|este|dicho|todo\s+el)\s+(?:plan|trabajo|work\s?plan)\b/i,
    /\b(?:hazlo|adelante|procede|prosigue)\s+ahora\b/i,
    /\bejecuta\s+(?:el\s+)?(?:plan\s+)?(?:completo|entero|de\s+paso\s+\d+)/i,
];

const LAUNCH_ASSERTION = [
    /^\s*(?:🚀\s*)?\*{0,2}(?:run|fase)\s+lanzad[oa]\s*:\*{0,2}/i,
    /^\s*(?:he\s+)?(?:lanzado|lancé|lance)\s+(?:el\s+)?(?:run|fase)\b/i,
    /^\s*(?:ya\s+)?(?:está|esta)\s+en\s+marcha\s+el\s+run\b/i,
];

const NOT_AN_ASSERTION = /\b(?:no|nunca|sin)\s+(?:he\s+)?(?:lanzado|lancé|lance|pude|puedo|podré)\b/i;

export function userOrderedExecution(message) {
    const text = String(message || '');
    return EXECUTE_ORDER.some(re => re.test(text));
}

export function claimsRunLaunch(text) {
    let inFence = false;
    for (const line of String(text || '').split(/\r?\n/)) {
        if (/^\s*```/.test(line)) {
            inFence = !inFence;
            continue;
        }
        if (inFence || /^\s*(?:>|["'`])/.test(line) || NOT_AN_ASSERTION.test(line)) continue;
        if (LAUNCH_ASSERTION.some(re => re.test(line))) return true;
    }
    return false;
}

// Clíticos: "lanzalas", "ejecutalo", "aplicalas" son órdenes, no propuestas.
const CONFIRM_TOKEN = /^(confirmado|confirmo|confirmar|confirma|aprobado|apruebo|aprueba|adelante|okey|ok|vale|dale|sip|sí|si|yes|perfecto|correcto|de acuerdo|procede|contin[uú]a|reintenta|hazlo|hazlas|hazlos|ejec[uú]tal[oa]s|ejec[uú]talo|ejec[uú]tala|ejec[uú]tar|ejec[uú]ta|ejec[uú]telo|ejec[uú]tela|apl[ií]cal[oa]s|apl[ií]calo|apl[ií]cala|aplicar|aplica|apl[ií]quelo|l[áa]nzal[oa]s|l[áa]nzalo|l[áa]nzala|lanzar|lanza|l[áa]ncelo)(?![A-Za-z0-9_áéíóúÁÉÍÓÚñÑ])[\s,.:;!¡¿?\-]*/i;

const CONFIRM_TAIL = /\b(run|fase|plan|fix|cambios|ejecut\w*|lanz\w*|aplic\w*|hazl\w*|procede|contin[uú]a|adelante|ya|ahora)\b/i;

// Una propuesta ("propón un plan…") no es una confirmación de lanzamiento,
// aunque contenga la palabra "plan".
const NOT_A_CONFIRM = /\b(?:prop[oó]n|propone|proponer|sugiere|sugerir|recomienda)\b/i;

export function stripConfirmTokens(text, max = 4) {
    let rest = String(text || '').trim();
    for (let i = 0; i < max; i++) {
        const next = rest.replace(CONFIRM_TOKEN, '').trim();
        if (next === rest) break;
        rest = next;
    }
    return rest;
}

export function isRunConfirmation(message) {
    const text = String(message || '').trim();
    const after = stripConfirmTokens(text);
    if (after.length === 0) return true;
    if (/^[¿¡]/.test(text) || /\?\s*$/.test(text)) return false;
    if (NOT_A_CONFIRM.test(after)) return false;
    return text.length <= 80 && after.length <= 60 && CONFIRM_TAIL.test(after);
}

export const __testing = { EXECUTE_ORDER, LAUNCH_ASSERTION, NOT_AN_ASSERTION, CONFIRM_TOKEN, CONFIRM_TAIL };
