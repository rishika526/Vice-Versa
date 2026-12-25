import ggwaveFactory, { type GGWaveInstance } from 'ggwave';

export const GGWAVE_SAMPLE_RATE = 48000;
export const GGWAVE_SAMPLES_PER_FRAME = 1024;
export const DEFAULT_TX_COOLDOWN_MS = 2200;
export const TARGET_TX_PEAK_GAIN = 0.85;
export const CARRIER_WATCHDOG_MS = 13000;

export type AcousticProtocolKey =
  | 'AUDIBLE_NORMAL'
  | 'AUDIBLE_FAST'
  | 'AUDIBLE_FASTEST'
  | 'ULTRASOUND_NORMAL'
  | 'ULTRASOUND_FAST'
  | 'ULTRASOUND_FASTEST';

export const ACOUSTIC_PROTOCOLS: Array<{
  key: AcousticProtocolKey;
  label: string;
  hint: string;
}> = [
  { key: 'AUDIBLE_NORMAL', label: 'Audible Normal', hint: 'Most reliable across speakers & mics' },
  { key: 'AUDIBLE_FAST', label: 'Audible Fast', hint: '2x faster audible tones' },
  { key: 'AUDIBLE_FASTEST', label: 'Audible Fastest', hint: 'Fastest audible burst' },
  { key: 'ULTRASOUND_NORMAL', label: 'Ultrasound Normal', hint: 'Near-silent (~15 kHz+)' },
  { key: 'ULTRASOUND_FAST', label: 'Ultrasound Fast', hint: 'Near-silent fast' },
  { key: 'ULTRASOUND_FASTEST', label: 'Ultrasound Fastest', hint: 'Near-silent fastest' },
];

export type RxStage =
  | 'idle'
  | 'listening'
  | 'carrier_detected'
  | 'analyzing'
  | 'decoded'
  | 'ecc_failed'
  | 'error';

export interface RxDiagnosticsSnapshot {
  stage: RxStage;
  message: string;
  rmsPct: number;
  peakPct: number;
  framesCaptured: number;
  captureMode: 'Worklet' | 'ScriptProc' | 'Idle';
  sampleRateHz: number;
  echoCancellation: boolean | null;
  noiseSuppression: boolean | null;
  autoGainControl: boolean | null;
}

export interface AudioInputDeviceOption {
  deviceId: string;
  label: string;
}

export interface TransmitResult {
  protocol: AcousticProtocolKey;
  volume: number;
  sampleRate: number;
  durationMs: number;
  samples: Float32Array;
  peak: number;
}

type LogListener = (line: string) => void;
const logListeners = new Set<LogListener>();

function emitLogLine(line: string): void {
  const trimmed = String(line ?? '').trim();
  if (!trimmed) return;
  for (const listener of logListeners) {
    try {
      listener(trimmed);
    } catch {
      // ignore listener errors
    }
  }
}

export function subscribeGGWaveLogs(listener: LogListener): () => void {
  logListeners.add(listener);
  return () => {
    logListeners.delete(listener);
  };
}

/**
 * Exact byte reinterpretation for Emscripten/ggwave TypedArray views.
 * Never iterate bytes with Float32Array.from(raw); copy raw bytes into a fresh ArrayBuffer.
 */
export function convertTypedArray<T extends ArrayBufferView>(
  src: ArrayBufferView,
  TargetCtor: new (buffer: ArrayBuffer) => T
): T {
  const copy = new ArrayBuffer(src.byteLength);
  new Uint8Array(copy).set(new Uint8Array(src.buffer, src.byteOffset, src.byteLength));
  return new TargetCtor(copy);
}

/**
 * Linear PCM resampler for converting between hardware sample rates (e.g. 44.1 kHz)
 * and ggwave's mandatory 48,000 Hz internal sample rate.
 */
export function resamplePcmLinear(
  input: Float32Array,
  fromRate: number,
  toRate: number
): Float32Array {
  if (input.length === 0 || fromRate === toRate || fromRate <= 0 || toRate <= 0) {
    return input;
  }
  const ratio = fromRate / toRate;
  const outLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLength);
  const lastIndex = input.length - 1;

  for (let i = 0; i < outLength; i++) {
    const srcPos = i * ratio;
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const s0 = input[Math.min(idx, lastIndex)];
    const s1 = input[Math.min(idx + 1, lastIndex)];
    out[i] = s0 + (s1 - s0) * frac;
  }
  return out;
}

let ggwaveModulePromise: Promise<GGWaveInstance> | null = null;

function resolveGGWaveFactory(): (config?: {
  print?: (t: string) => void;
  printErr?: (t: string) => void;
}) => Promise<GGWaveInstance> {
  const imported = ggwaveFactory as unknown as
    | ((config?: unknown) => Promise<GGWaveInstance>)
    | { default?: (config?: unknown) => Promise<GGWaveInstance> };

  if (typeof imported === 'function') {
    return imported;
  }
  if (imported && typeof imported.default === 'function') {
    return imported.default;
  }
  throw new Error('Failed to resolve ggwave factory export');
}

export async function getGGWaveModule(): Promise<GGWaveInstance> {
  if (!ggwaveModulePromise) {
    ggwaveModulePromise = (async () => {
      const factory = resolveGGWaveFactory();
      const mod = await factory({
        print: (text: string) => emitLogLine(text),
        printErr: (text: string) => emitLogLine(text),
      });
      if (typeof mod.enableLog === 'function') {
        mod.enableLog();
      }
      return mod;
    })().catch((err) => {
      ggwaveModulePromise = null;
      throw err;
    });
  }
  return ggwaveModulePromise;
}

export function resolveProtocolEnum(
  mod: GGWaveInstance,
  protocol: AcousticProtocolKey
): unknown {
  const map: Record<AcousticProtocolKey, unknown> = {
    AUDIBLE_NORMAL: mod.ProtocolId.GGWAVE_PROTOCOL_AUDIBLE_NORMAL,
    AUDIBLE_FAST: mod.ProtocolId.GGWAVE_PROTOCOL_AUDIBLE_FAST,
    AUDIBLE_FASTEST: mod.ProtocolId.GGWAVE_PROTOCOL_AUDIBLE_FASTEST,
    ULTRASOUND_NORMAL: mod.ProtocolId.GGWAVE_PROTOCOL_ULTRASOUND_NORMAL,
    ULTRASOUND_FAST: mod.ProtocolId.GGWAVE_PROTOCOL_ULTRASOUND_FAST,
    ULTRASOUND_FASTEST: mod.ProtocolId.GGWAVE_PROTOCOL_ULTRASOUND_FASTEST,
  };
  return map[protocol] ?? mod.ProtocolId.GGWAVE_PROTOCOL_AUDIBLE_NORMAL;
}

/**
 * Pure 48 kHz encode helper (works in Node/Vitest & Browser).
 */
export async function encodeTextToPcm48k(
  text: string,
  protocol: AcousticProtocolKey = 'AUDIBLE_NORMAL',
  volume = 55
): Promise<Float32Array> {
  const mod = await getGGWaveModule();
  const params = mod.getDefaultParameters();
  params.sampleRateInp = GGWAVE_SAMPLE_RATE;
  params.sampleRateOut = GGWAVE_SAMPLE_RATE;
  params.sampleRate = GGWAVE_SAMPLE_RATE;
  params.samplesPerFrame = GGWAVE_SAMPLES_PER_FRAME;
  params.soundMarkerThreshold = 3;
  params.sampleFormatInp = mod.SampleFormat.GGWAVE_SAMPLE_FORMAT_F32;
  params.sampleFormatOut = mod.SampleFormat.GGWAVE_SAMPLE_FORMAT_F32;
  params.operatingMode = mod.GGWAVE_OPERATING_MODE_TX;

  const txInstance = mod.init(params);
  if (txInstance < 0) {
    throw new Error('ggwave TX init failed');
  }
  try {
    const clampedVolume = Math.max(1, Math.min(100, Math.round(volume)));
    const protoEnum = resolveProtocolEnum(mod, protocol);
    const rawWaveform = mod.encode(txInstance, text, protoEnum, clampedVolume);
    return convertTypedArray(rawWaveform, Float32Array);
  } finally {
    mod.free(txInstance);
  }
}

function buildSpeakerWakeLeaderAndTail(corePcm48k: Float32Array): Float32Array {
  const leaderSamples = Math.round(GGWAVE_SAMPLE_RATE * 0.25); // 250 ms sub-audible 120 Hz DAC wake-up
  const tailSamples = Math.round(GGWAVE_SAMPLE_RATE * 0.25); // 250 ms silent tail
  const out = new Float32Array(leaderSamples + corePcm48k.length + tailSamples);

  for (let i = 0; i < leaderSamples; i++) {
    const env = Math.min(1, i / 240, (leaderSamples - i) / 240);
    out[i] = Math.sin((2 * Math.PI * 120 * i) / GGWAVE_SAMPLE_RATE) * 0.0005 * env;
  }
  out.set(corePcm48k, leaderSamples);
  return out;
}

let sharedAudioCtx: AudioContext | null = null;
let transmitting = false;

export function isTransmitting(): boolean {
  return transmitting;
}

async function getOrCreateAudioContext(): Promise<AudioContext> {
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    throw new Error('Web Audio API is not supported in this browser.');
  }
  if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
    sharedAudioCtx = new AudioCtx({ sampleRate: GGWAVE_SAMPLE_RATE });
  }
  if (sharedAudioCtx.state === 'suspended') {
    await sharedAudioCtx.resume();
  }
  return sharedAudioCtx;
}

/**
 * Play acoustic waveform through speakers with wake-up leader, analyser hook,
 * onended + fallback timeout, and non-overlapping cooldown lock.
 */
export async function transmitText(
  text: string,
  options: {
    protocol?: AcousticProtocolKey;
    volume?: number;
    cooldownMs?: number;
    onWaveform?: (samples: Float32Array, peak: number) => void;
  } = {}
): Promise<TransmitResult> {
  if (transmitting) {
    throw new Error('Acoustic transmission already in progress');
  }
  if (!text) {
    throw new Error('Cannot transmit empty payload');
  }

  transmitting = true;
  const protocol = options.protocol ?? 'AUDIBLE_NORMAL';
  const volume = Math.max(1, Math.min(100, Math.round(options.volume ?? 55)));
  const cooldownMs = options.cooldownMs ?? DEFAULT_TX_COOLDOWN_MS;

  try {
    const ctx = await getOrCreateAudioContext();
    const corePcm48k = await encodeTextToPcm48k(text, protocol, volume);
    if (corePcm48k.length === 0) {
      throw new Error('ggwave produced empty waveform');
    }

    const padded48k = buildSpeakerWakeLeaderAndTail(corePcm48k);
    const playbackSamples =
      ctx.sampleRate === GGWAVE_SAMPLE_RATE
        ? padded48k
        : resamplePcmLinear(padded48k, GGWAVE_SAMPLE_RATE, ctx.sampleRate);

    let peak = 0;
    for (let i = 0; i < playbackSamples.length; i++) {
      const a = Math.abs(playbackSamples[i]);
      if (a > peak) peak = a;
    }

    // Normalize playback waveform cleanly to ~0.85 peak (avoids clipping & quiet dropouts)
    const gainScale = peak > 0.001 ? Math.min(2.5, TARGET_TX_PEAK_GAIN / peak) : 1.0;
    if (Math.abs(gainScale - 1.0) > 0.01) {
      for (let i = 0; i < playbackSamples.length; i++) {
        playbackSamples[i] = Math.max(-0.98, Math.min(0.98, playbackSamples[i] * gainScale));
      }
      peak = Math.min(0.98, peak * gainScale);
    }

    options.onWaveform?.(playbackSamples, peak);

    const buffer = ctx.createBuffer(1, playbackSamples.length, ctx.sampleRate);
    buffer.getChannelData(0).set(playbackSamples);

    const source = ctx.createBufferSource();
    source.buffer = buffer;

    const txGainNode = ctx.createGain();
    txGainNode.gain.value = 1.0;

    const analyserNode = ctx.createAnalyser();
    analyserNode.fftSize = 1024;

    source.connect(txGainNode);
    txGainNode.connect(analyserNode);
    analyserNode.connect(ctx.destination);

    const durationMs = Math.round((playbackSamples.length / ctx.sampleRate) * 1000);

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(fallbackTimer);
        source.onended = null;
        try {
          source.disconnect();
          txGainNode.disconnect();
          analyserNode.disconnect();
        } catch {
          // ignore disconnect errors
        }
        resolve();
      };

      const fallbackTimer = window.setTimeout(finish, durationMs + 2500);
      source.onended = finish;
      source.start();
    });

    if (cooldownMs > 0) {
      await new Promise((r) => window.setTimeout(r, cooldownMs));
    }

    return {
      protocol,
      volume,
      sampleRate: ctx.sampleRate,
      durationMs,
      samples: playbackSamples,
      peak,
    };
  } finally {
    transmitting = false;
  }
}

export function isSecureAudioContext(): boolean {
  if (typeof window === 'undefined') return true;
  if (window.isSecureContext) return true;
  const host = window.location.hostname;
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

export async function listAudioInputDevices(): Promise<AudioInputDeviceOption[]> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
    return [];
  }
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices
    .filter((d) => d.kind === 'audioinput')
    .map((d, idx) => ({
      deviceId: d.deviceId,
      label: d.label || `Microphone ${idx + 1}`,
    }));
}

const RX_WORKLET_PROCESSOR_CODE = `
class F2RAcousticRxProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buf = new Float32Array(1024);
    this._offset = 0;
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const ch = input[0];
    let i = 0;
    while (i < ch.length) {
      const remaining = 1024 - this._offset;
      const toCopy = Math.min(remaining, ch.length - i);
      this._buf.set(ch.subarray(i, i + toCopy), this._offset);
      this._offset += toCopy;
      i += toCopy;
      if (this._offset === 1024) {
        const out = this._buf;
        this.port.postMessage(out, [out.buffer]);
        this._buf = new Float32Array(1024);
        this._offset = 0;
      }
    }
    return true;
  }
}
registerProcessor('f2r-acoustic-rx-processor', F2RAcousticRxProcessor);
`;

export interface AcousticRxController {
  stop: () => Promise<void>;
  getAnalyser: () => AnalyserNode | null;
}

export interface StartAcousticRxOptions {
  deviceId?: string;
  onFrameDecoded: (payload: string) => void;
  onDiagnostics: (snapshot: RxDiagnosticsSnapshot) => void;
  onLogLine?: (line: string) => void;
}

function decodeUint8Payload(mod: GGWaveInstance, rxInstance: number, floatFrame: Float32Array): string | null {
  const int8Frame = convertTypedArray(floatFrame, Int8Array);
  const res = mod.decode(rxInstance, int8Frame);
  if (res && res.length > 0) {
    const copied = new Uint8Array(res.length);
    copied.set(res);
    return new TextDecoder('utf-8').decode(copied);
  }
  return null;
}

export async function startAcousticRx(
  options: StartAcousticRxOptions
): Promise<AcousticRxController> {
  if (!isSecureAudioContext()) {
    throw new Error(
      'Microphone access requires HTTPS or localhost. Open this app via HTTPS (e.g. https://<LAN-IP>:5173) on mobile browsers.'
    );
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('Microphone capture is not supported in this browser.');
  }

  const mod = await getGGWaveModule();
  const ctx = await getOrCreateAudioContext();

  const initRxInstance = (): number => {
    const params = mod.getDefaultParameters();
    params.sampleRateInp = GGWAVE_SAMPLE_RATE;
    params.sampleRateOut = GGWAVE_SAMPLE_RATE;
    params.sampleRate = GGWAVE_SAMPLE_RATE;
    params.samplesPerFrame = GGWAVE_SAMPLES_PER_FRAME;
    params.soundMarkerThreshold = 3;
    params.sampleFormatInp = mod.SampleFormat.GGWAVE_SAMPLE_FORMAT_F32;
    params.sampleFormatOut = mod.SampleFormat.GGWAVE_SAMPLE_FORMAT_F32;
    params.operatingMode = mod.GGWAVE_OPERATING_MODE_RX;
    const id = mod.init(params);
    if (id < 0) {
      throw new Error('ggwave RX init failed');
    }
    return id;
  };

  let rxInstance = initRxInstance();

  const baseAudioConstraints: MediaTrackConstraints & { voiceIsolation?: boolean } = {
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
    voiceIsolation: false,
    ...(options.deviceId ? { deviceId: { exact: options.deviceId } } : {}),
  };

  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: baseAudioConstraints });
  } catch (err) {
    if (err instanceof Error && err.name === 'OverconstrainedError') {
      const fallbackConstraints: MediaTrackConstraints = {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        ...(options.deviceId ? { deviceId: { exact: options.deviceId } } : {}),
      };
      stream = await navigator.mediaDevices.getUserMedia({ audio: fallbackConstraints });
    } else {
      mod.free(rxInstance);
      throw err;
    }
  }

  const track = stream.getAudioTracks()[0];
  if (track?.applyConstraints) {
    try {
      await track.applyConstraints({
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        voiceIsolation: false,
      } as MediaTrackConstraints);
    } catch {
      try {
        await track.applyConstraints({
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        });
      } catch {
        // best-effort constraint application
      }
    }
  }

  const settings = track?.getSettings?.() ?? {};
  const ecSetting = typeof settings.echoCancellation === 'boolean' ? settings.echoCancellation : null;
  const nsSetting = typeof settings.noiseSuppression === 'boolean' ? settings.noiseSuppression : null;
  const agcSetting = typeof settings.autoGainControl === 'boolean' ? settings.autoGainControl : null;

  let stopped = false;
  let framesCaptured = 0;
  let currentStage: RxStage = 'listening';
  let currentMessage = 'Listening for acoustic signal...';
  let captureMode: 'Worklet' | 'ScriptProc' = 'Worklet';
  let carrierWatchdog: number | null = null;
  let lastRmsPct = 0;
  let lastPeakPct = 0;

  const emitDiagnostics = () => {
    options.onDiagnostics({
      stage: currentStage,
      message: currentMessage,
      rmsPct: lastRmsPct,
      peakPct: lastPeakPct,
      framesCaptured,
      captureMode,
      sampleRateHz: ctx.sampleRate,
      echoCancellation: ecSetting,
      noiseSuppression: nsSetting,
      autoGainControl: agcSetting,
    });
  };

  const clearWatchdog = () => {
    if (carrierWatchdog !== null) {
      window.clearTimeout(carrierWatchdog);
      carrierWatchdog = null;
    }
  };

  const startWatchdog = () => {
    clearWatchdog();
    carrierWatchdog = window.setTimeout(() => {
      if (stopped) return;
      emitLogLine('ggwave: carrier watchdog timeout (13s) — resetting RX decoder');
      try {
        mod.free(rxInstance);
      } catch {
        // ignore
      }
      rxInstance = initRxInstance();
      currentStage = 'listening';
      currentMessage = 'Decoder reset after stalled carrier; listening...';
      emitDiagnostics();
    }, CARRIER_WATCHDOG_MS);
  };

  const unsubLogs = subscribeGGWaveLogs((line) => {
    options.onLogLine?.(line);
    if (line.includes('Receiving sound data')) {
      currentStage = 'carrier_detected';
      currentMessage = 'Carrier detected — receiving acoustic frames...';
      startWatchdog();
      emitDiagnostics();
    } else if (
      line.includes('Received end marker') ||
      line.includes('Analyzing captured data')
    ) {
      currentStage = 'analyzing';
      currentMessage = 'End marker received — analyzing captured tones...';
      emitDiagnostics();
    } else if (
      line.includes('Failed to capture sound data') ||
      line.includes('Failed to decode')
    ) {
      clearWatchdog();
      currentStage = 'ecc_failed';
      currentMessage = 'ECC/demodulation failed — move speaker closer or reduce noise';
      emitDiagnostics();
    } else if (line.includes('Received sound data successfully')) {
      clearWatchdog();
      currentStage = 'decoded';
      currentMessage = 'Acoustic payload decoded cleanly';
      emitDiagnostics();
    }
  });

  const handleStateChange = () => {
    if (!stopped && ctx.state === 'suspended') {
      void ctx.resume().catch(() => undefined);
    }
  };
  ctx.addEventListener('statechange', handleStateChange);

  const source = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  source.connect(analyser);

  const muteGain = ctx.createGain();
  muteGain.gain.value = 0;

  let pending48k = new Float32Array(0);
  const pushIncomingPcm = (chunk: Float32Array) => {
    if (stopped || chunk.length === 0) return;

    let sumSq = 0;
    let peak = 0;
    for (let i = 0; i < chunk.length; i++) {
      const s = chunk[i];
      sumSq += s * s;
      const a = Math.abs(s);
      if (a > peak) peak = a;
    }
    lastRmsPct = Math.min(100, Math.round(Math.sqrt(sumSq / chunk.length) * 100 * 3));
    lastPeakPct = Math.min(100, Math.round(peak * 100));

    const resampled =
      ctx.sampleRate === GGWAVE_SAMPLE_RATE
        ? chunk
        : resamplePcmLinear(chunk, ctx.sampleRate, GGWAVE_SAMPLE_RATE);

    const combined = new Float32Array(pending48k.length + resampled.length);
    combined.set(pending48k, 0);
    combined.set(resampled, pending48k.length);

    let offset = 0;
    while (offset + GGWAVE_SAMPLES_PER_FRAME <= combined.length) {
      const frame = combined.subarray(offset, offset + GGWAVE_SAMPLES_PER_FRAME);
      offset += GGWAVE_SAMPLES_PER_FRAME;
      framesCaptured++;

      const decoded = decodeUint8Payload(mod, rxInstance, frame);
      if (decoded) {
        clearWatchdog();
        currentStage = 'decoded';
        currentMessage = `Decoded ${decoded.length} chars`;
        options.onFrameDecoded(decoded);
      }
    }

    pending48k = combined.slice(offset);
    emitDiagnostics();
  };

  let captureNode: AudioNode;
  let workletBlobUrl: string | null = null;
  let scriptNode: ScriptProcessorNode | null = null;
  let workletNode: AudioWorkletNode | null = null;

  if (typeof AudioWorkletNode !== 'undefined' && ctx.audioWorklet) {
    try {
      const blob = new Blob([RX_WORKLET_PROCESSOR_CODE], { type: 'application/javascript' });
      workletBlobUrl = URL.createObjectURL(blob);
      await ctx.audioWorklet.addModule(workletBlobUrl);
      workletNode = new AudioWorkletNode(ctx, 'f2r-acoustic-rx-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
      });
      workletNode.port.onmessage = (evt: MessageEvent<Float32Array>) => {
        if (evt.data instanceof Float32Array) {
          pushIncomingPcm(evt.data);
        }
      };
      captureNode = workletNode;
      captureMode = 'Worklet';
    } catch {
      captureMode = 'ScriptProc';
      scriptNode = ctx.createScriptProcessor(4096, 1, 1);
      scriptNode.onaudioprocess = (ev) => {
        pushIncomingPcm(new Float32Array(ev.inputBuffer.getChannelData(0)));
      };
      captureNode = scriptNode;
    }
  } else {
    captureMode = 'ScriptProc';
    scriptNode = ctx.createScriptProcessor(4096, 1, 1);
    scriptNode.onaudioprocess = (ev) => {
      pushIncomingPcm(new Float32Array(ev.inputBuffer.getChannelData(0)));
    };
    captureNode = scriptNode;
  }

  // CRITICAL: Route captureNode through a silent GainNode(0) to ctx.destination
  // so Chrome/Edge/Android continuously pull audio frames.
  source.connect(captureNode);
  captureNode.connect(muteGain);
  muteGain.connect(ctx.destination);

  emitDiagnostics();

  return {
    getAnalyser: () => analyser,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      clearWatchdog();
      unsubLogs();
      ctx.removeEventListener('statechange', handleStateChange);
      try {
        source.disconnect();
        analyser.disconnect();
        captureNode.disconnect();
        muteGain.disconnect();
      } catch {
        // ignore
      }
      if (workletNode) {
        workletNode.port.onmessage = null;
      }
      if (scriptNode) {
        scriptNode.onaudioprocess = null;
      }
      if (workletBlobUrl) {
        URL.revokeObjectURL(workletBlobUrl);
      }
      for (const t of stream.getTracks()) {
        t.stop();
      }
      try {
        mod.free(rxInstance);
      } catch {
        // ignore
      }
      options.onDiagnostics({
        stage: 'idle',
        message: 'Receiver stopped',
        rmsPct: 0,
        peakPct: 0,
        framesCaptured,
        captureMode: 'Idle',
        sampleRateHz: ctx.sampleRate,
        echoCancellation: ecSetting,
        noiseSuppression: nsSetting,
        autoGainControl: agcSetting,
      });
    },
  };
}
