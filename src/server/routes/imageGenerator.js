// src/server/routes/imageGenerator.js
// Endpoints de estado/consulta/cancelación contra el generador local.
// La generación en sí se expone como tool del agente (image_generator_generate).

export function registerImageGeneratorRoute(app, dependencies, routeIndex) {
    const { tuning } = dependencies;
    const _client = async () => {
        const { imageGeneratorClient } = await import('../../coding/ImageGeneratorClient.js');
        return imageGeneratorClient;
    };

    switch (routeIndex) {
        case 0: {
            app.get('/api/image-generator/status', async (req, res) => {
                try {
                    const cfg = tuning('imageGenerator', {}) || {};
                    if (!cfg.enabled) {
                        return res.json({
                            ok: true,
                            enabled: false,
                            baseUrl: cfg.baseUrl || null,
                            up: false,
                            timestamp: Date.now(),
                        });
                    }
                    const client = await _client();
                    const status = await client.generatorStatus();
                    if (!status.ok) {
                        return res.json({
                            ok: true,
                            enabled: true,
                            baseUrl: cfg.baseUrl,
                            up: false,
                            kind: status.kind,
                            error: status.error,
                            timestamp: Date.now(),
                        });
                    }
                    return res.json({
                        ok: true,
                        enabled: true,
                        baseUrl: cfg.baseUrl,
                        up: !!status.json?.up,
                        busy: !!status.json?.busy,
                        active: status.json?.active ?? null,
                        jobs: Array.isArray(status.json?.jobs) ? status.json.jobs : [],
                        timestamp: Date.now(),
                    });
                } catch (err) {
                    return res.status(500).json({ ok: false, error: err.message });
                }
            });
            break;
        }
        case 1: {
            app.get('/api/image-generator/jobs/:id', async (req, res) => {
                try {
                    const jobId = String(req.params.id || '').trim();
                    if (!jobId || jobId.length > 128) {
                        return res.status(400).json({ ok: false, error: 'jobId inválido' });
                    }
                    const client = await _client();
                    const result = await client.getGeneration(jobId);
                    if (!result.ok) {
                        const status = result.kind === 'offline' ? 503 : (result.status || 502);
                        return res.status(status).json({ ok: false, error: result.error, kind: result.kind });
                    }
                    return res.json({ ok: true, job: result.json, timestamp: Date.now() });
                } catch (err) {
                    return res.status(500).json({ ok: false, error: err.message });
                }
            });
            break;
        }
        case 2: {
            app.delete('/api/image-generator/jobs/:id', async (req, res) => {
                try {
                    const jobId = String(req.params.id || '').trim();
                    if (!jobId || jobId.length > 128) {
                        return res.status(400).json({ ok: false, error: 'jobId inválido' });
                    }
                    const client = await _client();
                    const result = await client.cancelGeneration(jobId);
                    if (!result.ok) {
                        const status = result.kind === 'offline' ? 503 : (result.status || 502);
                        return res.status(status).json({ ok: false, error: result.error, kind: result.kind });
                    }
                    return res.json({ ok: true, result: result.json, timestamp: Date.now() });
                } catch (err) {
                    return res.status(500).json({ ok: false, error: err.message });
                }
            });
            break;
        }
        default:
            break;
    }
}
