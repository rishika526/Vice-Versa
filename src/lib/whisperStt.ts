export interface WhisperTranscriptionResult {
  text: string;
  latencyMs: number;
  durationSec: number;
}

type WorkerOutMessage =
  | { type: 'progress'; progress: number }
  | { type: 'ready' }
  | { type: 'result'; text: string; latencyMs: number }
  | { type: 'error'; message: string };

const TARGET_SAMPLE_RATE = 16000;
const MIN_DURATION_SEC = 0.3;
const MIN_PEAK_AMPLITUDE = 0.005;

let workerInstance: Worker | null = null;
let modelReady = false;
let latestProgress = 0;

const progressListeners = new Set<(progress: number) => void>();
let pendingPreload: {
  promise: Promise<void>;
  resolve: () => void;
  reject: (err: Error) => void;
} | null = null;

let pendingTranscribe: {
  resolve: (value: { text: string; latencyMs: number }) => void;
  reject: (err: Error) => void;
} | null = null;

// Active recording state (single clean getUserMedia stream)
let activeStream: MediaStream | null = null;
let activeRecorder: MediaRecorder | null = null;
let recordedChunks: BlobPart[] = [];
let recorderMimeType = '';

function notifyProgress(progress: number) {
  latestProgress = progress;
  progressListeners.forEach((cb) => cb(progress));
}

function getWorker(): Worker {
  if (!workerInstance) {
    workerInstance = new Worker(new URL('../workers/whisperWorker.ts', import.meta.url), {
      type: 'module',
    });

    workerInstance.addEventListener('message', (event: MessageEvent<WorkerOutMessage>) => {
      const msg = event.data;
      if (!msg) return;

      if (msg.type === 'progress') {
        notifyProgress(msg.progress);
        return;
      }

      if (msg.type === 'ready') {
        modelReady = true;
        notifyProgress(100);
        if (pendingPreload) {
          pendingPreload.resolve();
          pendingPreload = null;
        }
        return;
      }

      if (msg.type === 'result') {
        modelReady = true;
        notifyProgress(100);
        if (pendingPreload) {
          pendingPreload.resolve();
          pendingPreload = null;
        }
        if (pendingTranscribe) {
          pendingTranscribe.resolve({
            text: msg.text,
            latencyMs: msg.latencyMs,
          });
          pendingTranscribe = null;
        }
        return;
      }

      if (msg.type === 'error') {
        const err = new Error(msg.message || 'Voice transcription unavailable right now — type your note instead.');
        if (pendingTranscribe) {
          pendingTranscribe.reject(err);
          pendingTranscribe = null;
        }
        if (pendingPreload) {
          pendingPreload.reject(err);
          pendingPreload = null;
        }
      }
    });

    workerInstance.addEventListener('error', (event: ErrorEvent) => {
      const err = new Error(event.message || 'Voice processing unavailable right now — type your note instead.');
      if (pendingTranscribe) {
        pendingTranscribe.reject(err);
        pendingTranscribe = null;
      }
      if (pendingPreload) {
        pendingPreload.reject(err);
        pendingPreload = null;
      }
    });
  }

  return workerInstance;
}

export function isWhisperReady(): boolean {
  return modelReady;
}

/**
 * Warms up and caches the Whisper ONNX model in the background without freezing the UI.
 */
export function preloadWhisper(onProgress?: (progress: number) => void): Promise<void> {
  if (onProgress) {
    progressListeners.add(onProgress);
    if (latestProgress > 0) {
      onProgress(latestProgress);
    }
  }

  if (modelReady) {
    onProgress?.(100);
    return Promise.resolve();
  }

  if (pendingPreload) {
    return pendingPreload.promise;
  }

  const worker = getWorker();
  let resolveFn!: () => void;
  let rejectFn!: (err: Error) => void;
  const promise = new Promise<void>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });

  pendingPreload = { promise, resolve: resolveFn, reject: rejectFn };
  worker.postMessage({ type: 'preload' });

  return promise;
}

export function unsubscribeWhisperProgress(onProgress: (progress: number) => void): void {
  progressListeners.delete(onProgress);
}

function getBestAudioMimeType(): string | undefined {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return undefined;
  }
  const candidates = ['audio/webm;codecs=opus', 'audio/webm'];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return undefined;
}

function stopStreamTracks(stream: MediaStream | null) {
  if (!stream) return;
  stream.getTracks().forEach((track) => {
    try {
      track.stop();
    } catch {
      // ignore track stop errors
    }
  });
}

/**
 * Starts a single clean getUserMedia microphone recording stream.
 * Never connects the microphone stream to audioContext.destination (zero speaker feedback).
 */
export async function startRecording(): Promise<void> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    throw new Error('Microphone recording is not supported in this browser.');
  }

  if (typeof MediaRecorder === 'undefined') {
    throw new Error('Voice recording is not supported on this device — type your note instead.');
  }

  // Clean up any leftover stream before starting a fresh one
  cancelRecording();

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });

  const mimeType = getBestAudioMimeType();
  const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);

  recordedChunks = [];
  recorderMimeType = mimeType || recorder.mimeType || 'audio/webm';
  activeStream = stream;
  activeRecorder = recorder;

  recorder.ondataavailable = (event: BlobEvent) => {
    if (event.data && event.data.size > 0) {
      recordedChunks.push(event.data);
    }
  };

  recorder.start(200);
}

/**
 * Cancels an active recording without transcribing and releases the mic immediately.
 */
export function cancelRecording(): void {
  if (activeRecorder && activeRecorder.state !== 'inactive') {
    try {
      activeRecorder.stop();
    } catch {
      // ignore
    }
  }
  stopStreamTracks(activeStream);
  activeRecorder = null;
  activeStream = null;
  recordedChunks = [];
}

function getAudioContextConstructor(): typeof AudioContext {
  const win = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  const Ctx = win.AudioContext || win.webkitAudioContext;
  if (!Ctx) {
    throw new Error('Audio processing is unavailable on this device — type your note instead.');
  }
  return Ctx;
}

function computePeakAmplitude(samples: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const abs = Math.abs(samples[i]);
    if (abs > peak) peak = abs;
  }
  return peak;
}

/**
 * Stops recording, releases the mic indicator immediately, decodes & resamples audio to
 * 16 kHz mono Float32Array PCM, checks for silence, and transcribes inside whisperWorker.
 */
export async function stopAndTranscribe(): Promise<WhisperTranscriptionResult> {
  const recorder = activeRecorder;
  const stream = activeStream;

  if (!recorder) {
    throw new Error('No active recording to transcribe.');
  }

  const audioBlob = await new Promise<Blob>((resolve, reject) => {
    const handleStop = () => {
      // Release mic hardware indicator immediately
      stopStreamTracks(stream);
      const blob = new Blob(recordedChunks, { type: recorderMimeType || 'audio/webm' });
      activeRecorder = null;
      activeStream = null;
      recordedChunks = [];
      resolve(blob);
    };

    const handleError = () => {
      stopStreamTracks(stream);
      activeRecorder = null;
      activeStream = null;
      recordedChunks = [];
      reject(new Error('Failed to capture audio from microphone.'));
    };

    recorder.addEventListener('stop', handleStop, { once: true });
    recorder.addEventListener('error', handleError, { once: true });

    if (recorder.state === 'inactive') {
      handleStop();
    } else {
      recorder.stop();
      // Immediately stop mic tracks so the browser mic indicator shuts off right away
      stopStreamTracks(stream);
    }
  });

  if (audioBlob.size === 0) {
    throw new Error('No audio detected — check microphone input');
  }

  const arrayBuffer = await audioBlob.arrayBuffer();
  const AudioCtx = getAudioContextConstructor();
  const audioCtx = new AudioCtx();

  let decoded: AudioBuffer;
  try {
    decoded = await audioCtx.decodeAudioData(arrayBuffer);
  } finally {
    await audioCtx.close().catch(() => undefined);
  }

  const durationSec = Number(decoded.duration.toFixed(2));
  if (decoded.duration < MIN_DURATION_SEC) {
    throw new Error('No audio detected — check microphone input');
  }

  // Resample to exact 16,000 Hz mono Float32Array using OfflineAudioContext
  const targetLength = Math.max(1, Math.ceil(decoded.duration * TARGET_SAMPLE_RATE));
  const offlineCtx = new OfflineAudioContext(1, targetLength, TARGET_SAMPLE_RATE);
  const bufferSource = offlineCtx.createBufferSource();
  bufferSource.buffer = decoded;
  bufferSource.connect(offlineCtx.destination);
  bufferSource.start(0);

  const rendered = await offlineCtx.startRendering();
  const pcmMono = new Float32Array(rendered.getChannelData(0));

  // Silent-mic guard
  const peakAmplitude = computePeakAmplitude(pcmMono);
  if (peakAmplitude < MIN_PEAK_AMPLITUDE) {
    throw new Error('No audio detected — check microphone input');
  }

  const worker = getWorker();
  if (pendingTranscribe) {
    pendingTranscribe.reject(new Error('Previous transcription superseded by a new recording.'));
    pendingTranscribe = null;
  }

  const { text, latencyMs } = await new Promise<{ text: string; latencyMs: number }>((resolve, reject) => {
    pendingTranscribe = { resolve, reject };
    // Transfer the Float32Array buffer zero-copy to the Web Worker
    worker.postMessage({ type: 'transcribe', audio: pcmMono }, [pcmMono.buffer]);
  });

  return {
    text,
    latencyMs,
    durationSec,
  };
}
