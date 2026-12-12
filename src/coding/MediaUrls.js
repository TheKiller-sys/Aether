const PUBLIC_DIRS = ['public/', 'static/', 'assets/', 'src/assets/'];

export function toPublicUrl(relPath, { framework = '', projectType = '' } = {}) {
    const rel = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!rel) return '';
    if (/^(https?:)?\/\//i.test(rel) || rel.startsWith('data:')) return rel;

    const normalized = rel.replace(/^\/+/, '');
    const fw = String(framework || '').toLowerCase();
    const type = String(projectType || '').toLowerCase();
    const servesPublic = /next|vite|react|vue|svelte|astro|nuxt|angular/.test(fw)
        || ['web_app', 'frontend', 'fullstack'].some(value => type.includes(value));
    const underPublic = PUBLIC_DIRS.find(dir => normalized.startsWith(dir));
    if (underPublic) {
        const publicPath = normalized.slice(underPublic.length);
        return servesPublic ? `/${publicPath}` : `./${publicPath}`;
    }

    const basename = normalized.split('/').pop();
    return servesPublic ? `/media/${basename}` : `./${basename}`;
}

export function isWebishMediaTarget({ framework = '', projectType = '' } = {}) {
    const fw = String(framework || '').toLowerCase();
    const type = String(projectType || '').toLowerCase();
    return /next|vite|react|vue|svelte|astro|nuxt|angular/.test(fw)
        || ['web_app', 'frontend', 'fullstack'].some(value => type.includes(value));
}

export function isServedFromRoot({ framework = '', projectType = '' } = {}) {
    return !isWebishMediaTarget({ framework, projectType });
}

export const __testing = { PUBLIC_DIRS };
