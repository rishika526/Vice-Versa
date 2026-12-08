import React, { useState, useEffect, useRef } from 'react';
import {
  Activity,
  Bell,
  BellOff,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  Eye,
  FileText,
  MoreHorizontal,
  RefreshCw,
  ShieldAlert,
  Radio,
} from 'lucide-react';
import type { ConfirmedRecord, AmbulanceTelemetryEvent } from '../lib/types';
import { formatTimeHHMMSS, exportSingleFHIRJson } from '../lib/fhir';
import {
  subscribeToHospitalFeed,
  acknowledgeEvent,
  createMockAmbulanceTransmission,
} from '../lib/hospitalFeed';
import { getAllRecords, reconcileEntry, saveRecord } from '../lib/db';
import { sortRecordsByHLC } from '../lib/hlc';

interface HospitalDashboardProps {
  onSwitchToParamedic: () => void;
  incomingAlert?: AmbulanceTelemetryEvent | null;
  onAcknowledgeAlert?: () => void;
}

export const HospitalDashboard: React.FC<HospitalDashboardProps> = ({
  onSwitchToParamedic,
  incomingAlert: initialAlert,
  onAcknowledgeAlert,
}) => {
  const [currentAlert, setCurrentAlert] = useState<AmbulanceTelemetryEvent | null>(initialAlert || null);
  const [isFlashing, setIsFlashing] = useState<boolean>(Boolean(initialAlert));
  const [soundEnabled, setSoundEnabled] = useState(false);
  const [showSampleMenu, setShowSampleMenu] = useState(false);
  const [records, setRecords] = useState<ConfirmedRecord[]>([]);
  const [showDetails, setShowDetails] = useState(false);
  const [copiedToast, setCopiedToast] = useState(false);
  const [currentTime, setCurrentTime] = useState(() => new Date());
  const [selectedRecordForDetail, setSelectedRecordForDetail] = useState<ConfirmedRecord | null>(null);

  const audioContextRef = useRef<AudioContext | null>(null);
  const soundEnabledRef = useRef(soundEnabled);

  useEffect(() => {
    soundEnabledRef.current = soundEnabled;
  }, [soundEnabled]);

  const playAlertSound = () => {
    if (!soundEnabledRef.current) return;
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      if (!audioContextRef.current) {
        audioContextRef.current = new AudioCtx();
      }
      const ctx = audioContextRef.current;
      if (ctx.state === 'suspended') {
        ctx.resume();
      }

      const now = ctx.currentTime;
      const osc1 = ctx.createOscillator();
      const gain1 = ctx.createGain();
      osc1.type = 'sine';
      osc1.frequency.setValueAtTime(880, now);
      osc1.frequency.setValueAtTime(1174, now + 0.12);
      gain1.gain.setValueAtTime(0.2, now);
      gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.35);

      osc1.connect(gain1);
      gain1.connect(ctx.destination);
      osc1.start(now);
      osc1.stop(now + 0.35);
    } catch {
      // ignore autoplay restriction
    }
  };

  useEffect(() => {
    const timer = setInterval(() => setCurrentTime(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);

  const refreshRecords = async () => {
    try {
      const data = await getAllRecords();
      setRecords(data);
    } catch (e) {
      console.warn('Failed to fetch records in ED board:', e);
    }
  };

  useEffect(() => {
    refreshRecords();
  }, []);

  useEffect(() => {
    if (initialAlert) {
      setCurrentAlert(initialAlert);
      setIsFlashing(true);
    } else {
      setCurrentAlert(null);
      setIsFlashing(false);
    }
  }, [initialAlert]);

  useEffect(() => {
    const unsubscribe = subscribeToHospitalFeed((event) => {
      setCurrentAlert(event);
      setIsFlashing(true);
      playAlertSound();
      refreshRecords();
    });

    return () => unsubscribe();
  }, []);

  const activeAlertRecord = currentAlert?.record;

  const handleAcceptAndReconcile = async () => {
    if (!currentAlert || !activeAlertRecord) return;
    const nowIso = new Date().toISOString();
    const candidateRecord: ConfirmedRecord = {
      ...activeAlertRecord,
      edReconciled: true,
      isReconciled: true,
      reconciledAt: activeAlertRecord.reconciledAt || nowIso,
      syncStatus: 'SYNCED',
    };

    acknowledgeEvent(currentAlert.id);
    setCurrentAlert(null);
    setIsFlashing(false);
    onAcknowledgeAlert?.();

    let savedRecord = candidateRecord;
    try {
      const reconciled = await reconcileEntry(candidateRecord);
      savedRecord = reconciled || (await saveRecord(candidateRecord, false));
    } catch (e) {
      console.warn('Failed saving reconciled record:', e);
    }

    setRecords((prev) => {
      const exists = prev.some(
        (r) => r.id === savedRecord.id || (savedRecord.eventId && r.eventId === savedRecord.eventId)
      );
      const next = exists
        ? prev.map((r) =>
            r.id === savedRecord.id || (savedRecord.eventId && r.eventId === savedRecord.eventId)
              ? savedRecord
              : r
          )
        : [savedRecord, ...prev];
      return sortRecordsByHLC(next, 'desc');
    });

    await refreshRecords();
  };

  const handleReconcileLogRow = async (rec: ConfirmedRecord) => {
    try {
      await reconcileEntry(rec);
      if (
        currentAlert?.record &&
        (currentAlert.record.id === rec.id ||
          (rec.eventId && currentAlert.record.eventId === rec.eventId))
      ) {
        acknowledgeEvent(currentAlert.id);
        setCurrentAlert(null);
        setIsFlashing(false);
        onAcknowledgeAlert?.();
      }
      await refreshRecords();
    } catch (e) {
      console.warn('Failed reconciling entry:', e);
    }
  };

  const handleCopySummary = async (rec: ConfirmedRecord) => {
    const dosePart = rec.unit !== 'N/A' ? ` ${rec.dose} ${rec.unit}` : '';
    const routePart = rec.route && rec.route !== 'N/A' ? ` ${rec.route}` : '';
    const extraPart = rec.additionalDetails ? ` | Details: ${rec.additionalDetails}` : '';
    const line = rec.isProcedure
      ? `${formatTimeHHMMSS(rec.administeredAt)} - ${rec.procedureName || rec.drug} (${rec.reason}) | Note: "${rec.rawText}"${extraPart}`
      : `${formatTimeHHMMSS(rec.administeredAt)} - ${rec.drug}${dosePart}${routePart} (${rec.reason}) | Note: "${rec.rawText}"${extraPart}`;
    try {
      await navigator.clipboard.writeText(line);
      setCopiedToast(true);
      setTimeout(() => setCopiedToast(false), 2500);
    } catch {
      // ignore
    }
  };

  const handleSimulate = (type: 'seizure' | 'anaphylaxis' | 'cardiac_arrest' | 'cpr') => {
    const event = createMockAmbulanceTransmission(type);
    setCurrentAlert(event);
    setIsFlashing(true);
    playAlertSound();
    refreshRecords();
  };

  return (
    <div className="bg-[#06090F] text-slate-100 min-h-[calc(100vh-3.5rem)] sm:min-h-[calc(100vh-4rem)] pb-28 font-sans telemetry-grid select-text">
      {/* ED RECEIVING SUB-HEADER */}
      <div className="border-b border-white/[0.08] bg-[#080D16]/90 backdrop-blur-xl sticky top-14 sm:top-16 z-20 px-3.5 sm:px-6 lg:px-8 py-3 select-text">
        <div className="max-w-[1380px] mx-auto flex flex-wrap items-center justify-between gap-2.5 sm:gap-3">
          <div className="flex items-center gap-2.5 sm:gap-3">
            <span className="relative flex h-2.5 w-2.5 sm:h-3 sm:w-3 flex-shrink-0">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
              <span className="relative inline-flex rounded-full h-2.5 w-2.5 sm:h-3 sm:w-3 bg-emerald-500 shadow-[0_0_12px_#10B981]" />
            </span>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-display text-xs sm:text-sm font-bold tracking-wide text-emerald-300 uppercase">
                  Trauma Bay 1 · ED Receiving
                </span>
                <span className="hidden xs:inline-flex bg-emerald-500/10 text-emerald-300 border border-emerald-500/30 text-[10px] font-semibold px-2 py-0.5 rounded-full">
                  Active
                </span>
              </div>
              <div className="text-[11px] text-slate-400 font-mono tabular-nums mt-0.5">
                {currentTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })} ·{' '}
                {currentTime.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2">
            {/* Chime Toggle */}
            <button
              onClick={() => {
                const next = !soundEnabled;
                setSoundEnabled(next);
                soundEnabledRef.current = next;
                if (next) playAlertSound();
              }}
              title={soundEnabled ? 'Alert Chime On' : 'Alert Chime Muted'}
              className={`px-2.5 sm:px-3 py-1.5 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition-all border min-h-[36px] active:scale-95 ${
                soundEnabled
                  ? 'bg-amber-500/15 text-amber-300 border-amber-500/40'
                  : 'bg-white/[0.04] text-slate-400 border-white/[0.08] hover:text-slate-200'
              }`}
            >
              {soundEnabled ? <Bell className="w-3.5 h-3.5 text-amber-400" /> : <BellOff className="w-3.5 h-3.5" />}
              <span className="hidden sm:inline">{soundEnabled ? 'Chime On' : 'Muted'}</span>
            </button>

            {/* Refresh */}
            <button
              onClick={refreshRecords}
              className="p-2 rounded-xl bg-white/[0.04] text-slate-400 hover:text-white border border-white/[0.08] hover:bg-white/[0.08] transition-all min-h-[36px] min-w-[36px] flex items-center justify-center active:scale-95"
              title="Refresh Handover Board"
            >
              <RefreshCw className="w-4 h-4" />
            </button>

            {/* Discreet Sample Handover Overflow Menu (Hidden clutter) */}
            <div className="relative">
              <button
                id="btn-demo-tools-dropdown"
                onClick={() => setShowSampleMenu(!showSampleMenu)}
                aria-label="Sample Handover Cases"
                className="p-2 rounded-xl bg-white/[0.04] text-slate-400 hover:text-teal-300 border border-white/[0.08] hover:bg-white/[0.08] transition-all min-h-[36px] min-w-[36px] flex items-center justify-center active:scale-95"
                title="Preview Sample Handover"
              >
                <MoreHorizontal className="w-4 h-4" />
              </button>

              {showSampleMenu && (
                <div className="absolute right-0 mt-2 w-60 bg-[#0D1422]/95 border border-white/[0.12] rounded-2xl shadow-2xl p-2 z-50 space-y-1 backdrop-blur-xl animate-in fade-in zoom-in-95">
                  <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider px-2.5 py-1.5 border-b border-white/[0.08]">
                    Preview Inbound Case
                  </div>
                  <button
                    id="simulate-cpr-btn"
                    onClick={() => {
                      handleSimulate('cpr');
                      setShowSampleMenu(false);
                    }}
                    className="w-full text-left px-2.5 py-2 text-xs font-semibold rounded-xl hover:bg-cyan-500/15 text-cyan-300 transition-all flex items-center gap-2"
                  >
                    <Activity className="w-3.5 h-3.5 text-cyan-400" />
                    CPR Resuscitation
                  </button>
                  <button
                    id="simulate-midazolam-btn"
                    onClick={() => {
                      handleSimulate('seizure');
                      setShowSampleMenu(false);
                    }}
                    className="w-full text-left px-2.5 py-2 text-xs font-semibold rounded-xl hover:bg-teal-500/15 text-teal-300 transition-all flex items-center gap-2"
                  >
                    <span className="w-2 h-2 rounded-full bg-teal-400" />
                    Midazolam · Seizure
                  </button>
                  <button
                    id="simulate-anaphylaxis-btn"
                    onClick={() => {
                      handleSimulate('anaphylaxis');
                      setShowSampleMenu(false);
                    }}
                    className="w-full text-left px-2.5 py-2 text-xs font-semibold rounded-xl hover:bg-amber-500/15 text-amber-300 transition-all flex items-center gap-2"
                  >
                    <span className="w-2 h-2 rounded-full bg-amber-400" />
                    Epinephrine · Anaphylaxis
                  </button>
                  <button
                    id="simulate-cardiac-btn"
                    onClick={() => {
                      handleSimulate('cardiac_arrest');
                      setShowSampleMenu(false);
                    }}
                    className="w-full text-left px-2.5 py-2 text-xs font-semibold rounded-xl hover:bg-rose-500/15 text-rose-300 transition-all flex items-center gap-2"
                  >
                    <span className="w-2 h-2 rounded-full bg-rose-400" />
                    Epinephrine · Cardiac Arrest
                  </button>
                </div>
              )}
            </div>

            {/* Switch back to Paramedic */}
            <button
              onClick={onSwitchToParamedic}
              className="px-3 py-1.5 rounded-xl text-xs font-bold bg-gradient-to-r from-teal-600 to-teal-500 hover:from-teal-500 hover:to-emerald-500 text-white shadow-md shadow-teal-950/50 transition-all flex items-center gap-1.5 min-h-[36px] active:scale-95"
            >
              <span className="hidden sm:inline">Paramedic View</span>
              <span className="sm:hidden">Medic</span>
            </button>
          </div>
        </div>
      </div>

      <div className="max-w-[1380px] mx-auto px-3.5 sm:px-6 lg:px-8 py-5 sm:py-6 space-y-5 sm:space-y-6 select-text">
        {/* INCOMING AMBULANCE HANDOVER CARD */}
        {currentAlert && activeAlertRecord ? (
          <section
            id="incoming-ambulance-card"
            className={`rounded-3xl transition-all duration-300 overflow-hidden relative select-text ${
              isFlashing
                ? 'ed-panel border-2 animate-hospital-beacon'
                : 'ed-panel border border-white/[0.1]'
            }`}
          >
            {/* Priority Handover Banner */}
            <div
              className={`px-4 sm:px-7 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b select-text ${
                isFlashing
                  ? 'bg-gradient-to-r from-amber-500/15 via-rose-500/10 to-transparent border-amber-500/30 text-amber-200'
                  : 'bg-white/[0.03] border-white/[0.08] text-slate-200'
              }`}
            >
              <div className="flex items-center gap-2.5 sm:gap-3 flex-wrap select-text">
                <span className="relative flex h-3 w-3">
                  {isFlashing && (
                    <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75" />
                  )}
                  <span
                    className={`relative inline-flex rounded-full h-3 w-3 ${
                      isFlashing ? 'bg-amber-400' : 'bg-emerald-400'
                    }`}
                  />
                </span>
                <div className="flex items-center gap-2 select-text">
                  <ShieldAlert className={`w-5 h-5 ${isFlashing ? 'text-amber-400' : 'text-teal-400'}`} />
                  <h2 className="font-display text-sm sm:text-base font-bold tracking-wide uppercase select-text">
                    {isFlashing ? 'Incoming EMS Handover' : 'EMS Handover Received'}
                  </h2>
                </div>
                {isFlashing && (
                  <span className="bg-amber-400 text-slate-950 font-black text-[10px] uppercase tracking-wider px-2.5 py-0.5 rounded-full animate-flash-text">
                    Critical Priority
                  </span>
                )}
              </div>

              <div className="flex flex-col sm:flex-row sm:items-center gap-2.5 sm:gap-3">
                <span className="font-mono text-xs text-slate-300 tabular-nums select-text">
                  Received:{' '}
                  <span className="text-amber-300 font-bold select-text">
                    {formatTimeHHMMSS(currentAlert.receivedAt)}
                  </span>
                </span>
                <button
                  id="btn-accept-reconcile"
                  onClick={handleAcceptAndReconcile}
                  className="w-full sm:w-auto px-5 py-2.5 bg-gradient-to-r from-teal-400 to-emerald-400 hover:from-teal-300 hover:to-emerald-300 text-slate-950 text-xs font-black uppercase tracking-wider rounded-xl transition-all shadow-lg shadow-emerald-500/25 active:scale-95 flex items-center justify-center gap-1.5 min-h-[42px] cursor-pointer"
                >
                  <CheckCircle2 className="w-4 h-4 text-slate-950 stroke-[2.75]" />
                  <span>ACCEPT & RECONCILE</span>
                </button>
              </div>
            </div>

            {/* Clinical Handover Body */}
            <div className="p-4 sm:p-7 space-y-4 sm:space-y-5 select-text">
              {/* Arrival Meta Strip */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 bg-black/40 border border-white/[0.08] rounded-2xl p-3.5 sm:p-4 text-xs select-text">
                <div>
                  <span className="text-slate-400 block text-[10px] uppercase tracking-wider mb-0.5">
                    Responding Unit
                  </span>
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-teal-300 font-bold text-sm select-text">MEDIC-04 · ALS</span>
                    {activeAlertRecord.patientLabel && (
                      <span className="text-[10px] font-bold bg-white/[0.08] text-slate-200 px-2 py-0.5 rounded-full border border-white/[0.12]">
                        {activeAlertRecord.patientLabel}
                      </span>
                    )}
                  </div>
                </div>
                <div>
                  <span className="text-slate-400 block text-[10px] uppercase tracking-wider mb-0.5">
                    Given At
                  </span>
                  <span className="text-slate-100 font-bold font-mono text-sm tabular-nums select-text">
                    {formatTimeHHMMSS(activeAlertRecord.administeredAt)}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400 block text-[10px] uppercase tracking-wider mb-0.5">
                    Est. Arrival
                  </span>
                  <span className="text-amber-300 font-bold text-sm tabular-nums select-text">
                    ~4 mins
                  </span>
                </div>
                <div>
                  <span className="text-slate-400 block text-[10px] uppercase tracking-wider mb-0.5">
                    Crew Status
                  </span>
                  <span className="text-emerald-300 font-bold text-sm flex items-center gap-1.5 select-text">
                    <Clock className="w-3.5 h-3.5 text-emerald-400" />
                    Verified Crew Entry
                  </span>
                </div>
              </div>

              {/* 3 Clinical Readout Cards */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5 sm:gap-4 select-text">
                {activeAlertRecord.isProcedure ? (
                  <>
                    <div className="bg-cyan-500/[0.08] border border-cyan-400/40 rounded-2xl p-4 sm:p-5 select-text">
                      <span className="text-[11px] font-bold text-cyan-300 uppercase tracking-wider block mb-1.5">
                        Intervention Performed
                      </span>
                      <div className="font-display text-xl sm:text-2xl font-extrabold text-cyan-100 tracking-tight select-text">
                        {activeAlertRecord.procedureName || activeAlertRecord.drug}
                      </div>
                      <div className="text-xs text-cyan-300/80 mt-1">
                        Prehospital emergency intervention
                      </div>
                    </div>

                    <div className="bg-emerald-500/[0.08] border border-emerald-400/40 rounded-2xl p-4 sm:p-5 select-text">
                      <span className="text-[11px] font-bold text-emerald-300 uppercase tracking-wider block mb-1.5">
                        Status
                      </span>
                      <div className="font-display text-xl sm:text-2xl font-extrabold text-emerald-200 tracking-tight select-text">
                        Active Resuscitation
                      </div>
                      <div className="text-xs text-emerald-300/80 mt-1">
                        In progress prior to ED arrival
                      </div>
                    </div>

                    <div className="bg-violet-500/[0.08] border border-violet-400/40 rounded-2xl p-4 sm:p-5 select-text">
                      <span className="text-[11px] font-bold text-violet-300 uppercase tracking-wider block mb-1.5">
                        Clinical Indication
                      </span>
                      <div className="font-display text-xl sm:text-2xl font-extrabold text-violet-100 capitalize select-text">
                        {activeAlertRecord.reason || 'Cardiac Arrest'}
                      </div>
                      <div className="text-xs text-violet-300/80 mt-1">
                        Priority resuscitation bay prep
                      </div>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="bg-teal-500/[0.08] border border-teal-400/40 rounded-2xl p-4 sm:p-5 select-text">
                      <span className="text-[11px] font-bold text-teal-300 uppercase tracking-wider block mb-1.5">
                        Medication Administered
                      </span>
                      <div className="font-display text-2xl sm:text-3xl font-extrabold text-teal-100 tracking-tight select-text">
                        {activeAlertRecord.drug}
                      </div>
                      <div className="text-xs text-teal-300/80 mt-1">
                        Verified by responding crew
                      </div>
                    </div>

                    <div className="bg-sky-500/[0.08] border border-sky-400/40 rounded-2xl p-4 sm:p-5 select-text">
                      <span className="text-[11px] font-bold text-sky-300 uppercase tracking-wider block mb-1.5">
                        Dose Given
                      </span>
                      <div className="font-display text-2xl sm:text-3xl font-extrabold text-sky-100 font-mono tabular-nums tracking-tight select-text">
                        {activeAlertRecord.unit === 'N/A' ? (
                          <span className="font-sans text-xl text-sky-200">Standard</span>
                        ) : (
                          <>
                            {activeAlertRecord.dose}{' '}
                            <span className="text-lg text-sky-300 font-sans font-bold select-text">
                              {activeAlertRecord.unit}
                            </span>
                          </>
                        )}
                      </div>
                      <div className="text-xs text-sky-300/80 mt-1">
                        Single field administration
                      </div>
                    </div>

                    <div className="bg-violet-500/[0.08] border border-violet-400/40 rounded-2xl p-4 sm:p-5 select-text">
                      <span className="text-[11px] font-bold text-violet-300 uppercase tracking-wider block mb-1.5">
                        Route & Indication
                      </span>
                      <div className="font-display text-2xl sm:text-3xl font-extrabold text-violet-100 capitalize select-text">
                        {activeAlertRecord.route === 'N/A' ? 'Not Injected' : activeAlertRecord.route}
                      </div>
                      <div className="text-xs text-violet-200/90 mt-1 capitalize select-text">
                        For: <strong className="text-white select-text">{activeAlertRecord.reason}</strong>
                      </div>
                    </div>
                  </>
                )}
              </div>

              {/* Selectable Original Paramedic Note & Other Details */}
              <div className="bg-black/40 border border-white/[0.08] rounded-2xl p-4 sm:p-5 space-y-3 select-text">
                <div>
                  <span className="text-[11px] font-bold text-slate-400 uppercase tracking-wider block mb-1.5 select-text">
                    Original Paramedic Note:
                  </span>
                  <p className="text-sm sm:text-base font-sans italic text-slate-100 select-text leading-relaxed cursor-text selection:bg-teal-700 selection:text-white">
                    "
                    {activeAlertRecord.rawText ||
                      (activeAlertRecord.isProcedure
                        ? `Procedure: ${activeAlertRecord.procedureName || activeAlertRecord.drug}`
                        : `Administered${activeAlertRecord.unit !== 'N/A' ? ` ${activeAlertRecord.dose} ${activeAlertRecord.unit}` : ''} ${activeAlertRecord.drug}${activeAlertRecord.route !== 'N/A' ? ` via ${activeAlertRecord.route}` : ''} for ${activeAlertRecord.reason}`)}
                    "
                  </p>
                </div>

                {activeAlertRecord.additionalDetails && (
                  <div className="pt-3 border-t border-white/[0.08] select-text">
                    <span className="text-[11px] font-bold text-teal-300 uppercase tracking-wider block mb-1 select-text">
                      Patient Response / Follow-Up Care:
                    </span>
                    <p className="text-sm text-teal-100 select-text leading-relaxed">
                      {activeAlertRecord.additionalDetails}
                    </p>
                  </div>
                )}
              </div>

              {/* Clean Clinical Handover Record Actions */}
              <div className="border border-white/[0.08] rounded-2xl overflow-hidden bg-black/40 select-text">
                <div className="bg-white/[0.03] px-4 py-3 flex items-center justify-between flex-wrap gap-2 select-text">
                  <div className="flex items-center gap-2 select-text">
                    <FileText className="w-4 h-4 text-teal-400" />
                    <span className="text-xs font-bold text-slate-200 select-text">
                      Patient Handover Record
                    </span>
                  </div>

                  <div className="flex items-center gap-2 flex-wrap">
                    <button
                      onClick={() => setShowDetails(!showDetails)}
                      className="px-3 py-1.5 text-xs font-semibold text-slate-200 hover:text-white bg-white/[0.06] hover:bg-white/[0.12] rounded-lg border border-white/[0.1] transition-all flex items-center gap-1.5 min-h-[34px]"
                    >
                      <Eye className="w-3.5 h-3.5 text-teal-400" />
                      {showDetails ? 'Hide Summary' : 'View Summary'}
                    </button>
                    <button
                      onClick={() => handleCopySummary(activeAlertRecord)}
                      className="px-3 py-1.5 text-xs font-semibold text-slate-200 hover:text-white bg-white/[0.06] hover:bg-white/[0.12] rounded-lg border border-white/[0.1] transition-all flex items-center gap-1.5 min-h-[34px]"
                    >
                      <Copy className="w-3.5 h-3.5 text-teal-400" />
                      {copiedToast ? 'Copied!' : 'Copy Note'}
                    </button>
                    <button
                      onClick={() => exportSingleFHIRJson(activeAlertRecord)}
                      className="px-3 py-1.5 text-xs font-semibold text-slate-200 hover:text-white bg-white/[0.06] hover:bg-white/[0.12] rounded-lg border border-white/[0.1] transition-all flex items-center gap-1.5 min-h-[34px]"
                    >
                      <Download className="w-3.5 h-3.5 text-teal-400" />
                      Export
                    </button>
                  </div>
                </div>

                {showDetails && (
                  <div className="p-4 border-t border-white/[0.07] bg-[#04070D] grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs text-slate-300 select-text">
                    <div>
                      <span className="text-slate-500 block text-[11px]">Unit & Crew</span>
                      <span className="font-semibold text-slate-100">MEDIC-04 · ALS Rescue</span>
                    </div>
                    <div>
                      <span className="text-slate-500 block text-[11px]">Administration Time</span>
                      <span className="font-semibold text-slate-100 tabular-nums">
                        {new Date(activeAlertRecord.administeredAt).toLocaleString()}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500 block text-[11px]">Treatment</span>
                      <span className="font-semibold text-teal-300">
                        {activeAlertRecord.isProcedure
                          ? activeAlertRecord.procedureName || activeAlertRecord.drug
                          : `${activeAlertRecord.drug}${activeAlertRecord.unit !== 'N/A' ? ` · ${activeAlertRecord.dose} ${activeAlertRecord.unit}` : ''}${activeAlertRecord.route !== 'N/A' ? ` (${activeAlertRecord.route})` : ''}`}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500 block text-[11px]">Indication</span>
                      <span className="font-semibold capitalize text-slate-100">{activeAlertRecord.reason}</span>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </section>
        ) : (
          /* Clean Clinical Standby State */
          <div className="ed-panel rounded-3xl p-8 sm:p-14 text-center space-y-5 select-text relative overflow-hidden">
            <div className="relative w-20 h-20 mx-auto flex items-center justify-center">
              <span className="absolute inset-0 rounded-full border border-teal-500/25 animate-ping" />
              <span className="absolute inset-2 rounded-full border border-teal-400/20" />
              <div className="relative w-14 h-14 rounded-2xl bg-teal-500/10 border border-teal-400/30 flex items-center justify-center text-teal-300 shadow-[0_0_24px_rgba(20,184,166,0.2)]">
                <Radio className="w-7 h-7" />
              </div>
            </div>
            <div>
              <h3 className="font-display text-base sm:text-lg font-bold text-slate-100 tracking-tight select-text">
                Trauma Bay 1 Ready
              </h3>
              <p className="text-xs sm:text-sm text-slate-400 max-w-md mx-auto mt-1.5 leading-relaxed select-text">
                Treatments logged by inbound paramedic crews will appear here automatically prior to ambulance arrival.
              </p>
            </div>
            <div className="pt-1 flex items-center justify-center">
              <span className="inline-flex items-center gap-2 text-xs font-semibold text-emerald-300 bg-emerald-500/10 border border-emerald-500/25 px-3.5 py-1.5 rounded-full">
                <span className="w-2 h-2 rounded-full bg-emerald-400 animate-ping" />
                Monitoring Active · Standing By
              </span>
            </div>
          </div>
        )}

        {/* INBOUND TREATMENT LOG */}
        <section className="ed-panel rounded-3xl p-4 sm:p-7 space-y-4 select-text">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] pb-3.5 select-text">
            <div>
              <div className="flex items-center gap-2.5 flex-wrap">
                <h3 className="font-display text-sm sm:text-base font-bold text-slate-100 tracking-tight select-text">
                  Inbound Treatment Log
                </h3>
                <span className="text-xs bg-teal-500/15 text-teal-300 font-bold tabular-nums px-2.5 py-0.5 rounded-full border border-teal-500/30">
                  {records.length} Logged
                </span>
              </div>
              <p className="text-xs sm:text-sm text-slate-400 mt-0.5 select-text">
                Prehospital medications and interventions reported by responding EMS crews.
              </p>
            </div>
          </div>

          {records.length === 0 ? (
            <div className="text-center py-8 text-slate-500 text-xs select-text">
              No prehospital treatments recorded yet for this shift.
            </div>
          ) : (
            <div className="space-y-3 select-text">
              {records.map((rec) => {
                const isSelected = selectedRecordForDetail?.id === rec.id;
                return (
                  <div
                    key={rec.id}
                    className={`bg-black/40 border rounded-2xl p-4 sm:p-5 transition-all select-text ${
                      isSelected
                        ? 'border-teal-400/60 ring-1 ring-teal-500/30 bg-teal-950/20'
                        : 'border-white/[0.08] hover:border-white/[0.16]'
                    }`}
                  >
                    <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 select-text">
                      <div className="flex items-start sm:items-center gap-3 select-text">
                        <div className="w-11 h-11 rounded-xl bg-teal-500/10 border border-teal-400/25 text-teal-300 flex items-center justify-center font-mono font-bold tabular-nums text-xs flex-shrink-0 select-text">
                          {formatTimeHHMMSS(rec.administeredAt).slice(0, 5)}
                        </div>
                        <div className="select-text">
                          <div className="flex items-center gap-2 flex-wrap select-text">
                            {(rec.patientLabel || rec.patientId) && (
                              <span className="text-[11px] font-bold bg-white/[0.06] text-slate-200 border border-white/[0.12] px-2 py-0.5 rounded-full select-text">
                                {rec.patientLabel || rec.patientId}
                              </span>
                            )}
                            <span className="font-display text-base font-bold text-slate-100 select-text">
                              {rec.isProcedure ? (rec.procedureName || rec.drug) : rec.drug}
                            </span>
                            {rec.isProcedure ? (
                              <span className="text-[11px] font-bold bg-cyan-500/15 text-cyan-300 border border-cyan-500/30 px-2 py-0.5 rounded-full select-text">
                                Procedure
                              </span>
                            ) : (
                              <>
                                {rec.unit !== 'N/A' && (
                                  <span className="text-xs font-bold tabular-nums bg-sky-500/15 text-sky-300 border border-sky-500/30 px-2 py-0.5 rounded-full select-text">
                                    {rec.dose} {rec.unit}
                                  </span>
                                )}
                                {rec.route && rec.route !== 'N/A' && (
                                  <span className="text-xs font-semibold bg-violet-500/15 text-violet-300 border border-violet-500/30 px-2 py-0.5 rounded-full uppercase select-text">
                                    {rec.route}
                                  </span>
                                )}
                              </>
                            )}
                            <span className="text-xs text-slate-400 capitalize select-text">
                              For <strong className="text-slate-200 select-text">{rec.reason}</strong>
                            </span>
                          </div>
                          <p className="text-xs text-slate-400 italic mt-1 font-sans line-clamp-1 select-text">
                            "{rec.rawText}"
                          </p>
                          {rec.additionalDetails && (
                            <p className="text-xs text-teal-300/90 mt-1 line-clamp-1 select-text">
                              Note: {rec.additionalDetails}
                            </p>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-2 self-end sm:self-center flex-wrap">
                        {(rec.edReconciled ?? rec.isReconciled) ? (
                          <span className="text-[11px] text-slate-950 bg-gradient-to-r from-teal-400 to-emerald-400 px-2.5 py-0.5 rounded-full flex items-center gap-1 select-text font-bold animate-in fade-in shadow-sm">
                            ✓ ED Reconciled
                          </span>
                        ) : (
                          <>
                            <span className="text-[11px] text-emerald-300 bg-emerald-500/10 border border-emerald-500/25 px-2.5 py-0.5 rounded-full flex items-center gap-1 select-text font-semibold">
                              <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                              Logged
                            </span>
                            <button
                              id={`btn-reconcile-row-${rec.id}`}
                              onClick={() => handleReconcileLogRow(rec)}
                              className="px-2.5 py-1 text-[11px] font-bold text-slate-950 bg-gradient-to-r from-teal-400 to-emerald-400 hover:from-teal-300 hover:to-emerald-300 rounded-xl transition-all shadow-sm min-h-[30px]"
                            >
                              Accept & Reconcile
                            </button>
                          </>
                        )}
                        <button
                          onClick={() => setSelectedRecordForDetail(isSelected ? null : rec)}
                          className="px-3 py-1 text-xs font-semibold text-slate-200 hover:text-white bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.1] rounded-xl transition-all min-h-[34px]"
                        >
                          {isSelected ? 'Close' : 'Details'}
                        </button>
                      </div>
                    </div>

                    {/* Clean Clinical Details Drawer */}
                    {isSelected && (
                      <div className="mt-3.5 pt-3.5 border-t border-white/[0.08] text-xs space-y-2.5 select-text">
                        <div className="flex items-center justify-between text-slate-400 select-text">
                          <span className="font-semibold text-slate-300">Handover Note Details</span>
                          <div className="flex items-center gap-3">
                            <button
                              onClick={() => handleCopySummary(rec)}
                              className="text-teal-300 hover:text-teal-200 hover:underline flex items-center gap-1 min-h-[28px]"
                            >
                              <Copy className="w-3 h-3" /> Copy
                            </button>
                            <button
                              onClick={() => exportSingleFHIRJson(rec)}
                              className="text-teal-300 hover:text-teal-200 hover:underline flex items-center gap-1 min-h-[28px]"
                            >
                              <Download className="w-3 h-3" /> Export
                            </button>
                          </div>
                        </div>
                        <div className="bg-[#04070D] p-3.5 rounded-xl border border-white/[0.07] grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-slate-300 select-text">
                          <div>
                            <span className="text-slate-500 block text-[11px]">Crew Note</span>
                            <span className="italic text-slate-100 select-text">"{rec.rawText}"</span>
                          </div>
                          <div>
                            <span className="text-slate-500 block text-[11px]">Time Administered</span>
                            <span className="text-slate-100 font-mono tabular-nums select-text">
                              {new Date(rec.administeredAt).toLocaleString()}
                            </span>
                          </div>
                          {rec.additionalDetails && (
                            <div className="sm:col-span-2 pt-1.5 border-t border-white/[0.06]">
                              <span className="text-teal-400 block text-[11px]">Other Details / Patient Response</span>
                              <span className="text-slate-100 select-text">{rec.additionalDetails}</span>
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
