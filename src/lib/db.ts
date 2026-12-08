import Dexie, { type Table } from 'dexie';
import type { ConfirmedRecord, PatientEncounter, SyncStatus } from './types';
import { GENESIS_HASH } from './chain';
import { buildFHIRMedicationAdministration } from './fhir';
import { broadcastConfirmedMedication } from './hospitalFeed';
import {
  computeDeterministicEventId,
  computeDeterministicEventIdSync,
  nextHLCTimestamp,
  sortRecordsByHLC,
  syncDeviceClockFromRecords,
} from './hlc';

interface AppStateItem {
  key: string;
  value: unknown;
}

const DB_NAME = 'f2r-paramedic-db';
const DEFAULT_UNIT = 'MEDIC-04 · ALS Rescue';
const DEFAULT_DESTINATION = 'Trauma Bay 1';
const ACTIVE_PATIENT_KEY = 'activePatientId';

function buildEncounterId(num: number): string {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return `ENC-${datePart}-${String(num).padStart(3, '0')}`;
}

function buildPatientId(num: number): string {
  return `PAT-${String(num).padStart(3, '0')}`;
}

export class F2RDexieDatabase extends Dexie {
  patients!: Table<PatientEncounter, string>;
  entries!: Table<ConfirmedRecord, string>;
  appState!: Table<AppStateItem, string>;

  constructor(name: string = DB_NAME) {
    super(name);

    // Keep version(1) declaration for seamless upgrade from existing browsers
    this.version(1).stores({
      records: 'id, timestamp',
    });

    this.version(2)
      .stores({
        patients: '&id, encounterId, createdAt, updatedAt, status',
        entries:
          '&eventId, id, patientId, hlcTimestamp, administeredAt, timestamp, syncStatus, edReconciled',
        appState: '&key',
        records: null,
      })
      .upgrade(async (tx) => {
        let oldRecords: ConfirmedRecord[] = [];
        try {
          oldRecords = (await tx.table('records').toArray()) as ConfirmedRecord[];
        } catch {
          oldRecords = [];
        }

        const nowIso = new Date().toISOString();
        const defaultPatient: PatientEncounter = {
          id: buildPatientId(1),
          encounterId: buildEncounterId(1),
          label: 'Patient 1',
          unitInfo: DEFAULT_UNIT,
          destination: DEFAULT_DESTINATION,
          createdAt: nowIso,
          updatedAt: nowIso,
          status: 'active',
        };

        await tx.table('patients').put(defaultPatient);
        await tx.table('appState').put({ key: ACTIVE_PATIENT_KEY, value: defaultPatient.id });

        for (const rec of oldRecords) {
          const hlc = rec.hlcTimestamp || nextHLCTimestamp(rec.timestamp || Date.now());
          const reconciled = Boolean(rec.edReconciled ?? rec.isReconciled);
          const intervention = rec.intervention || rec.procedureName || rec.drug;
          const eventId =
            rec.eventId ||
            computeDeterministicEventIdSync({
              hlcTimestamp: hlc,
              patientId: rec.patientId || defaultPatient.id,
              intervention,
              dose: rec.dose,
              unit: rec.unit,
              route: rec.route,
              reason: rec.reason,
              administeredAt: rec.administeredAt,
              rawText: rec.rawText,
            });

          await tx.table('entries').put({
            ...rec,
            eventId,
            hlcTimestamp: hlc,
            patientId: rec.patientId || defaultPatient.id,
            encounterId: rec.encounterId || defaultPatient.encounterId,
            patientLabel: rec.patientLabel || defaultPatient.label,
            unitInfo: rec.unitInfo || DEFAULT_UNIT,
            intervention,
            syncStatus: rec.syncStatus || (reconciled ? 'SYNCED' : 'PENDING'),
            edReconciled: reconciled,
            isReconciled: reconciled,
          });
        }
      });
  }
}

let dbInstance: F2RDexieDatabase | null = null;

export function getDB(): F2RDexieDatabase {
  if (!dbInstance) {
    dbInstance = new F2RDexieDatabase(DB_NAME);
  }
  return dbInstance;
}

/**
 * Resets the cached Dexie instance (useful in unit tests when resetting fake-indexeddb).
 */
export async function resetDatabaseInstanceForTests(): Promise<void> {
  if (dbInstance) {
    dbInstance.close();
    await dbInstance.delete();
    dbInstance = null;
  }
}

/**
 * Ensures at least one patient encounter exists in IndexedDB and returns the active patient.
 */
export async function ensureDefaultPatient(): Promise<PatientEncounter> {
  const db = getDB();
  const patients = await db.patients.orderBy('createdAt').toArray();

  if (patients.length === 0) {
    const nowIso = new Date().toISOString();
    const firstPatient: PatientEncounter = {
      id: buildPatientId(1),
      encounterId: buildEncounterId(1),
      label: 'Patient 1',
      unitInfo: DEFAULT_UNIT,
      destination: DEFAULT_DESTINATION,
      createdAt: nowIso,
      updatedAt: nowIso,
      status: 'active',
    };
    await db.patients.put(firstPatient);
    await db.appState.put({ key: ACTIVE_PATIENT_KEY, value: firstPatient.id });
    return firstPatient;
  }

  const activeState = await db.appState.get(ACTIVE_PATIENT_KEY);
  const activeId = typeof activeState?.value === 'string' ? activeState.value : null;
  const matched = activeId ? patients.find((p) => p.id === activeId) : null;

  if (matched) {
    return matched;
  }

  await db.appState.put({ key: ACTIVE_PATIENT_KEY, value: patients[0].id });
  return patients[0];
}

/**
 * Lists all patients persisted in IndexedDB ordered chronologically by creation time.
 */
export async function getAllPatients(): Promise<PatientEncounter[]> {
  const db = getDB();
  await ensureDefaultPatient();
  return db.patients.orderBy('createdAt').toArray();
}

/**
 * Gets the currently active patient ID persisted in IndexedDB.
 */
export async function getActivePatientId(): Promise<string> {
  const patient = await ensureDefaultPatient();
  return patient.id;
}

/**
 * Switches active patient and persists selection in IndexedDB.
 */
export async function setActivePatientId(patientId: string): Promise<void> {
  const db = getDB();
  const target = await db.patients.get(patientId);
  if (!target) {
    await ensureDefaultPatient();
    return;
  }
  await db.appState.put({ key: ACTIVE_PATIENT_KEY, value: patientId });
}

/**
 * Creates a new patient encounter in IndexedDB and activates it.
 */
export async function createPatient(
  customLabel?: string,
  unitInfo: string = DEFAULT_UNIT
): Promise<PatientEncounter> {
  const db = getDB();
  const existing = await db.patients.toArray();

  let maxNum = existing.length;
  for (const p of existing) {
    const match = /^PAT-(\d+)$/.exec(p.id);
    if (match) {
      maxNum = Math.max(maxNum, Number(match[1]));
    }
  }
  const nextNum = maxNum + 1;
  const nowIso = new Date().toISOString();

  const patient: PatientEncounter = {
    id: buildPatientId(nextNum),
    encounterId: buildEncounterId(nextNum),
    label: customLabel?.trim() || `Patient ${nextNum}`,
    unitInfo,
    destination: DEFAULT_DESTINATION,
    createdAt: nowIso,
    updatedAt: nowIso,
    status: 'active',
  };

  await db.patients.put(patient);
  await db.appState.put({ key: ACTIVE_PATIENT_KEY, value: patient.id });
  return patient;
}

/**
 * Returns entry counts keyed by patientId for sidebar patient badges.
 */
export async function getPatientEntryCounts(): Promise<Record<string, number>> {
  const db = getDB();
  const allEntries = await db.entries.toArray();
  const counts: Record<string, number> = {};
  for (const entry of allEntries) {
    const pid = entry.patientId || 'PAT-001';
    counts[pid] = (counts[pid] || 0) + 1;
  }
  return counts;
}

/**
 * Normalizes a record so every Layer 1 invariant (`eventId`, `hlcTimestamp`, `patientId`,
 * `syncStatus`, `edReconciled`, and FHIR resource) is guaranteed present.
 */
async function normalizeEntry(record: ConfirmedRecord): Promise<ConfirmedRecord> {
  const db = getDB();
  const patient =
    (record.patientId ? await db.patients.get(record.patientId) : undefined) ||
    (await ensureDefaultPatient());

  const hlcTimestamp = record.hlcTimestamp || nextHLCTimestamp(record.timestamp || Date.now());
  const intervention = record.intervention || record.procedureName || record.drug;
  const eventId =
    record.eventId ||
    (await computeDeterministicEventId({
      hlcTimestamp,
      patientId: patient.id,
      intervention,
      dose: record.dose,
      unit: record.unit,
      route: record.route,
      reason: record.reason,
      administeredAt: record.administeredAt,
      rawText: record.rawText,
    }));

  const reconciled = Boolean(record.edReconciled ?? record.isReconciled);
  const syncStatus: SyncStatus = record.syncStatus || (reconciled ? 'SYNCED' : 'PENDING');

  const normalized: ConfirmedRecord = {
    ...record,
    eventId,
    hlcTimestamp,
    patientId: patient.id,
    encounterId: record.encounterId || patient.encounterId,
    patientLabel: record.patientLabel || patient.label,
    unitInfo: record.unitInfo || patient.unitInfo,
    intervention,
    syncStatus,
    edReconciled: reconciled,
    isReconciled: reconciled,
  };

  normalized.fhirResource = buildFHIRMedicationAdministration(normalized);
  return normalized;
}

/**
 * Returns all records across patients ordered strictly by `hlcTimestamp` (newest first).
 */
export async function getAllRecords(): Promise<ConfirmedRecord[]> {
  const db = getDB();
  await ensureDefaultPatient();
  const rows = await db.entries.toArray();
  syncDeviceClockFromRecords(rows);
  return sortRecordsByHLC(rows, 'desc');
}

/**
 * Returns records for a specific patient ordered strictly by `hlcTimestamp` (newest first).
 */
export async function getEntriesByPatient(patientId: string): Promise<ConfirmedRecord[]> {
  const db = getDB();
  await ensureDefaultPatient();
  const rows = await db.entries.where('patientId').equals(patientId).toArray();
  syncDeviceClockFromRecords(rows);
  return sortRecordsByHLC(rows, 'desc');
}

/**
 * Returns the most recent entry in HLC order (optionally scoped to a single patient).
 */
export async function getLatestRecord(patientId?: string): Promise<ConfirmedRecord | null> {
  const list = patientId ? await getEntriesByPatient(patientId) : await getAllRecords();
  return list.length > 0 ? list[0] : null;
}

/**
 * Saves (or idempotently deduplicates by `eventId` / `id`) an entry into IndexedDB
 * and optionally broadcasts to the Hospital ED feed.
 */
export async function saveRecord(record: ConfirmedRecord, broadcast = true): Promise<ConfirmedRecord> {
  const db = getDB();
  const prepared = await normalizeEntry(record);

  const existingByEvent = prepared.eventId
    ? await db.entries.get(prepared.eventId)
    : undefined;
  const existingById = existingByEvent
    ? existingByEvent
    : await db.entries.where('id').equals(prepared.id).first();

  const merged: ConfirmedRecord = existingById
    ? {
        ...existingById,
        ...prepared,
        eventId: existingById.eventId || prepared.eventId,
        hlcTimestamp: existingById.hlcTimestamp || prepared.hlcTimestamp,
        edReconciled: Boolean(
          existingById.edReconciled ||
            existingById.isReconciled ||
            prepared.edReconciled ||
            prepared.isReconciled
        ),
        isReconciled: Boolean(
          existingById.edReconciled ||
            existingById.isReconciled ||
            prepared.edReconciled ||
            prepared.isReconciled
        ),
        reconciledAt: existingById.reconciledAt || prepared.reconciledAt,
        syncStatus:
          existingById.syncStatus === 'SYNCED' || prepared.syncStatus === 'SYNCED'
            ? 'SYNCED'
            : 'PENDING',
      }
    : prepared;

  merged.fhirResource = buildFHIRMedicationAdministration(merged);

  await db.entries.put(merged);
  syncDeviceClockFromRecords([merged]);

  if (merged.patientId) {
    await db.patients.update(merged.patientId, {
      updatedAt: new Date().toISOString(),
    });
  }

  if (broadcast) {
    broadcastConfirmedMedication(merged);
  }

  return merged;
}

/**
 * Persists ED Physician reconciliation (`edReconciled = true`, `syncStatus = 'SYNCED'`) in IndexedDB.
 */
export async function reconcileEntry(
  recordOrEventId: string | ConfirmedRecord
): Promise<ConfirmedRecord | null> {
  const db = getDB();
  let existing: ConfirmedRecord | undefined;

  if (typeof recordOrEventId === 'string') {
    existing =
      (await db.entries.get(recordOrEventId)) ||
      (await db.entries.where('id').equals(recordOrEventId).first());
  } else {
    existing =
      (recordOrEventId.eventId ? await db.entries.get(recordOrEventId.eventId) : undefined) ||
      (await db.entries.where('id').equals(recordOrEventId.id).first()) ||
      recordOrEventId;
  }

  if (!existing) return null;

  const reconciled: ConfirmedRecord = await normalizeEntry({
    ...existing,
    edReconciled: true,
    isReconciled: true,
    reconciledAt: existing.reconciledAt || new Date().toISOString(),
    syncStatus: 'SYNCED',
  });

  await db.entries.put(reconciled);
  return reconciled;
}

/**
 * Clears entries for a specific patient encounter without affecting other patients.
 */
export async function clearPatientRecords(patientId: string): Promise<void> {
  const db = getDB();
  await db.entries.where('patientId').equals(patientId).delete();
}

/**
 * Clears all entries and resets to a single clean default patient (for tests/reset).
 */
export async function clearAllRecords(): Promise<void> {
  const db = getDB();
  await db.entries.clear();
  await db.patients.clear();
  await db.appState.clear();
  await ensureDefaultPatient();
}

/**
 * Helper to get the previous hash needed to link a new record for a patient.
 */
export async function getNextPreviousHash(patientId?: string): Promise<string> {
  const latest = await getLatestRecord(patientId);
  return latest ? latest.hash : GENESIS_HASH;
}
