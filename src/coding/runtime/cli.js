import { detectLanguageProfiles } from '../LanguageProfiles.js';

export function resolveCliSmoke(projectRoot, manifests) {
    const pkg = manifests.packageJson || {};
    const candidates = [];
    if (pkg.bin) {
        const binName = typeof pkg.bin === 'string' ? pkg.bin : (Object.keys(pkg.bin)[0] || null);
        if (binName) candidates.push({ label: `node ${binName} --help`, cmd: process.execPath, args: [binName, '--help'] });
    }
    if (pkg.scripts?.start) candidates.push({ label: 'npm run start -- --help', cmd: 'npm', args: ['run', 'start', '--', '--help'] });
    const profiles = detectLanguageProfiles({ has: manifests.has });
    switch (profiles.primary) {
        case 'python': candidates.push({ label: 'python main.py --help', cmd: 'python', args: ['main.py', '--help'] }, { label: 'python -m unittest discover', cmd: 'python', args: ['-m', 'unittest', 'discover'] }); break;
        case 'go': candidates.push({ label: 'go run . --help', cmd: 'go', args: ['run', '.', '--help'] }); break;
        case 'rust': candidates.push({ label: 'cargo run -- --help', cmd: 'cargo', args: ['run', '--', '--help'] }); break;
        case 'java': candidates.push({ label: 'mvn -q test', cmd: 'mvn', args: ['-q', 'test'] }); break;
    }
    return candidates;
}

export async function cliProbe(projectRoot, stack, deps) {
    const manifests = deps.languageManifests(projectRoot);
    const candidates = resolveCliSmoke(projectRoot, manifests);
    const timeoutMs = Number(deps.tuning('verifier.runtime.cliSmokeTimeoutMs', 30000)) || 30000;
    const failures = [];
    for (const candidate of candidates) {
        const r = await deps.exec(candidate.cmd, candidate.args, projectRoot, timeoutMs);
        if (r.ok && !r.timedOut) return { ok: true, command: candidate.label, stdout: r.stdout, stderr: r.stderr, durationMs: r.durationMs };
        failures.push({ command: candidate.label, exitCode: r.exitCode, timedOut: r.timedOut, stderr: r.stderr.substring(0, 2000) });
    }
    return { ok: false, command: candidates[0]?.label || null, stdout: '', stderr: '', failures, durationMs: 0 };
}
