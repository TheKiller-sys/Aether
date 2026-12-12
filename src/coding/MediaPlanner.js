import { tuning } from '../config/tuning.js';
import { mediaAgent } from './MediaAgent.js';
import { toPublicUrl } from './MediaUrls.js';
import { systemCore } from '../core/AgentCore.js';
import { normalizeMediaRequirement, buildSearchQuery } from './MediaRequirement.js';

const DOMAIN_TEMPLATES = [
    {
        match: /\bpizzer/i,
        needs: [
            { role: 'hero', query: 'pizzeria interior wood fired oven' },
            { role: 'gallery', query: 'pizza margherita rustic table' },
            { role: 'gallery', query: 'pizza dough ingredients flour' },
            { role: 'gallery', query: 'pizza oven flames' },
        ],
    },
    {
        match: /\b(restauran|restaurant|bistro|comedor)\b/i,
        needs: [
            { role: 'hero', query: 'restaurant interior ambient' },
            { role: 'gallery', query: 'gourmet dish plated' },
        ],
    },
    {
        match: /\b(caf[eé]|coffee shop|cafeter[ií]a)\b/i,
        needs: [
            { role: 'hero', query: 'coffee shop interior cozy' },
            { role: 'gallery', query: 'latte art cup' },
        ],
    },
    {
        match: /\b(hotel|hostal|resort|hospedaje)\b/i,
        needs: [
            { role: 'hero', query: 'boutique hotel room interior' },
            { role: 'gallery', query: 'hotel lobby modern design' },
        ],
    },
    {
        match: /\b(gym|gimnasio|fitness|entrenamiento)\b/i,
        needs: [
            { role: 'hero', query: 'modern gym interior' },
            { role: 'gallery', query: 'fitness training equipment' },
        ],
    },
    {
        match: /\b(tienda|shop|store|ecommerce|e-commerce)\b/i,
        needs: [
            { role: 'hero', query: 'modern retail store interior' },
            { role: 'gallery', query: 'minimal product photography' },
        ],
    },
    {
        match: /\b(portafolio|portfolio|fot[oó]grafo|photographer)\b/i,
        needs: [
            { role: 'hero', query: 'creative studio workspace' },
            { role: 'gallery', query: 'editorial photography portrait' },
        ],
    },
];

function _normalizeTask(task) {
    return String(task || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function _findDomain(task) {
    const normalized = _normalizeTask(task);
    return DOMAIN_TEMPLATES.find(template => template.match.test(normalized))?.needs || null;
}

async function _llmQueries(task) {
    const { llmBridge } = await import('../conversation/LLMBridge.js');
    const response = await llmBridge.call({
        role: 'chat',
        system: 'Devuelve SOLO JSON: {"queries":["...","..."]} con 3-5 búsquedas de fotos en inglés relevantes al proyecto.',
        messages: [{ role: 'user', content: `Proyecto: ${String(task || '').substring(0, 800)}` }],
        temperature: 0.3,
        maxTokens: 300,
        jsonMode: true,
    });
    if (!response?.ok || !response.text) return [];
    const parsed = JSON.parse(response.text);
    if (!Array.isArray(parsed.queries)) return [];
    return parsed.queries
        .map(query => String(query || '').trim().slice(0, 100))
        .filter(Boolean)
        .slice(0, 5);
}

export async function deriveMediaNeeds({ task, classification = null, max = 6 } = {}) {
    const templates = _findDomain(task);
    if (templates) {
        return templates.slice(0, max).map(need => normalizeMediaRequirement({
            ...need,
            role: need.role,
            imageType: 'photo',
            orientation: 'landscape',
            minWidth: 800,
        }));
    }

    let queries = [];
    try {
        queries = await _llmQueries(task);
    } catch (error) {
        queries = [];
        systemCore.logSystem(
            `[media-planner] query generation failed; using task fallback: ${error.message}`,
            'warn'
        );
    }
    if (queries.length > 0) {
        return queries.slice(0, max).map((query, index) => normalizeMediaRequirement({
            role: index === 0 ? 'hero' : 'gallery',
            query,
            subject: query,
            imageType: 'photo',
            orientation: 'landscape',
            minWidth: 800,
        }));
    }

    const fallback = String(task || '')
        .replace(/\b(crea|crear|construye|construir|genera|generar|haz|hacer|monta|montar|build|create|generate)\b/gi, '')
        .trim()
        .slice(0, 80);
    if (!fallback) return [];
    return [normalizeMediaRequirement({
        role: 'hero',
        query: fallback,
        subject: fallback,
        imageType: 'photo',
        orientation: 'landscape',
        minWidth: 800,
    })];
}

export async function resolveMediaForRun({
    task, classification = null, destDir = '.', limit = null,
    framework = '', projectType = '',
} = {}) {
    const needs = await deriveMediaNeeds({ task, classification });
    if (needs.length === 0) {
        return { needs: [], downloaded: [], failed: [], stats: null };
    }

    const resolver = tuning('media.resolver', {});
    const result = await mediaAgent.runPlan({
        queries: needs.map(need => buildSearchQuery(need)),
        requirements: needs,
        kind: 'image',
        destDir,
        limit: limit ?? Math.max(1, Number(resolver.maxAssetsPerRun) || 60),
        minWidth: Math.max(0, Number(resolver.minWidth) || 800),
    });
    const downloaded = result.downloaded.map(asset => ({
        ...asset,
        publicUrl: toPublicUrl(asset.path, {
            framework: framework || classification?.framework,
            projectType: projectType || classification?.projectType,
        }),
    }));
    return { needs, ...result, downloaded };
}

export const mediaPlanner = { deriveMediaNeeds, resolveMediaForRun };
export const __testing = { DOMAIN_TEMPLATES, _findDomain, _normalizeTask };
