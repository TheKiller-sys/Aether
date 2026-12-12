import { tuning } from '../config/tuning.js';

const _imageIdCache = new Map();
let _healthCache = { at: 0, value: null };

function _baseUrl() {
    const raw = String(tuning('imageApi.baseUrl', 'http://127.0.0.1:8000')).replace(/\/+$/, '');
    const url = new URL(raw);
    const allowNonLocal = tuning('imageApi.allowNonLocalhost', false) === true;
    if (!allowNonLocal && !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname)) {
        throw new Error(`image_api_ssrf: baseUrl debe ser localhost (${url.hostname})`);
    }
    if (!['http:', 'https:'].includes(url.protocol)) {
        throw new Error('image_api_protocol_invalido');
    }
    return url;
}

async function _request(method, pathname, body = null) {
    let base;
    try {
        base = _baseUrl();
    } catch (error) {
        return { ok: false, code: 'image_api_config', error: error.message };
    }
    const controller = new AbortController();
    const timeoutMs = Number(tuning('imageApi.timeoutMs', 30000));
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(`${base.origin}${pathname}`, {
            method,
            signal: controller.signal,
            headers: body ? { 'content-type': 'application/json' } : undefined,
            body: body ? JSON.stringify(body) : undefined,
        });
        const text = await res.text();
        let data = {};
        try {
            data = text ? JSON.parse(text) : {};
        } catch (_) {
            return { ok: false, code: 'invalid_json', error: 'respuesta no JSON' };
        }
        if (!res.ok) {
            return { ok: false, code: `http_${res.status}`, error: data.detail || `HTTP ${res.status}` };
        }
        return { ok: true, data };
    } catch (error) {
        return {
            ok: false,
            code: error.name === 'AbortError' ? 'timeout' : 'network',
            error: error.message,
        };
    } finally {
        clearTimeout(timer);
    }
}

export async function health() {
    const ttl = Number(tuning('imageApi.healthTtlMs', 15000));
    if (_healthCache.value && Date.now() - _healthCache.at < ttl) return _healthCache.value;
    const result = await _request('GET', '/health');
    _healthCache = { at: Date.now(), value: result };
    return result;
}

export async function open(absPath) {
    if (_imageIdCache.has(absPath)) {
        return { ok: true, data: _imageIdCache.get(absPath) };
    }
    const result = await _request('POST', '/images/open', { path: absPath });
    if (result.ok && result.data?.image_id) {
        _imageIdCache.set(absPath, result.data);
    }
    return result;
}

export async function jobStatus(jobId) {
    return _request('GET', `/jobs/${encodeURIComponent(jobId)}`);
}

export async function jobResult(jobId) {
    return _request('GET', `/jobs/${encodeURIComponent(jobId)}/result`);
}

export async function waitJob(jobId) {
    const interval = Math.max(0, Number(tuning('imageApi.jobPollIntervalMs', 200)));
    const deadline = Date.now() + Number(tuning('imageApi.jobTimeoutMs', 60000));
    while (Date.now() < deadline) {
        const status = await jobStatus(jobId);
        if (!status.ok) return status;
        if (['COMPLETED', 'PARTIAL', 'FAILED', 'CANCELLED'].includes(status.data.status)) {
            return jobResult(jobId);
        }
        await new Promise(resolve => setTimeout(resolve, interval));
    }
    return { ok: false, code: 'job_timeout', error: `job ${jobId} excedió el timeout` };
}

async function _jobRequest(absPath, pathnameBuilder, body) {
    if (absPath) {
        const opened = await open(absPath);
        if (!opened.ok) return opened;
        const imageId = opened.data.image_id;
        const r = await _request('POST', pathnameBuilder(imageId), { ...body, image_id: imageId });
        if (!r.ok) return r;
        return waitJob(r.data.job_id);
    }
    const r = await _request('POST', pathnameBuilder(null), body);
    if (!r.ok) return r;
    return waitJob(r.data.job_id);
}

export function analyze(absPath, algorithm, params = {}, region = null) {
    const body = { algorithm, params };
    if (region) body.region = region;
    return _jobRequest(absPath, imageId => `/images/${encodeURIComponent(imageId)}/analyze`, body);
}

export function process(absPath, steps, region = null) {
    const body = { steps };
    if (region) body.region = region;
    return _jobRequest(absPath, imageId => `/images/${encodeURIComponent(imageId)}/process`, body);
}

export function ocr(absPath, options = {}) {
    return _jobRequest(absPath, imageId => `/images/${encodeURIComponent(imageId)}/ocr`, options);
}

export function orientation(absPath, region = null) {
    return _jobRequest(absPath, imageId => `/images/${encodeURIComponent(imageId)}/orientation`, region || {});
}

export function compare(imageIdA, imageIdB, algorithm = 'ssim', params = {}) {
    return _jobRequest(null, () => '/images/compare', {
        image_id_a: imageIdA,
        image_id_b: imageIdB,
        algorithm,
        params,
    });
}
