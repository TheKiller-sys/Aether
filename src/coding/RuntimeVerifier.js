// Runtime verification orchestrator. Phase implementations live in ./runtime/*.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { tuning } from '../config/tuning.js';
import {
    detectLanguageProfiles,
    isRuntimeProjectType,
    isServerProjectType,
    resolveBuildCheck,
    resolveInstall,
} from './LanguageProfiles.js';
import { verifyImports, IGNORED_DIRS, SOURCE_EXT, IMPORT_SOURCE_EXT, IMPORT_PATTERNS, EXTENSIONS_TO_TRY } from './runtime/imports.js';
import { execCommand, runInstall, killProcessGroup, waitProcessDead, isUnix } from './runtime/install.js';
import { runBuildCheck, parseCompileErrors } from './runtime/build.js';
import { cliProbe, resolveCliSmoke } from './runtime/cli.js';
import {
    startServer, stopServer, projectPortRange, discoverRoutes, httpCheck, detectDevCommand,
} from './runtime/server.js';
import { browserProbe, captureScreenshots, getPlaywright } from './runtime/browser.js';

const PORT_RANGE_START = 3001;
const PORT_RANGE_END = 3006;
const SCREENSHOT_TIMEOUT_MS = 20000;

function log(level, msg) {
    const prefix = level === 'error' ? '❌' : level === 'warn' ? '⚠️' : level === 'ok' ? '✅' : '🔬';
    try { console.log(`${prefix} [runtime] ${msg}`); } catch (_) {}
}
function isMissingPlaywrightBrowser(error) {
    return /Executable doesn't exist|npx\s+playwright\s+install|playwright install/i.test(String(error?.message || error || ''));
}
function installTimeoutMs() {
    const v = Number(tuning('verifier.runtime.installTimeoutMs', 240000));
    return Number.isFinite(v) && v > 0 ? v : 240000;
}
function startupTimeoutMs() {
    const v = Number(tuning('verifier.runtime.startupTimeoutMs', 45000));
    return Number.isFinite(v) && v > 0 ? v : 45000;
}
function httpTimeoutMs() {
    const v = Number(tuning('verifier.runtime.httpTimeoutMs', 12000));
    return Number.isFinite(v) && v > 0 ? v : 12000;
}
function globalScreenshotTimeoutMs() {
    const v = Number(tuning('verifier.runtime.globalScreenshotTimeoutMs', 120000));
    return Number.isFinite(v) && v > 0 ? v : 120000;
}
function polyglotEnabled() { return tuning('coding.polyglotEnabled', false) === true; }

function languageManifests(projectRoot) {
    const has = file => fs.existsSync(path.join(projectRoot, file));
    let packageJson = {};
    if (has('package.json')) {
        try { packageJson = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8')); } catch (_) {}
    }
    let denoTasks = {};
    for (const file of ['deno.json', 'deno.jsonc']) {
        if (!has(file)) continue;
        try {
            const raw = fs.readFileSync(path.join(projectRoot, file), 'utf8').replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
            denoTasks = JSON.parse(raw).tasks || {};
        } catch (_) {}
        break;
    }
    return {
        has, packageJson, denoTasks,
        packageManager: has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lockb') || has('bun.lock') ? 'bun' : 'npm',
        hasProductionBuild: has('.next') || has('dist') || has('build') || has('.svelte-kit/output'),
    };
}

function runningInDocker() {
    if (process.env.AETHER_IN_DOCKER !== undefined) return process.env.AETHER_IN_DOCKER === '1';
    return tuning('sandbox.inDocker', fs.existsSync('/.dockerenv'));
}
function copyProject(srcRoot, dstRoot) {
    const skipped = new Set(['node_modules','.next','dist','build','.turbo','.git','.aether','coverage','target','out','__pycache__','.venv','venv','.cache','.output']);
    const walk = (src, dst) => {
        fs.mkdirSync(dst, { recursive:true });
        for (const entry of fs.readdirSync(src, { withFileTypes:true })) {
            if (skipped.has(entry.name) || entry.name === '.env' || entry.name.startsWith('.env.')) continue;
            const source = path.join(src, entry.name), target = path.join(dst, entry.name);
            if (entry.isDirectory()) walk(source,target);
            else if (entry.isFile()) fs.copyFileSync(source,target);
        }
    };
    walk(srcRoot,dstRoot);
}
function copyScreenshotsBack(tempRoot, realRoot, runId) {
    const tempShots = path.join(tempRoot,'.aether','screenshots',runId);
    if (!fs.existsSync(tempShots)) return 0;
    const realShots = path.join(realRoot,'.aether','screenshots',runId);
    fs.mkdirSync(realShots,{recursive:true});
    let copied=0;
    for (const file of fs.readdirSync(tempShots,{withFileTypes:true})) {
        if (!file.isFile()) continue;
        fs.copyFileSync(path.join(tempShots,file.name),path.join(realShots,file.name)); copied++;
    }
    return copied;
}

class RuntimeVerifier {
    constructor() {
        this.metrics = { verifications:0, importsChecked:0, importErrors:0, installsRun:0, serversStarted:0, serversFailed:0, serverKillFailed:0, httpChecks:0, httpErrors:0, screenshotsTaken:0, screenshotsFailed:0, playwrightAvailable:null, playwrightLoadMs:0 };
        this._activeServer=null;
        this._initialized=false;
        this._playwrightModule=null;
    }

    deps(extra = {}) {
        return {
            fs, path, tuning, log, metrics:this.metrics, polyglotEnabled,
            languageManifests, resolveInstall, resolveBuildCheck,
            installTimeoutMs, startupTimeoutMs, httpTimeoutMs, globalScreenshotTimeoutMs,
            killProcessGroup, waitProcessDead,
            get playwrightModule() { return extra.playwrightModule; },
            setPlaywrightModule: mod => { this._playwrightModule = mod; },
            setActiveServer: server => { this._activeServer = server; },
            exec: (cmd,args,cwd,timeout) => this._exec(cmd,args,cwd,timeout),
            ...extra,
        };
    }

    async initialize() {
        this._initialized=true;
        log('ok', `RuntimeVerifier V1.2 inicializado · screenshots=${tuning('verifier.runtime.enableScreenshots',true)?'ON':'OFF'} · maxFixAttempts=${tuning('verifier.runtime.maxAutoFixAttempts',7)} · installTimeout=${installTimeoutMs()}ms · startupTimeout=${startupTimeoutMs()}ms`);
    }

    async verify(opts={}) {
        const { projectRoot, projectType='web_app', stack={}, runId='unknown', skipInstall=false, skipServer=false, skipVisual=false, skipBuildCheck=false, polyglotEnabled: enabled=polyglotEnabled() } = opts;
        if (!projectRoot) throw new Error('projectRoot requerido');
        this.metrics.verifications++;
        const t0=Date.now();
        const result={ ok:false, runId, projectRoot, projectType, stack, checks:{staticImports:null,install:null,serverStartup:null,http:null,browser:null,cli:null,visual:null}, errors:[], warnings:[], suggestions:[], durationMs:0, startedAt:Date.now(), wasFixed:false, skippedServer:false };
        let serverInfo=null, verifyRoot=projectRoot, tempDir=null;
        try {
            const needsRuntime=isRuntimeProjectType(projectType);
            if (!skipServer && needsRuntime && runningInDocker()) {
                const safeRunId=String(runId).replace(/[^a-zA-Z0-9_-]/g,'_');
                tempDir=fs.mkdtempSync(path.join(os.tmpdir(),`aether-verify-${safeRunId}-`));
                copyProject(projectRoot,tempDir); verifyRoot=tempDir;
                log('info',`verify: Docker mode -> tempdir ${tempDir} (node_modules aislado del volumen)`);
            }

            try {
                result.checks.staticImports=this._verifyImports(verifyRoot);
                if (!result.checks.staticImports.ok) for (const m of result.checks.staticImports.missing) result.errors.push({type:'import_missing',message:`Import no resuelto: "${m.specifier}" en ${m.from} (línea ${m.line})`,from:m.from,specifier:m.specifier,line:m.line,resolvedTried:m.tried});
            } catch (err) { log('warn',`static imports check throw: ${err.message}`); result.warnings.push(`Static imports check falló: ${err.message}`); }

            if (!skipServer && needsRuntime && !isServerProjectType(projectType)) {
                if (tuning('verifier.runtime.enableCliProbe',true)) {
                    try {
                        result.checks.cli=await this._cliProbe(verifyRoot,stack);
                        if (!result.checks.cli.ok) result.errors.push({type:'cli_smoke_failed',message:'El programa no pasó la prueba de ejecución (smoke)',command:result.checks.cli.command,failures:result.checks.cli.failures});
                    } catch (err) { result.errors.push({type:'cli_throw',message:err.message}); }
                }
                return this._finalize(result,t0,projectRoot,runId);
            }
            if (skipServer || !needsRuntime) { result.skippedServer=true; return this._finalize(result,t0,projectRoot,runId); }

            const manifests=languageManifests(verifyRoot);
            const installPlan=enabled ? resolveInstall(manifests) : fs.existsSync(path.join(verifyRoot,'package.json')) ? {cmd:'npm',args:['install','--no-audit','--no-fund']} : null;
            const isNodeInstall=!installPlan || ['npm','pnpm','yarn','bun'].includes(installPlan.cmd);
            const alreadyInstalled=isNodeInstall && fs.existsSync(path.join(verifyRoot,'node_modules'));
            if (installPlan && !alreadyInstalled && !skipInstall) {
                try {
                    log('info',`install starting (runId=${runId})`);
                    result.checks.install=await this._runInstall(verifyRoot);
                    if (!result.checks.install.ok) result.errors.push({type:'install_failed',message:'install de dependencias falló',stderr:(result.checks.install.stderr||'').substring(0,4000),stdout:(result.checks.install.stdout||'').substring(0,2000)});
                    else log('ok',`install OK (${result.checks.install.durationMs}ms)`);
                } catch (err) { result.errors.push({type:'install_throw',message:err.message}); }
            }
            if (result.errors.some(e=>e.type==='install_failed'||e.type==='install_throw')) return this._finalize(result,t0,projectRoot,runId);

            if (!skipBuildCheck) try {
                const bc=await this._runBuildCheck(verifyRoot,enabled);
                result.checks.build=bc;
                if (bc&&!bc.skipped) {
                    if (bc.errors?.length>0) {
                        for (const e of bc.errors) result.errors.push({type:e.isSyntax?'build_syntax_error':'build_type_error',message:`[${e.file}:${e.line}:${e.column}] ${e.message}`,file:e.file,line:e.line,column:e.column,code:e.code||null,isSyntax:!!e.isSyntax});
                        if (bc.hasSyntaxErrors && tuning('verifier.runtime.skipStartupOnSyntaxError',true)) return this._finalize(result,t0,projectRoot,runId);
                    } else if (!bc.ok) {
                        const kind=bc.timedOut?'build_timeout':'build_failed';
                        result.errors.push({type:kind,message:`Build falló sin errores parseables (${bc.cmd}) exit=${bc.exitCode} timedOut=${bc.timedOut}`,file:null,line:null,column:null,code:bc.timedOut?'BUILD_TIMEOUT':'BUILD_FAILED',isSyntax:false,stderr:(bc.stderr||'').substring(0,4000),stdout:(bc.stdout||'').substring(0,2000)});
                        if (bc.timedOut) return this._finalize(result,t0,projectRoot,runId);
                    }
                }
            } catch (err) { log('warn','build check throw: '+err.message); }

            let serverAttempt=0;
            const {start:portStart,end:portEnd}=projectPortRange(this.deps());
            const maxAttempts=Math.max(1,portEnd-portStart+1), triedPorts=new Set();
            while (serverAttempt<maxAttempts) {
                serverAttempt++;
                try {
                    serverInfo=await this._startServer(verifyRoot,stack,enabled,{excludePorts:[...triedPorts]});
                    if (serverInfo.ok||!serverInfo.eaddrinuse) break;
                    if (serverInfo.attemptedPort) triedPorts.add(serverInfo.attemptedPort);
                    await new Promise(r=>setTimeout(r,500));
                } catch (err) { result.errors.push({type:'server_startup_throw',message:err.message}); break; }
            }
            result.checks.serverStartup=serverInfo;
            if (!serverInfo?.ok&&!result.errors.some(e=>e.type==='server_startup_throw')) result.errors.push({type:'server_startup_failed',message:serverInfo?.error||'Servidor no arrancó',attemptedPort:serverInfo?.attemptedPort,stderr:(serverInfo?.stderr||'').substring(0,4000),stdout:(serverInfo?.stdout||'').substring(0,3000),command:serverInfo?.command||null});

            if (serverInfo?.ok&&serverInfo.url) {
                const routes=this._discoverRoutes(verifyRoot,stack);
                try {
                    result.checks.http=await this._httpCheck(serverInfo.url,routes);
                    if (!result.checks.http.ok) for (const c of result.checks.http.checks) {
                        if (c.ok) continue;
                        const ps=this._parseBrowserStack([c.bodySnippet,c.extractedText,serverInfo.stdout,serverInfo.stderr].filter(Boolean).join('\n'));
                        result.errors.push({type:c.empty?'http_empty_body':'http_error',message:c.empty?`Página renderizó vacía: ${c.url} (${c.bodyLength} bytes)`:`HTTP ${c.status} en ${c.url}${c.error?` (${c.error})`:''}`,file:ps.file?path.resolve(verifyRoot,ps.file.replace(/\\/g,'/')).replace(/\\/g,'/'):null,line:ps.line,column:ps.column,url:c.url,status:c.status,bodySnippet:c.bodySnippet,extractedText:c.extractedText,error:c.error,stdout:(serverInfo.stdout||'').substring(0,4000),stderr:(serverInfo.stderr||'').substring(0,4000),redirects:c.redirects||0});
                    }
                } catch (err) { result.errors.push({type:'http_throw',message:err.message}); }

                if (!skipVisual&&tuning('verifier.runtime.enableBrowserProbe',true)) try {
                    const max=Number(tuning('verifier.runtime.maxBrowserRoutes',10))||10;
                    result.checks.browser=await this._browserProbe(serverInfo.url,routes.slice(0,max),{projectType});
                    if (result.checks.browser?.skipped&&result.checks.browser.reason==='playwright_no_instalado') { this.metrics.playwrightAvailable=false; result.warnings.push('Playwright no está instalado; se omite la comprobación del navegador.'); }
                    else if (result.checks.browser?.skipped&&tuning('verifier.runtime.requireBrowserOkForCompletion',true)) result.errors.push({type:'browser_probe_skipped',message:`Browser probe omitido: ${result.checks.browser.reason}`});
                    else if (result.checks.browser&&!result.checks.browser.skipped&&!result.checks.browser.ok) for (const c of result.checks.browser.checks) {
                        if (c.ok) continue;
                        for (const pe of c.pageErrors) { const ps=this._parseBrowserStack(pe.stack||pe.message); result.errors.push({type:'browser_page_error',message:`Error JS en ${c.url}: ${pe.message}`,file:ps.file,line:ps.line,url:c.url,stack:pe.stack||null}); }
                        for (const ce of c.consoleErrors) result.errors.push({type:'browser_console_error',message:`Console error en ${c.url}: ${ce.text}`,file:null,line:null,url:c.url});
                        for (const fr of c.failedRequests) result.errors.push({type:'browser_request_failed',message:`Request falló en ${c.url}: ${fr.url} (${fr.errorText})`,file:null,line:null,url:c.url});
                        if (c.error) result.errors.push({type:'browser_navigation_failed',message:`Navegación falló en ${c.url}: ${c.error}`,file:null,line:null,url:c.url});
                        if (String(projectType||'').toLowerCase()==='game'&&c.canvas!==null&&!(c.canvas.present&&c.canvas.width>0&&c.canvas.height>0)) result.errors.push({type:'game_canvas_missing',message:`El juego no renderiza un <canvas> visible en ${c.url}`,file:null,line:null,url:c.url});
                    }
                } catch (err) {
                    const message=`Browser probe falló: ${err.message}`;
                    if (isMissingPlaywrightBrowser(err)) { this.metrics.playwrightAvailable='missing_browser'; result.warnings.push(`${message}. Instala el navegador con "npx playwright install".`); }
                    else if (tuning('verifier.runtime.requireBrowserOkForCompletion',true)) result.errors.push({type:'browser_probe_failed',message}); else result.warnings.push(message);
                }

                if (result.checks.http&&!result.checks.http.ok&&serverInfo) {
                    const parsed=parseCompileErrors((serverInfo.stdout||'')+'\n'+(serverInfo.stderr||''),verifyRoot);
                    for (const pe of parsed) if (!result.errors.find(e=>e.type==='compile_error'&&e.file===pe.file&&e.line===pe.line)) result.errors.push({type:'compile_error',message:`[${pe.file}:${pe.line}:${pe.column}] ${pe.message}`,file:pe.file,line:pe.line,column:pe.column,rawSnippet:pe.rawSnippet});
                }
                if (!skipVisual&&tuning('verifier.runtime.enableScreenshots',true)) try {
                    const max=tuning('verifier.runtime.maxScreenshots',10);
                    result.checks.visual=await this._captureScreenshots(serverInfo.url,routes.slice(0,max),verifyRoot,runId);
                    if (result.checks.visual?.skipped) result.warnings.push(`Screenshots omitidos: ${result.checks.visual.reason}`);
                } catch (err) {
                    log('warn',`screenshots throw: ${err.message}`);
                    if (isMissingPlaywrightBrowser(err)) { this.metrics.playwrightAvailable='missing_browser'; result.warnings.push(`Screenshots omitidos: falta el navegador de Playwright. Instala con "npx playwright install".`); }
                    else result.warnings.push(`Screenshots fallaron: ${err.message}`);
                }
            }
        } catch (err) { result.errors.push({type:'verify_throw',message:err.message}); }
        finally {
            if (serverInfo?.pid) await this._stopServer(serverInfo.pid);
            if (tempDir) {
                try { const copied=copyScreenshotsBack(tempDir,projectRoot,runId); if(copied>0)log('info',`verify: ${copied} screenshots copiados de tempdir al proyecto`); }
                catch(err){result.warnings.push(`No se pudieron copiar screenshots al proyecto: ${err.message}`);}
                try{fs.rmSync(tempDir,{recursive:true,force:true});}catch(err){result.warnings.push(`No se pudo limpiar tempdir de verificación: ${err.message}`);}
            }
        }
        return this._finalize(result,t0,projectRoot,runId);
    }

    _finalize(result,t0,projectRoot,runId) {
        result.ok=result.errors.length===0; result.durationMs=Date.now()-t0;
        try{this._saveVerificationToDisk(result,projectRoot,runId);}catch(_){}
        return result;
    }
    _saveVerificationToDisk(result,projectRoot,runId) {
        if(!projectRoot||!runId)return;
        const dir=path.join(projectRoot,'.aether','verifications'); if(!fs.existsSync(dir))fs.mkdirSync(dir,{recursive:true});
        const sanitized=JSON.parse(JSON.stringify(result)); delete sanitized.projectRoot; delete sanitized.stack;
        if(sanitized.checks?.visual?.screenshots&&Array.isArray(sanitized.checks.visual.screenshots)) sanitized.checks.visual.screenshots=sanitized.checks.visual.screenshots.map(s=>{if(!s||s.error)return s;const{path:_abs,...rest}=s;return rest;});
        const file=path.join(dir,`${runId}.json`),tmp=file+'.tmp';
        try {
            fs.writeFileSync(tmp,JSON.stringify(sanitized,null,2),'utf8');
            fs.renameSync(tmp,file);
        } catch (err) {
            try{fs.unlinkSync(tmp);}catch(_){}
            throw err;
        }
    }

    _verifyImports(projectRoot){return verifyImports(projectRoot,{fs,log,metrics:this.metrics});}
    async _runInstall(projectRoot){return runInstall(projectRoot,this.deps());}
    _exec(cmd,args,cwd,timeoutMs){return execCommand(cmd,args,cwd,timeoutMs,this.deps());}
    async _runBuildCheck(projectRoot,enabled=polyglotEnabled()){return runBuildCheck(projectRoot,enabled,this.deps());}
    async _cliProbe(projectRoot,stack={}){return cliProbe(projectRoot,stack,this.deps());}
    async _startServer(projectRoot,stack={},enabled=polyglotEnabled(),options={}){return startServer(projectRoot,stack,enabled,options,this.deps());}
    async _stopServer(pid){return stopServer(pid,this.deps());}
    _discoverRoutes(projectRoot,stack){return discoverRoutes(projectRoot,stack,this.deps());}
    _detectDevCommand(projectRoot,enabled=polyglotEnabled()){return detectDevCommand(projectRoot,enabled,this.deps());}
    async _httpCheck(baseUrl,routes){return httpCheck(baseUrl,routes,this.deps());}
    async _browserProbe(baseUrl,routes,{projectType='web_app'}={}){return browserProbe(baseUrl,routes,projectType,this.deps({playwrightModule:this._playwrightModule}));}
    async _getPlaywright(){return getPlaywright(this.deps({playwrightModule:this._playwrightModule}));}
    async _captureScreenshots(baseUrl,routes,projectRoot,runId){return captureScreenshots(baseUrl,routes,projectRoot,runId,this.deps({playwrightModule:this._playwrightModule}));}
    _parseBrowserStack(stack){
        if(!stack)return{};
        const text=String(stack);
        let m=text.match(/(?:https?:\/\/[^/\s]+)?([A-Za-z]:[^\s:)]+\.[cm]?[jt]sx?):(\d+):(\d+)/i)||text.match(/(?:at\s+)?([^\s:(]+\.(?:tsx?|jsx?|mjs|cjs)):(\d+):(\d+)/);
        return m?{file:m[1].replace(/^webpack:\/\/[^/]*\//,''),line:+m[2],column:+m[3]}:{};
    }
    _parseCompileErrors(text,projectRoot=null){return parseCompileErrors(text,projectRoot);}
    _resolveCliSmoke(projectRoot,manifests){return resolveCliSmoke(projectRoot,manifests);}

    getState(){return{initialized:this._initialized,metrics:{...this.metrics},activeServer:this._activeServer,screenshotsEnabled:tuning('verifier.runtime.enableScreenshots',true),playwrightAvailable:this.metrics.playwrightAvailable,config:{installTimeoutMs:installTimeoutMs(),startupTimeoutMs:startupTimeoutMs(),httpTimeoutMs:httpTimeoutMs(),globalScreenshotTimeoutMs:globalScreenshotTimeoutMs()}};}
    update(){return this.getState();}
    updateSlow(){}
    reset(){if(this._activeServer?.pid)this._stopServer(this._activeServer.pid).catch(()=>{});this._playwrightModule=null;this.metrics={verifications:0,importsChecked:0,importErrors:0,installsRun:0,serversStarted:0,serversFailed:0,serverKillFailed:0,httpChecks:0,httpErrors:0,screenshotsTaken:0,screenshotsFailed:0,playwrightAvailable:null,playwrightLoadMs:0};this._initialized=false;}
    exportData(){return this.getState();}
    importData(){return true;}
    applyModulation(){return false;}
    handleSituation(){}
    emergencyProtocol(){if(this._activeServer?.pid){killProcessGroup(this._activeServer.pid,'SIGTERM');setTimeout(()=>killProcessGroup(this._activeServer.pid,'SIGKILL'),1000).unref?.();}}
}

export const runtimeVerifier=new RuntimeVerifier();
export const __testing={_killProcessGroup:killProcessGroup,_waitProcessDead:waitProcessDead,_isUnix:isUnix,IGNORED_DIRS,SOURCE_EXT,IMPORT_SOURCE_EXT,IMPORT_PATTERNS,EXTENSIONS_TO_TRY,MAX_REDIRECTS:3,SCREENSHOT_TIMEOUT_MS};
