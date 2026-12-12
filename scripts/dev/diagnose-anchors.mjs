import fs from "fs";
import path from "path";

const CHECKS = [
    {
        file: "src/coding/CodingLoop.js",
        name: "F1-executePlan",
        from: `            run.resolution = {
                status: 'failed',
                message: r.error,
                abortedEarly: false,
                filesChanged: run.editsApplied.map(e => e.path),
                mode: run.mode,
            };
            run.phase = 'done';
            this.metrics.runsFailed++;
            return this._finalize(run);
        }`,
    },
    {
        file: "src/coding/CodingLoop.js",
        name: "F2-r3-anchor",
        from: `                // R3: INVESTIGATE-FIRST
                if (step.path && (step.kind === 'edit' || step.kind === 'edit_by_range')) {`,
    },
    {
        file: "src/coding/CodingLoop.js",
        name: "F2-replan-anchor",
        from: `                let replan = null;
                try {
                    replan = await editPlanner.replan({
                        task: run.task,
                        failedStep: step,
                        error: stepResult.error,`,
    },
    {
        file: "src/coding/EditPlanner.js",
        name: "F3-confidence-anchor",
        from: `        const confidence = Number(parsed.confidence);
        const conf = Number.isFinite(confidence)
            ? Math.max(0, Math.min(1, confidence))
            : 0.5;`,
    },
    {
        file: "src/coding/EditPlanner.js",
        name: "F3-validate-call-anchor",
        from: `        const validated = this._validatePlan(callResult.parsed, classification || {}, {
            skipWriteRequirement: false,
            contextLabel: 'plan',
        });`,
    },
];

console.log("═══ DIAGNOSTICO DE ANCHORS ═══\n");

for (const chk of CHECKS) {
    let raw = fs.readFileSync(chk.file, "utf8");
    if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
    const text = raw.replace(/\r\n/g, "\n");

    let count = 0;
    let pos = 0;
    const positions = [];
    while (true) {
        const i = text.indexOf(chk.from, pos);
        if (i < 0) break;
        count++;
        positions.push(text.substring(0, i).split('\n').length);
        pos = i + 1;
    }

    const status = count === 1 ? "OK" : (count === 0 ? "MISSING" : "DUPLICATED");
    console.log(`${status.padEnd(11)} ${chk.name.padEnd(28)} count=${count} lines=${positions.join(',') || '-'}`);
}

console.log("\n═══ FIN ═══");
