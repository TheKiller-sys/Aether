// Repara "mojibake" (UTF-8 leído como CP1252 y re-guardado).
// Uso:  node scripts/dev/fix-mojibake.mjs            → informe
//       node scripts/dev/fix-mojibake.mjs --write    → escribe
import fs from 'fs';
import path from 'path';

const FILES = [
    'src/server.js',
    'src/server/routes/auth.js',
    'src/server/routes/files.js',
    'src/server/routes/projects.js',
    'src/server/routes/runs.js',
    'src/server/routes/sessions.js',
    'src/server/routes/task.js',
    'src/coding/EditVerifier.js',
    'src/coding/ProjectContextLoader.js',
];

// cp1252 (0x80-0x9F) → byte original
const CP1252 = {
    0x20AC: 0x80, 0x201A: 0x82, 0x0192: 0x83, 0x201E: 0x84, 0x2026: 0x85,
    0x2020: 0x86, 0x2021: 0x87, 0x02C6: 0x88, 0x2030: 0x89, 0x0160: 0x8A,
    0x2039: 0x8B, 0x0152: 0x8C, 0x017D: 0x8E, 0x2018: 0x91, 0x2019: 0x92,
    0x201C: 0x93, 0x201D: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97,
    0x02DC: 0x98, 0x2122: 0x99, 0x0161: 0x9A, 0x203A: 0x9B, 0x0153: 0x9C,
    0x017E: 0x9E, 0x0178: 0x9F,
};

// Devuelve la línea reparada, o null si NO es mojibake (o si ya es UTF-8 mixto).
function repairLine(line) {
    // GUARDA ANTI-CORRUPCION: no tocar templates complejos ni UTF-8 valido
    // que no contenga marcadores de mojibake.
    const backtickCount = (line.match(/`/g) || []).length;
    if (backtickCount > 2) return null;
    if (/[^\x00-\x7F]/.test(line) && !/[ÃÂâðŸœš•]/.test(line)) return null;

    const bytes = [];
    for (const ch of line) {
        const c = ch.codePointAt(0);
        if (c < 0x80) bytes.push(c);
        else if (CP1252[c] !== undefined) bytes.push(CP1252[c]);
        else if (c <= 0xFF) bytes.push(c);
        else return null;                       // char no representable en cp1252
    }
    const out = Buffer.from(bytes).toString('utf8');
    if (out.includes('\uFFFD')) return null;    // no era mojibake
    return out === line ? null : out;
}

const write = process.argv.includes('--write');
let totalFixed = 0;

for (const rel of FILES) {
    const abs = path.resolve(rel);
    if (!fs.existsSync(abs)) { console.warn(`? no existe: ${rel}`); continue; }
    const lines = fs.readFileSync(abs, 'utf8').split('\n');
    let changed = 0;
    const out = lines.map((line, i) => {
        const fixed = repairLine(line);
        if (fixed === null) return line;
        changed++;
        console.log(`${rel}:${i + 1}\n  - ${line.trim()}\n  + ${fixed.trim()}`);
        return fixed;
    });
    if (changed) {
        totalFixed += changed;
        if (write) fs.writeFileSync(abs, out.join('\n'));
    }
}

console.log(`\n${write ? 'Aplicadas' : 'Detectadas'} ${totalFixed} línea(s).` +
    (write ? '' : ' Ejecuta con --write para aplicar.'));
