import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Mic,
  MicOff,
  Radio,
  Volume2,
  RotateCcw,
  ChevronDown,
  ChevronUp,
  Send,
  Settings2,
  Check,
} from 'lucide-react';
import {
  ACOUSTIC_PROTOCOLS,
  DEFAULT_TX_COOLDOWN_MS,
  transmitText,
  type AcousticProtocolKey,
} from '../lib/acousticModem';
import {
  encodeCodebookVhfPackets,
  encodeParamedicNotePackets,
  utf8ByteLength,
} from '../lib/loraPacket';
import { normalizeMedicalTranscript } from '../lib/medicalTranscript';

export type TxPayloadMode = 'codebook' | 'text';

export interface AcousticTxPanelProps {
  liveNoteText: string;
  onLiveNoteTextChange: (text: string) => void;
  /** Encrypted AES-256-GCM Base64 Codebook payload to transmit over VHF audio waves */
  codebookCiphertext?: string | null;
  onToggleVoiceMic?: () => void;
  isVoiceListening?: boolean;
  isVoiceTranscribing?: boolean;
  latestConfirmedSummary?: string;
  compact?: boolean;
  defaultMode?: TxPayloadMode;
}

export const AcousticTxPanel: React.FC<AcousticTxPanelProps> = ({
  liveNoteText,
  onLiveNoteTextChange,
  codebookCiphertext = null,
  onToggleVoiceMic,
  isVoiceListening = false,
  isVoiceTranscribing = false,
  latestConfirmedSummary,
  compact = false,
  defaultMode,
}) => {
  const initialMode: TxPayloadMode =
    defaultMode ?? (codebookCiphertext ? 'codebook' : 'text');

  const [txMode, setTxMode] = useState<TxPayloadMode>(initialMode);
  const [seq, setSeq] = useState<number>(1);
  const [protocol, setProtocol] = useState<AcousticProtocolKey>('AUDIBLE_NORMAL');
  const [volume, setVolume] = useState<number>(75);
  const [isSending, setIsSending] = useState<boolean>(false);
  const [activeFrameIdx, setActiveFrameIdx] = useState<number | null>(null);
  const [completedFrames, setCompletedFrames] = useState<number[]>([]);
  const [inGap, setInGap] = useState<boolean>(false);
  const [showSettings, setShowSettings] = useState<boolean>(false);
  const [lastWireSent, setLastWireSent] = useState<string[]>([]);
  const [statusMsg, setStatusMsg] = useState<string>('Ready to transmit audio waves to ED');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const lastSamplesRef = useRef<Float32Array | null>(null);

  // Automatically prefer Codebook mode once an encrypted payload is sealed (unless user manually picked text)
  const effectiveMode: TxPayloadMode =
    txMode === 'codebook' && codebookCiphertext ? 'codebook' : txMode;

  const effectiveText = liveNoteText || latestConfirmedSummary || '';

  const drawWaveform = (samples: Float32Array) => {
    lastSamplesRef.current = samples;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const { width, height } = canvas;
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#0F172A';
    ctx.fillRect(0, 0, width, height);

    ctx.strokeStyle = '#14B8A6';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    const step = Math.max(1, Math.floor(samples.length / width));
    const mid = height / 2;
    for (let x = 0; x < width; x++) {
      const idx = Math.min(samples.length - 1, x * step);
      const y = mid - samples[idx] * (height * 0.44);
      if (x === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  };

  useEffect(() => {
    if (showSettings && lastSamplesRef.current) {
      drawWaveform(lastSamplesRef.current);
    }
  }, [showSettings]);

  const encodedPreview = useMemo(() => {
    try {
      if (effectiveMode === 'codebook') {
        if (!codebookCiphertext) {
          return { packets: [], nextSeq: seq, msgId: '', mode: 'empty' as const };
        }
        return encodeCodebookVhfPackets(codebookCiphertext, seq);
      }
      const normalized = normalizeMedicalTranscript(effectiveText);
      if (!normalized) return { packets: [], nextSeq: seq, msgId: '', mode: 'empty' as const };
      const enc = encodeParamedicNotePackets(normalized, seq);
      return { ...enc, msgId: '' };
    } catch {
      return { packets: [], nextSeq: seq, msgId: '', mode: 'error' as const };
    }
  }, [seq, effectiveMode, codebookCiphertext, effectiveText]);

  const stopVoiceMicIfActive = () => {
    if (isVoiceListening && onToggleVoiceMic) {
      onToggleVoiceMic();
    }
  };

  const waitMs = (ms: number) =>
    new Promise<void>((resolve) => {
      window.setTimeout(resolve, ms);
    });

  const transmitPackets = async (packets: string[], advanceSeqTo: number, isCodebook: boolean) => {
    if (packets.length === 0) {
      setErrorMsg(
        isCodebook
          ? 'Sign a clinical entry first to seal the encrypted Codebook payload.'
          : 'Record or enter a clinical note before transmitting.'
      );
      return;
    }
    stopVoiceMicIfActive();
    setErrorMsg(null);
    setIsSending(true);
    setCompletedFrames([]);
    setActiveFrameIdx(null);
    setInGap(false);

    try {
      setLastWireSent(packets);
      for (let i = 0; i < packets.length; i++) {
        const wire = packets[i];
        setInGap(false);
        setActiveFrameIdx(i);
        setStatusMsg(
          isCodebook
            ? `Transmitting Encrypted Frame ${i + 1}/${packets.length}...`
            : packets.length > 1
              ? `Transmitting Frame ${i + 1}/${packets.length}...`
              : `Transmitting via VHF audio (#${seq})...`
        );

        // Play the full ggwave audio burst to onended (gap handled explicitly below with live status)
        await transmitText(wire, {
          protocol,
          volume,
          cooldownMs: 0,
          onWaveform: (samples) => drawWaveform(samples),
        });

        setCompletedFrames((prev) => [...prev, i]);

        // Mandatory 2.2s silence gap between frames so RX ggwave finishes analyzing & resets cleanly
        if (i < packets.length - 1) {
          setInGap(true);
          setStatusMsg(
            `Waiting ${(DEFAULT_TX_COOLDOWN_MS / 1000).toFixed(1)}s silence gap before Frame ${i + 2}/${packets.length}...`
          );
          await waitMs(DEFAULT_TX_COOLDOWN_MS);
        }
      }

      setInGap(false);
      setActiveFrameIdx(null);
      setSeq(advanceSeqTo);
      setStatusMsg(
        isCodebook
          ? `Sent ${packets.length} encrypted frame${packets.length === 1 ? '' : 's'} (ID ${encodedPreview.msgId || '--'}) · Re-send anytime to fill missed chunks`
          : `Transmitted ${packets.length} audio frame${packets.length === 1 ? '' : 's'} (#${seq})`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'VHF radio transmission failed');
    } finally {
      setInGap(false);
      setActiveFrameIdx(null);
      setIsSending(false);
    }
  };

  const handleSend = async () => {
    if (isSending) return;
    await transmitPackets(
      encodedPreview.packets,
      encodedPreview.nextSeq,
      effectiveMode === 'codebook'
    );
  };

  const handleReplay = async () => {
    if (isSending || lastWireSent.length === 0) return;
    await transmitPackets(lastWireSent, seq, effectiveMode === 'codebook');
  };

  return (
    <div
      className={`${
        compact ? 'space-y-3' : 'rounded-2xl border border-slate-200/90 bg-white shadow-sm p-4 space-y-3'
      }`}
    >
      {/* In Text fallback mode, show editable summary textarea. In Codebook mode, UI stays ultra-clean! */}
      {effectiveMode === 'text' && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="acoustic-tx-message"
              className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider flex items-center gap-1.5"
            >
              <Radio className="w-3.5 h-3.5 text-teal-600" />
              <span>Plain Text Fallback</span>
            </label>
            <div className="flex items-center gap-1.5">
              {codebookCiphertext && (
                <button
                  type="button"
                  onClick={() => setTxMode('codebook')}
                  className="text-[10px] font-bold text-teal-700 bg-teal-50 hover:bg-teal-100 border border-teal-200 px-2 py-0.5 rounded-full"
                >
                  Switch to Codebook
                </button>
              )}
              {onToggleVoiceMic && (
                <button
                  type="button"
                  onClick={onToggleVoiceMic}
                  disabled={isVoiceTranscribing}
                  className={`inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded-full border transition-colors ${
                    isVoiceListening
                      ? 'bg-rose-50 text-rose-700 border-rose-200'
                      : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  {isVoiceListening ? (
                    <>
                      <MicOff className="w-3 h-3" />
                      <span>Stop</span>
                    </>
                  ) : (
                    <>
                      <Mic className="w-3 h-3" />
                      <span>{isVoiceTranscribing ? 'Listening...' : 'Mic'}</span>
                    </>
                  )}
                </button>
              )}
            </div>
          </div>
          <textarea
            id="acoustic-tx-message"
            rows={2}
            value={effectiveText}
            onChange={(e) => onLiveNoteTextChange(e.target.value)}
            placeholder="Logged clinical summary appears here for offline audio transmission..."
            className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs text-slate-800 focus:bg-white focus:outline-none focus:ring-2 focus:ring-teal-500/20 focus:border-teal-500 resize-none"
          />
        </div>
      )}

      {/* Primary TX Action Row */}
      <div className="flex items-center gap-2">
        <button
          id="btn-transmit-vhf-radio"
          type="button"
          onClick={handleSend}
          disabled={isSending || encodedPreview.packets.length === 0}
          className={`flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-xs font-bold transition-all min-h-[42px] ${
            isSending || encodedPreview.packets.length === 0
              ? 'bg-slate-100 text-slate-400 cursor-not-allowed'
              : 'bg-[#0F766E] hover:bg-[#0D625C] text-white shadow-xs active:scale-[0.98]'
          }`}
        >
          <Send className="w-3.5 h-3.5" />
          <span>
            {isSending
              ? inGap
                ? `Gap before Frame ${(activeFrameIdx ?? 0) + 2}/${encodedPreview.packets.length}...`
                : `Transmitting Frame ${(activeFrameIdx ?? 0) + 1}/${encodedPreview.packets.length}...`
              : 'Transmit via VHF Radio'}
          </span>
        </button>

        <button
          type="button"
          onClick={() => setShowSettings((v) => !v)}
          className="inline-flex items-center gap-1 px-2.5 py-2.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-[11px] font-semibold text-slate-600 min-h-[42px]"
          aria-expanded={showSettings}
        >
          <Settings2 className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">Settings</span>
          {showSettings ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
        </button>
      </div>

      {/* Live Multi-Frame TX Progress Pills */}
      {(isSending || completedFrames.length > 0) && encodedPreview.packets.length > 1 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {encodedPreview.packets.map((_, idx) => {
            const done = completedFrames.includes(idx);
            const active = isSending && activeFrameIdx === idx && !inGap;
            return (
              <span
                key={idx}
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold border transition-colors ${
                  done
                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                    : active
                      ? 'bg-teal-600 text-white border-teal-600 animate-pulse'
                      : 'bg-slate-50 text-slate-500 border-slate-200'
                }`}
              >
                {done && <Check className="w-2.5 h-2.5" />}
                <span>
                  Frame {idx + 1}/{encodedPreview.packets.length}
                </span>
              </span>
            );
          })}
        </div>
      )}

      {showSettings && (
        <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-3 space-y-2.5">
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="font-semibold text-slate-600">Payload Mode</span>
            <div className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5">
              <button
                type="button"
                disabled={!codebookCiphertext || isSending}
                onClick={() => setTxMode('codebook')}
                className={`px-2.5 py-1 rounded-md text-[10px] font-bold transition-colors disabled:opacity-40 ${
                  effectiveMode === 'codebook'
                    ? 'bg-teal-700 text-white'
                    : 'text-slate-600 hover:bg-slate-50'
                }`}
              >
                Codebook
              </button>
              <button
                type="button"
                disabled={isSending}
                onClick={() => setTxMode('text')}
                className={`px-2.5 py-1 rounded-md text-[10px] font-bold transition-colors ${
                  effectiveMode === 'text'
                    ? 'bg-slate-800 text-white'
                    : 'text-slate-600 hover:bg-slate-50'
                }`}
              >
                Text
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-2">
            <label className="flex items-center justify-between gap-2 text-[11px]">
              <span className="font-semibold text-slate-600">Audio Mode</span>
              <select
                aria-label="Acoustic Protocol"
                value={protocol}
                onChange={(e) => setProtocol(e.target.value as AcousticProtocolKey)}
                disabled={isSending}
                className="bg-white border border-slate-200 rounded-lg px-2 py-1 text-[11px] font-semibold text-slate-800 focus:outline-none"
              >
                {ACOUSTIC_PROTOCOLS.map((p) => (
                  <option key={p.key} value={p.key}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex items-center gap-2 text-[11px]">
              <Volume2 className="w-3.5 h-3.5 text-slate-500 shrink-0" />
              <span className="font-semibold text-slate-600">Volume</span>
              <input
                aria-label="TX Volume"
                type="range"
                min={5}
                max={100}
                value={volume}
                onChange={(e) => setVolume(Number(e.target.value))}
                disabled={isSending}
                className="flex-1 accent-teal-600"
              />
              <span className="font-mono font-bold text-slate-800 w-8 text-right">{volume}%</span>
            </label>
          </div>

          <div className="flex items-center justify-between gap-2">
            <span className="text-[10px] font-semibold text-slate-500">
              {encodedPreview.packets.length} frame{encodedPreview.packets.length === 1 ? '' : 's'}
              {encodedPreview.msgId ? ` · ID ${encodedPreview.msgId}` : ''} · Gap {(DEFAULT_TX_COOLDOWN_MS / 1000).toFixed(1)}s
            </span>
            <button
              type="button"
              onClick={handleReplay}
              disabled={isSending || lastWireSent.length === 0}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 text-[11px] font-semibold text-slate-700 disabled:opacity-45"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Replay</span>
            </button>
          </div>

          <canvas
            ref={canvasRef}
            width={400}
            height={52}
            className="w-full h-[52px] rounded-lg border border-slate-200 bg-slate-900"
          />

          {encodedPreview.packets.length > 0 && (
            <div className="font-mono text-[10px] text-slate-500 bg-white border border-slate-200 rounded-lg px-2 py-1 break-all">
              [{utf8ByteLength(encodedPreview.packets[0])}B] {encodedPreview.packets[0]}
            </div>
          )}
        </div>
      )}

      {errorMsg && (
        <p className="text-[11px] font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-2.5 py-1.5">
          {errorMsg}
        </p>
      )}
      <p className="text-[11px] text-slate-500">{statusMsg}</p>
    </div>
  );
};
