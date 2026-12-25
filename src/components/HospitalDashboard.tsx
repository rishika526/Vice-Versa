import React, { useState, useEffect, useRef } from "react";
import {
  ChevronUp,
  Lock,
  ShieldCheck,
  CheckCircle2,
  ChevronDown,
  Clock,
  Copy,
  Download,
  Eye,
  FileCheck2,
  FileText,
  MoreHorizontal,
  RefreshCw,
  Search,
  ShieldAlert,
  UserRound,
  HeartPulse,
  X,
  Activity,
  Archive,
  Bell,
  BellOff,
} from "lucide-react";
import type {
  AuthenticatedClinician,
  ConfirmedRecord,
  AmbulanceTelemetryEvent,
  HospitalAcceptedRecord,
  HospitalIncomingEncounter,
  PatientClinicalProfile,
  PatientEncounter,
  UnifiedClinicalHandoverRecord,
} from "../lib/types";
import {
  formatInterventionDisplay,
  formatTimeHHMM,
  formatTimeHHMMSS,
  displayOrUnknown,
  exportEhrAbdmFhirRecord,
} from "../lib/fhir";
import {
  exportImistAmboPdf,
  formatImistAmboHandoverText,
} from "../lib/handoverReport";
import {
  subscribeToHospitalFeed,
  subscribeToHandoverUpdates,
  acknowledgeEvent,
  createMockAmbulanceTransmission,
} from "../lib/hospitalFeed";
import {
  acceptAndSaveHospitalRecord,
  acknowledgeIncomingEncounterInED,
  getAllHandoverRecords,
  getAllPatients,
  getAllRecords,
  getHospitalIncomingEncounters,
  getHospitalRecords,
  getPatientClinicalProfile,
  reconcileEntry,
  reconcileHandoverRecord,
  reconcileRecordGroup,
  upsertHospitalIncomingEncounter,
} from '../lib/db';
import {
  acknowledgeInternetHandover,
  notifyServerEDReconcile,
  syncPendingInternetHandoversForED,
} from '../lib/internetTransfer';
import {
  BroadcastChannelRadioTransport,
  receiveSimulatedRadioAlertInED,
  syncPendingRadioAlertsForED,
} from '../lib/radioSimulator';
import { HandoverDocumentView } from './HandoverDocumentView';
import { sortRecordsByHLC } from '../lib/hlc';
import { EDQRScannerPanel } from './EDQRScannerPanel';
import { DeviceAuthorizationNotice } from './DeviceAuthorizationNotice';
import { AcousticRxPanel } from './AcousticRxPanel';

import {
  loadEdTier1Records,
  peekOutboxPacket,
  receiveAndSyncPacket,
  type EdHandoverRecord,
} from '../codebook/bridge';

interface HandoverExportMenuProps {
  id: string;
  records: ConfirmedRecord[];
  patients: PatientEncounter[];
  compact?: boolean;
  label?: string;
}

const HandoverExportMenu: React.FC<HandoverExportMenuProps> = ({
  id,
  records,
  patients,
  compact = false,
  label = "Export",
}) => {
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const handleOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", handleOutside);
    window.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      window.removeEventListener("keydown", handleKey);
    };
  }, [open]);

  const handleExportPdf = () => {
    setOpen(false);
    exportImistAmboPdf(records, patients, "Trauma Bay 1");
  };

  const handleExportFhir = () => {
    setOpen(false);
    exportEhrAbdmFhirRecord(records, patients, "Trauma Bay 1");
  };

  return (
    <div ref={menuRef} className="relative inline-block">
      <button
        id={id}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className={
          compact
            ? "text-teal-300 hover:text-teal-200 hover:underline flex items-center gap-1 min-h-[28px] text-xs font-semibold cursor-pointer"
            : "px-3 py-1.5 text-xs font-semibold text-slate-200 hover:text-white bg-white/[0.06] hover:bg-white/[0.12] rounded-lg border border-white/[0.1] transition-all flex items-center gap-1.5 min-h-[34px] cursor-pointer"
        }
      >
        <Download
          className={compact ? "w-3 h-3" : "w-3.5 h-3.5 text-teal-400"}
        />
        <span>{label}</span>
        <ChevronDown
          className={`w-3 h-3 transition-transform ${open ? "rotate-180" : ""}`}
        />
      </button>

      {open && (
        <div
          role="menu"
          aria-label="Export Clinical Handover Format"
          className="absolute right-0 mt-2 w-72 bg-[#0D1422]/95 border border-white/[0.12] rounded-2xl shadow-2xl p-1.5 z-50 backdrop-blur-xl animate-in fade-in zoom-in-95 space-y-1 text-left"
        >
          <button
            id={`${id}-pdf`}
            type="button"
            role="menuitem"
            onClick={handleExportPdf}
            className="w-full text-left px-3 py-2.5 rounded-xl hover:bg-teal-500/15 transition-all flex items-start gap-2.5 group cursor-pointer"
          >
            <div className="p-1.5 rounded-lg bg-teal-500/15 text-teal-300 border border-teal-500/30 flex-shrink-0 mt-0.5">
              <FileText className="w-3.5 h-3.5" />
            </div>
            <div className="min-w-0">
              <div className="text-xs font-bold text-slate-100 group-hover:text-teal-200">
                Handover Report (PDF)
              </div>
              <div className="text-[11px] text-slate-400 leading-snug">
                Printable IMIST-AMBO clinical form
              </div>
            </div>
          </button>

          <button
            id={`${id}-fhir`}
            type="button"
            role="menuitem"
            onClick={handleExportFhir}
            className="w-full text-left px-3 py-2.5 rounded-xl hover:bg-cyan-500/15 transition-all flex items-start gap-2.5 group cursor-pointer"
          >
            <div className="p-1.5 rounded-lg bg-cyan-500/15 text-cyan-300 border border-cyan-500/30 flex-shrink-0 mt-0.5">
              <FileCheck2 className="w-3.5 h-3.5" />
            </div>
            <div className="min-w-0">
              <div className="text-xs font-bold text-slate-100 group-hover:text-cyan-200">
                EHR / ABDM Record (FHIR R4)
              </div>
              <div className="text-[11px] text-slate-400 leading-snug">
                Standard format for hospital systems
              </div>
            </div>
          </button>
        </div>
      )}
    </div>
  );
};

import type { AuthenticatedUser } from '../lib/authClient';

interface HospitalDashboardProps {
  onSwitchToParamedic?: () => void;
  incomingAlert?: AmbulanceTelemetryEvent | null;
  onAcknowledgeAlert?: () => void;
  authenticatedUser?: AuthenticatedUser | null;
}

export interface GroupedLogEntry {
  groupKey: string;
  captureGroupId?: string;
  items: ConfirmedRecord[];
}

/**
 * Groups inbound treatment log entries strictly by explicit `captureGroupId`.
 * Legacy entries without `captureGroupId` remain standalone 1-item entries.
 */
export function groupRecordsByBatch(records: ConfirmedRecord[]): GroupedLogEntry[] {
  const groups: GroupedLogEntry[] = [];
  const byGroupId = new Map<string, GroupedLogEntry>();

  for (const rec of records) {
    const gid = rec.captureGroupId?.trim();
    if (gid) {
      let existing = byGroupId.get(gid);
      if (!existing) {
        existing = { groupKey: gid, captureGroupId: gid, items: [] };
        byGroupId.set(gid, existing);
        groups.push(existing);
      }
      existing.items.push(rec);
    } else {
      groups.push({
        groupKey: rec.eventId || rec.id,
        captureGroupId: undefined,
        items: [rec],
      });
    }
  }

  for (const group of groups) {
    group.items = sortRecordsByHLC(group.items, 'asc');
  }
  return groups;
}

const DEFAULT_ED_ACTOR: AuthenticatedClinician = {
  userId: "ED-101",
  displayName: "Dr. Alan Reyes",
  role: "ED_PHYSICIAN",
  authenticatedAt: new Date().toISOString(),
  sessionType: "local-demo-auth",
};

export const HospitalDashboard: React.FC<HospitalDashboardProps> = ({
  incomingAlert: initialAlert,
  onAcknowledgeAlert,
  authenticatedUser,
}) => {
  const edActor: AuthenticatedClinician = authenticatedUser
    ? {
        userId: authenticatedUser.userId,
        displayName: authenticatedUser.fullName,
        role: 'ED_PHYSICIAN',
        authenticatedAt: new Date().toISOString(),
        sessionType: 'local-demo-auth',
      }
    : DEFAULT_ED_ACTOR;
  const [currentAlert, setCurrentAlert] = useState<AmbulanceTelemetryEvent | null>(initialAlert || null);
  const [isFlashing, setIsFlashing] = useState<boolean>(Boolean(initialAlert));
  const [soundEnabled, setSoundEnabled] = useState(false);
  const [showSampleMenu, setShowSampleMenu] = useState(false);
  const [records, setRecords] = useState<ConfirmedRecord[]>([]);
  const [patients, setPatients] = useState<PatientEncounter[]>([]);
  const [showDetails, setShowDetails] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [currentTime, setCurrentTime] = useState(() => new Date());
  const [handovers, setHandovers] = useState<UnifiedClinicalHandoverRecord[]>([]);
  const [incomingEncounters, setIncomingEncounters] = useState<HospitalIncomingEncounter[]>([]);
  const [hospitalRecords, setHospitalRecords] = useState<HospitalAcceptedRecord[]>([]);
  const [hospitalSearch, setHospitalSearch] = useState('');
  const [selectedHospitalDoc, setSelectedHospitalDoc] = useState<HospitalAcceptedRecord | null>(null);
  const [selectedIncomingDoc, setSelectedIncomingDoc] = useState<HospitalIncomingEncounter | null>(null);
  const [alertClinicalProfile, setAlertClinicalProfile] = useState<PatientClinicalProfile | null>(null);
  const [tier1Ciphertext, setTier1Ciphertext] = useState<string | null>(() => peekOutboxPacket());
  const [tier1Decrypted, setTier1Decrypted] = useState<EdHandoverRecord[]>(() => loadEdTier1Records());
  const [tier1Error, setTier1Error] = useState<string | null>(null);
  const [showTier1Cipher, setShowTier1Cipher] = useState(false);
  const [showArchive, setShowArchive] = useState(false);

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
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext;
      if (!AudioCtx) return;
      if (!audioContextRef.current) {
        audioContextRef.current = new AudioCtx();
      }
      const ctx = audioContextRef.current;
      if (ctx.state === "suspended") {
        ctx.resume();
      }

      const now = ctx.currentTime;
      const osc1 = ctx.createOscillator();
      const gain1 = ctx.createGain();
      osc1.type = "sine";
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
      await Promise.all([
        syncPendingInternetHandoversForED(),
        syncPendingRadioAlertsForED(),
      ]);
      const [data, allPatients, handoverRows, incomingRows, acceptedRows] = await Promise.all([
        getAllRecords(),
        getAllPatients(),
        getAllHandoverRecords(),
        getHospitalIncomingEncounters(),
        getHospitalRecords(),
      ]);
      setRecords(data);
      setPatients(allPatients);
      setHandovers(handoverRows);
      setIncomingEncounters(incomingRows);
      setHospitalRecords(acceptedRows);
    } catch (e) {
      console.warn("Failed to fetch records in ED board:", e);
    }
  };

  useEffect(() => {
    void refreshRecords();
    const pollId = setInterval(() => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      void Promise.all([
        syncPendingInternetHandoversForED(),
        syncPendingRadioAlertsForED(),
      ]).then(([netCount, radCount]) => {
        if (netCount > 0 || radCount > 0) {
          playAlertSound();
          void getHospitalIncomingEncounters().then(setIncomingEncounters);
        }
      });
    }, 3000);
    return () => clearInterval(pollId);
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
    const pid =
      currentAlert?.handoverRecord?.patientId ||
      currentAlert?.record?.patientId;
    if (currentAlert?.handoverRecord) {
      setAlertClinicalProfile(currentAlert.handoverRecord.clinicalProfile);
      return;
    }
    if (pid) {
      getPatientClinicalProfile(pid)
        .then((p) => setAlertClinicalProfile(p))
        .catch(() => setAlertClinicalProfile(null));
    } else {
      setAlertClinicalProfile(null);
    }
  }, [currentAlert]);

  useEffect(() => {
    const unsubscribe = subscribeToHospitalFeed((event) => {
      setCurrentAlert(event);
      setIsFlashing(true);
      playAlertSound();
      refreshRecords();
    });

    const unsubHandover = subscribeToHandoverUpdates(() => {
      refreshRecords();
    });

    const radioTransport = new BroadcastChannelRadioTransport();
    const unsubRadio = radioTransport.receiveMessage((alert) => {
      void receiveSimulatedRadioAlertInED(alert).then(() => {
        playAlertSound();
        void refreshRecords();
      });
    });

    return () => {
      unsubscribe();
      unsubHandover();
      unsubRadio();
    };
  }, []);

  const activeAlertRecord = currentAlert?.record;
  const activeAlertRecords: ConfirmedRecord[] = currentAlert?.records?.length
    ? sortRecordsByHLC(currentAlert.records, 'asc')
    : activeAlertRecord
    ? [activeAlertRecord]
    : [];

  const missingAlertRecords = activeAlertRecords.filter(
    (ar) =>
      !records.some(
        (r) => r.id === ar.id || (ar.eventId && r.eventId === ar.eventId)
      )
  );
  const exportableRecords: ConfirmedRecord[] =
    missingAlertRecords.length > 0 ? [...missingAlertRecords, ...records] : records;

  const handleAcceptAndReconcile = async () => {
    if (!currentAlert || activeAlertRecords.length === 0) return;
    const actorLabel = `${DEFAULT_ED_ACTOR.displayName} · Trauma Bay 1`;
    const isHandoverOnlyAlert =
      activeAlertRecords.length === 1 &&
      activeAlertRecords[0].id.startsWith('handover-alert-');

    acknowledgeEvent(currentAlert.id);
    setCurrentAlert(null);
    setIsFlashing(false);
    onAcknowledgeAlert?.();

    let updatedGroup: ConfirmedRecord[] = [];
    try {
      if (isHandoverOnlyAlert) {
        if (currentAlert.handoverRecord) {
          await acceptAndSaveHospitalRecord(currentAlert.handoverRecord, actorLabel);
        }
      } else {
        updatedGroup = await reconcileRecordGroup(activeAlertRecords, actorLabel);
      }
    } catch (e) {
      console.warn('Failed saving reconciled batch group:', e);
    }

    if (!isHandoverOnlyAlert && updatedGroup.length > 0) {
      setRecords((prev) => {
        const nextMap = new Map<string, ConfirmedRecord>();
        for (const r of prev) {
          nextMap.set(r.eventId || r.id, r);
        }
        for (const saved of updatedGroup) {
          nextMap.set(saved.eventId || saved.id, saved);
        }
        return sortRecordsByHLC(Array.from(nextMap.values()), 'desc');
      });
    }

    await refreshRecords();
  };

  const handleReconcileScannedHandover = async (
    scannedHandover: UnifiedClinicalHandoverRecord,
  ): Promise<UnifiedClinicalHandoverRecord | null> => {
    const actorLabel = `${DEFAULT_ED_ACTOR.displayName} · Trauma Bay 1`;
    const accepted = await acceptAndSaveHospitalRecord(scannedHandover, actorLabel);
    await reconcileHandoverRecord(scannedHandover.handoverId, actorLabel).catch(() => undefined);

    for (const rec of scannedHandover.verifiedRecords) {
      await reconcileEntry({
        ...rec,
        edReconciled: true,
        isReconciled: true,
        reconciledAt: new Date().toISOString(),
        syncStatus: 'SYNCED',
      }).catch(() => undefined);
    }
    await refreshRecords();
    return accepted;
  };

  const handleCopySummary = async (
    targetRecords: ConfirmedRecord[],
    feedbackKey: string,
  ) => {
    const summaryText = formatImistAmboHandoverText(
      targetRecords,
      patients,
      "Trauma Bay 1",
    );
    try {
      await navigator.clipboard.writeText(summaryText);
      setCopiedId(feedbackKey);
      setTimeout(
        () => setCopiedId((prev) => (prev === feedbackKey ? null : prev)),
        2500,
      );
    } catch {
      // ignore
    }
  };

  const handleSimulate = (
    type: "seizure" | "anaphylaxis" | "cardiac_arrest" | "cpr",
  ) => {
    const event = createMockAmbulanceTransmission(type);
    setCurrentAlert(event);
    setIsFlashing(true);
    playAlertSound();
    refreshRecords();
  };

  const handleDecryptTier1 = async () => {
    setTier1Error(null);
    try {
      const rec = await receiveAndSyncPacket();
      console.log("Decrypted ED Tier 1 Record:", rec);
      setTier1Decrypted(loadEdTier1Records());
      setTier1Ciphertext(peekOutboxPacket());
    } catch (err) {
      setTier1Error(err instanceof Error ? err.message : "No encrypted packet available to decrypt.");
      console.error("Tier 1 decrypt failed:", err);
    }
  };

  useEffect(() => {
    const syncTier1 = () => {
      setTier1Ciphertext(peekOutboxPacket());
      setTier1Decrypted(loadEdTier1Records());
    };
    const id = window.setInterval(syncTier1, 2500);
    window.addEventListener("storage", syncTier1);
    return () => {
      window.clearInterval(id);
      window.removeEventListener("storage", syncTier1);
    };
  }, []);

  return (
    <div className="bg-[#06090F] text-slate-100 min-h-[calc(100vh-3.5rem)] sm:min-h-[calc(100vh-4rem)] pb-28 font-sans telemetry-grid select-text print:bg-white print:text-slate-900 print:min-h-0 print:pb-0">
      {/* ED RECEIVING SUB-HEADER */}
      <div className="border-b border-white/[0.08] bg-[#080D16]/90 backdrop-blur-xl sticky top-14 sm:top-16 z-20 px-3.5 sm:px-6 lg:px-8 py-3 select-text print:hidden">
        <div className="max-w-[1380px] mx-auto flex flex-wrap items-center justify-between gap-2.5 sm:gap-3">
          <div className="flex items-center gap-2.5 sm:gap-3">
            <span className="relative flex h-2.5 w-2.5 sm:h-3 sm:w-3 flex-shrink-0">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
              <span className="relative inline-flex rounded-full h-2.5 w-2.5 sm:h-3 sm:w-3 bg-emerald-500 shadow-[0_0_12px_#10B981]" />
            </span>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-display text-xs sm:text-sm font-bold tracking-wide text-emerald-300">
                  Trauma Bay 1 · Receiving
                </span>
                <span className="hidden xs:inline-flex bg-emerald-500/10 text-emerald-300 border border-emerald-500/30 text-[10px] font-semibold px-2 py-0.5 rounded-full">
                  Active
                </span>
              </div>
              <div className="text-[11px] text-slate-400 font-mono tabular-nums mt-0.5">
                {currentTime.toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                  second: "2-digit",
                })}{" "}
                ·{" "}
                {currentTime.toLocaleDateString([], {
                  month: "short",
                  day: "numeric",
                  year: "numeric",
                })}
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
              title={soundEnabled ? "Alert Chime On" : "Alert Chime Muted"}
              className={`px-2.5 sm:px-3 py-1.5 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition-all border min-h-[36px] active:scale-95 ${
                soundEnabled
                  ? "bg-amber-500/15 text-amber-300 border-amber-500/40"
                  : "bg-white/[0.04] text-slate-400 border-white/[0.08] hover:text-slate-200"
              }`}
            >
              {soundEnabled ? (
                <Bell className="w-3.5 h-3.5 text-amber-400" />
              ) : (
                <BellOff className="w-3.5 h-3.5" />
              )}
              <span className="hidden sm:inline">
                {soundEnabled ? "Chime On" : "Muted"}
              </span>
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
                      handleSimulate("cpr");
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
                      handleSimulate("seizure");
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
                      handleSimulate("anaphylaxis");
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
                      handleSimulate("cardiac_arrest");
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

          </div>
        </div>
      </div>

      <div className="max-w-[1380px] mx-auto px-3.5 sm:px-6 lg:px-8 py-5 sm:py-6 space-y-5 sm:space-y-6 select-text print:max-w-none print:p-0 print:space-y-0">
        {/* INCOMING AMBULANCE HANDOVER CARD */}
        {currentAlert && activeAlertRecord ? (
          <section
            id="incoming-ambulance-card"
            className={`rounded-3xl transition-all duration-300 overflow-hidden relative select-text print:hidden ${
              isFlashing
                ? "ed-panel border-2 animate-hospital-beacon"
                : "ed-panel border border-white/[0.1]"
            }`}
          >
            {/* Priority Handover Banner */}
            <div
              className={`px-4 sm:px-7 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b select-text ${
                isFlashing
                  ? "bg-gradient-to-r from-amber-500/15 via-rose-500/10 to-transparent border-amber-500/30 text-amber-200"
                  : "bg-white/[0.03] border-white/[0.08] text-slate-200"
              }`}
            >
              <div className="flex items-center gap-2.5 sm:gap-3 flex-wrap select-text">
                <span className="relative flex h-3 w-3">
                  {isFlashing && (
                    <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75" />
                  )}
                  <span
                    className={`relative inline-flex rounded-full h-3 w-3 ${
                      isFlashing ? "bg-amber-400" : "bg-emerald-400"
                    }`}
                  />
                </span>
                <div className="flex items-center gap-2 select-text">
                  <ShieldAlert
                    className={`w-5 h-5 ${isFlashing ? "text-amber-400" : "text-teal-400"}`}
                  />
                  <h2 className="font-display text-sm sm:text-base font-bold tracking-wide uppercase select-text">
                    {isFlashing
                      ? "Incoming EMS Handover"
                      : "EMS Handover Received"}
                  </h2>
                </div>
                {activeAlertRecords.length > 1 && (
                  <span className="bg-teal-500/20 text-teal-200 border border-teal-400/35 text-[10px] font-bold uppercase tracking-wider px-2.5 py-0.5 rounded-full">
                    {activeAlertRecords.length} Interventions
                  </span>
                )}
                {isFlashing && (
                  <span className="bg-amber-400 text-slate-950 font-black text-[10px] uppercase tracking-wider px-2.5 py-0.5 rounded-full animate-flash-text">
                    Critical Priority
                  </span>
                )}
              </div>

              <div className="flex flex-col sm:flex-row sm:items-center gap-2.5 sm:gap-3">
                <span className="font-mono text-xs text-slate-300 tabular-nums select-text">
                  Received:{" "}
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
                    <span className="text-teal-300 font-bold text-sm select-text">
                      MEDIC-04 · ALS
                    </span>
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

              {/* Clinical Readout: Preserve 3-Card Layout for Single Item or Render Batch Interventions */}
              {activeAlertRecords.length > 1 ? (
                <div className="space-y-2.5 select-text">
                  <div className="flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-teal-300 px-1">
                    <span>Interventions Reported ({activeAlertRecords.length})</span>
                    <span className="text-slate-400 font-normal normal-case">
                      Single paramedic dictation batch
                    </span>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {activeAlertRecords.map((itemRec, idx) => (
                      <div
                        key={itemRec.id}
                        className="bg-black/45 border border-teal-400/30 rounded-2xl p-4 space-y-2 select-text"
                      >
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <span className="text-[10px] font-bold uppercase tracking-wider text-teal-300 bg-teal-500/15 border border-teal-400/30 px-2 py-0.5 rounded-full">
                            Intervention {idx + 1}
                          </span>
                          <span className="font-mono text-xs text-slate-300 tabular-nums">
                            Given {formatTimeHHMM(itemRec.administeredAt)}
                          </span>
                        </div>
                        <div className="font-display text-lg sm:text-xl font-extrabold text-teal-100">
                          {formatInterventionDisplay(itemRec)}
                        </div>
                        <div className="flex items-center gap-2 flex-wrap text-xs">
                          {itemRec.isProcedure ? (
                            <span className="font-bold bg-cyan-500/15 text-cyan-200 border border-cyan-500/30 px-2.5 py-0.5 rounded-full">
                              Procedure
                            </span>
                          ) : (
                            itemRec.unit !== 'N/A' && (
                              <span className="font-bold tabular-nums bg-sky-500/15 text-sky-200 border border-sky-500/30 px-2.5 py-0.5 rounded-full">
                                {itemRec.dose} {itemRec.unit}
                              </span>
                            )
                          )}
                          {itemRec.route && itemRec.route !== 'N/A' && (
                            <span className="font-semibold uppercase bg-violet-500/15 text-violet-200 border border-violet-500/30 px-2.5 py-0.5 rounded-full">
                              {itemRec.route}
                            </span>
                          )}
                          {itemRec.reason && (
                            <span className="text-slate-300 capitalize">
                              For <strong className="text-white">{itemRec.reason}</strong>
                            </span>
                          )}
                        </div>
                        {itemRec.additionalDetails && (
                          <p className="text-xs text-teal-200/90 pt-1 border-t border-white/[0.06]">
                            Note: {itemRec.additionalDetails}
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5 sm:gap-4 select-text">
                  {activeAlertRecord.isProcedure ? (
                    <>
                      <div className="bg-cyan-500/[0.08] border border-cyan-400/40 rounded-2xl p-4 sm:p-5 select-text">
                        <span className="text-[11px] font-bold text-cyan-300 uppercase tracking-wider block mb-1.5">
                          Intervention Performed
                        </span>
                        <div className="font-display text-xl sm:text-2xl font-extrabold text-cyan-100 tracking-tight select-text">
                          {formatInterventionDisplay(activeAlertRecord)}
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
                          {formatInterventionDisplay(activeAlertRecord)}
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
              )}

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
                        : `Administered${activeAlertRecord.unit !== "N/A" ? ` ${activeAlertRecord.dose} ${activeAlertRecord.unit}` : ""} ${activeAlertRecord.drug}${activeAlertRecord.route !== "N/A" ? ` via ${activeAlertRecord.route}` : ""} for ${activeAlertRecord.reason}`)}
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

              {/* Structured Patient Clinical Review inside Incoming Card */}
              {alertClinicalProfile && (
                <div
                  id="incoming-structured-clinical-review"
                  className="bg-black/45 border border-teal-500/25 rounded-2xl p-4 sm:p-5 space-y-3 select-text"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <UserRound className="w-4 h-4 text-teal-400" />
                      <span className="text-xs font-bold uppercase tracking-wider text-teal-300">
                        Structured Patient Clinical Information
                      </span>
                    </div>
                    <span className="text-[11px] font-mono text-slate-300">
                      {alertClinicalProfile.patientId} ·{" "}
                      {alertClinicalProfile.emergency.incidentId}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                    <div>
                      <span className="text-slate-500 block text-[10px] uppercase">
                        Patient
                      </span>
                      <span className="font-bold text-slate-100">
                        {displayOrUnknown(
                          alertClinicalProfile.identification.fullName,
                          alertClinicalProfile.identification
                            .identificationStatus === "Unidentified"
                            ? "Unknown (Unidentified)"
                            : "Unknown",
                        )}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500 block text-[10px] uppercase">
                        Age / Sex
                      </span>
                      <span className="font-semibold text-slate-200">
                        {alertClinicalProfile.identification.age !== null
                          ? `${alertClinicalProfile.identification.age} ${alertClinicalProfile.identification.ageUnit}`
                          : "Unknown"}{" "}
                        ·{" "}
                        {displayOrUnknown(
                          alertClinicalProfile.identification.gender,
                          "Unknown",
                        )}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500 block text-[10px] uppercase">
                        Chief Complaint
                      </span>
                      <span className="font-semibold text-amber-200">
                        {displayOrUnknown(
                          alertClinicalProfile.emergency.chiefComplaint,
                        )}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500 block text-[10px] uppercase">
                        Known Allergies
                      </span>
                      <span className="font-semibold text-rose-300">
                        {displayOrUnknown(
                          alertClinicalProfile.medicalHistory.knownAllergies,
                        )}
                      </span>
                    </div>
                  </div>

                  {alertClinicalProfile.vitals.length > 0 ? (
                    <div className="pt-2 border-t border-white/[0.07] flex flex-wrap items-center gap-2 text-xs text-slate-200">
                      <HeartPulse className="w-3.5 h-3.5 text-rose-400" />
                      <span className="font-bold text-slate-300">
                        Latest Vitals:
                      </span>
                      <span className="font-mono">
                        BP{" "}
                        {alertClinicalProfile.vitals[0].bloodPressureSystolic ??
                          "--"}
                        /
                        {alertClinicalProfile.vitals[0]
                          .bloodPressureDiastolic ?? "--"}{" "}
                        · HR {alertClinicalProfile.vitals[0].heartRate ?? "--"}{" "}
                        · SpO2 {alertClinicalProfile.vitals[0].spo2 ?? "--"}% ·
                        GCS {alertClinicalProfile.vitals[0].gcs ?? "--"}
                      </span>
                    </div>
                  ) : (
                    <div className="pt-2 border-t border-white/[0.07] text-[11px] text-slate-400">
                      Vital Signs: Not Recorded
                    </div>
                  )}
                </div>
              )}

              {/* Clean Clinical Handover Record Actions */}
              <div className="border border-white/[0.08] rounded-2xl bg-black/40 select-text">
                <div
                  className={`bg-white/[0.03] px-4 py-3 ${
                    showDetails ? "rounded-t-2xl" : "rounded-2xl"
                  } flex items-center justify-between flex-wrap gap-2 select-text`}
                >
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
                      {showDetails ? "Hide Summary" : "View Summary"}
                    </button>
                  </div>
                </div>

                {showDetails && (
                  <div className="p-4 border-t border-white/[0.07] bg-[#04070D] rounded-b-2xl grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs text-slate-300 select-text">
                    <div>
                      <span className="text-slate-500 block text-[11px]">
                        Unit & Crew
                      </span>
                      <span className="font-semibold text-slate-100">
                        MEDIC-04 · ALS Rescue
                      </span>
                    </div>
                    {activeAlertRecords.length > 1 ? (
                      <div className="sm:col-span-2 space-y-1.5 pt-1 border-t border-white/[0.06]">
                        <span className="text-slate-500 block text-[11px]">
                          Interventions ({activeAlertRecords.length})
                        </span>
                        <div className="space-y-1">
                          {activeAlertRecords.map((itemRec) => (
                            <div
                              key={itemRec.id}
                              className="flex flex-wrap items-center gap-2 text-slate-200"
                            >
                              <span className="font-mono text-slate-400">
                                [{formatTimeHHMM(itemRec.administeredAt)}]
                              </span>
                              <span className="font-semibold text-teal-300">
                                {itemRec.isProcedure
                                  ? formatInterventionDisplay(itemRec)
                                  : `${formatInterventionDisplay(itemRec)}${itemRec.unit !== 'N/A' ? ` · ${itemRec.dose} ${itemRec.unit}` : ''}${itemRec.route !== 'N/A' ? ` (${itemRec.route})` : ''}`}
                              </span>
                              <span className="text-slate-400 capitalize">· {itemRec.reason}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <>
                        <div>
                          <span className="text-slate-500 block text-[11px]">Treatment</span>
                          <span className="font-semibold text-teal-300">
                            {activeAlertRecord.isProcedure
                              ? formatInterventionDisplay(activeAlertRecord)
                              : `${formatInterventionDisplay(activeAlertRecord)}${activeAlertRecord.unit !== 'N/A' ? ` · ${activeAlertRecord.dose} ${activeAlertRecord.unit}` : ''}${activeAlertRecord.route !== 'N/A' ? ` (${activeAlertRecord.route})` : ''}`}
                          </span>
                        </div>
                        <div>
                          <span className="text-slate-500 block text-[11px]">Indication</span>
                          <span className="font-semibold capitalize text-slate-100">{activeAlertRecord.reason}</span>
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>
          </section>
        ) : null}

        {/* ZONE 1 — 2 CLEAN HANDOVER RECEIVERS (Mirrors Paramedic Section 3) */}
        <div className="space-y-4 print:hidden">
          <div className="flex items-center gap-2 px-1">
            <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-teal-500/20 text-teal-300 border border-teal-500/40 text-[10px] font-bold">
              1
            </span>
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300">
              Handover Receivers
            </h2>
          </div>

          <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
            {/* Receiver 1: VHF Radio & Codebook Receiver (includes compact Local / Network Synced Packet tab) */}
            <div className="xl:col-span-7 space-y-3">
              <AcousticRxPanel
                onCodebookDecrypted={() => {
                  setTier1Decrypted(loadEdTier1Records());
                  setTier1Ciphertext(peekOutboxPacket());
                  void refreshRecords();
                }}
                localSyncBadgeCount={tier1Ciphertext ? 1 : 0}
                localSyncSlot={
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-xs text-slate-300">
                        {tier1Decrypted.length > 0 && !tier1Ciphertext
                          ? 'Decrypted & Loaded'
                          : tier1Ciphertext
                          ? `Encrypted Local / Network Packet Waiting · ${tier1Ciphertext.length} bytes`
                          : 'Waiting for a local / network encrypted handover packet'}
                      </p>

                      <div className="flex items-center gap-2">
                        {tier1Ciphertext && (
                          <button
                            type="button"
                            onClick={() => setShowTier1Cipher((v) => !v)}
                            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.1] text-xs font-semibold text-slate-300 min-h-[36px]"
                          >
                            <Lock className="w-3.5 h-3.5 text-teal-300" />
                            <span>{showTier1Cipher ? 'Hide Ciphertext' : 'Inspect Packet'}</span>
                            {showTier1Cipher ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                          </button>
                        )}

                        <button
                          id="btn-decrypt-tier1"
                          type="button"
                          onClick={handleDecryptTier1}
                          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-gradient-to-r from-emerald-400 to-teal-400 hover:from-emerald-300 hover:to-teal-300 text-slate-950 text-xs font-bold shadow-sm min-h-[36px] active:scale-95 transition-all"
                        >
                          <ShieldCheck className="w-4 h-4" />
                          <span>Decrypt &amp; Load Record</span>
                        </button>
                      </div>
                    </div>

                    {showTier1Cipher && tier1Ciphertext && (
                      <pre className="rounded-xl bg-[#04070D] border border-white/[0.08] text-emerald-300 text-[10px] font-mono p-3 overflow-x-auto break-all whitespace-pre-wrap max-h-24">
                        {tier1Ciphertext}
                      </pre>
                    )}

                    {tier1Error && (
                      <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 px-3 py-2 text-xs text-amber-200">
                        {tier1Error}
                      </div>
                    )}

                    {tier1Decrypted.length > 0 && (
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 pt-1">
                        {tier1Decrypted.map((rec) => (
                          <div
                            key={rec.patientKey}
                            className="rounded-xl bg-[#04070D] border border-emerald-500/25 p-3 text-xs space-y-1.5"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-mono font-bold text-white">
                                {rec.patientKey} · {rec.respondingUnit}
                              </span>
                              <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                                Decrypted &amp; Loaded
                              </span>
                            </div>
                            <div className="flex flex-wrap items-center gap-2 text-slate-200">
                              <span className="font-bold text-teal-300">{rec.drugName}</span>
                              {rec.doseDisplay && (
                                <span className="font-mono text-sky-300">{rec.doseDisplay}</span>
                              )}
                              {rec.routeDisplay && (
                                <span className="uppercase text-[11px] text-violet-300">
                                  {rec.routeDisplay}
                                </span>
                              )}
                              {rec.indicationDisplay && (
                                <span className="text-slate-400">· For {rec.indicationDisplay}</span>
                              )}
                            </div>
                            {rec.allergyAlert && (
                              <div className="text-[11px] font-semibold text-rose-300">
                                Allergy Alert: {rec.allergyAlert}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                }
              />

              <DeviceAuthorizationNotice
                theme="dark"
                hasCredentialMismatch={incomingEncounters.some(
                  (e) => e.fullRecordStatus === 'Failed' || Boolean(e.decryptionError)
                )}
              />
            </div>

            {/* Receiver 2: Encrypted Offline QR Receiver (100% intact) */}
            <div className="xl:col-span-5">
              <EDQRScannerPanel
                actor={edActor}
                onScannedIntoHub={() => void refreshRecords()}
                onReconcileScannedHandover={handleReconcileScannedHandover}
              />
            </div>
          </div>
        </div>

        {/* Modal to Review & Accept Incoming Full Record Handover */}
        {selectedIncomingDoc && selectedIncomingDoc.fullRecordHandover && (
          <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-start justify-center p-3 sm:p-6 overflow-y-auto print:static print:bg-white print:p-0">
            <div className="w-full max-w-4xl bg-[#0B1120] border border-white/[0.14] rounded-2xl p-4 sm:p-5 space-y-3 my-4 print:border-0 print:p-0 print:bg-white">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.1] pb-2.5 print:hidden">
                <div className="text-xs font-semibold text-slate-300">
                  Pre-Arrival Handover ·{' '}
                  <span className="font-mono text-white">{selectedIncomingDoc.patientId}</span> (
                  {selectedIncomingDoc.encounterId})
                </div>
                <div className="flex items-center gap-2">
                  {selectedIncomingDoc.status !== 'RECONCILED' && (
                    <button
                      type="button"
                      onClick={async () => {
                        const actorLabel = `${DEFAULT_ED_ACTOR.displayName} · Trauma Bay 1`;
                        const accepted = await acceptAndSaveHospitalRecord(
                          selectedIncomingDoc.fullRecordHandover!,
                          actorLabel
                        );
                        await acknowledgeInternetHandover(
                          selectedIncomingDoc.encounterId,
                          actorLabel
                        );
                        await notifyServerEDReconcile(selectedIncomingDoc.encounterId);
                        await upsertHospitalIncomingEncounter({
                          encounterId: selectedIncomingDoc.encounterId,
                          patientId: accepted.patientId,
                          receivedThrough: selectedIncomingDoc.receivedThrough,
                          status: 'RECONCILED',
                          fullRecordHandover: accepted,
                          auditEvent: 'ED_RECONCILED',
                          auditDetail: `Accepted & reconciled by ${actorLabel}`,
                        });
                        setSelectedIncomingDoc(null);
                        await refreshRecords();
                      }}
                      className="px-3.5 py-1.5 rounded-lg bg-gradient-to-r from-emerald-400 to-teal-400 text-slate-950 text-xs font-black uppercase"
                    >
                      Accept &amp; Reconcile
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setSelectedIncomingDoc(null)}
                    className="p-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] text-slate-300"
                    aria-label="Close incoming record viewer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>
              <HandoverDocumentView
                printableId="ed-scanned-patient-record"
                handover={selectedIncomingDoc.fullRecordHandover}
                hospitalName={
                  selectedIncomingDoc.fullRecordHandover.clinicalProfile.paramedicDetails
                    .hospitalDestination
                }
              />
            </div>
          </div>
        )}

        {/* ZONE 2 — ACTIVE INCOMING PATIENT HANDOVERS (UNIFIED BOARD) */}
        <section
          id="ed-incoming-encounters-section"
          className="space-y-3.5 select-text print:hidden"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 px-1">
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-teal-500/20 text-teal-300 border border-teal-500/40 text-[10px] font-bold">
                2
              </span>
              <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                Active Incoming Patient Handovers
              </h2>
            </div>
            <span className="text-[11px] font-semibold bg-cyan-500/15 text-cyan-300 px-2.5 py-0.5 rounded-full border border-cyan-500/30">
              {(() => {
                const count = new Set([
                  ...handovers.map((h) => h.encounterId),
                  ...incomingEncounters.map((e) => e.encounterId),
                  ...exportableRecords.map((r) => r.encounterId || r.patientId || 'unassigned'),
                ]).size;
                return `${count} Patient${count === 1 ? '' : 's'}`;
              })()}
            </span>
          </div>

          {(() => {
            interface UnifiedCardItem {
              key: string;
              patientId: string;
              encounterId: string;
              patientName: string;
              chiefComplaint: string;
              channelLabel: string;
              isReconciled: boolean;
              vitalsLine: string;
              treatments: ConfirmedRecord[];
              handover?: UnifiedClinicalHandoverRecord;
              incomingEnc?: HospitalIncomingEncounter;
            }

            const cardMap = new Map<string, UnifiedCardItem>();

            for (const h of handovers) {
              const latestV = h.clinicalProfile.vitals[0];
              const vitalsLine = latestV
                ? [
                    latestV.bloodPressureSystolic || latestV.bloodPressureDiastolic
                      ? `BP ${latestV.bloodPressureSystolic ?? '--'}/${latestV.bloodPressureDiastolic ?? '--'}`
                      : '',
                    latestV.heartRate !== null && latestV.heartRate !== undefined
                      ? `HR ${latestV.heartRate}`
                      : '',
                    latestV.spo2 !== null && latestV.spo2 !== undefined
                      ? `SpO2 ${latestV.spo2}%`
                      : '',
                    latestV.gcs !== null && latestV.gcs !== undefined
                      ? `GCS ${latestV.gcs}`
                      : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')
                : '';

              const encMatch = incomingEncounters.find((e) => e.encounterId === h.encounterId);
              const ch =
                encMatch?.receivedThrough === 'radio'
                  ? 'VHF Radio'
                  : encMatch?.receivedThrough === 'qr'
                  ? 'Encrypted QR'
                  : 'Network';

              cardMap.set(h.encounterId, {
                key: h.encounterId,
                patientId: h.patientId,
                encounterId: h.encounterId,
                patientName: displayOrUnknown(
                  h.clinicalProfile.identification.fullName,
                  h.clinicalProfile.identification.identificationStatus === 'Unidentified'
                    ? 'Unknown (Unidentified)'
                    : 'Unknown'
                ),
                chiefComplaint: displayOrUnknown(h.clinicalProfile.emergency.chiefComplaint),
                channelLabel: ch,
                isReconciled: Boolean(h.edReconciled || encMatch?.reconciled),
                vitalsLine,
                treatments: sortRecordsByHLC(h.verifiedRecords || [], 'asc'),
                handover: h,
                incomingEnc: encMatch,
              });
            }

            for (const enc of incomingEncounters) {
              if (cardMap.has(enc.encounterId)) continue;
              const v = enc.essentialVitals;
              const vitalsLine = v
                ? [
                    v.bp ? `BP ${v.bp}` : '',
                    v.hr !== undefined ? `HR ${v.hr}` : '',
                    v.o2 !== undefined ? `SpO2 ${v.o2}%` : '',
                    v.gcs !== undefined ? `GCS ${v.gcs}` : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')
                : '';
              cardMap.set(enc.encounterId, {
                key: enc.encounterId,
                patientId: enc.patientId || enc.patientRef,
                encounterId: enc.encounterId,
                patientName: enc.fullRecordHandover?.clinicalProfile.identification.fullName || enc.patientRef,
                chiefComplaint: enc.fullRecordHandover?.clinicalProfile.emergency.chiefComplaint || 'Pending full details',
                channelLabel:
                  enc.receivedThrough === 'radio'
                    ? 'VHF Radio'
                    : enc.receivedThrough === 'qr'
                    ? 'Encrypted QR'
                    : 'Network',
                isReconciled: Boolean(enc.reconciled),
                vitalsLine,
                treatments: sortRecordsByHLC(enc.fullRecordHandover?.verifiedRecords || [], 'asc'),
                handover: enc.fullRecordHandover,
                incomingEnc: enc,
              });
            }

            // Include any logged shift entries not already represented by a handover/encounter
            for (const rec of exportableRecords) {
              const key = rec.encounterId || rec.patientId || 'unassigned';
              const existing = cardMap.get(key);
              if (existing) {
                if (!existing.treatments.some((t) => t.id === rec.id)) {
                  existing.treatments = sortRecordsByHLC([...existing.treatments, rec], 'asc');
                }
              } else {
                const pt = patients.find((p) => p.id === rec.patientId);
                cardMap.set(key, {
                  key,
                  patientId: rec.patientId || 'PAT',
                  encounterId: rec.encounterId || pt?.encounterId || 'LIVE',
                  patientName: rec.patientLabel || pt?.label || 'Active Patient',
                  chiefComplaint: rec.reason || 'Prehospital Care',
                  channelLabel: 'Network',
                  isReconciled: Boolean(rec.edReconciled ?? rec.isReconciled),
                  vitalsLine: '',
                  treatments: [rec],
                });
              }
            }

            const items = Array.from(cardMap.values());

            if (items.length === 0) {
              return (
                <div className="ed-panel rounded-2xl p-6 text-center text-xs text-slate-400 border border-white/[0.08]">
                  No incoming patient handovers yet. Received records from Network, VHF Radio, or Encrypted QR will appear here with full treatment details.
                </div>
              );
            }

            return (
              <div className="space-y-3.5">
                {items.map((card) => (
                  <div
                    key={card.key}
                    className="ed-panel rounded-3xl p-4 sm:p-5 border border-white/[0.1] space-y-3.5 select-text"
                  >
                    {/* Patient Card Header */}
                    <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-b border-white/[0.08] pb-3">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs font-bold bg-white/[0.08] text-white px-2.5 py-0.5 rounded-full">
                            {card.patientId}
                          </span>
                          <span className="font-mono text-xs text-teal-300">
                            {card.encounterId}
                          </span>
                          <span className="font-display text-sm sm:text-base font-bold text-white">
                            {card.patientName}
                          </span>
                          <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full bg-white/[0.06] text-slate-200 border border-white/[0.12]">
                            {card.channelLabel}
                          </span>
                          {card.isReconciled ? (
                            <span className="text-[11px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/35 px-2.5 py-0.5 rounded-full">
                              ✓ ED Reconciled
                            </span>
                          ) : (
                            <span className="text-[11px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/35 px-2.5 py-0.5 rounded-full">
                              Pending Reconciliation
                            </span>
                          )}
                        </div>
                        <div className="text-xs text-slate-400 flex flex-wrap gap-x-4 gap-y-1">
                          <span>
                            Chief Complaint:{' '}
                            <strong className="text-slate-100">{card.chiefComplaint}</strong>
                          </span>
                          {card.vitalsLine && (
                            <span className="font-mono text-cyan-300">{card.vitalsLine}</span>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        {!card.isReconciled && (
                          <button
                            type="button"
                            onClick={async () => {
                              const actorLabel = `${DEFAULT_ED_ACTOR.displayName} · Trauma Bay 1`;
                              if (card.handover) {
                                await acceptAndSaveHospitalRecord(card.handover, actorLabel);
                              } else if (card.treatments.length > 0) {
                                await reconcileRecordGroup(card.treatments, actorLabel);
                              }
                              if (card.incomingEnc) {
                                await acknowledgeIncomingEncounterInED(card.encounterId, actorLabel);
                              }
                              await refreshRecords();
                            }}
                            className="px-4 py-2 rounded-xl bg-gradient-to-r from-teal-400 to-emerald-400 hover:from-teal-300 hover:to-emerald-300 text-slate-950 text-xs font-bold shadow-sm min-h-[36px]"
                          >
                            Accept &amp; Reconcile
                          </button>
                        )}
                        {card.treatments.length > 0 && (
                          <>
                            <button
                              type="button"
                              onClick={() => handleCopySummary(card.treatments, card.key)}
                              className="px-3 py-2 text-xs font-semibold text-slate-200 hover:text-white bg-white/[0.06] hover:bg-white/[0.12] rounded-xl border border-white/[0.1] flex items-center gap-1.5 min-h-[36px]"
                            >
                              <Copy className="w-3.5 h-3.5 text-teal-400" />
                              <span>{copiedId === card.key ? 'Copied!' : 'Copy Summary'}</span>
                            </button>
                            <HandoverExportMenu
                              compact
                              id={`btn-export-card-${card.key}`}
                              records={card.treatments}
                              patients={patients}
                            />
                          </>
                        )}
                        {card.incomingEnc?.fullRecordHandover && (
                          <button
                            type="button"
                            onClick={() => setSelectedIncomingDoc(card.incomingEnc!)}
                            className="px-3 py-2 text-xs font-semibold text-teal-200 bg-teal-500/15 hover:bg-teal-500/25 border border-teal-500/30 rounded-xl flex items-center gap-1.5 min-h-[36px]"
                          >
                            <Eye className="w-3.5 h-3.5" />
                            <span>Full Form</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Chronological Treatments Table inside the Patient Card */}
                    {card.treatments.length === 0 ? (
                      <p className="text-xs text-slate-500 italic">
                        No medications or procedures logged yet for this encounter.
                      </p>
                    ) : (
                      <div className="overflow-x-auto rounded-2xl border border-white/[0.07] bg-[#04070D]">
                        <table className="w-full text-left text-xs text-slate-200">
                          <thead className="bg-white/[0.03] text-[10px] uppercase tracking-wider text-slate-400 border-b border-white/[0.07]">
                            <tr>
                              <th className="py-2 px-3">Time</th>
                              <th className="py-2 px-3">Medication / Procedure</th>
                              <th className="py-2 px-3">Dose</th>
                              <th className="py-2 px-3">Route</th>
                              <th className="py-2 px-3">Indication</th>
                              <th className="py-2 px-3">Crew Note</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-white/[0.05]">
                            {card.treatments.map((t) => (
                              <tr key={t.id} className="hover:bg-white/[0.02]">
                                <td className="py-2 px-3 font-mono text-teal-300 whitespace-nowrap">
                                  {formatTimeHHMM(t.administeredAt)}
                                </td>
                                <td className="py-2 px-3 font-semibold text-white">
                                  {formatInterventionDisplay(t)}
                                </td>
                                <td className="py-2 px-3 font-mono text-sky-300 whitespace-nowrap">
                                  {t.isProcedure || t.unit === 'N/A' ? '—' : `${t.dose} ${t.unit}`}
                                </td>
                                <td className="py-2 px-3 uppercase text-violet-300 whitespace-nowrap">
                                  {t.isProcedure || !t.route || t.route === 'N/A' ? '—' : t.route}
                                </td>
                                <td className="py-2 px-3 capitalize text-slate-300">
                                  {t.reason || '—'}
                                </td>
                                <td className="py-2 px-3 text-slate-400 italic max-w-[260px]">
                                  {t.additionalDetails || t.rawText || '—'}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            );
          })()}
        </section>

        {/* ZONE 3 — RECONCILED PATIENTS (COMPACT COLLAPSIBLE ARCHIVE) */}
        <section
          id="ed-permanent-records-section"
          className="ed-panel rounded-3xl border border-emerald-500/20 overflow-hidden select-text print:hidden"
        >
          <button
            type="button"
            onClick={() => setShowArchive((v) => !v)}
            className="w-full px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 hover:bg-white/[0.02] transition-colors text-left"
          >
            <div className="flex items-center gap-2.5">
              <Archive className="w-4 h-4 text-emerald-400" />
              <span className="font-display text-sm font-bold text-white">
                Reconciled Patients
              </span>
              <span className="text-[11px] font-bold bg-emerald-500/15 text-emerald-300 px-2.5 py-0.5 rounded-full border border-emerald-500/30">
                {hospitalRecords.length}
              </span>
            </div>
            <div className="flex items-center gap-2 text-xs text-slate-400">
              <span>{showArchive ? 'Hide Archive' : 'View Archive'}</span>
              {showArchive ? (
                <ChevronUp className="w-4 h-4" />
              ) : (
                <ChevronDown className="w-4 h-4" />
              )}
            </div>
          </button>

          {showArchive && (
            <div className="px-5 pb-5 pt-2 border-t border-white/[0.08] space-y-3">
              <div className="relative max-w-sm">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  id="ed-hospital-archive-search"
                  type="text"
                  value={hospitalSearch}
                  onChange={(e) => setHospitalSearch(e.target.value)}
                  placeholder="Search Patient ID, Name, Encounter..."
                  className="w-full bg-[#06090F] border border-white/[0.12] rounded-xl pl-8 pr-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-teal-400"
                />
              </div>

              {(() => {
                const q = hospitalSearch.trim().toLowerCase();
                const filtered = q
                  ? hospitalRecords.filter((rec) =>
                      [
                        rec.patientId,
                        rec.encounterId,
                        rec.patientName,
                        rec.chiefComplaint,
                        rec.handoverId,
                      ].some((v) => v && v.toLowerCase().includes(q))
                    )
                  : hospitalRecords;

                if (filtered.length === 0) {
                  return (
                    <div className="py-6 text-center text-xs text-slate-400">
                      {hospitalRecords.length === 0
                        ? 'No reconciled patients yet.'
                        : `No reconciled records match "${hospitalSearch}".`}
                    </div>
                  );
                }

                return (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs text-slate-200">
                      <thead className="bg-white/[0.03] text-[10px] uppercase tracking-wider text-slate-400 border-b border-white/[0.08]">
                        <tr>
                          <th className="py-2 px-3">Patient</th>
                          <th className="py-2 px-3">Encounter</th>
                          <th className="py-2 px-3">Chief Complaint</th>
                          <th className="py-2 px-3">Accepted By</th>
                          <th className="py-2 px-3">Accepted At</th>
                          <th className="py-2 px-3 text-right">Form</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-white/[0.06]">
                        {filtered.map((rec) => (
                          <tr key={rec.handoverId} className="hover:bg-white/[0.02]">
                            <td className="py-2 px-3">
                              <div className="font-mono font-bold text-white">{rec.patientId}</div>
                              <div className="text-[11px] text-slate-400">
                                {rec.patientName || 'Unknown'}
                              </div>
                            </td>
                            <td className="py-2 px-3 font-mono text-teal-300">{rec.encounterId}</td>
                            <td className="py-2 px-3 text-slate-200">
                              {rec.chiefComplaint || 'Not recorded'}
                            </td>
                            <td className="py-2 px-3 text-slate-300">{rec.acceptedBy}</td>
                            <td className="py-2 px-3 font-mono text-[11px] text-slate-400">
                              {new Date(rec.acceptedAt).toLocaleString()}
                            </td>
                            <td className="py-2 px-3 text-right">
                              <button
                                type="button"
                                onClick={() => setSelectedHospitalDoc(rec)}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-teal-500/15 hover:bg-teal-500/25 text-teal-200 border border-teal-500/30 text-[11px] font-semibold"
                              >
                                <Eye className="w-3.5 h-3.5" />
                                <span>View</span>
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                );
              })()}
            </div>
          )}
        </section>

        {/* Modal to View/Print/Download Permanent Accepted Hospital Form */}
        {selectedHospitalDoc && (
          <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-start justify-center p-3 sm:p-6 overflow-y-auto print:static print:bg-white print:p-0">
            <div className="w-full max-w-4xl bg-[#0B1120] border border-white/[0.14] rounded-2xl p-4 sm:p-5 space-y-3 my-4 print:border-0 print:p-0 print:bg-white">
              <div className="flex items-center justify-between border-b border-white/[0.1] pb-2.5 print:hidden">
                <div className="text-xs font-semibold text-slate-300">
                  Reconciled Record · <span className="font-mono text-white">{selectedHospitalDoc.patientId}</span> ({selectedHospitalDoc.encounterId})
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedHospitalDoc(null)}
                  className="p-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] text-slate-300"
                  aria-label="Close hospital record viewer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <HandoverDocumentView
                printableId="ed-scanned-patient-record"
                handover={selectedHospitalDoc.handover}
                hospitalName={selectedHospitalDoc.handover.clinicalProfile.paramedicDetails.hospitalDestination}
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
