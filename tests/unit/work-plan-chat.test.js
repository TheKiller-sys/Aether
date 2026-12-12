import test from 'node:test';
import assert from 'node:assert/strict';
import { extraTools } from '../../src/conversation/ChatToolsExtra.js';
import { conversationalOrchestrator } from '../../src/conversation/ConversationalOrchestrator.js';
import { aetherPersona } from '../../src/conversation/AetherPersona.js';
import { projectManager } from '../../src/core/ProjectManager.js';
import { codingLoop } from '../../src/coding/CodingLoop.js';
import { taskClassifier } from '../../src/coding/TaskClassifier.js';
import { createStepExecutor } from '../../src/coding/StepExecutor.js';
import { capWorkPlan } from '../../src/conversation/WorkPlanValidator.js';

test('work plan rejects a plan without mutation', async () => {
    const result = await extraTools.run_work_plan.execute({
        task: 'revisar el proyecto',
        steps: [{ kind: 'verify' }],
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /modifique/);
});

test('work plan returns concrete proposed fixes', async (t) => {
    t.mock.method(projectManager, 'isInitialized', () => true);
    t.mock.method(projectManager, 'getActiveId', () => 'p1');
    t.mock.method(projectManager, 'getActiveRoot', () => 'project');
    t.mock.method(codingLoop, 'isBusy', () => false);
    const steps = [{ kind: 'write', path: 'src/sum.ts', content: 'export const sum = (a,b)=>a+b;' }];
    const result = await extraTools.run_work_plan.execute({ task: 'crear util de suma', steps });
    assert.equal(result.ok, true);
    assert.deepEqual(result.proposedFixes, steps);
});

test('work plan request routes to chat', async () => {
    const result = await conversationalOrchestrator.route({
        message: 'haz un plan de trabajo para el login',
        hasActiveProject: true,
        activeProjectId: 'p1',
    });
    assert.equal(result.type, 'chat');
});

test('chat prompt includes work plan tool instructions', () => {
    assert.match(aetherPersona._buildSystem({ mode: 'chat' }), /run_work_plan/);
});

test('work plan accepts 100 steps and preserves its source', async (t) => {
    t.mock.method(projectManager, 'isInitialized', () => true);
    t.mock.method(projectManager, 'getActiveId', () => 'p1');
    t.mock.method(projectManager, 'getActiveRoot', () => 'project');
    t.mock.method(codingLoop, 'isBusy', () => false);
    const steps = Array.from({ length: 100 }, () => ({
        kind: 'write', path: 'src/a.ts', content: 'export {}',
    }));

    assert.equal(capWorkPlan(steps).exceeded, false);
    const result = await extraTools.run_work_plan.execute({
        task: 'implementar 100 cambios concretos',
        steps,
    });
    assert.equal(result.ok, true);
    assert.equal(result.source, 'work_mode');
    assert.equal(result.proposedFixes.length, 100);
});

test('coding loop retains work plan steps above the normal limit', async (t) => {
    t.mock.method(codingLoop, '_validateExistingJsonFiles', async () => {});
    t.mock.method(codingLoop, '_explore', async () => ({ files: [] }));
    t.mock.method(taskClassifier, 'classify', async () => ({ kind: 'add_feature' }));
    const steps = Array.from({ length: 100 }, () => ({
        kind: 'write', path: 'a.ts', content: 'x',
    }));
    const run = await codingLoop.run('implementar cambios', {
        source: 'work_mode',
        proposedFixes: steps,
        _aetherAgent: { executeStrategy: async value => value },
    });
    assert.equal(run.proposedFixes.length, 100);
    assert.equal(run._workMode, true);
});

test('step executor applies a work plan limit without changing its default', async () => {
    let executed = 0;
    const executor = createStepExecutor({
        log: () => {},
        maxIterations: () => 50,
        classifyFatal: () => false,
        metrics: () => ({}),
        traceBegin: () => null,
        traceEnd: () => {},
        executeStep: async () => {
            executed++;
            return { ok: true };
        },
    });
    const steps = Array.from({ length: 100 }, () => ({ kind: 'verify' }));
    await executor.execute({}, steps, 0, { maxSteps: 100 });
    assert.equal(executed, 100);
    executed = 0;
    await executor.execute({}, steps, 0);
    assert.equal(executed, 50);
});
