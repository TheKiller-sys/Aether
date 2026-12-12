export function registerDiagnosticsRoute(app, dependencies, routeIndex) {
    const {
        APP_VERSION, _runDiagnostics, aetherPersona, chatSessionManager, codingLoop,
        codingToolRegistry, conversationalOrchestrator, databaseManager, editVerifier,
        llmBridge, proactiveCritic, projectArchitect, projectContextLoader, projectManager,
        projectManifest, reasoningTrace, runtimeVerifier, selfCritic, systemCore,
    } = dependencies;
    switch (routeIndex) {
        case 0: {
            app.get('/api/diagnostics', (req, res) => {
                    try {
                        const report = _runDiagnostics();
                        const loopState = codingLoop.getState();
                        const { initDiagnostics, ...modules } = report;
                        res.json({
                            ok: true,
                            version: APP_VERSION,
                            modules,
                            initDiagnostics,
                            loop: {
                                busy: loopState.busy,
                                currentRunId: loopState.currentRunId,
                                currentPhase: loopState.currentPhase,
                                currentMode: loopState.currentMode,
                                pausedRuns: loopState.pausedRuns.length,
                                metrics: loopState.metrics,
                            },
                            architect: projectArchitect.getState(),
                            llm: llmBridge.getState(),
                            project: projectManager.getState(),
                            chat: chatSessionManager.getState(),
                            persona: aetherPersona.getState(),
                            orchestrator: conversationalOrchestrator.getState(),
                            contextLoader: projectContextLoader.getState(),
                            manifest: projectManifest.getState(),
                            runtimeVerifier: runtimeVerifier.getState(),
                            editVerifier: editVerifier.getState(),
                            selfCritic: selfCritic.getState(),
                            proactiveCritic: proactiveCritic.getState(),
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 1: {
            app.get('/api/metrics', async (req, res) => {
                    try {
                        const state = systemCore.getState();
                        const m = state.modules || {};
                        const loop = m.codingLoop?.metrics || {};
                        const llm = llmBridge.getState();
                        const architect = m.projectArchitect?.metrics || {};
                        const planner = m.editPlanner?.metrics || {};
                        const tools = m.codingToolRegistry?.metrics || {};
                        const traces = m.reasoningTrace?.metrics || {};
                        const mem = m.projectMemory?.metrics || {};
                        const persona = aetherPersona.getState();
                        const orchestrator = conversationalOrchestrator.getState();
                        const contextLoader = projectContextLoader.getState();
                        const runtime = runtimeVerifier.getState();
                        const critic = selfCritic.getState();
                        const proactive = proactiveCritic.getState();
                        const chatStats = await databaseManager.getChatStats();
            
                        const runsTotal = loop.runsTotal || 0;
                        const runsCompleted = loop.runsCompleted || 0;
                        const successRate = runsTotal > 0 ? runsCompleted / runsTotal : 0;
            
                        const llmMetrics = llm.metrics || {};
                        const avgLatency = llmMetrics.successful > 0
                            ? llmMetrics.totalLatencyMs / llmMetrics.successful
                            : 0;
            
                        res.json({
                            ok: true,
                            version: APP_VERSION,
                            project: {
                                activeId: projectManager.getActiveId(),
                                activePath: projectManager.getActiveRoot(),
                                count: projectManager.list().length,
                                mode: projectManager.getMode(),
                            },
                            runs: {
                                total: runsTotal,
                                completed: runsCompleted,
                                failed: loop.runsFailed || 0,
                                partial: loop.runsPartial || 0,
                                noChanges: loop.runsNoChanges || 0,
                                create: loop.createRuns || 0,
                                edit: loop.editRuns || 0,
                                editFallbacksToCreate: loop.editFallbacksToCreate || 0,
                                manifestUpdates: loop.manifestUpdates || 0,
                                successRate: +successRate.toFixed(4),
                                editsApplied: loop.editsApplied || 0,
                                stepsExecuted: loop.stepsExecuted || 0,
                                stepsFailed: loop.stepsFailed || 0,
                                runtimeVerified: loop.runtimeVerified || 0,
                                runtimeFailed: loop.runtimeFailed || 0,
                                runtimeAutoFixesAttempted: loop.runtimeAutoFixesAttempted || 0,
                                runtimeAutoFixesSucceeded: loop.runtimeAutoFixesSucceeded || 0,
                                runtimeAutoFixesFailed: loop.runtimeAutoFixesFailed || 0,
                            },
                            llm: {
                                calls: loop.llmCalls || 0,
                                successful: llmMetrics.successful || 0,
                                failed: llmMetrics.failed || 0,
                                avgLatencyMs: +avgLatency.toFixed(1),
                                provider: llm.provider,
                                model: llm.model,
                                configured: llm.configured,
                                roles: llmBridge.getRoleStatus(),
                            },
                            architect: {
                                calls: architect.architectCalls || 0,
                                blueprintsBuilt: architect.blueprintsBuilt || 0,
                                aborted: architect.blueprintsAborted || 0,
                                budgetExhausted: architect.budgetExhausted || 0,
                                partOk: architect.partPhaseOk || 0,
                                partFailed: architect.partPhaseFailed || 0,
                                partRetries: architect.partPhaseRetries || 0,
                            },
                            planner: {
                                plansRequested: planner.plansRequested || 0,
                                plansValid: planner.plansValid || 0,
                                plansRejected: planner.plansRejected || 0,
                                partPlansRequested: planner.partPlansRequested || 0,
                                partPlansValid: planner.partPlansValid || 0,
                                partPlansRejected: planner.partPlansRejected || 0,
                                truncatedResponses: planner.truncatedResponses || 0,
                                contextInjections: planner.contextInjections || 0,
                                parseRetriesSucceeded: planner.parseRetriesSucceeded || 0,
                            },
                            tools: {
                                totalCalls: tools.totalCalls || 0,
                                successful: tools.successful || 0,
                                failed: tools.failed || 0,
                                pendingCreated: tools.pendingCreated || 0,
                                rateLimited: tools.rateLimited || 0,
                                editFuzzyRescues: tools.editFuzzyRescues || 0,
                                execTimeouts: tools.execTimeouts || 0,
                                toolTimeouts: tools.toolTimeouts || 0,
                                readUrlBlocked: tools.readUrlBlocked || 0,
                                ssrfDnsTimeouts: tools.ssrfDnsTimeouts || 0,
                            },
                            memory: {
                                indexedFiles: mem.indexed || 0,
                                decisions: mem.decisionsAdded || 0,
                                runsAdded: mem.runsAdded || 0,
                            },
                            traces: {
                                total: traces.totalTraces || 0,
                                completed: traces.completed || 0,
                                failed: traces.failed || 0,
                            },
                            chat: chatStats || {
                                sessionsTotal: 0, messagesTotal: 0, byProject: [],
                            },
                            persona: {
                                activeSessions: persona.activeSessions || 0,
                                hydratedSessions: persona.hydratedSessions || 0,
                                replies: persona.metrics?.replies || 0,
                                projectSummaries: persona.metrics?.projectSummaries || 0,
                                projectLists: persona.metrics?.projectLists || 0,
                                greetings: persona.metrics?.greetings || 0,
                                llmFailures: persona.metrics?.llmFailures || 0,
                                hydrations: persona.metrics?.hydrations || 0,
                                hydrationSkips: persona.metrics?.hydrationSkips || 0,
                            },
                            orchestrator: {
                                routed: orchestrator.metrics?.routed || 0,
                                byHeuristic: orchestrator.metrics?.byHeuristic || 0,
                                byLLM: orchestrator.metrics?.byLLM || 0,
                                byFallback: orchestrator.metrics?.byFallback || 0,
                                byType: orchestrator.metrics?.byType || {},
                            },
                            contextLoader: {
                                cachedContexts: contextLoader.cachedContexts || 0,
                                loads: contextLoader.metrics?.loads || 0,
                                cacheHits: contextLoader.metrics?.cacheHits || 0,
                                detections: contextLoader.metrics?.detections || 0,
                            },
                            runtimeVerifier: {
                                verifications: runtime.metrics?.verifications || 0,
                                importsChecked: runtime.metrics?.importsChecked || 0,
                                importErrors: runtime.metrics?.importErrors || 0,
                                installsRun: runtime.metrics?.installsRun || 0,
                                serversStarted: runtime.metrics?.serversStarted || 0,
                                serversFailed: runtime.metrics?.serversFailed || 0,
                                serverKillFailed: runtime.metrics?.serverKillFailed || 0,
                                httpChecks: runtime.metrics?.httpChecks || 0,
                                httpErrors: runtime.metrics?.httpErrors || 0,
                                screenshotsTaken: runtime.metrics?.screenshotsTaken || 0,
                                screenshotsFailed: runtime.metrics?.screenshotsFailed || 0,
                                playwrightAvailable: runtime.metrics?.playwrightAvailable,
                                screenshotsEnabled: runtime.screenshotsEnabled,
                            },
                            selfCritic: {
                                evaluations: critic.metrics?.evaluations || 0,
                                avgScore: critic.metrics?.avgScore || 0,
                            },
                            proactiveCritic: {
                                cycles: proactive.metrics?.cycles || 0,
                                filesScanned: proactive.metrics?.filesScanned || 0,
                                suggestions: proactive.metrics?.suggestions || 0,
                                byPattern: proactive.metrics?.byPattern || {},
                            },
                            phase: state.systemState?.phase || 'idle',
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 2: {
            app.get('/api/state', async (req, res) => {
                    try {
                        const state = systemCore.getState();
                        const dbStats = await databaseManager.getStats();
                        const pending = codingToolRegistry.listPendingActions();
                        const loopState = codingLoop.getState();
                        const awaitingRun = (loopState.pausedRuns || [])[0] || null;
                        res.json({
                            ok: true,
                            state,
                            db: dbStats,
                            llm: llmBridge.getState(),
                            project: projectManager.getActiveProject(),
                            pending,
                            pendingCount: pending.length,
                            awaiting: awaitingRun
                                ? {
                                    runId: awaitingRun.runId,
                                    kind: awaitingRun.kind,
                                    question: awaitingRun.question,
                                    pendingActionId: awaitingRun.pendingActionId,
                                    expiresAt: awaitingRun.expiresAt,
                                }
                                : null,
                            persona: aetherPersona.getState(),
                            orchestrator: conversationalOrchestrator.getState(),
                            contextLoader: projectContextLoader.getState(),
                            manifest: projectManifest.getState(),
                            runtimeVerifier: runtimeVerifier.getState(),
                            selfCritic: selfCritic.getState(),
                            proactiveCritic: proactiveCritic.getState(),
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 3: {
            app.get('/api/logs', (req, res) => {
                    const requestedLimit = Number(req.query.limit);
                    const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
                        ? Math.min(500, Math.trunc(requestedLimit))
                        : 100;
                    res.json({
                        ok: true,
                        system: systemCore.getLogs(limit),
                        stderr: systemCore.getStderrLogs(limit),
                        timestamp: Date.now(),
                    });
                });
            break;
        }
        case 4: {
            app.get('/api/traces', (req, res) => {
                    try {
                        const requestedLimit = Number(req.query.limit);
                        const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
                            ? Math.min(100, Math.trunc(requestedLimit))
                            : 20;
                        res.json({
                            ok: true,
                            recent: reasoningTrace.getRecent(limit),
                            completed: reasoningTrace.getCompleted(limit),
                            failed: reasoningTrace.getFailed(limit),
                            state: reasoningTrace.getState(),
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        default:
            throw new RangeError('Unknown diagnostics route index: ' + routeIndex);
    }
}
