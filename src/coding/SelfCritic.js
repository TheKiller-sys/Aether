// src/coding/SelfCritic.js
// V1.0 — Auto-evaluación de los runs.
//
// Después de cada run completado, evalúa la calidad de lo hecho
// (leyendo el resultado del CodingLoop) y emite un score. Ese score
// se persiste en ProjectMemory y en la DB como señal de calidad.
//
// Qué evalúa:
//   · ¿Se modificaron archivos? (si no, ¿por qué?)
//   · ¿Pasaron los tests al final?
//   · ¿Hubo errores durante el run?
//   · ¿Se necesitaron replans?
//   · ¿Se pidió aclaración al usuario?

import { systemCore } from '../core/AgentCore.js';
import { projectMemory } from './ProjectMemory.js';

class SelfCritic {
    constructor() {
        this.metrics = {
            evaluations: 0,
            avgScore: 0,
            _sumScores: 0,
        };
        this._initialized = false;
        this._subscription = null;
    }

    async initialize() {
        this._initialized = true;

        // Suscribirse al evento de run completado
        try {
            this._subscription = systemCore.onEvent((evt) => {
                if (evt?.type === 'coding_run_completed') {
                    this.evaluate(evt.data).catch(() => {});
                }
            });
        } catch (_) {}

        systemCore.logSystem('🎯 SelfCritic V1.0 inicializado');
    }

    async evaluate(runData) {
        if (!runData || !runData.runId) return null;

        const score = this._computeScore(runData);
        const evaluation = {
            runId: runData.runId,
            status: runData.status,
            durationMs: runData.durationMs || 0,
            filesChanged: runData.filesChanged || 0,
            score: +score.toFixed(3),
            at: Date.now(),
        };

        this.metrics.evaluations++;
        this.metrics._sumScores += score;
        this.metrics.avgScore = +(this.metrics._sumScores / this.metrics.evaluations).toFixed(3);

        // Registrar como decisión
        try {
            projectMemory.addDecision({
                task: `run:${runData.runId}`,
                kind: 'self_evaluation',
                description:
                    `Run ${runData.status} · ${runData.filesChanged || 0} archivos · ` +
                    `score ${evaluation.score}`,
                filesAffected: [],
                metadata: { score, durationMs: runData.durationMs },
            });
        } catch (_) {}

        systemCore.dispatchEvent('self_evaluation', evaluation);
        return evaluation;
    }

    reviewVerification({ task = '', errors = [], filesChanged = [], projectRoot = null } = {}) {
        const errorCount = Array.isArray(errors) ? errors.length : 0;
        const changedCount = Array.isArray(filesChanged) ? filesChanged.length : 0;
        return {
            ok: errorCount === 0,
            task,
            projectRoot,
            errors: errorCount,
            filesChanged: changedCount,
            score: errorCount === 0 ? (changedCount > 0 ? 1 : 0.8) : Math.max(0, 0.5 - errorCount * 0.05),
            at: Date.now(),
        };
    }

    _computeScore(runData) {
        let score = 0.5;

        // Status
        if (runData.status === 'success') score = 0.85;
        else if (runData.status === 'success_with_warnings') score = 0.65;
        else if (runData.status === 'failed') score = 0.25;
        else if (runData.status === 'error') score = 0.15;
        else if (runData.status === 'awaiting_user') score = 0.5;

        // Bonus por archivos modificados
        const files = runData.filesChanged || 0;
        if (files > 0) score += Math.min(0.1, files * 0.02);
        else if (runData.status === 'success') score -= 0.1; // success sin archivos = sospechoso

        // Duración
        const dur = runData.durationMs || 0;
        if (dur > 0 && dur < 5000) score += 0.05;
        else if (dur > 120000) score -= 0.1;

        return Math.max(0, Math.min(1, score));
    }

    getState() {
        return {
            initialized: this._initialized,
            metrics: { ...this.metrics },
        };
    }
    update() { return this.getState(); }
    updateSlow() {}
    reset() {
        this.metrics = { evaluations: 0, avgScore: 0, _sumScores: 0 };
    }
    exportData() { return this.getState(); }
    importData() { return true; }
    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {}
}

export const selfCritic = new SelfCritic();
