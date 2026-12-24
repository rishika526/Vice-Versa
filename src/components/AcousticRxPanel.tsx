import React, { useEffect, useRef, useState } from 'react';
import {
  Mic,
  Square,
  Volume2,
  Trash2,
  Download,
  ChevronDown,
  ChevronUp,
  Radio,
} from 'lucide-react';
import {
  listAudioInputDevices,
  startAcousticRx,
  type AcousticRxController,
  type AudioInputDeviceOption,
  type RxDiagnosticsSnapshot,
} from '../lib/acousticModem';
import {
  AcousticPacketReceiver,
  type PacketLogEntry,
  type SimLoraTelemetry,
} from '../lib/loraPacket';
import {
  receiveAndSyncPacket,
  type EdHandoverRecord,
} from '../codebook/bridge';
import { AcousticTelemetryCharts } from './AcousticTelemetryCharts';

interface DecodedNoteItem {
  id: string;
  seq: number;
  text: string;
  compressed: boolean;
  isCodebook?: boolean;
  receivedAt: string;
}

export interface AcousticRxPanelProps {
  onDecodedNote?: (note: { seq: number; text: string }) => void;
  onDecodedCodebook?: (payload: {
    seq: number;
    base64: string;
  }) => Promise<EdHandoverRecord | void> | void;
}

const INITIAL_DIAGNOSTICS: RxDiagnosticsSnapshot = {
  stage: 'idle',
  message: 'Receiver idle — tap Start Listening to decode speaker audio',
  rmsPct: 0,
  peakPct: 0,
  framesCaptured: 0,
  captureMode: 'Idle',
  sampleRateHz: 48000,
  echoCancellation: null,
  noiseSuppression: null,
  autoGainControl: null,
};

export const AcousticRxPanel: React.FC<AcousticRxPanelProps> = ({
  onDecodedNote,
  onDecodedCodebook,
}) => {
  const [devices, setDevices] = useState<AudioInputDeviceOption[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('');
  const [isListening, setIsListening] = useState<boolean>(false);
  const [autoSpeak, setAutoSpeak] = useState<boolean>(false);
  const [showDiagnostics, setShowDiagnostics] = useState<boolean>(false);
  const [diagnostics, setDiagnostics] = useState<RxDiagnosticsSnapshot>(INITIAL_DIAGNOSTICS);
  const [notes, setNotes] = useState<DecodedNoteItem[]>([]);
  const [telemetryHistory, setTelemetryHistory] = useState<SimLoraTelemetry[]>([]);
  const [packetLog, setPacketLog] = useState<PacketLogEntry[]>([]);
  const [rawLogs, setRawLogs] = useState<string[]>([]);
  const [counts, setCounts] = useState({ valid: 0, corrupted: 0, lost: 0 });
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const rxControllerRef = useRef<AcousticRxController | null>(null);
  const packetReceiverRef = useRef<AcousticPacketReceiver>(new AcousticPacketReceiver());
  const micCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const autoSpeakRef = useRef<boolean>(autoSpeak);
  autoSpeakRef.current = autoSpeak;

  const refreshDevices = async () => {
    try {
      const list = await listAudioInputDevices();
      setDevices(list);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    void refreshDevices();
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      if (rxControllerRef.current) {
        void rxControllerRef.current.stop();
      }
    };
  }, []);

  useEffect(() => {
    if (!isListening || !showDiagnostics) {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      return;
    }

    const drawLoop = () => {
      const canvas = micCanvasRef.current;
      const analyser = rxControllerRef.current?.getAnalyser();
      if (canvas && analyser) {
        const ctx = canvas.getContext('2d');
        if (ctx) {
          const buf = new Float32Array(analyser.fftSize);
          analyser.getFloatTimeDomainData(buf);
          const { width, height } = canvas;
          ctx.fillStyle = '#020617';
          ctx.fillRect(0, 0, width, height);
          ctx.strokeStyle = '#38BDF8';
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          const step = Math.max(1, Math.floor(buf.length / width));
          const mid = height / 2;
          for (let x = 0; x < width; x++) {
            const y = mid - buf[x * step] * (height * 0.45);
            if (x === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.stroke();
        }
      }
      rafRef.current = requestAnimationFrame(drawLoop);
    };

    rafRef.current = requestAnimationFrame(drawLoop);
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [isListening, showDiagnostics]);

  const speakOffline = (text: string) => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    try {
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.rate = 1.05;
      window.speechSynthesis.speak(u);
    } catch {
      // ignore speechSynthesis failure
    }
  };

  const handleToggleListening = async () => {
    if (isListening) {
      if (rxControllerRef.current) {
        await rxControllerRef.current.stop();
        rxControllerRef.current = null;
      }
      setIsListening(false);
      return;
    }

    setErrorMsg(null);
    try {
      const controller = await startAcousticRx({
        deviceId: selectedDeviceId || undefined,
        onDiagnostics: (snap) => setDiagnostics(snap),
        onLogLine: (line) => {
          setRawLogs((prev) => [line, ...prev].slice(0, 40));
        },
        onFrameDecoded: (rawWire) => {
          const rx = packetReceiverRef.current;
          const result = rx.ingestWire(rawWire);
          setCounts({
            valid: rx.validCount,
            corrupted: rx.corruptedCount,
            lost: rx.lostCount,
          });
          setPacketLog([...rx.packetLog].slice(0, 50));

          if (result.telemetry) {
            setTelemetryHistory((prev) => [...prev, result.telemetry!].slice(-40));
          }
          if (result.completedCodebook) {
            const { seq: cbSeq, base64 } = result.completedCodebook;
            void (async () => {
              try {
                const hydrated = onDecodedCodebook
                  ? await onDecodedCodebook({ seq: cbSeq, base64 })
                  : await receiveAndSyncPacket(base64);
                const summary = hydrated
                  ? `[Codebook ${hydrated.priority}] ${hydrated.patientKey} · ${hydrated.drugName}${hydrated.doseDisplay ? ` ${hydrated.doseDisplay}` : ''}${hydrated.routeDisplay ? ` ${hydrated.routeDisplay}` : ''} (${hydrated.crewStatus})`
                  : `Encrypted Codebook Packet (${base64.length} B) decrypted & synced`;
                const item: DecodedNoteItem = {
                  id: `cb-${Date.now()}-${cbSeq}`,
                  seq: cbSeq,
                  text: summary,
                  compressed: true,
                  isCodebook: true,
                  receivedAt: new Date().toLocaleTimeString(),
                };
                setNotes((prev) => [item, ...prev]);
                if (autoSpeakRef.current) {
                  speakOffline(summary);
                }
              } catch (err) {
                setErrorMsg(
                  err instanceof Error
                    ? `Codebook decrypt failed: ${err.message}`
                    : 'Codebook decrypt failed'
                );
              }
            })();
          }
          if (result.completedNote) {
            const item: DecodedNoteItem = {
              id: `note-${Date.now()}-${result.completedNote.seq}`,
              seq: result.completedNote.seq,
              text: result.completedNote.text,
              compressed: result.completedNote.compressed,
              receivedAt: new Date().toLocaleTimeString(),
            };
            setNotes((prev) => [item, ...prev]);
            onDecodedNote?.({
              seq: result.completedNote.seq,
              text: result.completedNote.text,
            });
            if (autoSpeakRef.current) {
              speakOffline(result.completedNote.text);
            }
          }
        },
      });
      rxControllerRef.current = controller;
      setIsListening(true);
      void refreshDevices();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to start acoustic receiver');
      setIsListening(false);
    }
  };

  const handleClear = () => {
    packetReceiverRef.current.reset();
    setNotes([]);
    setTelemetryHistory([]);
    setPacketLog([]);
    setRawLogs([]);
    setCounts({ valid: 0, corrupted: 0, lost: 0 });
    setErrorMsg(null);
  };

  const handleExportNotesJson = () => {
    const payload = JSON.stringify(
      { exportedAt: new Date().toISOString(), notes, telemetryHistory },
      null,
      2
    );
    const blob = new Blob([payload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `f2r-acoustic-rx-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const totalExpected = counts.valid + counts.corrupted + counts.lost;
  const okPct = totalExpected > 0 ? Math.round((counts.valid / totalExpected) * 100) : 100;

  return (
    <section
      aria-label="Acoustic Microphone Receiver"
      className="rounded-2xl border border-white/[0.1] bg-[#0B1220] text-slate-100 p-4 space-y-3.5"
    >
      {/* Header Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-sky-500/15 text-sky-400 flex items-center justify-center">
            <Radio className="w-4 h-4" />
          </div>
          <div>
            <h3 className="text-sm font-bold text-white">
              Acoustic Radio Receiver (RX Only)
            </h3>
            <p className="text-[11px] text-slate-400">
              Decodes live speaker-to-mic clinical notes &amp; telemetry
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Microphone Device"
            value={selectedDeviceId}
            onChange={(e) => setSelectedDeviceId(e.target.value)}
            disabled={isListening}
            className="rounded-xl border border-white/[0.12] bg-slate-900 px-2.5 py-1.5 text-xs text-slate-200 max-w-[180px] focus:outline-none"
          >
            <option value="">Default Microphone</option>
            {devices.map((d) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={handleToggleListening}
            className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all ${
              isListening
                ? 'bg-rose-600 hover:bg-rose-700 text-white'
                : 'bg-teal-600 hover:bg-teal-500 text-white'
            }`}
          >
            {isListening ? (
              <>
                <Square className="w-3.5 h-3.5" />
                <span>Stop Listening</span>
              </>
            ) : (
              <>
                <Mic className="w-3.5 h-3.5" />
                <span>Start Listening</span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={() => setAutoSpeak((v) => !v)}
            className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl border text-xs font-semibold transition-colors ${
              autoSpeak
                ? 'border-teal-500/60 bg-teal-500/20 text-teal-200'
                : 'border-white/[0.12] bg-slate-900 text-slate-300 hover:text-white'
            }`}
          >
            <Volume2 className="w-3.5 h-3.5" />
            <span>Auto-Speak</span>
          </button>

          <button
            type="button"
            onClick={handleClear}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl border border-white/[0.12] bg-slate-900 text-xs font-semibold text-slate-300 hover:text-white"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Clear</span>
          </button>
        </div>
      </div>

      {/* Status Pills */}
      <div className="flex flex-wrap items-center gap-2 text-[11px] font-semibold">
        <span className="px-2.5 py-1 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
          Valid: {counts.valid}
        </span>
        <span className="px-2.5 py-1 rounded-full bg-rose-500/15 text-rose-300 border border-rose-500/30">
          Corrupted: {counts.corrupted}
        </span>
        <span className="px-2.5 py-1 rounded-full bg-amber-500/15 text-amber-300 border border-amber-500/30">
          Lost: {counts.lost}
        </span>
        <span className="px-2.5 py-1 rounded-full bg-sky-500/15 text-sky-300 border border-sky-500/30">
          {okPct}% OK
        </span>
      </div>

      {/* Live Stage Diagnostics Banner + RMS Meter */}
      <div className="rounded-xl border border-white/[0.08] bg-slate-900/90 px-3 py-2.5 space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="font-semibold text-slate-200">{diagnostics.message}</span>
          <span className="font-mono text-[11px] text-slate-400">
            RMS {diagnostics.rmsPct}% · Peak {diagnostics.peakPct}% · Frames {diagnostics.framesCaptured}
          </span>
        </div>
        <div className="h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
          <div
            className="h-full bg-gradient-to-r from-teal-400 to-sky-400 transition-all duration-75"
            style={{ width: `${Math.min(100, diagnostics.rmsPct)}%` }}
          />
        </div>
      </div>

      {errorMsg && (
        <p className="text-xs text-rose-300 bg-rose-500/15 border border-rose-500/30 rounded-xl px-3 py-2">
          {errorMsg}
        </p>
      )}

      {/* Decoded Paramedic Notes */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300">
            Decoded Paramedic Notes ({notes.length})
          </h4>
          {notes.length > 0 && (
            <button
              type="button"
              onClick={handleExportNotesJson}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-white/[0.12] bg-slate-900 text-[11px] font-semibold text-slate-200 hover:bg-slate-800"
            >
              <Download className="w-3 h-3" />
              <span>Export JSON</span>
            </button>
          )}
        </div>

        {notes.length === 0 ? (
          <div className="rounded-xl border border-dashed border-white/[0.1] px-3 py-4 text-center text-xs text-slate-500">
            No acoustic paramedic notes decoded yet.
          </div>
        ) : (
          <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
            {notes.map((n) => (
              <div
                key={n.id}
                className="rounded-xl border border-teal-500/30 bg-slate-900/90 px-3 py-2 space-y-1 select-text"
              >
                <div className="flex items-center justify-between text-[11px] text-slate-400">
                  <span className="font-mono text-teal-300">
                    Seq #{n.seq} {n.compressed ? '· zlib' : ''}
                  </span>
                  <span>{n.receivedAt}</span>
                </div>
                <p className="text-xs sm:text-sm text-white font-medium">{n.text}</p>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Live Simulated LoRa Telemetry Charts */}
      <AcousticTelemetryCharts history={telemetryHistory} />

      {/* Collapsible Diagnostics */}
      <div>
        <button
          type="button"
          onClick={() => setShowDiagnostics((v) => !v)}
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-400 hover:text-white"
        >
          <span>Diagnostics</span>
          {showDiagnostics ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
        </button>

        {showDiagnostics && (
          <div className="mt-2 rounded-xl border border-white/[0.08] bg-slate-950/90 p-3 space-y-2.5 text-[11px]">
            <div className="flex flex-wrap items-center gap-2 font-mono text-slate-300">
              <span>Mode: {diagnostics.captureMode}</span>
              <span>· Rate: {diagnostics.sampleRateHz} Hz</span>
              <span>
                · EC:{String(diagnostics.echoCancellation)} NS:
                {String(diagnostics.noiseSuppression)} AGC:
                {String(diagnostics.autoGainControl)}
              </span>
            </div>

            <canvas
              ref={micCanvasRef}
              width={520}
              height={68}
              className="w-full h-[68px] rounded-lg border border-white/[0.08] bg-slate-950"
            />

            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
              <div className="rounded-lg border border-white/[0.08] bg-slate-900/70 p-2 max-h-36 overflow-y-auto">
                <div className="font-bold text-slate-400 mb-1">ggwave Log</div>
                {rawLogs.length === 0 ? (
                  <p className="text-slate-500">No ggwave logs yet.</p>
                ) : (
                  rawLogs.map((l, idx) => (
                    <div key={idx} className="font-mono text-[10px] text-slate-300">
                      {l}
                    </div>
                  ))
                )}
              </div>

              <div className="rounded-lg border border-white/[0.08] bg-slate-900/70 p-2 max-h-36 overflow-y-auto">
                <div className="font-bold text-slate-400 mb-1">Packet Log</div>
                {packetLog.length === 0 ? (
                  <p className="text-slate-500">No packets logged yet.</p>
                ) : (
                  packetLog.map((p) => (
                    <div key={p.id} className="font-mono text-[10px] text-slate-300">
                      [{p.status}] {p.detail}
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
};
