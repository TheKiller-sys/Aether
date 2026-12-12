// src/coding/ProactiveCritic.js
// V1.1 — Crítica proactiva.
//
// CAMBIOS V1.1:
//   · [FIX] Ahora respeta tuning('proactiveCritic.maxFilesPerCycle') y
//     tuning('proactiveCritic.maxBytesPerFile'). Antes leía hasta 200
//     archivos × hasta 500 líneas cada uno por ciclo de 5 min sin cap.
//   · [FIX] `_runChecks` no lanza más de `maxSuggestionsPerCycle`
//     eventos. Antes el check interno podía lanzar cientos y solo se
//     cortaba al final. Ahora corta ANTES de leer el siguiente archivo.
//   · [FIX] Se evita re-leer archivos que no cambiaron entre ciclos:
//     `_lastCheckedHashes` guarda el hash de ProjectMemory por archivo
//     y se salta los idénticos.
//   · [NEW] Los patrones se evalúan por archivo en una sola pasada.
//   · Conservado: mismas 5 categorías, mismos eventos.

import { systemCore } from '../core/AgentCore.js';
import { tuning } from '../config/tuning.js';
import { projectMemory } from './ProjectMemory.js';

const CHECK_INTERVAL_MS_DEFAULT = 300000; // 5 min
const MAX_SUGGESTIONS_PER_CYCLE_DEFAULT = 3;
const MAX_FILES_PER_CYCLE_DEFAULT = 50;
const MAX_BYTES_PER_FILE_DEFAULT = 100000;

const PATTERNS = [
    {
        id: 'todo_comment',
        regex: /\b(TODO|FIXME|XXX|HACK)\b[:\s]/g,
        severity: 'low',
        message: 'Hay comentarios TODO/FIXME pendientes',
    },
    {
        id: 'eval_usage',
        regex: /\beval\s*\(/g,
        severity: 'high',
        message: 'Uso de eval() — riesgo de seguridad',
    },
    {
        id: 'innerhtml_usage',
        regex: /\.innerHTML\s*=/g,
        severity: 'medium',
        message: 'innerHTML — riesgo de XSS',
    },
    {
        id: 'console_log',
        regex: /\bconsole\.(log|debug|warn)\s*\(/g,
        severity: 'low',
        message: 'console.log olvidados en código de producción',
    },
    {
        id: 'process_exit',
        regex: /\bprocess\.exit\s*\(/g,
        severity: 'medium',
        message: 'process.exit() puede matar el proceso de forma inesperada',
    },
];

class ProactiveCritic {
    constructor() {
        this._lastCheckAt = 0;
        this._lastCheckedHashes = new Map(); // rel -> hash
        this.metrics = {
            cycles: 0,
            filesScanned: 0,
            filesSkipped: 0,
            suggestions: 0,
            byPattern: {},
        };
        this._initialized = false;
    }

    async initialize() {
        this._initialized = true;
        systemCore.logSystem('🔍 ProactiveCritic V1.1 inicializado');
    }

    update() {
        const interval = tuning('proactiveCritic.intervalMs', CHECK_INTERVAL_MS_DEFAULT);
        const now = Date.now();
        if (now - this._lastCheckAt < interval) return this.getState();
        this._lastCheckAt = now;
        this.metrics.cycles++;

        this._runChecks().catch(() => {});
        return this.getState();
    }

    async _runChecks() {
        const maxSuggestions = tuning(
            'proactiveCritic.maxSuggestionsPerCycle',
            MAX_SUGGESTIONS_PER_CYCLE_DEFAULT
        );
        const maxFiles = tuning(
            'proactiveCritic.maxFilesPerCycle',
            MAX_FILES_PER_CYCLE_DEFAULT
        );
        const maxBytes = tuning(
            'proactiveCritic.maxBytesPerFile',
            MAX_BYTES_PER_FILE_DEFAULT
        );

        const files = projectMemory.getAllFiles()
            .filter(f => ['javascript', 'typescript', 'python'].includes(f.language))
            .filter(f => f.size <= maxBytes)
            .slice(0, maxFiles);

        let suggestionsCount = 0;

        for (const file of files) {
            if (suggestionsCount >= maxSuggestions) break;

            // Cache: skip si el hash no cambió
            const lastHash = this._lastCheckedHashes.get(file.rel);
            if (lastHash === file.hash) {
                this.metrics.filesSkipped++;
                continue;
            }
            this._lastCheckedHashes.set(file.rel, file.hash);
            this.metrics.filesScanned++;

            let content;
            try {
                const fs = await import('fs');
                if (file.size > maxBytes) continue;
                content = fs.readFileSync(file.abs, 'utf8');
            } catch (_) {
                continue;
            }

            for (const pattern of PATTERNS) {
                if (suggestionsCount >= maxSuggestions) break;
                pattern.regex.lastIndex = 0;
                const matches = content.match(pattern.regex);
                if (!matches || matches.length === 0) continue;

                const suggestion = {
                    pattern: pattern.id,
                    severity: pattern.severity,
                    file: file.rel,
                    occurrences: matches.length,
                    message: `${pattern.message} (${matches.length} en ${file.rel})`,
                    at: Date.now(),
                };
                this.metrics.suggestions++;
                this.metrics.byPattern[pattern.id] =
                    (this.metrics.byPattern[pattern.id] || 0) + 1;
                suggestionsCount++;

                systemCore.dispatchEvent('proactive_suggestion', suggestion);
            }
        }

        // Purga de hashes de archivos que ya no existen
        if (this._lastCheckedHashes.size > maxFiles * 4) {
            const liveFiles = new Set(projectMemory.getAllFiles().map(f => f.rel));
            for (const rel of [...this._lastCheckedHashes.keys()]) {
                if (!liveFiles.has(rel)) this._lastCheckedHashes.delete(rel);
            }
        }

        return suggestionsCount;
    }

    reviewPlan({ task = '', steps = [], projectRoot = null } = {}) {
        const blocked = [];
        const warnings = [];
        for (const step of Array.isArray(steps) ? steps : []) {
            const content = String(step?.content || step?.code || '');
            if (!content) continue;
            for (const pattern of PATTERNS) {
                pattern.regex.lastIndex = 0;
                const matches = content.match(pattern.regex);
                if (!matches?.length) continue;
                const finding = {
                    pattern: pattern.id,
                    severity: pattern.severity,
                    file: step.path || null,
                    occurrences: matches.length,
                    message: `${pattern.message} (${matches.length})`,
                };
                if (pattern.id === 'eval_usage') blocked.push(finding);
                else warnings.push(finding);
            }
        }
        return { task, projectRoot, blocked, warnings };
    }

    getState() {
        return {
            initialized: this._initialized,
            lastCheckAt: this._lastCheckAt,
            metrics: { ...this.metrics },
        };
    }

    updateSlow() {}

    reset() {
        this._lastCheckAt = 0;
        this._lastCheckedHashes.clear();
        this.metrics = {
            cycles: 0,
            filesScanned: 0,
            filesSkipped: 0,
            suggestions: 0,
            byPattern: {},
        };
    }

    exportData() { return this.getState(); }
    importData() { return true; }
    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {}
}

export const proactiveCritic = new ProactiveCritic();
