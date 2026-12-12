export const IMAGE_TYPES = new Set(['photo', 'illustration', 'background', 'icon']);
export const ORIENTATIONS = new Set(['landscape', 'portrait', 'square', 'any']);

export function normalizeMediaRequirement(input = {}) {
    const subject = String(input.subject || input.query || '').trim().slice(0, 120);
    return {
        kind: 'image',
        role: String(input.role || 'hero'),
        query: String(input.query || subject).trim().slice(0, 100),
        subject,
        context: String(input.context || '').trim().slice(0, 160),
        requiredElements: Array.isArray(input.requiredElements)
            ? input.requiredElements.map(s => String(s).trim().toLowerCase()).filter(Boolean).slice(0, 12)
            : [],
        forbiddenElements: Array.isArray(input.forbiddenElements)
            ? input.forbiddenElements.map(s => String(s).trim().toLowerCase()).filter(Boolean).slice(0, 12)
            : [],
        imageType: IMAGE_TYPES.has(input.imageType) ? input.imageType : 'photo',
        composition: String(input.composition || 'center_subject').trim(),
        orientation: ORIENTATIONS.has(input.orientation) ? input.orientation : 'landscape',
        minWidth: Math.max(0, Number(input.minWidth) || 800),
        minHeight: Math.max(0, Number(input.minHeight) || 0),
        palette: {
            desired: Array.isArray(input.palette?.desired) ? input.palette.desired : [],
            avoid: Array.isArray(input.palette?.avoid) ? input.palette.avoid : [],
        },
        function: String(input.function || input.role || 'image'),
    };
}

export function buildSearchQuery(requirement) {
    const base = [requirement.subject, requirement.context].filter(Boolean).join(' ');
    return (base || requirement.query).slice(0, 100);
}

export const mediaRequirement = { normalizeMediaRequirement, buildSearchQuery };
