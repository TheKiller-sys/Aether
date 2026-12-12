$ErrorActionPreference = 'Continue'
Set-Location 'D:\Projects\Tests\AetherCode-main'
$script:fallos = @()

function Step($name, [scriptblock]$cmd) {
    Write-Host "`n=== $name ===" -ForegroundColor Cyan
    $global:LASTEXITCODE = 0
    try { & $cmd } catch { Write-Host $_ -ForegroundColor Red; $global:LASTEXITCODE = 1 }
    if ($LASTEXITCODE -ne 0) {
        Write-Host "FALLO en: $name (exit $LASTEXITCODE)" -ForegroundColor Red
        $script:fallos += "$name (exit $LASTEXITCODE)"
    }
}

Step '1. Guarda de imports'          { npm run check:imports }
Step '2. Mojibake (solo informe)'    { node scripts\dev\fix-mojibake.mjs }

$tests = @(
    'eventbus-prefix', 'spawn-tdz', 'tsc-resolver', 'tsc-resolver-native',
    'llm-openai-params', 'busy-watchdog', 'paused-runs-init',
    'launch-guard-coverage', 'work-plan-launch', 'tool-handlers-smoke',
    'trace-verify-typing'
)
foreach ($t in $tests) {
    Step "3. Test $t" { node --test "tests\unit\$t.test.js" }
}

Step '4. Suite completa'             { node --test tests\unit\ }
Step '5a. npm install (ESLint 9)'    { npm install }
Step '5b. Lint'                      { npm run lint }
Step '6. Verify'                     { npm run verify }

Write-Host "`n=== RESUMEN ===" -ForegroundColor Cyan
if ($script:fallos.Count -eq 0) {
    Write-Host 'TODO OK' -ForegroundColor Green
} else {
    Write-Host "$($script:fallos.Count) paso(s) con fallo:" -ForegroundColor Red
    $script:fallos | ForEach-Object { Write-Host " - $_" -ForegroundColor Red }
}
