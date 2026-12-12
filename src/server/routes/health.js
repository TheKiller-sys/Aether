export function registerHealthRoute(app, dependencies, routeIndex) {
    const {
        APP_VERSION, aetherPersona, chatSessionManager, codingLoop, codingToolRegistry,
        conversationalOrchestrator, databaseManager, getWorkspaceRoot, llmBridge,
        proactiveCritic, projectContextLoader, projectManager, projectManifest,
        projectMemory, runtimeVerifier, selfCritic, systemCore, tuning,
    } = dependencies;
    switch (routeIndex) {
        case 0: {
            app.get('/health', (req, res) => {
                    try {
                        const pending = codingToolRegistry.listPendingActions?.() || [];
                        const loopState = codingLoop.getState?.() || {};
                        const awaitingRun = (loopState.pausedRuns || [])[0] || null;
                        const projects = projectManager.list?.() || [];
                        const manifests = projects.map(p => ({
                            id: p.id,
                            has: !!projectManifest.load(p.id, p.path),
                        }));
            
                        let filesRecentCount = 0;
                        try {
                            if (typeof projectMemory.getRecentFiles === 'function') {
                                filesRecentCount = projectMemory.getRecentFiles({
                                    sinceMs: 3600000, max: 100,
                                }).length;
                            }
                        } catch (_) {}
            
                        let personaHydratedSessions = 0;
                        try {
                            const ps = aetherPersona.getState?.() || {};
                            personaHydratedSessions = ps.hydratedSessions || 0;
                        } catch (_) {}
            
                        let schemaVersion = null;
                        try {
                            schemaVersion = databaseManager._schemaVersion ?? null;
                        } catch (_) {}
            
                        res.json({
                            ok: true,
                            ready: !!systemCore.initialized,
                            version: APP_VERSION,
                            schemaVersion,
                            running: systemCore.isRunning,
                            modulesReady: systemCore.initialized && systemCore.isRunning,
                            busy: systemCore.systemState?.busy || false,
                            phase: systemCore.systemState?.phase || 'idle',
                            llmConfigured: llmBridge.isConfigured(),
                            projectManagerReady: projectManager.isInitialized?.() || false,
                            activeProjectId: projectManager.isInitialized?.()
                                ? projectManager.getActiveId() : null,
                            cwd: projectManager.isInitialized?.()
                                ? projectManager.getActiveRoot() : getWorkspaceRoot(),
                            pendingCount: pending.length,
                            awaitingRunId: awaitingRun?.runId || null,
                            awaitingKind: awaitingRun?.kind || null,
                            awaitingQuestion: awaitingRun?.question || null,
                            awaitingActionId: awaitingRun?.pendingActionId || null,
                            projectsCount: projects.length,
                            manifestsPresent: manifests.filter(m => m.has).length,
                            manifestsMissing: manifests.filter(m => !m.has).length,
                            contextLoaderReady: !!projectContextLoader,
                            manifestReady: !!projectManifest,
                            personaReady: !!aetherPersona,
                            personaHydratedSessions,
                            orchestratorReady: !!conversationalOrchestrator,
                            runtimeVerifierReady: !!runtimeVerifier,
                            runtimeVerifierState: runtimeVerifier.getState(),
                            selfCriticReady: !!selfCritic,
                            proactiveCriticReady: !!proactiveCritic,
                            screenshotsEnabled: tuning('verifier.runtime.enableScreenshots', true),
                            filesRecentCount,
                            authEnabled: !!tuning('security.authToken', null),
                            trustProxy: tuning('security.trustProxy', false),
                            recentFilesCap: {
                                withContent: 5,
                                withoutContent: 200,
                                maxTotalBytesWithContent: 200000,
                                capPerFile: 20000,
                            },
                            uptimeMs: Date.now() - (systemCore._bootedAt || Date.now()),
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        default:
            throw new RangeError('Unknown health route index: ' + routeIndex);
    }
}
