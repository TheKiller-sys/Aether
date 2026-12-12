import { envBool, envInt } from './env.js';

export const VERIFIER_TUNING = {
    enableSyntax: envBool('AGENT_ENABLE_SYNTAX_CHECK', true),
    syntax: {
        tscTimeoutMs: envInt('AGENT_SYNTAX_TSC_TIMEOUT_MS', 120000),
        maxJsFiles: envInt('AGENT_SYNTAX_MAX_JS_FILES', 500),
        scanPlainJs: envBool('AGENT_SYNTAX_SCAN_PLAIN_JS', false),
    },
    enableLinter: envBool('AGENT_ENABLE_LINTER', true),
    enableTests: envBool('AGENT_ENABLE_TESTS', true),
    testTimeoutMs: envInt('AGENT_TEST_TIMEOUT_MS', 300000),
    linterTimeoutMs: envInt('AGENT_LINTER_TIMEOUT_MS', 120000),
    maxVerifyFixAttempts: envInt('AGENT_VERIFY_FIX_ATTEMPTS', 7),
    maxLinterOutputLines: 200,
    maxTestOutputLines: 500,
    investigation: {
        enabled: envBool('AGENT_INVESTIGATION_ENABLED', true),
        maxAttempts: envInt('AGENT_INVESTIGATION_MAX_ATTEMPTS', 6),
        perspectiveLadder: envBool('AGENT_INVESTIGATION_PERSPECTIVE_LADDER', true),
        maxPerspectiveLevel: envInt('AGENT_INVESTIGATION_MAX_PERSPECTIVE_LEVEL', 5),
    },

    assets: {
        enabled: envBool('AGENT_VERIFIER_ASSETS', true),
        strict: envBool('AGENT_VERIFIER_ASSETS_STRICT', true),
        maxFiles: envInt('AGENT_VERIFIER_ASSETS_MAX_FILES', 200),
        maxErrors: envInt('AGENT_VERIFIER_ASSETS_MAX_ERRORS', 20),
    },

    runtime: {
        enabled: envBool('AGENT_RUNTIME_VERIFY_ENABLED', true),
        skipStartupOnSyntaxError: envBool('AGENT_VERIFIER_SKIP_ON_SYNTAX', true),
        maxAutoFixAttempts: envInt('AGENT_RUNTIME_MAX_FIX_ATTEMPTS', 7),
        installTimeoutMs: envInt('AGENT_RUNTIME_INSTALL_TIMEOUT_MS', 240000),
        buildTimeoutMs: envInt('AGENT_RUNTIME_BUILD_TIMEOUT_MS', 180000),
        startupTimeoutMs: envInt('AGENT_RUNTIME_STARTUP_TIMEOUT_MS', 45000),
        httpTimeoutMs: envInt('AGENT_RUNTIME_HTTP_TIMEOUT_MS', 12000),
        maxRoutes: envInt('AGENT_RUNTIME_MAX_ROUTES', 20),
        perspectiveLadder: envBool('AGENT_PERSPECTIVE_LADDER', true),
        maxPerspectiveLevel: envInt('AGENT_MAX_PERSPECTIVE_LEVEL', 5),
        maxPreReadSteps: envInt('AGENT_MAX_PREREAD_STEPS', 5),

        enableBrowserProbe: envBool('AGENT_RUNTIME_BROWSER_PROBE', true),
        maxBrowserRoutes: envInt('AGENT_RUNTIME_MAX_BROWSER_ROUTES', 10),
        browserGotoTimeoutMs: envInt('AGENT_RUNTIME_BROWSER_GOTO_TIMEOUT_MS', 24000),
        enableCliProbe: envBool('AGENT_RUNTIME_CLI_PROBE', true),
        cliSmokeTimeoutMs: envInt('AGENT_RUNTIME_CLI_SMOKE_TIMEOUT_MS', 30000),
        requireBrowserOkForCompletion: envBool('AGENT_RUNTIME_REQUIRE_BROWSER_OK', true),

        enableScreenshots: envBool('AGENT_RUNTIME_SCREENSHOTS', true),
        maxScreenshots: envInt('AGENT_RUNTIME_MAX_SCREENSHOTS', 10),
        maxScreenshotsPerRoute: envInt('AGENT_RUNTIME_MAX_SCREENSHOTS_PER_ROUTE', 1),
        globalScreenshotTimeoutMs: envInt('AGENT_RUNTIME_SCREENSHOT_GLOBAL_TIMEOUT_MS', 120000),
        screenshotViewportWidth: envInt('AGENT_RUNTIME_VIEWPORT_WIDTH', 1280),
        screenshotViewportHeight: envInt('AGENT_RUNTIME_VIEWPORT_HEIGHT', 800),
    },
};
