/**
 * T051 — WebLLM JS interop glue
 * Bridging between Blazor WebLlmService.cs and the webllm-worker.js Web Worker.
 * Two browser models in one duel take turns on the GPU (see gpuTurn).
 */

// Map of modelId → Worker
const workers = {};

// One WebLLM worker on the GPU at a time. Both sides of a browser-vs-browser duel used to load
// and generate together: on the owner's Adreno 7xx (2026-11-30) the second model lost the GPU
// device while loading beside the first and forfeited, and when both did load each ran at half
// speed, so the duel measured contention rather than either model. A worker's own clock starts
// when it receives its job, so time spent waiting here is not charged to the model; the server's
// 15-minute duel watchdog covers both turns.
let gpuQueueTail = Promise.resolve();
let gpuQueueDepth = 0;
function gpuTurn() {
    let release;
    const done = new Promise(resolve => { release = resolve; });
    const ready = gpuQueueTail;
    const queued = gpuQueueDepth > 0;
    gpuQueueDepth++;
    gpuQueueTail = gpuQueueTail.then(() => done);
    let released = false;
    const releaseOnce = () => {
        if (released) return;
        released = true;
        gpuQueueDepth--;
        release();
    };
    return { ready, queued, release: releaseOnce };
}
const availabilityCache = new Map();
const availabilityInflight = new Map();
const AVAILABILITY_TTL_MS = 15000;

function normalizeModelBaseUrl(baseUrl) {
    if (!baseUrl) {
        return '';
    }

    return baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
}

function buildCdnModelBaseUrl(webLlmModelId, cdnBaseUrlTemplate) {
    if (!cdnBaseUrlTemplate || !webLlmModelId) {
        return '';
    }

    if (cdnBaseUrlTemplate.includes('{modelId}')) {
        return normalizeModelBaseUrl(cdnBaseUrlTemplate.replaceAll('{modelId}', encodeURIComponent(webLlmModelId)));
    }

    return normalizeModelBaseUrl(`${cdnBaseUrlTemplate}${encodeURIComponent(webLlmModelId)}`);
}

async function canReachModelConfig(modelBaseUrl) {
    if (!modelBaseUrl) {
        return false;
    }

    try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 3500);
        const response = await fetch(`${modelBaseUrl}mlc-chat-config.json`, {
            method: 'HEAD',
            signal: controller.signal,
            cache: 'no-store'
        });
        clearTimeout(timeout);
        return response.ok;
    } catch {
        return false;
    }
}

function getCdnTemplates(cdnBaseUrlTemplates) {
    if (!cdnBaseUrlTemplates) {
        return [];
    }

    if (Array.isArray(cdnBaseUrlTemplates)) {
        return cdnBaseUrlTemplates.filter(Boolean);
    }

    return [cdnBaseUrlTemplates];
}

window.resolveBrowserModelAvailability = async function (webLlmModelId, localModelBaseUrl, cdnBaseUrlTemplates, skipLocalProbe = false) {
    const cacheKey = `${webLlmModelId}|${localModelBaseUrl}|${getCdnTemplates(cdnBaseUrlTemplates).join('|')}|${skipLocalProbe ? 'nolocal' : 'local'}`;
    const cached = availabilityCache.get(cacheKey);
    if (cached && Date.now() - cached.at < AVAILABILITY_TTL_MS) {
        return cached.value;
    }

    if (availabilityInflight.has(cacheKey)) {
        return availabilityInflight.get(cacheKey);
    }

    const resolvePromise = (async () => {
    const localBaseUrl = normalizeModelBaseUrl(`${normalizeModelBaseUrl(localModelBaseUrl)}${webLlmModelId}`);
    // Callers that have already determined local presence out-of-band (e.g. the Lab's
    // quiet server-side check) pass skipLocalProbe to avoid a static HEAD that logs a
    // 404 in the console for every not-yet-downloaded model.
    if (!skipLocalProbe && await canReachModelConfig(localBaseUrl)) {
        return { available: true, source: 'local', baseUrl: localBaseUrl };
    }

    const templates = getCdnTemplates(cdnBaseUrlTemplates);
    for (let i = 0; i < templates.length; i++) {
        const cdnBaseUrl = buildCdnModelBaseUrl(webLlmModelId, templates[i]);
        if (await canReachModelConfig(cdnBaseUrl)) {
            return {
                available: true,
                source: i === 0 ? 'cdn' : 'cdn-backup',
                baseUrl: cdnBaseUrl
            };
        }
    }

    return { available: false, source: '', baseUrl: localBaseUrl };
    })();

    availabilityInflight.set(cacheKey, resolvePromise);
    try {
        const result = await resolvePromise;
        availabilityCache.set(cacheKey, { at: Date.now(), value: result });
        return result;
    } finally {
        availabilityInflight.delete(cacheKey);
    }
};

/**
 * Called from Blazor WebLlmService via IJSRuntime.InvokeVoidAsync("startWebLlmInference", dotnetRef, modelId, webLlmModelId, prompt)
 */
window.startWebLlmInference = async function (dotnetRef, modelId, webLlmModelId, prompt, cdnBaseUrlTemplates) {
    // Terminate any previous worker for this modelId
    if (workers[modelId]) {
        workers[modelId].terminate();
        workers[modelId].releaseTurn?.();
        delete workers[modelId];
    }

    const turn = gpuTurn();
    if (turn.queued) {
        dotnetRef.invokeMethodAsync('ReceiveStatusUpdate', modelId, 'Initializing', 0, 0,
            'Waiting for the other browser model to finish on the GPU…', 0, 0, 0, 0, 0, false, null);
    }
    await turn.ready;

    // Hold the GPU lease (util.js) for exactly as long as this worker lives, so every
    // continuous effect in the app stops while WebLLM is generating and being timed.
    const leaseOwner = `webllm:${modelId}`;
    const releaseLease = () => window.poGpuLease?.release(leaseOwner);
    window.poGpuLease?.acquire(leaseOwner);

    const worker = new Worker('/js/webllm-worker.js?v=16', { type: 'module' });
    workers[modelId] = worker;
    worker.releaseTurn = turn.release;
    // Terminating, not just forgetting, the worker is what frees its engine's GPU memory
    // before the next model in the queue loads.
    const finish = () => {
        releaseLease();
        worker.terminate();
        turn.release();
        if (workers[modelId] === worker) delete workers[modelId];
    };

    worker.onmessage = (event) => {
        const msg = event.data;
        if (msg.type === 'status') {
            dotnetRef.invokeMethodAsync('ReceiveStatusUpdate', modelId, msg.status, msg.tokenCount, msg.elapsedMs,
                msg.detail ?? null,
                msg.htmlTagCount ?? 0,
                msg.openTagDepth ?? 0,
                msg.styleRuleCount ?? 0,
                msg.repetitionScore ?? 0,
                msg.prefillSpeedTps ?? 0,
                msg.cacheHit ?? false,
                msg.htmlPreview ?? null);
        } else if (msg.type === 'complete') {
            finish();
            dotnetRef.invokeMethodAsync('ReceiveComplete', modelId, msg.htmlOutput, msg.tokenCount, msg.totalMs, msg.warmUpMs);
        } else if (msg.type === 'error') {
            finish();
            dotnetRef.invokeMethodAsync('ReceiveError', modelId, msg.reason);
        }
    };

    worker.onerror = (err) => {
        finish();
        dotnetRef.invokeMethodAsync('ReceiveError', modelId, err.message || 'Web Worker error');
    };

    // Resolve where the worker should load weights from. Check local presence via the
    // server API (a 200 JSON) instead of a static HEAD that logs a 404 for every model
    // not downloaded locally; fall back to the CDN templates (skipping the noisy probe).
    let availability = null;
    try {
        const r = await fetch(`/api/models/download-status/${encodeURIComponent(webLlmModelId)}`,
            { credentials: 'include', cache: 'no-store' });
        if (r.ok && (await r.json())?.downloaded) {
            availability = { available: true, source: 'local', baseUrl: `${window.location.origin}/models/${webLlmModelId}/` };
        }
    } catch { /* fall through to CDN resolution */ }
    try {
        if (!availability) {
            availability = await window.resolveBrowserModelAvailability(
                webLlmModelId,
                window.location.origin + '/models/',
                cdnBaseUrlTemplates,
                /* skipLocalProbe */ true);
        }

        worker.postMessage({ modelId, webLlmModelId, prompt, localModelBaseUrl: availability.baseUrl });
    } catch (err) {
        // The worker never got its job, so no message will ever release the lease for it —
        // a leaked lease would switch every effect off for the rest of the session, and a
        // held GPU turn would park every later browser model behind it.
        finish();
        throw err;
    }
};
