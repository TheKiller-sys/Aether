import path from 'path';
import { tuning } from '../config/tuning.js';
import { toPublicUrl } from './MediaUrls.js';

export function createMediaRepair({
    verifyAssets, executeSteps, recordRescue, metrics, log,
}) {
    const _log = log;
    const getMetrics = typeof metrics === 'function' ? metrics : () => metrics;

    async function run(runContext) {
        if (!tuning('coding.mediaRepairEnabled', true)) {
            return { ok: true, repaired: 0, skipped: 'disabled' };
        }
        if (runContext._mediaRepairAttempted) {
            return { ok: true, repaired: 0, skipped: 'already_attempted' };
        }

        const before = await verifyAssets(runContext);
        const errors = (before.errors || []).filter(error =>
            error.code === 'ASSET_MISSING' && error.file && error.assetUrl
        );
        if (errors.length === 0) return { ok: true, repaired: 0 };

        runContext._mediaRepairAttempted = true;
        const framework = runContext.blueprint?.thinking?.framework
            || runContext.projectContext?.manifest?.framework || '';
        const projectType = runContext.blueprint?.thinking?.projectType
            || runContext.projectContext?.manifest?.projectType || '';
        const steps = [];
        const pending = [];
        const seen = new Set();
        for (const error of errors) {
            const wanted = path.posix.basename(
                String(error.assetUrl).replace(/[?#].*$/, '')
            ).toLowerCase();
            const match = (runContext.mediaAssets || []).find(asset => {
                const candidate = path.posix.basename(
                    String(asset?.publicUrl || asset?.path || '').replace(/[?#].*$/, '')
                ).toLowerCase();
                return candidate && candidate === wanted;
            });
            if (!match) {
                pending.push(error);
                continue;
            }
            const replacement = match.publicUrl
                || toPublicUrl(match.path, { framework, projectType });
            const key = `${error.file}|${error.assetUrl}`;
            if (!replacement || replacement === error.assetUrl) {
                pending.push(error);
                continue;
            }
            if (!seen.has(key)) {
                steps.push({
                    kind: 'edit',
                    path: error.file,
                    old: error.assetUrl,
                    new: replacement,
                });
                seen.add(key);
            }
        }
        if (steps.length === 0) {
            if (pending.length > 0) {
                _log('warn',
                    `run ${runContext.id}: no hay medios descargados coincidentes para ` +
                    `${pending.length} referencia(s)`
                );
            }
            return { ok: false, repaired: 0, pending };
        }

        try {
            const execution = await executeSteps(runContext, steps, 0, {});
            if (execution?.ok === false) {
                _log('warn',
                    `run ${runContext.id}: media repair no pudo aplicar los cambios: ` +
                    `${execution.error || 'media_reference_edit_failed'}`
                );
                return {
                    ok: false,
                    repaired: 0,
                    pending,
                    error: execution.error || 'media_reference_edit_failed',
                };
            }
        } catch (error) {
            _log('warn', `run ${runContext.id}: media repair throw: ${error.message}`);
            return { ok: false, repaired: 0, pending, error: error.message };
        }

        const after = await verifyAssets(runContext);
        const remaining = (after.errors || [])
            .filter(error => error.code === 'ASSET_MISSING').length;
        const repaired = Math.max(0, errors.length - remaining);
        if (repaired > 0) {
            recordRescue(
                runContext,
                'media_reference',
                steps[0],
                `${repaired} referencia(s) reescritas`
            );
            getMetrics().assetRefsRepaired += repaired;
            _log('info',
                `run ${runContext.id}: media repair reescribió ${repaired} referencia(s) sin LLM`
            );
        }
        if (remaining > 0) {
            _log('warn', `run ${runContext.id}: media repair dejó ${remaining} referencia(s) faltante(s)`);
        }
        return { ok: remaining === 0, repaired, remaining, pending };
    }

    return { run };
}
