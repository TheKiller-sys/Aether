export function registerConfigRoute(app, dependencies, routeIndex) {
    const {
        APP_VERSION, TUNING, _TUNE_WRITABLE, _checkModuleMethods, codingToolRegistry,
        editPlanner, getProjectRoot, getWorkspaceRoot, llmBridge, projectManager,
        systemCore, tuning, uiPrefs,
    } = dependencies;
    switch (routeIndex) {
        case 0: {
            app.get('/api/config', (req, res) => {
                    try {
                        const plannerMethods = _checkModuleMethods('editPlanner', editPlanner);
                        res.json({
                            ok: true,
                            version: APP_VERSION,
                            workspaceRoot: getWorkspaceRoot(),
                            projectRoot: getProjectRoot(),
                            projectMode: projectManager.getMode(),
                            project: projectManager.getActiveProject(),
                            llm: {
                                configured: llmBridge.isConfigured(),
                                provider: llmBridge.provider,
                                model: llmBridge.model,
                                roleStrict: llmBridge.getState().roleStrict,
                                roles: llmBridge.getRoleStatus(),
                                endpoints: llmBridge.getState().endpoints,
                            },
                            toolsCount: codingToolRegistry.listAvailableTools().length,
                            architect: {
                                enabled: tuning('architect.enabled', true),
                                maxBlueprintChars: tuning('architect.maxBlueprintChars', 825000),
                                maxParts: tuning('architect.maxParts', 20),
                                runForKinds: tuning('architect.runForKinds', ['add_feature', 'refactor']),
                            },
                            coding: {
                                requireUserConfirmationForWrites: tuning('coding.requireUserConfirmationForWrites', false),
                                maxIterations: tuning('coding.maxIterations', 20000),
                                maxContextChars: tuning('coding.maxContextChars', 200000),
                                exploreIndexWaitMs: tuning('coding.exploreIndexWaitMs', 15000),
                            },
                            autonomy: {
                                enabled: tuning('autonomy.enabled', true),
                                maxIterations: tuning('autonomy.maxIterations', 20000),
                                continueOnLimit: tuning('autonomy.continueOnLimit', true),
                            },
                            sandbox: {
                                maxFileBytes: tuning('sandbox.maxFileBytes', 52428800),
                                maxShellOutputBytes: tuning('sandbox.maxShellOutputBytes', 10485760),
                                maxProjectFiles: tuning('coding.maxProjectFiles', 100000),
                                auditShell: tuning('sandbox.auditShell', false),
                                trustedNpxPackagesCount: (tuning('sandbox.trustedNpxPackages', []) || []).length,
                            },
                            exec: {
                                chatExecEnabled: tuning('security.chatExecEnabled', false),
                                authPresent: !!tuning('security.authToken', null),
                                shellAllowlist: tuning('sandbox.shellAllowlist', []),
                                allowAllBinaries: tuning('sandbox.allowAllBinaries', false),
                                maxShellTimeoutMs: tuning('sandbox.maxShellTimeoutMs', 300000),
                            },
                            chatAttachments: {
                                maxAttachments: tuning('media.chat.maxAttachments', 6),
                                maxBytes: Math.min(
                                    tuning('media.chat.maxAttachmentBytes', 10485760),
                                    tuning('media.maxBytes', 26214400)
                                ),
                                allowedMimes: [
                                    'image/png', 'image/jpeg', 'image/webp',
                                    'image/gif', 'image/avif', 'image/x-icon',
                                    'image/vnd.microsoft.icon',
                                ],
                            },
                            secrets: {
                                chatSecrets: tuning('security.chatSecrets', false),
                                reveal: tuning('security.chatSecretsReveal', false),
                                redactReadFile: tuning('security.secretRedactReadFile', true),
                            },
                            ui: uiPrefs.load(getWorkspaceRoot()),
                            verifier: {
                                runtime: {
                                    enabled: tuning('verifier.runtime.enabled', true),
                                    maxAutoFixAttempts: tuning('verifier.runtime.maxAutoFixAttempts', 7),
                                    enableScreenshots: tuning('verifier.runtime.enableScreenshots', true),
                                },
                            },
                            editPlanner: {
                                ok: plannerMethods.ok,
                                missing: plannerMethods.missing,
                                presentCount: plannerMethods.present.length,
                            },
                            persona: { enabled: true, version: '1.2' },
                            orchestrator: { enabled: true, version: '1.1' },
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 1: {
            app.patch('/api/config', (req, res) => {
                    try {
                        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
                            ? req.body
                            : {};
                        const applied = [];
                        const rejected = [];
                        const blockedPaths = new Set();
            
                        if (Object.prototype.hasOwnProperty.call(body, 'ui')) {
                            if (!body.ui || typeof body.ui !== 'object' || Array.isArray(body.ui)) {
                                rejected.push({ path: 'ui', reason: 'debe_ser_un_objeto' });
                            } else {
                                const savedUi = uiPrefs.save(body.ui, getWorkspaceRoot());
                                applied.push({ path: 'ui', to: savedUi });
                            }
                        }
            
                        if (!tuning('security.authToken', null)) {
                            for (const tunePath of Object.keys(_TUNE_WRITABLE)) {
                                if (!tunePath.startsWith('security.')) continue;
                                let probe = body;
                                let present = true;
                                for (const key of tunePath.split('.')) {
                                    if (!probe || typeof probe !== 'object'
                                        || !Object.prototype.hasOwnProperty.call(probe, key)) {
                                        present = false;
                                        break;
                                    }
                                    probe = probe[key];
                                }
                                if (present) {
                                    blockedPaths.add(tunePath);
                                    rejected.push({ path: tunePath, reason: 'auth_required' });
                                }
                            }
                        }
            
                        for (const [tunePath, rule] of Object.entries(_TUNE_WRITABLE)) {
                            let value = body;
                            let present = true;
                            for (const key of tunePath.split('.')) {
                                if (!value || typeof value !== 'object'
                                    || !Object.prototype.hasOwnProperty.call(value, key)) {
                                    present = false;
                                    break;
                                }
                                value = value[key];
                            }
                            if (!present) continue;
                            if (blockedPaths.has(tunePath)) continue;
            
                            let next;
                            if (rule.type === 'bool') {
                                if (typeof value === 'boolean') {
                                    next = value;
                                } else if (value === 'true' || value === 'false') {
                                    next = value === 'true';
                                } else {
                                    rejected.push({ path: tunePath, reason: 'no_booleano' });
                                    continue;
                                }
                            } else {
                                if ((typeof value !== 'number' && typeof value !== 'string')
                                    || (typeof value === 'string' && value.trim() === '')) {
                                    rejected.push({ path: tunePath, reason: 'no_numérico' });
                                    continue;
                                }
                                next = Number(value);
                                if (!Number.isFinite(next)) {
                                    rejected.push({ path: tunePath, reason: 'no_numérico' });
                                    continue;
                                }
                                next = Math.trunc(Math.min(rule.max, Math.max(rule.min, next)));
                            }
            
                            const keys = tunePath.split('.');
                            let target = TUNING;
                            for (let i = 0; i < keys.length - 1; i++) {
                                target = target[keys[i]];
                            }
                            const key = keys[keys.length - 1];
                            const previous = target[key];
                            target[key] = next;
                            applied.push({ path: tunePath, from: previous, to: next });
                        }
            
                        if (applied.length > 0) {
                            systemCore.logSystem(
                                `⚙️ config PATCH: ${applied.map(item => item.path).join(', ')}`
                            );
                        }
                        res.json({ ok: true, applied, rejected, timestamp: Date.now() });
                    } catch (err) {
                        res.status(400).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        default:
            throw new RangeError('Unknown config route index: ' + routeIndex);
    }
}
