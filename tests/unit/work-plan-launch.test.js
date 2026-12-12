import test from 'node:test';
import assert from 'node:assert/strict';
import { claimsRunLaunch, isRunConfirmation, userOrderedExecution } from '../../src/conversation/WorkspaceIntent.js';
import { registerTaskRoute } from '../../src/server/routes/task.js';

test('isRunConfirmation acepta clíticos y rechaza preguntas', () => {
    assert.equal(isRunConfirmation('Lanzalas'), true);
    assert.equal(isRunConfirmation('Lanzalos'), true);
    assert.equal(isRunConfirmation('Ejecutalas'), true);
    assert.equal(isRunConfirmation('Ejecutalo ya'), true);
    assert.equal(isRunConfirmation('Aplicalas'), true);
    assert.equal(isRunConfirmation('Hazlas'), true);
    assert.equal(isRunConfirmation('Lánzalo'), true);
    assert.equal(isRunConfirmation('lanza el plan'), true);
    assert.equal(isRunConfirmation('Ejecuta el plan de trabajo'), true);
    assert.equal(isRunConfirmation('¿lo lanzo?'), false);
    assert.equal(isRunConfirmation('¿lanzo el plan?'), false);
    assert.equal(isRunConfirmation('propón un plan de trabajo'), false);
    assert.equal(isRunConfirmation('silencio total'), false);
});

test('claimsRunLaunch detecta afirmaciones y omite negaciones y citas', () => {
    assert.equal(claimsRunLaunch('🚀 **Run lanzado:** `run_123`'), true);
    assert.equal(claimsRunLaunch('He lanzado el run con 6 pasos'), true);
    assert.equal(claimsRunLaunch('No lancé ningún run. La respuesta anterior fue un error.'), false);
    assert.equal(claimsRunLaunch('No pude lanzar el run: hay otro en curso'), false);
    assert.equal(claimsRunLaunch('Si quieres, lo lanzo y te aviso'), false);
    assert.equal(claimsRunLaunch('El run lanzado antes falló'), false);
    assert.equal(claimsRunLaunch('> 🚀 Run lanzado: run_123'), false);
    assert.equal(claimsRunLaunch('```\n🚀 Run lanzado: run_123\n```'), false);
    assert.equal(claimsRunLaunch('No lancé ningún run antes.\nHe lanzado el run ahora'), true);
});

test('userOrderedExecution reconoce órdenes, no propuestas', () => {
    assert.equal(userOrderedExecution('Ejecuta el plan de trabajo completo desde paso 0 a 5'), true);
    assert.equal(userOrderedExecution('lanza el plan'), true);
    assert.equal(userOrderedExecution('hazlo ahora'), true);
    assert.equal(userOrderedExecution('¿qué haría el plan?'), false);
    assert.equal(userOrderedExecution('propón un plan de trabajo'), false);
});

test('el consumidor lanza el plan pegado aunque el router indique work_plan_request', async () => {
    let handler;
    let launch;
    let classificationCalled = false;
    const app = { post: (_path, _limiter, callback) => { handler = callback; } };
    const dependencies = {
        heavyLimiter: () => {},
        tuning: (_key, fallback) => fallback,
        _logHttp: () => {},
        _checkModuleMethods: () => ({ ok: true }),
        aetherPersona: { ensureHistory: async () => {} },
        chatSessionManager: {
            getSession: async () => ({ id: 's1', messageCount: 1 }),
            appendMessage: async () => {},
            getPersonaHistory: async () => [],
            associateRun: () => {},
        },
        projectManager: {
            getActiveId: () => 'p1',
            getActiveRoot: () => 'project',
            list: () => [],
        },
        projectContextLoader: { load: async () => ({}), invalidate: () => {} },
        projectManifest: {},
        conversationalOrchestrator: {
            route: async () => ({ type: 'task_edit', reason: 'work_plan_request' }),
        },
        peekPendingRun: () => null,
        peekPendingPhase: () => null,
        clearPendingRun: () => {},
        codingLoop: { isBusy: () => false },
        llmBridge: { isConfigured: () => true },
        editPlanner: {},
        taskClassifier: { classify: async () => { classificationCalled = true; } },
        systemCore: { dispatchEvent: () => {}, logSystem: () => {} },
        databaseManager: { saveRun: async () => {} },
        aetherAgent: {
            run: (task, options) => {
                launch = { task, options };
                return Promise.resolve({ id: options.runId });
            },
        },
    };
    registerTaskRoute(app, dependencies, 1);
    const response = {
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
    };
    const steps = [{ kind: 'shell', command: 'ls' }];
    await handler({
        body: {
            sessionId: 's1',
            message: `Ejecuta el plan de trabajo\n\`\`\`json\n${JSON.stringify({ task: 'Trabajo concreto', steps })}\n\`\`\``,
        },
    }, response);
    assert.equal(response.body.ok, true);
    assert.equal(launch.task, 'Trabajo concreto');
    assert.deepEqual(launch.options.proposedFixes, steps);
    assert.equal(launch.options.source, 'work_mode');
    assert.equal(launch.options.skipArchitect, true);
    assert.equal(classificationCalled, false);
});
