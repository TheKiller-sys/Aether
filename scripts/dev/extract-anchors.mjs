// extract-anchors.mjs — SOLO LEE. Extrae secciones exactas para verificar anchors.
import fs from "fs";

const LOOP = "src/coding/CodingLoop.js";
const REG  = "src/coding/CodingToolRegistry.js";

function loadInfo(file) {
    const raw = fs.readFileSync(file, "utf8");
    const lines = raw.split(/\r?\n/);
    return {
        bytes: raw.length,
        hasBOM: raw.charCodeAt(0) === 0xFEFF,
        crlf: (raw.match(/\r\n/g) || []).length,
        lf: (raw.match(/(?<!\r)\n/g) || []).length,
        lines,
    };
}

function showFn(info, signatureRe, label, maxLines = 80) {
    const start = info.lines.findIndex(l => signatureRe.test(l));
    if (start < 0) {
        console.log(`\n### ${label} — NOT FOUND (regex: ${signatureRe})`);
        return;
    }
    let depth = 0, started = false, end = start;
    for (let i = start; i < info.lines.length && i < start + maxLines; i++) {
        for (const ch of info.lines[i]) {
            if (ch === "{") { depth++; started = true; }
            else if (ch === "}") { depth--; }
        }
        if (started && depth === 0) { end = i; break; }
    }
    console.log(`\n### ${label} — L${start + 1}-${end + 1}`);
    for (let i = start; i <= end; i++) {
        console.log(`${String(i + 1).padStart(5)} | ${info.lines[i]}`);
    }
}

const info = loadInfo(LOOP);
console.log(`=== ${LOOP} ===`);
console.log(`bytes: ${info.bytes} | BOM: ${info.hasBOM} | CRLF: ${info.crlf} | LF: ${info.lf} | lines: ${info.lines.length}`);
console.log(`\n### file head L1-10`);
for (let i = 0; i < 10; i++) console.log(`${String(i + 1).padStart(5)} | ${info.lines[i]}`);

showFn(info, /^\s{4}constructor\s*\(\)/, "constructor");
showFn(info, /^\s{4}async\s+_executeSteps\s*\(/, "_executeSteps (entera)", 250);
showFn(info, /^\s{4}async\s+_applyStepSideEffects\s*\(/, "_applyStepSideEffects", 120);
showFn(info, /^\s{4}async\s+_getCurrentTscErrors\s*\(/, "_getCurrentTscErrors", 50);
showFn(info, /^\s{4}async\s+_executeStep\s*\(step,\s*run\)/, "_executeStep", 250);
showFn(info, /^\s{4}async\s+_shouldConvertEditToRange\s*\(/, "_shouldConvertEditToRange (si existe)", 40);
showFn(info, /^\s{4}async\s+_getErrorLineForFile\s*\(/, "_getErrorLineForFile (si existe)", 25);
showFn(info, /^function\s+_isNotFoundError/, "_isNotFoundError", 10);

const sigIdx = info.lines.findIndex(l => /const _sig = step\.kind/.test(l));
if (sigIdx >= 0) {
    console.log(`\n### loop detector context — L${sigIdx - 3}-${sigIdx + 8}`);
    for (let i = Math.max(0, sigIdx - 3); i <= sigIdx + 8 && i < info.lines.length; i++) {
        console.log(`${String(i + 1).padStart(5)} | ${info.lines[i]}`);
    }
} else {
    console.log(`\n### loop detector — NOT FOUND`);
}

const regInfo = loadInfo(REG);
console.log(`\n\n=== ${REG} ===`);
console.log(`bytes: ${regInfo.bytes} | BOM: ${regInfo.hasBOM} | CRLF: ${regInfo.crlf} | LF: ${regInfo.lf} | lines: ${regInfo.lines.length}`);
showFn(regInfo, /name:\s*'edit_file_by_range'/, "edit_file_by_range", 100);

console.log("\n\n=== fin. NO se modifico ningun archivo. ===");
