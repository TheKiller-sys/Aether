// src/coding/TaskOrchestrator.js
// V1.0 — Orquestador de tasks para partes del architect.
//
// Divide cada "part" del blueprint en N tasks (default 5 archivos/task)
// para evitar timeouts y JSON truncados del LLM al generar planes
// gigantes en una sola llamada.
//
// Contrato:
//   taskOrchestrator.executePart(run, part, blueprint, {
//     executor: (steps, opts) => Promise<execResult>,
//     tasks: Task[] (opcional, para resume),
//     startTaskIndex: number (opcional),
//   })

import { systemCore } from '../core/AgentCore.js';
import { tuning } from '../config/tuning.js';
import { editPlanner } from './EditPlanner.js';

const DEFAULT_FILES_PER_TASK = 5;
const DEFAULT_MAX_TASKS_PER_PART = 100;
const DEFAULT_MAX_TASK_RETRIES = 1;

function _log(level, msg) {
    const prefix = level === 'error' ? '❌'
                 : level === 'warn'  ? '⚠️'
                 : level === 'ok'    ? '✅'
                 : '📋';
    try { console.log(`${prefix} [tasks] ${msg}`); }
    catch (_) {}
}

class TaskOrchestrator {
    constructor() {
        this.metrics = {
            partsStarted: 0, partsCompleted: 0, partsPartial: 0, partsFailed: 0,
            tasksStarted: 0, tasksCompleted: 0, tasksFailed: 0, tasksRetried: 0,
            tasksPaused: 0, llmCalls: 0,
        };
        this._initialized = false;
    }

    async initialize() {
        if (this._initialized) return true;
        this._initialized = true;
        _log('ok',
            `TaskOrchestrator V1.0 inicializado · ` +
            `filesPerTask=${this._filesPerTask()} · ` +
            `maxTasksPerPart=${this._maxTasksPerPart()} · ` +
            `maxRetries=${this._maxTaskRetries()}`
        );
        return true;
    }

    _filesPerTask() {
        const v = Number(tuning('coding.filesPerTask', DEFAULT_FILES_PER_TASK));
        return Number.isFinite(v) && v > 0 ? Math.floor(v) : DEFAULT_FILES_PER_TASK;
    }

    _maxTasksPerPart() {
        const v = Number(tuning('coding.maxTasksPerPart', DEFAULT_MAX_TASKS_PER_PART));
        return Number.isFinite(v) && v > 0 ? Math.floor(v) : DEFAULT_MAX_TASKS_PER_PART;
    }

    _maxTaskRetries() {
        const v = Number(tuning('coding.maxTaskRetries', DEFAULT_MAX_TASK_RETRIES));
        return Number.isFinite(v) && v >= 0 ? Math.floor(v) : DEFAULT_MAX_TASK_RETRIES;
    }

    decomposePart(part) {
        const partId = part?.id || 'part';
        const partName = part?.name || 'part';
        const files = Array.isArray(part?.files) ? part.files : [];

        if (files.length === 0) {
            return [{
                id: `${partId}_task_0`, partId, index: 0, total: 1,
                name: partName, files: [], isEmpty: true, isFirst: true, isLast: true,
            }];
        }

        const filesPerTask = this._filesPerTask();
        const maxTasks = this._maxTasksPerPart();

        if (files.length <= filesPerTask) {
            return [{
                id: `${partId}_task_0`, partId, index: 0, total: 1,
                name: partName, files: files.slice(), isFirst: true, isLast: true,
            }];
        }

        const tasks = [];
        for (let i = 0; i < files.length && tasks.length < maxTasks; i += filesPerTask) {
            const chunk = files.slice(i, i + filesPerTask);
            const idx = tasks.length;
            tasks.push({
                id: `${partId}_task_${idx}`, partId, index: idx, total: 0,
                name: `${partName} · [${i + 1}-${i + chunk.length}/${files.length}]`,
                files: chunk, isFirst: idx === 0, isLast: false,
            });
        }

        if (tasks.length > 0) tasks[tasks.length - 1].isLast = true;
        const total = tasks.length;
        for (const t of tasks) t.total = total;

        const filesAssigned = tasks.reduce((s, t) => s + t.files.length, 0);
        if (filesAssigned < files.length) {
            _log('warn',
                `part "${partName}" truncada por maxTasksPerPart: ` +
                `${filesAssigned}/${files.length} archivos cubiertos`
            );
        }

        return tasks;
    }

    async executePart(run, part, blueprint, options = {}) {
        if (!this._initialized) await this.initialize();

        const executor = options.executor;
        if (typeof executor !== 'function') {
            throw new Error('TaskOrchestrator.executePart requires options.executor');
        }

        this.metrics.partsStarted++;
        const tasks = Array.isArray(options.tasks) ? options.tasks : this.decomposePart(part);
        const startIndex = Math.max(0, Number(options.startTaskIndex) || 0);

        const filesTotal = tasks.reduce((s, t) => s + (t.files?.length || 0), 0);
        _log('info',
            `[${run.id}] part "${part.name}" → ${tasks.length} task(s) · ` +
            `${filesTotal} files · starting at task ${startIndex + 1}`
        );

        const results = [];

        for (let i = startIndex; i < tasks.length; i++) {
            const task = tasks[i];
            const taskResult = await this._executeTask(
                run, part, blueprint, task, i, tasks, executor
            );

            if (taskResult.paused) {
                this.metrics.tasksPaused++;
                _log('info',
                    `[${run.id}] part "${part.name}" pausada en task ${i + 1}/${tasks.length} ` +
                    `(${taskResult.pausedKind})`
                );
                return {
                    ok: false,
                    partial: results.filter(r => r.ok).length > 0,
                    paused: true,
                    pausedKind: taskResult.pausedKind,
                    pendingActionId: taskResult.pendingActionId,
                    question: taskResult.question,
                    options: taskResult.options,
                    stepIndex: taskResult.stepIndex,
                    localReplans: taskResult.localReplans || 0,
                    taskIndex: i,
                    taskId: task.id,
                    tasks, results,
                    tasksTotal: tasks.length,
                    tasksCompleted: results.filter(r => r.ok).length,
                    tasksFailed: results.filter(r => !r.ok).map(r => ({
                        taskId: r.taskId, error: r.error,
                    })),
                };
            }

            results.push(taskResult);

            if (taskResult.fatal) {
                _log('error',
                    `[${run.id}] part "${part.name}" abortada por task fatal "${task.id}"`
                );
                break;
            }
        }

        return this._aggregate(run, part, tasks, results);
    }

    async _executeTask(run, part, blueprint, task, taskIndex, tasks, executor) {
        this.metrics.tasksStarted++;
        const maxRetries = this._maxTaskRetries();
        let attempt = 0;
        let lastResult = null;

        systemCore.dispatchEvent('coding_task_started', {
            runId: run.id, partId: part.id, taskId: task.id,
            taskIndex: taskIndex + 1, tasksTotal: tasks.length,
            filesCount: task.files.length,
            filesPreview: task.files.slice(0, 3).map(f => f.path),
            attempt: 1,
        });

        while (attempt <= maxRetries) {
            const miniPart = {
                ...part,
                id: task.id,
                name: task.name,
                purpose: `${part.purpose || part.name} (task ${taskIndex + 1}/${tasks.length})`,
                files: task.files,
                acceptanceCriteria: task.isLast ? (part.acceptanceCriteria || []) : [],
                dependencies: [],
            };

            let plan = null;
            try {
                plan = await editPlanner.planForPart({
                    part: miniPart, blueprint, task: run.task,
                    exploration: run.exploration,
                    projectContext: run.projectContext || null,
                    mode: run.mode || 'create',
                });
                this.metrics.llmCalls++;
            } catch (planErr) {
                _log('warn', `[${run.id}] task ${task.id} planForPart throw: ${planErr.message}`);
                lastResult = { ok: false, taskId: task.id,
                    error: `plan_throw: ${planErr.message.substring(0, 200)}` };
                attempt++;
                if (attempt <= maxRetries) this.metrics.tasksRetried++;
                continue;
            }

            if (!plan || !Array.isArray(plan.steps) || plan.steps.length === 0) {
                const reason = plan?.reasoning || 'empty_plan';
                _log('warn',
                    `[${run.id}] task ${task.id} sin plan (${reason.substring(0, 150)})`
                );
                lastResult = { ok: false, taskId: task.id,
                    error: `no_plan: ${reason.substring(0, 200)}` };
                attempt++;
                if (attempt <= maxRetries) this.metrics.tasksRetried++;
                continue;
            }

            let execResult;
            try {
                execResult = await executor(plan.steps, {
                    isPart: true, partId: part.id, taskId: task.id,
                    initialLocalReplans: 0,
                });
            } catch (execErr) {
                _log('warn', `[${run.id}] task ${task.id} exec throw: ${execErr.message}`);
                lastResult = { ok: false, taskId: task.id,
                    error: `exec_throw: ${execErr.message.substring(0, 200)}` };
                attempt++;
                if (attempt <= maxRetries) this.metrics.tasksRetried++;
                continue;
            }

            if (execResult.paused) {
                return { ...execResult, taskId: task.id, taskIndex, paused: true };
            }

            if (execResult.fatal) {
                this.metrics.tasksFailed++;
                systemCore.dispatchEvent('coding_task_failed', {
                    runId: run.id, partId: part.id, taskId: task.id,
                    taskIndex: taskIndex + 1, tasksTotal: tasks.length,
                    reason: execResult.error || 'fatal',
                    attempts: attempt + 1, fatal: true,
                });
                _log('error', `[${run.id}] task ${task.id} FATAL: ${execResult.error}`);
                return { ok: false, fatal: true, taskId: task.id, error: execResult.error };
            }

            // FIX: si el error es stuck_loop, NO retry (es fatal del LLM)
            if (!execResult.ok && execResult.error && String(execResult.error).includes('stuck_loop')) {
                this.metrics.tasksFailed++;
                systemCore.dispatchEvent('coding_task_failed', {
                    runId: run.id, partId: part.id, taskId: task.id,
                    taskIndex: taskIndex + 1, tasksTotal: tasks.length,
                    reason: execResult.error,
                    attempts: attempt + 1,
                    fatal: true,
                    stuckLoop: true,
                });
                _log('warn', '[' + run.id + '] task ' + (taskIndex + 1) + '/' + tasks.length + ' ABORTADA (stuck_loop, no retry)');
                return { ok: false, taskId: task.id, error: execResult.error, fatal: true, stuckLoop: true };
            }

            if (execResult.ok) {
                this.metrics.tasksCompleted++;
                systemCore.dispatchEvent('coding_task_completed', {
                    runId: run.id, partId: part.id, taskId: task.id,
                    taskIndex: taskIndex + 1, tasksTotal: tasks.length,
                    stepsExecuted: plan.steps.length, attempt: attempt + 1,
                });
                _log('info',
                    `[${run.id}] task ${taskIndex + 1}/${tasks.length} OK ` +
                    `(${plan.steps.length} steps, attempt ${attempt + 1})`
                );
                return { ok: true, taskId: task.id, stepsExecuted: plan.steps.length };
            }

            lastResult = { ok: false, taskId: task.id,
                error: execResult.error || 'exec_failed' };
            attempt++;
            if (attempt <= maxRetries) this.metrics.tasksRetried++;
        }

        this.metrics.tasksFailed++;
        systemCore.dispatchEvent('coding_task_failed', {
            runId: run.id, partId: part.id, taskId: task.id,
            taskIndex: taskIndex + 1, tasksTotal: tasks.length,
            reason: lastResult?.error || 'unknown',
            attempts: maxRetries + 1, fatal: false,
        });
        _log('warn',
            `[${run.id}] task ${taskIndex + 1}/${tasks.length} FAILED tras ` +
            `${maxRetries + 1} intentos (${String(lastResult?.error || 'unknown').substring(0, 150)})`
        );
        return { ok: false, taskId: task.id, error: lastResult?.error || 'unknown' };
    }

    _aggregate(run, part, tasks, results) {
        const tasksCompleted = results.filter(r => r.ok).length;
        const tasksFailed = results.filter(r => !r.ok && !r.paused);
        const allOk = tasksFailed.length === 0;

        if (allOk) this.metrics.partsCompleted++;
        else if (tasksCompleted > 0) this.metrics.partsPartial++;
        else this.metrics.partsFailed++;

        _log(allOk ? 'ok' : 'warn',
            `[${run.id}] part "${part.name}" finalizada: ` +
            `${tasksCompleted}/${tasks.length} tasks OK` +
            (tasksFailed.length > 0 ? `, ${tasksFailed.length} fallidas` : '')
        );

        return {
            ok: allOk,
            partial: !allOk && tasksCompleted > 0,
            paused: false,
            tasksTotal: tasks.length,
            tasksCompleted,
            tasksFailed: tasksFailed.map(r => ({ taskId: r.taskId, error: r.error })),
            results,
        };
    }

    getState() {
        return {
            initialized: this._initialized,
            config: {
                filesPerTask: this._filesPerTask(),
                maxTasksPerPart: this._maxTasksPerPart(),
                maxTaskRetries: this._maxTaskRetries(),
            },
            metrics: { ...this.metrics },
        };
    }

    update() { return this.getState(); }
    updateSlow() {}

    reset() {
        this.metrics = {
            partsStarted: 0, partsCompleted: 0, partsPartial: 0, partsFailed: 0,
            tasksStarted: 0, tasksCompleted: 0, tasksFailed: 0, tasksRetried: 0,
            tasksPaused: 0, llmCalls: 0,
        };
    }

    exportData() { return this.getState(); }
    importData() { return true; }
    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {}
}

export const taskOrchestrator = new TaskOrchestrator();

export const __testing = {
    DEFAULT_FILES_PER_TASK,
    DEFAULT_MAX_TASKS_PER_PART,
    DEFAULT_MAX_TASK_RETRIES,
};
