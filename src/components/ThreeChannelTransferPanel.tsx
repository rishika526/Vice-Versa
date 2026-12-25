import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardList,
  Download,
  Lock,
  Maximize2,
  QrCode,
  Radio,
  RefreshCw,
  ShieldCheck,
  Wifi,
  WifiOff,
  ArrowRight,
} from 'lucide-react';
import {
  generateUnifiedClinicalHandover,
  getChannelState,
  getDB,
  getLatestHandoverForPatient,
  getPatientClinicalProfile,
  savePatientClinicalProfile,
} from '../lib/db';
import {
  initiateThreeChannelHandover,
  invalidateStaleQrIfChanged,
  markQrGeneratedForEncounter,
} from '../lib/handoverManager';
import {
  getInternetQueueItems,
  isInternetAvailable,
  subscribeInternetQueueUpdates,
} from '../lib/internetTransfer';
import {
  DEFAULT_HOSPITAL_NAME,
  DEFAULT_PARAMEDIC_ACTOR,
  generateParamedicPatientQRToken,
  getAgencyKeyMetadata,
  getConfiguredSharedQRKeyBytes,
  provisionQRHandoverKey,
  revokePatientQRToken,
  type GeneratedQRResult,
} from '../lib/qrHandover';
import { peekOutboxPacket } from '../codebook/bridge';
import { encodeCodebookVhfPackets } from '../lib/loraPacket';
import { formatInterventionDisplay, formatTimeHHMM } from '../lib/fhir';
import type {
  ConfirmedRecord,
  HandoverChannelState,
  HospitalIncomingEncounter,
  InternetQueueItem,
  PatientEncounter,
  RadioPriority,
  UnifiedClinicalHandoverRecord,
} from '../lib/types';
import { PatientQRModal } from './PatientQRModal';
import { DeviceAuthorizationNotice } from './DeviceAuthorizationNotice';
import { AcousticTxPanel } from './AcousticTxPanel';

interface ThreeChannelTransferPanelProps {
  activePatient: PatientEncounter | null;
  records?: ConfirmedRecord[];
  onHandoverDispatched?: () => void;
}

function getRecordSortTime(r: ConfirmedRecord): number {
  const t = new Date(r.administeredAt || r.timestamp).getTime();
  return Number.isFinite(t) ? t : 0;
}

function formatSingleEntrySummary(r: ConfirmedRecord): string {
  const name = formatInterventionDisplay(r);
  const dose = !r.isProcedure && r.unit !== 'N/A' && r.dose ? ` ${r.dose} ${r.unit}` : '';
  const route = !r.isProcedure && r.route && r.route !== 'N/A' ? ` · ${r.route}` : '';
  const reason = r.reason ? ` — ${r.reason}` : '';
  return `${name}${dose}${route}${reason}`;
}

export const ThreeChannelTransferPanel: React.FC<ThreeChannelTransferPanelProps> = ({
  activePatient,
  records = [],
  onHandoverDispatched,
}) => {
  const [channelState, setChannelState] = useState<HandoverChannelState | null>(null);
  const [internetItem, setInternetItem] = useState<InternetQueueItem | null>(null);
  const [incomingEncounter, setIncomingEncounter] =
    useState<HospitalIncomingEncounter | null>(null);
  const [internetOnline, setInternetOnline] = useState<boolean>(() => isInternetAvailable());
  const [priority, setPriority] = useState<RadioPriority>('URGENT');
  const [eta, setEta] = useState<string>('8 min');
  const [isSyncingNetwork, setIsSyncingNetwork] = useState(false);
  const [isGeneratingQR, setIsGeneratingQR] = useState(false);
  const [qrState, setQrState] = useState<{
    handover: UnifiedClinicalHandoverRecord;
    qrResult: GeneratedQRResult;
  } | null>(null);
  const [qrError, setQrError] = useState<string | null>(null);
  const [showQrModal, setShowQrModal] = useState(false);
  const [networkSyncNotice, setNetworkSyncNotice] = useState<string | null>(null);
  const [showTreatmentsDrawer, setShowTreatmentsDrawer] = useState(false);
  const [showCiphertext, setShowCiphertext] = useState(false);
  const [outboxCiphertext, setOutboxCiphertext] = useState<string | null>(() =>
    peekOutboxPacket()
  );

  // Task 2 Fix: Always derive the newest confirmed entry (never stale oldest entry!)
  const latestRecord = useMemo(() => {
    if (records.length === 0) return null;
    const sorted = [...records].sort((a, b) => {
      const timeDiff = getRecordSortTime(b) - getRecordSortTime(a);
      if (timeDiff !== 0) return timeDiff;
      return String(b.hlcTimestamp || '').localeCompare(String(a.hlcTimestamp || ''));
    });
    return sorted[0];
  }, [records]);

  const latestEntrySummary = useMemo(() => {
    if (!latestRecord) return '';
    return formatSingleEntrySummary(latestRecord);
  }, [latestRecord]);

  // Keep plain-text fallback synced to the LATEST confirmed entry whenever a new one arrives
  const [radioMessage, setRadioMessage] = useState<string>('');
  useEffect(() => {
    if (latestEntrySummary) {
      setRadioMessage(latestEntrySummary);
    }
  }, [latestEntrySummary]);

  const vhfFrameStats = useMemo(() => {
    if (!outboxCiphertext) return null;
    try {
      const enc = encodeCodebookVhfPackets(outboxCiphertext, 1);
      return {
        bytes: outboxCiphertext.length,
        frames: enc.packets.length,
        msgId: enc.msgId,
      };
    } catch {
      return { bytes: outboxCiphertext.length, frames: 1, msgId: '' };
    }
  }, [outboxCiphertext]);

  const refreshChannelStatus = useCallback(async () => {
    setInternetOnline(isInternetAvailable());
    setOutboxCiphertext(peekOutboxPacket());

    if (!activePatient) {
      setChannelState(null);
      setInternetItem(null);
      setIncomingEncounter(null);
      setQrState(null);
      return;
    }

    const db = getDB();
    const [st, netRows, latestHandover, encRow] = await Promise.all([
      getChannelState(activePatient.encounterId),
      getInternetQueueItems(),
      getLatestHandoverForPatient(activePatient.id),
      db.hospitalIncomingEncounters.get(activePatient.encounterId),
    ]);

    let resolvedState = st ?? null;
    if (latestHandover && st?.qrGeneratedProfileHash) {
      const checked = await invalidateStaleQrIfChanged(latestHandover);
      if (checked) resolvedState = checked;
    }

    setChannelState(resolvedState);
    setInternetItem(
      netRows.find((r) => r.encounterId === activePatient.encounterId) ?? null
    );
    setIncomingEncounter(encRow ?? null);

    setQrState((prev) =>
      prev && prev.handover.encounterId === activePatient.encounterId ? prev : null
    );
  }, [activePatient]);

  useEffect(() => {
    void refreshChannelStatus();
    const unsub = subscribeInternetQueueUpdates(() => {
      void refreshChannelStatus();
    });
    const onStorage = () => {
      setOutboxCiphertext(peekOutboxPacket());
    };
    const poll = window.setInterval(() => {
      setOutboxCiphertext(peekOutboxPacket());
    }, 1500);
    window.addEventListener('storage', onStorage);
    return () => {
      unsub();
      window.clearInterval(poll);
      window.removeEventListener('storage', onStorage);
    };
  }, [refreshChannelStatus]);

  // Card 1 secondary action: sync via existing network / local ED bridge
  const handleSyncViaNetwork = async () => {
    if (!activePatient || !activePatient.encounterId?.trim()) return;
    setIsSyncingNetwork(true);
    setNetworkSyncNotice(null);
    try {
      const profile = await getPatientClinicalProfile(
        activePatient.id,
        activePatient.encounterId
      );
      await savePatientClinicalProfile(profile);

      const handover = await generateUnifiedClinicalHandover(activePatient.id, {
        submit: true,
        markVerified: true,
        broadcast: true,
      });

      const result = await initiateThreeChannelHandover(handover, {
        priority,
        eta: eta.trim() || undefined,
      });

      // Keep message calm & clear during offline/demo flow (avoid alarming error copy)
      if (result.selectedChannel === 'internet') {
        setNetworkSyncNotice('Synced encrypted handover to ED via Network / Local Bridge.');
      } else {
        setNetworkSyncNotice(
          'Saved locally for ED Bridge & queued for automatic sync when online.'
        );
      }

      await refreshChannelStatus();
      onHandoverDispatched?.();
    } catch (err) {
      setNetworkSyncNotice(
        err instanceof Error ? err.message : 'Unable to sync via network.'
      );
    } finally {
      setIsSyncingNetwork(false);
    }
  };

  // Card 2 standalone action: generate / refresh Encrypted Offline QR independently
  const handleGenerateStandaloneQR = useCallback(
    async (silent = false) => {
      if (!activePatient || !activePatient.encounterId?.trim()) return;
      setIsGeneratingQR(true);
      if (!silent) setQrError(null);
      try {
        const profile = await getPatientClinicalProfile(
          activePatient.id,
          activePatient.encounterId
        );
        await savePatientClinicalProfile(profile);

        const handover = await generateUnifiedClinicalHandover(activePatient.id, {
          submit: false,
          markVerified: true,
          broadcast: false,
        });

        const sharedKey = getConfiguredSharedQRKeyBytes();
        if (sharedKey && getAgencyKeyMetadata()?.source !== 'admin-provisioned') {
          provisionQRHandoverKey(sharedKey, { source: 'admin-provisioned' });
        }

        const forceNew = channelState?.qrStatus === 'STALE';
        const qrResult = await generateParamedicPatientQRToken({
          handoverId: handover.handoverId,
          actor: {
            ...DEFAULT_PARAMEDIC_ACTOR,
            userId:
              handover.clinicalProfile.paramedicDetails.paramedicId ||
              DEFAULT_PARAMEDIC_ACTOR.userId,
            displayName:
              handover.clinicalProfile.paramedicDetails.ambulanceId ||
              DEFAULT_PARAMEDIC_ACTOR.displayName,
          },
          hospitalName:
            handover.clinicalProfile.paramedicDetails.hospitalDestination ||
            DEFAULT_HOSPITAL_NAME,
          forceNew,
        });
        await markQrGeneratedForEncounter(handover);
        setQrState({ handover, qrResult });
        await refreshChannelStatus();
      } catch (err) {
        if (!silent) {
          setQrError(
            err instanceof Error ? err.message : 'Unable to generate encrypted QR.'
          );
        }
      } finally {
        setIsGeneratingQR(false);
      }
    },
    [activePatient, channelState?.qrStatus, refreshChannelStatus]
  );

  // Auto-generate/refresh standalone QR whenever a confirmed record is added for activePatient
  const lastAutoQrSigRef = useRef<string>('');
  useEffect(() => {
    if (!activePatient || records.length === 0) return;
    const sig = `${activePatient.encounterId}:${records.length}:${latestRecord?.id ?? ''}`;
    if (lastAutoQrSigRef.current === sig) return;
    lastAutoQrSigRef.current = sig;
    void handleGenerateStandaloneQR(true);
  }, [activePatient, records.length, latestRecord?.id, handleGenerateStandaloneQR]);

  const handleRevokeQR = async (tokenId: string) => {
    const updated = await revokePatientQRToken({
      tokenId,
      actor: DEFAULT_PARAMEDIC_ACTOR,
      reason: 'Revoked by Paramedic before ED scan',
    });
    setQrState((prev) =>
      prev
        ? {
            ...prev,
            qrResult: {
              ...prev.qrResult,
              tokenRecord: updated,
            },
          }
        : null
    );
    await refreshChannelStatus();
  };

  const handleDownloadQR = () => {
    if (!qrState) return;
    const link = document.createElement('a');
    link.href = qrState.qrResult.qrDataUrl;
    link.download = `F2R-QR-${qrState.handover.patientId}-${qrState.handover.encounterId}.png`;
    link.click();
  };

  const isReconciled = Boolean(incomingEncounter?.reconciled);

  return (
    <div id="three-channel-handover-panel" className="space-y-4">
      {/* Compact Header Bar: Logged Treatments Pill + Priority + ETA */}
      <div className="bg-white border border-slate-200 rounded-2xl px-4 py-3 shadow-xs flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <button
            id="btn-toggle-logged-treatments"
            type="button"
            onClick={() => setShowTreatmentsDrawer((v) => !v)}
            className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-teal-50 hover:bg-teal-100 text-teal-800 border border-teal-200 text-xs font-semibold transition-colors"
          >
            <ClipboardList className="w-3.5 h-3.5" />
            <span>
              {activePatient?.id ?? 'Patient'} · {records.length} Treatment
              {records.length === 1 ? '' : 's'} Logged
            </span>
            <span className="text-teal-600 font-bold">
              {showTreatmentsDrawer ? 'Hide' : 'View'}
            </span>
            {showTreatmentsDrawer ? (
              <ChevronUp className="w-3.5 h-3.5" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5" />
            )}
          </button>

          {isReconciled ? (
            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 text-xs font-semibold">
              <CheckCircle2 className="w-3.5 h-3.5" />
              ED Reconciled
            </span>
          ) : internetItem?.status === 'DELIVERED' ? (
            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-cyan-50 text-cyan-800 border border-cyan-200 text-xs font-semibold">
              Synced to ED
            </span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Priority"
            value={priority}
            onChange={(e) => setPriority(e.target.value as RadioPriority)}
            className="h-9 rounded-xl border border-slate-200 bg-slate-50 px-3 text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500/20"
          >
            <option value="CRITICAL">Critical</option>
            <option value="URGENT">Urgent</option>
            <option value="PRIORITY">Priority</option>
          </select>

          <input
            type="text"
            value={eta}
            onChange={(e) => setEta(e.target.value)}
            placeholder="ETA (8 min)"
            aria-label="Estimated Arrival Time"
            className="h-9 w-24 rounded-xl border border-slate-200 bg-slate-50 px-3 text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500/20"
          />

          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-[11px] font-semibold border ${
              internetOnline
                ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                : 'bg-amber-50 text-amber-800 border-amber-200'
            }`}
          >
            {internetOnline ? (
              <Wifi className="w-3.5 h-3.5" />
            ) : (
              <WifiOff className="w-3.5 h-3.5" />
            )}
            <span>{internetOnline ? 'Online' : 'Offline'}</span>
          </span>
        </div>
      </div>

      {/* Expandable Logged Treatments Quick Drawer */}
      {showTreatmentsDrawer && (
        <div className="bg-white border border-slate-200 rounded-2xl p-4 shadow-xs space-y-2.5">
          {records.length === 0 ? (
            <p className="text-xs text-slate-500 text-center py-3">
              No treatments logged yet. Complete Step 2 above to record medications or procedures.
            </p>
          ) : (
            <div className="divide-y divide-slate-100">
              {records.map((r) => (
                <div
                  key={r.id}
                  className="py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono font-bold text-teal-700 bg-teal-50 px-2 py-0.5 rounded-md">
                      {formatTimeHHMM(r.administeredAt)}
                    </span>
                    <span className="font-bold text-slate-900">
                      {formatInterventionDisplay(r)}
                    </span>
                    {!r.isProcedure && r.unit !== 'N/A' && (
                      <span className="text-slate-600 font-medium">
                        {r.dose} {r.unit}
                      </span>
                    )}
                    {!r.isProcedure && r.route && r.route !== 'N/A' && (
                      <span className="uppercase text-[11px] font-semibold px-1.5 py-0.5 rounded bg-slate-100 text-slate-700">
                        {r.route}
                      </span>
                    )}
                    {r.reason && (
                      <span className="text-slate-500 capitalize">· {r.reason}</span>
                    )}
                  </div>
                  <span className="text-[11px] text-slate-400 italic truncate max-w-[260px]">
                    {r.additionalDetails || r.rawText}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {networkSyncNotice && (
        <div
          id="three-channel-dispatch-banner"
          className="rounded-xl bg-teal-50 border border-teal-200 px-3.5 py-2.5 text-xs font-medium text-teal-900 flex items-center gap-2"
        >
          <CheckCircle2 className="w-4 h-4 text-teal-600 shrink-0" />
          <span>{networkSyncNotice}</span>
        </div>
      )}

      <DeviceAuthorizationNotice theme="light" />

      {/* 2 Clean, Equal, Side-by-Side Handover Paths */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-stretch">
        {/* Card 1: Unified Codebook → VHF Radio Transfer */}
        <div className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 shadow-xs flex flex-col justify-between gap-4">
          <div className="space-y-3.5">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-teal-50 border border-teal-200 text-teal-700 flex items-center justify-center shrink-0">
                  <Radio className="w-4 h-4" />
                </div>
                <div>
                  <h4 className="text-sm font-bold text-slate-900 flex items-center gap-1.5 flex-wrap">
                    <span>Codebook</span>
                    <ArrowRight className="w-3.5 h-3.5 text-teal-600" />
                    <span>VHF Radio Transfer</span>
                  </h4>
                  <p className="text-[11px] text-slate-500">
                    Primary En-Route Offline Handover
                  </p>
                </div>
              </div>
              <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 whitespace-nowrap">
                {outboxCiphertext ? 'Sealed & Ready' : 'Standby'}
              </span>
            </div>

            {/* Stage 1 & 2: Latest Confirmed Entry + NRCeS Codebook AES-256-GCM */}
            <div className="rounded-xl bg-slate-50 border border-slate-200/90 p-3 space-y-2 text-xs">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="inline-flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-teal-800">
                  <Lock className="w-3 h-3 text-teal-600" />
                  <span>
                    {vhfFrameStats
                      ? `NRCeS Codebook · AES-256-GCM Sealed (${vhfFrameStats.bytes} B · ${vhfFrameStats.frames} frame${vhfFrameStats.frames === 1 ? '' : 's'})`
                      : 'NRCeS Codebook · AES-256-GCM'}
                  </span>
                </span>
                {latestRecord && (
                  <span className="font-mono text-[10px] font-semibold text-slate-500">
                    Latest · {formatTimeHHMM(latestRecord.administeredAt)}
                  </span>
                )}
              </div>

              <div className="text-xs font-bold text-slate-900 bg-white border border-slate-200/80 rounded-lg px-2.5 py-2">
                {latestEntrySummary || 'Confirm a clinical entry in Step 2 to seal it for transmission.'}
              </div>

              {outboxCiphertext && (
                <div className="space-y-1.5">
                  <button
                    type="button"
                    onClick={() => setShowCiphertext((v) => !v)}
                    className="inline-flex items-center gap-1 text-[11px] font-semibold text-teal-700 hover:text-teal-900"
                  >
                    <ShieldCheck className="w-3.5 h-3.5" />
                    <span>{showCiphertext ? 'Hide' : 'Inspect'} Encrypted Payload</span>
                    {showCiphertext ? (
                      <ChevronUp className="w-3.5 h-3.5" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5" />
                    )}
                  </button>
                  {showCiphertext && (
                    <pre className="rounded-xl bg-slate-900 text-teal-300 text-[10px] font-mono p-2.5 overflow-x-auto break-all whitespace-pre-wrap max-h-24 border border-slate-800">
                      {outboxCiphertext}
                    </pre>
                  )}
                </div>
              )}
            </div>

            {/* Stage 3: VHF Audio Waves TX */}
            <AcousticTxPanel
              compact
              codebookCiphertext={outboxCiphertext}
              liveNoteText={radioMessage}
              onLiveNoteTextChange={setRadioMessage}
              latestConfirmedSummary={latestEntrySummary}
            />
          </div>

          {/* Subtle Secondary Action: Network / Local ED Bridge */}
          <div className="pt-3 border-t border-slate-100 flex items-center justify-between gap-2">
            <span className="text-[11px] text-slate-500">
              Have connectivity or same-device demo?
            </span>
            <button
              id="btn-initiate-patient-handover"
              type="button"
              disabled={!activePatient || isSyncingNetwork}
              onClick={() => void handleSyncViaNetwork()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-[11px] font-semibold text-slate-700 disabled:opacity-50 transition-colors"
            >
              <Wifi className="w-3 h-3 text-teal-600" />
              <span>{isSyncingNetwork ? 'Syncing...' : 'Also Sync via Network'}</span>
            </button>
          </div>
        </div>

        {/* Card 2: Standalone Encrypted Offline QR */}
        <div className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 shadow-xs flex flex-col justify-between gap-4">
          <div className="space-y-3.5">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-slate-100 border border-slate-200 text-slate-700 flex items-center justify-center shrink-0">
                  <QrCode className="w-4 h-4" />
                </div>
                <div>
                  <h4 className="text-sm font-bold text-slate-900">
                    Encrypted Offline QR
                  </h4>
                  <p className="text-[11px] text-slate-500">
                    Standalone Zero-Network Failsafe
                  </p>
                </div>
              </div>
              <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 border border-slate-200">
                {isGeneratingQR
                  ? 'Updating...'
                  : qrState
                    ? 'Ready'
                    : channelState?.qrStatus || 'Standby'}
              </span>
            </div>

            {qrState ? (
              <div className="flex flex-col items-center gap-2.5 rounded-xl border border-slate-200 bg-slate-50/70 p-4">
                <img
                  src={qrState.qrResult.qrDataUrl}
                  alt={`Encrypted QR for ${qrState.handover.patientId}`}
                  className="w-40 h-40 object-contain rounded-xl bg-white p-2 border border-slate-200 shadow-xs"
                />
                <div className="flex items-center gap-1.5 text-[11px] text-slate-600 font-medium text-center">
                  <Lock className="w-3.5 h-3.5 text-teal-600 shrink-0" />
                  <span>Encrypted — Only readable by F2R Hospital ED</span>
                </div>
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-slate-200 bg-slate-50/60 p-8 text-center">
                <QrCode className="w-9 h-9 text-slate-300" />
                <p className="text-xs text-slate-500 max-w-xs">
                  Generate a standalone privacy-locked handover QR readable only by the F2R Hospital ED scanner.
                </p>
              </div>
            )}

            {qrError && (
              <p className="text-[11px] font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-2.5 py-1.5">
                {qrError}
              </p>
            )}
          </div>

          <div className="space-y-2">
            <button
              id="btn-generate-standalone-qr"
              type="button"
              disabled={!activePatient || isGeneratingQR}
              onClick={() => void handleGenerateStandaloneQR(false)}
              className="w-full inline-flex items-center justify-center gap-2 h-10 px-4 rounded-xl bg-teal-700 hover:bg-teal-800 text-white text-xs font-bold shadow-xs disabled:opacity-50 transition-colors"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isGeneratingQR ? 'animate-spin' : ''}`} />
              <span>
                {isGeneratingQR
                  ? 'Generating Encrypted QR...'
                  : qrState
                    ? 'Refresh Encrypted QR'
                    : 'Generate Encrypted QR'}
              </span>
            </button>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={!qrState}
                onClick={handleDownloadQR}
                className="flex-1 inline-flex items-center justify-center gap-1.5 h-10 px-3 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 disabled:opacity-45"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Download QR</span>
              </button>
              <button
                type="button"
                disabled={!qrState}
                onClick={() => setShowQrModal(true)}
                className="flex-1 inline-flex items-center justify-center gap-1.5 h-10 px-3 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold disabled:opacity-45"
              >
                <Maximize2 className="w-3.5 h-3.5" />
                <span>Fullscreen QR</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {showQrModal && qrState && (
        <PatientQRModal
          isOpen={true}
          handover={qrState.handover}
          qrResult={qrState.qrResult}
          onClose={() => setShowQrModal(false)}
          onRevoke={handleRevokeQR}
        />
      )}
    </div>
  );
};
