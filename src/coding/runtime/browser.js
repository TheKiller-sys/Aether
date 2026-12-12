export async function getPlaywright(deps) {
    if (deps.playwrightModule) return deps.playwrightModule.chromium;
    if (deps.metrics.playwrightAvailable === false) return null;
    const t0 = Date.now();
    try {
        const mod = await import('playwright');
        const chromium = mod.chromium || mod.default?.chromium;
        if (!chromium) { deps.metrics.playwrightAvailable = false; return null; }
        deps.setPlaywrightModule({ chromium });
        deps.metrics.playwrightAvailable = true;
        deps.metrics.playwrightLoadMs = Date.now() - t0;
        deps.log('ok', `playwright cargado (${deps.metrics.playwrightLoadMs}ms)`);
        return chromium;
    } catch (_) { deps.metrics.playwrightAvailable = false; return null; }
}

export async function browserProbe(baseUrl, routes, projectType, deps) {
    const chromium = await getPlaywright(deps);
    if (!chromium) return { ok:false, skipped:true, reason:'playwright_no_instalado', checks:[] };
    const checks = [];
    let browser;
    try {
        browser = await chromium.launch({ headless:true, timeout:30000 });
        const page = await browser.newPage({ viewport:{ width:deps.tuning('verifier.runtime.screenshotViewportWidth',1280), height:deps.tuning('verifier.runtime.screenshotViewportHeight',800) } });
        for (const route of routes) {
            const url = baseUrl.replace(/\/$/, '') + route;
            const c = { route, url, ok:false, consoleErrors:[], pageErrors:[], failedRequests:[], canvas:null, error:null };
            const onConsole = msg => { if (msg.type() === 'error') c.consoleErrors.push({ text:String(msg.text()).substring(0,500) }); };
            const onPageError = err => c.pageErrors.push({ message:String(err.message || err).substring(0,500), stack:String(err.stack || '').substring(0,1500) });
            const onRequestFailed = req => c.failedRequests.push({ url:String(req.url()).substring(0,500), errorText:String(req.failure()?.errorText || 'failed').substring(0,300) });
            page.on('console', onConsole); page.on('pageerror', onPageError); page.on('requestfailed', onRequestFailed);
            try {
                await page.goto(url, { waitUntil:'networkidle', timeout:Number(deps.tuning('verifier.runtime.browserGotoTimeoutMs',24000)) || 24000 });
                await page.waitForTimeout(700);
                if (String(projectType || '').toLowerCase() === 'game') c.canvas = await page.evaluate(() => {
                    const el = document.querySelector('canvas');
                    if (!el) return { present:false, width:0, height:0 };
                    const r = el.getBoundingClientRect();
                    return { present:true, width:Math.round(r.width), height:Math.round(r.height) };
                });
            } catch (err) { c.error = err.message; }
            finally { page.off('console',onConsole); page.off('pageerror',onPageError); page.off('requestfailed',onRequestFailed); }
            const isGame = String(projectType || '').toLowerCase() === 'game';
            c.ok = !c.error && c.consoleErrors.length === 0 && c.pageErrors.length === 0 && c.failedRequests.length === 0 && (!isGame || (c.canvas?.present && c.canvas.width > 0 && c.canvas.height > 0));
            checks.push(c);
        }
    } finally { if (browser) try { await browser.close(); } catch (_) {} }
    return { ok:checks.every(c=>c.ok), skipped:false, checks };
}

export async function captureScreenshots(baseUrl, routes, projectRoot, runId, deps) {
    const chromium = await getPlaywright(deps);
    if (!chromium) return { ok:false, skipped:true, reason:'playwright_no_instalado (npm i playwright && npx playwright install chromium)', screenshots:[] };
    const outDir = deps.path.join(projectRoot,'.aether','screenshots',runId);
    if (!deps.fs.existsSync(outDir)) deps.fs.mkdirSync(outDir,{recursive:true});
    const screenshots=[]; let browser; const t0=Date.now(); let aborted=false;
    const globalTimeoutMs=deps.globalScreenshotTimeoutMs();
    const globalTimer=setTimeout(()=>{aborted=true;},globalTimeoutMs); globalTimer.unref?.();
    try {
        browser=await chromium.launch({headless:true,timeout:30000});
        const page=await browser.newPage({viewport:{width:1280,height:800},userAgent:'aethercode-runtime-verifier/1.2'});
        for (const route of routes) {
            if (aborted) { screenshots.push({route,error:'global_timeout'}); deps.metrics.screenshotsFailed++; break; }
            const safeName=(route==='/'?'home':route.replace(/[^a-z0-9]+/gi,'_').replace(/^_+|_+$/g,''))+'.png';
            const filePath=deps.path.join(outDir,safeName);
            const url=baseUrl.replace(/\/$/,'')+route;
            try {
                const gotoPromise=page.goto(url,{waitUntil:'networkidle',timeout:20000});
                const abortPromise=new Promise((_,reject)=>{
                    const check=setInterval(()=>{if(aborted){clearInterval(check);reject(new Error('global_timeout'));}},200);
                    gotoPromise.finally(()=>clearInterval(check)).catch(()=>{});
                });
                await Promise.race([gotoPromise,abortPromise]);
                await page.screenshot({path:filePath,fullPage:true});
                screenshots.push({route,file:safeName,path:filePath,bytes:deps.fs.statSync(filePath).size});
                deps.metrics.screenshotsTaken++;
            } catch (err) {
                deps.metrics.screenshotsFailed++;
                screenshots.push({route,error:err.message});
                deps.log('warn',`screenshot ${route} failed: ${err.message}`);
            }
        }
    } finally {
        clearTimeout(globalTimer);
        if(browser) try{await browser.close();}catch(_){}
    }
    try {
        const indexPath=deps.path.join(outDir,'_index.json');
        deps.fs.writeFileSync(indexPath,JSON.stringify(screenshots.filter(s=>s&&!s.error&&s.file).map(s=>({file:s.file,route:s.route,bytes:s.bytes||0})),null,2),'utf8');
    } catch(_) {}
    return {ok:screenshots.every(s=>!s.error),screenshots,outputDir:outDir,durationMs:Date.now()-t0,globalTimeoutHit:aborted};
}
