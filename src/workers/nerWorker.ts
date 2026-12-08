import { Gliner, type IEntityResult } from 'gliner';
import { env as xenovaEnv } from '@xenova/transformers';

// Configure Hugging Face tokenizer & cache settings for offline Browser Cache API persistence
xenovaEnv.allowLocalModels = false;
xenovaEnv.allowRemoteModels = true;
xenovaEnv.useBrowserCache = true;
if (xenovaEnv.backends?.onnx?.wasm) {
  xenovaEnv.backends.onnx.wasm.wasmPaths =
    'https://cdn.jsdelivr.net/npm/@xenova/transformers@2.17.2/dist/';
}

const MODEL_REPO_ID = 'onnx-community/gliner_small-v2.1';
const MODEL_ONNX_URL = `https://huggingface.co/${MODEL_REPO_ID}/resolve/main/onnx/model_int8.onnx`;
const ORT_WASM_CDN_URL = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.19.2/dist/';
const GLINER_CACHE_NAME = 'f2r-gliner-onnx-v1';

const CLINICAL_ENTITY_LABELS = [
  'medication',
  'medical procedure',
  'dosage',
  'administration route',
  'medical condition',
  'symptom',
];

interface WorkerContext {
  postMessage: (message: unknown) => void;
  addEventListener: (type: 'message', listener: (event: MessageEvent) => void) => void;
}

const workerSelf = globalThis as unknown as WorkerContext;

type IncomingMessage =
  | { type: 'preload' }
  | { type: 'extract'; requestId: number; text: string };

let glinerInstance: Gliner | null = null;
let initPromise: Promise<Gliner | null> | null = null;
let initFailedReason: string | null = null;

function isLowMemoryDevice(): boolean {
  const nav = globalThis.navigator as (Navigator & { deviceMemory?: number }) | undefined;
  return typeof nav?.deviceMemory === 'number' && nav.deviceMemory > 0 && nav.deviceMemory < 2;
}

/**
 * Fetches a binary asset using Browser Cache API first so model weights work 100% offline
 * after first load without bloating dist/ assets.
 */
async function loadCachedBinary(url: string): Promise<Uint8Array> {
  if (typeof caches !== 'undefined') {
    try {
      const cache = await caches.open(GLINER_CACHE_NAME);
      const cached = await cache.match(url);
      if (cached && cached.ok) {
        return new Uint8Array(await cached.arrayBuffer());
      }

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        throw new Error('Device offline before model cache populated');
      }

      const response = await fetch(url, { mode: 'cors' });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} fetching GLiNER asset`);
      }

      const cloned = response.clone();
      const buffer = await response.arrayBuffer();
      await cache.put(url, cloned).catch(() => undefined);
      return new Uint8Array(buffer);
    } catch (err) {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        throw err;
      }
      // Fall through to direct network fetch if Cache Storage is unavailable
    }
  }

  const response = await fetch(url, { mode: 'cors' });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} fetching GLiNER asset`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * Warms Cache Storage for jsDelivr ONNX Runtime WASM artifacts so offline runs resolve cleanly.
 */
async function warmRuntimeWasmCache(): Promise<void> {
  if (typeof caches === 'undefined') return;
  const targets = [
    `${ORT_WASM_CDN_URL}ort-wasm-simd-threaded.mjs`,
    `${ORT_WASM_CDN_URL}ort-wasm-simd-threaded.wasm`,
  ];
  try {
    const cache = await caches.open(GLINER_CACHE_NAME);
    await Promise.all(
      targets.map(async (url) => {
        const hit = await cache.match(url);
        if (hit && hit.ok) return;
        if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
        const resp = await fetch(url, { mode: 'cors' });
        if (resp.ok) {
          await cache.put(url, resp);
        }
      })
    );
  } catch {
    // Non-fatal: SW runtime cache or network handles fallback
  }
}

async function initGliner(): Promise<Gliner | null> {
  if (glinerInstance) return glinerInstance;
  if (initFailedReason) return null;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    if (isLowMemoryDevice()) {
      initFailedReason = 'Low-memory device detected (<2 GB RAM); using local clinical parser.';
      return null;
    }

    try {
      workerSelf.postMessage({ type: 'status', status: 'loading', modelName: MODEL_REPO_ID });
      await warmRuntimeWasmCache();
      const modelBytes = await loadCachedBinary(MODEL_ONNX_URL);

      const gliner = new Gliner({
        tokenizerPath: MODEL_REPO_ID,
        transformersSettings: {
          allowLocalModels: false,
          useBrowserCache: true,
        },
        onnxSettings: {
          modelPath: modelBytes,
          executionProvider: 'wasm',
          wasmPaths: ORT_WASM_CDN_URL,
          // Keep single-threaded inside dedicated worker so Cross-Origin-Isolation isn't required
          multiThread: true,
          maxThreads: 1,
          fetchBinary: false,
        },
        maxWidth: 12,
        modelType: 'span-level',
      });

      await gliner.initialize();
      glinerInstance = gliner;
      workerSelf.postMessage({ type: 'ready', modelName: MODEL_REPO_ID });
      return gliner;
    } catch (err) {
      initFailedReason = err instanceof Error ? err.message : String(err || 'GLiNER init failed');
      console.info('[F2R GLiNER ONNX] Preload fallback active:', initFailedReason);
      workerSelf.postMessage({
        type: 'fallback',
        reason: initFailedReason,
      });
      return null;
    }
  })();

  return initPromise;
}

workerSelf.addEventListener('message', async (event: MessageEvent<IncomingMessage>) => {
  const data = event.data;
  if (!data) return;

  if (data.type === 'preload') {
    await initGliner();
    return;
  }

  if (data.type === 'extract') {
    const startMs = performance.now();

    // Trigger preload quietly if not yet kicked off, without blocking extraction
    if (!initPromise) {
      void initGliner();
    }

    if (!glinerInstance) {
      workerSelf.postMessage({
        type: 'result',
        requestId: data.requestId,
        engine: 'fallback',
        modelName: 'Local Clinical Fallback',
        entities: [] as IEntityResult[],
        latencyMs: Math.max(1, Math.round(performance.now() - startMs)),
      });
      return;
    }

    try {
      const results = await glinerInstance.inference({
        texts: [data.text],
        entities: CLINICAL_ENTITY_LABELS,
        flatNer: true,
        threshold: 0.35,
        multiLabel: false,
      });

      const entities: IEntityResult[] = Array.isArray(results) && Array.isArray(results[0]) ? results[0] : [];
      workerSelf.postMessage({
        type: 'result',
        requestId: data.requestId,
        engine: 'onnx',
        modelName: MODEL_REPO_ID,
        entities,
        latencyMs: Math.max(1, Math.round(performance.now() - startMs)),
      });
    } catch (err) {
      console.warn('[F2R GLiNER ONNX] Inference error, falling back:', err);
      workerSelf.postMessage({
        type: 'result',
        requestId: data.requestId,
        engine: 'fallback',
        modelName: 'Local Clinical Fallback',
        entities: [] as IEntityResult[],
        latencyMs: Math.max(1, Math.round(performance.now() - startMs)),
      });
    }
  }
});
