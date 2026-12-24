import React, { useCallback, useEffect, useMemo, useState } from 'react';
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
  Send,
  ShieldCheck,
  Wifi,
  WifiOff,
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
  revokePatientQRToken,
  type GeneratedQRResult,
} from '../lib/qrHandover';
import { peekOutboxPacket, sendTier1Packet } from '../codebook/bridge';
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
  const [isInitiating, setIsInitiating] = useState(false);
  const [qrState, setQrState] = useState<{
    handover: UnifiedClinicalHandoverRecord;
    qrResult: GeneratedQRResult;
  } | null>(null);
  const [showQrModal, setShowQrModal] = useState(false);
  const [dispatchBanner, setDispatchBanner] = useState<string | null>(null);
  const [showTreatmentsDrawer, setShowTreatmentsDrawer] = useState(false);
  const [showCiphertext, setShowCiphertext] = useState(false);
  const [outboxCiphertext, setOutboxCiphertext] = useState<string | null>(() =>
    peekOutboxPacket()
  );

  // Build concise summary of logged treatments for the VHF Radio card
  const defaultRadioSummary = useMemo(() => {
    if (records.length === 0) return '';
    return records
      .map((r) => {
        const name = formatInterventionDisplay(r);
        const dose = r.unit !== 'N/A' ? ` ${r.dose} ${r.unit}` : '';
        const route = r.route && r.route !== 'N/A' ? ` ${r.route}` : '';
        const reason = r.reason ? ` (${r.reason})` : '';
        return `${name}${dose}${route}${reason}`;
      })
      .join('; ');
  }, [records]);

  const [radioMessage, setRadioMessage] = useState<string>('');
  useEffect(() => {
    if (!radioMessage && defaultRadioSummary) {
      setRadioMessage(defaultRadioSummary);
    }
  }, [defaultRadioSummary, radioMessage]);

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
    window.addEventListener('storage', onStorage);
    return () => {
      unsub();
      window.removeEventListener('storage', onStorage);
    };
  }, [refreshChannelStatus]);

  const ensureCodebookPacket = useCallback(async (): Promise<string | null> => {
    const existing = peekOutboxPacket();
    if (existing) {
      setOutboxCiphertext(existing);
      return existing;
    }
    const latest = records[records.length - 1];
    if (!latest) return null;
    try {
      const parsedDose =
        typeof latest.dose === 'number'
          ? latest.dose
          : Number.parseFloat(String(latest.dose ?? ''));
      const givenAtSec = latest.administeredAt
        ? Math.floor(new Date(latest.administeredAt).getTime() / 1000)
        : null;
      const sent = await sendTier1Packet({
        unitId: 'MEDIC-04 · ALS',
        patientId: activePatient?.id || 'P01',
        priority: priority === 'CRITICAL' ? 'CRITICAL' : 'URGENT',
        medName: formatInterventionDisplay(latest),
        doseVal: Number.isFinite(parsedDose) ? parsedDose : null,
        unit: latest.unit && latest.unit !== 'N/A' ? latest.unit : '',
        route: latest.route && latest.route !== 'N/A' ? latest.route : '',
        indication: latest.reason ?? '',
        givenAtSec: Number.isFinite(givenAtSec) ? givenAtSec : null,
      });
      setOutboxCiphertext(sent.base64);
      return sent.base64;
    } catch (err) {
      console.error('Failed to build codebook packet for radio:', err);
      return null;
    }
  }, [records, activePatient, priority]);

  const handleInitiateHandover = async () => {
    if (!activePatient) return;
    if (!activePatient.encounterId || !activePatient.encounterId.trim()) {
      setDispatchBanner('Active encounter ID is missing.');
      return;
    }

    setIsInitiating(true);
    setDispatchBanner(null);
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

      const forceNew = result.channelState.qrStatus === 'STALE';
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

      setDispatchBanner(result.summaryMessage);
      await refreshChannelStatus();
      onHandoverDispatched?.();
    } catch (err) {
      setDispatchBanner(
        err instanceof Error ? err.message : 'Unable to send patient handover.'
      );
    } finally {
      setIsInitiating(false);
    }
  };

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
  const packetBytes = outboxCiphertext ? outboxCiphertext.length : 0;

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
              Sent to ED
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

      {/* Expandable Logged Treatments Quick Drawer (Replaces giant empty Run-Sheet card) */}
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

      {dispatchBanner && (
        <div
          id="three-channel-dispatch-banner"
          className="rounded-xl bg-teal-50 border border-teal-200 px-3.5 py-2.5 text-xs font-medium text-teal-900 flex items-center gap-2"
        >
          <CheckCircle2 className="w-4 h-4 text-teal-600 shrink-0" />
          <span>{dispatchBanner}</span>
        </div>
      )}

      <DeviceAuthorizationNotice theme="light" />

      {/* 3 Clear, Distinct Handover Channel Cards */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-stretch">
        {/* Card 1: Encrypted Network Sync (Clinical Codebook) */}
        <div className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 shadow-xs flex flex-col justify-between gap-4">
          <div className="space-y-3">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-teal-50 border border-teal-200 text-teal-700 flex items-center justify-center shrink-0">
                  <ShieldCheck className="w-4 h-4" />
                </div>
                <div>
                  <h4 className="text-sm font-bold text-slate-900">
                    Encrypted Network Sync
                  </h4>
                  <p className="text-[11px] text-slate-500">
                    Clinical Codebook
                  </p>
                </div>
              </div>
              <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 whitespace-nowrap">
                {internetItem?.status === 'DELIVERED' ? 'Sent' : 'Ready'}
              </span>
            </div>

            <div className="rounded-xl bg-slate-50 border border-slate-200/80 p-3 space-y-1.5 text-xs">
              <div className="flex items-center gap-1.5 font-semibold text-slate-800">
                <Lock className="w-3.5 h-3.5 text-teal-600" />
                <span>AES-256 Encrypted · Codebook Compressed</span>
              </div>
              <p className="text-[11px] text-slate-500">
                {outboxCiphertext
                  ? `Sealed payload ready: ${packetBytes} bytes`
                  : 'Log an entry or click Send Handover to seal the encrypted payload.'}
              </p>
            </div>

            {outboxCiphertext && (
              <div className="space-y-1.5">
                <button
                  type="button"
                  onClick={() => setShowCiphertext((v) => !v)}
                  className="inline-flex items-center gap-1 text-[11px] font-semibold text-teal-700 hover:text-teal-900"
                >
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

          <button
            id="btn-initiate-patient-handover"
            type="button"
            disabled={!activePatient || isInitiating}
            onClick={() => void handleInitiateHandover()}
            className="w-full inline-flex items-center justify-center gap-2 h-10 px-4 rounded-xl bg-[#0F766E] hover:bg-[#0D625C] text-white text-xs font-bold shadow-xs disabled:opacity-50 transition-colors"
          >
            <Send className="w-3.5 h-3.5" />
            <span>{isInitiating ? 'Encrypting & Sending...' : 'Send & Generate QR'}</span>
          </button>
        </div>

        {/* Card 2: VHF Radio Transfer (Offline Audio Waves) */}
        <div className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 shadow-xs flex flex-col gap-3">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-cyan-50 border border-cyan-200 text-cyan-700 flex items-center justify-center shrink-0">
                <Radio className="w-4 h-4" />
              </div>
              <div>
                <h4 className="text-sm font-bold text-slate-900">
                  VHF Radio Transfer
                </h4>
                <p className="text-[11px] text-slate-500">
                  Offline Audio Waves
                </p>
              </div>
            </div>
            <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-cyan-50 text-cyan-800 border border-cyan-200">
              TX Ready
            </span>
          </div>

          <AcousticTxPanel
            compact
            liveNoteText={radioMessage}
            onLiveNoteTextChange={setRadioMessage}
            latestConfirmedSummary={defaultRadioSummary}
            codebookPacket={outboxCiphertext}
            onEnsureCodebookPacket={records.length > 0 ? ensureCodebookPacket : undefined}
          />
        </div>

        {/* Card 3: Encrypted Offline QR (Zero-Network Failsafe) */}
        <div className="bg-white border border-slate-200 rounded-2xl p-4 sm:p-5 shadow-xs flex flex-col justify-between gap-4">
          <div className="space-y-3">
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
                    Zero-Network Failsafe
                  </p>
                </div>
              </div>
              <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 border border-slate-200">
                {qrState ? 'Ready' : channelState?.qrStatus || 'Standby'}
              </span>
            </div>

            {qrState ? (
              <div className="flex flex-col items-center gap-2 rounded-xl border border-slate-200 bg-slate-50/70 p-3">
                <img
                  src={qrState.qrResult.qrDataUrl}
                  alt={`Encrypted QR for ${qrState.handover.patientId}`}
                  className="w-32 h-32 object-contain rounded-lg bg-white p-1.5 border border-slate-200"
                />
                <div className="flex items-center gap-1 text-[11px] text-slate-600 font-medium text-center">
                  <Lock className="w-3 h-3 text-teal-600 shrink-0" />
                  <span>Encrypted — Only readable by F2R Hospital ED</span>
                </div>
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-slate-200 bg-slate-50/60 p-6 text-center">
                <QrCode className="w-8 h-8 text-slate-300" />
                <p className="text-[11px] text-slate-500">
                  Click <strong>Send &amp; Generate QR</strong> in Card 1 to create an encrypted offline handover QR.
                </p>
              </div>
            )}
          </div>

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
