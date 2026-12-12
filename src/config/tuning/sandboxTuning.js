import fs from 'fs';
import { envBool, envInt, envList, resolveWorkspaceRoot } from './env.js';

const WORKSPACE_ROOT = resolveWorkspaceRoot();
console.log(`📂 Workspace root: ${WORKSPACE_ROOT}`);

export const SANDBOX_TUNING = {
    workspaceRoot: WORKSPACE_ROOT,
    projectRoot: WORKSPACE_ROOT,

    probeWriteOnBoot: envBool('AGENT_PROBE_WRITE_ON_BOOT', true),
    allowAllBinaries: envBool('AGENT_ALLOW_ALL_BINARIES', false),
    // FIX(spawn-path): directorios permitidos para invocar binarios por ruta
    // absoluta. Vacío = cualquier directorio (solo se valida el basename contra
    // la allowlist). Definir la variable restringe a esos directorios.
    allowedBinDirs: envList('AGENT_ALLOWED_BIN_DIRS', []),
    strictMode: envBool('AGENT_SANDBOX_STRICT', false),

    catastrophicBlocklist: envList('AGENT_CATASTROPHIC_BLOCKLIST', [
        'mkfs', 'mkfs.ext4', 'mkfs.xfs', 'mkfs.btrfs',
        'shutdown', 'reboot', 'halt', 'poweroff',
        'init', 'systemctl', 'journalctl',
        'wipefs', 'fdisk', 'parted', 'gdisk',
    ]),

    shellAllowlist: envList('AGENT_SHELL_ALLOWLIST', [
        'npm', 'npx', 'pnpm', 'yarn', 'bun',
        'node', 'nodejs', 'deno',
        'python', 'python3', 'pip', 'pip3', 'pytest',
        'cargo', 'rustc', 'go', 'make', 'cmake', 'ninja', 'mingw32-make',
        // C/C++ toolchains (Windows/mingw/UCRT y Unix)
        'g++', 'gcc', 'clang', 'clang++', 'cl', 'ctest', 'ld', 'ar',
        ...(envBool('AGENT_POLYGLOT_ENABLED', false) ? ['composer', 'bundle', 'mvn', 'gradle'] : []),
        'git',
        'rg', 'grep', 'find',
        'ls', 'cat', 'head', 'tail', 'wc',
        'sort', 'uniq', 'diff', 'tr', 'cut',
        'mkdir', 'touch', 'cp', 'mv',
        'echo', 'pwd', 'which', 'basename', 'dirname', 'realpath',
        'lsof', 'ss', 'netstat',
        // FIX(allowlist-tools): comandos usados por el agente en diagnóstico,
        // inspección de procesos y utilidades de Windows/cmd.
        // Lectura e inspección
        'type', 'more', 'findstr', 'where', 'dir', 'tree',
        'stat', 'file', 'du', 'df',
        'sed', 'awk', 'xargs', 'tee', 'env', 'printenv',
        // Procesos y red
        'ps', 'tasklist', 'taskkill', 'ping', 'curl', 'wget',
        'hostname', 'whoami', 'ver', 'systeminfo',
        // Navegación / shell
        'cd', 'pushd', 'popd', 'set', 'setx', 'export',
        'cmd', 'powershell', 'pwsh',
        // Utilidades de proyecto
        'rimraf', 'npx', 'tsc', 'tsx', 'nodemon',
        // Compresión / archivos
        'tar', 'zip', 'unzip', 'gzip', 'gunzip',
        'chmod', 'ln', 'rmdir', 'rm',
        // Node / runtime inspect
        'node-gyp', 'npm-run-all', 'concurrently',
    ]),

    // FIX(timeouts): builds C++/CMake pasan de 120s. Default 300s, techo 600s.
    shellTimeoutMs: envInt('AGENT_SHELL_TIMEOUT_MS', 300000),
    maxShellTimeoutMs: envInt('AGENT_MAX_SHELL_TIMEOUT_MS', 600000),
    toolTimeoutMs: envInt('AGENT_TOOL_TIMEOUT_MS', 30000),

    // Límite de tamaño por archivo (lectura y escritura). 4 GB por defecto:
    // por encima de eso `fs.readFileSync` revienta el heap de Node.
    maxFileBytes: envInt('AGENT_MAX_FILE_BYTES', 4294967296),
    // Máximo de líneas devueltas por llamada a read_file / read_file_absolute.
    maxReadLines: envInt('AGENT_MAX_READ_LINES', 40000),
    // Máximo de caracteres devueltos en `content` por llamada. Evita que 40k
    // líneas largas generen strings de cientos de MB rumbo al LLM.
    maxReadChars: envInt('AGENT_MAX_READ_CHARS', 4000000),
    maxShellOutputBytes: envInt('AGENT_MAX_SHELL_OUTPUT_BYTES', 10485760),
    maxSearchResults: envInt('AGENT_MAX_SEARCH_RESULTS', 1000),
    maxDirDepth: envInt('AGENT_MAX_DIR_DEPTH', 20),

    auditShell: envBool('AGENT_AUDIT_SHELL', true),
    projectPortRangeStart: envInt('AGENT_PROJECT_PORT_START', 3001),
    projectPortRangeEnd: envInt('AGENT_PROJECT_PORT_END', 3006),
    inDocker: envBool('AETHER_IN_DOCKER', fs.existsSync('/.dockerenv')),

    trustedNpxPackages: envList('AGENT_TRUSTED_NPX_PACKAGES', [
        'prisma',
        'tsx', 'ts-node',
        'vite', 'vitest', 'jest',
        'eslint', 'prettier', 'biome', 'tsc', 'typescript',
        'tailwindcss', 'postcss', 'autoprefixer',
        'next', 'create-next-app',
        'create-vite', 'create-react-app',
        'playwright', 'playwright-core',
        'eslint-config-next',
        'nodemon', 'cross-env', 'rimraf',
        'concurrently', 'serve', 'http-server',
        'vercel', 'netlify-cli', 'wrangler',
        'turbo', 'nx', 'lerna',
        'changeset', 'semantic-release',
    ]),
};
