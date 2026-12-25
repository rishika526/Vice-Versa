import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Mic,
  MicOff,
  CheckCircle2,
  Clock,
  Sparkles,
  ArrowRight,
  AlertCircle,
  Ambulance,
  ClipboardList,
  UserRoundCheck,
  User,
  HeartPulse,
  ChevronDown,
  ChevronUp,
  Plus,
  QrCode,
} from 'lucide-react';
import {
  extractMedicationNER,
  initNERPipeline,
  retokenizeTreatmentForDisplay,
} from '../lib/ner';
import { PROCEDURE_LEXICON } from '../lib/extract';
import type {
  ExtractedNERResult,
  ConfirmedRecord,
  MedRoute,
  MedReason,
  MedUnit,
  PatientClinicalProfile,
  PatientEncounter,
  UnifiedClinicalHandoverRecord,
  UnassignedQuantity,
  VitalSignObservation,
} from '../lib/types';
import { checkSafety, type SiblingDraftRecordRef } from '../lib/safety';
import { stripVerifiedNonSpeechTags } from '../lib/transcriptSanitizer';
import { calculateRecordHash } from '../lib/chain';
import {
  saveBatchRecordsAndHandover,
  getLatestRecord,
  getNextPreviousHash,
  getEntriesByPatient,
  getAllRecords,
  getPatientClinicalProfile,
  savePatientClinicalProfile,
  addVitalSignObservation,
  generateUnifiedClinicalHandover,
} from '../lib/db';
import {
  DEFAULT_HOSPITAL_NAME,
  DEFAULT_PARAMEDIC_ACTOR,
  generateParamedicPatientQRToken,
  revokePatientQRToken,
  type GeneratedQRResult,
} from '../lib/qrHandover';
import { markQrGeneratedForEncounter } from '../lib/handoverManager';
import { computeDeterministicEventId, nextHLCTimestamp } from '../lib/hlc';
import { formatTimeHHMM, formatInterventionDisplay, buildFHIRMedicationAdministration } from '../lib/fhir';
import {
  getMedAsrSnapshot,
  getActiveRecordingDeviceLabel,
  getActiveRecordingRmsLevel,
  inspectMedAsrReadiness,
  prepareMedAsr,
  subscribeMedAsrState,
  startRecording,
  stopAndTranscribe,
  cancelRecording,
  type MedAsrReadinessSnapshot,
} from '../lib/medasrStt';
import {
  disableHandsFreeWake,
  enableHandsFreeWake,
  getKwsSnapshot,
  inspectKwsReadiness,
  pauseKwsForManualRecording,
  pauseKwsForReadback,
  resumeKwsAfterRecording,
  setKwsCommandHandler,
  setKwsCommandUnrecognizedHandler,
  setKwsWakeHandler,
  startKwsCommandListening,
  subscribeKwsState,
  switchKwsMicrophoneDevice,
} from '../lib/kwsWakeWord';
import {
  getPreferredMicDeviceId,
  listAudioInputDevices,
  setPreferredMicDeviceId,
  type AudioInputDeviceOption,
} from '../lib/audioInputDevice';
import type { KwsReadinessSnapshot } from '../lib/kwsTypes';
import {
  buildDraftReadbackSteps,
  cancelLocalSpeech,
  resolveLocalSpeechVoice,
  speakWithLocalVoice,
  type DraftReadbackField,
  type DraftReadbackSnapshot,
} from '../lib/localReadback';
import { useNetworkStatus } from '../lib/useNetworkStatus';
import {
  formatTreatmentTextForDisplay,
  parseSpokenPatientAndMedicationSections,
  parseSpelledNameTranscript,
  tokenizePatientTranscriptSegment,
  type DraftPatientDetailsState,
  type PatientDraftFieldKey,
} from '../lib/patientSectionParser';
import { DraftClinicalNoteCard, type DraftInterventionItemState } from './DraftClinicalNoteCard';

function buildDraftItemsFromExtraction(result: ExtractedNERResult): DraftInterventionItemState[] {
  const sourceItems = result.items && result.items.length > 0 ? result.items : null;
  if (!sourceItems) {
    return [
      {
        id: 'item-1',
        treatment: result.drug || result.procedureName || '',
        brandSpoken: result.brandSpoken,
        drugCode: result.drugCode,
        dose: result.dose !== null ? String(result.dose) : '',
        unit: result.unit,
        doseFromBrand: Boolean(result.doseFromBrand),
        route: result.route,
        reason: result.reason,
        administeredTime: result.administeredAt,
        additionalDetails: result.additionalDetails || '',
        negatedAlerts: result.negatedAlerts || [],
        safetyWarnings: [],
        safetyAcknowledged: false,
        isProcedure: Boolean(result.isProcedure && !result.drug),
        procedureName: result.procedureName ?? null,
      },
    ];
  }

  return sourceItems.map((item, idx) => ({
    id: item.id || `item-${idx + 1}`,
    treatment: item.drug || item.procedureName || '',
    brandSpoken: item.brandSpoken,
    drugCode: item.drugCode,
    dose: item.dose !== null ? String(item.dose) : '',
    unit: item.unit,
    doseFromBrand: Boolean(item.doseFromBrand),
    route: item.route,
    reason: item.reason,
    administeredTime: item.administeredAt || result.administeredAt,
    additionalDetails: idx === 0 ? result.additionalDetails || '' : '',
    negatedAlerts: idx === 0 ? result.negatedAlerts || [] : [],
    safetyWarnings: [],
    safetyAcknowledged: false,
    isProcedure: Boolean(item.isProcedure && !item.drug),
    procedureName: item.procedureName ?? null,
  }));
}

function resolveBatchItemSafety(
  draftList: DraftInterventionItemState[],
  existingRecords: ConfirmedRecord[],
  profile: PatientClinicalProfile | null,
  patientDraft?: DraftPatientDetailsState | null
): string[][] {
  const effectiveAge =
    patientDraft?.active && patientDraft.touchedFields.includes('age') && patientDraft.age !== null
      ? patientDraft.age
      : (profile?.identification.age ?? null);
  const effectiveAgeUnit =
    patientDraft?.active && patientDraft.touchedFields.includes('age') && patientDraft.age !== null
      ? patientDraft.ageUnit
      : (profile?.identification.ageUnit ?? 'years');
  const effectiveWeightKg =
    patientDraft?.active &&
    patientDraft.touchedFields.includes('weightKg') &&
    patientDraft.weightKg !== null
      ? patientDraft.weightKg
      : (profile?.identification.weightKg ?? null);

  return draftList.map((item) => {
    const trimmed = item.treatment.trim();
    const numDose = parseFloat(item.dose);
    if (!trimmed || !item.dose || !item.unit || !Number.isFinite(numDose) || numDose <= 0) {
      return [];
    }

    const siblings: SiblingDraftRecordRef[] = [];
    for (const other of draftList) {
      if (other.id === item.id) continue;
      const otherTrimmed = other.treatment.trim();
      const otherDose = parseFloat(other.dose);
      if (!otherTrimmed || !other.unit || !Number.isFinite(otherDose) || otherDose <= 0) {
        continue;
      }
      siblings.push({
        drug: otherTrimmed,
        dose: otherDose,
        unit: other.unit,
        administeredAt: other.administeredTime || new Date().toISOString(),
      });
    }

    const adminDate = item.administeredTime ? new Date(item.administeredTime) : new Date();
    return checkSafety(trimmed, numDose, item.unit, existingRecords, adminDate, {
      patientAge: effectiveAge,
      patientAgeUnit: effectiveAgeUnit,
      patientWeightKg: effectiveWeightKg,
      route: item.route,
      reason: item.reason,
      siblingDraftItems: siblings,
    }).warnings;
  });
}

function applyPatientDraftToProfile(
  baseProfile: PatientClinicalProfile,
  draft: DraftPatientDetailsState
): PatientClinicalProfile {
  const touched = new Set<PatientDraftFieldKey>(draft.touchedFields);
  const identification = { ...baseProfile.identification };
  const emergency = { ...baseProfile.emergency };
  const medicalHistory = { ...baseProfile.medicalHistory };
  const clinicalAssessment = { ...baseProfile.clinicalAssessment };

  if (touched.has('identificationStatus')) {
    identification.identificationStatus = draft.identificationStatus;
    if (draft.identificationStatus === 'Unidentified') {
      identification.fullName = '';
    }
  }
  if (touched.has('fullName') && !draft.nameUncertain && !draft.spellingUnclear) {
    const cleanName = draft.fullName.trim();
    identification.fullName = cleanName;
    if (cleanName && draft.identificationStatus !== 'Unidentified') {
      identification.identificationStatus = 'Identified';
    }
  } else if (
    (draft.nameUncertain || draft.spellingUnclear) &&
    !identification.fullName.trim()
  ) {
    identification.identificationStatus = 'Unidentified';
  }
  if (touched.has('age')) {
    identification.age = draft.age;
    identification.ageUnit = draft.ageUnit;
  }
  if (touched.has('weightKg')) {
    identification.weightKg = draft.weightKg;
  }
  if (touched.has('gender')) {
    identification.gender = draft.gender;
  }
  if (touched.has('chiefComplaint')) {
    emergency.chiefComplaint = draft.chiefComplaint.trim();
  }
  if (touched.has('emergencyType')) {
    emergency.emergencyType = draft.emergencyType.trim();
  }
  if (touched.has('knownAllergies')) {
    medicalHistory.knownAllergies = draft.knownAllergies.trim();
  }
  if (touched.has('consciousnessLevel')) {
    clinicalAssessment.consciousnessLevel = draft.consciousnessLevel;
  }
  if (touched.has('paramedicAssessmentNotes')) {
    const incomingNote = draft.paramedicAssessmentNotes.trim();
    if (incomingNote) {
      clinicalAssessment.paramedicAssessmentNotes =
        clinicalAssessment.paramedicAssessmentNotes.trim()
          ? `${clinicalAssessment.paramedicAssessmentNotes.trim()}\n${incomingNote}`
          : incomingNote;
    }
  }

  return {
    ...baseProfile,
    identification,
    emergency,
    medicalHistory,
    clinicalAssessment,
  };
}

function formatSealedPatientSummary(draft: DraftPatientDetailsState): string[] {
  const touched = new Set<PatientDraftFieldKey>(draft.touchedFields);
  const parts: string[] = [];
  if (draft.identificationStatus === 'Unidentified' && touched.has('identificationStatus')) {
    parts.push('Identification: Unidentified patient');
  } else if (touched.has('fullName') && draft.fullName.trim()) {
    parts.push(`Name: ${draft.fullName.trim()} (verified)`);
  }
  if (touched.has('age') && draft.age !== null) {
    parts.push(`Age: ${draft.age} ${draft.ageUnit}`);
  }
  if (touched.has('gender') && draft.gender) {
    parts.push(`Sex: ${draft.gender}`);
  }
  if (touched.has('weightKg') && draft.weightKg !== null) {
    parts.push(`Weight: ${draft.weightKg} kg`);
  }
  if (touched.has('consciousnessLevel')) {
    parts.push(`AVPU: ${draft.consciousnessLevel}`);
  }
  if (touched.has('chiefComplaint') && draft.chiefComplaint.trim()) {
    parts.push(`Chief Complaint: ${draft.chiefComplaint.trim()}`);
  }
  if (touched.has('knownAllergies') && draft.knownAllergies.trim()) {
    parts.push(`Allergies: ${draft.knownAllergies.trim()}`);
  }
  return parts;
}

function buildEmptyMedicationExtractionResult(
  rawText: string,
  nowIso: string
): ExtractedNERResult {
  return {
    drug: null,
    drugCode: undefined,
    dose: null,
    unit: null,
    doseFromBrand: false,
    route: null,
    reason: null,
    administeredAt: nowIso,
    capturedAt: nowIso,
    rawText,
    timeType: 'default_now',
    isProcedure: false,
    procedureName: null,
    additionalDetails: '',
    negatedAlerts: [],
    items: [],
    unassignedQuantities: [],
    extractedFields: {
      drug: false,
      dose: false,
      unit: false,
      route: false,
      reason: false,
      time: false,
    },
    engine: 'fallback',
    modelName: 'patient-section-only',
    latencyMs: 0,
    confidence: {
      drug: 0,
      dose: 0,
      route: 0,
      reason: 0,
      overall: 0,
    },
    tokens: [{ text: rawText, tag: 'O', confidence: 1 }],
  };
}
import { PatientQRModal } from './PatientQRModal';

type MicPermissionState = 'checking' | 'granted' | 'prompt' | 'denied' | 'unsupported';
type VoiceWorkflowPhase = 'idle' | 'speaking_readback' | 'listening_commands';

const BETWEEN_FIELDS_PAUSE_MS = 85;
const POST_READBACK_COMMAND_DELAY_MS = 450;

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

export interface SealedDictationBatch {
  captureGroupId: string;
  records: ConfirmedRecord[];
  handover: UnifiedClinicalHandoverRecord;
}

interface CaptureTabProps {
  activePatient?: PatientEncounter | null;
  pendingPatientDraft?: DraftPatientDetailsState | null;
  onPendingPatientDraftChange?: (next: DraftPatientDetailsState | null) => void;
  onRecordSealed?: (record: ConfirmedRecord) => void;
  onBatchSealed?: (batch: SealedDictationBatch) => void;
  onNavigateToHospital?: () => void;
  onNavigateToRunSheet?: () => void;
  onNavigateToClinicalInfo?: () => void;
  recordCount?: number;
  embeddedUnifiedMode?: boolean;
}

export const CaptureTab: React.FC<CaptureTabProps> = ({
  activePatient,
  pendingPatientDraft,
  onPendingPatientDraftChange,
  onRecordSealed,
  onBatchSealed,
  onNavigateToHospital: _onNavigateToHospital,
  onNavigateToRunSheet,
  onNavigateToClinicalInfo,
  recordCount = 0,
  embeddedUnifiedMode = false,
}) => {
  const [inputText, setInputText] = useState('');
  const [isListening, setIsListening] = useState(false);
  const [isStartingMic, setIsStartingMic] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [speechError, setSpeechError] = useState<string | null>(null);
  const [medAsrState, setMedAsrState] = useState<MedAsrReadinessSnapshot>(() =>
    getMedAsrSnapshot()
  );
  const [kwsState, setKwsState] = useState<KwsReadinessSnapshot>(() =>
    getKwsSnapshot()
  );
  const [hasInspectedKws, setHasInspectedKws] = useState(false);
  const [micPermission, setMicPermission] = useState<MicPermissionState>(() =>
    typeof navigator === 'undefined' || !navigator.permissions?.query
      ? 'unsupported'
      : 'checking'
  );
  const [isCapturePageActive, setIsCapturePageActive] = useState<boolean>(() =>
    typeof document === 'undefined' ? true : document.visibilityState === 'visible'
  );
  const { isOnline } = useNetworkStatus();
  const [isProcessingAI, setIsProcessingAI] = useState(false);
  const [voicePhase, setVoicePhase] = useState<VoiceWorkflowPhase>('idle');
  const [activeReadbackField, setActiveReadbackField] =
    useState<DraftReadbackField | null>(null);
  const [activeReadbackItemId, setActiveReadbackItemId] = useState<string | null>(null);
  const [clockNow, setClockNow] = useState(() => new Date());

  const isListeningRef = useRef(isListening);
  const isStartingMicRef = useRef(isStartingMic);
  const isTranscribingRef = useRef(isTranscribing);
  const isCaptureActiveRef = useRef(isCapturePageActive);
  const voicePhaseRef = useRef<VoiceWorkflowPhase>(voicePhase);
  const recordingOriginRef = useRef<'manual' | 'wake'>('manual');
  const autoStartBlockedRef = useRef(false);
  const isAutoStartingRef = useRef(false);
  const manualInterruptingKwsRef = useRef(false);
  const readbackSessionRef = useRef(0);
  const postSpeechDelayRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unrecognizedCmdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wakeSilenceTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    isListeningRef.current = isListening;
  }, [isListening]);

  useEffect(() => {
    isStartingMicRef.current = isStartingMic;
  }, [isStartingMic]);

  useEffect(() => {
    isTranscribingRef.current = isTranscribing;
  }, [isTranscribing]);

  useEffect(() => {
    isCaptureActiveRef.current = isCapturePageActive;
  }, [isCapturePageActive]);

  useEffect(() => {
    voicePhaseRef.current = voicePhase;
  }, [voicePhase]);

  const clearWakeAutoStopTimer = useCallback(() => {
    if (wakeSilenceTimerRef.current !== null) {
      clearInterval(wakeSilenceTimerRef.current);
      wakeSilenceTimerRef.current = null;
    }
  }, []);

  const attachSilenceAutoStop = useCallback(
    (
      onTriggerStop: () => Promise<void>,
      options?: { noSpeechMs?: number; maxDurationMs?: number; pauseHangoverMs?: number }
    ) => {
      const startedAt = Date.now();
      let heardSpeech = false;
      let silenceSince: number | null = null;
      const noSpeechMs = options?.noSpeechMs ?? 6500;
      const maxDurationMs = options?.maxDurationMs ?? 30000;
      const pauseHangoverMs = options?.pauseHangoverMs ?? 2100;

      clearWakeAutoStopTimer();
      wakeSilenceTimerRef.current = setInterval(() => {
        if (!isListeningRef.current || !isCaptureActiveRef.current) {
          clearWakeAutoStopTimer();
          return;
        }
        const now = Date.now();
        const elapsedMs = now - startedAt;
        const rms = getActiveRecordingRmsLevel();
        if (rms !== null) {
          if (rms >= 0.0045) {
            heardSpeech = true;
            silenceSince = null;
          } else if (heardSpeech) {
            if (rms >= 0.0035) {
              silenceSince = null;
            } else if (silenceSince === null) {
              silenceSince = now;
            } else if (now - silenceSince >= pauseHangoverMs) {
              clearWakeAutoStopTimer();
              void onTriggerStop();
              return;
            }
          } else if (elapsedMs >= noSpeechMs) {
            clearWakeAutoStopTimer();
            void onTriggerStop();
            return;
          }
        }
        if (elapsedMs >= maxDurationMs) {
          clearWakeAutoStopTimer();
          void onTriggerStop();
        }
      }, 150);
    },
    [clearWakeAutoStopTimer]
  );

  const clearVoiceWorkflowTimers = useCallback(() => {
    if (postSpeechDelayRef.current !== null) {
      clearTimeout(postSpeechDelayRef.current);
      postSpeechDelayRef.current = null;
    }
    if (unrecognizedCmdTimerRef.current !== null) {
      clearTimeout(unrecognizedCmdTimerRef.current);
      unrecognizedCmdTimerRef.current = null;
    }
  }, []);

  const cancelReadbackAndCommandFlow = useCallback(() => {
    readbackSessionRef.current += 1;
    clearVoiceWorkflowTimers();
    cancelLocalSpeech();
    voicePhaseRef.current = 'idle';
    setVoicePhase('idle');
    setActiveReadbackField(null);
    setActiveReadbackItemId(null);
  }, [clearVoiceWorkflowTimers]);

  // Extracted draft record state
  const [extracted, setExtracted] = useState<ExtractedNERResult | null>(null);
  const [availableMics, setAvailableMics] = useState<AudioInputDeviceOption[]>([]);
  const [selectedMicId, setSelectedMicId] = useState<string>(() => getPreferredMicDeviceId());

  useEffect(() => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
      return;
    }
    let cancelled = false;
    const refreshDevices = () => {
      void listAudioInputDevices().then((devices) => {
        if (!cancelled) {
          setAvailableMics(devices);
        }
      });
    };
    refreshDevices();
    navigator.mediaDevices.addEventListener?.('devicechange', refreshDevices);
    return () => {
      cancelled = true;
      navigator.mediaDevices.removeEventListener?.('devicechange', refreshDevices);
    };
  }, [micPermission, kwsState.activeDeviceLabel, isListening]);
  const [draftItems, setDraftItems] = useState<DraftInterventionItemState[]>([]);
  const [unassignedQuantities, setUnassignedQuantities] = useState<UnassignedQuantity[]>([]);
  const [localPatientDraft, setLocalPatientDraft] = useState<DraftPatientDetailsState | null>(null);
  const patientDraft = onPendingPatientDraftChange
    ? (pendingPatientDraft ?? null)
    : localPatientDraft;
  const setPatientDraft = useCallback(
    (
      nextOrUpdater:
        | DraftPatientDetailsState
        | null
        | ((prev: DraftPatientDetailsState | null) => DraftPatientDetailsState | null)
    ) => {
      if (onPendingPatientDraftChange) {
        const nextVal =
          typeof nextOrUpdater === 'function'
            ? nextOrUpdater(liveDraftRef.current.patientDraft)
            : nextOrUpdater;
        onPendingPatientDraftChange(nextVal);
      } else {
        setLocalPatientDraft(nextOrUpdater);
      }
    },
    [onPendingPatientDraftChange]
  );
  const [sectionUnclearReason, setSectionUnclearReason] = useState<string | null>(null);
  const [isListeningForSpelling, setIsListeningForSpelling] = useState(false);

  // Sealing state
  const [isSealing, setIsSealing] = useState(false);
  const [sealedSuccess, setSealedSuccess] = useState<ConfirmedRecord[] | null>(null);
  const [sealedPatientSummary, setSealedPatientSummary] = useState<string[] | null>(null);
  const voiceCaptureIntentRef = useRef<'dictation' | 'spell_name'>('dictation');

  const liveDraftRef = useRef({
    extracted,
    inputText,
    draftItems,
    unassignedQuantities,
    patientDraft,
    sectionUnclearReason,
    isSealing,
  });

  useEffect(() => {
    liveDraftRef.current = {
      extracted,
      inputText,
      draftItems,
      unassignedQuantities,
      patientDraft,
      sectionUnclearReason,
      isSealing,
    };
  });

  const handleConfirmEntryRef = useRef<
    (options?: { restoreCommandListeningOnError?: boolean }) => Promise<boolean>
  >(async () => false);

  // Inline Patient Clinical Details state (synced with IndexedDB PatientClinicalProfile)
  const [patientProfile, setPatientProfile] = useState<PatientClinicalProfile | null>(null);
  const [showExtendedProfile, setShowExtendedProfile] = useState(false);
  const [profileSaveMsg, setProfileSaveMsg] = useState<string | null>(null);
  const [quickBpSys, setQuickBpSys] = useState('');
  const [quickBpDia, setQuickBpDia] = useState('');
  const [quickHr, setQuickHr] = useState('');
  const [quickSpo2, setQuickSpo2] = useState('');
  const [quickGcs, setQuickGcs] = useState('');
  const [quickTemp, setQuickTemp] = useState('');
  const [quickRr, setQuickRr] = useState('');
  const [isGeneratingQR, setIsGeneratingQR] = useState(false);
  const [qrModalState, setQrModalState] = useState<{
    handover: UnifiedClinicalHandoverRecord;
    qrResult: GeneratedQRResult;
  } | null>(null);

  useEffect(() => {
    const pid = activePatient?.id;
    if (!pid) {
      return;
    }
    let cancelled = false;
    const loadProfile = () => {
      getPatientClinicalProfile(pid, activePatient?.encounterId)
        .then((p) => {
          if (!cancelled) setPatientProfile(p);
        })
        .catch(() => undefined);
    };
    loadProfile();

    const handleProfileUpdated = (event: Event) => {
      const detail = (event as CustomEvent<{ patientId?: string }>).detail;
      if (!detail?.patientId || detail.patientId === pid) {
        loadProfile();
      }
    };
    window.addEventListener('f2r-patient-profile-updated', handleProfileUpdated);
    return () => {
      cancelled = true;
      window.removeEventListener('f2r-patient-profile-updated', handleProfileUpdated);
    };
  }, [activePatient?.id, activePatient?.encounterId]);

  const persistInlineProfile = async (next: PatientClinicalProfile, showToast = false) => {
    setPatientProfile(next);
    try {
      const saved = await savePatientClinicalProfile(next);
      setPatientProfile(saved);
      if (showToast) {
        setProfileSaveMsg('Patient info saved');
        setTimeout(() => setProfileSaveMsg(null), 1600);
      }
    } catch (err) {
      console.warn('Failed to save inline patient profile:', err);
    }
  };

  const handleLogQuickVitals = async () => {
    const pid = activePatient?.id;
    if (!pid) return;
    const parseNum = (v: string) => {
      const t = v.trim();
      if (!t) return null;
      const n = Number(t);
      return Number.isFinite(n) ? n : null;
    };
    const obs = {
      bloodPressureSystolic: parseNum(quickBpSys),
      bloodPressureDiastolic: parseNum(quickBpDia),
      heartRate: parseNum(quickHr),
      respiratoryRate: parseNum(quickRr),
      spo2: parseNum(quickSpo2),
      temperature: parseNum(quickTemp),
      temperatureUnit: 'C' as const,
      gcs: parseNum(quickGcs),
      bloodGlucose: null,
      source: 'manual' as const,
    };
    const hasAny = Object.entries(obs).some(([k, v]) => k !== 'temperatureUnit' && k !== 'source' && v !== null);
    if (!hasAny) return;
    if (patientProfile) {
      await savePatientClinicalProfile(patientProfile);
    }
    const updated = await addVitalSignObservation(pid, obs);
    setPatientProfile(updated);
    setQuickBpSys('');
    setQuickBpDia('');
    setQuickHr('');
    setQuickRr('');
    setQuickSpo2('');
    setQuickTemp('');
    setQuickGcs('');
    setProfileSaveMsg('Vitals recorded');
    setTimeout(() => setProfileSaveMsg(null), 1600);
  };

  const handleGenerateCaptureQR = async () => {
    const pid = activePatient?.id;
    if (!pid) return;
    setIsGeneratingQR(true);
    try {
      if (patientProfile) {
        await savePatientClinicalProfile(patientProfile);
      }
      await handleLogQuickVitals();
      const handover = await generateUnifiedClinicalHandover(pid, {
        submit: true,
        markVerified: true,
        broadcast: true,
      });
      const qrResult = await generateParamedicPatientQRToken({
        handoverId: handover.handoverId,
        actor: {
          ...DEFAULT_PARAMEDIC_ACTOR,
          userId: patientProfile?.paramedicDetails.paramedicId || DEFAULT_PARAMEDIC_ACTOR.userId,
          displayName:
            patientProfile?.paramedicDetails.ambulanceId || DEFAULT_PARAMEDIC_ACTOR.displayName,
        },
        hospitalName:
          patientProfile?.paramedicDetails.hospitalDestination || DEFAULT_HOSPITAL_NAME,
      });
      await markQrGeneratedForEncounter(handover);
      setQrModalState({ handover, qrResult });
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Unable to generate Patient QR code.');
    } finally {
      setIsGeneratingQR(false);
    }
  };

  const handleRevokeCaptureQR = async (tokenId: string) => {
    const updated = await revokePatientQRToken({
      tokenId,
      actor: DEFAULT_PARAMEDIC_ACTOR,
      reason: 'Revoked by Paramedic before ED handover',
    });
    if (qrModalState) {
      setQrModalState({
        ...qrModalState,
        qrResult: {
          ...qrModalState.qrResult,
          tokenRecord: updated,
        },
      });
    }
  };

  // Live incident clock tick
  useEffect(() => {
    const t = setInterval(() => setClockNow(new Date()), 15000);
    return () => clearInterval(t);
  }, []);

  // Warm up NLP extraction silently without surfacing model telemetry in UI
  useEffect(() => {
    initNERPipeline().catch(() => undefined);
  }, []);

  const refreshMicPermission = useCallback(
    async (hintGranted?: boolean, hintDenied?: boolean): Promise<MicPermissionState> => {
      if (typeof navigator !== 'undefined' && navigator.permissions?.query) {
        try {
          const status = await navigator.permissions.query({
            name: 'microphone' as PermissionName,
          });
          const mapped: MicPermissionState =
            status.state === 'granted' || status.state === 'denied' || status.state === 'prompt'
              ? status.state
              : 'unsupported';
          setMicPermission(mapped);
          if (mapped === 'granted') {
            autoStartBlockedRef.current = false;
          }
          return mapped;
        } catch {
          // Permissions API query for microphone not supported on this browser.
        }
      }

      if (hintGranted) {
        autoStartBlockedRef.current = false;
        setMicPermission('granted');
        return 'granted';
      }
      if (hintDenied) {
        setMicPermission('denied');
        return 'denied';
      }

      setMicPermission((prev) => (prev === 'checking' ? 'unsupported' : prev));
      return 'unsupported';
    },
    []
  );

  // Watch browser microphone permission status so KWS starts automatically once granted
  useEffect(() => {
    let mounted = true;
    let statusObj: PermissionStatus | null = null;
    let onChange: (() => void) | null = null;

    if (typeof navigator === 'undefined' || !navigator.permissions?.query) {
      return;
    }

    navigator.permissions
      .query({ name: 'microphone' as PermissionName })
      .then((status) => {
        if (!mounted) return;
        statusObj = status;
        const applyState = () => {
          const nextState: MicPermissionState =
            status.state === 'granted' || status.state === 'denied' || status.state === 'prompt'
              ? status.state
              : 'unsupported';
          setMicPermission(nextState);
          if (nextState === 'granted') {
            autoStartBlockedRef.current = false;
          }
        };
        applyState();
        onChange = applyState;
        status.addEventListener?.('change', onChange);
      })
      .catch(() => {
        if (mounted) {
          setMicPermission('unsupported');
        }
      });

    return () => {
      mounted = false;
      if (statusObj && onChange) {
        statusObj.removeEventListener?.('change', onChange);
      }
    };
  }, []);

  // Track active visibility and tear down mic/KWS resources when leaving or backgrounding
  useEffect(() => {
    const deactivateForInactivePage = () => {
      isCaptureActiveRef.current = false;
      setIsCapturePageActive(false);
      clearWakeAutoStopTimer();
      cancelReadbackAndCommandFlow();
      if (isListeningRef.current || isStartingMicRef.current) {
        cancelRecording();
        setIsListening(false);
        setIsStartingMic(false);
      }
      void disableHandsFreeWake();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        autoStartBlockedRef.current = false;
        isCaptureActiveRef.current = true;
        setIsCapturePageActive(true);
        void inspectKwsReadiness();
        void refreshMicPermission();
      } else {
        deactivateForInactivePage();
      }
    };

    const handlePageHide = () => {
      deactivateForInactivePage();
    };

    const handlePageShow = () => {
      const visible = typeof document === 'undefined' ? true : document.visibilityState === 'visible';
      autoStartBlockedRef.current = false;
      isCaptureActiveRef.current = visible;
      setIsCapturePageActive(visible);
      if (visible) {
        void inspectKwsReadiness();
        void refreshMicPermission();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    document.addEventListener('freeze', handlePageHide);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('pageshow', handlePageShow);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      document.removeEventListener('freeze', handlePageHide);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('pageshow', handlePageShow);
    };
  }, [clearWakeAutoStopTimer, cancelReadbackAndCommandFlow, refreshMicPermission]);

  // Reset retry guard when network connectivity returns
  useEffect(() => {
    if (isOnline) {
      autoStartBlockedRef.current = false;
    }
  }, [isOnline]);

  // Subscribe to on-device MedASR + KWS readiness and clean up microphone & TTS on unmount
  useEffect(() => {
    let mounted = true;
    const unsubscribeMedAsr = subscribeMedAsrState(setMedAsrState);
    const unsubscribeKws = subscribeKwsState(setKwsState);
    void inspectMedAsrReadiness();
    void inspectKwsReadiness().finally(() => {
      if (mounted) setHasInspectedKws(true);
    });
    return () => {
      mounted = false;
      isCaptureActiveRef.current = false;
      clearWakeAutoStopTimer();
      cancelReadbackAndCommandFlow();
      setKwsWakeHandler(null);
      setKwsCommandHandler(null);
      unsubscribeMedAsr();
      unsubscribeKws();
      cancelRecording();
      void disableHandsFreeWake();
    };
  }, [clearWakeAutoStopTimer, cancelReadbackAndCommandFlow]);

  const buildSnapshotFromLiveRefs = useCallback((): DraftReadbackSnapshot => {
    const live = liveDraftRef.current;
    const primary = live.draftItems[0];
    return {
      transcript: live.extracted?.rawText || live.inputText,
      items: live.draftItems.map((it) => ({
        id: it.id,
        treatment: it.treatment,
        brandSpoken: it.brandSpoken,
        isProcedure: Boolean(it.isProcedure),
        dose: it.dose,
        unit: it.unit,
        doseFromBrand: it.doseFromBrand,
        route: it.route,
        reason: it.reason,
        administeredTime: it.administeredTime,
        additionalDetails: it.additionalDetails,
        negatedAlerts: it.negatedAlerts,
        safetyWarnings: it.safetyWarnings,
      })),
      unassignedQuantities: live.unassignedQuantities,
      patientDetails: live.patientDraft ?? null,
      sectionUnclearReason: live.sectionUnclearReason ?? null,
      treatment: primary?.treatment || '',
      brandSpoken: primary?.brandSpoken,
      isProcedure: Boolean(primary?.isProcedure),
      dose: primary?.dose || '',
      unit: primary?.unit || null,
      doseFromBrand: Boolean(primary?.doseFromBrand),
      route: primary?.route || null,
      reason: primary?.reason || null,
      administeredTime: primary?.administeredTime || '',
      additionalDetails: primary?.additionalDetails || '',
      negatedAlerts: primary?.negatedAlerts || [],
      safetyWarnings: primary?.safetyWarnings || [],
    };
  }, []);

  const clearUnconfirmedDraft = useCallback(() => {
    setExtracted(null);
    setInputText('');
    setDraftItems([]);
    setUnassignedQuantities([]);
    setPatientDraft(null);
    setSectionUnclearReason(null);
    setIsListeningForSpelling(false);
    voiceCaptureIntentRef.current = 'dictation';
    setActiveReadbackField(null);
    setActiveReadbackItemId(null);
  }, []);

  const handleCancelDraft = useCallback(() => {
    if (isSealing) return;
    cancelReadbackAndCommandFlow();
    clearUnconfirmedDraft();
    setSpeechError(null);
    if (isCaptureActiveRef.current) {
      void resumeKwsAfterRecording();
    }
  }, [cancelReadbackAndCommandFlow, clearUnconfirmedDraft, isSealing]);

  const waitBriefly = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (postSpeechDelayRef.current !== null) {
        clearTimeout(postSpeechDelayRef.current);
      }
      postSpeechDelayRef.current = setTimeout(() => {
        postSpeechDelayRef.current = null;
        resolve();
      }, ms);
    });

  const speakNoticeAndResumeCommands = useCallback(
    async (
      noticeText: string,
      statusMessage: string,
      highlightField: DraftReadbackField | null,
      highlightItemId: string | null = null
    ) => {
      const sessionId = ++readbackSessionRef.current;
      clearVoiceWorkflowTimers();
      cancelLocalSpeech();
      const isCancelled = () =>
        sessionId !== readbackSessionRef.current || !isCaptureActiveRef.current;

      setSpeechError(statusMessage);
      setActiveReadbackField(highlightField);
      setActiveReadbackItemId(highlightItemId);
      voicePhaseRef.current = 'speaking_readback';
      setVoicePhase('speaking_readback');

      await pauseKwsForReadback();
      if (isCancelled()) return;

      const voice = await resolveLocalSpeechVoice(1500, isCancelled);
      if (isCancelled()) return;

      if (voice) {
        try {
          await speakWithLocalVoice({
            text: noticeText,
            voice,
            isCancelled,
          });
        } catch {
          // Non-fatal: keep draft open and fall back to on-screen notice
        }
        if (isCancelled()) return;
        await waitBriefly(POST_READBACK_COMMAND_DELAY_MS);
        if (isCancelled()) return;
      }

      // Restore command-only listening while the unresolved draft remains open (never wake mode).
      let restartedCommands = false;
      try {
        restartedCommands = await startKwsCommandListening();
      } catch {
        restartedCommands = false;
      }
      if (isCancelled()) return;

      setActiveReadbackField(highlightField);
      setActiveReadbackItemId(highlightItemId);
      if (restartedCommands) {
        voicePhaseRef.current = 'listening_commands';
        setVoicePhase('listening_commands');
      } else {
        voicePhaseRef.current = 'idle';
        setVoicePhase('idle');
        await pauseKwsForReadback();
      }
    },
    [clearVoiceWorkflowTimers]
  );

  const runDraftReadbackAndCommands = useCallback(
    async (snapshot: DraftReadbackSnapshot) => {
      const sessionId = ++readbackSessionRef.current;
      clearVoiceWorkflowTimers();
      cancelLocalSpeech();

      const isCancelled = () =>
        sessionId !== readbackSessionRef.current || !isCaptureActiveRef.current;

      voicePhaseRef.current = 'speaking_readback';
      setVoicePhase('speaking_readback');
      setActiveReadbackField(null);
      setActiveReadbackItemId(null);

      await pauseKwsForReadback();
      if (isCancelled()) return;

      const voice = await resolveLocalSpeechVoice(1500, isCancelled);
      if (isCancelled()) return;

      if (!voice) {
        setActiveReadbackField(null);
        setActiveReadbackItemId(null);
        voicePhaseRef.current = 'idle';
        setVoicePhase('idle');
        setSpeechError(
          'Local offline voice unavailable — review, confirm, or cancel the open draft on screen.'
        );
        await pauseKwsForReadback();
        return;
      }

      const steps = buildDraftReadbackSteps(snapshot);
      let readbackFailureMessage: string | null = null;
      try {
        for (const step of steps) {
          if (isCancelled()) return;
          setActiveReadbackField(step.field);
          setActiveReadbackItemId(step.itemId ?? null);
          await speakWithLocalVoice({
            text: step.text,
            voice,
            isCancelled,
          });
          if (isCancelled()) return;
          await waitBriefly(BETWEEN_FIELDS_PAUSE_MS);
        }

        if (isCancelled()) return;
        setActiveReadbackField(null);
        setActiveReadbackItemId(null);
        await speakWithLocalVoice({
          text: snapshot.patientDetails?.active
            ? 'Say Confirm entry, Cancel entry, Repeat details, or Spell the name.'
            : 'Say Confirm entry, Cancel entry, or Repeat details.',
          voice,
          isCancelled,
        });
      } catch (err) {
        if (isCancelled()) return;
        cancelLocalSpeech();
        setActiveReadbackField(null);
        setActiveReadbackItemId(null);
        readbackFailureMessage =
          err instanceof Error && err.message && err.message !== 'Readback cancelled.'
            ? err.message
            : 'Voice readback could not complete.';
      }

      if (isCancelled()) return;
      await waitBriefly(POST_READBACK_COMMAND_DELAY_MS);
      if (isCancelled()) return;

      let commandStarted = false;
      try {
        commandStarted = await startKwsCommandListening();
      } catch {
        commandStarted = false;
      }

      if (isCancelled()) return;

      if (!commandStarted) {
        voicePhaseRef.current = 'idle';
        setVoicePhase('idle');
        setSpeechError(
          readbackFailureMessage
            ? `${readbackFailureMessage} Command listening is unavailable — confirm or cancel the draft on screen.`
            : 'Voice command listening unavailable — review, confirm, or cancel the open draft on screen.'
        );
        await pauseKwsForReadback();
        return;
      }

      if (readbackFailureMessage) {
        setSpeechError(
          `${readbackFailureMessage} Say "Confirm entry", "Cancel entry", or "Repeat details", or confirm on screen.`
        );
      }

      // Keep command listening active without a timeout while this draft remains open.
      voicePhaseRef.current = 'listening_commands';
      setVoicePhase('listening_commands');
    },
    [clearVoiceWorkflowTimers]
  );

  const activePatientId = activePatient?.id;
  const activeEncounterId = activePatient?.encounterId;

  // Extract clinical draft cleanly from text; splits Patient details vs Medication details first
  const extractIntoDraft = useCallback(
    async (textToProcess: string): Promise<DraftReadbackSnapshot | null> => {
      if (liveDraftRef.current.extracted !== null) {
        return null;
      }
      const text = stripVerifiedNonSpeechTags(textToProcess);
      if (!text) return null;

      const parsedSections = parseSpokenPatientAndMedicationSections(text);

      setIsProcessingAI(true);
      try {
        // Patient-details-only utterance: do NOT run medication NER or fabricate a medication row.
        if (parsedSections.hasPatientSection && !parsedSections.hasMedicationSection) {
          if (liveDraftRef.current.extracted !== null) {
            return null;
          }
          await pauseKwsForReadback();
          const nowIso = new Date().toISOString();
          const noteDisplayText = parsedSections.normalizedNoteText;
          const tokenizedPatient = tokenizePatientTranscriptSegment(
            noteDisplayText,
            parsedSections.normalizedPatientBody || parsedSections.patientSectionText,
            parsedSections.patientDraft,
            parsedSections.normalizedPatientHighlightSpans
          );
          const nextPatientDraft = parsedSections.patientDraft
            ? {
                ...parsedSections.patientDraft,
                unmatchedHighlightFields: tokenizedPatient.unmatchedFields,
              }
            : null;
          const patientOnlyResult: ExtractedNERResult = {
            ...buildEmptyMedicationExtractionResult(
              parsedSections.rawSanitized,
              nowIso
            ),
            normalizedNoteText: noteDisplayText,
            displayTokens: tokenizedPatient.tokens,
          };

          setExtracted(patientOnlyResult);
          setPatientDraft(nextPatientDraft);
          setSectionUnclearReason(parsedSections.sectionUnclearReason);
          setDraftItems([]);
          setUnassignedQuantities([]);
          setSealedSuccess(null);
          setSealedPatientSummary(null);

          return {
            transcript: noteDisplayText,
            items: [],
            unassignedQuantities: [],
            patientDetails: nextPatientDraft,
            sectionUnclearReason: parsedSections.sectionUnclearReason,
            treatment: '',
            isProcedure: false,
            dose: '',
            unit: null,
            doseFromBrand: false,
            route: null,
            reason: null,
            administeredTime: nowIso,
            additionalDetails: '',
            negatedAlerts: [],
            safetyWarnings: [],
          };
        }

        const medInputText = parsedSections.hasMedicationSection
          ? parsedSections.medicationSectionText
          : parsedSections.rawSanitized;

        let medResult: ExtractedNERResult;
        const nextUnclearReason = parsedSections.sectionUnclearReason;
        let nextPatientDraft = parsedSections.patientDraft;
        const noteDisplayText = parsedSections.normalizedNoteText;
        if (!medInputText.trim()) {
          const nowIso = new Date().toISOString();
          const tokenizedPatient = tokenizePatientTranscriptSegment(
            noteDisplayText,
            parsedSections.normalizedPatientBody || parsedSections.patientSectionText,
            parsedSections.patientDraft,
            parsedSections.normalizedPatientHighlightSpans
          );
          if (nextPatientDraft) {
            nextPatientDraft = {
              ...nextPatientDraft,
              unmatchedHighlightFields: tokenizedPatient.unmatchedFields,
            };
          }
          medResult = {
            ...buildEmptyMedicationExtractionResult(
              parsedSections.rawSanitized,
              nowIso
            ),
            normalizedNoteText: noteDisplayText,
            displayTokens: tokenizedPatient.tokens,
          };
        } else {
          // Always extract medication & time from unmodified section text while preserving canonical rawText.
          const rawMedResult = await extractMedicationNER(medInputText, new Date());
          const displayMedText =
            formatTreatmentTextForDisplay(medInputText, rawMedResult, {
              ensurePeriod: parsedSections.hasSectionMarkers,
            }) || medInputText;
          const medTokens =
            displayMedText === medInputText
              ? rawMedResult.tokens
              : retokenizeTreatmentForDisplay(displayMedText, rawMedResult);

          const rawFormattedMedBlock = parsedSections.medicationSectionText
            ? `[TREATMENT INFO] ${formatTreatmentTextForDisplay(
                parsedSections.medicationSectionText,
                undefined,
                { ensurePeriod: true }
              )} [/TREATMENT INFO]`
            : '[TREATMENT INFO] [/TREATMENT INFO]';
          const nextFormattedMedBlock = `[TREATMENT INFO] ${displayMedText} [/TREATMENT INFO]`;
          const finalNoteDisplayText = parsedSections.hasSectionMarkers
            ? parsedSections.normalizedNoteText.replace(
                rawFormattedMedBlock,
                nextFormattedMedBlock
              )
            : displayMedText;

          const medIdx = parsedSections.hasSectionMarkers
            ? finalNoteDisplayText.indexOf(displayMedText)
            : -1;
          let displayTokens = medTokens;
          if (parsedSections.hasSectionMarkers && medIdx >= 0) {
            const prefixText = finalNoteDisplayText.slice(0, medIdx);
            const suffixStart = medIdx + displayMedText.length;
            const suffixText =
              suffixStart < finalNoteDisplayText.length
                ? finalNoteDisplayText.slice(suffixStart)
                : '';
            const patientSource =
              parsedSections.normalizedPatientBody || parsedSections.patientSectionText;
            const tokenizedPrefix = prefixText
              ? tokenizePatientTranscriptSegment(
                  prefixText,
                  patientSource,
                  parsedSections.patientDraft,
                  parsedSections.normalizedPatientHighlightSpans
                )
              : { tokens: [], unmatchedFields: [] };
            const tokenizedSuffix = suffixText
              ? tokenizePatientTranscriptSegment(
                  suffixText,
                  patientSource,
                  parsedSections.patientDraft,
                  parsedSections.normalizedPatientHighlightSpans
                )
              : { tokens: [], unmatchedFields: [] };
            if (nextPatientDraft) {
              const mergedUnmatched = prefixText.toLowerCase().includes('[patient info]')
                ? tokenizedPrefix.unmatchedFields
                : tokenizedSuffix.unmatchedFields;
              nextPatientDraft = {
                ...nextPatientDraft,
                unmatchedHighlightFields: mergedUnmatched,
              };
            }
            displayTokens = [
              ...tokenizedPrefix.tokens,
              ...medTokens,
              ...tokenizedSuffix.tokens,
            ];
          }
          medResult = {
            ...rawMedResult,
            rawText: parsedSections.rawSanitized,
            normalizedNoteText: finalNoteDisplayText,
            displayTokens,
          };
        }

        // Re-check guard before overwriting state if another draft opened concurrently.
        if (liveDraftRef.current.extracted !== null) {
          return null;
        }
        // Keep wake listening paused as soon as an unresolved draft opens.
        await pauseKwsForReadback();
        setExtracted(medResult);
        setPatientDraft(nextPatientDraft);
        setSectionUnclearReason(nextUnclearReason);
        setSealedSuccess(null);
        setSealedPatientSummary(null);

        const initialItems = medInputText.trim()
          ? buildDraftItemsFromExtraction(medResult)
          : [];
        const initialUnassigned = medResult.unassignedQuantities || [];
        const hasAnyDoseCandidate = initialItems.some(
          (item) => item.treatment.trim() && item.dose && item.unit
        );

        let itemWarnings: string[][] = initialItems.map(() => []);
        if (hasAnyDoseCandidate) {
          const [records, latestProfile] = await Promise.all([
            activePatientId ? getEntriesByPatient(activePatientId) : getAllRecords(),
            !embeddedUnifiedMode && patientProfile
              ? Promise.resolve(patientProfile)
              : activePatientId
              ? getPatientClinicalProfile(activePatientId, activeEncounterId).catch(
                  () => patientProfile
                )
              : Promise.resolve(patientProfile),
          ]);
          itemWarnings = resolveBatchItemSafety(
            initialItems,
            records,
            latestProfile ?? null,
            parsedSections.patientDraft
          );
        }

        const populatedItems = initialItems.map((item, idx) => ({
          ...item,
          safetyWarnings: itemWarnings[idx] || [],
          safetyAcknowledged: false,
        }));

        setDraftItems(populatedItems);
        setUnassignedQuantities(initialUnassigned);

        const primary = populatedItems[0];
        return {
          transcript: medResult.normalizedNoteText || medResult.rawText,
          items: populatedItems.map((it) => ({
            id: it.id,
            treatment: it.treatment,
            brandSpoken: it.brandSpoken,
            isProcedure: Boolean(it.isProcedure),
            dose: it.dose,
            unit: it.unit,
            doseFromBrand: it.doseFromBrand,
            route: it.route,
            reason: it.reason,
            administeredTime: it.administeredTime,
            additionalDetails: it.additionalDetails,
            negatedAlerts: it.negatedAlerts,
            safetyWarnings: it.safetyWarnings,
          })),
          unassignedQuantities: initialUnassigned,
          patientDetails: nextPatientDraft,
          sectionUnclearReason: nextUnclearReason,
          treatment: primary?.treatment || '',
          brandSpoken: primary?.brandSpoken,
          isProcedure: Boolean(primary?.isProcedure),
          dose: primary?.dose || '',
          unit: primary?.unit || null,
          doseFromBrand: Boolean(primary?.doseFromBrand),
          route: primary?.route || null,
          reason: primary?.reason || null,
          administeredTime: primary?.administeredTime || medResult.administeredAt,
          additionalDetails: primary?.additionalDetails || '',
          negatedAlerts: primary?.negatedAlerts || [],
          safetyWarnings: primary?.safetyWarnings || [],
        };
      } catch (err) {
        console.error('Error in edge NER extraction:', err);
        return null;
      } finally {
        setIsProcessingAI(false);
      }
    },
    [activePatientId, activeEncounterId, embeddedUnifiedMode, patientProfile]
  );

  const finishRecordingAndTranscribe = useCallback(async () => {
    clearWakeAutoStopTimer();
    const origin = recordingOriginRef.current;
    const captureIntent = voiceCaptureIntentRef.current;
    recordingOriginRef.current = 'manual';
    voiceCaptureIntentRef.current = 'dictation';
    setIsListening(false);
    setIsListeningForSpelling(false);
    setIsTranscribing(true);
    setSpeechError(null);

    let extractedSnapshot: DraftReadbackSnapshot | null = null;
    let spellingFailureNotice: string | null = null;
    try {
      const { text, latencyMs, durationSec, model } = await stopAndTranscribe();
      console.info('[F2R MedASR STT]', {
        model,
        latencyMs,
        durationSec: Number(durationSec.toFixed(2)),
        hasText: Boolean(text),
        intent: captureIntent,
      });

      if (captureIntent === 'spell_name') {
        const currentDraft = liveDraftRef.current.patientDraft;
        const basePatientDraft: DraftPatientDetailsState = currentDraft || {
          active: true,
          fullName: '',
          identificationStatus: 'Identified',
          age: null,
          ageUnit: 'years',
          weightKg: null,
          gender: '',
          chiefComplaint: '',
          emergencyType: '',
          knownAllergies: '',
          consciousnessLevel: 'Unknown',
          paramedicAssessmentNotes: '',
          touchedFields: [],
          nameVerified: false,
          nameWasSpelled: false,
          nameLetters: [],
          spellingUnclear: false,
          unclearReason: null,
          sourceText: '',
        };

        if (!text) {
          spellingFailureNotice =
            'No letters heard — tap Spell the Name, type manually, or mark Unidentified.';
          setSpeechError(spellingFailureNotice);
        } else {
          const parsedSpelling = parseSpelledNameTranscript(text);
          const nextTouched = new Set<PatientDraftFieldKey>(basePatientDraft.touchedFields);
          if (parsedSpelling.isClear && parsedSpelling.spelledText) {
            nextTouched.add('fullName');
            nextTouched.add('identificationStatus');
          }

          const nextPatientDraft: DraftPatientDetailsState = {
            ...basePatientDraft,
            active: true,
            fullName:
              parsedSpelling.isClear && parsedSpelling.spelledText
                ? parsedSpelling.spelledText
                : basePatientDraft.fullName,
            identificationStatus:
              parsedSpelling.isClear && parsedSpelling.spelledText
                ? 'Identified'
                : basePatientDraft.identificationStatus,
            touchedFields: Array.from(nextTouched),
            nameVerified: parsedSpelling.isClear,
            nameWasSpelled: parsedSpelling.isClear && parsedSpelling.letters.length > 0,
            nameLetters: parsedSpelling.letters,
            spellingUnclear: !parsedSpelling.isClear,
            nameCorrected: false,
            nameUncertain: !parsedSpelling.isClear,
            nameUncertaintyReason: parsedSpelling.isClear ? null : parsedSpelling.unclearReason,
            spellingRawTranscript: text,
            unclearReason: null,
          };

          setPatientDraft(nextPatientDraft);
          if (parsedSpelling.isClear) {
            setSectionUnclearReason(null);
            setSpeechError(null);
          } else {
            setSpeechError(
              parsedSpelling.unclearReason ||
                'Name spelling was unclear — spell again, edit manually, or mark Unidentified.'
            );
          }

          extractedSnapshot = {
            ...buildSnapshotFromLiveRefs(),
            patientDetails: nextPatientDraft,
            sectionUnclearReason: null,
          };
        }
      } else if (text) {
        setInputText(text);
        if (origin === 'wake' && isCaptureActiveRef.current) {
          extractedSnapshot = await extractIntoDraft(text);
        }
      } else {
        setSpeechError('No audio detected — check microphone input');
      }
    } catch (err) {
      console.warn('MedASR transcription error:', err);
      const message =
        err instanceof Error && err.message
          ? err.message
          : "Voice isn't available right now, type your note instead";
      if (!isCaptureActiveRef.current || message === 'Recording cancelled.') {
        return;
      }
      if (captureIntent === 'spell_name') {
        spellingFailureNotice = message;
      }
      setSpeechError(message);
    } finally {
      setIsTranscribing(false);
    }

    if (!isCaptureActiveRef.current) {
      return;
    }

    if (captureIntent === 'spell_name') {
      if (extractedSnapshot) {
        await runDraftReadbackAndCommands(extractedSnapshot);
        return;
      }
      if (liveDraftRef.current.extracted !== null) {
        await speakNoticeAndResumeCommands(
          spellingFailureNotice ||
            'Could not capture the spelled name cleanly. Edit manually on screen, mark Unidentified, or say Spell the name again.',
          spellingFailureNotice ||
            'Name spelling not captured — edit manually, mark Unidentified, or say Spell the name again.',
          'patientDetails',
          null
        );
        return;
      }
    }

    if (origin === 'wake' && extractedSnapshot) {
      await runDraftReadbackAndCommands(extractedSnapshot);
      return;
    }

    if (liveDraftRef.current.extracted !== null) {
      await pauseKwsForReadback();
      return;
    }

    await resumeKwsAfterRecording();
  }, [
    buildSnapshotFromLiveRefs,
    clearWakeAutoStopTimer,
    extractIntoDraft,
    runDraftReadbackAndCommands,
    speakNoticeAndResumeCommands,
  ]);

  const finishRecordingRef = useRef<() => Promise<void>>(finishRecordingAndTranscribe);
  useEffect(() => {
    finishRecordingRef.current = finishRecordingAndTranscribe;
  });

  const startVoiceNameSpelling = useCallback(async () => {
    if (
      !isCaptureActiveRef.current ||
      liveDraftRef.current.extracted === null ||
      liveDraftRef.current.isSealing ||
      isListeningRef.current ||
      isStartingMicRef.current ||
      isTranscribingRef.current
    ) {
      return;
    }

    const current = await inspectMedAsrReadiness();
    if (current.status !== 'offline_ready') {
      setSpeechError(
        'Offline speech engine is not ready — edit the patient name directly on screen or mark Unidentified.'
      );
      return;
    }

    const sessionId = ++readbackSessionRef.current;
    clearVoiceWorkflowTimers();
    cancelLocalSpeech();
    await pauseKwsForReadback();
    if (sessionId !== readbackSessionRef.current || !isCaptureActiveRef.current) {
      return;
    }

    setSpeechError(null);
    setActiveReadbackField('patientDetails');
    setActiveReadbackItemId(null);
    voicePhaseRef.current = 'speaking_readback';
    setVoicePhase('speaking_readback');

    const isPromptCancelled = () =>
      sessionId !== readbackSessionRef.current || !isCaptureActiveRef.current;

    const voice = await resolveLocalSpeechVoice(900, isPromptCancelled);
    if (isPromptCancelled()) return;

    if (voice) {
      try {
        await speakWithLocalVoice({
          text: 'Spell the name clearly, or say A as in Apple.',
          voice,
          isCancelled: isPromptCancelled,
        });
      } catch {
        // Proceed with voice spelling even if TTS prompt could not speak
      }
      if (isPromptCancelled()) return;
      await waitBriefly(150);
      if (isPromptCancelled()) return;
    }

    voicePhaseRef.current = 'idle';
    setVoicePhase('idle');
    recordingOriginRef.current = 'manual';
    voiceCaptureIntentRef.current = 'spell_name';
    setIsListeningForSpelling(true);
    setIsStartingMic(true);

    try {
      let sharedStream: MediaStream | null = null;
      if (
        kwsState.enabled &&
        (kwsState.status === 'listening' || kwsState.status === 'paused')
      ) {
        sharedStream = await pauseKwsForManualRecording();
      }
      await startRecording(
        sharedStream
          ? { existingRawStream: sharedStream, keepRawStreamOnFinish: true }
          : undefined
      );
      if (!isCaptureActiveRef.current || liveDraftRef.current.extracted === null) {
        cancelRecording();
        voiceCaptureIntentRef.current = 'dictation';
        setIsListeningForSpelling(false);
        return;
      }
      setIsListening(true);
      attachSilenceAutoStop(() => finishRecordingRef.current(), {
        noSpeechMs: 6500,
        pauseHangoverMs: 2000,
        maxDurationMs: 22000,
      });
    } catch (err) {
      clearWakeAutoStopTimer();
      cancelRecording();
      setIsListening(false);
      setIsListeningForSpelling(false);
      voiceCaptureIntentRef.current = 'dictation';
      const msg =
        err instanceof Error && err.message
          ? err.message
          : 'Unable to listen for name spelling — edit the name field on screen instead.';
      setSpeechError(msg);
      await pauseKwsForReadback();
    } finally {
      setIsStartingMic(false);
    }
  }, [
    attachSilenceAutoStop,
    clearVoiceWorkflowTimers,
    clearWakeAutoStopTimer,
    kwsState.enabled,
    kwsState.status,
  ]);

  useEffect(() => {
    setKwsCommandHandler(async (command) => {
      if (!isCaptureActiveRef.current || voicePhaseRef.current !== 'listening_commands') {
        return;
      }

      clearVoiceWorkflowTimers();
      setSpeechError(null);
      readbackSessionRef.current += 1;

      if (command === 'Repeat details') {
        await runDraftReadbackAndCommands(buildSnapshotFromLiveRefs());
        return;
      }

      if (command === 'Cancel entry') {
        voicePhaseRef.current = 'idle';
        setVoicePhase('idle');
        clearUnconfirmedDraft();
        setSpeechError(null);
        await resumeKwsAfterRecording();
        return;
      }

      if (command === 'Spell name') {
        await startVoiceNameSpelling();
        return;
      }

      if (command === 'Confirm entry') {
        const live = liveDraftRef.current;
        const hasUnresolvedQty = live.unassignedQuantities.some((q) => !q.resolved);
        const missingTreatmentItem = live.draftItems.find((i) => !i.treatment.trim());
        const unackWarningItem = live.draftItems.find(
          (i) => i.safetyWarnings.length > 0 && !i.safetyAcknowledged
        );
        const pDraft = live.patientDraft;

        // Enforce exact button validation and never set medication safety acknowledgement from voice.
        if (hasUnresolvedQty) {
          await speakNoticeAndResumeCommands(
            'Unassigned quantity requires manual review on screen. Resolve it on screen, then say Confirm entry again, or say Cancel entry.',
            'Resolve the unassigned quantity alert on screen first, then say Confirm entry again or use the buttons below.',
            'unassignedQuantities',
            null
          );
          return;
        }

        if ((live.draftItems.length === 0 && !pDraft?.active) || missingTreatmentItem) {
          await speakNoticeAndResumeCommands(
            'Medication or procedure name is required for every item. Complete it on screen, then say Confirm entry again, or say Cancel entry.',
            'Medication or procedure name is required for every item — complete it on screen, then say Confirm entry again or use the buttons below.',
            'treatment',
            missingTreatmentItem?.id ?? null
          );
          return;
        }

        if (unackWarningItem) {
          await speakNoticeAndResumeCommands(
            'On-screen safety acknowledgement is required. Check all safety boxes on screen, then say Confirm entry again, or say Cancel entry.',
            'Check all safety acknowledgement boxes on screen, then say Confirm entry again or confirm on screen.',
            'safetyWarnings',
            unackWarningItem.id
          );
          return;
        }

        if (!live.isSealing) {
          await handleConfirmEntryRef.current({ restoreCommandListeningOnError: true });
        }
      }
    });

    setKwsCommandUnrecognizedHandler(() => {
      if (!isCaptureActiveRef.current || voicePhaseRef.current !== 'listening_commands') {
        return;
      }
      if (unrecognizedCmdTimerRef.current !== null) {
        clearTimeout(unrecognizedCmdTimerRef.current);
      }
      setSpeechError(
        'Command not recognized — say "Confirm entry", "Cancel entry", or "Repeat details".'
      );
      unrecognizedCmdTimerRef.current = setTimeout(() => {
        unrecognizedCmdTimerRef.current = null;
        if (isCaptureActiveRef.current && voicePhaseRef.current === 'listening_commands') {
          setSpeechError((prev) =>
            prev?.startsWith('Command not recognized') ? null : prev
          );
        }
      }, 3500);
    });

    return () => {
      setKwsCommandHandler(null);
      setKwsCommandUnrecognizedHandler(null);
    };
  }, [
    buildSnapshotFromLiveRefs,
    clearUnconfirmedDraft,
    clearVoiceWorkflowTimers,
    runDraftReadbackAndCommands,
    speakNoticeAndResumeCommands,
    startVoiceNameSpelling,
  ]);

  useEffect(() => {
    setKwsWakeHandler(async ({ sharedStream, consumeLeadInSamples, onRecorderStarted }) => {
      if (
        !isCaptureActiveRef.current ||
        isListeningRef.current ||
        isStartingMicRef.current ||
        isTranscribingRef.current ||
        voicePhaseRef.current !== 'idle' ||
        liveDraftRef.current.extracted !== null
      ) {
        if (isCaptureActiveRef.current && voicePhaseRef.current === 'idle') {
          if (liveDraftRef.current.extracted !== null) {
            await pauseKwsForReadback();
          } else {
            await resumeKwsAfterRecording();
          }
        }
        return;
      }

      const currentMedAsr = await inspectMedAsrReadiness();
      if (
        currentMedAsr.status !== 'offline_ready' &&
        typeof navigator !== 'undefined' &&
        !navigator.onLine
      ) {
        setSpeechError(
          'Offline — connect once to download MedASR (~158 MB), or type your note instead.'
        );
        await resumeKwsAfterRecording();
        return;
      }

      recordingOriginRef.current = 'wake';
      setSpeechError(null);
      setIsStartingMic(true);
      try {
        await startRecording({
          existingRawStream: sharedStream,
          keepRawStreamOnFinish: true,
          consumeLeadInSamples,
          onRecorderStarted,
        });
        if (!isCaptureActiveRef.current) {
          cancelRecording();
          return;
        }
        setIsListening(true);
        attachSilenceAutoStop(finishRecordingAndTranscribe, {
          noSpeechMs: 6500,
          pauseHangoverMs: 2100,
          maxDurationMs: 30000,
        });
      } catch (err) {
        clearWakeAutoStopTimer();
        cancelRecording();
        setIsListening(false);
        const message =
          err instanceof Error && err.message
            ? err.message
            : "Voice isn't available right now, type your note instead";
        if (isCaptureActiveRef.current && message !== 'Recording cancelled.') {
          setSpeechError(message);
          await resumeKwsAfterRecording();
        }
      } finally {
        setIsStartingMic(false);
      }
    });

    return () => {
      setKwsWakeHandler(null);
    };
  }, [attachSilenceAutoStop, clearWakeAutoStopTimer, finishRecordingAndTranscribe]);

  const isPreparingSpeech =
    medAsrState.status === 'downloading' || medAsrState.status === 'initializing';
  const isPreparingKws =
    kwsState.status === 'downloading' || kwsState.status === 'initializing';
  const isKwsCachedOrReady =
    kwsState.status === 'offline_ready' ||
    kwsState.status === 'listening' ||
    kwsState.status === 'paused';
  const isOfflineKwsUnavailable =
    hasInspectedKws && !isOnline && !isKwsCachedOrReady;

  // Automatically manage KWS standby while Capture is open & visible:
  // never run wake listening while an unresolved draft is open.
  useEffect(() => {
    if (!hasInspectedKws || !isCapturePageActive) {
      return;
    }

    if (micPermission === 'denied') {
      if (kwsState.enabled) {
        void disableHandsFreeWake();
      }
      return;
    }

    if (extracted !== null) {
      if (voicePhase === 'idle' && kwsState.enabled && kwsState.keywordMode === 'wake') {
        if (kwsState.status === 'listening') {
          void pauseKwsForReadback();
        } else if (kwsState.status === 'downloading' || kwsState.status === 'initializing') {
          void disableHandsFreeWake();
        }
      }
      return;
    }

    if (micPermission !== 'granted') {
      return;
    }

    if (
      isListening ||
      isStartingMic ||
      isTranscribing ||
      isPreparingSpeech ||
      voicePhase !== 'idle' ||
      isAutoStartingRef.current ||
      autoStartBlockedRef.current
    ) {
      return;
    }

    if (isOfflineKwsUnavailable) {
      return;
    }

    if (
      !kwsState.enabled &&
      (kwsState.status === 'off' ||
        kwsState.status === 'offline_ready' ||
        kwsState.status === 'needs_download')
    ) {
      isAutoStartingRef.current = true;
      void enableHandsFreeWake()
        .catch((err) => {
          const message = err instanceof Error ? err.message : String(err);
          const expectedStop =
            !isCaptureActiveRef.current ||
            manualInterruptingKwsRef.current ||
            message === 'Wake listening stopped.';
          if (!expectedStop) {
            autoStartBlockedRef.current = true;
            void refreshMicPermission(
              false,
              err instanceof DOMException &&
                (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')
            );
          }
        })
        .finally(() => {
          isAutoStartingRef.current = false;
        });
    }
  }, [
    hasInspectedKws,
    isCapturePageActive,
    micPermission,
    extracted,
    isListening,
    isStartingMic,
    isTranscribing,
    isPreparingSpeech,
    voicePhase,
    isOfflineKwsUnavailable,
    kwsState.enabled,
    kwsState.status,
    kwsState.keywordMode,
    refreshMicPermission,
  ]);

  const hasOpenDraft = extracted !== null;
  const loadedMb = Math.round(medAsrState.loadedBytes / (1024 * 1024));
  const totalMb = Math.max(1, Math.round(medAsrState.totalBytes / (1024 * 1024)));
  const kwsLoadedMb = Math.round(kwsState.loadedBytes / (1024 * 1024));
  const kwsTotalMb = Math.max(1, Math.round(kwsState.totalBytes / (1024 * 1024)));

  const speechStatusPillText = isListening
    ? 'Recording'
    : isTranscribing
    ? 'Transcribing...'
    : voicePhase === 'speaking_readback'
    ? 'Reading Draft...'
    : voicePhase === 'listening_commands'
    ? 'Say Command'
    : hasOpenDraft
    ? 'Draft Open'
    : medAsrState.status === 'downloading'
    ? `Downloading ${medAsrState.progress}%`
    : medAsrState.status === 'initializing'
    ? 'Loading Offline Speech...'
    : kwsState.enabled && kwsState.status === 'listening'
    ? 'Listening: "Hey Meddy"'
    : kwsState.status === 'downloading'
    ? `Downloading Wake ${kwsState.progress}%`
    : kwsState.status === 'initializing'
    ? 'Loading Hey Meddy...'
    : micPermission === 'denied'
    ? 'Mic Blocked'
    : medAsrState.status === 'offline_ready'
    ? 'Offline Speech Ready'
    : medAsrState.status === 'needs_download'
    ? 'Model Download Needed'
    : medAsrState.status === 'error'
    ? 'Speech Unavailable'
    : 'Checking Speech...';

  const speechStatusPillClass = isListening
    ? 'bg-rose-50 text-rose-700 border-rose-200'
    : isTranscribing ||
      isPreparingSpeech ||
      isPreparingKws ||
      voicePhase === 'speaking_readback'
    ? 'bg-sky-50 text-sky-700 border-sky-200'
    : voicePhase === 'listening_commands' ||
      (!hasOpenDraft && kwsState.enabled && kwsState.status === 'listening') ||
      (!hasOpenDraft && medAsrState.status === 'offline_ready')
    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
    : hasOpenDraft ||
      medAsrState.status === 'needs_download' ||
      medAsrState.status === 'error' ||
      micPermission === 'denied'
    ? 'bg-amber-50 text-amber-800 border-amber-200'
    : 'bg-white text-slate-600 border-slate-200/80';

  const speechStatusDotClass = isListening
    ? 'bg-rose-500 animate-ping'
    : isTranscribing ||
      isPreparingSpeech ||
      isPreparingKws ||
      voicePhase === 'speaking_readback'
    ? 'bg-sky-500 animate-pulse'
    : voicePhase === 'listening_commands' ||
      (!hasOpenDraft && kwsState.enabled && kwsState.status === 'listening')
    ? 'bg-emerald-500 animate-pulse'
    : !hasOpenDraft && medAsrState.status === 'offline_ready'
    ? 'bg-emerald-500'
    : hasOpenDraft ||
      medAsrState.status === 'needs_download' ||
      medAsrState.status === 'error' ||
      micPermission === 'denied'
    ? 'bg-amber-500'
    : 'bg-slate-400';

  const toggleListening = async () => {
    if (isTranscribing || isPreparingSpeech || isStartingMic) return;

    // Preserve tap-to-stop for an already active recording.
    if (isListening) {
      await finishRecordingAndTranscribe();
      return;
    }

    // Allow tapping the mic during readback to skip the rest of speech and enter
    // command listening cleanly without altering the open draft or starting dictation.
    if (voicePhaseRef.current === 'speaking_readback') {
      cancelReadbackAndCommandFlow();
      const commandStarted = await startKwsCommandListening().catch(() => false);
      if (commandStarted && isCaptureActiveRef.current) {
        voicePhaseRef.current = 'listening_commands';
        setVoicePhase('listening_commands');
        setSpeechError(
          'Readback paused — say "Confirm entry", "Cancel entry", or "Repeat details", or review on screen.'
        );
      } else {
        await pauseKwsForReadback();
        setSpeechError(
          'Readback paused and command listening is unavailable — review, confirm, or cancel the open draft on screen.'
        );
      }
      return;
    }

    // Prevent starting a new manual recording while an unresolved draft is open.
    if (hasOpenDraft || liveDraftRef.current.extracted !== null) {
      setSpeechError(
        voicePhaseRef.current === 'listening_commands'
          ? 'Draft open — say "Confirm entry", "Cancel entry", or "Repeat details", or confirm/cancel on screen before recording again.'
          : 'Confirm or cancel the open draft before starting another recording.'
      );
      return;
    }

    if (voicePhaseRef.current !== 'idle') {
      cancelReadbackAndCommandFlow();
    }

    recordingOriginRef.current = 'manual';
    setSpeechError(null);
    try {
      const current = await inspectMedAsrReadiness();
      if (current.status !== 'offline_ready') {
        await prepareMedAsr();
        return;
      }

      setIsStartingMic(true);
      let sharedStream: MediaStream | null = null;
      if (
        kwsState.enabled &&
        (kwsState.status === 'listening' || kwsState.status === 'paused')
      ) {
        sharedStream = await pauseKwsForManualRecording();
      } else if (isPreparingKws) {
        manualInterruptingKwsRef.current = true;
        await disableHandsFreeWake();
        manualInterruptingKwsRef.current = false;
      }

      await startRecording(
        sharedStream
          ? { existingRawStream: sharedStream, keepRawStreamOnFinish: true }
          : undefined
      );
      setIsListening(true);
      autoStartBlockedRef.current = false;
      void refreshMicPermission(true, false);

      if (!current.modelLoadedInWorker) {
        void prepareMedAsr().catch((err) => {
          cancelRecording();
          setIsListening(false);
          if (isCaptureActiveRef.current) {
            if (liveDraftRef.current.extracted !== null) {
              void pauseKwsForReadback();
            } else {
              void resumeKwsAfterRecording();
            }
          }
          const msg =
            err instanceof Error && err.message
              ? err.message
              : "Offline speech engine couldn't load — type your note instead";
          setSpeechError(msg);
        });
      }
    } catch (err) {
      console.warn('Start microphone error:', err);
      cancelRecording();
      setIsListening(false);
      const isDenied =
        err instanceof DOMException &&
        (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError');
      if (isDenied) {
        void refreshMicPermission(false, true);
      }
      if (isCaptureActiveRef.current && !isDenied) {
        if (liveDraftRef.current.extracted !== null) {
          void pauseKwsForReadback();
        } else {
          void resumeKwsAfterRecording();
        }
      }
      const message = isDenied
        ? 'Microphone permission denied — allow microphone access in your browser site settings for voice & "Hey Meddy".'
        : err instanceof Error && err.message
        ? err.message
        : "Voice isn't available right now, type your note instead";
      setSpeechError(message);
    } finally {
      setIsStartingMic(false);
    }
  };

  // Process typed or dictated note through In-Browser Edge AI NER
  const handleProcessNote = async (textToProcess?: string) => {
    if (hasOpenDraft || liveDraftRef.current.extracted !== null) {
      setSpeechError(
        'Confirm or cancel the open draft before processing another note.'
      );
      return;
    }

    if (isProcessingAI) {
      return;
    }

    const rawInput = textToProcess !== undefined ? textToProcess : inputText;
    const text = stripVerifiedNonSpeechTags(rawInput);
    if (textToProcess === undefined && text !== rawInput) {
      setInputText(text);
    }
    if (!text) return;

    cancelReadbackAndCommandFlow();

    if (isListening) {
      clearWakeAutoStopTimer();
      recordingOriginRef.current = 'manual';
      cancelRecording();
      setIsListening(false);
    }

    await extractIntoDraft(text);
  };

  const handleSelectQuickTemplate = (templateText: string) => {
    if (hasOpenDraft || liveDraftRef.current.extracted !== null) {
      setSpeechError(
        'Confirm or cancel the open draft before selecting another example.'
      );
      return;
    }
    if (isProcessingAI) {
      return;
    }
    setInputText(templateText);
    void handleProcessNote(templateText);
  };

  const draftSafetySignature = JSON.stringify({
    items: draftItems.map((it) => ({
      id: it.id,
      t: it.treatment.trim(),
      d: it.dose.trim(),
      u: it.unit,
      r: it.route,
      re: it.reason,
      at: it.administeredTime,
    })),
    patientOverlay: patientDraft?.active
      ? {
          age: patientDraft.age,
          ageUnit: patientDraft.ageUnit,
          weightKg: patientDraft.weightKg,
          touched: patientDraft.touchedFields,
        }
      : null,
  });

  // Re-check safety across persisted patient records AND sibling items in the open batch draft
  useEffect(() => {
    const parsedState = JSON.parse(draftSafetySignature) as {
      items: Array<{
        id: string;
        t: string;
        d: string;
        u: MedUnit | null;
        r: MedRoute | null;
        re: MedReason | null;
        at: string;
      }>;
      patientOverlay: {
        age: number | null;
        ageUnit: 'years' | 'months';
        weightKg: number | null;
        touched: PatientDraftFieldKey[];
      } | null;
    };
    const parsedSignature = parsedState.items;
    if (parsedSignature.length === 0) return;

    const draftOverlay: DraftPatientDetailsState | null = parsedState.patientOverlay
      ? {
          active: true,
          fullName: '',
          identificationStatus: 'Identified',
          age: parsedState.patientOverlay.age,
          ageUnit: parsedState.patientOverlay.ageUnit,
          weightKg: parsedState.patientOverlay.weightKg,
          gender: '',
          chiefComplaint: '',
          emergencyType: '',
          knownAllergies: '',
          consciousnessLevel: 'Unknown',
          paramedicAssessmentNotes: '',
          touchedFields: parsedState.patientOverlay.touched,
          nameVerified: false,
          nameWasSpelled: false,
          nameLetters: [],
          spellingUnclear: false,
          unclearReason: null,
          sourceText: '',
        }
      : null;

    let isMounted = true;
    const hasAnyCandidate = parsedSignature.some((it) => it.t && it.d && it.u);
    const snapshotForSafety: DraftInterventionItemState[] = parsedSignature.map((it) => ({
      id: it.id,
      treatment: it.t,
      dose: it.d,
      unit: it.u,
      doseFromBrand: false,
      route: it.r,
      reason: it.re,
      administeredTime: it.at,
      additionalDetails: '',
      negatedAlerts: [],
      safetyWarnings: [],
      safetyAcknowledged: false,
    }));

    const safetyPromise = !hasAnyCandidate
      ? Promise.resolve(parsedSignature.map(() => [] as string[]))
      : Promise.all([
          activePatient?.id ? getEntriesByPatient(activePatient.id) : getAllRecords(),
          !embeddedUnifiedMode && patientProfile
            ? Promise.resolve(patientProfile)
            : activePatient?.id
            ? getPatientClinicalProfile(activePatient.id, activePatient.encounterId).catch(
                () => patientProfile
              )
            : Promise.resolve(patientProfile),
        ]).then(([records, latestProfile]) =>
          resolveBatchItemSafety(
            snapshotForSafety,
            records,
            latestProfile ?? null,
            draftOverlay
          )
        );

    void safetyPromise.then((computedWarnings) => {
      if (!isMounted) return;
      const warnById = new Map<string, string[]>(
        parsedSignature.map((sigItem, idx) => [sigItem.id, computedWarnings[idx] || []])
      );
      setDraftItems((prev) => {
        let changed = false;
        const next = prev.map((item) => {
          const nextWarn = warnById.get(item.id) ?? item.safetyWarnings;
          const prevKey = item.safetyWarnings.join('\n');
          const nextKey = nextWarn.join('\n');
          if (prevKey !== nextKey) {
            changed = true;
            return {
              ...item,
              safetyWarnings: nextWarn,
              safetyAcknowledged: false,
            };
          }
          return item;
        });
        return changed ? next : prev;
      });
    });

    return () => {
      isMounted = false;
    };
  }, [
    draftSafetySignature,
    activePatient?.id,
    activePatient?.encounterId,
    embeddedUnifiedMode,
    patientProfile,
  ]);

  const handleUpdatePatientDraft = (
    patch: Partial<DraftPatientDetailsState>,
    touchField?: PatientDraftFieldKey
  ) => {
    if (voicePhaseRef.current === 'speaking_readback') {
      cancelReadbackAndCommandFlow();
    }
    if (touchField) {
      setSectionUnclearReason(null);
    }
    setPatientDraft((prev) => {
      if (!prev) return prev;
      const nextTouched = touchField
        ? Array.from(new Set([...prev.touchedFields, touchField]))
        : prev.touchedFields;
      return {
        ...prev,
        ...patch,
        touchedFields: nextTouched,
        unclearReason: touchField ? null : prev.unclearReason,
      };
    });
  };

  const handleMarkPatientUnidentified = () => {
    if (voicePhaseRef.current === 'speaking_readback') {
      cancelReadbackAndCommandFlow();
    }
    setSectionUnclearReason(null);
    setPatientDraft((prev) => {
      if (!prev) return prev;
      const nextTouched = Array.from(
        new Set<PatientDraftFieldKey>([
          ...prev.touchedFields,
          'identificationStatus',
          'fullName',
        ])
      );
      return {
        ...prev,
        fullName: '',
        identificationStatus: 'Unidentified',
        nameVerified: false,
        nameWasSpelled: false,
        nameLetters: [],
        spellingUnclear: false,
        unclearReason: null,
        touchedFields: nextTouched,
      };
    });
  };

  const handleUpdateDraftItem = (
    itemId: string,
    patch: Partial<DraftInterventionItemState>
  ) => {
    if (voicePhaseRef.current === 'speaking_readback') {
      cancelReadbackAndCommandFlow();
    }
    if (patch.treatment !== undefined) {
      setSectionUnclearReason(null);
    }
    setDraftItems((prev) =>
      prev.map((it) => (it.id === itemId ? { ...it, ...patch } : it))
    );
  };

  const handleAddDraftItem = () => {
    if (voicePhaseRef.current === 'speaking_readback') {
      cancelReadbackAndCommandFlow();
    }
    const defaultTime = draftItems[0]?.administeredTime || new Date().toISOString();
    setDraftItems((prev) => [
      ...prev,
      {
        id: `item-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        treatment: '',
        dose: '',
        unit: null,
        doseFromBrand: false,
        route: null,
        reason: null,
        administeredTime: defaultTime,
        additionalDetails: '',
        negatedAlerts: [],
        safetyWarnings: [],
        safetyAcknowledged: false,
        isProcedure: false,
        procedureName: null,
      },
    ]);
  };

  const handleRemoveDraftItem = (itemId: string) => {
    if (voicePhaseRef.current === 'speaking_readback') {
      cancelReadbackAndCommandFlow();
    }
    setDraftItems((prev) => (prev.length > 1 ? prev.filter((it) => it.id !== itemId) : prev));
  };

  const handlePromoteUnassignedQuantity = (unassignedId: string) => {
    const qty = unassignedQuantities.find((q) => q.id === unassignedId);
    if (!qty) return;
    if (voicePhaseRef.current === 'speaking_readback') {
      cancelReadbackAndCommandFlow();
    }
    const defaultTime = draftItems[0]?.administeredTime || new Date().toISOString();
    setUnassignedQuantities((prev) =>
      prev.map((q) => (q.id === unassignedId ? { ...q, resolved: true } : q))
    );
    setDraftItems((prev) => [
      ...prev,
      {
        id: `item-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        treatment: '',
        dose: String(qty.value),
        unit: qty.unit,
        doseFromBrand: false,
        route: null,
        reason: null,
        administeredTime: defaultTime,
        additionalDetails: '',
        negatedAlerts: [],
        safetyWarnings: [],
        safetyAcknowledged: false,
        isProcedure: false,
        procedureName: null,
      },
    ]);
  };

  const handleAssignQuantityToItem = (unassignedId: string, itemId: string) => {
    const qty = unassignedQuantities.find((q) => q.id === unassignedId);
    if (!qty) return;
    if (voicePhaseRef.current === 'speaking_readback') {
      cancelReadbackAndCommandFlow();
    }
    setUnassignedQuantities((prev) =>
      prev.map((q) => (q.id === unassignedId ? { ...q, resolved: true } : q))
    );
    setDraftItems((prev) =>
      prev.map((it) =>
        it.id === itemId
          ? {
              ...it,
              dose: String(qty.value),
              unit: qty.unit,
              doseFromBrand: false,
            }
          : it
      )
    );
  };

  const handleDismissUnassignedQuantity = (unassignedId: string) => {
    if (voicePhaseRef.current === 'speaking_readback') {
      cancelReadbackAndCommandFlow();
    }
    setUnassignedQuantities((prev) =>
      prev.map((q) => (q.id === unassignedId ? { ...q, resolved: true } : q))
    );
  };

  // CLOSED-LOOP VALIDATION: ATOMIC BATCH + PATIENT DETAILS CONFIRMATION
  const handleConfirmEntry = async (options?: {
    restoreCommandListeningOnError?: boolean;
  }): Promise<boolean> => {
    const hasMedItems = draftItems.length > 0;
    const hasPatientDraft = Boolean(patientDraft?.active);
    if (!hasMedItems && !hasPatientDraft) return false;
    if (unassignedQuantities.some((q) => !q.resolved)) return false;
    if (hasMedItems && draftItems.some((item) => !item.treatment.trim())) return false;
    if (draftItems.some((item) => item.safetyWarnings.length > 0 && !item.safetyAcknowledged)) {
      return false;
    }

    const shouldRestoreCommandMode =
      Boolean(options?.restoreCommandListeningOnError) ||
      voicePhaseRef.current === 'listening_commands';

    if (voicePhaseRef.current !== 'idle') {
      cancelReadbackAndCommandFlow();
      await pauseKwsForReadback();
    }

    setIsSealing(true);
    try {
      if (!activePatient?.id) {
        throw new Error('No active patient chart selected.');
      }
      const patientId = activePatient.id;
      const encounterId = activePatient.encounterId || patientId;
      const confirmedDraftName =
        hasPatientDraft && patientDraft
          ? patientDraft.identificationStatus === 'Unidentified' ||
            patientDraft.nameUncertain ||
            patientDraft.spellingUnclear
            ? ''
            : patientDraft.touchedFields.includes('fullName')
            ? patientDraft.fullName.trim()
            : ''
          : '';
      const patientLabel = confirmedDraftName
        ? `${confirmedDraftName} (${patientId})`
        : hasPatientDraft &&
          patientDraft?.identificationStatus === 'Unidentified' &&
          patientDraft.touchedFields.includes('identificationStatus')
        ? patientId === 'PAT-001'
          ? 'Patient 1'
          : `Patient ${patientId.replace(/^PAT-0*/, '')}`
        : activePatient.label || patientId;
      const unitInfo = activePatient.unitInfo || 'MEDIC-04 · ALS Rescue';

      const latestExisting = await getLatestRecord(patientId);
      let runningPrevHash = latestExisting
        ? latestExisting.hash
        : await getNextPreviousHash(patientId);
      const expectedPrevHash = runningPrevHash;
      const baseNowMs = Math.max(Date.now(), (latestExisting?.timestamp ?? 0) + 1);
      const capturedIso = extracted?.capturedAt || new Date(baseNowMs).toISOString();
      const captureGroupId = `grp-${baseNowMs}-${Math.random().toString(36).slice(2, 8)}`;

      const batchRecords: ConfirmedRecord[] = [];
      for (let i = 0; i < draftItems.length; i += 1) {
        const item = draftItems[i];
        const treatment = item.treatment.trim();
        const numDose = parseFloat(item.dose);
        const hasNumericDose = !isNaN(numDose) && numDose > 0;
        const isProcLexicon = PROCEDURE_LEXICON.some(
          (p) =>
            p.canonical.toLowerCase() === treatment.toLowerCase() ||
            p.aliases.some((alias) => treatment.toLowerCase().includes(alias))
        );

        const isProc = Boolean(!hasNumericDose && (isProcLexicon || item.isProcedure));
        const finalUnit: MedUnit = hasNumericDose ? (item.unit || 'mg') : 'N/A';
        const finalRoute: MedRoute = item.route?.trim() ? item.route.trim() : 'N/A';
        const finalDose: number = hasNumericDose ? numDose : isProc ? 1 : 0;
        const finalReason: MedReason =
          item.reason?.trim() || (isProc ? 'cardiac arrest' : 'other medical');
        const trimmedDetails = item.additionalDetails.trim();

        const timestamp = baseNowMs + i;
        const hlcTimestamp = nextHLCTimestamp(timestamp);
        const recordId = `rec-${timestamp}-${i}-${Math.random().toString(36).substring(2, 6)}`;
        const finalAdminAt = item.administeredTime || new Date(timestamp).toISOString();
        const routeText = finalRoute !== 'N/A' ? ` via ${finalRoute}` : '';
        const doseText = finalUnit !== 'N/A' ? ` ${finalDose} ${finalUnit}` : '';
        const noteText =
          (extracted?.rawText || inputText || '').trim() ||
          (isProc
            ? `Performed ${treatment}`
            : `Administered${doseText} ${treatment}${routeText}`);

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
          captureGroupId,
          eventId,
          hlcTimestamp,
          patientId,
          encounterId,
          patientLabel,
          unitInfo,
          intervention: treatment,
          drug: treatment,
          brandSpoken: item.brandSpoken,
          drugCode: item.drugCode,
          dose: finalDose,
          unit: finalUnit,
          route: finalRoute,
          reason: finalReason,
          isProcedure: isProc,
          procedureName: isProc ? treatment : null,
          additionalDetails: trimmedDetails || undefined,
          administeredAt: finalAdminAt,
          capturedAt: capturedIso,
          rawText: noteText,
          previousHash: runningPrevHash,
        };

        const hash = await calculateRecordHash(baseRecord);
        runningPrevHash = hash;

        const fhirResource = buildFHIRMedicationAdministration({
          ...baseRecord,
          hash,
          timestamp,
          safetyWarnings: item.safetyWarnings,
          safetyAcknowledged: item.safetyAcknowledged,
          syncStatus: 'PENDING',
          edReconciled: false,
          isReconciled: false,
        });

        batchRecords.push({
          ...baseRecord,
          hash,
          timestamp,
          safetyWarnings: item.safetyWarnings,
          safetyAcknowledged: item.safetyAcknowledged,
          fhirResource,
          extractionSource:
            extracted?.engine === 'onnx'
              ? 'ai-ner'
              : extracted
              ? 'fallback-parser'
              : 'manual',
          verifiedByParamedic: true,
          verifiedAt: new Date(timestamp).toISOString(),
          syncStatus: 'PENDING',
          edReconciled: false,
          isReconciled: false,
        });
      }

      // Prepare optional profile + pending quick vitals so EVERYTHING commits in one atomic transaction
      let profileToSave: PatientClinicalProfile | null | undefined = undefined;
      let addedQuickVitals = false;
      if (!embeddedUnifiedMode) {
        const parseNum = (v: string) => {
          const t = v.trim();
          if (!t) return null;
          const n = Number(t);
          return Number.isFinite(n) ? n : null;
        };
        const obs = {
          bloodPressureSystolic: parseNum(quickBpSys),
          bloodPressureDiastolic: parseNum(quickBpDia),
          heartRate: parseNum(quickHr),
          respiratoryRate: parseNum(quickRr),
          spo2: parseNum(quickSpo2),
          temperature: parseNum(quickTemp),
          temperatureUnit: 'C' as const,
          gcs: parseNum(quickGcs),
          bloodGlucose: null,
          source: 'manual' as const,
        };
        const hasVitals = Object.entries(obs).some(
          ([k, v]) => k !== 'temperatureUnit' && k !== 'source' && v !== null
        );
        if (hasVitals) {
          const baseProfile =
            patientProfile ||
            (await getPatientClinicalProfile(patientId, encounterId));
          const vitTime = new Date(baseNowMs);
          const vitIso = vitTime.toISOString();
          const newObs: VitalSignObservation = {
            ...obs,
            id: `vit-${baseNowMs}-${Math.random().toString(36).slice(2, 6)}`,
            recordedAt: vitIso,
            hlcTimestamp: nextHLCTimestamp(baseNowMs),
          };
          profileToSave = {
            ...baseProfile,
            vitals: [newObs, ...baseProfile.vitals],
          };
          addedQuickVitals = true;
        } else if (patientProfile) {
          profileToSave = patientProfile;
        }
      }

      if (hasPatientDraft && patientDraft) {
        const baseForDraft =
          profileToSave ||
          (!embeddedUnifiedMode && patientProfile ? patientProfile : null) ||
          (await getPatientClinicalProfile(patientId, encounterId));
        profileToSave = applyPatientDraftToProfile(baseForDraft, patientDraft);
      }

      const { persistedRecords, handover } = await saveBatchRecordsAndHandover({
        patientId,
        records: batchRecords,
        expectedPreviousHash: hasMedItems ? expectedPrevHash : undefined,
        profileToSave,
        handoverOptions: {
          submit: true,
          markVerified: true,
          broadcast: true,
        },
      });

      if (addedQuickVitals && profileToSave) {
        setPatientProfile(profileToSave);
        setQuickBpSys('');
        setQuickBpDia('');
        setQuickHr('');
        setQuickRr('');
        setQuickSpo2('');
        setQuickTemp('');
        setQuickGcs('');
      } else if (hasPatientDraft && profileToSave) {
        setPatientProfile(profileToSave);
      }

      if (onBatchSealed) {
        onBatchSealed({
          captureGroupId,
          records: persistedRecords,
          handover,
        });
      } else if (persistedRecords.length > 0) {
        onRecordSealed?.(persistedRecords[persistedRecords.length - 1]);
      }

      // Clear draft ONLY after full atomic transaction succeeded; then resume wake listening.
      const savedPatientBullets =
        hasPatientDraft && patientDraft ? formatSealedPatientSummary(patientDraft) : null;
      setSealedSuccess(persistedRecords);
      setSealedPatientSummary(
        savedPatientBullets && savedPatientBullets.length > 0
          ? savedPatientBullets
          : hasPatientDraft
          ? ['Patient chart details confirmed']
          : null
      );
      clearUnconfirmedDraft();
      setSpeechError(null);
      if (isCaptureActiveRef.current) {
        void resumeKwsAfterRecording();
      }
      return true;
    } catch (err) {
      console.error('Failed to confirm treatment batch:', err);
      setSpeechError(
        'Unable to save entries (no partial batch logged) — review, confirm, or cancel the open draft on screen.'
      );
      alert('Unable to save treatment entries. No partial records were saved — please try again.');
      if (shouldRestoreCommandMode && isCaptureActiveRef.current) {
        let restored = false;
        try {
          restored = await startKwsCommandListening();
        } catch {
          restored = false;
        }
        if (restored && isCaptureActiveRef.current) {
          voicePhaseRef.current = 'listening_commands';
          setVoicePhase('listening_commands');
        } else {
          voicePhaseRef.current = 'idle';
          setVoicePhase('idle');
          await pauseKwsForReadback();
        }
      } else {
        await pauseKwsForReadback();
      }
      return false;
    } finally {
      setIsSealing(false);
    }
  };

  useEffect(() => {
    handleConfirmEntryRef.current = handleConfirmEntry;
  });

  const _handleStartNextRecord = () => {
    setSealedSuccess(null);
    setSealedPatientSummary(null);
    clearUnconfirmedDraft();
  };
  void _handleStartNextRecord;

  return (
    <div className={embeddedUnifiedMode ? 'space-y-4' : 'space-y-4 pb-28 md:pb-8'}>
      {/* ACTIVE EMS DISPATCH CONTEXT BAR (Hidden in unified workspace to avoid clutter) */}
      {!embeddedUnifiedMode && (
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

        <div className="flex items-center gap-2 flex-shrink-0">
          {onNavigateToClinicalInfo && (
            <button
              id="btn-goto-patient-clinical-info"
              type="button"
              onClick={onNavigateToClinicalInfo}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-teal-50 hover:bg-teal-100 text-teal-800 border border-teal-200 text-xs font-bold transition-all active:scale-95 min-h-[36px]"
            >
              <UserRoundCheck className="w-3.5 h-3.5 text-teal-700" />
              <span className="hidden sm:inline">Patient Clinical Info</span>
              <span className="sm:hidden">Patient Info</span>
            </button>
          )}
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
      </div>
      )}

      {/* INLINE PARAMEDIC PATIENT DETAILS & VITALS CARD (Hidden in unified workspace) */}
      {!embeddedUnifiedMode && patientProfile && (
        <section className="clinical-card rounded-3xl overflow-hidden">
          <div className="px-4 sm:px-6 py-3 border-b border-slate-100 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 rounded-lg bg-teal-50 text-teal-700 border border-teal-200 flex items-center justify-center">
                <User className="w-4 h-4" />
              </div>
              <div>
                <h2 className="font-display text-sm sm:text-base font-bold text-slate-900">
                  Patient Details &amp; Vitals
                </h2>
                <p className="text-[11px] text-slate-500">
                  Name, age, complaint, allergies &amp; vitals sent to ER and embedded in Patient QR
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {profileSaveMsg && (
                <span className="text-[11px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 rounded-full">
                  {profileSaveMsg} ✓
                </span>
              )}
              <button
                id="btn-capture-generate-qr"
                type="button"
                onClick={handleGenerateCaptureQR}
                disabled={isGeneratingQR}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-teal-300 border border-slate-800 text-xs font-bold uppercase tracking-wider min-h-[34px] shadow-sm active:scale-95 transition-all"
              >
                <QrCode className="w-3.5 h-3.5 text-teal-400" />
                <span>{isGeneratingQR ? 'Generating QR...' : 'GENERATE PATIENT QR'}</span>
              </button>
              <button
                type="button"
                onClick={() => setShowExtendedProfile((p) => !p)}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-white hover:bg-slate-100 border border-slate-200 text-xs font-bold text-slate-700 min-h-[34px]"
              >
                <span>{showExtendedProfile ? 'Fewer Details' : 'History & Assessment'}</span>
                {showExtendedProfile ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
              </button>
            </div>
          </div>

          <div className="p-4 sm:p-5 space-y-3.5">
            <div className="grid grid-cols-2 sm:grid-cols-6 gap-2.5">
              <div className="col-span-2">
                <label htmlFor="quick-patient-name" className="text-[10px] font-bold text-slate-600 uppercase tracking-wider block mb-1">
                  Patient Name
                </label>
                <input
                  id="quick-patient-name"
                  type="text"
                  value={patientProfile.identification.fullName}
                  onChange={(e) => {
                    const val = e.target.value;
                    setPatientProfile({
                      ...patientProfile,
                      identification: {
                        ...patientProfile.identification,
                        fullName: val,
                        identificationStatus: val.trim() ? 'Identified' : 'Unidentified',
                      },
                    });
                  }}
                  onBlur={() => persistInlineProfile(patientProfile, true)}
                  placeholder="Full name (or leave blank)"
                  className="w-full text-sm text-slate-900 bg-slate-50/80 border border-slate-200 rounded-xl px-3 py-2 focus:bg-white focus:border-teal-500 focus:outline-none min-h-[42px]"
                />
              </div>

              <div>
                <label htmlFor="quick-patient-age" className="text-[10px] font-bold text-slate-600 uppercase tracking-wider block mb-1">
                  Age (yrs)
                </label>
                <input
                  id="quick-patient-age"
                  type="number"
                  min={0}
                  max={130}
                  value={patientProfile.identification.age ?? ''}
                  onChange={(e) =>
                    setPatientProfile({
                      ...patientProfile,
                      identification: {
                        ...patientProfile.identification,
                        age: e.target.value === '' ? null : Number(e.target.value),
                      },
                    })
                  }
                  onBlur={() => persistInlineProfile(patientProfile, true)}
                  placeholder="Age"
                  className="w-full text-sm font-semibold tabular-nums text-slate-900 bg-slate-50/80 border border-slate-200 rounded-xl px-3 py-2 focus:bg-white focus:border-teal-500 focus:outline-none min-h-[42px]"
                />
              </div>

              <div>
                <label htmlFor="quick-patient-gender" className="text-[10px] font-bold text-slate-600 uppercase tracking-wider block mb-1">
                  Sex / Gender
                </label>
                <select
                  id="quick-patient-gender"
                  value={patientProfile.identification.gender}
                  onChange={(e) =>
                    persistInlineProfile(
                      {
                        ...patientProfile,
                        identification: {
                          ...patientProfile.identification,
                          gender: e.target.value as PatientClinicalProfile['identification']['gender'],
                        },
                      },
                      true
                    )
                  }
                  className="w-full text-sm text-slate-900 bg-slate-50/80 border border-slate-200 rounded-xl px-2.5 py-2 focus:bg-white focus:border-teal-500 focus:outline-none min-h-[42px]"
                >
                  <option value="">Unknown</option>
                  <option value="Male">Male</option>
                  <option value="Female">Female</option>
                  <option value="Other">Other</option>
                </select>
              </div>

              <div className="col-span-2 sm:col-span-1">
                <label htmlFor="quick-chief-complaint" className="text-[10px] font-bold text-slate-600 uppercase tracking-wider block mb-1">
                  Chief Complaint
                </label>
                <input
                  id="quick-chief-complaint"
                  type="text"
                  value={patientProfile.emergency.chiefComplaint}
                  onChange={(e) =>
                    setPatientProfile({
                      ...patientProfile,
                      emergency: { ...patientProfile.emergency, chiefComplaint: e.target.value },
                    })
                  }
                  onBlur={() => persistInlineProfile(patientProfile, true)}
                  placeholder="e.g. Chest pain"
                  className="w-full text-sm text-slate-900 bg-slate-50/80 border border-slate-200 rounded-xl px-3 py-2 focus:bg-white focus:border-teal-500 focus:outline-none min-h-[42px]"
                />
              </div>

              <div className="col-span-2 sm:col-span-1">
                <label htmlFor="quick-avpu" className="text-[10px] font-bold text-slate-600 uppercase tracking-wider block mb-1">
                  Consciousness (AVPU)
                </label>
                <select
                  id="quick-avpu"
                  value={patientProfile.clinicalAssessment.consciousnessLevel}
                  onChange={(e) =>
                    persistInlineProfile(
                      {
                        ...patientProfile,
                        clinicalAssessment: {
                          ...patientProfile.clinicalAssessment,
                          consciousnessLevel: e.target.value as PatientClinicalProfile['clinicalAssessment']['consciousnessLevel'],
                        },
                      },
                      true
                    )
                  }
                  className="w-full text-sm text-slate-900 bg-slate-50/80 border border-slate-200 rounded-xl px-2.5 py-2 focus:bg-white focus:border-teal-500 focus:outline-none min-h-[42px]"
                >
                  <option value="">Unknown</option>
                  <option value="Alert">Alert</option>
                  <option value="Voice">Voice</option>
                  <option value="Pain">Pain</option>
                  <option value="Unresponsive">Unresponsive</option>
                  <option value="Confused">Confused</option>
                </select>
              </div>
            </div>

            {/* Quick Vitals Strip */}
            <div className="bg-slate-50/90 border border-slate-200/80 rounded-2xl p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] font-bold text-slate-700 uppercase tracking-wider flex items-center gap-1.5">
                  <HeartPulse className="w-3.5 h-3.5 text-rose-600" />
                  <span>Quick Vital Signs ({patientProfile.vitals.length} recorded)</span>
                </span>
                {patientProfile.vitals[0] && (
                  <span className="text-[11px] font-mono text-slate-600">
                    Latest: BP {patientProfile.vitals[0].bloodPressureSystolic ?? '--'}/{patientProfile.vitals[0].bloodPressureDiastolic ?? '--'} · HR {patientProfile.vitals[0].heartRate ?? '--'} · SpO2 {patientProfile.vitals[0].spo2 ?? '--'}% · GCS {patientProfile.vitals[0].gcs ?? '--'}
                  </span>
                )}
              </div>

              <div className="grid grid-cols-3 sm:grid-cols-8 gap-2 items-end">
                <div className="col-span-2">
                  <label className="text-[10px] font-semibold text-slate-500 block mb-0.5">BP (Sys/Dia)</label>
                  <div className="flex items-center gap-1">
                    <input
                      type="number"
                      placeholder="Sys"
                      value={quickBpSys}
                      onChange={(e) => setQuickBpSys(e.target.value)}
                      className="w-full text-xs font-bold tabular-nums bg-white border border-slate-200 rounded-lg px-2 py-2 min-h-[38px]"
                    />
                    <span className="text-slate-400">/</span>
                    <input
                      type="number"
                      placeholder="Dia"
                      value={quickBpDia}
                      onChange={(e) => setQuickBpDia(e.target.value)}
                      className="w-full text-xs font-bold tabular-nums bg-white border border-slate-200 rounded-lg px-2 py-2 min-h-[38px]"
                    />
                  </div>
                </div>
                <div>
                  <label className="text-[10px] font-semibold text-slate-500 block mb-0.5">HR</label>
                  <input
                    type="number"
                    placeholder="bpm"
                    value={quickHr}
                    onChange={(e) => setQuickHr(e.target.value)}
                    className="w-full text-xs font-bold tabular-nums bg-white border border-slate-200 rounded-lg px-2 py-2 min-h-[38px]"
                  />
                </div>
                <div>
                  <label className="text-[10px] font-semibold text-slate-500 block mb-0.5">RR</label>
                  <input
                    type="number"
                    placeholder="/min"
                    value={quickRr}
                    onChange={(e) => setQuickRr(e.target.value)}
                    className="w-full text-xs font-bold tabular-nums bg-white border border-slate-200 rounded-lg px-2 py-2 min-h-[38px]"
                  />
                </div>
                <div>
                  <label className="text-[10px] font-semibold text-slate-500 block mb-0.5">SpO2%</label>
                  <input
                    type="number"
                    placeholder="%"
                    value={quickSpo2}
                    onChange={(e) => setQuickSpo2(e.target.value)}
                    className="w-full text-xs font-bold tabular-nums bg-white border border-slate-200 rounded-lg px-2 py-2 min-h-[38px]"
                  />
                </div>
                <div>
                  <label className="text-[10px] font-semibold text-slate-500 block mb-0.5">Temp°C</label>
                  <input
                    type="number"
                    step="0.1"
                    placeholder="37.0"
                    value={quickTemp}
                    onChange={(e) => setQuickTemp(e.target.value)}
                    className="w-full text-xs font-bold tabular-nums bg-white border border-slate-200 rounded-lg px-2 py-2 min-h-[38px]"
                  />
                </div>
                <div>
                  <label className="text-[10px] font-semibold text-slate-500 block mb-0.5">GCS</label>
                  <input
                    type="number"
                    min={3}
                    max={15}
                    placeholder="15"
                    value={quickGcs}
                    onChange={(e) => setQuickGcs(e.target.value)}
                    className="w-full text-xs font-bold tabular-nums bg-white border border-slate-200 rounded-lg px-2 py-2 min-h-[38px]"
                  />
                </div>
                <button
                  type="button"
                  onClick={handleLogQuickVitals}
                  className="inline-flex items-center justify-center gap-1 px-2.5 py-2 rounded-lg bg-teal-600 hover:bg-teal-700 text-white text-xs font-bold min-h-[38px]"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Log</span>
                </button>
              </div>
            </div>

            {showExtendedProfile && (
              <div className="pt-2 border-t border-slate-200/80 grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
                <div>
                  <label htmlFor="quick-allergies" className="text-[10px] font-bold text-slate-600 uppercase block mb-1">
                    Known Allergy Status (Optional)
                  </label>
                  <input
                    id="quick-allergies"
                    type="text"
                    value={patientProfile.medicalHistory.knownAllergies}
                    onChange={(e) =>
                      setPatientProfile({
                        ...patientProfile,
                        medicalHistory: {
                          ...patientProfile.medicalHistory,
                          knownAllergies: e.target.value,
                        },
                      })
                    }
                    onBlur={() => persistInlineProfile(patientProfile, true)}
                    placeholder="Only if known — leave blank if unknown"
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 min-h-[40px]"
                  />
                </div>
                <div>
                  <label className="text-[10px] font-bold text-slate-600 uppercase block mb-1">
                    Presenting Condition (Emergency Type)
                  </label>
                  <input
                    type="text"
                    value={patientProfile.emergency.emergencyType}
                    onChange={(e) =>
                      setPatientProfile({
                        ...patientProfile,
                        emergency: {
                          ...patientProfile.emergency,
                          emergencyType: e.target.value,
                        },
                      })
                    }
                    onBlur={() => persistInlineProfile(patientProfile, true)}
                    placeholder="e.g. Cardiac, Trauma / MVC"
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 min-h-[40px]"
                  />
                </div>
                <div>
                  <label className="text-[10px] font-bold text-slate-600 uppercase block mb-1">
                    Critical Condition Status (Optional)
                  </label>
                  <input
                    type="text"
                    value={patientProfile.medicalHistory.existingConditions}
                    onChange={(e) =>
                      setPatientProfile({
                        ...patientProfile,
                        medicalHistory: {
                          ...patientProfile.medicalHistory,
                          existingConditions: e.target.value,
                        },
                      })
                    }
                    onBlur={() => persistInlineProfile(patientProfile, true)}
                    placeholder="Only if critical (leave blank if unknown)"
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 min-h-[40px]"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="text-[10px] font-bold text-slate-600 uppercase block mb-1">
                    Paramedic Assessment Notes
                  </label>
                  <input
                    type="text"
                    value={patientProfile.clinicalAssessment.paramedicAssessmentNotes}
                    onChange={(e) =>
                      setPatientProfile({
                        ...patientProfile,
                        clinicalAssessment: {
                          ...patientProfile.clinicalAssessment,
                          paramedicAssessmentNotes: e.target.value,
                        },
                      })
                    }
                    onBlur={() => persistInlineProfile(patientProfile, true)}
                    placeholder="Scene findings, injury observations, clinical notes..."
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 min-h-[40px]"
                  />
                </div>
                <div>
                  <label className="text-[10px] font-bold text-slate-600 uppercase block mb-1">
                    Paramedic ID
                  </label>
                  <input
                    type="text"
                    value={patientProfile.paramedicDetails.paramedicId}
                    onChange={(e) =>
                      setPatientProfile({
                        ...patientProfile,
                        paramedicDetails: {
                          ...patientProfile.paramedicDetails,
                          paramedicId: e.target.value,
                        },
                      })
                    }
                    onBlur={() => persistInlineProfile(patientProfile, true)}
                    placeholder="e.g. PM-0412"
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 min-h-[40px]"
                  />
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      {/* CONFIRMATION BANNER */}
      {((sealedSuccess && sealedSuccess.length > 0) ||
        (sealedPatientSummary && sealedPatientSummary.length > 0)) && (
        <div className="clinical-card rounded-3xl overflow-hidden border-emerald-200 bg-gradient-to-br from-emerald-50/90 via-white to-teal-50/70 animate-in fade-in slide-in-from-top-3 duration-300 relative">
          <div className="h-1 w-full bg-gradient-to-r from-emerald-500 via-teal-500 to-cyan-500" />
          <div className="p-4 sm:p-6 flex items-start gap-3.5 sm:gap-4">
            <div className="w-10 h-10 sm:w-11 sm:h-11 rounded-2xl bg-gradient-to-br from-emerald-500 to-teal-600 text-white flex items-center justify-center flex-shrink-0 shadow-md shadow-emerald-600/20">
              <CheckCircle2 className="w-5 h-5 sm:w-6 sm:h-6" />
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 mb-1 flex-wrap">
                <h3 className="font-display text-base sm:text-lg font-bold text-slate-900">
                  {!sealedSuccess || sealedSuccess.length === 0
                    ? 'Patient Details Saved'
                    : sealedSuccess.length > 1
                    ? `${sealedSuccess.length} Interventions Signed & Logged`
                    : sealedSuccess[0].isProcedure
                    ? 'Clinical Procedure Signed'
                    : 'Medication Signed & Logged'}
                </h3>
                <span className="bg-emerald-100 text-emerald-900 border border-emerald-200 text-[11px] font-bold px-2.5 py-0.5 rounded-full">
                  {sealedSuccess && sealedSuccess.length > 0
                    ? 'Sent to Receiving ED'
                    : 'Chart & Handover Updated'}
                </span>
              </div>
              <p className="text-slate-600 text-xs sm:text-sm mb-3.5 leading-relaxed">
                {sealedSuccess && sealedSuccess.length > 0
                  ? 'Added to the patient run-sheet and delivered to Emergency Department Trauma Bay 1.'
                  : 'Updated the active patient chart and structured handover without creating an empty medication record.'}
              </p>

              {sealedPatientSummary && sealedPatientSummary.length > 0 && (
                <div className="bg-sky-50/90 border border-sky-200 rounded-2xl p-3 mb-3 text-xs text-sky-950 flex flex-wrap gap-2">
                  <span className="font-bold uppercase tracking-wider text-[10px] text-sky-800 mr-1">
                    Patient Chart Updated:
                  </span>
                  {sealedPatientSummary.map((line, i) => (
                    <span
                      key={i}
                      className="px-2 py-0.5 rounded-md bg-white border border-sky-200 font-semibold"
                    >
                      {line}
                    </span>
                  ))}
                </div>
              )}

              {sealedSuccess && sealedSuccess.length > 0 && (
                <div className="bg-white/95 border border-slate-200/90 rounded-2xl p-3.5 mb-4 text-slate-800 text-xs shadow-sm space-y-2.5">
                  {sealedSuccess.map((sealedItem) => (
                  <div
                    key={sealedItem.id}
                    className={
                      sealedSuccess.length > 1
                        ? 'pb-2 border-b last:pb-0 last:border-b-0 border-slate-100 space-y-1'
                        : 'space-y-1'
                    }
                  >
                    <div className="font-bold text-slate-900 flex items-center gap-2 flex-wrap">
                      <span className="inline-flex items-center gap-1 bg-teal-50 text-teal-800 border border-teal-200 px-2 py-0.5 rounded-md font-mono tabular-nums">
                        <Clock className="w-3 h-3 text-teal-600" />
                        {formatTimeHHMM(sealedItem.administeredAt)}
                      </span>
                      <span className="font-display text-sm">
                        {sealedItem.isProcedure
                          ? `Procedure: ${formatInterventionDisplay(sealedItem)}`
                          : `${formatInterventionDisplay(sealedItem)}${sealedItem.unit !== 'N/A' ? ` ${sealedItem.dose} ${sealedItem.unit}` : ''}${sealedItem.route !== 'N/A' ? ` · ${sealedItem.route}` : ''}`}
                      </span>
                    </div>
                    <div className="text-slate-600 text-xs pt-0.5 space-y-0.5">
                      <div>
                        Indication:{' '}
                        <strong className="text-slate-900 capitalize">
                          {sealedItem.reason}
                        </strong>
                      </div>
                      {sealedItem.additionalDetails && (
                        <div>
                          Other Details:{' '}
                          <span className="text-slate-800 font-medium">
                            {sealedItem.additionalDetails}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>
                ))}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                {onNavigateToRunSheet && (
                  <button
                    type="button"
                    onClick={onNavigateToRunSheet}
                    className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 bg-white hover:bg-slate-50 text-slate-700 font-semibold rounded-xl text-xs transition-all border border-slate-200 shadow-sm min-h-[38px]"
                  >
                    <span>View Run-Sheet</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => {
                    document
                      .getElementById('section-three-channel-transfer')
                      ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                  }}
                  className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 bg-teal-50 hover:bg-teal-100 text-teal-800 font-semibold rounded-xl text-xs transition-all border border-teal-200 min-h-[38px]"
                >
                  <span>Go to Handover ↓</span>
                </button>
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
              className={`text-[11px] font-semibold px-2.5 py-1 rounded-full border inline-flex items-center gap-1.5 ${speechStatusPillClass}`}
            >
              <span className={`w-1.5 h-1.5 rounded-full ${speechStatusDotClass}`} />
              {speechStatusPillText}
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
                  extracted
                    ? 'sm:w-52 lg:w-full lg:flex-row lg:justify-between'
                    : 'md:w-52 md:flex-col md:justify-center'
                } w-full max-w-full min-w-0 box-border overflow-hidden flex flex-row items-center justify-between gap-3 py-3 px-4 rounded-2xl border transition-all duration-300 flex-shrink-0 ${
                  isListening
                    ? 'bg-rose-50/70 border-rose-200 shadow-inner'
                    : 'bg-slate-50/80 border-slate-200/80'
                }`}
              >
                <div
                  className={`w-full min-w-0 flex items-center justify-center gap-3 ${
                    extracted ? 'sm:flex-col lg:flex-row lg:justify-start' : 'md:flex-col'
                  }`}
                >
                  <div className="relative flex-shrink-0 flex items-center justify-center">
                    {isListening && (
                      <>
                        <div className="absolute w-24 h-24 rounded-full border border-rose-400/30 animate-ping pointer-events-none" />
                        <div className="absolute w-20 h-20 rounded-full bg-rose-500/20 animate-mic-pulse pointer-events-none" />
                      </>
                    )}
                    <button
                      id="mic-button"
                      onClick={toggleListening}
                      disabled={isTranscribing || isPreparingSpeech || isStartingMic}
                      aria-disabled={
                        hasOpenDraft &&
                        !isListening &&
                        voicePhase !== 'speaking_readback'
                      }
                      aria-label={
                        isListening
                          ? 'Stop recording voice note'
                          : isTranscribing
                          ? 'Processing voice note'
                          : isStartingMic
                          ? 'Preparing microphone and noise suppression'
                          : voicePhase === 'speaking_readback'
                          ? 'Interrupt draft readback'
                          : hasOpenDraft
                          ? 'Confirm or cancel open draft before starting another recording'
                          : medAsrState.status === 'downloading'
                          ? `Downloading offline MedASR model (${medAsrState.progress}%)`
                          : medAsrState.status === 'initializing'
                          ? 'Loading offline MedASR engine'
                          : medAsrState.status === 'offline_ready'
                          ? !hasOpenDraft && kwsState.enabled && kwsState.status === 'listening'
                            ? 'Start recording voice note ("Hey Meddy" wake listening active)'
                            : 'Start recording voice note (Offline MedASR ready)'
                          : 'Download offline MedASR speech model'
                      }
                      className={`relative ${
                        extracted ? 'w-14 h-14 sm:w-16 sm:h-16' : 'w-16 h-16 sm:w-20 sm:h-20'
                      } rounded-full flex flex-col items-center justify-center transition-all duration-200 shadow-lg active:scale-95 ${
                        isListening
                          ? 'bg-gradient-to-tr from-rose-600 to-red-500 text-white shadow-rose-600/30 ring-4 ring-rose-200/80'
                          : isTranscribing
                          ? 'bg-teal-700 text-white shadow-teal-700/20 opacity-85 cursor-wait'
                          : voicePhase === 'speaking_readback'
                          ? 'bg-sky-600 hover:bg-sky-500 text-white shadow-sky-700/30 ring-4 ring-sky-200'
                          : hasOpenDraft
                          ? 'bg-slate-400 text-white shadow-slate-500/20 ring-4 ring-amber-200/80 cursor-not-allowed'
                          : !hasOpenDraft && kwsState.enabled && kwsState.status === 'listening'
                          ? 'bg-gradient-to-tr from-teal-700 via-teal-600 to-cyan-500 text-white hover:brightness-105 shadow-teal-700/30 ring-4 ring-emerald-400/40'
                          : 'bg-gradient-to-tr from-teal-700 via-teal-600 to-cyan-500 text-white hover:brightness-105 shadow-teal-700/30 ring-4 ring-teal-500/10'
                      }`}
                    >
                      {isListening ? (
                        <MicOff className="w-6 h-6" />
                      ) : (
                        <Mic className={`w-6 h-6 ${isPreparingSpeech || isStartingMic ? 'animate-pulse' : ''}`} />
                      )}
                    </button>
                  </div>

                  <div
                    className={`w-full min-w-0 flex-1 text-left ${
                      extracted ? 'sm:text-center lg:text-left' : 'md:text-center'
                    } space-y-1`}
                  >
                    <span className="text-xs font-semibold text-slate-700 block w-full leading-snug break-words">
                      {isListening ? (
                        <span className="text-rose-700 font-bold">
                          {isListeningForSpelling
                            ? 'Listening for name spelling... Tap to stop'
                            : 'Listening... Tap to stop'}
                        </span>
                      ) : isStartingMic ? (
                        <span className="text-sky-700 font-semibold">Starting mic...</span>
                      ) : isTranscribing ? (
                        <span className="text-teal-700 font-semibold">Transcribing offline...</span>
                      ) : voicePhase === 'speaking_readback' ? (
                        <span className="text-sky-700 font-semibold">
                          Reading draft aloud... Tap Mic to interrupt
                        </span>
                      ) : voicePhase === 'listening_commands' ? (
                        <span className="text-emerald-700 font-semibold">
                          {patientDraft?.active
                            ? 'Say “Confirm entry”, “Cancel entry”, “Repeat details”, or “Spell the name”'
                            : 'Say “Confirm entry”, “Cancel entry”, or “Repeat details”'}
                        </span>
                      ) : hasOpenDraft ? (
                        <span className="text-amber-800 font-semibold">
                          Draft open — review, confirm, or cancel on screen
                        </span>
                      ) : medAsrState.status === 'downloading' ? (
                        <span className="text-sky-700 font-semibold">
                          Downloading MedASR... {medAsrState.progress}% ({loadedMb}/{totalMb} MB)
                        </span>
                      ) : isPreparingSpeech ? (
                        <span className="text-sky-700 font-semibold">
                          Loading offline MedASR...
                        </span>
                      ) : kwsState.status === 'downloading' ? (
                        <span className="text-sky-700 font-semibold">
                          Downloading &ldquo;Hey Meddy&rdquo;... {kwsState.progress}% ({kwsLoadedMb}/{kwsTotalMb} MB)
                          {medAsrState.status === 'offline_ready' ? ' · Tap Mic to speak' : ''}
                        </span>
                      ) : kwsState.status === 'initializing' ? (
                        <span className="text-sky-700 font-semibold">
                          Starting &ldquo;Hey Meddy&rdquo; wake...
                          {medAsrState.status === 'offline_ready' ? ' · Tap Mic to speak' : ''}
                        </span>
                      ) : kwsState.enabled && kwsState.status === 'listening' ? (
                        <span className="text-emerald-700 font-semibold">
                          {medAsrState.status === 'offline_ready'
                            ? 'Listening for “Hey Meddy” · Tap Mic to record'
                            : 'Listening for “Hey Meddy” · Tap Mic for MedASR'}
                        </span>
                      ) : micPermission === 'denied' ? (
                        <span className="text-amber-800 font-semibold">
                          Mic blocked — allow microphone in browser site settings for voice &amp; &ldquo;Hey Meddy&rdquo;
                        </span>
                      ) : isOfflineKwsUnavailable ? (
                        medAsrState.status === 'offline_ready' ? (
                          'Tap to Speak · Offline Ready (“Hey Meddy” wake unavailable offline)'
                        ) : (
                          'Offline · Connect once for MedASR (~158 MB)'
                        )
                      ) : medAsrState.status === 'offline_ready' ? (
                        micPermission === 'prompt' || micPermission === 'unsupported' ? (
                          'Tap to Speak · Allow mic in browser for “Hey Meddy”'
                        ) : kwsState.status === 'error' ? (
                          'Tap to Speak · “Hey Meddy” wake unavailable'
                        ) : (
                          'Tap to Speak · Offline Ready'
                        )
                      ) : medAsrState.status === 'needs_download' ? (
                        isOnline ? (
                          micPermission === 'prompt' || micPermission === 'unsupported' ? (
                            'Tap to Download MedASR (~158 MB) · Allow mic in browser for “Hey Meddy”'
                          ) : (
                            'Tap to Download MedASR (~158 MB, once)'
                          )
                        ) : (
                          'Offline · Connect once for MedASR (~158 MB)'
                        )
                      ) : medAsrState.status === 'error' ? (
                        'Retry MedASR Setup'
                      ) : (
                        'Checking Offline Speech...'
                      )}
                    </span>
                    {(kwsState.activeDeviceLabel || availableMics.length > 0) &&
                      (() => {
                        const matchedSelectedMic = availableMics.find(
                          (m) => m.deviceId === (selectedMicId || 'default')
                        );
                        const activeMicLabel =
                          kwsState.activeDeviceLabel ||
                          (isListening ? getActiveRecordingDeviceLabel() : null) ||
                          matchedSelectedMic?.label ||
                          availableMics[0]?.label ||
                          'Default';
                        const selectedMicLabel = selectedMicId
                          ? availableMics.find((m) => m.deviceId === selectedMicId)?.label || activeMicLabel
                          : 'System Default Mic';
                        return (
                          <div
                            className={`pt-1 w-full max-w-full min-w-0 flex flex-col gap-1.5 text-[11px] text-slate-600 ${
                              extracted
                                ? 'items-start sm:items-center lg:items-start'
                                : 'items-start md:items-center'
                            }`}
                          >
                            <span
                              title={`Active microphone: ${activeMicLabel}`}
                              aria-label={`Active microphone: ${activeMicLabel}`}
                              className={`block w-full max-w-full min-w-0 box-border px-2 py-0.5 rounded-md bg-white border border-slate-200 font-medium truncate text-left ${
                                extracted ? 'sm:text-center lg:text-left' : 'md:text-center'
                              }`}
                            >
                              Mic: {activeMicLabel}
                            </span>
                            {availableMics.length > 1 && (
                              <select
                                id="mic-device-select"
                                aria-label={`Select microphone input (current: ${selectedMicLabel})`}
                                title={selectedMicLabel}
                                value={selectedMicId}
                                disabled={isListening || isTranscribing}
                                onChange={(e) => {
                                  const nextId = e.target.value;
                                  setSelectedMicId(nextId);
                                  setPreferredMicDeviceId(nextId);
                                  if (kwsState.enabled) {
                                    void switchKwsMicrophoneDevice(nextId);
                                  }
                                }}
                                className="block w-full max-w-full min-w-0 box-border h-7 rounded-md border border-slate-200 bg-white px-2 text-[11px] font-medium text-slate-700 truncate focus:outline-none focus:ring-2 focus:ring-teal-500 disabled:opacity-50"
                              >
                                <option value="">System Default Mic</option>
                                {availableMics.map((m) => (
                                  <option key={m.deviceId} value={m.deviceId}>
                                    {m.label}
                                  </option>
                                ))}
                              </select>
                            )}
                          </div>
                        );
                      })()}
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
                        type="button"
                        aria-disabled={hasOpenDraft}
                        onClick={() => {
                          if (hasOpenDraft || liveDraftRef.current.extracted !== null) {
                            setSpeechError(
                              'Confirm or cancel the open draft before clearing the note.'
                            );
                            return;
                          }
                          if (voicePhaseRef.current !== 'idle') {
                            cancelReadbackAndCommandFlow();
                          }
                          setInputText('');
                        }}
                        className={`text-[11px] font-semibold px-2.5 py-0.5 rounded-full transition-colors ${
                          hasOpenDraft
                            ? 'text-slate-400 bg-slate-100 cursor-not-allowed'
                            : 'text-slate-500 hover:text-slate-800 bg-slate-100 hover:bg-slate-200/80'
                        }`}
                      >
                        Clear
                      </button>
                    )}
                  </div>
                  <textarea
                    id="scene-note-input"
                    rows={extracted ? 3 : 3}
                    readOnly={hasOpenDraft}
                    value={inputText}
                    onChange={(e) => {
                      if (hasOpenDraft || liveDraftRef.current.extracted !== null) {
                        return;
                      }
                      setInputText(e.target.value);
                    }}
                    placeholder='Speak or type e.g. "Gave 2 mg midazolam IV push just now for seizure"'
                    className={`w-full text-slate-900 border border-slate-200 rounded-2xl p-3 sm:p-3.5 text-base sm:text-sm leading-relaxed transition-all placeholder:text-slate-400 font-medium select-text resize-y ${
                      hasOpenDraft
                        ? 'bg-slate-100/80 text-slate-600 focus:outline-none cursor-default'
                        : 'bg-slate-50/75 focus:bg-white focus:outline-none focus:ring-4 focus:ring-teal-500/15 focus:border-teal-500'
                    }`}
                  />
                </div>

                {(speechError || (!isOfflineKwsUnavailable && kwsState.lastError)) && (
                  <div className="flex items-center gap-2 p-2.5 rounded-xl bg-amber-50/90 border border-amber-200 border-l-4 border-l-amber-500 text-amber-950 text-xs font-medium">
                    <AlertCircle className="w-4 h-4 text-amber-600 flex-shrink-0" />
                    <span>{speechError || kwsState.lastError}</span>
                  </div>
                )}

                <div className="flex items-center justify-end">
                  <button
                    id="btn-process-note"
                    type="button"
                    onClick={() => handleProcessNote()}
                    aria-disabled={hasOpenDraft || !inputText.trim() || isProcessingAI}
                    disabled={!inputText.trim() || isProcessingAI}
                    className={`inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl text-sm font-bold transition-all duration-200 w-full sm:w-auto min-h-[42px] ${
                      hasOpenDraft
                        ? 'bg-slate-100 text-slate-400 border border-slate-200/80 cursor-not-allowed'
                        : inputText.trim() && !isProcessingAI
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
                      type="button"
                      aria-disabled={hasOpenDraft || isProcessingAI}
                      onClick={() => handleSelectQuickTemplate(ex.text)}
                      className={`flex-shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-xs font-semibold transition-all min-h-[34px] ${
                        hasOpenDraft || isProcessingAI
                          ? 'bg-slate-100 border-slate-200 text-slate-400 cursor-not-allowed'
                          : 'bg-slate-50 hover:bg-teal-50 border-slate-200/90 hover:border-teal-300 text-slate-700 hover:text-teal-900 active:scale-95'
                      }`}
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
              items={draftItems}
              unassignedQuantities={unassignedQuantities}
              patientDraft={patientDraft}
              sectionUnclearReason={sectionUnclearReason}
              isListeningForSpelling={isListeningForSpelling}
              isVoiceCaptureBusy={
                isListening || isTranscribing || isPreparingSpeech || isStartingMic
              }
              isSealing={isSealing}
              activeReadbackField={activeReadbackField}
              activeReadbackItemId={activeReadbackItemId}
              onUpdatePatientDraft={handleUpdatePatientDraft}
              onMarkPatientUnidentified={handleMarkPatientUnidentified}
              onStartSpellNameByVoice={() => void startVoiceNameSpelling()}
              onUpdateItem={handleUpdateDraftItem}
              onRemoveItem={handleRemoveDraftItem}
              onAddItem={handleAddDraftItem}
              onPromoteUnassignedQuantity={handlePromoteUnassignedQuantity}
              onAssignQuantityToItem={handleAssignQuantityToItem}
              onDismissUnassignedQuantity={handleDismissUnassignedQuantity}
              onToggleItemSafetyAcknowledge={(itemId, checked) => {
                handleUpdateDraftItem(itemId, { safetyAcknowledged: checked });
              }}
              onCancelDraft={handleCancelDraft}
              onConfirmEntry={handleConfirmEntry}
            />
          </div>
        )}
      </div>

      {qrModalState && (
        <PatientQRModal
          isOpen={true}
          handover={qrModalState.handover}
          qrResult={qrModalState.qrResult}
          onClose={() => setQrModalState(null)}
          onRevoke={handleRevokeCaptureQR}
        />
      )}
    </div>
  );
};
