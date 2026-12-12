const PROFILE_MANIFESTS = [
    { language: 'typescript', files: ['tsconfig.json'] },
    { language: 'python', files: ['pyproject.toml', 'requirements.txt', 'setup.py', 'Pipfile'] },
    { language: 'rust', files: ['Cargo.toml'] },
    { language: 'go', files: ['go.mod'] },
    { language: 'java', files: ['pom.xml', 'build.gradle', 'build.gradle.kts'] },
    { language: 'cpp', files: ['CMakeLists.txt', 'meson.build', 'Makefile'] },
    { language: 'php', files: ['composer.json'] },
    { language: 'ruby', files: ['Gemfile'] },
    { language: 'deno', files: ['deno.json', 'deno.jsonc'] },
    { language: 'node', files: ['package.json'] },
];

const hasFile = (manifests, file) =>
    typeof manifests?.has === 'function' && manifests.has(file);

function _profiles(manifests) {
    const sources = [];
    const layers = [];
    for (const profile of PROFILE_MANIFESTS) {
        const found = profile.files.filter(file => hasFile(manifests, file));
        if (found.length === 0) continue;
        layers.push(profile.language);
        sources.push(...found);
    }
    if (layers.includes('typescript') && layers.includes('node')) {
        layers.splice(layers.indexOf('node'), 1);
    }
    return {
        primary: layers[0] || null,
        layers,
        polyglot: layers.length > 1,
        sources: [...new Set(sources)],
    };
}

export function detectLanguageProfiles({ has } = {}) {
    return _profiles({ has });
}

function _packageManager(manifests) {
    if (manifests.packageManager) return manifests.packageManager;
    if (hasFile(manifests, 'pnpm-lock.yaml')) return 'pnpm';
    if (hasFile(manifests, 'yarn.lock')) return 'yarn';
    if (hasFile(manifests, 'bun.lockb') || hasFile(manifests, 'bun.lock')) return 'bun';
    return 'npm';
}

function _scriptCommand(packageManager, script) {
    if (packageManager === 'yarn') return { cmd: 'yarn', args: [script] };
    if (packageManager === 'bun') return { cmd: 'bun', args: ['run', script] };
    return { cmd: packageManager, args: ['run', script] };
}

export function resolveInstall(manifests = {}) {
    const profiles = _profiles(manifests);
    const packageManager = _packageManager(manifests);
    let command;
    switch (profiles.primary) {
        case 'typescript':
        case 'node':
            command = packageManager === 'npm'
                ? { cmd: 'npm', args: ['install', '--no-audit', '--no-fund'] }
                : { cmd: packageManager, args: ['install'] };
            break;
        case 'python':
            command = hasFile(manifests, 'uv.lock')
                ? { cmd: 'uv', args: ['sync'] }
                : hasFile(manifests, 'pyproject.toml') || hasFile(manifests, 'setup.py')
                    ? { cmd: 'python', args: ['-m', 'pip', 'install', '-e', '.'] }
                    : { cmd: 'python', args: ['-m', 'pip', 'install', '-r', 'requirements.txt'] };
            break;
        case 'rust':
            command = { cmd: 'cargo', args: ['fetch'] };
            break;
        case 'go':
            command = { cmd: 'go', args: ['mod', 'download'] };
            break;
        case 'java':
            command = hasFile(manifests, 'pom.xml')
                ? { cmd: 'mvn', args: ['-q', 'dependency:go-offline'] }
                : { cmd: 'gradle', args: ['dependencies'] };
            break;
        case 'php':
            command = { cmd: 'composer', args: ['install', '--no-interaction'] };
            break;
        case 'ruby':
            command = { cmd: 'bundle', args: ['install'] };
            break;
        case 'deno':
            command = {
                cmd: 'deno',
                args: ['cache', hasFile(manifests, 'deno.json') ? 'deno.json' : 'deno.jsonc'],
            };
            break;
        default:
            return null;
    }
    return {
        ...command,
        label: `${command.cmd} ${command.args.join(' ')}`,
    };
}

export function resolveBuildCheck(manifests = {}) {
    const profiles = _profiles(manifests);
    const pkg = manifests.packageJson || {};
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    let command;
    let kind;
    if ((profiles.primary === 'typescript' || profiles.primary === 'node') && pkg.scripts?.build) {
        command = _scriptCommand(_packageManager(manifests), 'build');
        kind = 'script';
    } else if (profiles.layers.includes('typescript')
        && hasFile(manifests, 'node_modules/typescript/bin/tsc')) {
        command = { cmd: 'npx', args: ['tsc', '--noEmit'] };
        kind = 'typescript';
    } else if (deps.next) {
        command = { cmd: 'npx', args: ['next', 'build'] };
        kind = 'next';
    } else if (deps.vite) {
        command = { cmd: 'npx', args: ['vite', 'build'] };
        kind = 'vite';
    } else {
        switch (profiles.primary) {
            case 'python':
                command = { cmd: 'python', args: ['-m', 'compileall', '-q', '.'] };
                kind = 'python';
                break;
            case 'rust':
                command = { cmd: 'cargo', args: ['check'] };
                kind = 'rust';
                break;
            case 'go':
                command = { cmd: 'go', args: ['build', './...'] };
                kind = 'go';
                break;
            case 'java':
                command = hasFile(manifests, 'pom.xml')
                    ? { cmd: 'mvn', args: ['-q', '-DskipTests', 'package'] }
                    : { cmd: 'gradle', args: ['build', '-x', 'test'] };
                kind = 'java';
                break;
            case 'deno':
                command = { cmd: 'deno', args: ['check'] };
                kind = 'deno';
                break;
            case 'cpp':
                // CMake necesita configure + build. Devolvemos un plan multi-paso
                // que los callers deben ejecutar en secuencia (ver steps).
                if (hasFile(manifests, 'CMakeLists.txt')) {
                    command = {
                        cmd: 'cmake',
                        args: ['--build', 'build', '-j'],
                        steps: [
                            { cmd: 'cmake', args: ['-S', '.', '-B', 'build', '-DCMAKE_BUILD_TYPE=Release'] },
                            { cmd: 'cmake', args: ['--build', 'build', '-j'] },
                        ],
                    };
                    kind = 'cmake';
                } else if (hasFile(manifests, 'meson.build')) {
                    command = { cmd: 'meson', args: ['compile', '-C', 'build'] };
                    kind = 'meson';
                } else {
                    command = { cmd: 'make', args: ['-j'] };
                    kind = 'make';
                }
                break;
            case 'php':
                command = { cmd: 'php', args: ['-l'] };
                kind = 'php';
                break;
            case 'ruby':
                command = { cmd: 'ruby', args: ['-c'] };
                kind = 'ruby';
                break;
            default:
                return null;
        }
    }
    return {
        ...command,
        label: `${command.cmd} ${command.args.join(' ')}`,
        kind,
    };
}

export function resolveDevCommand(manifests = {}) {
    const profiles = _profiles(manifests);
    const pkg = manifests.packageJson || {};
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    const scripts = pkg.scripts || {};
    const packageManager = _packageManager(manifests);

    if (profiles.primary === 'deno') {
        for (const name of ['dev', 'start', 'serve']) {
            if (manifests.denoTasks?.[name]) {
                const command = { cmd: 'deno', args: ['task', name] };
                return { ...command, label: `${command.cmd} ${command.args.join(' ')}`, readyLog: null };
            }
        }
        for (const file of ['main.ts', 'mod.ts', 'server.ts']) {
            if (hasFile(manifests, file)) {
                const command = { cmd: 'deno', args: ['run', '-A', file] };
                return { ...command, label: `${command.cmd} ${command.args.join(' ')}`, readyLog: null };
            }
        }
        return null;
    }

    if (profiles.primary === 'typescript' || profiles.primary === 'node') {
        const isFramework = !!(deps.next || deps.vite || deps['@vitejs/plugin-react'] || deps['@sveltejs/kit']);
        const hasProductionBuild = manifests.hasProductionBuild === true;
        const script = isFramework && scripts.dev
            ? 'dev'
            : isFramework && !scripts.dev && deps.next
                ? null
                : scripts.start && (!isFramework || hasProductionBuild)
                    ? 'start'
                    : scripts.dev ? 'dev'
                        : scripts.serve ? 'serve'
                            : scripts.preview ? 'preview' : null;
        let command;
        if (script) command = _scriptCommand(packageManager, script);
        else if (isFramework && deps.next) command = { cmd: 'npx', args: ['next', 'dev'] };
        else if (isFramework && deps.vite) command = { cmd: 'npx', args: ['vite'] };
        else if (isFramework && deps['@vitejs/plugin-react']) command = { cmd: 'npx', args: ['vite'] };
        else if (isFramework && deps['@sveltejs/kit']) command = { cmd: 'npx', args: ['vite', 'dev'] };
        else return null;
        return {
            ...command,
            label: `${command.cmd} ${command.args.join(' ')}`,
            readyLog: deps.next ? 'ready' : deps.vite ? 'Local:' : null,
        };
    }

    let command;
    switch (profiles.primary) {
        case 'python':
            if (hasFile(manifests, 'manage.py')) {
                command = { cmd: 'python', args: ['manage.py', 'runserver', '127.0.0.1:8000'] };
            } else if (hasFile(manifests, 'app/main.py')) {
                command = { cmd: 'python', args: ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', '8000'] };
            } else if (hasFile(manifests, 'main.py')) {
                command = { cmd: 'python', args: ['-m', 'uvicorn', 'main:app', '--host', '127.0.0.1', '--port', '8000'] };
            }
            break;
        case 'rust':
            command = { cmd: 'cargo', args: ['run'] };
            break;
        case 'go':
            command = { cmd: 'go', args: ['run', '.'] };
            break;
        case 'java':
            if (manifests.springBoot) command = { cmd: 'mvn', args: ['spring-boot:run'] };
            break;
        case 'php':
            if (hasFile(manifests, 'public/index.php')) {
                command = { cmd: 'php', args: ['-S', '127.0.0.1:8000', '-t', 'public'] };
            } else if (hasFile(manifests, 'index.php')) {
                command = { cmd: 'php', args: ['-S', '127.0.0.1:8000'] };
            }
            break;
        case 'ruby':
            if (hasFile(manifests, 'app.rb')) command = { cmd: 'bundle', args: ['exec', 'ruby', 'app.rb'] };
            break;
        default:
            return null;
    }
    return command
        ? { ...command, label: `${command.cmd} ${command.args.join(' ')}`, readyLog: null }
        : null;
}

export function isServerProjectType(projectType) {
    return ['web_app', 'dashboard', 'mobile_app', 'api', 'game']
        .includes(String(projectType || '').toLowerCase());
}

export function isRuntimeProjectType(projectType) {
    return ['web_app', 'dashboard', 'mobile_app', 'api', 'game', 'cli_tool']
        .includes(String(projectType || '').toLowerCase());
}

export const __testing = {
    detectLanguageProfiles,
    resolveInstall,
    resolveBuildCheck,
    resolveDevCommand,
    isServerProjectType,
    isRuntimeProjectType,
};
