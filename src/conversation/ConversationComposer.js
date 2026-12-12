// src/conversation/ConversationComposer.js
// V1.0 — Composer mínimo para chit-chat.
//
// El agente de código usa el LLM para el trabajo real. Este composer
// solo se usa cuando el usuario envía un mensaje que no es una tarea
// (saludo, "gracias", pregunta rápida), o como fallback si el LLM
// no responde.
//
// Del original se conservan:
//   · Anti-repetición por sesión.
//   · Estructura de "moves" simple (greet, ack, clarify, farewell).
// Se elimina:
//   · Todo el aparato emocional.
//   · StyleAgent, MoveEmerger, DeepReformulator, StyleLearner.

const OPENINGS = [
    'Hola.', 'Aquí estoy.', 'Dime.', 'Listo.',
];
const ACKS = [
    'Entendido.', 'Vale.', 'Ok.', 'Recibido.',
];
const CLARIFY = [
    'Necesito más contexto. ¿Puedes concretar?',
    'No estoy seguro de qué necesitas. ¿Puedes darme más detalle?',
    '¿A qué te refieres exactamente?',
];
const FAREWELLS = [
    'Hasta luego.', 'Aquí estaré.', 'Hasta la próxima.',
];

function _pick(arr) {
    return arr[Math.floor(Math.random() * arr.length)];
}

export class ConversationComposer {
    constructor() {
        this._recentBySession = new Map(); // sessionId -> Set<text>
        this._maxRecent = 20;
        this._initialized = false;
        this.metrics = { composed: 0, deduped: 0 };
    }

    async initialize() {
        this._initialized = true;
        console.log('💬 ConversationComposer V1.0 inicializado');
    }

    compose({ sessionId = 'default', intent = 'charla', userMessage = '' } = {}) {
        this.metrics.composed++;

        let text;
        if (intent === 'saludo') text = _pick(OPENINGS);
        else if (intent === 'despedida') text = _pick(FAREWELLS);
        else if (intent === 'agradecimiento') text = _pick(ACKS);
        else if (intent === 'ambiguo') text = _pick(CLARIFY);
        else text = _pick(ACKS);

        // Anti-repetición
        if (!this._recentBySession.has(sessionId)) {
            this._recentBySession.set(sessionId, new Set());
        }
        const recent = this._recentBySession.get(sessionId);
        if (recent.has(text)) {
            this.metrics.deduped++;
            text = text + ' ¿En qué te ayudo?';
        }
        recent.add(text);
        if (recent.size > this._maxRecent) {
            const first = recent.values().next().value;
            recent.delete(first);
        }

        return { text };
    }

    getState() {
        return {
            sessions: this._recentBySession.size,
            metrics: { ...this.metrics },
        };
    }
    update() { return this.getState(); }
    updateSlow() {}
    reset() { this._recentBySession.clear(); this.metrics = { composed: 0, deduped: 0 }; }
    exportData() { return this.getState(); }
    importData() { return true; }
    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {}
}

export const conversationComposer = new ConversationComposer();
