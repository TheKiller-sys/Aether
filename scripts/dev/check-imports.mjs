import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SRC = path.join(ROOT, 'src');
const SPEC_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"]([^'"]+)['"]/g;

function stripComments(code) {
    return String(code)
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        // sin tocar "http://" ni "\\//"
        .replace(/(^|[^:\\])\/\/[^\r\n]*/g, '$1');
}

function walk(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(abs, out);
        else if (/\.(?:m?js|cjs)$/.test(entry.name)) out.push(abs);
    }
    return out;
}

const broken = [];
for (const file of walk(SRC)) {
    const code = stripComments(fs.readFileSync(file, 'utf8'));
    for (const match of code.matchAll(SPEC_RE)) {
        const spec = match[1];
        if (!spec.startsWith('.')) continue;
        const base = path.resolve(path.dirname(file), spec);
        const ok = [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`, path.join(base, 'index.js')]
            .some(candidate => fs.existsSync(candidate));
        if (!ok) broken.push(`${path.relative(ROOT, file)} → ${spec}`);
    }
}

if (broken.length) {
    console.error(`✗ ${broken.length} specifier(s) sin resolver:\n${broken.join('\n')}`);
    process.exit(1);
}
console.log('✓ todos los specifiers relativos de src/ resuelven');
