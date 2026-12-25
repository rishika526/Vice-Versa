import QRCode from 'qrcode';
import { deflateRaw, inflateRaw } from 'pako';
import {
  acknowledgeHandoverByDoctor,
  getDB,
  getHandoverById,
  getHospitalRecordById,
} from './db';
import { sha256 } from './chain';
import {
  aes256GcmDecryptFallback,
  aes256GcmEncryptFallback,
  pbkdf2Sha256Fallback,
} from './aesGcmFallback';
import { nextHLCTimestamp } from './hlc';
import { displayOrUnknown, formatTimeHHMM } from './fhir';
import type {
  AuthenticatedClinician,
  ConfirmedRecord,
  PatientClinicalProfile,
  QRAccessLogEntry,
  QRAccessOutcome,
  QRTokenRecord,
  QRTokenStatus,
  UnifiedClinicalHandoverRecord,
  UserRole,
  VitalSignObservation,
} from './types';

export const DEFAULT_QR_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
export const DEFAULT_HOSPITAL_NAME = 'Trauma Bay 1 · Metro General ED';

export const DOCTOR_RECORD_ALLOWED_ROLES: ReadonlyArray<UserRole> = [
  'ATTENDING_DOCTOR',
  'ED_PHYSICIAN',
  'RESIDENT_DOCTOR',
];

export const QR_ADMIN_ALLOWED_ROLES: ReadonlyArray<UserRole> = [
  'ED_PHYSICIAN',
  'ATTENDING_DOCTOR',
  'PARAMEDIC',
];

export const DEFAULT_PARAMEDIC_ACTOR: AuthenticatedClinician = {
  userId: 'PM-001',
  displayName: 'Paramedic Unit · ALS Rescue',
  role: 'PARAMEDIC',
  authenticatedAt: new Date().toISOString(),
  sessionType: 'local-demo-auth',
};

export const HANDOVER_ACK_ALLOWED_ROLES: ReadonlyArray<UserRole> = [
  'ATTENDING_DOCTOR',
  'ED_PHYSICIAN',
];

export interface DemoClinicianAccount {
  userId: string;
  displayName: string;
  role: UserRole;
  pin: string;
  department: string;
}

export const DEMO_CLINICIAN_ACCOUNTS: DemoClinicianAccount[] = [
  {
    userId: 'DR-402',
    displayName: 'Dr. Maya Lin',
    role: 'ATTENDING_DOCTOR',
    pin: '2468',
    department: 'Emergency Medicine',
  },
  {
    userId: 'ED-101',
    displayName: 'Dr. Alan Reyes',
    role: 'ED_PHYSICIAN',
    pin: '1357',
    department: 'Trauma Bay 1',
  },
  {
    userId: 'RES-209',
    displayName: 'Dr. Priya Nair',
    role: 'RESIDENT_DOCTOR',
    pin: '3690',
    department: 'Emergency Residency',
  },
  {
    userId: 'NUR-114',
    displayName: 'RN Samira Patel',
    role: 'TRIAGE_NURSE',
    pin: '1122',
    department: 'ED Triage (Limited Access)',
  },
  {
    userId: 'CLK-008',
    displayName: 'Jordan Vance',
    role: 'ADMIN_CLERK',
    pin: '0000',
    department: 'Admissions (No Clinical Access)',
  },
];

export class QRHandoverError extends Error {
  readonly code:
    | 'UNRECONCILED'
    | 'NOT_FOUND'
    | 'UNAUTHENTICATED'
    | 'UNAUTHORIZED'
    | 'EXPIRED'
    | 'REVOKED'
    | 'INVALID_TOKEN';

  constructor(
    code:
      | 'UNRECONCILED'
      | 'NOT_FOUND'
      | 'UNAUTHENTICATED'
      | 'UNAUTHORIZED'
      | 'EXPIRED'
      | 'REVOKED'
      | 'INVALID_TOKEN',
    message: string
  ) {
    super(message);
    this.name = 'QRHandoverError';
    this.code = code;
  }
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function base64UrlToBytes(b64url: string): Uint8Array {
  const padded = b64url.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64url.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const ab = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(ab).set(bytes);
  return ab;
}

/**
 * Documented Schema v2 for compact Emergency Handover QR payloads.
 * Strictly prioritizes critical ambulance-to-ED fields and omits empty/null values,
 * lengthy medical history, long-term medication lists, FHIR structures, and UI/debug metadata.
 */
export const COMPACT_EMERGENCY_QR_SCHEMA = {
  version: 2,
  fields: {
    v: 'Schema version (2)',
    pid: 'Patient ID',
    iid: 'Incident ID',
    id: '{ n: Name, a: Age, au: "m" if months, g: Sex ("M"|"F"|"O"), s: 1 if Identified }',
    em: '{ c: Chief complaint, p: Presenting condition, m: MOI, t: Incident time }',
    vs: '[{ t: Time, s: BP Sys, d: BP Dia, h: HR, r: RR, o: SpO2, tp: Temp, tu: "F", g: GCS }]',
    as: '{ c: AVPU, a: Airway, b: Breathing, r: Circulation, f: Primary findings, o: Clinical observations }',
    ks: '{ al: Pre-existing critical allergy status, hx: Pre-existing critical condition } (omitted if empty)',
    tx: '[{ n: Drug, ds: Dosage, u: Unit, rt: Route, t: Admin time }]',
    pr: '[{ n: Procedure, t: Procedure time }]',
    hd: '{ hid: Handover ID, tid: Token ID, p: Paramedic ID, u: Unit ID, d: Hospital, t: Handover time, v: "P"|"R"|"A", exp: Expiry }',
  },
} as const;

export interface QRPayloadSizeMetrics {
  unoptimizedJsonBytes: number;
  compactJsonBytes: number;
  compressedBytes: number;
  encryptedPayloadBytes: number;
  compressionApplied: boolean;
  savingsVsUnoptimizedPct: number;
}

const QR_CRYPTO_MAGIC = 0xf2;
const QR_CRYPTO_VERSION_BITS = 0x04; // schema v2 shifted left by 1
const QR_FLAG_DEFLATED = 0x01;
const QR_KEY_STORAGE_KEY = 'f2r_provisioned_aes256_qr_key_v1';
const AGENCY_KEY_META_STORAGE_KEY = 'f2r_agency_key_meta_v1';

export interface AgencyKeyMetadata {
  source: 'admin-provisioned' | 'local-ephemeral';
  keyVersion: number;
  provisionedAt: string;
  fingerprint?: string;
}

let provisionedAesKeyBytes: Uint8Array | null = null;
let autoProvisionDisabled = false;
let cachedAgencyKeyMeta: AgencyKeyMetadata | null = null;

function saveAgencyKeyMetadata(meta: AgencyKeyMetadata): void {
  cachedAgencyKeyMeta = meta;
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.setItem(AGENCY_KEY_META_STORAGE_KEY, JSON.stringify(meta));
    } catch {
      // ignore storage errors
    }
  }
}

export function getAgencyKeyMetadata(): AgencyKeyMetadata | null {
  if (cachedAgencyKeyMeta) return cachedAgencyKeyMeta;
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      const raw = window.localStorage.getItem(AGENCY_KEY_META_STORAGE_KEY);
      if (raw) {
        cachedAgencyKeyMeta = JSON.parse(raw) as AgencyKeyMetadata;
        return cachedAgencyKeyMeta;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function isAgencyKeyProvisioned(): boolean {
  if (!hasProvisionedQRKey()) return false;
  const meta = getAgencyKeyMetadata();
  return meta?.source === 'admin-provisioned';
}

async function aesGcmEncryptRaw(
  keyBytes: Uint8Array,
  iv: Uint8Array,
  aad: Uint8Array,
  plaintext: Uint8Array
): Promise<Uint8Array> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const cryptoKey = await subtle.importKey(
      'raw',
      toExactArrayBuffer(keyBytes),
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt']
    );
    const encryptedBuf = await subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: toExactArrayBuffer(iv),
        additionalData: toExactArrayBuffer(aad),
        tagLength: 128,
      },
      cryptoKey,
      toExactArrayBuffer(plaintext)
    );
    return new Uint8Array(encryptedBuf);
  }
  return aes256GcmEncryptFallback(keyBytes, iv, aad, plaintext);
}

async function aesGcmDecryptRaw(
  keyBytes: Uint8Array,
  iv: Uint8Array,
  aad: Uint8Array,
  ciphertext: Uint8Array
): Promise<Uint8Array> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const cryptoKey = await subtle.importKey(
      'raw',
      toExactArrayBuffer(keyBytes),
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt']
    );
    const decryptedBuf = await subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: toExactArrayBuffer(iv),
        additionalData: toExactArrayBuffer(aad),
        tagLength: 128,
      },
      cryptoKey,
      toExactArrayBuffer(ciphertext)
    );
    return new Uint8Array(decryptedBuf);
  }
  return aes256GcmDecryptFallback(keyBytes, iv, aad, ciphertext);
}

function decodeKeyMaterialInput(keyInput: Uint8Array | string): Uint8Array {
  let bytes: Uint8Array;
  if (typeof keyInput === 'string') {
    const trimmed = keyInput.trim();
    if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
      bytes = new Uint8Array(32);
      for (let i = 0; i < 32; i++) {
        bytes[i] = parseInt(trimmed.slice(i * 2, i * 2 + 2), 16);
      }
    } else {
      bytes = base64UrlToBytes(trimmed);
    }
  } else {
    bytes = new Uint8Array(keyInput);
  }
  if (bytes.byteLength !== 32) {
    throw new QRHandoverError(
      'INVALID_TOKEN',
      `AES-256-GCM key must be exactly 32 bytes (256 bits); received ${bytes.byteLength} bytes.`
    );
  }
  return bytes;
}

/**
 * Provisions an out-of-band 256-bit AES-GCM key on this device/runtime.
 * Keys are stored locally in the provisioned keystore and are NEVER embedded in QR codes.
 */
export function provisionQRHandoverKey(
  keyInput: Uint8Array | string,
  options?: { source?: 'admin-provisioned' | 'local-ephemeral'; keyVersion?: number; fingerprint?: string }
): { byteLength: number } {
  const raw = decodeKeyMaterialInput(keyInput);
  provisionedAesKeyBytes = raw;
  autoProvisionDisabled = false;
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.setItem(QR_KEY_STORAGE_KEY, bytesToBase64Url(raw));
    } catch {
      // ignore storage quota errors
    }
  }
  const prevMeta = getAgencyKeyMetadata();
  saveAgencyKeyMetadata({
    source: options?.source ?? 'admin-provisioned',
    keyVersion: options?.keyVersion ?? (prevMeta?.keyVersion ? prevMeta.keyVersion : 1),
    provisionedAt: new Date().toISOString(),
    fingerprint: options?.fingerprint,
  });
  return { byteLength: raw.byteLength };
}

/**
 * Generates and provisions a fresh CSPRNG 256-bit key in local device storage.
 */
export function generateAndProvisionQRKey(): { rawKeyBase64Url: string } {
  const raw = new Uint8Array(32);
  globalThis.crypto.getRandomValues(raw);
  provisionQRHandoverKey(raw, { source: 'local-ephemeral' });
  return { rawKeyBase64Url: bytesToBase64Url(raw) };
}

export function clearProvisionedQRKeys(options?: { disableAutoProvision?: boolean }): void {
  provisionedAesKeyBytes = null;
  cachedAgencyKeyMeta = null;
  autoProvisionDisabled = Boolean(options?.disableAutoProvision);
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.removeItem(QR_KEY_STORAGE_KEY);
      window.localStorage.removeItem(AGENCY_KEY_META_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
}

export function hasProvisionedQRKey(): boolean {
  if (provisionedAesKeyBytes && provisionedAesKeyBytes.byteLength === 32) return true;
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      const stored = window.localStorage.getItem(QR_KEY_STORAGE_KEY);
      if (stored) {
        const decoded = decodeKeyMaterialInput(stored);
        provisionedAesKeyBytes = decoded;
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Returns the local provisioned AES-256-GCM key and short SHA-256 fingerprint
 * strictly for out-of-band device pairing UI (NEVER embedded in QR payloads).
 */
export async function getProvisionedQRKeySnapshot(): Promise<{
  rawKeyBase64Url: string;
  fingerprint: string;
}> {
  const bytes = getActiveProvisionedKeyBytes();
  const rawKeyBase64Url = bytesToBase64Url(bytes);
  const digest = await sha256(rawKeyBase64Url);
  return {
    rawKeyBase64Url,
    fingerprint: digest.slice(0, 8).toUpperCase(),
  };
}

/**
 * Derives and provisions a 256-bit AES-GCM key from an out-of-band agency passphrase
 * using PBKDF2-SHA256 (100,000 iterations) so paired devices/browsers can sync locally offline.
 */
export async function provisionQRHandoverPassphrase(
  passphrase: string
): Promise<{ rawKeyBase64Url: string; fingerprint: string }> {
  const clean = passphrase.trim();
  if (clean.length < 6) {
    throw new QRHandoverError(
      'INVALID_TOKEN',
      'Agency passphrase must be at least 6 characters.'
    );
  }
  const passBytes = new TextEncoder().encode(clean);
  const salt = new TextEncoder().encode('F2R-EMS-ED-PROVISION-V1');
  let derived: Uint8Array;
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const baseKey = await subtle.importKey(
      'raw',
      toExactArrayBuffer(passBytes),
      'PBKDF2',
      false,
      ['deriveBits']
    );
    const bits = await subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt: toExactArrayBuffer(salt),
        iterations: 100_000,
        hash: 'SHA-256',
      },
      baseKey,
      256
    );
    derived = new Uint8Array(bits);
  } else {
    derived = pbkdf2Sha256Fallback(passBytes, salt, 100_000, 32);
  }
  const rawKeyBase64Url = bytesToBase64Url(derived);
  const digest = await sha256(rawKeyBase64Url);
  const fingerprint = digest.slice(0, 8).toUpperCase();
  provisionQRHandoverKey(derived, { source: 'admin-provisioned', fingerprint });
  return {
    rawKeyBase64Url,
    fingerprint,
  };
}

/**
 * Returns the configured 256-bit shared agency key from `VITE_DEV_AES_KEY` (64 hex chars)
 * when available in the Vite build environment so paired demo browsers encrypt/decrypt QRs
 * seamlessly without manual key entry. Never embedded inside any QR payload.
 */
export function getConfiguredSharedQRKeyBytes(): Uint8Array | null {
  try {
    const hex = (import.meta.env?.VITE_DEV_AES_KEY as string | undefined)?.trim();
    if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) return null;
    const out = new Uint8Array(32);
    for (let i = 0; i < 32; i++) {
      out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  } catch {
    return null;
  }
}

export function getActiveProvisionedKeyBytes(): Uint8Array {
  if (hasProvisionedQRKey() && provisionedAesKeyBytes) {
    return provisionedAesKeyBytes;
  }
  if (autoProvisionDisabled) {
    throw new QRHandoverError(
      'UNAUTHORIZED',
      'AES-256-GCM decryption key is not provisioned on this device. Provision the shared EMS/ED key out-of-band before scanning or generating QRs.'
    );
  }
  // Prefer the configured shared agency key when present so Paramedic and ED browsers
  // can encrypt/decrypt QRs immediately without asking for manual AES key entry.
  const shared = getConfiguredSharedQRKeyBytes();
  if (shared) {
    provisionQRHandoverKey(shared, { source: 'admin-provisioned' });
    return shared;
  }
  // Fallback: initialize a local device key in localStorage/memory (never embedded inside any QR)
  const raw = new Uint8Array(32);
  globalThis.crypto.getRandomValues(raw);
  provisionQRHandoverKey(raw, { source: 'local-ephemeral' });
  return raw;
}

function pruneEmptyValues<T>(value: T): T | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? undefined : (trimmed as unknown as T);
  }
  if (Array.isArray(value)) {
    const cleaned = value
      .map((item) => pruneEmptyValues(item))
      .filter((item) => item !== undefined);
    return cleaned.length === 0 ? undefined : (cleaned as unknown as T);
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const cleaned = pruneEmptyValues(v);
      if (cleaned !== undefined) {
        out[k] = cleaned;
      }
    }
    return Object.keys(out).length === 0 ? undefined : (out as unknown as T);
  }
  return value;
}

function encodeGenderShort(g?: string): string | undefined {
  if (!g) return undefined;
  if (g === 'Male') return 'M';
  if (g === 'Female') return 'F';
  if (g === 'Other') return 'O';
  return g;
}

function decodeGenderShort(g?: string): PatientClinicalProfile['identification']['gender'] {
  if (!g) return '';
  if (g === 'M') return 'Male';
  if (g === 'F') return 'Female';
  if (g === 'O') return 'Other';
  return g as PatientClinicalProfile['identification']['gender'];
}

/**
 * Unoptimized legacy full-object baseline strictly for comparing byte size reduction
 * before compact schema, empty pruning, and DEFLATE compression.
 */
function buildLegacyUnoptimizedJson(
  handover: UnifiedClinicalHandoverRecord,
  meta?: { tokenId?: string; hospitalName?: string; expiresAt?: string }
): string {
  const p = handover.clinicalProfile;
  const full = {
    schemaVersion: 1,
    handoverId: handover.handoverId,
    patientId: handover.patientId,
    incidentId: handover.incidentId,
    encounterId: handover.encounterId,
    tokenId: meta?.tokenId || '',
    hospitalName: meta?.hospitalName || p.paramedicDetails.hospitalDestination || DEFAULT_HOSPITAL_NAME,
    expiresAt: meta?.expiresAt || '',
    status: handover.status,
    edReconciled: handover.edReconciled,
    reconciledAt: handover.reconciledAt || null,
    reconciledBy: handover.reconciledBy || null,
    identification: { ...p.identification },
    emergencyDetails: { ...p.emergency },
    vitals: p.vitals.slice(0, 5),
    medicalHistory: { ...p.medicalHistory },
    clinicalAssessment: { ...p.clinicalAssessment },
    paramedicDetails: { ...p.paramedicDetails },
    verifiedRecords: handover.verifiedRecords.slice(0, 12),
    paramedicNarrative: handover.paramedicNarrative,
    provenanceSummary: handover.provenanceSummary,
  };
  return JSON.stringify(full);
}

/**
 * Builds the pruned, emergency-only short-key JSON object (COMPACT_EMERGENCY_QR_SCHEMA).
 * Excludes lengthy past medical history, long-term medication lists, duplicate records,
 * empty/null fields, UI metadata, debug data, and FHIR structures.
 * Preserves existing allergy/critical status ONLY when explicitly pre-recorded.
 */
export function buildCompactEmergencyPayload(
  handover: UnifiedClinicalHandoverRecord,
  meta?: { tokenId?: string; hospitalName?: string; expiresAt?: string }
): Record<string, unknown> {
  const p = handover.clinicalProfile;
  const meds = handover.verifiedRecords.filter((r) => !r.isProcedure).slice(0, 10);
  const procs = handover.verifiedRecords.filter((r) => r.isProcedure).slice(0, 10);

  const primaryFindings = [
    p.clinicalAssessment.injuryObservations,
    p.clinicalAssessment.symptoms,
  ]
    .map((s) => (s || '').trim())
    .filter(Boolean)
    .join('; ');

  const clinicalObs = (
    p.clinicalAssessment.paramedicAssessmentNotes || handover.paramedicNarrative || ''
  ).trim();

  const verificationCode =
    handover.status === 'ACKNOWLEDGED' || handover.doctorAcknowledged
      ? 'A'
      : handover.edReconciled || handover.status === 'RECONCILED'
      ? 'R'
      : 'P';

  const hospitalDest =
    meta?.hospitalName ||
    p.paramedicDetails.hospitalDestination ||
    DEFAULT_HOSPITAL_NAME;

  const raw = {
    v: 2,
    pid: handover.patientId,
    eid: handover.encounterId || p.encounterId,
    iid: handover.incidentId || p.emergency.incidentId,
    id: {
      n: p.identification.fullName,
      a: p.identification.age,
      au: p.identification.age !== null && p.identification.ageUnit === 'months' ? 'm' : undefined,
      g: encodeGenderShort(p.identification.gender),
      dt: p.identification.dateOfBirth || undefined,
      s: p.identification.identificationStatus === 'Identified' ? 1 : undefined,
    },
    em: {
      c: p.emergency.chiefComplaint,
      p: p.emergency.emergencyType,
      m: p.emergency.mechanismOfInjury,
      t: p.emergency.incidentDateTime,
    },
    vs: p.vitals.slice(0, 3).map((v) => ({
      t: v.recordedAt,
      s: v.bloodPressureSystolic,
      d: v.bloodPressureDiastolic,
      h: v.heartRate,
      r: v.respiratoryRate,
      o: v.spo2,
      tp: v.temperature,
      tu: v.temperature !== null && v.temperatureUnit === 'F' ? 'F' : undefined,
      g: v.gcs,
    })),
    as: {
      c: p.clinicalAssessment.consciousnessLevel,
      a: p.clinicalAssessment.airwayCondition,
      b: p.clinicalAssessment.breathingCondition,
      r: p.clinicalAssessment.circulation,
      f: primaryFindings,
      o: clinicalObs,
    },
    // Preserve allergy / critical status ONLY if already explicitly present; never fabricate
    ks: {
      al: p.medicalHistory.knownAllergies,
      hx: p.medicalHistory.existingConditions,
    },
    tx: meds.map((m) => ({
      n: m.drug,
      ds: m.unit !== 'N/A' || m.dose !== 0 ? m.dose : undefined,
      u: m.unit !== 'N/A' ? m.unit : undefined,
      rt: m.route !== 'N/A' ? m.route : undefined,
      t: m.administeredAt,
    })),
    pr: procs.map((pr) => ({
      n: pr.procedureName || pr.drug,
      t: pr.administeredAt,
    })),
    hd: {
      hid: handover.handoverId !== `HND-${handover.patientId}` ? handover.handoverId : undefined,
      shid: handover.shiftId,
      tid: meta?.tokenId,
      p: p.paramedicDetails.paramedicId,
      u: p.paramedicDetails.ambulanceId,
      d: hospitalDest,
      t: p.paramedicDetails.handoverTime || handover.submittedAt || handover.updatedAt,
      nt: p.paramedicDetails.additionalHandoverNotes || undefined,
      v: verificationCode,
      exp: meta?.expiresAt,
    },
  };

  return (pruneEmptyValues(raw) || { v: 2, pid: handover.patientId }) as Record<string, unknown>;
}

function reconstructHandoverFromDecodedObject(parsed: any): DecodedHandoverQR | null {
  if (!parsed || !parsed.pid) return null;
  const nowIso = new Date().toISOString();

  // Support v2 optimized compact schema
  if (parsed.v === 2) {
    const pid = String(parsed.pid);
    const eid = parsed.eid ? String(parsed.eid) : pid;
    const iid = parsed.iid ? String(parsed.iid) : '';
    const vCode = parsed.hd?.v;
    const edReconciled = vCode === 'R' || vCode === 'A';
    const status: UnifiedClinicalHandoverRecord['status'] =
      vCode === 'A' ? 'ACKNOWLEDGED' : vCode === 'R' ? 'RECONCILED' : 'SUBMITTED';

    const vitals: VitalSignObservation[] = Array.isArray(parsed.vs)
      ? parsed.vs.map((v: any, idx: number) => ({
          id: `qr-vit-${idx}`,
          recordedAt: v.t || nowIso,
          hlcTimestamp: `${Date.now()}:0001:QR`,
          bloodPressureSystolic: typeof v.s === 'number' ? v.s : null,
          bloodPressureDiastolic: typeof v.d === 'number' ? v.d : null,
          heartRate: typeof v.h === 'number' ? v.h : null,
          respiratoryRate: typeof v.r === 'number' ? v.r : null,
          spo2: typeof v.o === 'number' ? v.o : null,
          temperature: typeof v.tp === 'number' ? v.tp : null,
          temperatureUnit: v.tu === 'F' ? 'F' : 'C',
          gcs: typeof v.g === 'number' ? v.g : null,
          bloodGlucose: null,
          source: 'manual' as const,
        }))
      : [];

    const meds: ConfirmedRecord[] = Array.isArray(parsed.tx)
      ? parsed.tx.map((t: any, idx: number) => ({
          id: `qr-tx-${idx}`,
          eventId: `qr-evt-${idx}`,
          hlcTimestamp: `${new Date(t.t || nowIso).getTime()}:0001:MEDIC`,
          patientId: pid,
          encounterId: eid,
          drug: t.n || 'Treatment',
          procedureName: null,
          isProcedure: false,
          dose: typeof t.ds === 'number' ? t.ds : 0,
          unit: t.u || 'N/A',
          route: t.rt || 'N/A',
          reason: (parsed.em?.c || 'other medical') as ConfirmedRecord['reason'],
          administeredAt: t.t || nowIso,
          capturedAt: t.t || nowIso,
          rawText: '',
          previousHash: '0'.repeat(64),
          hash: `qr-hash-m-${idx}`,
          timestamp: new Date(t.t || nowIso).getTime(),
          safetyWarnings: [],
          safetyAcknowledged: true,
          verifiedByParamedic: true,
          edReconciled,
          isReconciled: edReconciled,
          syncStatus: edReconciled ? 'SYNCED' : 'PENDING',
        }))
      : [];

    const procs: ConfirmedRecord[] = Array.isArray(parsed.pr)
      ? parsed.pr.map((pr: any, idx: number) => ({
          id: `qr-pr-${idx}`,
          eventId: `qr-evt-pr-${idx}`,
          hlcTimestamp: `${new Date(pr.t || nowIso).getTime()}:0001:MEDIC`,
          patientId: pid,
          encounterId: eid,
          drug: pr.n || 'Procedure',
          procedureName: pr.n || 'Procedure',
          isProcedure: true,
          dose: 1,
          unit: 'N/A',
          route: 'N/A',
          reason: (parsed.em?.c || 'other medical') as ConfirmedRecord['reason'],
          administeredAt: pr.t || nowIso,
          capturedAt: pr.t || nowIso,
          rawText: '',
          previousHash: '0'.repeat(64),
          hash: `qr-hash-p-${idx}`,
          timestamp: new Date(pr.t || nowIso).getTime(),
          safetyWarnings: [],
          safetyAcknowledged: true,
          verifiedByParamedic: true,
          edReconciled,
          isReconciled: edReconciled,
          syncStatus: edReconciled ? 'SYNCED' : 'PENDING',
        }))
      : [];

    const verifiedRecords = [...meds, ...procs];
    const hospDest = parsed.hd?.d || DEFAULT_HOSPITAL_NAME;
    const notesText = parsed.as?.o || '';

    const clinicalProfile: PatientClinicalProfile = {
      patientId: pid,
      encounterId: eid,
      shiftId: parsed.hd?.shid ? String(parsed.hd.shid) : undefined,
      identification: {
        patientId: pid,
        fullName: parsed.id?.n || '',
        age: typeof parsed.id?.a === 'number' ? parsed.id.a : null,
        ageUnit: parsed.id?.au === 'm' ? 'months' : 'years',
        gender: decodeGenderShort(parsed.id?.g),
        dateOfBirth: parsed.id?.dt || '',
        identificationStatus: parsed.id?.s === 1 || parsed.id?.n ? 'Identified' : 'Unidentified',
      },
      emergency: {
        incidentId: iid,
        emergencyType: parsed.em?.p || '',
        chiefComplaint: parsed.em?.c || '',
        incidentLocation: '',
        incidentDateTime: parsed.em?.t || '',
        mechanismOfInjury: parsed.em?.m || '',
      },
      vitals,
      medicalHistory: {
        // Never represent unknown/omitted as negative
        knownAllergies: parsed.ks?.al || '',
        existingConditions: parsed.ks?.hx || '',
        currentMedications: '',
        relevantHistory: '',
      },
      clinicalAssessment: {
        consciousnessLevel: parsed.as?.c || '',
        airwayCondition: parsed.as?.a || '',
        breathingCondition: parsed.as?.b || '',
        circulation: parsed.as?.r || '',
        injuryObservations: parsed.as?.f || '',
        symptoms: '',
        paramedicAssessmentNotes: notesText,
      },
      paramedicDetails: {
        paramedicId: parsed.hd?.p || '',
        ambulanceId: parsed.hd?.u || '',
        hospitalDestination: hospDest,
        handoverTime: parsed.hd?.t || '',
        additionalHandoverNotes: parsed.hd?.nt || '',
      },
      verifiedByParamedic: true,
      updatedAt: nowIso,
      hlcTimestamp: nextHLCTimestamp(),
    };

    const handover: UnifiedClinicalHandoverRecord = {
      handoverId: parsed.hd?.hid || `HND-${eid}`,
      patientId: pid,
      encounterId: eid,
      incidentId: iid,
      shiftId: parsed.hd?.shid ? String(parsed.hd.shid) : undefined,
      hlcTimestamp: nextHLCTimestamp(),
      createdAt: nowIso,
      updatedAt: nowIso,
      status,
      edReconciled,
      doctorAcknowledged: vCode === 'A',
      clinicalProfile,
      verifiedRecords,
      provenanceSummary: {
        aiExtractedCount: 0,
        manualCount: vitals.length,
        humanVerifiedCount: verifiedRecords.length + 1,
        notes: [],
      },
      paramedicNarrative: notesText,
      clinicalSummaryText: '',
      fhirBundle: null,
    };

    return {
      handover,
      tokenId: parsed.hd?.tid || 'PORTABLE-QR',
      hospitalName: hospDest,
      expiresAt: parsed.hd?.exp || undefined,
    };
  }

  // Backward-compatible support for v1 schema payloads
  if (parsed.v !== 1) return null;

  const vitals: VitalSignObservation[] = Array.isArray(parsed.vit)
    ? parsed.vit.map((v: any, idx: number) => ({
        id: `qr-vit-${idx}`,
        recordedAt: v.t || nowIso,
        hlcTimestamp: `${Date.now()}:0001:QR`,
        bloodPressureSystolic: v.s ?? null,
        bloodPressureDiastolic: v.d ?? null,
        heartRate: v.hr ?? null,
        respiratoryRate: v.rr ?? null,
        spo2: v.sp ?? null,
        temperature: v.tp ?? null,
        temperatureUnit: v.tu === 'F' ? 'F' : 'C',
        gcs: v.g ?? null,
        bloodGlucose: v.bg ?? null,
        source: 'manual' as const,
      }))
    : [];

  const verifiedRecords: ConfirmedRecord[] = Array.isArray(parsed.tx)
    ? parsed.tx.map((t: any, idx: number) => ({
        id: `qr-tx-${idx}`,
        eventId: `qr-evt-${idx}`,
        hlcTimestamp: `${new Date(t.t || nowIso).getTime()}:0001:MEDIC-04`,
        patientId: parsed.pid,
        encounterId: parsed.eid || parsed.pid,
        drug: t.d || 'Treatment',
        procedureName: t.p ? t.d : null,
        isProcedure: Boolean(t.p),
        dose: typeof t.ds === 'number' ? t.ds : 0,
        unit: t.u || 'N/A',
        route: t.r || 'N/A',
        reason: t.re || 'other medical',
        administeredAt: t.t || nowIso,
        capturedAt: t.t || nowIso,
        rawText: t.raw || '',
        additionalDetails: t.det || undefined,
        previousHash: '0'.repeat(64),
        hash: `qr-hash-${idx}`,
        timestamp: new Date(t.t || nowIso).getTime(),
        safetyWarnings: [],
        safetyAcknowledged: true,
        verifiedByParamedic: true,
        edReconciled: Boolean(parsed.rec),
        isReconciled: Boolean(parsed.rec),
        syncStatus: parsed.rec ? 'SYNCED' : 'PENDING',
      }))
    : [];

  const clinicalProfile: PatientClinicalProfile = {
    patientId: parsed.pid,
    encounterId: parsed.eid || parsed.pid,
    identification: {
      patientId: parsed.pid,
      fullName: parsed.id?.n || '',
      age: parsed.id?.a ?? null,
      ageUnit: parsed.id?.au === 'months' ? 'months' : 'years',
      gender: parsed.id?.g || '',
      dateOfBirth: parsed.id?.dob || '',
      identificationStatus: parsed.id?.st === 'Identified' ? 'Identified' : 'Unidentified',
    },
    emergency: {
      incidentId: parsed.iid || '',
      emergencyType: parsed.em?.t || '',
      chiefComplaint: parsed.em?.cc || '',
      incidentLocation: parsed.em?.loc || '',
      incidentDateTime: parsed.em?.dt || '',
      mechanismOfInjury: parsed.em?.moi || '',
    },
    vitals,
    medicalHistory: {
      knownAllergies: parsed.mh?.al || '',
      existingConditions: parsed.mh?.ec || '',
      currentMedications: parsed.mh?.cm || '',
      relevantHistory: parsed.mh?.rh || '',
    },
    clinicalAssessment: {
      consciousnessLevel: parsed.ca?.cl || '',
      airwayCondition: parsed.ca?.aw || '',
      breathingCondition: parsed.ca?.br || '',
      circulation: parsed.ca?.ci || '',
      injuryObservations: parsed.ca?.inj || '',
      symptoms: parsed.ca?.sym || '',
      paramedicAssessmentNotes: parsed.ca?.nt || '',
    },
    paramedicDetails: {
      paramedicId: parsed.pm?.pid || '',
      ambulanceId: parsed.pm?.aid || '',
      hospitalDestination: parsed.pm?.dst || parsed.hosp || DEFAULT_HOSPITAL_NAME,
      handoverTime: parsed.pm?.ht || '',
      additionalHandoverNotes: parsed.pm?.nt || '',
    },
    verifiedByParamedic: true,
    updatedAt: nowIso,
    hlcTimestamp: `${Date.now()}:0001:QR`,
  };

  const handover: UnifiedClinicalHandoverRecord = {
    handoverId: parsed.hid || `HND-${parsed.pid}`,
    patientId: parsed.pid,
    encounterId: parsed.eid || parsed.pid,
    incidentId: parsed.iid || '',
    hlcTimestamp: `${Date.now()}:0001:QR`,
    createdAt: nowIso,
    updatedAt: nowIso,
    status: parsed.st || (parsed.rec ? 'RECONCILED' : 'SUBMITTED'),
    edReconciled: Boolean(parsed.rec),
    reconciledAt: parsed.rat || undefined,
    reconciledBy: parsed.rby || undefined,
    doctorAcknowledged: parsed.st === 'ACKNOWLEDGED',
    clinicalProfile,
    verifiedRecords,
    provenanceSummary: {
      aiExtractedCount: verifiedRecords.length,
      manualCount: vitals.length,
      humanVerifiedCount: verifiedRecords.length + 1,
      notes: [],
    },
    paramedicNarrative: parsed.nar || '',
    clinicalSummaryText: '',
    fhirBundle: null,
  };

  return {
    handover,
    tokenId: parsed.tid || 'PORTABLE-QR',
    hospitalName: parsed.hosp || DEFAULT_HOSPITAL_NAME,
    expiresAt: parsed.exp || undefined,
  };
}

/**
 * Synchronously encodes an optimized emergency handover snapshot using compact JSON +
 * pako DEFLATE when beneficial (`z_...` if deflated, `p_...` if raw JSON).
 */
export function encodeHandoverQRPayload(
  handover: UnifiedClinicalHandoverRecord,
  meta?: { tokenId?: string; hospitalName?: string; expiresAt?: string }
): string {
  const compact = buildCompactEmergencyPayload(handover, meta);
  const compactBytes = new TextEncoder().encode(JSON.stringify(compact));
  const compressed = deflateRaw(compactBytes, { level: 9 });
  if (compressed.length < compactBytes.length) {
    return `z_${bytesToBase64Url(compressed)}`;
  }
  return `p_${bytesToBase64Url(compactBytes)}`;
}

/**
 * Compresses (pako DEFLATE when beneficial) and encrypts the compact emergency handover
 * using AES-256-GCM with the device's provisioned 256-bit key (never embedded in QR).
 * Returns `e2_<base64url>` along with measured payload size metrics.
 */
export async function encodeEncryptedHandoverQRPayload(
  handover: UnifiedClinicalHandoverRecord,
  meta?: { tokenId?: string; hospitalName?: string; expiresAt?: string }
): Promise<{ encryptedPayload: string; metrics: QRPayloadSizeMetrics }> {
  const keyBytes = getActiveProvisionedKeyBytes();

  const unoptimizedJson = buildLegacyUnoptimizedJson(handover, meta);
  const unoptimizedJsonBytes = new TextEncoder().encode(unoptimizedJson).byteLength;

  const compactObj = buildCompactEmergencyPayload(handover, meta);
  const compactJson = JSON.stringify(compactObj);
  const compactJsonBuf = new TextEncoder().encode(compactJson);
  const compactJsonBytes = compactJsonBuf.byteLength;

  const deflated = deflateRaw(compactJsonBuf, { level: 9 });
  const compressionApplied = deflated.byteLength < compactJsonBytes;
  const bodyBytes = compressionApplied ? deflated : compactJsonBuf;
  const compressedBytes = bodyBytes.byteLength;

  const flags = QR_CRYPTO_VERSION_BITS | (compressionApplied ? QR_FLAG_DEFLATED : 0);
  const headerAad = new Uint8Array([QR_CRYPTO_MAGIC, flags]);
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);

  const ciphertextBytes = await aesGcmEncryptRaw(keyBytes, iv, headerAad, bodyBytes);
  const packet = new Uint8Array(2 + iv.byteLength + ciphertextBytes.byteLength);
  packet[0] = QR_CRYPTO_MAGIC;
  packet[1] = flags;
  packet.set(iv, 2);
  packet.set(ciphertextBytes, 14);

  const encryptedPayload = `e2_${bytesToBase64Url(packet)}`;
  const encryptedPayloadBytes = new TextEncoder().encode(encryptedPayload).byteLength;
  const savingsVsUnoptimizedPct =
    unoptimizedJsonBytes > 0
      ? Math.max(
          0,
          Math.round(((unoptimizedJsonBytes - encryptedPayloadBytes) / unoptimizedJsonBytes) * 100)
        )
      : 0;

  return {
    encryptedPayload,
    metrics: {
      unoptimizedJsonBytes,
      compactJsonBytes,
      compressedBytes,
      encryptedPayloadBytes,
      compressionApplied,
      savingsVsUnoptimizedPct,
    },
  };
}

/**
 * Encrypts the COMPLETE `UnifiedClinicalHandoverRecord` (including full clinicalProfile,
 * medicalHistory, verifiedRecords, paramedicNarrative, and FHIR R4 bundle) using AES-256-GCM
 * + pako DEFLATE for Internet handover (`f2_full_<base64url>`). Never embeds keys in payload.
 */
export async function encodeEncryptedFullInternetHandover(
  handover: UnifiedClinicalHandoverRecord
): Promise<string> {
  const keyBytes = getActiveProvisionedKeyBytes();
  const jsonBytes = new TextEncoder().encode(JSON.stringify(handover));
  const deflated = deflateRaw(jsonBytes, { level: 9 });
  const compressionApplied = deflated.byteLength < jsonBytes.byteLength;
  const bodyBytes = compressionApplied ? deflated : jsonBytes;

  const flags = 0x06 | (compressionApplied ? QR_FLAG_DEFLATED : 0);
  const headerAad = new Uint8Array([QR_CRYPTO_MAGIC, flags]);
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);

  const ciphertextBytes = await aesGcmEncryptRaw(keyBytes, iv, headerAad, bodyBytes);
  const packet = new Uint8Array(2 + iv.byteLength + ciphertextBytes.byteLength);
  packet[0] = QR_CRYPTO_MAGIC;
  packet[1] = flags;
  packet.set(iv, 2);
  packet.set(ciphertextBytes, 14);

  return `f2_full_${bytesToBase64Url(packet)}`;
}

/**
 * Decrypts and authenticates a full-record Internet handover envelope (`f2_full_...` or `e2_...`).
 * Verifies that a provisioned key exists before attempting decryption; never fabricates a key on ED.
 */
export async function decodeEncryptedFullInternetHandover(
  envelope: string
): Promise<UnifiedClinicalHandoverRecord> {
  const trimmed = envelope.trim();
  if (!hasProvisionedQRKey()) {
    throw new QRHandoverError(
      'UNAUTHORIZED',
      'Awaiting secure key provisioning: provision the shared EMS/ED key out-of-band.'
    );
  }

  if (trimmed.startsWith('e2_')) {
    const decoded = await decodeEncryptedHandoverQRPayload(trimmed);
    if (!decoded) {
      throw new QRHandoverError('INVALID_TOKEN', 'Invalid encrypted handover envelope.');
    }
    return decoded.handover;
  }

  if (!trimmed.startsWith('f2_full_')) {
    throw new QRHandoverError('INVALID_TOKEN', 'Unsupported encrypted handover envelope format.');
  }

  let packet: Uint8Array;
  try {
    packet = base64UrlToBytes(trimmed.slice('f2_full_'.length));
  } catch {
    throw new QRHandoverError('INVALID_TOKEN', 'Malformed encrypted Internet handover encoding.');
  }

  if (packet.byteLength < 32 || packet[0] !== QR_CRYPTO_MAGIC) {
    throw new QRHandoverError('INVALID_TOKEN', 'Corrupted encrypted Internet handover header.');
  }

  const flags = packet[1];
  const isDeflated = Boolean(flags & QR_FLAG_DEFLATED);
  const headerAad = packet.slice(0, 2);
  const iv = packet.slice(2, 14);
  const ciphertext = packet.slice(14);
  const keyBytes = getActiveProvisionedKeyBytes();

  let plaintextBytes: Uint8Array;
  try {
    plaintextBytes = await aesGcmDecryptRaw(keyBytes, iv, headerAad, ciphertext);
  } catch {
    throw new QRHandoverError(
      'UNAUTHORIZED',
      'Awaiting secure key provisioning: AES-256-GCM key does not match the Paramedic device key.'
    );
  }

  try {
    const jsonBytes = isDeflated ? inflateRaw(plaintextBytes) : plaintextBytes;
    const parsed = JSON.parse(new TextDecoder().decode(jsonBytes)) as UnifiedClinicalHandoverRecord;
    if (!parsed?.patientId || !parsed?.encounterId || !parsed?.clinicalProfile) {
      throw new QRHandoverError(
        'INVALID_TOKEN',
        'Decrypted handover payload is missing required patient or encounter identifiers.'
      );
    }
    return parsed;
  } catch (err) {
    if (err instanceof QRHandoverError) throw err;
    throw new QRHandoverError('INVALID_TOKEN', 'Unable to parse decrypted handover JSON.');
  }
}

function extractPrefixedToken(input: string, prefixes: string[]): string | null {
  const trimmed = input.trim().replace(/^["'`]+|["'`]+$/g, '');
  if (!trimmed) return null;

  let normalized = trimmed;
  try {
    normalized = decodeURIComponent(trimmed);
  } catch {
    normalized = trimmed;
  }

  // Collapse internal whitespace that clipboard/PDF managers sometimes wrap across lines
  const compact = normalized.replace(/[\r\n\s]+/g, '');

  for (const prefix of prefixes) {
    const directRe = new RegExp(`^${prefix}[A-Za-z0-9_-]{12,}$`);
    if (directRe.test(compact)) return compact;

    const hashRe = new RegExp(`#/(?:handover|emergency-record)/(${prefix}[A-Za-z0-9_-]{12,})`);
    const pathRe = new RegExp(`/(?:handover|emergency-record)/(${prefix}[A-Za-z0-9_-]{12,})`);
    const m = hashRe.exec(compact) || pathRe.exec(compact);
    if (m) return m[1];
  }

  return null;
}

/**
 * Decodes, verifies AES-256-GCM integrity, and decompresses (when DEFLATE flag is set)
 * an encrypted `e2_...` QR payload using the locally provisioned key.
 */
export async function decodeEncryptedHandoverQRPayload(
  input: string
): Promise<DecodedHandoverQR | null> {
  const encoded = extractPrefixedToken(input, ['e2_']);
  if (!encoded) return null;

  let packet: Uint8Array;
  try {
    packet = base64UrlToBytes(encoded.slice(3));
  } catch {
    throw new QRHandoverError('INVALID_TOKEN', 'Malformed encrypted QR encoding.');
  }

  // Minimum: 2-byte header + 12-byte IV + 16-byte GCM auth tag + >=2 bytes payload
  if (packet.byteLength < 32 || packet[0] !== QR_CRYPTO_MAGIC) {
    throw new QRHandoverError(
      'INVALID_TOKEN',
      'Invalid or corrupted encrypted QR packet header.'
    );
  }

  const flags = packet[1];
  const isDeflated = Boolean(flags & QR_FLAG_DEFLATED);
  const headerAad = packet.slice(0, 2);
  const iv = packet.slice(2, 14);
  const ciphertext = packet.slice(14);

  const keyBytes = getActiveProvisionedKeyBytes();

  let plaintextBytes: Uint8Array;
  try {
    plaintextBytes = await aesGcmDecryptRaw(keyBytes, iv, headerAad, ciphertext);
  } catch {
    throw new QRHandoverError(
      'INVALID_TOKEN',
      'AES-256-GCM decryption failed: QR payload was tampered with or signed with a different key.'
    );
  }

  try {
    const jsonBytes = isDeflated ? inflateRaw(plaintextBytes) : plaintextBytes;
    const parsed = JSON.parse(new TextDecoder().decode(jsonBytes));
    const reconstructed = reconstructHandoverFromDecodedObject(parsed);
    if (!reconstructed) {
      throw new QRHandoverError(
        'INVALID_TOKEN',
        'Decrypted QR payload is missing required patient handover identifiers.'
      );
    }
    return reconstructed;
  } catch (err) {
    if (err instanceof QRHandoverError) throw err;
    throw new QRHandoverError(
      'INVALID_TOKEN',
      'Decompression or JSON decoding failed for decrypted QR payload.'
    );
  }
}

export interface DecodedHandoverQR {
  handover: UnifiedClinicalHandoverRecord;
  tokenId: string;
  hospitalName: string;
  expiresAt?: string;
}

/**
 * Decodes a compressed (`z_...`) or compact JSON (`p_...`) handover QR payload
 * into a structured UnifiedClinicalHandoverRecord without requiring local IndexedDB.
 */
export function decodeHandoverQRPayload(input: string): DecodedHandoverQR | null {
  const encoded = extractPrefixedToken(input, ['z_', 'p_']);
  if (!encoded) return null;

  try {
    const rawBytes = base64UrlToBytes(encoded.slice(2));
    const jsonBytes = encoded.startsWith('z_') ? inflateRaw(rawBytes) : rawBytes;
    const parsed = JSON.parse(new TextDecoder().decode(jsonBytes)) as any;
    return reconstructHandoverFromDecodedObject(parsed);
  } catch {
    return null;
  }
}

/**
 * Formats a clean, phone-camera-readable clinical text card for offline/localhost scanning
 * so any phone camera immediately displays all paramedic-entered patient details without a backend.
 */
export function formatHandoverQRText(
  handover: UnifiedClinicalHandoverRecord,
  hospitalName: string = DEFAULT_HOSPITAL_NAME
): string {
  const p = handover.clinicalProfile;
  const v = p.vitals[0];
  const meds = handover.verifiedRecords.filter((r) => !r.isProcedure);
  const procs = handover.verifiedRecords.filter((r) => r.isProcedure);

  const name = displayOrUnknown(
    p.identification.fullName,
    p.identification.identificationStatus === 'Unidentified' ? 'Unknown (Unidentified)' : 'Unknown'
  );
  const age =
    p.identification.age !== null
      ? `${p.identification.age} ${p.identification.ageUnit}`
      : 'Unknown';
  const sex = displayOrUnknown(p.identification.gender, 'Unknown');

  const vitalsStr = v
    ? [
        v.bloodPressureSystolic !== null || v.bloodPressureDiastolic !== null
          ? `BP ${v.bloodPressureSystolic ?? '--'}/${v.bloodPressureDiastolic ?? '--'}`
          : '',
        v.heartRate !== null ? `HR ${v.heartRate}` : '',
        v.respiratoryRate !== null ? `RR ${v.respiratoryRate}` : '',
        v.spo2 !== null ? `SpO2 ${v.spo2}%` : '',
        v.temperature !== null ? `Temp ${v.temperature}°${v.temperatureUnit}` : '',
        v.gcs !== null ? `GCS ${v.gcs}` : '',
      ]
        .filter(Boolean)
        .join(' | ') || 'Not Recorded'
    : 'Not Recorded';

  const medsStr =
    meds.length > 0
      ? meds
          .map(
            (m) =>
              `${m.drug}${m.unit !== 'N/A' ? ` ${m.dose}${m.unit}` : ''}${m.route !== 'N/A' ? ` ${m.route}` : ''} (${formatTimeHHMM(m.administeredAt)})`
          )
          .join('; ')
      : '';

  const procsStr =
    procs.length > 0
      ? procs
          .map((pr) => `${pr.procedureName || pr.drug} (${formatTimeHHMM(pr.administeredAt)})`)
          .join('; ')
      : '';

  const obsText = (
    p.clinicalAssessment.paramedicAssessmentNotes ||
    handover.paramedicNarrative ||
    ''
  ).trim();

  const lines = [
    `F2R EMERGENCY HANDOVER`,
    `Patient: ${name} | Age: ${age} | Sex: ${sex}`,
    `Patient ID: ${p.patientId}${p.emergency.incidentId ? ` | Incident: ${p.emergency.incidentId}` : ''}`,
    `Chief Complaint: ${displayOrUnknown(p.emergency.chiefComplaint)}${p.emergency.emergencyType ? ` | Condition: ${p.emergency.emergencyType}` : ''}`,
    `Vitals: ${vitalsStr}`,
  ];

  // Omit empty allergy/condition/history fields rather than stating negative
  if (p.medicalHistory.knownAllergies?.trim()) {
    lines.push(`Allergies: ${p.medicalHistory.knownAllergies.trim()}`);
  }
  if (p.medicalHistory.existingConditions?.trim()) {
    lines.push(`Critical History: ${p.medicalHistory.existingConditions.trim()}`);
  }

  const assessmentParts = [
    `AVPU=${displayOrUnknown(p.clinicalAssessment.consciousnessLevel, 'Unknown')}`,
    p.clinicalAssessment.airwayCondition ? `Airway=${p.clinicalAssessment.airwayCondition}` : '',
    p.clinicalAssessment.breathingCondition ? `Breathing=${p.clinicalAssessment.breathingCondition}` : '',
    p.clinicalAssessment.circulation ? `Circ=${p.clinicalAssessment.circulation}` : '',
  ].filter(Boolean);
  lines.push(`Assessment: ${assessmentParts.join(' | ')}`);

  if (medsStr) lines.push(`Medications: ${medsStr}`);
  if (procsStr) lines.push(`Procedures: ${procsStr}`);
  if (obsText) lines.push(`Notes: ${obsText}`);

  const unitLabel = p.paramedicDetails.ambulanceId || p.paramedicDetails.paramedicId || 'EMS';
  lines.push(
    `Unit: ${unitLabel} | Hospital: ${hospitalName} | ED: ${handover.edReconciled ? 'RECONCILED' : handover.status}`
  );

  return lines.join('\n');
}

function cleanTextValue(val?: string | null): string {
  if (!val) return '';
  const trimmed = val.trim();
  if (!trimmed) return '';
  if (
    trimmed.toLowerCase() === 'not recorded' ||
    trimmed.toLowerCase() === 'unknown' ||
    trimmed.toLowerCase() === 'none reported'
  ) {
    return trimmed.toLowerCase() === 'none reported' ? 'None reported' : '';
  }
  return trimmed;
}

/**
 * Parses an offline Phone Text QR (`F2R EMERGENCY HANDOVER\n...`) back into a
 * structured UnifiedClinicalHandoverRecord so Emergency Dept View can decode
 * offline phone-readable QR codes cleanly without external APIs.
 */
export function parseHandoverQRText(rawText: string): DecodedHandoverQR | null {
  const normalized = rawText.replace(/\r\n/g, '\n').trim();
  if (!normalized.startsWith('F2R EMERGENCY HANDOVER')) {
    return null;
  }

  const lines = normalized
    .split('\n')
    .slice(1)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length === 0) return null;

  const kv = new Map<string, string>();
  for (const line of lines) {
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim();
    const val = line.slice(colonIdx + 1).trim();
    kv.set(key, val);
  }

  // Must contain at least Patient and Patient ID or Chief Complaint lines
  if (!kv.has('Patient') || (!kv.has('Patient ID') && !kv.has('Chief Complaint'))) {
    return null;
  }

  const nowIso = new Date().toISOString();
  const patientParts = (kv.get('Patient') || '').split('|').map((s) => s.trim());
  const rawName = patientParts[0] || '';
  const isUnidentified = rawName.toLowerCase().includes('unidentified');
  const fullName = isUnidentified ? '' : cleanTextValue(rawName);

  const agePart = patientParts.find((p) => p.startsWith('Age:'))?.replace(/^Age:\s*/i, '') || '';
  const ageMatch = /^(\d+(?:\.\d+)?)\s*(yrs?|years?|months?|mos?)?/i.exec(agePart);
  const age = ageMatch ? Number(ageMatch[1]) : null;
  const ageUnit: 'years' | 'months' =
    ageMatch && ageMatch[2] && ageMatch[2].toLowerCase().startsWith('m') ? 'months' : 'years';

  const sexRaw = patientParts.find((p) => p.startsWith('Sex:'))?.replace(/^Sex:\s*/i, '') || '';
  const gender = cleanTextValue(sexRaw) as PatientClinicalProfile['identification']['gender'];

  const idParts = (kv.get('Patient ID') || '').split('|').map((s) => s.trim());
  const patientId = cleanTextValue(idParts[0]) || `PAT-QR-${Date.now()}`;
  const incidentId = cleanTextValue(
    idParts.find((p) => p.startsWith('Incident:'))?.replace(/^Incident:\s*/i, '')
  );

  const ccLine = kv.get('Chief Complaint') || '';
  const ccParts = ccLine.split('|').map((s) => s.trim());
  const chiefComplaint = cleanTextValue(ccParts[0]);
  const ccCondition = cleanTextValue(
    ccParts.find((p) => p.startsWith('Condition:'))?.replace(/^Condition:\s*/i, '')
  );

  const emParts = (kv.get('Emergency') || '').split('|').map((s) => s.trim());
  const emergencyType = ccCondition || cleanTextValue(emParts[0]);
  const mechanismOfInjury = cleanTextValue(
    emParts.find((p) => p.startsWith('MOI:'))?.replace(/^MOI:\s*/i, '')
  );

  const knownAllergies = cleanTextValue(kv.get('Allergies'));

  const vitalsLine = kv.get('Vitals') || '';
  const vitals: VitalSignObservation[] = [];
  if (vitalsLine && vitalsLine.toLowerCase() !== 'not recorded') {
    const bpMatch = /BP\s+(\d{2,3})\/(\d{2,3})/i.exec(vitalsLine);
    const hrMatch = /HR\s+(\d{2,3})/i.exec(vitalsLine);
    const rrMatch = /RR\s+(\d{1,3})/i.exec(vitalsLine);
    const spo2Match = /SpO2\s+(\d{2,3})%/i.exec(vitalsLine);
    const tempMatch = /Temp\s+(\d{2,3}(?:\.\d+)?)\s*°?([CF])?/i.exec(vitalsLine);
    const gcsMatch = /GCS\s+(\d{1,2})/i.exec(vitalsLine);

    if (bpMatch || hrMatch || rrMatch || spo2Match || tempMatch || gcsMatch) {
      vitals.push({
        id: `qr-txt-vit-${Date.now()}`,
        recordedAt: nowIso,
        hlcTimestamp: nextHLCTimestamp(),
        bloodPressureSystolic: bpMatch ? Number(bpMatch[1]) : null,
        bloodPressureDiastolic: bpMatch ? Number(bpMatch[2]) : null,
        heartRate: hrMatch ? Number(hrMatch[1]) : null,
        respiratoryRate: rrMatch ? Number(rrMatch[1]) : null,
        spo2: spo2Match ? Number(spo2Match[1]) : null,
        temperature: tempMatch ? Number(tempMatch[1]) : null,
        temperatureUnit: tempMatch?.[2]?.toUpperCase() === 'F' ? 'F' : 'C',
        gcs: gcsMatch ? Number(gcsMatch[1]) : null,
        bloodGlucose: null,
        source: 'manual',
      });
    }
  }

  const histParts = (kv.get('History') || kv.get('Critical History') || '')
    .split('|')
    .map((s) => s.trim());
  const existingConditions = cleanTextValue(histParts[0]);
  const currentMedications = cleanTextValue(
    histParts.find((p) => p.startsWith('Home Meds:'))?.replace(/^Home Meds:\s*/i, '')
  );

  const assessParts = (kv.get('Assessment') || '').split('|').map((s) => s.trim());
  const avpuRaw = cleanTextValue(
    assessParts.find((p) => p.startsWith('AVPU='))?.replace(/^AVPU=/i, '')
  );
  const airwayCondition = cleanTextValue(
    assessParts.find((p) => p.startsWith('Airway='))?.replace(/^Airway=/i, '')
  );
  const breathingCondition = cleanTextValue(
    assessParts.find((p) => p.startsWith('Breathing='))?.replace(/^Breathing=/i, '')
  );
  const circulation = cleanTextValue(
    assessParts.find((p) => p.startsWith('Circ='))?.replace(/^Circ=/i, '')
  );

  const unitParts = (kv.get('Unit') || '').split('|').map((s) => s.trim());
  const ambulanceId = cleanTextValue(unitParts[0]);
  const hospitalDestination =
    cleanTextValue(unitParts.find((p) => p.startsWith('Hospital:'))?.replace(/^Hospital:\s*/i, '')) ||
    DEFAULT_HOSPITAL_NAME;
  const edStatusRaw = cleanTextValue(
    unitParts.find((p) => p.startsWith('ED:'))?.replace(/^ED:\s*/i, '')
  ).toUpperCase();
  const edReconciled = edStatusRaw === 'RECONCILED' || edStatusRaw === 'ACKNOWLEDGED';

  const notes = cleanTextValue(kv.get('Notes'));

  const parseTreatmentItems = (lineValue: string | undefined, isProcedure: boolean): ConfirmedRecord[] => {
    const cleaned = cleanTextValue(lineValue);
    if (!cleaned || cleaned.toLowerCase() === 'none') return [];
    return cleaned
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((item, idx) => {
        const timeMatch = /\(([^)]+)\)\s*$/.exec(item);
        const core = timeMatch ? item.slice(0, timeMatch.index).trim() : item;
        const doseUnitRouteMatch = /^(.+?)\s+(\d+(?:\.\d+)?)\s*(mg|mcg|g|mL|L|IU|units|L\/min|N\/A)(?:\s+([A-Za-z0-9/]+))?$/i.exec(
          core
        );

        const drugName = doseUnitRouteMatch ? doseUnitRouteMatch[1].trim() : core;
        const dose = doseUnitRouteMatch ? Number(doseUnitRouteMatch[2]) : isProcedure ? 1 : 0;
        const unit = (doseUnitRouteMatch ? doseUnitRouteMatch[3] : 'N/A') as ConfirmedRecord['unit'];
        const route = (doseUnitRouteMatch?.[4] || 'N/A') as ConfirmedRecord['route'];

        return {
          id: `qr-txt-${isProcedure ? 'proc' : 'med'}-${idx}`,
          eventId: `qr-txt-evt-${isProcedure ? 'proc' : 'med'}-${idx}`,
          hlcTimestamp: nextHLCTimestamp(),
          patientId,
          encounterId: patientId,
          drug: drugName,
          procedureName: isProcedure ? drugName : null,
          isProcedure,
          dose,
          unit,
          route,
          reason: (chiefComplaint || 'other medical') as ConfirmedRecord['reason'],
          administeredAt: nowIso,
          capturedAt: nowIso,
          rawText: item,
          previousHash: '0'.repeat(64),
          hash: `qr-txt-hash-${isProcedure ? 'p' : 'm'}-${idx}`,
          timestamp: Date.now(),
          safetyWarnings: [],
          safetyAcknowledged: true,
          extractionSource: 'manual',
          verifiedByParamedic: true,
          edReconciled,
          isReconciled: edReconciled,
          syncStatus: edReconciled ? 'SYNCED' : 'PENDING',
        };
      });
  };

  const meds = parseTreatmentItems(kv.get('Medications'), false);
  const procs = parseTreatmentItems(kv.get('Procedures'), true);
  const verifiedRecords = [...meds, ...procs];

  const clinicalProfile: PatientClinicalProfile = {
    patientId,
    encounterId: patientId,
    identification: {
      patientId,
      fullName,
      age,
      ageUnit,
      gender,
      dateOfBirth: '',
      identificationStatus: isUnidentified ? 'Unidentified' : fullName ? 'Identified' : 'Unidentified',
    },
    emergency: {
      incidentId,
      emergencyType,
      chiefComplaint,
      incidentLocation: '',
      incidentDateTime: nowIso,
      mechanismOfInjury,
    },
    vitals,
    medicalHistory: {
      knownAllergies,
      existingConditions,
      currentMedications,
      relevantHistory: '',
    },
    clinicalAssessment: {
      consciousnessLevel: avpuRaw as PatientClinicalProfile['clinicalAssessment']['consciousnessLevel'],
      airwayCondition,
      breathingCondition,
      circulation,
      injuryObservations: '',
      symptoms: '',
      paramedicAssessmentNotes: notes,
    },
    paramedicDetails: {
      paramedicId: '',
      ambulanceId,
      hospitalDestination,
      handoverTime: nowIso,
      additionalHandoverNotes: '',
    },
    verifiedByParamedic: true,
    updatedAt: nowIso,
    hlcTimestamp: nextHLCTimestamp(),
  };

  const handover: UnifiedClinicalHandoverRecord = {
    handoverId: `HND-${patientId}`,
    patientId,
    encounterId: patientId,
    incidentId,
    hlcTimestamp: nextHLCTimestamp(),
    createdAt: nowIso,
    updatedAt: nowIso,
    status: edReconciled ? 'RECONCILED' : 'SUBMITTED',
    edReconciled,
    doctorAcknowledged: edStatusRaw === 'ACKNOWLEDGED',
    clinicalProfile,
    verifiedRecords,
    provenanceSummary: {
      aiExtractedCount: 0,
      manualCount: vitals.length,
      humanVerifiedCount: verifiedRecords.length + 1,
      notes: ['Decoded from offline Phone Text QR'],
    },
    paramedicNarrative: notes,
    clinicalSummaryText: normalized,
    fhirBundle: null,
  };

  return {
    handover,
    tokenId: 'PHONE-TEXT-QR',
    hospitalName: hospitalDestination,
  };
}

export function buildWebHandoverQRUrl(
  handover: UnifiedClinicalHandoverRecord,
  meta?: { tokenId?: string; hospitalName?: string; expiresAt?: string; origin?: string }
): string {
  const resolvedOrigin =
    meta?.origin ||
    (typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'https://localhost');
  const cleanOrigin = resolvedOrigin.replace(/\/+$/, '');
  const encoded = encodeHandoverQRPayload(handover, meta);
  return `${cleanOrigin}/#/handover/${encoded}`;
}

/**
 * Generates a 256-bit unpredictable opaque token using Web Crypto CSPRNG.
 */
export function generateOpaqueAccessToken(): string {
  const bytes = new Uint8Array(32);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    throw new Error('Cryptographic random generator is unavailable in this environment.');
  }
  return `f2r_${bytesToBase64Url(bytes)}`;
}

/**
 * Builds an opaque URL reference for the QR code without any patient information
 * or URL query parameters.
 */
export function buildQRReferenceUrl(rawToken: string, origin?: string): string {
  const resolvedOrigin =
    origin ||
    (typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'https://localhost');

  return `${resolvedOrigin}/#/emergency-record/${rawToken}`;
}

/**
 * Extracts the opaque token from a scanned QR URL, hash route, or raw token string.
 * Handles URL-encoded strings and trailing slashes cleanly.
 */
export function extractOpaqueTokenFromScanInput(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  let normalized = trimmed;
  try {
    normalized = decodeURIComponent(trimmed);
  } catch {
    normalized = trimmed;
  }

  if (/^f2r_[A-Za-z0-9_-]{16,}$/.test(normalized)) {
    return normalized;
  }

  const hashMatch = /#\/emergency-record\/(f2r_[A-Za-z0-9_-]{16,})/.exec(normalized);
  if (hashMatch) {
    return hashMatch[1];
  }

  const pathMatch = /\/emergency-record\/(f2r_[A-Za-z0-9_-]{16,})/.exec(normalized);
  if (pathMatch) {
    return pathMatch[1];
  }

  return null;
}

const DOCTOR_SESSION_KEY = 'f2r_doctor_session';

export function saveClinicianSession(actor: AuthenticatedClinician | null): void {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    if (actor) {
      window.sessionStorage.setItem(DOCTOR_SESSION_KEY, JSON.stringify(actor));
    } else {
      window.sessionStorage.removeItem(DOCTOR_SESSION_KEY);
    }
  } catch {
    // ignore storage quota errors
  }
}

export function loadClinicianSession(): AuthenticatedClinician | null {
  if (typeof window === 'undefined' || !window.sessionStorage) return null;
  try {
    const raw = window.sessionStorage.getItem(DOCTOR_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AuthenticatedClinician;
    if (parsed && parsed.userId && parsed.role && parsed.displayName) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Checks whether the current browser transport meets HTTPS production guidelines.
 */
export function checkTransportSecurity(locationLike?: {
  protocol?: string;
  hostname?: string;
}): { isSecure: boolean; warning: string | null } {
  const protocol =
    locationLike?.protocol ??
    (typeof window !== 'undefined' ? window.location.protocol : 'https:');
  const hostname =
    locationLike?.hostname ??
    (typeof window !== 'undefined' ? window.location.hostname : 'localhost');

  const isLocal =
    hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';

  if (protocol === 'https:' || isLocal) {
    return { isSecure: true, warning: null };
  }

  return {
    isSecure: false,
    warning:
      'Non-HTTPS origin detected. Production deployments must serve QR handover links exclusively over HTTPS.',
  };
}

/**
 * Authenticates a clinician against the local demo directory.
 */
export function authenticateDemoClinician(
  userId: string,
  pin: string
): AuthenticatedClinician | null {
  const account = DEMO_CLINICIAN_ACCOUNTS.find(
    (a) => a.userId.toLowerCase() === userId.trim().toLowerCase() && a.pin === pin.trim()
  );
  if (!account) return null;

  return {
    userId: account.userId,
    displayName: account.displayName,
    role: account.role,
    authenticatedAt: new Date().toISOString(),
    sessionType: 'local-demo-auth',
  };
}

export function isRoleAuthorizedForDoctorRecord(role?: UserRole | null): boolean {
  return Boolean(role && DOCTOR_RECORD_ALLOWED_ROLES.includes(role));
}

export function isRoleAuthorizedForQRAdmin(role?: UserRole | null): boolean {
  return Boolean(role && QR_ADMIN_ALLOWED_ROLES.includes(role));
}

export async function recordQRAccessLog(
  entry: Omit<QRAccessLogEntry, 'id' | 'accessedAt'> & { accessedAt?: string }
): Promise<void> {
  const db = getDB();
  await db.qrAccessLogs.add({
    ...entry,
    accessedAt: entry.accessedAt || new Date().toISOString(),
  });
}

export async function getQRAccessLogs(handoverId?: string): Promise<QRAccessLogEntry[]> {
  const db = getDB();
  const rows = handoverId
    ? await db.qrAccessLogs.where('handoverId').equals(handoverId).toArray()
    : await db.qrAccessLogs.toArray();
  return rows.sort((a, b) => b.accessedAt.localeCompare(a.accessedAt));
}

export function computeEffectiveTokenStatus(
  tokenRecord: QRTokenRecord,
  nowMs: number = Date.now()
): QRTokenStatus {
  if (tokenRecord.status === 'REVOKED') return 'REVOKED';
  if (tokenRecord.status === 'EXPIRED') return 'EXPIRED';
  if (new Date(tokenRecord.expiresAt).getTime() <= nowMs) return 'EXPIRED';
  return 'ACTIVE';
}

export interface GeneratedQRResult {
  rawToken: string;
  qrPayloadUrl: string;
  qrEncryptedPayload: string;
  qrWebHandoverUrl: string;
  qrTextPayload: string;
  payloadMetrics: QRPayloadSizeMetrics;
  qrSvg: string;
  qrDataUrl: string;
  tokenRecord: QRTokenRecord;
}

/**
 * Renders crisp SVG and PNG Data URL QR graphics for a given payload.
 */
export async function renderQRGraphics(
  payload: string,
  errorCorrectionLevel: 'L' | 'M' = 'L'
): Promise<{ qrSvg: string; qrDataUrl: string }> {
  const qrSvg = await QRCode.toString(payload, {
    type: 'svg',
    errorCorrectionLevel,
    margin: 4,
    width: 320,
    color: {
      dark: '#0F172A',
      light: '#FFFFFF',
    },
  });

  let qrDataUrl = '';
  try {
    qrDataUrl = await QRCode.toDataURL(payload, {
      errorCorrectionLevel,
      margin: 4,
      width: 520,
      color: {
        dark: '#0F172A',
        light: '#FFFFFF',
      },
    });
  } catch {
    // Fallback in non-canvas environments such as Node/Vitest
    qrDataUrl = `data:image/svg+xml;utf8,${encodeURIComponent(qrSvg)}`;
  }

  return { qrSvg, qrDataUrl };
}

/**
 * Shared internal helper that reuses an existing ACTIVE QR token for a handover (unless forceNew)
 * or issues and confirms persistence of a fresh opaque token in IndexedDB.
 */
async function issueOrReuseHandoverQRToken(params: {
  handover: UnifiedClinicalHandoverRecord;
  actor: AuthenticatedClinician;
  hospitalName: string;
  ttlMs: number;
  origin?: string;
  forceNew: boolean;
}): Promise<GeneratedQRResult> {
  const { handover, actor, hospitalName, ttlMs, origin, forceNew } = params;
  const db = getDB();

  // Enforce ONE active QR code per patient handover unless explicitly forced/revoked
  if (!forceNew) {
    const existingTokens = await getTokensForHandover(handover.handoverId);
    const activeExisting = existingTokens.find(
      (t) => computeEffectiveTokenStatus(t) === 'ACTIVE' && Boolean(t.qrPayloadUrl)
    );
    if (activeExisting) {
      const existingRawToken = extractOpaqueTokenFromScanInput(activeExisting.qrPayloadUrl);
      if (existingRawToken) {
        const cleanOrigin = (
          origin ||
          (typeof window !== 'undefined' && window.location?.origin
            ? window.location.origin
            : 'https://localhost')
        ).replace(/\/+$/, '');
        const { encryptedPayload, metrics } = await encodeEncryptedHandoverQRPayload(handover, {
          tokenId: activeExisting.tokenId,
          hospitalName: activeExisting.hospitalName,
          expiresAt: activeExisting.expiresAt,
        });
        const qrWebHandoverUrl = `${cleanOrigin}/#/handover/${encryptedPayload}`;
        const qrTextPayload = formatHandoverQRText(handover, activeExisting.hospitalName);
        const { qrSvg, qrDataUrl } = await renderQRGraphics(encryptedPayload, 'L');
        return {
          rawToken: existingRawToken,
          qrPayloadUrl: activeExisting.qrPayloadUrl,
          qrEncryptedPayload: encryptedPayload,
          qrWebHandoverUrl,
          qrTextPayload,
          payloadMetrics: metrics,
          qrSvg,
          qrDataUrl,
          tokenRecord: activeExisting,
        };
      }
    }
  }

  const rawToken = generateOpaqueAccessToken();
  const tokenHash = await sha256(rawToken);
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + ttlMs).toISOString();
  const tokenId = `QR-${tokenHash.slice(0, 8).toUpperCase()}`;
  const qrPayloadUrl = buildQRReferenceUrl(rawToken, origin);

  const tokenRecord: QRTokenRecord = {
    tokenHash,
    tokenId,
    handoverId: handover.handoverId,
    patientId: handover.patientId,
    encounterId: handover.encounterId,
    incidentId: handover.incidentId,
    shiftId: handover.shiftId,
    hospitalName,
    qrPayloadUrl,
    status: 'ACTIVE',
    createdAt,
    expiresAt,
    createdBy: actor.displayName,
    createdByRole: actor.role,
    hlcTimestamp: nextHLCTimestamp(now),
    accessCount: 0,
  };

  await db.qrTokens.put(tokenRecord);

  // Confirm persistence before displaying the QR
  const confirmed = await db.qrTokens.get(tokenHash);
  if (!confirmed || confirmed.tokenId !== tokenId) {
    throw new QRHandoverError(
      'INVALID_TOKEN',
      'Unable to confirm QR token persistence in local storage.'
    );
  }

  await recordQRAccessLog({
    tokenId,
    handoverId: handover.handoverId,
    patientId: handover.patientId,
    outcome: 'QR_GENERATED',
    actorId: actor.userId,
    actorName: actor.displayName,
    actorRole: actor.role,
    detail: `Issued opaque QR token ${tokenId} expiring at ${expiresAt}.`,
  });

  const cleanOrigin = (
    origin ||
    (typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'https://localhost')
  ).replace(/\/+$/, '');
  const { encryptedPayload, metrics } = await encodeEncryptedHandoverQRPayload(handover, {
    tokenId,
    hospitalName,
    expiresAt,
  });
  const qrWebHandoverUrl = `${cleanOrigin}/#/handover/${encryptedPayload}`;
  const qrTextPayload = formatHandoverQRText(handover, hospitalName);
  const { qrSvg, qrDataUrl } = await renderQRGraphics(encryptedPayload, 'L');

  return {
    rawToken,
    qrPayloadUrl,
    qrEncryptedPayload: encryptedPayload,
    qrWebHandoverUrl,
    qrTextPayload,
    payloadMetrics: metrics,
    qrSvg,
    qrDataUrl,
    tokenRecord: confirmed,
  };
}

/**
 * Generates (or returns the single existing ACTIVE) opaque QR token mapped to a reconciled patient handover.
 * Enforces ONE QR code per patient handover, verifies reconciliation, and confirms IndexedDB persistence
 * before returning the QR graphics.
 */
export async function generatePatientQRToken(params: {
  handoverId: string;
  actor: AuthenticatedClinician | null;
  hospitalName?: string;
  ttlMs?: number;
  origin?: string;
  forceNew?: boolean;
}): Promise<GeneratedQRResult> {
  const {
    handoverId,
    actor,
    hospitalName = DEFAULT_HOSPITAL_NAME,
    ttlMs = DEFAULT_QR_TTL_MS,
    origin,
    forceNew = false,
  } = params;

  if (!actor) {
    throw new QRHandoverError(
      'UNAUTHENTICATED',
      'Authentication required: clinician sign-in is required to generate a patient QR.'
    );
  }

  if (!isRoleAuthorizedForQRAdmin(actor.role)) {
    throw new QRHandoverError(
      'UNAUTHORIZED',
      `Unauthorized access: role ${actor.role} is not authorized to generate patient handover QR codes.`
    );
  }

  const handover = await getHandoverById(handoverId);
  if (!handover) {
    throw new QRHandoverError(
      'NOT_FOUND',
      `Patient record unavailable: handover record ${handoverId} was not found.`
    );
  }

  const allEntriesReconciled =
    handover.verifiedRecords.length === 0 ||
    handover.verifiedRecords.every((rec) => Boolean(rec.edReconciled ?? rec.isReconciled));

  if (!handover.edReconciled || !allEntriesReconciled) {
    await recordQRAccessLog({
      tokenId: 'NONE',
      handoverId: handover.handoverId,
      patientId: handover.patientId,
      outcome: 'DENIED_UNRECONCILED',
      actorId: actor.userId,
      actorName: actor.displayName,
      actorRole: actor.role,
      detail: 'Blocked QR generation for unverified/unreconciled handover record.',
    });
    throw new QRHandoverError(
      'UNRECONCILED',
      'QR generation is disabled until the ED physician completes Accept & Reconcile.'
    );
  }

  return issueOrReuseHandoverQRToken({
    handover,
    actor,
    hospitalName,
    ttlMs,
    origin,
    forceNew,
  });
}

/**
 * Paramedic View QR generator: issues/reuses the single active QR linked to a
 * paramedic-verified clinical handover record before or after ED reconciliation.
 */
export async function generateParamedicPatientQRToken(params: {
  handoverId: string;
  actor?: AuthenticatedClinician | null;
  hospitalName?: string;
  ttlMs?: number;
  origin?: string;
  forceNew?: boolean;
}): Promise<GeneratedQRResult> {
  const {
    handoverId,
    actor = DEFAULT_PARAMEDIC_ACTOR,
    hospitalName,
    ttlMs = DEFAULT_QR_TTL_MS,
    origin,
    forceNew = false,
  } = params;

  if (!actor) {
    throw new QRHandoverError(
      'UNAUTHENTICATED',
      'Paramedic credentials are required to generate a patient handover QR.'
    );
  }

  if (!isRoleAuthorizedForQRAdmin(actor.role)) {
    throw new QRHandoverError(
      'UNAUTHORIZED',
      `Role ${actor.role} is not authorized to generate a paramedic handover QR.`
    );
  }

  const handover = await getHandoverById(handoverId);
  if (!handover) {
    throw new QRHandoverError(
      'NOT_FOUND',
      `Patient record unavailable: handover record ${handoverId} was not found.`
    );
  }

  const isParamedicVerified =
    Boolean(handover.clinicalProfile.verifiedByParamedic) ||
    handover.verifiedRecords.some((r) => Boolean(r.verifiedByParamedic)) ||
    handover.status === 'SUBMITTED' ||
    handover.status === 'RECONCILED' ||
    handover.status === 'ACKNOWLEDGED';

  if (!isParamedicVerified) {
    throw new QRHandoverError(
      'UNRECONCILED',
      'Verify patient clinical information or sign at least one intervention before generating a Patient QR.'
    );
  }

  const resolvedHospital =
    hospitalName ||
    handover.clinicalProfile.paramedicDetails.hospitalDestination ||
    DEFAULT_HOSPITAL_NAME;

  return issueOrReuseHandoverQRToken({
    handover,
    actor,
    hospitalName: resolvedHospital,
    ttlMs,
    origin,
    forceNew,
  });
}

/**
 * Revokes a QR token immediately so subsequent scans are denied.
 */
export async function revokePatientQRToken(params: {
  tokenId: string;
  actor: AuthenticatedClinician | null;
  reason?: string;
}): Promise<QRTokenRecord> {
  const { tokenId, actor, reason = 'Revoked by authorized ED staff' } = params;
  if (!actor) {
    throw new QRHandoverError('UNAUTHENTICATED', 'Authentication is required to revoke a QR code.');
  }
  if (!isRoleAuthorizedForQRAdmin(actor.role)) {
    throw new QRHandoverError(
      'UNAUTHORIZED',
      `Role ${actor.role} is not authorized to revoke QR tokens.`
    );
  }

  const db = getDB();
  const existing = await db.qrTokens.where('tokenId').equals(tokenId).first();
  if (!existing) {
    throw new QRHandoverError('NOT_FOUND', `QR token ${tokenId} not found.`);
  }

  const updated: QRTokenRecord = {
    ...existing,
    status: 'REVOKED',
    revokedAt: new Date().toISOString(),
    revokedBy: actor.displayName,
    revocationReason: reason,
  };

  await db.qrTokens.put(updated);
  await recordQRAccessLog({
    tokenId: updated.tokenId,
    handoverId: updated.handoverId,
    patientId: updated.patientId,
    outcome: 'QR_REVOKED',
    actorId: actor.userId,
    actorName: actor.displayName,
    actorRole: actor.role,
    detail: reason,
  });

  return updated;
}

/**
 * Revokes prior active tokens for a handover and issues a fresh unpredictable QR token.
 */
export async function regeneratePatientQRToken(params: {
  handoverId: string;
  actor: AuthenticatedClinician | null;
  hospitalName?: string;
  ttlMs?: number;
  origin?: string;
}): Promise<GeneratedQRResult> {
  const { handoverId, actor, hospitalName, ttlMs, origin } = params;

  if (!actor) {
    throw new QRHandoverError('UNAUTHENTICATED', 'Authentication is required to regenerate a QR.');
  }
  if (!isRoleAuthorizedForQRAdmin(actor.role)) {
    throw new QRHandoverError(
      'UNAUTHORIZED',
      `Role ${actor.role} is not authorized to regenerate QR tokens.`
    );
  }

  const db = getDB();
  const priorTokens = await db.qrTokens.where('handoverId').equals(handoverId).toArray();
  const nowIso = new Date().toISOString();

  for (const tok of priorTokens) {
    if (tok.status === 'ACTIVE') {
      await db.qrTokens.put({
        ...tok,
        status: 'REVOKED',
        revokedAt: nowIso,
        revokedBy: actor.displayName,
        revocationReason: 'Superseded by regenerated QR token',
      });
    }
  }

  const generated = await generatePatientQRToken({
    handoverId,
    actor,
    hospitalName,
    ttlMs,
    origin,
    forceNew: true,
  });

  await recordQRAccessLog({
    tokenId: generated.tokenRecord.tokenId,
    handoverId,
    patientId: generated.tokenRecord.patientId,
    outcome: 'QR_REGENERATED',
    actorId: actor.userId,
    actorName: actor.displayName,
    actorRole: actor.role,
    detail: `Regenerated QR token ${generated.tokenRecord.tokenId}; prior active tokens revoked.`,
  });

  return generated;
}

export async function getTokensForHandover(handoverId: string): Promise<QRTokenRecord[]> {
  const db = getDB();
  const rows = await db.qrTokens.where('handoverId').equals(handoverId).toArray();
  return rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function getAllQRTokens(): Promise<QRTokenRecord[]> {
  const db = getDB();
  const rows = await db.qrTokens.toArray();
  return rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export interface ResolvedQRHandoverResult {
  handover: UnifiedClinicalHandoverRecord;
  tokenRecord: QRTokenRecord;
  effectiveStatus: QRTokenStatus;
}

/**
 * Resolves an opaque QR token/URL to a patient's UnifiedClinicalHandoverRecord.
 * Enforces authentication, doctor role authorization, token validity, expiration, and revocation,
 * and logs every access attempt.
 */
export async function resolveQRTokenAccess(params: {
  scanInput: string;
  actor: AuthenticatedClinician | null;
  nowMs?: number;
}): Promise<ResolvedQRHandoverResult> {
  const { scanInput, actor, nowMs = Date.now() } = params;
  const rawToken = extractOpaqueTokenFromScanInput(scanInput);

  if (!actor) {
    await recordQRAccessLog({
      tokenId: 'UNAUTHENTICATED',
      handoverId: 'UNKNOWN',
      patientId: 'UNKNOWN',
      outcome: 'DENIED_UNAUTHENTICATED',
      actorId: 'ANONYMOUS',
      actorName: 'Unauthenticated User',
      actorRole: 'ANONYMOUS',
      detail: 'Attempted QR record resolution without clinician authentication.',
    });
    throw new QRHandoverError(
      'UNAUTHENTICATED',
      'Authentication required: please sign in as an authorized physician to view this patient record.'
    );
  }

  if (!isRoleAuthorizedForDoctorRecord(actor.role)) {
    await recordQRAccessLog({
      tokenId: 'ROLE_DENIED',
      handoverId: 'UNKNOWN',
      patientId: 'UNKNOWN',
      outcome: 'DENIED_UNAUTHORIZED_ROLE',
      actorId: actor.userId,
      actorName: actor.displayName,
      actorRole: actor.role,
      detail: `Denied access for unauthorized role ${actor.role}.`,
    });
    throw new QRHandoverError(
      'UNAUTHORIZED',
      `Unauthorized access: role "${actor.role}" is not permitted to open Emergency Patient Clinical Records.`
    );
  }

  if (!rawToken) {
    await recordQRAccessLog({
      tokenId: 'INVALID',
      handoverId: 'UNKNOWN',
      patientId: 'UNKNOWN',
      outcome: 'DENIED_INVALID_TOKEN',
      actorId: actor.userId,
      actorName: actor.displayName,
      actorRole: actor.role,
      detail: 'Scanned QR payload did not contain a valid opaque F2R access token.',
    });
    throw new QRHandoverError(
      'INVALID_TOKEN',
      'Invalid QR reference: scanned data does not contain a valid F2R patient handover token.'
    );
  }

  const db = getDB();
  const tokenHash = await sha256(rawToken);
  const tokenRecord = await db.qrTokens.get(tokenHash);

  if (!tokenRecord) {
    await recordQRAccessLog({
      tokenId: 'UNKNOWN',
      handoverId: 'UNKNOWN',
      patientId: 'UNKNOWN',
      outcome: 'DENIED_INVALID_TOKEN',
      actorId: actor.userId,
      actorName: actor.displayName,
      actorRole: actor.role,
      detail: 'QR token not found in local IndexedDB handover registry.',
    });
    throw new QRHandoverError(
      'INVALID_TOKEN',
      'Invalid QR reference or offline access unavailable: this token was not found in this browser\'s IndexedDB. Cross-device access requires a shared backend.'
    );
  }

  const effectiveStatus = computeEffectiveTokenStatus(tokenRecord, nowMs);

  if (effectiveStatus === 'REVOKED') {
    await recordQRAccessLog({
      tokenId: tokenRecord.tokenId,
      handoverId: tokenRecord.handoverId,
      patientId: tokenRecord.patientId,
      outcome: 'DENIED_REVOKED',
      actorId: actor.userId,
      actorName: actor.displayName,
      actorRole: actor.role,
      detail: `Blocked scan of revoked QR token ${tokenRecord.tokenId}.`,
    });
    throw new QRHandoverError(
      'REVOKED',
      `Revoked QR: this patient handover QR (${tokenRecord.tokenId}) was revoked${tokenRecord.revokedBy ? ` by ${tokenRecord.revokedBy}` : ''}.`
    );
  }

  if (effectiveStatus === 'EXPIRED') {
    if (tokenRecord.status !== 'EXPIRED') {
      await db.qrTokens.put({ ...tokenRecord, status: 'EXPIRED' });
    }
    await recordQRAccessLog({
      tokenId: tokenRecord.tokenId,
      handoverId: tokenRecord.handoverId,
      patientId: tokenRecord.patientId,
      outcome: 'DENIED_EXPIRED',
      actorId: actor.userId,
      actorName: actor.displayName,
      actorRole: actor.role,
      detail: `Blocked scan of expired QR token ${tokenRecord.tokenId} (expired ${tokenRecord.expiresAt}).`,
    });
    throw new QRHandoverError(
      'EXPIRED',
      `Expired QR: this patient handover QR (${tokenRecord.tokenId}) expired at ${new Date(tokenRecord.expiresAt).toLocaleString()}.`
    );
  }

  const handover = await getHandoverById(tokenRecord.handoverId);
  if (!handover) {
    throw new QRHandoverError(
      'NOT_FOUND',
      `Patient record unavailable: linked clinical handover ${tokenRecord.handoverId} could not be found.`
    );
  }

  if (!handover.edReconciled) {
    await recordQRAccessLog({
      tokenId: tokenRecord.tokenId,
      handoverId: tokenRecord.handoverId,
      patientId: tokenRecord.patientId,
      outcome: 'DENIED_UNRECONCILED',
      actorId: actor.userId,
      actorName: actor.displayName,
      actorRole: actor.role,
      detail: 'Linked handover record is not ED-reconciled.',
    });
    throw new QRHandoverError(
      'UNRECONCILED',
      'Handover record has not been reconciled by the Emergency Department.'
    );
  }

  const accessedAt = new Date(nowMs).toISOString();
  const updatedToken: QRTokenRecord = {
    ...tokenRecord,
    accessCount: tokenRecord.accessCount + 1,
    lastAccessedAt: accessedAt,
  };
  await db.qrTokens.put(updatedToken);

  await recordQRAccessLog({
    tokenId: tokenRecord.tokenId,
    handoverId: handover.handoverId,
    patientId: handover.patientId,
    outcome: 'GRANTED',
    actorId: actor.userId,
    actorName: actor.displayName,
    actorRole: actor.role,
    detail: `Granted ${actor.role} access to ${handover.patientId} (${handover.incidentId}).`,
    accessedAt,
  });

  return {
    handover,
    tokenRecord: updatedToken,
    effectiveStatus,
  };
}

/**
 * Allows an authorized doctor to formally acknowledge patient handover receipt.
 */
export async function doctorAcknowledgeQRHandover(params: {
  handoverId: string;
  tokenId: string;
  actor: AuthenticatedClinician | null;
}): Promise<UnifiedClinicalHandoverRecord> {
  const { handoverId, tokenId, actor } = params;
  if (!actor) {
    throw new QRHandoverError('UNAUTHENTICATED', 'Clinician sign-in is required.');
  }
  if (!HANDOVER_ACK_ALLOWED_ROLES.includes(actor.role)) {
    throw new QRHandoverError(
      'UNAUTHORIZED',
      `Role ${actor.role} is not authorized to formally acknowledge clinical handover.`
    );
  }

  const updated = await acknowledgeHandoverByDoctor(
    handoverId,
    `${actor.displayName} (${actor.role})`
  );
  if (!updated) {
    throw new QRHandoverError('NOT_FOUND', `Handover ${handoverId} not found.`);
  }

  await recordQRAccessLog({
    tokenId,
    handoverId,
    patientId: updated.patientId,
    outcome: 'HANDOVER_ACKNOWLEDGED',
    actorId: actor.userId,
    actorName: actor.displayName,
    actorRole: actor.role,
    detail: `Handover acknowledged by ${actor.displayName} (${actor.role}).`,
  });

  return updated;
}

export interface EDScannedQRResult {
  handover: UnifiedClinicalHandoverRecord;
  sourceType: 'encrypted-qr' | 'phone-text-qr' | 'web-link-qr' | 'opaque-token-qr';
  tokenId: string;
  hospitalName: string;
  expiresAt?: string;
  verificationNote: string;
}

async function assertTokenActiveInRegistry(
  tokenId: string,
  expiresAt: string | undefined,
  nowMs: number
): Promise<void> {
  const db = getDB();
  const storedByTokenId = await db.qrTokens.where('tokenId').equals(tokenId).first();

  if (storedByTokenId) {
    const effectiveStatus = computeEffectiveTokenStatus(storedByTokenId, nowMs);
    if (effectiveStatus === 'REVOKED') {
      throw new QRHandoverError(
        'REVOKED',
        `Revoked QR: this patient handover QR (${storedByTokenId.tokenId}) was revoked${storedByTokenId.revokedBy ? ` by ${storedByTokenId.revokedBy}` : ''}.`
      );
    }
    if (effectiveStatus === 'EXPIRED') {
      throw new QRHandoverError(
        'EXPIRED',
        `Expired QR: this patient handover QR (${storedByTokenId.tokenId}) expired at ${new Date(storedByTokenId.expiresAt).toLocaleString()}.`
      );
    }
  }

  if (expiresAt && new Date(expiresAt).getTime() <= nowMs) {
    throw new QRHandoverError(
      'EXPIRED',
      `Expired QR: this patient handover QR (${tokenId}) expired at ${new Date(expiresAt).toLocaleString()}.`
    );
  }
}

/**
 * Local offline-capable ED QR resolver supporting:
 * 1. AES-256-GCM Encrypted + DEFLATE-compressed QR payloads (`e2_...` or `#/handover/e2_...`)
 * 2. Phone Text QR payloads (`F2R EMERGENCY HANDOVER\n...`)
 * 3. Compact compressed/uncompressed link payloads (`z_...` / `p_...`)
 * 4. Local IndexedDB opaque token QRs (`#/emergency-record/f2r_...`)
 * Rejects invalid, tampered, wrong-key, malformed, expired, or revoked QR payloads with explicit errors.
 */
export async function resolveEDScannedQR(params: {
  scanInput: string;
  actor?: AuthenticatedClinician | null;
  nowMs?: number;
}): Promise<EDScannedQRResult> {
  const { scanInput, actor, nowMs = Date.now() } = params;
  const trimmed = scanInput.trim();

  if (!trimmed) {
    throw new QRHandoverError(
      'INVALID_TOKEN',
      'Empty QR scan: no clinical handover payload was detected.'
    );
  }

  // 1. Primary Encrypted + Compressed Emergency QR (`e2_...` or `#/handover/e2_...`)
  const decodedEncrypted = await decodeEncryptedHandoverQRPayload(trimmed);
  if (decodedEncrypted) {
    await assertTokenActiveInRegistry(
      decodedEncrypted.tokenId,
      decodedEncrypted.expiresAt,
      nowMs
    );
    // Display strictly the decrypted QR payload; only enrich with ED acceptance status
    // if this handover has already been accepted in the permanent hospital archive.
    const hospitalAccepted = await getHospitalRecordById(decodedEncrypted.handover.handoverId);
    const resolvedHandover: UnifiedClinicalHandoverRecord = hospitalAccepted
      ? {
          ...decodedEncrypted.handover,
          edReconciled: true,
          status: hospitalAccepted.handover.status,
          reconciledBy: hospitalAccepted.acceptedBy,
          reconciledAt: hospitalAccepted.acceptedAt,
          doctorAcknowledged: hospitalAccepted.handover.doctorAcknowledged,
        }
      : decodedEncrypted.handover;

    if (actor) {
      await recordQRAccessLog({
        tokenId: decodedEncrypted.tokenId,
        handoverId: resolvedHandover.handoverId,
        patientId: resolvedHandover.patientId,
        outcome: 'GRANTED',
        actorId: actor.userId,
        actorName: actor.displayName,
        actorRole: actor.role,
        detail: `ED decrypted AES-256-GCM QR (${decodedEncrypted.tokenId}) for ${resolvedHandover.patientId}.`,
      });
    }

    return {
      handover: resolvedHandover,
      sourceType: 'encrypted-qr',
      tokenId: decodedEncrypted.tokenId,
      hospitalName: decodedEncrypted.hospitalName,
      expiresAt: decodedEncrypted.expiresAt,
      verificationNote:
        'AES-256-GCM Verified & Decrypted · Decompressed Locally (No key embedded in QR).',
    };
  }

  // 2. Offline Phone Text QR format
  if (trimmed.startsWith('F2R EMERGENCY HANDOVER')) {
    const parsed = parseHandoverQRText(trimmed);
    if (!parsed) {
      throw new QRHandoverError(
        'INVALID_TOKEN',
        'Malformed F2R Phone Text QR: patient identification or clinical handover fields are incomplete.'
      );
    }

    if (actor) {
      await recordQRAccessLog({
        tokenId: parsed.tokenId,
        handoverId: parsed.handover.handoverId,
        patientId: parsed.handover.patientId,
        outcome: 'GRANTED',
        actorId: actor.userId,
        actorName: actor.displayName,
        actorRole: actor.role,
        detail: `ED decoded offline Phone Text QR for ${parsed.handover.patientId}.`,
      });
    }

    return {
      handover: parsed.handover,
      sourceType: 'phone-text-qr',
      tokenId: parsed.tokenId,
      hospitalName: parsed.hospitalName,
      verificationNote: 'Decoded locally from Offline Phone Text QR (no external APIs).',
    };
  }

  // 3. Compact Web Record Link QR (`z_...` / `p_...`)
  const decodedWeb = decodeHandoverQRPayload(trimmed);
  if (decodedWeb) {
    await assertTokenActiveInRegistry(decodedWeb.tokenId, decodedWeb.expiresAt, nowMs);
    const hospitalAccepted = await getHospitalRecordById(decodedWeb.handover.handoverId);
    const resolvedHandover: UnifiedClinicalHandoverRecord = hospitalAccepted
      ? {
          ...decodedWeb.handover,
          edReconciled: true,
          status: hospitalAccepted.handover.status,
          reconciledBy: hospitalAccepted.acceptedBy,
          reconciledAt: hospitalAccepted.acceptedAt,
          doctorAcknowledged: hospitalAccepted.handover.doctorAcknowledged,
        }
      : decodedWeb.handover;

    if (actor) {
      await recordQRAccessLog({
        tokenId: decodedWeb.tokenId,
        handoverId: resolvedHandover.handoverId,
        patientId: resolvedHandover.patientId,
        outcome: 'GRANTED',
        actorId: actor.userId,
        actorName: actor.displayName,
        actorRole: actor.role,
        detail: `ED resolved Web Record Link QR (${decodedWeb.tokenId}) for ${resolvedHandover.patientId}.`,
      });
    }

    return {
      handover: resolvedHandover,
      sourceType: 'web-link-qr',
      tokenId: decodedWeb.tokenId,
      hospitalName: decodedWeb.hospitalName,
      expiresAt: decodedWeb.expiresAt,
      verificationNote: 'Decoded locally from portable Web Record Link QR payload.',
    };
  }

  // 3. Local Opaque Token QR (`f2r_...` or `#/emergency-record/f2r_...`)
  const rawToken = extractOpaqueTokenFromScanInput(trimmed);
  if (rawToken) {
    const db = getDB();
    const tokenHash = await sha256(rawToken);
    const tokenRecord = await db.qrTokens.get(tokenHash);
    if (!tokenRecord) {
      throw new QRHandoverError(
        'INVALID_TOKEN',
        'Invalid QR reference or offline record unavailable: token not found in local IndexedDB.'
      );
    }

    const effectiveStatus = computeEffectiveTokenStatus(tokenRecord, nowMs);
    if (effectiveStatus === 'REVOKED') {
      throw new QRHandoverError(
        'REVOKED',
        `Revoked QR: token ${tokenRecord.tokenId} has been revoked.`
      );
    }
    if (effectiveStatus === 'EXPIRED') {
      throw new QRHandoverError(
        'EXPIRED',
        `Expired QR: token ${tokenRecord.tokenId} expired at ${new Date(tokenRecord.expiresAt).toLocaleString()}.`
      );
    }

    const handover = await getHandoverById(tokenRecord.handoverId);
    if (!handover) {
      throw new QRHandoverError(
        'NOT_FOUND',
        `Patient record unavailable: linked clinical handover ${tokenRecord.handoverId} was not found.`
      );
    }

    const accessedAt = new Date(nowMs).toISOString();
    await db.qrTokens.put({
      ...tokenRecord,
      accessCount: tokenRecord.accessCount + 1,
      lastAccessedAt: accessedAt,
    });

    if (actor) {
      await recordQRAccessLog({
        tokenId: tokenRecord.tokenId,
        handoverId: handover.handoverId,
        patientId: handover.patientId,
        outcome: 'GRANTED',
        actorId: actor.userId,
        actorName: actor.displayName,
        actorRole: actor.role,
        detail: `ED resolved local opaque token ${tokenRecord.tokenId} for ${handover.patientId}.`,
        accessedAt,
      });
    }

    return {
      handover,
      sourceType: 'opaque-token-qr',
      tokenId: tokenRecord.tokenId,
      hospitalName: tokenRecord.hospitalName,
      expiresAt: tokenRecord.expiresAt,
      verificationNote: 'Resolved from local IndexedDB handover registry.',
    };
  }

  throw new QRHandoverError(
    'INVALID_TOKEN',
    'Invalid or malformed QR code: payload is not a recognized F2R emergency patient handover QR.'
  );
}

export const QR_ACCESS_OUTCOME_LABELS: Record<QRAccessOutcome, string> = {
  GRANTED: 'Access Granted',
  DENIED_UNAUTHENTICATED: 'Denied (Unauthenticated)',
  DENIED_UNAUTHORIZED_ROLE: 'Denied (Unauthorized Role)',
  DENIED_EXPIRED: 'Denied (Token Expired)',
  DENIED_REVOKED: 'Denied (Token Revoked)',
  DENIED_INVALID_TOKEN: 'Denied (Invalid Token)',
  DENIED_UNRECONCILED: 'Denied (Unreconciled)',
  QR_GENERATED: 'QR Generated',
  QR_REVOKED: 'QR Revoked',
  QR_REGENERATED: 'QR Regenerated',
  HANDOVER_ACKNOWLEDGED: 'Handover Acknowledged',
};
