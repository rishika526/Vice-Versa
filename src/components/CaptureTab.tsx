import React, { useState, useEffect } from 'react';
import {
  Mic,
  MicOff,
  CheckCircle2,
  Clock,
  Sparkles,
  ArrowRight,
  AlertCircle,
  Radio,
  ExternalLink,
  Ambulance,
  ClipboardList,
} from 'lucide-react';
import { extractMedicationNER, initNERPipeline } from '../lib/ner';
import { PROCEDURE_LEXICON } from '../lib/extract';
import type {
  ExtractedNERResult,
  ConfirmedRecord,
  MedRoute,
  MedReason,
  MedUnit,
  PatientEncounter,
} from '../lib/types';
import { checkSafety } from '../lib/safety';
import { calculateRecordHash } from '../lib/chain';
import { saveRecord, getNextPreviousHash, getEntriesByPatient, getAllRecords } from '../lib/db';
import { computeDeterministicEventId, nextHLCTimestamp } from '../lib/hlc';
import { formatTimeHHMM, buildFHIRMedicationAdministration } from '../lib/fhir';
import {
  preloadWhisper,
  unsubscribeWhisperProgress,
  startRecording,
  stopAndTranscribe,
  cancelRecording,
  isWhisperReady,
} from '../lib/whisperStt';
import { DraftClinicalNoteCard } from './DraftClinicalNoteCard';

const QUICK_TEMPLATES = [
  {
    title: 'CPR',
    tone: 'cyan' as const,
    text: 'Started CPR and chest compressions immediately',
  },
  {
    title: 'Midazolam 2mg IV',
    tone: 'teal' as const,
    text: 'Gave two milligrams midazolam IV push just now for active seizure',
  },
  {
    title: 'Aspirin Oral',
    tone: 'teal' as const,
    text: 'Gave 324 mg aspirin oral just now for chest pain',
  },
  {
    title: 'Epi Anaphylaxis',
    tone: 'amber' as const,
    text: 'Gave 0.5 milligrams epinephrine for anaphylaxis',
  },
  {
    title: 'Tourniquet',
    tone: 'cyan' as const,
    text: 'Applied tourniquet to right leg for trauma bleeding',
  },
  {
    title: 'Oxygen 15 L/min',
    tone: 'teal' as const,
    text: 'Administered 15 L/min oxygen via non-rebreather mask for breathing difficulty',
  },
];

interface CaptureTabProps {
  activePatient?: PatientEncounter | null;
  onRecordSealed: (record: ConfirmedRecord) => void;
  onNavigateToHospital?: () => void;
  onNavigateToRunSheet?: () => void;
  recordCount?: number;
}

export const CaptureTab: React.FC<CaptureTabProps> = ({
  activePatient,
  onRecordSealed,
  onNavigateToHospital,
  onNavigateToRunSheet,
  recordCount = 0,
}) => {
  const [inputText, setInputText] = useState('');
  const [isListening, setIsListening] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [whisperProgress, setWhisperProgress] = useState<number | null>(null);
  const [whisperReady, setWhisperReady] = useState(() => isWhisperReady());
  const [speechError, setSpeechError] = useState<string | null>(null);
  const [isProcessingAI, setIsProcessingAI] = useState(false);
  const [clockNow, setClockNow] = useState(() => new Date());

  // Extracted draft record state
  const [extracted, setExtracted] = useState<ExtractedNERResult | null>(null);

  // Unified draft fields
  const [selectedTreatment, setSelectedTreatment] = useState<string>('');
  const [selectedDose, setSelectedDose] = useState<string>('');
  const [selectedUnit, setSelectedUnit] = useState<MedUnit | null>(null);
  const [selectedRoute, setSelectedRoute] = useState<MedRoute | null>(null);
  const [selectedReason, setSelectedReason] = useState<MedReason | null>(null);
  const [administeredTime, setAdministeredTime] = useState<string>('');
  const [additionalDetails, setAdditionalDetails] = useState<string>('');

  // Safety & override
  const [safetyWarnings, setSafetyWarnings] = useState<string[]>([]);
  const [safetyAcknowledged, setSafetyAcknowledged] = useState(false);

  // Sealing state
  const [isSealing, setIsSealing] = useState(false);
  const [sealedSuccess, setSealedSuccess] = useState<ConfirmedRecord | null>(null);

  // Live incident clock tick
  useEffect(() => {
    const t = setInterval(() => setClockNow(new Date()), 15000);
    return () => clearInterval(t);
  }, []);

  // Warm up NLP extraction silently without surfacing model telemetry in UI
  useEffect(() => {
    initNERPipeline().catch(() => undefined);
  }, []);

  // Quietly preload and cache offline Whisper ONNX model on mount
  useEffect(() => {
    const handleProgress = (pct: number) => {
      if (pct >= 100) {
        setWhisperProgress(null);
        setWhisperReady(true);
      } else {
        setWhisperReady(false);
        setWhisperProgress(pct);
      }
    };

    preloadWhisper(handleProgress)
      .then(() => {
        setWhisperProgress(null);
        setWhisperReady(true);
      })
      .catch((err) => {
        console.warn('Whisper background preload note:', err);
        setWhisperProgress(null);
      });

    return () => {
      unsubscribeWhisperProgress(handleProgress);
      cancelRecording();
    };
  }, []);

  const toggleListening = async () => {
    if (isTranscribing) return;

    if (!isListening) {
      // Trigger preload quietly if download hasn't finished yet
      if (!whisperReady) {
        preloadWhisper((pct) => {
          if (pct >= 100) {
            setWhisperProgress(null);
            setWhisperReady(true);
          } else {
            setWhisperProgress(pct);
          }
        }).catch(() => undefined);
      }

      setSpeechError(null);
      try {
        await startRecording();
        setIsListening(true);
      } catch (err) {
        console.warn('Start microphone error:', err);
        setIsListening(false);
        const message =
          err instanceof Error && err.message
            ? err.message
            : "Voice isn't available right now, type your note instead";
        setSpeechError(message);
      }
    } else {
      setIsListening(false);
      setIsTranscribing(true);
      setSpeechError(null);

      try {
        const { text, latencyMs, durationSec } = await stopAndTranscribe();
        console.info('[F2R Whisper STT]', {
          latencyMs,
          durationSec,
          transcript: text,
        });

        if (text) {
          setInputText(text);
        } else {
          setSpeechError('No audio detected — check microphone input');
        }
      } catch (err) {
        console.warn('Whisper transcription error:', err);
        const message =
          err instanceof Error && err.message
            ? err.message
            : "Voice isn't available right now, type your note instead";
        setSpeechError(message);
      } finally {
        setIsTranscribing(false);
      }
    }
  };

  // Process typed or dictated note through In-Browser Edge AI NER
  const handleProcessNote = async (textToProcess?: string) => {
    const text = (textToProcess !== undefined ? textToProcess : inputText).trim();
    if (!text) return;

    if (isListening) {
      cancelRecording();
      setIsListening(false);
    }

    setIsProcessingAI(true);
    try {
      const result = await extractMedicationNER(text, new Date());
      setExtracted(result);
      setSealedSuccess(null);

      // Populate unified draft fields cleanly
      setSelectedTreatment(result.drug || result.procedureName || text);
      setSelectedDose(result.dose !== null ? String(result.dose) : '');
      setSelectedUnit(result.unit);
      setSelectedRoute(result.route);
      setSelectedReason(result.reason);
      setAdministeredTime(result.administeredAt);
      setAdditionalDetails('');
      setSafetyAcknowledged(false);

      // Run safety checks scoped to current patient if treatment, dose, and unit are present
      if (result.drug && result.dose !== null && result.unit) {
        const records = activePatient?.id
          ? await getEntriesByPatient(activePatient.id)
          : await getAllRecords();
        const check = checkSafety(
          result.drug,
          result.dose,
          result.unit,
          records,
          new Date(result.administeredAt)
        );
        setSafetyWarnings(check.warnings);
      } else {
        setSafetyWarnings([]);
      }
    } catch (err) {
      console.error('Error in edge NER extraction:', err);
    } finally {
      setIsProcessingAI(false);
    }
  };

  // Re-check safety whenever treatment, dose, or unit changes
  useEffect(() => {
    const trimmed = selectedTreatment.trim();
    if (!trimmed || !selectedDose || !selectedUnit) {
      setSafetyWarnings([]);
      return;
    }

    const numDose = parseFloat(selectedDose);
    if (isNaN(numDose) || numDose <= 0) {
      setSafetyWarnings([]);
      return;
    }

    let isMounted = true;
    const loader = activePatient?.id
      ? getEntriesByPatient(activePatient.id)
      : getAllRecords();
    loader.then((records) => {
      if (!isMounted) return;
      const adminDate = administeredTime ? new Date(administeredTime) : new Date();
      const check = checkSafety(trimmed, numDose, selectedUnit, records, adminDate);
      setSafetyWarnings(check.warnings);
    });

    return () => {
      isMounted = false;
    };
  }, [selectedTreatment, selectedDose, selectedUnit, administeredTime, activePatient?.id]);

  // CLOSED-LOOP VALIDATION: CONFIRM UNIFIED CLINICAL ENTRY
  const handleConfirmEntry = async () => {
    const treatment = selectedTreatment.trim();
    if (!treatment) return;

    const numDose = parseFloat(selectedDose);
    const hasNumericDose = !isNaN(numDose) && numDose > 0;
    const isProcLexicon = PROCEDURE_LEXICON.some(
      (p) =>
        p.canonical.toLowerCase() === treatment.toLowerCase() ||
        p.aliases.some((alias) => treatment.toLowerCase().includes(alias))
    );

    const isProc = Boolean(
      !hasNumericDose && (isProcLexicon || (extracted?.isProcedure && !extracted?.drug))
    );

    const finalUnit: MedUnit = hasNumericDose ? (selectedUnit || 'mg') : 'N/A';
    const finalRoute: MedRoute = selectedRoute?.trim() ? selectedRoute.trim() : 'N/A';
    const finalDose: number = hasNumericDose ? numDose : isProc ? 1 : 0;
    const finalReason: MedReason = selectedReason?.trim() || (isProc ? 'cardiac arrest' : 'other medical');
    const trimmedDetails = additionalDetails.trim();

    setIsSealing(true);
    try {
      const patientId = activePatient?.id || 'PAT-001';
      const encounterId = activePatient?.encounterId || patientId;
      const patientLabel = activePatient?.label || 'Patient 1';
      const unitInfo = activePatient?.unitInfo || 'MEDIC-04 · ALS Rescue';

      const prevHash = await getNextPreviousHash(patientId);
      const now = new Date();
      const timestamp = now.getTime();
      const hlcTimestamp = nextHLCTimestamp(timestamp);
      const recordId = `rec-${timestamp}-${Math.random().toString(36).substring(2, 7)}`;
      const finalAdminAt = administeredTime || now.toISOString();
      const routeText = finalRoute !== 'N/A' ? ` via ${finalRoute}` : '';
      const doseText = finalUnit !== 'N/A' ? ` ${finalDose} ${finalUnit}` : '';
      const noteText =
        (extracted?.rawText || inputText || '').trim() ||
        (isProc ? `Performed ${treatment}` : `Administered${doseText} ${treatment}${routeText}`);

      const eventId = await computeDeterministicEventId({
        hlcTimestamp,
        patientId,
        intervention: treatment,
        dose: finalDose,
        unit: finalUnit,
        route: finalRoute,
        reason: finalReason,
        administeredAt: finalAdminAt,
        rawText: noteText,
      });

      const baseRecord = {
        id: recordId,
        eventId,
        hlcTimestamp,
        patientId,
        encounterId,
        patientLabel,
        unitInfo,
        intervention: treatment,
        drug: treatment,
        dose: finalDose,
        unit: finalUnit,
        route: finalRoute,
        reason: finalReason,
        isProcedure: isProc,
        procedureName: isProc ? treatment : null,
        additionalDetails: trimmedDetails || undefined,
        administeredAt: finalAdminAt,
        capturedAt: extracted ? extracted.capturedAt : now.toISOString(),
        rawText: noteText,
        previousHash: prevHash,
      };

      const hash = await calculateRecordHash(baseRecord);

      // Generate HL7 FHIR R4 MedicationAdministration or Procedure with HLC + eventId
      const fhirResource = buildFHIRMedicationAdministration({
        ...baseRecord,
        hash,
        timestamp,
        safetyWarnings,
        safetyAcknowledged,
        syncStatus: 'PENDING',
        edReconciled: false,
        isReconciled: false,
      });

      const sealedRecord: ConfirmedRecord = {
        ...baseRecord,
        hash,
        timestamp,
        safetyWarnings,
        safetyAcknowledged,
        fhirResource,
        syncStatus: 'PENDING',
        edReconciled: false,
        isReconciled: false,
      };

      // Saves to Dexie IndexedDB and triggers real-time broadcast to Hospital ED View
      const persistedRecord = await saveRecord(sealedRecord);
      onRecordSealed(persistedRecord);

      // Show verified success card
      setSealedSuccess(persistedRecord);
      setExtracted(null);
      setInputText('');
    } catch (err) {
      console.error('Failed to confirm treatment entry:', err);
      alert('Unable to save treatment entry. Please try again.');
    } finally {
      setIsSealing(false);
    }
  };

  const handleStartNextRecord = () => {
    setSealedSuccess(null);
    setExtracted(null);
    setInputText('');
    setSelectedTreatment('');
    setSelectedDose('');
    setSelectedUnit(null);
    setSelectedRoute(null);
    setSelectedReason(null);
    setAdditionalDetails('');
    setSafetyWarnings([]);
    setSafetyAcknowledged(false);
  };

  return (
    <div className="space-y-4 pb-28 md:pb-8">
      {/* ACTIVE EMS DISPATCH CONTEXT BAR (Authentic Healthcare Product Header) */}
      <div className="clinical-card rounded-2xl px-4 py-2.5 flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-8 h-8 sm:w-9 sm:h-9 rounded-xl bg-gradient-to-br from-teal-600 to-cyan-700 text-white flex items-center justify-center shadow-sm flex-shrink-0">
            <Ambulance className="w-4 h-4" />
          </div>
          <div className="min-w-0 flex flex-col sm:flex-row sm:items-center sm:gap-3">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-display text-sm font-bold text-slate-900 tracking-tight truncate">
                {activePatient?.label || 'Patient 1'} · MEDIC-04
              </span>
              <span className="inline-flex items-center gap-1 text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                En Route
              </span>
            </div>
            <p className="text-[11px] text-slate-500 tabular-nums truncate">
              Shift Clock: {clockNow.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · ALS Prehospital Care
            </p>
          </div>
        </div>

        {onNavigateToRunSheet && (
          <button
            type="button"
            onClick={onNavigateToRunSheet}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-teal-50 text-slate-700 hover:text-teal-800 border border-slate-200/80 text-xs font-bold tabular-nums transition-all active:scale-95 flex-shrink-0 min-h-[36px]"
          >
            <ClipboardList className="w-3.5 h-3.5 text-teal-600" />
            <span>{recordCount} Logged</span>
          </button>
        )}
      </div>

      {/* CONFIRMATION BANNER */}
      {sealedSuccess && (
        <div className="clinical-card rounded-3xl overflow-hidden border-emerald-200 bg-gradient-to-br from-emerald-50/90 via-white to-teal-50/70 animate-in fade-in slide-in-from-top-3 duration-300 relative">
          <div className="h-1 w-full bg-gradient-to-r from-emerald-500 via-teal-500 to-cyan-500" />
          <div className="p-4 sm:p-6 flex items-start gap-3.5 sm:gap-4">
            <div className="w-10 h-10 sm:w-11 sm:h-11 rounded-2xl bg-gradient-to-br from-emerald-500 to-teal-600 text-white flex items-center justify-center flex-shrink-0 shadow-md shadow-emerald-600/20">
              <CheckCircle2 className="w-5 h-5 sm:w-6 sm:h-6" />
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 mb-1 flex-wrap">
                <h3 className="font-display text-base sm:text-lg font-bold text-slate-900">
                  {sealedSuccess.isProcedure ? 'Clinical Procedure Signed' : 'Medication Signed & Logged'}
                </h3>
                <span className="bg-emerald-100 text-emerald-900 border border-emerald-200 text-[11px] font-bold px-2.5 py-0.5 rounded-full">
                  Sent to Receiving ED
                </span>
              </div>
              <p className="text-slate-600 text-xs sm:text-sm mb-3.5 leading-relaxed">
                Added to the patient run-sheet and delivered to Emergency Department Trauma Bay 1.
              </p>

              <div className="bg-white/95 border border-slate-200/90 rounded-2xl p-3.5 mb-4 text-slate-800 text-xs shadow-sm space-y-1">
                <div className="font-bold text-slate-900 flex items-center gap-2 flex-wrap">
                  <span className="inline-flex items-center gap-1 bg-teal-50 text-teal-800 border border-teal-200 px-2 py-0.5 rounded-md font-mono tabular-nums">
                    <Clock className="w-3 h-3 text-teal-600" />
                    {formatTimeHHMM(sealedSuccess.administeredAt)}
                  </span>
                  <span className="font-display text-sm">
                    {sealedSuccess.isProcedure
                      ? `Procedure: ${sealedSuccess.procedureName || sealedSuccess.drug}`
                      : `${sealedSuccess.drug}${sealedSuccess.unit !== 'N/A' ? ` ${sealedSuccess.dose} ${sealedSuccess.unit}` : ''}${sealedSuccess.route !== 'N/A' ? ` · ${sealedSuccess.route}` : ''}`}
                  </span>
                </div>
                <div className="text-slate-600 text-xs pt-0.5 space-y-0.5">
                  <div>
                    Indication: <strong className="text-slate-900 capitalize">{sealedSuccess.reason}</strong>
                  </div>
                  {sealedSuccess.additionalDetails && (
                    <div>
                      Other Details:{' '}
                      <span className="text-slate-800 font-medium">{sealedSuccess.additionalDetails}</span>
                    </div>
                  )}
                </div>
              </div>

              <div className="flex flex-col sm:flex-row flex-wrap items-stretch sm:items-center gap-2">
                <button
                  id="btn-log-another"
                  onClick={handleStartNextRecord}
                  className="inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-teal-600 hover:bg-teal-700 text-white font-semibold rounded-xl text-xs sm:text-sm transition-all shadow-sm shadow-teal-700/20 active:scale-95 min-h-[44px]"
                >
                  <Sparkles className="w-4 h-4" />
                  <span>Log Next Entry</span>
                </button>

                {onNavigateToHospital && (
                  <button
                    onClick={onNavigateToHospital}
                    className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 bg-slate-900 hover:bg-slate-800 text-teal-300 font-semibold rounded-xl text-xs sm:text-sm transition-all shadow-sm active:scale-95 border border-slate-800 min-h-[44px]"
                  >
                    <Radio className="w-4 h-4 text-teal-400" />
                    <span>Open ED Receiving View</span>
                    <ExternalLink className="w-3.5 h-3.5" />
                  </button>
                )}

                {onNavigateToRunSheet && (
                  <button
                    onClick={onNavigateToRunSheet}
                    className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 bg-white hover:bg-slate-50 text-slate-700 font-semibold rounded-xl text-xs sm:text-sm transition-all border border-slate-200 shadow-sm min-h-[44px]"
                  >
                    <span>View Run-Sheet</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* FULL-WIDTH CLINICAL WORKSPACE GRID */}
      <div className={extracted ? 'grid grid-cols-1 lg:grid-cols-12 gap-4 sm:gap-5 items-start' : 'w-full'}>
        {/* HERO VOICE & CLINICAL NOTE STUDIO */}
        <section
          className={`clinical-card rounded-3xl overflow-hidden ${
            extracted ? 'lg:col-span-5 lg:sticky lg:top-20' : 'w-full'
          }`}
        >
          <div className="h-1 w-full bg-gradient-to-r from-teal-500 via-cyan-500 to-sky-500" />

          {/* Clean Studio Header */}
          <div className="px-4 sm:px-6 py-3 border-b border-slate-100 bg-slate-50/50 flex items-center justify-between gap-2">
            <h2 className="font-display text-base sm:text-lg font-bold text-slate-900 tracking-tight">
              Record Clinical Entry
            </h2>
            <span
              className={`text-[11px] font-semibold px-2.5 py-1 rounded-full border inline-flex items-center gap-1.5 ${
                isListening
                  ? 'bg-rose-50 text-rose-700 border-rose-200'
                  : isTranscribing
                  ? 'bg-sky-50 text-sky-700 border-sky-200'
                  : 'bg-white text-slate-600 border-slate-200/80'
              }`}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  isListening
                    ? 'bg-rose-500 animate-ping'
                    : isTranscribing
                    ? 'bg-sky-500 animate-pulse'
                    : 'bg-emerald-500'
                }`}
              />
              {isListening ? 'Recording' : isTranscribing ? 'Transcribing...' : 'Voice Ready'}
            </span>
          </div>

          <div className="p-4 sm:p-5">
            <div
              className={`flex items-stretch gap-4 ${
                extracted ? 'flex-col sm:flex-row lg:flex-col' : 'flex-col md:flex-row sm:gap-5'
              }`}
            >
              {/* Compact Orbital Voice Capture Pad */}
              <div
                className={`${
                  extracted ? 'sm:w-44 lg:w-full lg:flex-row lg:justify-between' : 'md:w-44 md:flex-col md:justify-center'
                } flex flex-row items-center justify-between gap-3 py-3 px-4 rounded-2xl border transition-all duration-300 flex-shrink-0 ${
                  isListening
                    ? 'bg-rose-50/70 border-rose-200 shadow-inner'
                    : 'bg-slate-50/80 border-slate-200/80'
                }`}
              >
                <div className={`flex items-center gap-3 ${extracted ? 'sm:flex-col lg:flex-row' : 'md:flex-col'}`}>
                  <div className="relative flex items-center justify-center">
                    {isListening && (
                      <>
                        <div className="absolute w-24 h-24 rounded-full border border-rose-400/30 animate-ping pointer-events-none" />
                        <div className="absolute w-20 h-20 rounded-full bg-rose-500/20 animate-mic-pulse pointer-events-none" />
                      </>
                    )}
                    <button
                      id="mic-button"
                      onClick={toggleListening}
                      disabled={isTranscribing}
                      aria-label={
                        isListening
                          ? 'Stop recording voice note'
                          : isTranscribing
                          ? 'Processing voice note'
                          : 'Start recording voice note'
                      }
                      className={`relative ${
                        extracted ? 'w-14 h-14 sm:w-16 sm:h-16' : 'w-16 h-16 sm:w-20 sm:h-20'
                      } rounded-full flex flex-col items-center justify-center transition-all duration-200 shadow-lg active:scale-95 ${
                        isListening
                          ? 'bg-gradient-to-tr from-rose-600 to-red-500 text-white shadow-rose-600/30 ring-4 ring-rose-200/80'
                          : isTranscribing
                          ? 'bg-teal-700 text-white shadow-teal-700/20 opacity-85 cursor-wait'
                          : 'bg-gradient-to-tr from-teal-700 via-teal-600 to-cyan-500 text-white hover:brightness-105 shadow-teal-700/30 ring-4 ring-teal-500/10'
                      }`}
                    >
                      {isListening ? <MicOff className="w-6 h-6" /> : <Mic className="w-6 h-6" />}
                    </button>
                  </div>

                  <div className={`text-left ${extracted ? 'sm:text-center lg:text-left' : 'md:text-center'} space-y-0.5`}>
                    <span className="text-xs font-semibold text-slate-700 block leading-snug">
                      {isListening ? (
                        <span className="text-rose-700 font-bold">Listening... Tap to stop</span>
                      ) : isTranscribing ? (
                        <span className="text-teal-700 font-semibold">Transcribing locally...</span>
                      ) : whisperProgress !== null && !whisperReady ? (
                        <span className="text-teal-700">Initializing voice ({whisperProgress}%)...</span>
                      ) : (
                        'Tap to Speak'
                      )}
                    </span>
                  </div>
                </div>

                {isListening && (
                  <div className="flex items-center justify-center gap-1 h-4" aria-hidden="true">
                    <span className="w-1 h-3 rounded-full bg-rose-500 wave-bar" style={{ animationDelay: '0ms' }} />
                    <span className="w-1 h-4 rounded-full bg-rose-500 wave-bar" style={{ animationDelay: '100ms' }} />
                    <span className="w-1 h-4 rounded-full bg-rose-500 wave-bar" style={{ animationDelay: '200ms' }} />
                    <span className="w-1 h-5 rounded-full bg-rose-600 wave-bar" style={{ animationDelay: '80ms' }} />
                    <span className="w-1 h-4 rounded-full bg-rose-500 wave-bar" style={{ animationDelay: '240ms' }} />
                  </div>
                )}
              </div>

              {/* Clinical Dictation & Manual Text Surface */}
              <div className="flex-1 flex flex-col justify-between space-y-2.5">
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label
                      htmlFor="scene-note-input"
                      className="text-xs font-bold text-slate-600 uppercase tracking-wider"
                    >
                      Treatment Note (Voice or Text)
                    </label>
                    {inputText.length > 0 && (
                      <button
                        onClick={() => setInputText('')}
                        className="text-[11px] font-semibold text-slate-500 hover:text-slate-800 bg-slate-100 hover:bg-slate-200/80 px-2.5 py-0.5 rounded-full transition-colors"
                      >
                        Clear
                      </button>
                    )}
                  </div>
                  <textarea
                    id="scene-note-input"
                    rows={extracted ? 3 : 3}
                    value={inputText}
                    onChange={(e) => setInputText(e.target.value)}
                    placeholder='Speak or type e.g. "Gave 2 mg midazolam IV push just now for seizure"'
                    className="w-full text-slate-900 bg-slate-50/75 border border-slate-200 rounded-2xl p-3 sm:p-3.5 text-base sm:text-sm leading-relaxed focus:bg-white focus:outline-none focus:ring-4 focus:ring-teal-500/15 focus:border-teal-500 transition-all placeholder:text-slate-400 font-medium select-text resize-y"
                  />
                </div>

                {speechError && (
                  <div className="flex items-center gap-2 p-2.5 rounded-xl bg-amber-50/90 border border-amber-200 border-l-4 border-l-amber-500 text-amber-950 text-xs font-medium">
                    <AlertCircle className="w-4 h-4 text-amber-600 flex-shrink-0" />
                    <span>{speechError}</span>
                  </div>
                )}

                <div className="flex items-center justify-end">
                  <button
                    id="btn-process-note"
                    onClick={() => handleProcessNote()}
                    disabled={!inputText.trim() || isProcessingAI}
                    className={`inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl text-sm font-bold transition-all duration-200 w-full sm:w-auto min-h-[42px] ${
                      inputText.trim() && !isProcessingAI
                        ? 'bg-gradient-to-r from-teal-600 to-teal-700 hover:from-teal-500 hover:to-teal-600 text-white shadow-md shadow-teal-700/20 active:scale-[0.98]'
                        : 'bg-slate-100 text-slate-400 border border-slate-200/80 cursor-not-allowed'
                    }`}
                  >
                    <span>{isProcessingAI ? 'Preparing Review...' : 'Review Entry'}</span>
                    <ArrowRight className="w-4 h-4" />
                  </button>
                </div>
              </div>
            </div>

            {/* SLIM SINGLE-ROW QUICK PRESET CHIPS */}
            <div className="mt-3.5 pt-3 border-t border-slate-200/70">
              <div className="flex items-center justify-between gap-2 mb-2">
                <span className="flex items-center gap-1.5 text-[10px] font-bold text-slate-500 uppercase tracking-wider">
                  <Sparkles className="w-3 h-3 text-teal-600" />
                  <span>Quick Examples</span>
                </span>
                <span className="text-[10px] text-slate-400 sm:hidden">Swipe →</span>
              </div>

              <div className="flex gap-1.5 overflow-x-auto no-scrollbar pb-0.5 flex-nowrap sm:flex-wrap">
                {QUICK_TEMPLATES.map((ex, index) => {
                  const dotColor =
                    ex.tone === 'cyan'
                      ? 'bg-cyan-500'
                      : ex.tone === 'teal'
                      ? 'bg-emerald-500'
                      : 'bg-amber-500';
                  return (
                    <button
                      key={index}
                      id={`example-chip-${index}`}
                      onClick={() => {
                        setInputText(ex.text);
                        handleProcessNote(ex.text);
                      }}
                      className="flex-shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-slate-50 hover:bg-teal-50 border border-slate-200/90 hover:border-teal-300 text-xs font-semibold text-slate-700 hover:text-teal-900 transition-all active:scale-95 min-h-[34px]"
                    >
                      <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${dotColor}`} />
                      <span>{ex.title}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </section>

        {/* CLOSED-LOOP VALIDATION SHEET */}
        {extracted && (
          <div className="lg:col-span-7 min-w-0">
            <DraftClinicalNoteCard
              extracted={extracted}
              selectedTreatment={selectedTreatment}
              selectedDose={selectedDose}
              selectedUnit={selectedUnit}
              selectedRoute={selectedRoute}
              selectedReason={selectedReason}
              administeredTime={administeredTime}
              additionalDetails={additionalDetails}
              safetyWarnings={safetyWarnings}
              safetyAcknowledged={safetyAcknowledged}
              isSealing={isSealing}
              onChangeTreatment={setSelectedTreatment}
              onSelectDose={setSelectedDose}
              onSelectUnit={setSelectedUnit}
              onSelectRoute={setSelectedRoute}
              onSelectReason={setSelectedReason}
              onSetAdministeredTime={setAdministeredTime}
              onChangeAdditionalDetails={setAdditionalDetails}
              onToggleSafetyAcknowledge={setSafetyAcknowledged}
              onConfirmEntry={handleConfirmEntry}
            />
          </div>
        )}
      </div>
    </div>
  );
};
