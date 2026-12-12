import { systemCore } from '../core/AgentCore.js';
import { tuning } from '../config/tuning.js';
import { llmBridge } from '../conversation/LLMBridge.js';
import { detectLanguageProfiles } from './LanguageProfiles.js';
import { parseJSONLoose } from './ArchitectPrompts.js';

export const PROMPT_INTELLIGENCE_ROLE = 'planner';

function buildDeterministicIntent({ task, classification, exploration, manifest } = {}) {
    const files = Array.isArray(exploration?.indexedFiles)
        ? exploration.indexedFiles.slice(0, 500)
        : [];
    const profiles = detectLanguageProfiles({
        has: (file) => files.map(f => String(f).replace(/\\/g, '/'))
            .includes(String(file).replace(/\\/g, '/')),
    });
    const kind = classification?.kind || 'other';
    return {
        summary: String(task || '').slice(0, 500),
        domain: manifest?.detectedDomain || 'unknown',
        requirements: {
            essential: [String(task || '').slice(0, 500)],
            optional: [],
            constraints: [],
        },
        acceptanceCriteria: [],
        technologies: {
            primaryLanguage: profiles.primary,
            languages: profiles.layers,
            polyglot: profiles.polyglot,
            framework: manifest?.stack?.framework || null,
            db: manifest?.stack?.db || null,
            styling: manifest?.stack?.styling || null,
        },
        specialization: {
            id: kind,
            name: kind,
            discovered: false,
            concerns: [],
            guidance: [],
        },
        missingRequirements: [],
        contradictions: [],
        insufficientSpecs: [],
    };
}

function projectManifestForPrompt(manifest) {
    if (!manifest) return '';
    if (typeof manifest.summarizeForPrompt === 'function') return manifest.summarizeForPrompt(manifest);
    try { return JSON.stringify(manifest).slice(0, 4000); } catch (_) { return ''; }
}

function buildIntentPrompt({ task, classification, exploration, manifest, fallback }) {
    const lines = [
        'Eres la inteligencia de requisitos de Aether. Devuelve SOLO JSON.',
        'Analiza la tarea, el contexto del proyecto y el dominio.',
        '═══════════ TAREA ═══════════',
        String(task || ''),
        '═══════════ CLASIFICACIÓN PREVIA ═══════════',
        JSON.stringify(classification || {}),
        '═══════════ CONTEXTO DEL PROYECTO ═══════════',
        projectManifestForPrompt(manifest) || '(sin manifest)',
        '═══════════ FALLBACK DETERMINISTA ═══════════',
        JSON.stringify(fallback),
        '═══════════ SALIDA ═══════════',
        JSON.stringify({
            summary: 'string',
            domain: 'string',
            requirements: { essential: ['string'], optional: ['string'], constraints: ['string'] },
            acceptanceCriteria: ['string'],
            technologies: { primaryLanguage: 'string|null', languages: ['string'], framework: 'string|null', db: 'string|null', styling: 'string|null' },
            specialization: { id: 'string', name: 'string', concerns: ['string'], guidance: ['string'] },
            missingRequirements: ['string'],
            contradictions: ['string'],
            insufficientSpecs: ['string'],
        }),
        'Reglas: no uses categorías predefinidas si no encajan; crea una especialización nueva.',
        'Los acceptanceCriteria deben poder verificarse con tests, builds o comandos.',
    ];
    return lines.join('\n');
}

function normalizeIntent(parsed, fallback) {
    const req = parsed?.requirements || {};
    return {
        summary: String(parsed?.summary || fallback.summary).slice(0, 1000),
        domain: String(parsed?.domain || fallback.domain || 'unknown').slice(0, 80),
        requirements: {
            essential: Array.isArray(req.essential) ? req.essential.map(String).slice(0, 40) : fallback.requirements.essential,
            optional: Array.isArray(req.optional) ? req.optional.map(String).slice(0, 40) : [],
            constraints: Array.isArray(req.constraints) ? req.constraints.map(String).slice(0, 40) : [],
        },
        acceptanceCriteria: Array.isArray(parsed?.acceptanceCriteria)
            ? parsed.acceptanceCriteria.map(String).slice(0, 40)
            : [],
        technologies: { ...fallback.technologies, ...(parsed?.technologies || {}) },
        specialization: {
            id: String(parsed?.specialization?.id || fallback.specialization.id).slice(0, 80),
            name: String(parsed?.specialization?.name || fallback.specialization.name).slice(0, 80),
            concerns: Array.isArray(parsed?.specialization?.concerns)
                ? parsed.specialization.concerns.map(String).slice(0, 20)
                : [],
            guidance: Array.isArray(parsed?.specialization?.guidance)
                ? parsed.specialization.guidance.map(String).slice(0, 20)
                : [],
            discovered: true,
        },
        missingRequirements: Array.isArray(parsed?.missingRequirements)
            ? parsed.missingRequirements.map(String).slice(0, 20)
            : [],
        contradictions: Array.isArray(parsed?.contradictions)
            ? parsed.contradictions.map(String).slice(0, 20)
            : [],
        insufficientSpecs: Array.isArray(parsed?.insufficientSpecs)
            ? parsed.insufficientSpecs.map(String).slice(0, 20)
            : [],
    };
}

export async function analyzeProjectIntent({ task, classification, exploration, manifest } = {}) {
    const fallback = buildDeterministicIntent({ task, classification, exploration, manifest });
    if (!tuning('promptIntelligence.enabled', true)) return fallback;
    try {
        const prompt = buildIntentPrompt({ task, classification, exploration, manifest, fallback });
        const response = await llmBridge.call({
            role: PROMPT_INTELLIGENCE_ROLE,
            jsonMode: true,
            maxTokens: tuning('promptIntelligence.maxTokens', 2200),
            messages: [{ role: 'user', content: prompt }],
        });
        const parsed = parseJSONLoose(response?.text || '');
        if (!parsed || typeof parsed !== 'object') return fallback;
        return normalizeIntent(parsed, fallback);
    } catch (err) {
        systemCore.logSystem(`promptIntelligence: fallback determinista (${err.message})`, 'warning');
        return fallback;
    }
}

export const promptIntelligence = { analyzeProjectIntent };
