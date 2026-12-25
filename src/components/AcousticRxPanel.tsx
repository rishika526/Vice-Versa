import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Mic,
  Square,
  Volume2,
  Trash2,
  Download,
  ChevronDown,
  ChevronUp,
  Radio,
  Lock,
  ShieldCheck,
  Check,
  ArrowRight,
  Wifi,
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
  looksLikeCodebookCiphertext,
  type PacketLogEntry,
  type PendingChunkGroup,
  type SimLoraTelemetry,
} from '../lib/loraPacket';
import {
  receiveAndSyncPacket,
  type EdHandoverRecord,
} from '../codebook/bridge';
import { hydrateFromEncryptedPacket } from '../codebook/hydrator';
import { AcousticTelemetryCharts } from './AcousticTelemetryCharts';

interface DecodedNoteItem {
  id: string;
  seq: number;
  text: string;
  compressed: boolean;
  receivedAt: string;
}

interface ReceivedCodebookItem {
  id: string;
  msgId: string;
  ciphertext: string;
  bytes: number;
  totalParts: number;
  receivedAt: string;
  decryptedRecord: EdHandoverRecord | null;
  decryptError: string | null;
  isDecrypting: boolean;
}

export interface AcousticRxPanelProps {
  onDecodedNote?: (note: { seq: number; text: string }) => void;
  onCodebookDecrypted?: (record: EdHandoverRecord) => void;
  /** Optional compact Local / Network Synced Packet content embedded inside Receiver 1 */
  localSyncSlot?: React.ReactNode;
  localSyncBadgeCount?: number;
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

/**
 * Decodes a reassembled AES-256-GCM Base64 Codebook packet via bridge.ts (Tier 1 / Allergy Delta)
 * with graceful fallback to hydrator.ts (compact FHIR R4 tuple format).
 */
async function decryptCodebookOverVhf(b64: string): Promise<EdHandoverRecord> {
  const cleaned = b64.replace(/\s+/g, '').trim();
  try {
    return await receiveAndSyncPacket(cleaned);
  } catch (bridgeErr) {
    // Fallback to hydrator.ts format if the packet was sealed with encodeToEncryptedPacket()
    try {
      const hydrated = await hydrateFromEncryptedPacket(cleaned);
      const firstMed = hydrated.medications[0];
      return {
        patientKey: hydrated.patientId,
        respondingUnit: 'VHF-RX',
        priority: hydrated.allergyLockTriggered ? 'CRITICAL' : 'URGENT',
        receivedAt: new Date().toLocaleTimeString('en-GB', { hour12: false }),
        givenAt: hydrated.timestampIso
          ? new Date(hydrated.timestampIso).toLocaleTimeString('en-GB', { hour12: false })
          : '',
        estArrival: null,
        crewStatus: firstMed?.needsVerify
          ? 'Needed Verification (Verify Dose/Drug)'
          : 'Verified Crew Entry',
        drugName: firstMed?.genericName ?? 'Unknown Entry',
        drugId: firstMed?.drugId ?? 0,
        doseDisplay: firstMed?.doseDisplay ?? '',
        routeDisplay: firstMed?.routeDisplay ?? '',
        indicationDisplay: hydrated.alert?.label ?? '',
        allergyAlert: hydrated.allergyLockTriggered ? hydrated.alert.label : null,
        appliedSeqs: [0],
      };
    } catch {
      throw bridgeErr;
    }
  }
}

export const AcousticRxPanel: React.FC<AcousticRxPanelProps> = ({
  onDecodedNote,
  onCodebookDecrypted,
  localSyncSlot,
  localSyncBadgeCount = 0,
}) => {
  const [activeTab, setActiveTab] = useState<'vhf' | 'local'>('vhf');
  const [devices, setDevices] = useState<AudioInputDeviceOption[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('');
  const [isListening, setIsListening] = useState<boolean>(false);
  const [autoSpeak, setAutoSpeak] = useState<boolean>(false);
  const [showDiagnostics, setShowDiagnostics] = useState<boolean>(false);
  const [diagnostics, setDiagnostics] = useState<RxDiagnosticsSnapshot>(INITIAL_DIAGNOSTICS);
  const [notes, setNotes] = useState<DecodedNoteItem[]>([]);
  const [codebookPackets, setCodebookPackets] = useState<ReceivedCodebookItem[]>([]);
  const [expandedCiphers, setExpandedCiphers] = useState<Record<string, boolean>>({});
  const [pendingChunks, setPendingChunks] = useState<PendingChunkGroup[]>([]);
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
  const onCodebookDecryptedRef = useRef(onCodebookDecrypted);
  onCodebookDecryptedRef.current = onCodebookDecrypted;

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
    if (!isListening || !showDiagnostics || activeTab !== 'vhf') {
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
  }, [isListening, showDiagnostics, activeTab]);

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

  const handleDecryptCodebookItem = useCallback(async (itemId: string, ciphertext: string) => {
    setCodebookPackets((prev) =>
      prev.map((p) =>
        p.id === itemId ? { ...p, isDecrypting: true, decryptError: null } : p
      )
    );
    try {
      const record = await decryptCodebookOverVhf(ciphertext);
      setCodebookPackets((prev) =>
        prev.map((p) =>
          p.id === itemId
            ? { ...p, isDecrypting: false, decryptedRecord: record, decryptError: null }
            : p
        )
      );
      onCodebookDecryptedRef.current?.(record);
      if (autoSpeakRef.current) {
        const spoken = `${record.drugName} ${record.doseDisplay} ${record.routeDisplay} ${record.indicationDisplay}`.trim();
        speakOffline(spoken);
      }
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Unable to decrypt received Codebook payload.';
      setCodebookPackets((prev) =>
        prev.map((p) =>
          p.id === itemId ? { ...p, isDecrypting: false, decryptError: msg } : p
        )
      );
    }
  }, []);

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
          setPendingChunks(rx.getPendingChunks());

          if (result.telemetry) {
            setTelemetryHistory((prev) => [...prev, result.telemetry!].slice(-40));
          }
          if (result.completedNote) {
            const payloadText = result.completedNote.text;

            // Detect AES-256-GCM Base64 Codebook packet & auto-decrypt locally!
            if (looksLikeCodebookCiphertext(payloadText)) {
              const itemId = `cb-${Date.now()}-${result.completedNote.seq}`;
              const cleanCipher = payloadText.replace(/\s+/g, '').trim();
              const newItem: ReceivedCodebookItem = {
                id: itemId,
                msgId: result.completedNote.msgId ?? '--',
                ciphertext: cleanCipher,
                bytes: cleanCipher.length,
                totalParts: result.completedNote.totalParts ?? 1,
                receivedAt: new Date().toLocaleTimeString(),
                decryptedRecord: null,
                decryptError: null,
                isDecrypting: true,
              };
              setCodebookPackets((prev) => [newItem, ...prev]);
              void handleDecryptCodebookItem(itemId, cleanCipher);
              return;
            }

            // Otherwise handle as standard plain text paramedic note
            const item: DecodedNoteItem = {
              id: `note-${Date.now()}-${result.completedNote.seq}`,
              seq: result.completedNote.seq,
              text: payloadText,
              compressed: result.completedNote.compressed,
              receivedAt: new Date().toLocaleTimeString(),
            };
            setNotes((prev) => [item, ...prev]);
            onDecodedNote?.({
              seq: result.completedNote.seq,
              text: payloadText,
            });
            if (autoSpeakRef.current) {
              speakOffline(payloadText);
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
    setCodebookPackets([]);
    setPendingChunks([]);
    setTelemetryHistory([]);
    setPacketLog([]);
    setRawLogs([]);
    setCounts({ valid: 0, corrupted: 0, lost: 0 });
    setErrorMsg(null);
  };

  const handleExportNotesJson = () => {
    const payload = JSON.stringify(
      { exportedAt: new Date().toISOString(), codebookPackets, notes, telemetryHistory },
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
      id="ed-vhf-codebook-receiver-card"
      aria-label="VHF Radio & Codebook Receiver"
      className="ed-panel rounded-3xl border border-teal-500/25 bg-[#0B1220] text-slate-100 p-4 sm:p-5 space-y-3.5"
    >
      {/* Unified Header */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-teal-500/15 border border-teal-500/30 text-teal-300 flex items-center justify-center shrink-0">
            <Radio className="w-5 h-5" />
          </div>
          <div>
            <h3 className="font-display text-sm sm:text-base font-bold text-white">
              VHF Radio &amp; Codebook Receiver
            </h3>
            <p className="text-[11px] text-slate-400">
              VHF audio wave RX → AES-256-GCM decrypt → NRCeS Codebook decode
            </p>
          </div>
        </div>

        {/* Compact Mode Switcher: VHF Audio RX | Local / Network Synced Packet */}
        {localSyncSlot && (
          <div className="inline-flex rounded-xl border border-white/[0.12] bg-slate-900 p-1 gap-1">
            <button
              type="button"
              onClick={() => setActiveTab('vhf')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-bold transition-colors ${
                activeTab === 'vhf'
                  ? 'bg-teal-600 text-white'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              <Radio className="w-3.5 h-3.5" />
              <span>VHF Audio RX</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('local')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-bold transition-colors ${
                activeTab === 'local'
                  ? 'bg-emerald-500 text-slate-950'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              <Wifi className="w-3.5 h-3.5" />
              <span>Local / Network Packet</span>
              {localSyncBadgeCount > 0 && (
                <span className="ml-0.5 px-1.5 py-0.2 rounded-full text-[9px] font-black bg-emerald-400 text-slate-950">
                  {localSyncBadgeCount}
                </span>
              )}
            </button>
          </div>
        )}
      </div>

      {/* Local / Network Synced Packet Tab */}
      {activeTab === 'local' && localSyncSlot ? (
        <div className="pt-1">{localSyncSlot}</div>
      ) : (
        <>
          {/* Acoustic Mic Controls */}
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Microphone Device"
              value={selectedDeviceId}
              onChange={(e) => setSelectedDeviceId(e.target.value)}
              disabled={isListening}
              className="rounded-xl border border-white/[0.12] bg-slate-900 px-2.5 py-1.5 text-xs text-slate-200 max-w-[190px] focus:outline-none"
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

          {/* Live Multi-Frame Chunk Progress Pills (Always Visible in Main Card!) */}
          {pendingChunks.length > 0 && (
            <div className="space-y-2">
              {pendingChunks.map((group) => (
                <div
                  key={group.msgId}
                  className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-bold text-amber-200">
                      Receiving Multi-Frame Packet (ID {group.msgId}) · {group.receivedParts.length}/{group.total} Chunks
                    </span>
                    <span className="text-[10px] text-amber-300/90">
                      Re-transmit from Paramedic to fill missed chunks
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {Array.from({ length: group.total }, (_, idx) => {
                      const partNum = idx + 1;
                      const got = group.receivedParts.includes(partNum);
                      return (
                        <span
                          key={partNum}
                          className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-bold border ${
                            got
                              ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                              : 'bg-slate-900/90 text-slate-400 border-white/[0.14]'
                          }`}
                        >
                          {got && <Check className="w-3 h-3" />}
                          <span>
                            Chunk {partNum}/{group.total} {got ? '✓' : '…'}
                          </span>
                        </span>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}

          {errorMsg && (
            <p className="text-xs text-rose-300 bg-rose-500/15 border border-rose-500/30 rounded-xl px-3 py-2">
              {errorMsg}
            </p>
          )}

          {/* Received & Decrypted Codebook Packets via VHF Audio */}
          {codebookPackets.length > 0 && (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-bold uppercase tracking-wider text-emerald-300 flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>VHF Encrypted Codebook Handovers ({codebookPackets.length})</span>
                </h4>
              </div>

              <div className="space-y-2.5">
                {codebookPackets.map((item) => {
                  const isExpanded = Boolean(expandedCiphers[item.id]);
                  const rec = item.decryptedRecord;
                  return (
                    <div
                      key={item.id}
                      className="rounded-2xl border border-emerald-500/35 bg-[#040914] p-3.5 space-y-2.5 select-text"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                          <Lock className="w-3 h-3" />
                          <span>
                            Received via VHF Audio · AES-256-GCM Encrypted ({item.bytes} B · {item.totalParts} frame{item.totalParts === 1 ? '' : 's'})
                          </span>
                        </span>
                        <span className="text-[11px] font-mono text-slate-400">
                          {item.receivedAt}
                        </span>
                      </div>

                      {/* Visual Verification Trail */}
                      <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-bold text-slate-300">
                        <span className="px-2 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/30">
                          VHF Audio Captured
                        </span>
                        <ArrowRight className="w-3 h-3 text-slate-500" />
                        <span
                          className={`px-2 py-0.5 rounded border ${
                            rec
                              ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                              : 'bg-slate-800 text-slate-400 border-white/[0.1]'
                          }`}
                        >
                          AES-256-GCM Decrypted
                        </span>
                        <ArrowRight className="w-3 h-3 text-slate-500" />
                        <span
                          className={`px-2 py-0.5 rounded border ${
                            rec
                              ? 'bg-teal-500/20 text-teal-200 border-teal-500/40'
                              : 'bg-slate-800 text-slate-400 border-white/[0.1]'
                          }`}
                        >
                          NRCeS Codebook Decoded
                        </span>
                      </div>

                      {/* Controls: Inspect Ciphertext + Decrypt Button */}
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedCiphers((prev) => ({ ...prev, [item.id]: !isExpanded }))
                          }
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.1] text-[11px] font-semibold text-slate-200"
                        >
                          <Lock className="w-3 h-3 text-teal-300" />
                          <span>{isExpanded ? 'Hide Ciphertext' : 'Inspect Received Ciphertext'}</span>
                          {isExpanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                        </button>

                        <button
                          type="button"
                          disabled={item.isDecrypting}
                          onClick={() => void handleDecryptCodebookItem(item.id, item.ciphertext)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-gradient-to-r from-emerald-400 to-teal-400 hover:from-emerald-300 hover:to-teal-300 text-slate-950 text-[11px] font-bold disabled:opacity-50"
                        >
                          <ShieldCheck className="w-3.5 h-3.5" />
                          <span>
                            {item.isDecrypting
                              ? 'Decrypting...'
                              : rec
                                ? 'Re-Verify Decryption'
                                : 'Decrypt & Decode Codebook'}
                          </span>
                        </button>
                      </div>

                      {isExpanded && (
                        <pre className="rounded-xl bg-slate-950 border border-white/[0.08] text-emerald-300 text-[10px] font-mono p-2.5 overflow-x-auto break-all whitespace-pre-wrap max-h-24">
                          {item.ciphertext}
                        </pre>
                      )}

                      {item.decryptError && (
                        <div className="rounded-lg bg-rose-500/15 border border-rose-500/30 px-2.5 py-1.5 text-xs text-rose-200">
                          {item.decryptError}
                        </div>
                      )}

                      {rec && (
                        <div className="rounded-xl bg-slate-900/90 border border-teal-500/30 p-3 space-y-1.5">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <span className="font-mono font-bold text-white">
                              {rec.patientKey} · {rec.respondingUnit}
                            </span>
                            <span
                              className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                                rec.priority === 'CRITICAL'
                                  ? 'bg-rose-500/20 text-rose-300 border-rose-500/40'
                                  : 'bg-teal-500/20 text-teal-200 border-teal-500/40'
                              }`}
                            >
                              {rec.priority}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-2 text-sm">
                            <span className="font-bold text-teal-300">{rec.drugName}</span>
                            {rec.doseDisplay && (
                              <span className="font-mono font-semibold text-sky-300">
                                {rec.doseDisplay}
                              </span>
                            )}
                            {rec.routeDisplay && (
                              <span className="uppercase text-xs px-1.5 py-0.5 rounded bg-violet-500/20 text-violet-200 border border-violet-500/30">
                                {rec.routeDisplay}
                              </span>
                            )}
                            {rec.indicationDisplay && (
                              <span className="text-xs text-slate-300">
                                · For: {rec.indicationDisplay}
                              </span>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-400">
                            {rec.givenAt && <span>Given: {rec.givenAt}</span>}
                            <span>Received: {rec.receivedAt}</span>
                            <span>{rec.crewStatus}</span>
                          </div>
                          {rec.allergyAlert && (
                            <div className="text-xs font-bold text-rose-300">
                              Allergy Alert: {rec.allergyAlert}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Decoded Plain-Text Paramedic Notes (Fallback) */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                Decoded Paramedic Notes ({notes.length})
              </h4>
              {(notes.length > 0 || codebookPackets.length > 0) && (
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

            {notes.length === 0 && codebookPackets.length === 0 ? (
              <div className="rounded-xl border border-dashed border-white/[0.1] px-3 py-4 text-center text-xs text-slate-500">
                No VHF audio handovers decoded yet. Tap <strong>Start Listening</strong>, then click <strong>Transmit via VHF Radio</strong> on the Paramedic view.
              </div>
            ) : notes.length > 0 ? (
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
            ) : null}
          </div>

          {/* Live Simulated Telemetry Charts (shown when data arrives) */}
          {telemetryHistory.length > 0 && <AcousticTelemetryCharts history={telemetryHistory} />}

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
        </>
      )}
    </section>
  );
};
