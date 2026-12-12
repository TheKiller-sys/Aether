// diag-anchors.mjs — SOLO LEE. No modifica nada.
import fs from "fs";

const LOOP = "src/coding/CodingLoop.js";
const REG  = "src/coding/CodingToolRegistry.js";

function lineEndings(buf) {
    const s = buf.toString("utf8");
    const crlf = (s.match(/\r\n/g) || []).length;
    const lf = (s.match(/(?<!\r)\n/g) || []).length;
    return { crlf, lf, mixed: crlf > 0 && lf > 0 };
}

function check(name, file, anchor) {
    const raw = fs.readFileSync(file, "utf8");
    if (raw.indexOf(anchor) >= 0) {
        const line = raw.slice(0, raw.indexOf(anchor)).split(/\r?\n/).length;
        console.log("  [EXACT]   " + name + "  (line " + line + ")");
        return;
    }
    if (raw.indexOf(anchor.replace(/\n/g, "\r\n")) >= 0) {
        console.log("  [CRLF]    " + name + "  (anchor LF, archivo CRLF)");
        return;
    }
    if (raw.replace(/\r\n/g, "\n").indexOf(anchor) >= 0) {
        console.log("  [NORM]    " + name + "  (encontrado tras normalizar)");
        return;
    }
    const token = anchor.split("\n").find(l => l.trim().length > 10);
    if (token) {
        const tokIdx = raw.indexOf(token.trim());
        if (tokIdx >= 0) {
            const lines = raw.split(/\r?\n/);
            const line = raw.slice(0, tokIdx).split(/\r?\n/).length;
            console.log("  [PARTIAL] " + name + "  (token en line " + line + ", anchor completo NO)");
            console.log("            token: " + token.trim().substring(0, 90));
            console.log("            contexto real:");
            for (let i = Math.max(0, line - 2); i < Math.min(line + 4, lines.length); i++) {
                console.log("            " + String(i + 1).padStart(5) + " | " + lines[i].substring(0, 110));
            }
            return;
        }
    }
    console.log("  [MISSING] " + name + "  — no aparece ni el primer token");
    const tokenTrim = token ? token.trim().substring(0, 40) : "(anchor vacio)";
    console.log("            buscado: " + tokenTrim);
}

console.log("=== Files ===");
for (const f of [LOOP, REG]) {
    if (!fs.existsSync(f)) { console.log("  MISSING: " + f); continue; }
    const buf = fs.readFileSync(f);
    const le = lineEndings(buf);
    const bom = buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
    console.log("  " + f);
    console.log("    bytes: " + buf.length + " | CRLF: " + le.crlf + " | LF: " + le.lf + " | mixed: " + le.mixed + " | BOM: " + bom);
}

console.log("\n=== CodingLoop.js ===");
check("ctor-tscCache", LOOP,
"        this._initialized = false;\n    }\n\n    async initialize() {");

check("convert-per-step", LOOP,
"        for (let i = startIndex; i < steps.length && i < maxIter; i++) {\n            const step = steps[i];\n            run.iterations = i + 1;");

check("invalidate-edit", LOOP,
"systemCore.dispatchEvent('coding_edit_applied', { runId: run.id, path: step.path });");

check("invalidate-write", LOOP,
"systemCore.dispatchEvent('coding_file_written', { runId: run.id, path: step.path });");

check("rescue-edit-to-range", LOOP,
"                    if (_isNotFoundError(raw.error) &&\n                        typeof step.new === 'string' && step.new.length > 0) {");

check("loop-detector", LOOP,
"const _sig = step.kind + ':' + (step.path || step.command || '');");

check("tsc-helpers", LOOP,
"    async _getCurrentTscErrors(projectRoot) {");

check("is-not-found", LOOP,
"           e.includes('ENOENT');");

console.log("\n=== CodingToolRegistry.js ===");
check("edit-by-range-verify", REG,
"            handler: ({ path: p, fromLine, toLine, newContent }) => {");

console.log("\n=== Diff vs lo que asume el patch ===");
console.log("Si [PARTIAL] o [MISSING], pega el contexto que muestre.");
console.log("Si [CRLF], es solo line endings y el patch se adapta sin tocar nada.");
console.log("\nNo se ha modificado ningun archivo.");
