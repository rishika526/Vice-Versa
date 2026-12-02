import { pipeline, env, type AutomaticSpeechRecognitionPipeline, type ProgressInfo } from '@huggingface/transformers';

// Configure Hugging Face Transformers for browser Cache API persistence (true offline / Airplane Mode)
env.allowLocalModels = false;
env.useBrowserCache = true;

const MODEL_ID = 'onnx-community/whisper-base.en';

interface WorkerContext {
  postMessage: (message: unknown) => void;
  addEventListener: (type: 'message', listener: (event: MessageEvent) => void) => void;
}

const workerSelf = globalThis as unknown as WorkerContext;

type IncomingWorkerMessage =
  | { type: 'preload' }
  | { type: 'transcribe'; audio: Float32Array };

let transcriberPromise: Promise<AutomaticSpeechRecognitionPipeline> | null = null;
let lastPostedProgress = -1;

function postProgress(progress: number) {
  const clamped = Math.max(0, Math.min(100, Math.round(progress)));
  if (clamped !== lastPostedProgress) {
    lastPostedProgress = clamped;
    workerSelf.postMessage({ type: 'progress', progress: clamped });
  }
}

function handleProgressCallback(info: ProgressInfo) {
  if (info.status === 'progress_total' || info.status === 'progress') {
    if (typeof info.progress === 'number' && Number.isFinite(info.progress)) {
      postProgress(info.progress);
    }
  } else if (info.status === 'ready') {
    postProgress(100);
  }
}

async function createWhisperPipeline(
  dtype: { encoder_model: 'q8' | 'fp32'; decoder_model_merged: 'q8' | 'q4' }
): Promise<AutomaticSpeechRecognitionPipeline> {
  const createPipeline = pipeline as unknown as (
    task: 'automatic-speech-recognition',
    model: string,
    options: Record<string, unknown>
  ) => Promise<AutomaticSpeechRecognitionPipeline>;

  return createPipeline('automatic-speech-recognition', MODEL_ID, {
    device: 'wasm',
    dtype,
    progress_callback: handleProgressCallback,
  });
}

async function getTranscriber(): Promise<AutomaticSpeechRecognitionPipeline> {
  if (!transcriberPromise) {
    transcriberPromise = (async () => {
      try {
        return await createWhisperPipeline({
          encoder_model: 'q8',
          decoder_model_merged: 'q8',
        });
      } catch (primaryErr) {
        console.warn('[F2R Whisper Worker] q8 session init failed, retrying with fp32/q4:', primaryErr);
        lastPostedProgress = -1;
        return await createWhisperPipeline({
          encoder_model: 'fp32',
          decoder_model_merged: 'q4',
        });
      }
    })().catch((err) => {
      // Reset promise so subsequent attempts can retry cleanly
      transcriberPromise = null;
      throw err;
    });
  }

  return transcriberPromise;
}

function cleanWhisperTranscript(raw: string): string {
  return raw
    .replace(/\[(BLANK_AUDIO|silence|inaudible|music|applause|laughter)\]/gi, ' ')
    .replace(/\((silence|inaudible|music|blank audio)\)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

workerSelf.addEventListener('message', async (event: MessageEvent<IncomingWorkerMessage>) => {
  const data = event.data;
  if (!data) return;

  try {
    if (data.type === 'preload') {
      await getTranscriber();
      postProgress(100);
      workerSelf.postMessage({ type: 'ready' });
      return;
    }

    if (data.type === 'transcribe') {
      const transcriber = await getTranscriber();
      const startTime = performance.now();

      const output = await transcriber(data.audio, { return_timestamps: false });
      const latencyMs = Math.round(performance.now() - startTime);

      const rawText = Array.isArray(output)
        ? output.map((item) => item?.text ?? '').join(' ')
        : output?.text ?? '';

      const text = cleanWhisperTranscript(rawText);

      workerSelf.postMessage({
        type: 'result',
        text,
        latencyMs,
      });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err || 'Whisper transcription failed');
    workerSelf.postMessage({
      type: 'error',
      message,
    });
  }
});
