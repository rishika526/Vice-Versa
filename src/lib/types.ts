export type MedUnit = 'mg' | 'mcg' | 'ml' | 'g' | 'L/min' | 'J' | 'N/A';

export type MedRoute =
  | 'IV'
  | 'IV push'
  | 'IM'
  | 'IO'
  | 'SC'
  | 'oral'
  | 'sublingual'
  | 'intranasal'
  | 'nebulised'
  | 'inhaled'
  | 'topical'
  | 'N/A'
  | (string & {});

export type MedReason =
  | 'seizure'
  | 'cardiac arrest'
  | 'anaphylaxis'
  | 'pain'
  | 'overdose'
  | 'low sugar'
  | 'chest pain'
  | 'breathing difficulty'
  | 'trauma / bleeding'
  | 'stroke / neuro'
  | 'nausea / vomiting'
  | 'burns'
  | 'other medical'
  | (string & {});

export interface ExtractedRecord {
  drug: string | null;
  dose: number | null;
  unit: MedUnit | null;
  route: MedRoute | null;
  reason: MedReason | null;
  administeredAt: string; // ISO 8601
  capturedAt: string;     // ISO 8601
  rawText: string;
  timeType: 'just_now' | 'relative' | 'explicit' | 'default_now';
  isProcedure?: boolean;
  procedureName?: string | null;
  additionalDetails?: string;
  extractedFields: {
    drug: boolean;
    dose: boolean;
    unit: boolean;
    route: boolean;
    reason: boolean;
    time: boolean;
  };
}

export type EntityTag = 'DRUG' | 'DOSE' | 'ROUTE' | 'REASON' | 'TIME' | 'PROCEDURE' | 'O';

export interface NERToken {
  text: string;
  tag: EntityTag;
  confidence: number;
}

export interface ExtractedNERResult extends ExtractedRecord {
  engine: 'onnx' | 'fallback' | 'transformers-quantized' | 'clinical-rule-hybrid';
  modelName: string;
  latencyMs: number;
  confidence: {
    drug: number;
    dose: number;
    route: number;
    reason: number;
    overall: number;
  };
  tokens: NERToken[];
  isProcedure: boolean;
  procedureName: string | null;
}

export type SyncStatus = 'PENDING' | 'SYNCED';

export interface PatientEncounter {
  id: string;
  encounterId: string;
  label: string;
  unitInfo: string;
  destination: string;
  createdAt: string;
  updatedAt: string;
  status: 'active' | 'reconciled';
}

export interface ConfirmedRecord {
  id: string;
  eventId?: string;
  hlcTimestamp?: string;
  patientId?: string;
  encounterId?: string;
  patientLabel?: string;
  unitInfo?: string;
  intervention?: string;
  drug: string;
  dose: number;
  unit: MedUnit;
  route: MedRoute;
  reason: MedReason;
  administeredAt: string; // ISO string
  capturedAt: string;     // ISO string
  rawText: string;
  previousHash: string;
  hash: string;
  timestamp: number;
  safetyWarnings: string[];
  safetyAcknowledged: boolean;
  fhirResource?: any;
  isProcedure?: boolean;
  procedureName?: string | null;
  additionalDetails?: string;
  syncStatus?: SyncStatus;
  edReconciled?: boolean;
  isReconciled?: boolean;
  reconciledAt?: string;
}

export interface ChainVerificationResult {
  isValid: boolean;
  count: number;
  brokenIndex?: number;
  message: string;
}

export interface SafetyCheckResult {
  warnings: string[];
  isWarning: boolean;
}

export type ViewMode = 'paramedic' | 'hospital';

export interface AmbulanceTelemetryEvent {
  id: string;
  timestamp: number;
  record: ConfirmedRecord;
  fhirJson: any;
  receivedAt: string;
}
