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
} from 'lucide-react';
import {
  ACOUSTIC_PROTOCOLS,
  DEFAULT_TX_COOLDOWN_MS,
  transmitText,
  type AcousticProtocolKey,
} from '../lib/acousticModem';
import {
  encodeCodebookRadioPackets,
  encodeParamedicNotePackets,
  utf8ByteLength,
} from '../lib/loraPacket';
import { normalizeMedicalTranscript } from '../lib/medicalTranscript';

export interface AcousticTxPanelProps {
  liveNoteText: string;
  onLiveNoteTextChange: (text: string) => void;
  onToggleVoiceMic?: () => void;
  isVoiceListening?: boolean;
  isVoiceTranscribing?: boolean;
  latestConfirmedSummary?: string;
  codebookPacket?: string | null;
  onEnsureCodebookPacket?: () => Promise<string | null>;
  compact?: boolean;
}

export const AcousticTxPanel: React.FC<AcousticTxPanelProps> = ({
  liveNoteText,
  onLiveNoteTextChange,
  onToggleVoiceMic,
  isVoiceListening = false,
  isVoiceTranscribing = false,
  latestConfirmedSummary,
  codebookPacket = null,
  onEnsureCodebookPacket,
  compact = false,
}) => {
  const [seq, setSeq] = useState<number>(1);
  const [txMode, setTxMode] = useState<'codebook' | 'text'>(() =>
    codebookPacket ? 'codebook' : 'text'
  );
  const [protocol, setProtocol] = useState<AcousticProtocolKey>('AUDIBLE_NORMAL');
  const [volume, setVolume] = useState<number>(55);
  const [isSending, setIsSending] = useState<boolean>(false);
  const [showSettings, setShowSettings] = useState<boolean>(false);
  const [lastWireSent, setLastWireSent] = useState<string[]>([]);
  const [statusMsg, setStatusMsg] = useState<string>('Ready to transmit audio tones to ED');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const lastSamplesRef = useRef<Float32Array | null>(null);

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
    if (codebookPacket) {
      setTxMode('codebook');
    }
  }, [codebookPacket]);

  useEffect(() => {
    if (showSettings && lastSamplesRef.current) {
      drawWaveform(lastSamplesRef.current);
    }
  }, [showSettings]);

  const encodedPreview = useMemo(() => {
    try {
      if (txMode === 'codebook' && codebookPacket) {
        return encodeCodebookRadioPackets(codebookPacket, seq);
      }
      const normalized = normalizeMedicalTranscript(effectiveText);
      if (!normalized) return { packets: [], nextSeq: seq, mode: 'empty' as const };
      return encodeParamedicNotePackets(normalized, seq);
    } catch {
      return { packets: [], nextSeq: seq, mode: 'error' as const };
    }
  }, [seq, effectiveText, txMode, codebookPacket]);

  const stopVoiceMicIfActive = () => {
    if (isVoiceListening && onToggleVoiceMic) {
      onToggleVoiceMic();
    }
  };

  const transmitPackets = async (packets: string[], advanceSeqTo: number) => {
    if (packets.length === 0) {
      setErrorMsg('Record or enter a clinical note before transmitting.');
      return;
    }
    stopVoiceMicIfActive();
    setErrorMsg(null);
    setIsSending(true);
    try {
      setLastWireSent(packets);
      for (let i = 0; i < packets.length; i++) {
        const wire = packets[i];
        setStatusMsg(
          packets.length > 1
            ? `Transmitting part ${i + 1} of ${packets.length}...`
            : `Transmitting via VHF audio (#${seq})...`
        );
        await transmitText(wire, {
          protocol,
          volume,
          cooldownMs: DEFAULT_TX_COOLDOWN_MS,
          onWaveform: (samples) => drawWaveform(samples),
        });
      }
      setSeq(advanceSeqTo);
      setStatusMsg(`Transmitted ${packets.length} audio frame${packets.length === 1 ? '' : 's'} (#${seq})`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'VHF radio transmission failed');
    } finally {
      setIsSending(false);
    }
  };

  const handleSend = async () => {
    if (isSending) return;
    if (txMode === 'codebook' && !codebookPacket && onEnsureCodebookPacket) {
      const generated = await onEnsureCodebookPacket();
      if (generated) {
        const built = encodeCodebookRadioPackets(generated, seq);
        await transmitPackets(built.packets, built.nextSeq);
        return;
      }
    }
    await transmitPackets(encodedPreview.packets, encodedPreview.nextSeq);
  };

  const handleReplay = async () => {
    if (isSending || lastWireSent.length === 0) return;
    await transmitPackets(lastWireSent, seq);
  };

  return (
    <div
      className={`${
        compact ? 'space-y-3' : 'rounded-2xl border border-slate-200/90 bg-white shadow-sm p-4 space-y-3'
      }`}
    >
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor="acoustic-tx-message"
            className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider flex items-center gap-1.5"
          >
            <Radio className="w-3.5 h-3.5 text-teal-600" />
            <span>{txMode === 'codebook' ? 'Encrypted Codebook' : 'Clinical Summary'}</span>
          </label>
          <div className="flex items-center gap-1.5">
            {(codebookPacket || onEnsureCodebookPacket) && (
              <div className="inline-flex rounded-full bg-slate-100 p-0.5 border border-slate-200">
                <button
                  type="button"
                  onClick={() => setTxMode('codebook')}
                  className={`px-2 py-0.5 rounded-full text-[10px] font-bold transition-colors ${
                    txMode === 'codebook'
                      ? 'bg-teal-700 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Codebook
                </button>
                <button
                  type="button"
                  onClick={() => setTxMode('text')}
                  className={`px-2 py-0.5 rounded-full text-[10px] font-bold transition-colors ${
                    txMode === 'text'
                      ? 'bg-slate-800 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Text
                </button>
              </div>
            )}
            {latestConfirmedSummary && !liveNoteText && txMode === 'text' && (
              <span className="text-[10px] font-semibold text-teal-700 bg-teal-50 px-2 py-0.5 rounded-full">
                Synced
              </span>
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
        {txMode === 'codebook' ? (
          <div className="rounded-xl border border-teal-200 bg-teal-50/70 px-3 py-2 text-xs space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold text-teal-900">
                {codebookPacket
                  ? `NRCeS Codebook · AES-256-GCM (${codebookPacket.length} B)`
                  : 'Codebook packet will auto-pack on transmit'}
              </span>
              {encodedPreview.packets.length > 0 && (
                <span className="text-[10px] font-mono font-bold text-teal-700">
                  {encodedPreview.packets.length} frame{encodedPreview.packets.length === 1 ? '' : 's'}
                </span>
              )}
            </div>
            {effectiveText && (
              <p className="text-[11px] text-teal-800/80 line-clamp-2">
                {effectiveText}
              </p>
            )}
          </div>
        ) : (
          <textarea
            id="acoustic-tx-message"
            rows={2}
            value={effectiveText}
            onChange={(e) => onLiveNoteTextChange(e.target.value)}
            placeholder="Logged clinical summary appears here for offline audio transmission..."
            className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs text-slate-800 focus:bg-white focus:outline-none focus:ring-2 focus:ring-teal-500/20 focus:border-teal-500 resize-none"
          />
        )}
      </div>

      <div className="flex items-center gap-2">
        <button
          id="btn-transmit-vhf-radio"
          type="button"
          onClick={handleSend}
          disabled={
            isSending ||
            (txMode === 'codebook'
              ? encodedPreview.packets.length === 0 && !onEnsureCodebookPacket
              : encodedPreview.packets.length === 0)
          }
          className={`flex-1 inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-xl text-xs font-bold transition-all min-h-[40px] ${
            isSending ||
            (txMode === 'codebook'
              ? encodedPreview.packets.length === 0 && !onEnsureCodebookPacket
              : encodedPreview.packets.length === 0)
              ? 'bg-slate-100 text-slate-400 cursor-not-allowed'
              : 'bg-teal-700 hover:bg-teal-800 text-white shadow-xs active:scale-[0.98]'
          }`}
        >
          <Send className="w-3.5 h-3.5" />
          <span>{isSending ? 'Transmitting...' : 'Transmit via VHF Radio'}</span>
        </button>

        <button
          type="button"
          onClick={() => setShowSettings((v) => !v)}
          className="inline-flex items-center gap-1 px-2.5 py-2.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-[11px] font-semibold text-slate-600 min-h-[40px]"
          aria-expanded={showSettings}
        >
          <Settings2 className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">Settings</span>
          {showSettings ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
        </button>
      </div>

      {showSettings && (
        <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-3 space-y-2.5">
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
              {encodedPreview.packets.length} audio packet{encodedPreview.packets.length === 1 ? '' : 's'} · Seq #{seq}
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
