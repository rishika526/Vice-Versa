import Dexie, { type Table } from 'dexie';
import type {
  ConfirmedRecord,
  HandoverChannelState,
  HospitalAcceptedRecord,
  HospitalIncomingEncounter,
  InternetQueueItem,
  ParamedicShift,
  PatientClinicalProfile,
  PatientEncounter,
  ProvenanceSummary,
  QRAccessLogEntry,
  QRTokenRecord,
  RadioPriority,
  RadioQueueItem,
  SyncStatus,
  UnifiedClinicalHandoverRecord,
  VitalSignObservation,
} from './types';
import { GENESIS_HASH } from './chain';
import {
  buildClinicalHandoverSummaryText,
  buildFHIRMedicationAdministration,
  buildUnifiedClinicalFHIRBundle,
} from './fhir';
import {
  broadcastClinicalHandover,
  broadcastConfirmedMedication,
  broadcastHandoverUpdated,
} from './hospitalFeed';
import {
  compareHLC,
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
const DEFAULT_PARAMEDIC_ID = 'PM-001';
const ACTIVE_PATIENT_KEY = 'activePatientId';
const ACTIVE_SHIFT_KEY = 'activeShiftId';
const PATIENT_SEQ_KEY = 'patientSeq';
const ENCOUNTER_SEQ_KEY = 'encounterSeq';
const SHIFT_SEQ_KEY = 'shiftSeq';

function buildEncounterId(num: number): string {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return `ENC-${datePart}-${String(num).padStart(3, '0')}`;
}

function buildPatientId(num: number): string {
  return `PAT-${String(num).padStart(3, '0')}`;
}

function buildShiftId(num: number): string {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return `SHF-${datePart}-${String(num).padStart(3, '0')}`;
}

export class F2RDexieDatabase extends Dexie {
  shifts!: Table<ParamedicShift, string>;
  patients!: Table<PatientEncounter, string>;
  entries!: Table<ConfirmedRecord, string>;
  appState!: Table<AppStateItem, string>;
  patientClinicalProfiles!: Table<PatientClinicalProfile, string>;
  encounterProfiles!: Table<PatientClinicalProfile, string>;
  handoverRecords!: Table<UnifiedClinicalHandoverRecord, string>;
  hospitalRecords!: Table<HospitalAcceptedRecord, string>;
  qrTokens!: Table<QRTokenRecord, string>;
  qrAccessLogs!: Table<QRAccessLogEntry, number>;
  internetQueue!: Table<InternetQueueItem, string>;
  radioQueue!: Table<RadioQueueItem, string>;
  hospitalIncomingEncounters!: Table<HospitalIncomingEncounter, string>;
  channelStates!: Table<HandoverChannelState, string>;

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

    this.version(3).stores({
      patients: '&id, encounterId, createdAt, updatedAt, status',
      entries:
        '&eventId, id, patientId, hlcTimestamp, administeredAt, timestamp, syncStatus, edReconciled',
      appState: '&key',
      patientClinicalProfiles: '&patientId, encounterId, updatedAt, hlcTimestamp',
      handoverRecords: '&handoverId, patientId, incidentId, status, hlcTimestamp, createdAt',
      qrTokens: '&tokenHash, tokenId, handoverId, patientId, status, expiresAt, createdAt',
      qrAccessLogs: '++id, tokenId, handoverId, patientId, accessedAt, outcome',
    });

    // Version 4: Shift-scoped paramedic retention, encounter-level profiles, and permanent hospitalRecords store
    this.version(4)
      .stores({
        shifts: '&shiftId, status, startedAt, endedAt',
        patients: '&id, encounterId, shiftId, createdAt, updatedAt, status',
        entries:
          '&eventId, id, patientId, encounterId, shiftId, hlcTimestamp, administeredAt, timestamp, syncStatus, edReconciled',
        appState: '&key',
        patientClinicalProfiles: '&patientId, encounterId, shiftId, updatedAt, hlcTimestamp',
        encounterProfiles: '&encounterId, patientId, shiftId, updatedAt, hlcTimestamp',
        handoverRecords:
          '&handoverId, patientId, encounterId, incidentId, shiftId, status, hlcTimestamp, createdAt',
        hospitalRecords:
          '&handoverId, patientId, encounterId, incidentId, acceptedAt, hlcTimestamp',
        qrTokens:
          '&tokenHash, tokenId, handoverId, patientId, encounterId, shiftId, status, expiresAt, createdAt',
        qrAccessLogs: '++id, tokenId, handoverId, patientId, accessedAt, outcome',
      })
      .upgrade(async (tx) => {
        const nowIso = new Date().toISOString();
        const defaultShiftId = buildShiftId(1);
        const existingPatients = (await tx.table('patients').toArray()) as PatientEncounter[];
        let maxPatNum = existingPatients.length;
        for (const p of existingPatients) {
          const m = /^PAT-(\d+)$/.exec(p.id);
          if (m) maxPatNum = Math.max(maxPatNum, Number(m[1]));
          if (!p.shiftId) {
            await tx.table('patients').put({ ...p, shiftId: defaultShiftId });
          }
        }

        if (existingPatients.length > 0) {
          await tx.table('shifts').put({
            shiftId: defaultShiftId,
            paramedicId: DEFAULT_PARAMEDIC_ID,
            unitId: DEFAULT_UNIT,
            status: 'active',
            startedAt: existingPatients[0].createdAt || nowIso,
          } satisfies ParamedicShift);
          await tx.table('appState').put({ key: ACTIVE_SHIFT_KEY, value: defaultShiftId });
          await tx.table('appState').put({ key: SHIFT_SEQ_KEY, value: 1 });
        }

        await tx.table('appState').put({ key: PATIENT_SEQ_KEY, value: maxPatNum });
        await tx.table('appState').put({ key: ENCOUNTER_SEQ_KEY, value: maxPatNum });

        const existingProfiles = (await tx
          .table('patientClinicalProfiles')
          .toArray()) as PatientClinicalProfile[];
        for (const prof of existingProfiles) {
          const encId = prof.encounterId || `ENC-${prof.patientId}`;
          const updatedProf = { ...prof, encounterId: encId, shiftId: prof.shiftId || defaultShiftId };
          await tx.table('patientClinicalProfiles').put(updatedProf);
          await tx.table('encounterProfiles').put(updatedProf);
        }

        const existingHandovers = (await tx
          .table('handoverRecords')
          .toArray()) as UnifiedClinicalHandoverRecord[];
        for (const h of existingHandovers) {
          const migrated = h.shiftId ? h : { ...h, shiftId: defaultShiftId };
          await tx.table('handoverRecords').put(migrated);
          if (migrated.edReconciled) {
            const p = migrated.clinicalProfile;
            await tx.table('hospitalRecords').put({
              handoverId: migrated.handoverId,
              patientId: migrated.patientId,
              encounterId: migrated.encounterId,
              incidentId: migrated.incidentId,
              patientName: p?.identification?.fullName?.trim() || '',
              chiefComplaint: p?.emergency?.chiefComplaint?.trim() || '',
              unitId: p?.paramedicDetails?.ambulanceId?.trim() || DEFAULT_UNIT,
              acceptedAt: migrated.reconciledAt || migrated.updatedAt || nowIso,
              acceptedBy: migrated.reconciledBy || 'ED Physician · Trauma Bay 1',
              hlcTimestamp: migrated.hlcTimestamp,
              handover: migrated,
            } satisfies HospitalAcceptedRecord);
          }
        }
      });

    // Version 5: Three-channel handover queues, hospital incoming encounter hub & channel state
    this.version(5).stores({
      shifts: '&shiftId, status, startedAt, endedAt',
      patients: '&id, encounterId, shiftId, createdAt, updatedAt, status',
      entries:
        '&eventId, id, patientId, encounterId, shiftId, hlcTimestamp, administeredAt, timestamp, syncStatus, edReconciled',
      appState: '&key',
      patientClinicalProfiles: '&patientId, encounterId, shiftId, updatedAt, hlcTimestamp',
      encounterProfiles: '&encounterId, patientId, shiftId, updatedAt, hlcTimestamp',
      handoverRecords:
        '&handoverId, patientId, encounterId, incidentId, shiftId, status, hlcTimestamp, createdAt',
      hospitalRecords:
        '&handoverId, patientId, encounterId, incidentId, acceptedAt, hlcTimestamp',
      qrTokens:
        '&tokenHash, tokenId, handoverId, patientId, encounterId, shiftId, status, expiresAt, createdAt',
      qrAccessLogs: '++id, tokenId, handoverId, patientId, accessedAt, outcome',
      internetQueue: '&handoverId, patientId, encounterId, status, nextRetryAt, updatedAt',
      radioQueue: '&messageId, patientId, encounterId, status, updatedAt',
      hospitalIncomingEncounters:
        '&encounterId, patientId, receivedThrough, status, receivedAt, updatedAt',
      channelStates: '&encounterId, patientId, handoverId, lastUpdatedAt',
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

async function allocateNextSeqInTx(
  db: F2RDexieDatabase,
  key: string,
  fallbackMin: number = 0
): Promise<number> {
  const row = await db.appState.get(key);
  const current = typeof row?.value === 'number' ? row.value : fallbackMin;
  const next = Math.max(current, fallbackMin) + 1;
  await db.appState.put({ key, value: next });
  return next;
}

/**
 * Returns the currently active Paramedic Shift (if open).
 */
export async function getActiveShift(): Promise<ParamedicShift | null> {
  const db = getDB();
  const activeState = await db.appState.get(ACTIVE_SHIFT_KEY);
  const activeShiftId = typeof activeState?.value === 'string' ? activeState.value : null;
  if (activeShiftId) {
    const matched = await db.shifts.get(activeShiftId);
    if (matched && matched.status === 'active') return matched;
  }
  const activeRows = await db.shifts.where('status').equals('active').toArray();
  if (activeRows.length > 0) {
    const latest = activeRows.sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
    await db.appState.put({ key: ACTIVE_SHIFT_KEY, value: latest.shiftId });
    return latest;
  }
  return null;
}

export async function getAllShifts(): Promise<ParamedicShift[]> {
  const db = getDB();
  const rows = await db.shifts.toArray();
  return rows.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/**
 * Ensures an active paramedic shift exists; never expires automatically across midnight while active.
 */
let activeShiftInitPromise: Promise<ParamedicShift> | null = null;
let defaultPatientInitPromise: Promise<PatientEncounter> | null = null;

export async function ensureActiveShift(
  paramedicId: string = DEFAULT_PARAMEDIC_ID,
  unitId: string = DEFAULT_UNIT
): Promise<ParamedicShift> {
  if (activeShiftInitPromise) return activeShiftInitPromise;
  activeShiftInitPromise = (async () => {
    const existing = await getActiveShift();
    if (existing) return existing;
    return startShift(paramedicId, unitId);
  })();
  try {
    return await activeShiftInitPromise;
  } finally {
    activeShiftInitPromise = null;
  }
}

/**
 * Starts a new Paramedic Shift in IndexedDB without disturbing permanent hospitalRecords.
 */
export async function startShift(
  paramedicId: string = DEFAULT_PARAMEDIC_ID,
  unitId: string = DEFAULT_UNIT
): Promise<ParamedicShift> {
  const db = getDB();
  return db.transaction('rw', db.shifts, db.appState, async () => {
    const activeState = await db.appState.get(ACTIVE_SHIFT_KEY);
    const currentId = typeof activeState?.value === 'string' ? activeState.value : null;
    if (currentId) {
      const currentShift = await db.shifts.get(currentId);
      if (currentShift && currentShift.status === 'active') {
        return currentShift;
      }
    }

    const existingShifts = await db.shifts.toArray();
    const seq = await allocateNextSeqInTx(db, SHIFT_SEQ_KEY, existingShifts.length);
    const shift: ParamedicShift = {
      shiftId: buildShiftId(seq),
      paramedicId: paramedicId.trim() || DEFAULT_PARAMEDIC_ID,
      unitId: unitId.trim() || DEFAULT_UNIT,
      status: 'active',
      startedAt: new Date().toISOString(),
    };
    await db.shifts.put(shift);
    await db.appState.put({ key: ACTIVE_SHIFT_KEY, value: shift.shiftId });
    await db.appState.delete(ACTIVE_PATIENT_KEY);
    return shift;
  });
}

/**
 * Explicitly closes the current Paramedic Shift and applies paramedic shift retention cleanup.
 * Hospital-accepted records in `hospitalRecords` are strictly untouched and preserved indefinitely.
 */
export async function endShift(shiftId?: string): Promise<{
  closedShift: ParamedicShift | null;
  clearedPatientCount: number;
  preservedHospitalCount: number;
}> {
  const db = getDB();
  return db.transaction(
    'rw',
    [
      db.shifts,
      db.patients,
      db.patientClinicalProfiles,
      db.encounterProfiles,
      db.entries,
      db.handoverRecords,
      db.qrTokens,
      db.appState,
      db.hospitalRecords,
    ],
    async () => {
      const active = shiftId ? await db.shifts.get(shiftId) : await getActiveShift();
      const preservedHospitalCount = await db.hospitalRecords.count();
      if (!active) {
        return { closedShift: null, clearedPatientCount: 0, preservedHospitalCount };
      }

      const nowIso = new Date().toISOString();
      const closedShift: ParamedicShift = {
        ...active,
        status: 'closed',
        endedAt: nowIso,
      };
      await db.shifts.put(closedShift);

      // Collect all paramedic shift patients/encounters to clean up active-shift working state
      const shiftPatients = await db.patients.where('shiftId').equals(active.shiftId).toArray();
      const shiftPatientIds = new Set(shiftPatients.map((p) => p.id));
      const shiftEncounterIds = new Set(shiftPatients.map((p) => p.encounterId));

      await db.patients.where('shiftId').equals(active.shiftId).delete();
      await db.entries.where('shiftId').equals(active.shiftId).delete();
      await db.handoverRecords.where('shiftId').equals(active.shiftId).delete();
      await db.encounterProfiles.where('shiftId').equals(active.shiftId).delete();
      await db.patientClinicalProfiles.where('shiftId').equals(active.shiftId).delete();
      await db.qrTokens.where('shiftId').equals(active.shiftId).delete();

      for (const pid of shiftPatientIds) {
        await db.entries.where('patientId').equals(pid).delete();
        await db.handoverRecords.where('patientId').equals(pid).delete();
        await db.patientClinicalProfiles.where('patientId').equals(pid).delete();
        await db.qrTokens.where('patientId').equals(pid).delete();
      }
      for (const encId of shiftEncounterIds) {
        await db.encounterProfiles.where('encounterId').equals(encId).delete();
      }

      await db.appState.delete(ACTIVE_PATIENT_KEY);
      await db.appState.delete(ACTIVE_SHIFT_KEY);

      return {
        closedShift,
        clearedPatientCount: shiftPatients.length,
        preservedHospitalCount,
      };
    }
  );
}

/**
 * Ensures at least one patient encounter exists in the active shift and returns the active patient.
 */
export async function ensureDefaultPatient(): Promise<PatientEncounter> {
  if (defaultPatientInitPromise) return defaultPatientInitPromise;
  defaultPatientInitPromise = ensureDefaultPatientImpl();
  try {
    return await defaultPatientInitPromise;
  } finally {
    defaultPatientInitPromise = null;
  }
}

async function ensureDefaultPatientImpl(): Promise<PatientEncounter> {
  const db = getDB();
  const activeShift = await ensureActiveShift();

  return db.transaction('rw', db.patients, db.appState, db.shifts, async () => {
    const shiftPatients = await db.patients
      .where('shiftId')
      .equals(activeShift.shiftId)
      .toArray();
    const sorted = shiftPatients.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    if (sorted.length === 0) {
      const existingAll = await db.patients.toArray();
      let fallbackMax = existingAll.length;
      for (const p of existingAll) {
        const m = /^PAT-(\d+)$/.exec(p.id);
        if (m) fallbackMax = Math.max(fallbackMax, Number(m[1]));
      }
      const seq = await allocateNextSeqInTx(db, PATIENT_SEQ_KEY, fallbackMax);
      const encSeq = await allocateNextSeqInTx(db, ENCOUNTER_SEQ_KEY, fallbackMax);
      const nowIso = new Date().toISOString();
      const firstPatient: PatientEncounter = {
        id: buildPatientId(seq),
        encounterId: buildEncounterId(encSeq),
        shiftId: activeShift.shiftId,
        label: `Patient ${seq}`,
        unitInfo: activeShift.unitId || DEFAULT_UNIT,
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
    const matched = activeId ? sorted.find((p) => p.id === activeId) : null;

    if (matched) {
      return matched;
    }

    await db.appState.put({ key: ACTIVE_PATIENT_KEY, value: sorted[0].id });
    return sorted[0];
  });
}

/**
 * Lists all active-shift patients persisted in IndexedDB ordered chronologically by creation time.
 */
export async function getAllPatients(): Promise<PatientEncounter[]> {
  const db = getDB();
  const activeShift = await ensureActiveShift();
  await ensureDefaultPatient();
  const rows = await db.patients.where('shiftId').equals(activeShift.shiftId).toArray();
  return rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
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
 * Creates a brand-new unique patient + unique encounter in the current shift inside a transaction
 * and creates a fresh empty clinical profile so previous state never leaks.
 */
export async function createPatient(
  customLabel?: string,
  unitInfo?: string
): Promise<PatientEncounter> {
  const db = getDB();
  const activeShift = await ensureActiveShift();

  return db.transaction(
    'rw',
    [db.patients, db.patientClinicalProfiles, db.encounterProfiles, db.appState],
    async () => {
      const existing = await db.patients.toArray();
      let maxNum = existing.length;
      for (const p of existing) {
        const match = /^PAT-(\d+)$/.exec(p.id);
        if (match) {
          maxNum = Math.max(maxNum, Number(match[1]));
        }
      }

      const nextPatNum = await allocateNextSeqInTx(db, PATIENT_SEQ_KEY, maxNum);
      const nextEncNum = await allocateNextSeqInTx(db, ENCOUNTER_SEQ_KEY, maxNum);
      const nowIso = new Date().toISOString();

      const patient: PatientEncounter = {
        id: buildPatientId(nextPatNum),
        encounterId: buildEncounterId(nextEncNum),
        shiftId: activeShift.shiftId,
        label: customLabel?.trim() || `Patient ${nextPatNum}`,
        unitInfo: unitInfo || activeShift.unitId || DEFAULT_UNIT,
        destination: DEFAULT_DESTINATION,
        createdAt: nowIso,
        updatedAt: nowIso,
        status: 'active',
      };

      const freshProfile = createDefaultClinicalProfile(patient);
      await db.patients.put(patient);
      await db.patientClinicalProfiles.put(freshProfile);
      await db.encounterProfiles.put(freshProfile);
      await db.appState.put({ key: ACTIVE_PATIENT_KEY, value: patient.id });
      return patient;
    }
  );
}

/**
 * Starts a new encounter for an existing patient identity while preserving their patient ID.
 */
export async function createEncounterForPatient(patientId: string): Promise<PatientEncounter> {
  const db = getDB();
  const activeShift = await ensureActiveShift();
  return db.transaction(
    'rw',
    [db.patients, db.patientClinicalProfiles, db.encounterProfiles, db.appState],
    async () => {
      const existing = await db.patients.get(patientId);
      const existingEncCount = await db.encounterProfiles.count();
      const nextEncNum = await allocateNextSeqInTx(db, ENCOUNTER_SEQ_KEY, existingEncCount);
      const nowIso = new Date().toISOString();
      const updatedEncounter: PatientEncounter = {
        id: patientId,
        encounterId: buildEncounterId(nextEncNum),
        shiftId: activeShift.shiftId,
        label: existing?.label || patientId,
        unitInfo: existing?.unitInfo || activeShift.unitId || DEFAULT_UNIT,
        destination: existing?.destination || DEFAULT_DESTINATION,
        createdAt: existing?.createdAt || nowIso,
        updatedAt: nowIso,
        status: 'active',
      };
      const freshProfile = createDefaultClinicalProfile(updatedEncounter);
      await db.patients.put(updatedEncounter);
      await db.encounterProfiles.put(freshProfile);
      await db.patientClinicalProfiles.put(freshProfile);
      await db.appState.put({ key: ACTIVE_PATIENT_KEY, value: patientId });
      return updatedEncounter;
    }
  );
}

/**
 * Returns entry counts keyed by patientId for active-shift patient badges.
 */
export async function getPatientEntryCounts(): Promise<Record<string, number>> {
  const db = getDB();
  const allEntries = await db.entries.toArray();
  const counts: Record<string, number> = {};
  for (const entry of allEntries) {
    if (!entry.patientId) continue;
    counts[entry.patientId] = (counts[entry.patientId] || 0) + 1;
  }
  return counts;
}

/**
 * Normalizes a record so every Layer 1 invariant (`eventId`, `hlcTimestamp`, `patientId`,
 * `encounterId`, `shiftId`, `syncStatus`, `edReconciled`, and FHIR resource) is guaranteed present
 * without ever falling back to a hardcoded PAT-001 overwrite when a patientId is given.
 */
async function normalizeEntry(record: ConfirmedRecord): Promise<ConfirmedRecord> {
  const db = getDB();
  let patient = record.patientId ? await db.patients.get(record.patientId) : undefined;
  if (!patient && !record.patientId) {
    patient = await ensureDefaultPatient();
  }
  const resolvedPatientId = record.patientId || patient!.id;
  const resolvedEncounterId =
    record.encounterId || patient?.encounterId || `ENC-${resolvedPatientId}`;
  const activeShift = await getActiveShift();
  const resolvedShiftId = record.shiftId || patient?.shiftId || activeShift?.shiftId;

  const hlcTimestamp = record.hlcTimestamp || nextHLCTimestamp(record.timestamp || Date.now());
  const intervention = record.intervention || record.procedureName || record.drug;
  const eventId =
    record.eventId ||
    (await computeDeterministicEventId({
      hlcTimestamp,
      patientId: resolvedPatientId,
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
    patientId: resolvedPatientId,
    encounterId: resolvedEncounterId,
    shiftId: resolvedShiftId,
    patientLabel: record.patientLabel || patient?.label || resolvedPatientId,
    unitInfo: record.unitInfo || patient?.unitInfo || DEFAULT_UNIT,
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
 * Atomically persists a multi-intervention batch of ConfirmedRecords, optional patient profile
 * updates, and the updated UnifiedClinicalHandoverRecord within a single Dexie read-write
 * transaction so either the entire batch saves or nothing is written.
 */
export async function saveBatchRecordsAndHandover(params: {
  patientId: string;
  records: ConfirmedRecord[];
  expectedPreviousHash?: string;
  profileToSave?: PatientClinicalProfile | null;
  handoverOptions?: { submit?: boolean; markVerified?: boolean; broadcast?: boolean };
}): Promise<{
  persistedRecords: ConfirmedRecord[];
  handover: UnifiedClinicalHandoverRecord;
}> {
  const { patientId, records, expectedPreviousHash, profileToSave, handoverOptions } = params;
  const hasRecords = Boolean(records && records.length > 0);
  if (!hasRecords && !profileToSave) {
    throw new Error('Cannot save an empty clinical batch without patient updates.');
  }

  const db = getDB();
  const opts = {
    submit: handoverOptions?.submit ?? true,
    markVerified: handoverOptions?.markVerified ?? true,
    broadcast: handoverOptions?.broadcast ?? true,
  };

  // Pre-compute any missing async eventIds outside IndexedDB transaction boundaries so the
  // Dexie transaction never drops due to WebCrypto microtask delays.
  const preparedInput: ConfirmedRecord[] = [];
  for (const rec of records) {
    const resolved = await normalizeEntry(rec);
    preparedInput.push(resolved);
  }

  const committed = await db.transaction(
    'rw',
    [
      db.shifts,
      db.patients,
      db.entries,
      db.patientClinicalProfiles,
      db.encounterProfiles,
      db.handoverRecords,
      db.appState,
    ],
    async () => {
      const existingRows = await db.entries.where('patientId').equals(patientId).toArray();
      const sortedExisting = sortRecordsByHLC(existingRows, 'desc');
      const currentHeadHash = sortedExisting[0]?.hash ?? GENESIS_HASH;
      if (expectedPreviousHash && currentHeadHash !== expectedPreviousHash) {
        throw new Error('Run-sheet state changed concurrently before saving; retry batch confirmation.');
      }

      const persistedRecords: ConfirmedRecord[] = [];
      for (const prepared of preparedInput) {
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
        persistedRecords.push(merged);
      }

      const nowIso = new Date().toISOString();
      const patient = await db.patients.get(patientId);
      if (patient) {
        if (profileToSave) {
          const displayName = profileToSave.identification.fullName.trim();
          await db.patients.update(patientId, {
            label: displayName
              ? `${displayName} (${patientId})`
              : patientId === 'PAT-001'
              ? 'Patient 1'
              : `Patient ${patientId.replace(/^PAT-0*/, '')}`,
            unitInfo:
              profileToSave.paramedicDetails.ambulanceId ||
              patient.unitInfo ||
              DEFAULT_UNIT,
            destination:
              profileToSave.paramedicDetails.hospitalDestination ||
              patient.destination ||
              DEFAULT_DESTINATION,
            updatedAt: nowIso,
          });
        } else {
          await db.patients.update(patientId, { updatedAt: nowIso });
        }
      }

      let profile: PatientClinicalProfile;
      if (profileToSave) {
        const sortedVitals = [...profileToSave.vitals].sort((a, b) =>
          compareHLC(b.hlcTimestamp, a.hlcTimestamp)
        );
        profile = {
          ...profileToSave,
          shiftId: profileToSave.shiftId || patient?.shiftId,
          identification: {
            ...profileToSave.identification,
            patientId,
          },
          vitals: sortedVitals,
          updatedAt: nowIso,
          hlcTimestamp: nextHLCTimestamp(),
        };
      } else {
        const storedProfile = await db.patientClinicalProfiles.get(patientId);
        profile = storedProfile || createDefaultClinicalProfile(
          patient || {
            id: patientId,
            encounterId: persistedRecords[0]?.encounterId || `ENC-${patientId}`,
            label: persistedRecords[0]?.patientLabel || patientId,
            unitInfo: persistedRecords[0]?.unitInfo || DEFAULT_UNIT,
            destination: DEFAULT_DESTINATION,
            createdAt: nowIso,
            updatedAt: nowIso,
            status: 'active',
          }
        );
      }

      if (opts.markVerified || opts.submit) {
        profile = {
          ...profile,
          verifiedByParamedic: true,
          verifiedAt: profile.verifiedAt || nowIso,
          paramedicDetails: {
            ...profile.paramedicDetails,
            handoverTime: profile.paramedicDetails.handoverTime || (opts.submit ? nowIso : ''),
          },
          updatedAt: nowIso,
          hlcTimestamp: nextHLCTimestamp(),
        };
      }

      await db.patientClinicalProfiles.put(profile);
      if (profile.encounterId) {
        await db.encounterProfiles.put(profile);
      }

      const allPatientEntries = await db.entries.where('patientId').equals(patientId).toArray();
      const verifiedRecords = sortRecordsByHLC(allPatientEntries, 'desc');

      const existingHandovers = await db.handoverRecords
        .where('patientId')
        .equals(patientId)
        .toArray();
      const latestExisting = existingHandovers.sort((a, b) =>
        compareHLC(b.hlcTimestamp, a.hlcTimestamp)
      )[0];
      const sameEncounterExisting = existingHandovers.find(
        (h) => h.encounterId === profile.encounterId
      );
      const matchingExisting = sameEncounterExisting || latestExisting;
      const handoverId = matchingExisting
        ? matchingExisting.handoverId
        : `HND-${patientId}-${Date.now().toString(36).toUpperCase()}`;

      const hlcTimestamp = nextHLCTimestamp();
      const allEntriesReconciled =
        verifiedRecords.length > 0 &&
        verifiedRecords.every((r) => Boolean(r.edReconciled ?? r.isReconciled));
      const isAlreadyReconciled = Boolean(
        matchingExisting?.edReconciled && (verifiedRecords.length === 0 || allEntriesReconciled)
      );

      const status: UnifiedClinicalHandoverRecord['status'] = matchingExisting?.doctorAcknowledged
        ? 'ACKNOWLEDGED'
        : isAlreadyReconciled
        ? 'RECONCILED'
        : opts.submit
        ? 'SUBMITTED'
        : matchingExisting?.status === 'SUBMITTED'
        ? 'SUBMITTED'
        : 'DRAFT';

      const narrativeParts = [
        profile.clinicalAssessment.paramedicAssessmentNotes.trim(),
        ...sortRecordsByHLC(verifiedRecords, 'asc').map(
          (r) =>
            `[${new Date(r.administeredAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}] ${r.rawText}`
        ),
      ].filter(Boolean);

      const fhirBundle = buildUnifiedClinicalFHIRBundle(profile, verifiedRecords, {
        handoverId,
        hlcTimestamp,
        status,
      });

      const handover: UnifiedClinicalHandoverRecord = {
        handoverId,
        patientId,
        encounterId: profile.encounterId,
        incidentId: profile.emergency.incidentId || buildIncidentId(patientId),
        shiftId: profile.shiftId,
        hlcTimestamp,
        createdAt: matchingExisting?.createdAt || nowIso,
        updatedAt: nowIso,
        submittedAt: opts.submit ? nowIso : matchingExisting?.submittedAt,
        status,
        edReconciled: isAlreadyReconciled,
        reconciledAt: isAlreadyReconciled ? matchingExisting?.reconciledAt : undefined,
        reconciledBy: isAlreadyReconciled ? matchingExisting?.reconciledBy : undefined,
        doctorAcknowledged: Boolean(matchingExisting?.doctorAcknowledged),
        acknowledgedAt: matchingExisting?.acknowledgedAt,
        acknowledgedBy: matchingExisting?.acknowledgedBy,
        clinicalProfile: profile,
        verifiedRecords,
        provenanceSummary: computeProvenanceSummary(profile, verifiedRecords),
        paramedicNarrative: narrativeParts.join('\n'),
        clinicalSummaryText: buildClinicalHandoverSummaryText(profile, verifiedRecords),
        fhirBundle,
      };

      await db.handoverRecords.put(handover);
      return { persistedRecords, handover, profile };
    }
  );

  syncDeviceClockFromRecords(committed.persistedRecords);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('f2r-patient-profile-updated', {
        detail: { patientId: committed.profile.patientId, encounterId: committed.profile.encounterId },
      })
    );
  }
  if (opts.submit && opts.broadcast) {
    if (committed.persistedRecords.length > 0) {
      const sortedBatch = sortRecordsByHLC(committed.persistedRecords, 'asc');
      broadcastClinicalHandover(committed.handover, {
        batchRecords: sortedBatch,
        captureGroupId: sortedBatch[0]?.captureGroupId,
      });
    } else {
      broadcastHandoverUpdated(committed.handover);
    }
  }

  return {
    persistedRecords: committed.persistedRecords,
    handover: committed.handover,
  };
}

/**
 * Reconciles all entries belonging to a single dictation batch (`captureGroupId`)
 * or fallback single record inside one IndexedDB transaction without prematurely
 * marking unrelated pending batches for the same patient as reconciled.
 */
export async function reconcileRecordGroup(
  groupRecords: ConfirmedRecord[],
  reconciledBy: string = 'ED Physician · Trauma Bay 1'
): Promise<ConfirmedRecord[]> {
  if (!groupRecords || groupRecords.length === 0) return [];
  const db = getDB();
  const nowIso = new Date().toISOString();

  // Pre-normalize outside the Dexie transaction only if any record lacks an eventId.
  const preparedFallback: ConfirmedRecord[] = [];
  for (const rec of groupRecords) {
    preparedFallback.push(rec.eventId ? rec : await normalizeEntry(rec));
  }

  return db.transaction(
    'rw',
    [db.entries, db.patients, db.handoverRecords, db.hospitalRecords],
    async () => {
      const groupIds = new Set(
        preparedFallback.map((r) => r.captureGroupId).filter((v): v is string => Boolean(v))
      );
      const targetEventIds = new Set(
        preparedFallback.map((r) => r.eventId).filter((v): v is string => Boolean(v))
      );
      const targetIds = new Set(preparedFallback.map((r) => r.id));
      const patientIds = Array.from(
        new Set(preparedFallback.map((r) => r.patientId).filter((v): v is string => Boolean(v)))
      );

      const candidateRows =
        patientIds.length === 1
          ? await db.entries.where('patientId').equals(patientIds[0]).toArray()
          : await db.entries.toArray();

      const matchedRows = candidateRows.filter(
        (row) =>
          (row.captureGroupId && groupIds.has(row.captureGroupId)) ||
          (row.eventId && targetEventIds.has(row.eventId)) ||
          targetIds.has(row.id)
      );

      const updatedByEvent = new Map<string, ConfirmedRecord>();
      const sourceList = matchedRows.length > 0 ? matchedRows : preparedFallback;
      for (const rec of sourceList) {
        const reconciledRec: ConfirmedRecord = {
          ...rec,
          edReconciled: true,
          isReconciled: true,
          reconciledAt: rec.reconciledAt || nowIso,
          syncStatus: 'SYNCED',
        };
        reconciledRec.fhirResource = buildFHIRMedicationAdministration(reconciledRec);
        await db.entries.put(reconciledRec);
        updatedByEvent.set(reconciledRec.eventId || reconciledRec.id, reconciledRec);
      }

      // Sync updated intervention reconciliation flags onto stored handovers for the patient(s)
      for (const pid of patientIds) {
        const allPatEntries = sortRecordsByHLC(
          await db.entries.where('patientId').equals(pid).toArray(),
          'desc'
        );
        const allEntriesReconciled =
          allPatEntries.length > 0 &&
          allPatEntries.every((r) => Boolean(r.edReconciled ?? r.isReconciled));

        if (allEntriesReconciled) {
          await db.patients.update(pid, { status: 'reconciled', updatedAt: nowIso });
        }

        const patHandovers = await db.handoverRecords.where('patientId').equals(pid).toArray();
        for (const h of patHandovers) {
          const updatedHandover: UnifiedClinicalHandoverRecord = {
            ...h,
            verifiedRecords: allPatEntries.length > 0 ? allPatEntries : h.verifiedRecords,
            edReconciled: allEntriesReconciled ? true : h.edReconciled,
            status: allEntriesReconciled
              ? h.doctorAcknowledged
                ? 'ACKNOWLEDGED'
                : 'RECONCILED'
              : h.status,
            reconciledAt: allEntriesReconciled ? h.reconciledAt || nowIso : h.reconciledAt,
            reconciledBy: allEntriesReconciled ? h.reconciledBy || reconciledBy : h.reconciledBy,
            updatedAt: nowIso,
            hlcTimestamp: nextHLCTimestamp(),
          };
          updatedHandover.fhirBundle = buildUnifiedClinicalFHIRBundle(
            updatedHandover.clinicalProfile,
            updatedHandover.verifiedRecords,
            {
              handoverId: updatedHandover.handoverId,
              hlcTimestamp: updatedHandover.hlcTimestamp,
              status: updatedHandover.status,
            }
          );
          await db.handoverRecords.put(updatedHandover);
          if (allEntriesReconciled || updatedHandover.edReconciled) {
            await upsertHospitalAcceptedRecord(
              updatedHandover,
              updatedHandover.reconciledBy || reconciledBy
            );
          }
        }
      }

      return Array.from(updatedByEvent.values());
    }
  );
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
  await db.shifts.clear();
  await db.entries.clear();
  await db.patients.clear();
  await db.appState.clear();
  await db.patientClinicalProfiles.clear();
  await db.encounterProfiles.clear();
  await db.handoverRecords.clear();
  await db.hospitalRecords.clear();
  await db.qrTokens.clear();
  await db.qrAccessLogs.clear();
  await ensureDefaultPatient();
}

/**
 * Helper to get the previous hash needed to link a new record for a patient.
 */
export async function getNextPreviousHash(patientId?: string): Promise<string> {
  const latest = await getLatestRecord(patientId);
  return latest ? latest.hash : GENESIS_HASH;
}

function buildIncidentId(patientId: string): string {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const suffix = patientId.replace(/^PAT-/, '');
  return `INC-${datePart}-${suffix}`;
}

/**
 * Creates a clean empty PatientClinicalProfile without fabricating missing patient details.
 */
export function createDefaultClinicalProfile(patient: PatientEncounter): PatientClinicalProfile {
  const nowIso = new Date().toISOString();
  return {
    patientId: patient.id,
    encounterId: patient.encounterId,
    shiftId: patient.shiftId,
    identification: {
      patientId: patient.id,
      fullName: '',
      age: null,
      ageUnit: 'years',
      gender: '',
      dateOfBirth: '',
      identificationStatus: 'Unidentified',
    },
    emergency: {
      incidentId: buildIncidentId(patient.id),
      emergencyType: '',
      chiefComplaint: '',
      incidentLocation: '',
      incidentDateTime: nowIso,
      mechanismOfInjury: '',
    },
    vitals: [],
    medicalHistory: {
      knownAllergies: '',
      existingConditions: '',
      currentMedications: '',
      relevantHistory: '',
    },
    clinicalAssessment: {
      consciousnessLevel: '',
      airwayCondition: '',
      breathingCondition: '',
      circulation: '',
      injuryObservations: '',
      symptoms: '',
      paramedicAssessmentNotes: '',
    },
    paramedicDetails: {
      paramedicId: '',
      ambulanceId: patient.unitInfo || DEFAULT_UNIT,
      hospitalDestination: patient.destination || DEFAULT_DESTINATION,
      handoverTime: '',
      additionalHandoverNotes: '',
    },
    verifiedByParamedic: false,
    updatedAt: nowIso,
    hlcTimestamp: nextHLCTimestamp(),
  };
}

/**
 * Retrieves the structured PatientClinicalProfile for a specific patient & encounter,
 * creating a clean initial draft scoped strictly to that patientId/encounterId if absent.
 */
export async function getPatientClinicalProfile(
  patientId: string,
  encounterId?: string
): Promise<PatientClinicalProfile> {
  const db = getDB();
  const patient = await db.patients.get(patientId);
  const targetEncId = encounterId || patient?.encounterId;

  if (targetEncId) {
    const encProf = await db.encounterProfiles.get(targetEncId);
    if (encProf && encProf.patientId === patientId) {
      return encProf;
    }
  }

  const existing = await db.patientClinicalProfiles.get(patientId);
  if (existing && (!targetEncId || existing.encounterId === targetEncId)) {
    return existing;
  }

  const nowIso = new Date().toISOString();
  const activeShift = await getActiveShift();
  const targetPatient: PatientEncounter = patient || {
    id: patientId,
    encounterId: targetEncId || `ENC-${nowIso.slice(0, 10).replace(/-/g, '')}-${patientId.replace(/^PAT-/, '')}`,
    shiftId: activeShift?.shiftId,
    label: patientId === 'PAT-001' ? 'Patient 1' : `Patient ${patientId.replace(/^PAT-0*/, '')}`,
    unitInfo: activeShift?.unitId || DEFAULT_UNIT,
    destination: DEFAULT_DESTINATION,
    createdAt: nowIso,
    updatedAt: nowIso,
    status: 'active',
  };

  const created = createDefaultClinicalProfile(targetPatient);
  await db.transaction('rw', db.patientClinicalProfiles, db.encounterProfiles, async () => {
    await db.patientClinicalProfiles.put(created);
    await db.encounterProfiles.put(created);
  });
  return created;
}

/**
 * Persists updates to a patient's structured clinical profile inside an IndexedDB transaction
 * scoped strictly to that patientId and encounterId.
 */
export async function savePatientClinicalProfile(
  profile: PatientClinicalProfile
): Promise<PatientClinicalProfile> {
  const db = getDB();
  const nowIso = new Date().toISOString();
  const hlcTimestamp = nextHLCTimestamp();

  const sortedVitals = [...profile.vitals].sort((a, b) =>
    compareHLC(b.hlcTimestamp, a.hlcTimestamp)
  );

  const activeShift = profile.shiftId ? null : await getActiveShift();

  const updated: PatientClinicalProfile = {
    ...profile,
    shiftId: profile.shiftId || activeShift?.shiftId,
    identification: {
      ...profile.identification,
      patientId: profile.patientId,
    },
    vitals: sortedVitals,
    updatedAt: nowIso,
    hlcTimestamp,
  };

  await db.transaction(
    'rw',
    [db.patientClinicalProfiles, db.encounterProfiles, db.patients],
    async () => {
      await db.patientClinicalProfiles.put(updated);
      if (updated.encounterId) {
        await db.encounterProfiles.put(updated);
      }

      const existingPat = await db.patients.get(updated.patientId);
      if (existingPat) {
        const displayName = updated.identification.fullName.trim();
        await db.patients.update(updated.patientId, {
          label: displayName
            ? `${displayName} (${updated.patientId})`
            : updated.patientId === 'PAT-001'
            ? 'Patient 1'
            : `Patient ${updated.patientId.replace(/^PAT-0*/, '')}`,
          unitInfo: updated.paramedicDetails.ambulanceId || DEFAULT_UNIT,
          destination: updated.paramedicDetails.hospitalDestination || DEFAULT_DESTINATION,
          updatedAt: nowIso,
        });
      }
    }
  );

  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('f2r-patient-profile-updated', {
        detail: { patientId: updated.patientId, encounterId: updated.encounterId },
      })
    );
  }

  return updated;
}

/**
 * Appends a timestamped vital sign observation to the patient's clinical profile.
 */
export async function addVitalSignObservation(
  patientId: string,
  obs: Omit<VitalSignObservation, 'id' | 'hlcTimestamp' | 'recordedAt'> & {
    id?: string;
    hlcTimestamp?: string;
    recordedAt?: string;
  }
): Promise<PatientClinicalProfile> {
  const profile = await getPatientClinicalProfile(patientId);
  const nowIso = obs.recordedAt || new Date().toISOString();
  const hlcTimestamp = obs.hlcTimestamp || nextHLCTimestamp(new Date(nowIso).getTime());

  const newObs: VitalSignObservation = {
    ...obs,
    id: obs.id || `vit-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    recordedAt: nowIso,
    hlcTimestamp,
  };

  return savePatientClinicalProfile({
    ...profile,
    vitals: [newObs, ...profile.vitals],
  });
}

function computeProvenanceSummary(
  profile: PatientClinicalProfile,
  records: ConfirmedRecord[]
): ProvenanceSummary {
  const aiExtractedCount = records.filter(
    (r) => r.extractionSource === 'ai-ner' || r.extractionSource === 'fallback-parser'
  ).length;
  const humanVerifiedCount =
    records.filter((r) => r.verifiedByParamedic !== false).length +
    (profile.verifiedByParamedic ? 1 : 0);

  let manualCount = profile.vitals.filter((v) => v.source === 'manual').length;
  const manualChecks = [
    profile.identification.fullName,
    profile.identification.gender,
    profile.emergency.emergencyType,
    profile.emergency.chiefComplaint,
    profile.medicalHistory.knownAllergies,
    profile.medicalHistory.existingConditions,
    profile.clinicalAssessment.consciousnessLevel,
    profile.clinicalAssessment.paramedicAssessmentNotes,
  ];
  for (const val of manualChecks) {
    if (val && String(val).trim()) manualCount += 1;
  }

  return {
    aiExtractedCount,
    manualCount,
    humanVerifiedCount,
    notes: [
      `${aiExtractedCount} AI/NLP-extracted treatment(s) verified by paramedic`,
      `${manualCount} manually entered clinical field(s)/observation(s)`,
      `${humanVerifiedCount} human-verified clinical sign-off(s)`,
    ],
  };
}

/**
 * Generates or updates the UnifiedClinicalHandoverRecord from the patient's structured profile
 * and existing verified run-sheet entries (without duplicating medications/procedures).
 */
export async function generateUnifiedClinicalHandover(
  patientId: string,
  options: { submit?: boolean; markVerified?: boolean; broadcast?: boolean } = {}
): Promise<UnifiedClinicalHandoverRecord> {
  const db = getDB();
  const nowIso = new Date().toISOString();
  let profile = await getPatientClinicalProfile(patientId);

  if (options.markVerified ?? options.submit) {
    profile = await savePatientClinicalProfile({
      ...profile,
      verifiedByParamedic: true,
      verifiedAt: profile.verifiedAt || nowIso,
      paramedicDetails: {
        ...profile.paramedicDetails,
        handoverTime: profile.paramedicDetails.handoverTime || (options.submit ? nowIso : ''),
      },
    });
  }

  const verifiedRecords = await getEntriesByPatient(patientId);
  const existingHandovers = await db.handoverRecords
    .where('patientId')
    .equals(patientId)
    .toArray();
  const latestExisting = existingHandovers.sort((a, b) =>
    compareHLC(b.hlcTimestamp, a.hlcTimestamp)
  )[0];

  const hlcTimestamp = nextHLCTimestamp();
  const sameEncounterExisting = existingHandovers.find(
    (h) => h.encounterId === profile.encounterId
  );
  const matchingExisting = sameEncounterExisting || latestExisting;
  const handoverId = matchingExisting
    ? matchingExisting.handoverId
    : `HND-${patientId}-${Date.now().toString(36).toUpperCase()}`;

  const allEntriesReconciled =
    verifiedRecords.length > 0 && verifiedRecords.every((r) => Boolean(r.edReconciled ?? r.isReconciled));
  const isAlreadyReconciled = Boolean(
    matchingExisting?.edReconciled && (verifiedRecords.length === 0 || allEntriesReconciled)
  );

  const status: UnifiedClinicalHandoverRecord['status'] = matchingExisting?.doctorAcknowledged
    ? 'ACKNOWLEDGED'
    : isAlreadyReconciled
    ? 'RECONCILED'
    : options.submit
    ? 'SUBMITTED'
    : matchingExisting?.status === 'SUBMITTED'
    ? 'SUBMITTED'
    : 'DRAFT';

  const narrativeParts = [
    profile.clinicalAssessment.paramedicAssessmentNotes.trim(),
    ...sortRecordsByHLC(verifiedRecords, 'asc').map(
      (r) => `[${new Date(r.administeredAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}] ${r.rawText}`
    ),
  ].filter(Boolean);

  const fhirBundle = buildUnifiedClinicalFHIRBundle(profile, verifiedRecords, {
    handoverId,
    hlcTimestamp,
    status,
  });

  const unified: UnifiedClinicalHandoverRecord = {
    handoverId,
    patientId,
    encounterId: profile.encounterId,
    incidentId: profile.emergency.incidentId || buildIncidentId(patientId),
    shiftId: profile.shiftId,
    hlcTimestamp,
    createdAt: matchingExisting?.createdAt || nowIso,
    updatedAt: nowIso,
    submittedAt: options.submit ? nowIso : matchingExisting?.submittedAt,
    status,
    edReconciled: isAlreadyReconciled,
    reconciledAt: isAlreadyReconciled ? matchingExisting?.reconciledAt : undefined,
    reconciledBy: isAlreadyReconciled ? matchingExisting?.reconciledBy : undefined,
    doctorAcknowledged: Boolean(matchingExisting?.doctorAcknowledged),
    acknowledgedAt: matchingExisting?.acknowledgedAt,
    acknowledgedBy: matchingExisting?.acknowledgedBy,
    clinicalProfile: profile,
    verifiedRecords,
    provenanceSummary: computeProvenanceSummary(profile, verifiedRecords),
    paramedicNarrative: narrativeParts.join('\n'),
    clinicalSummaryText: buildClinicalHandoverSummaryText(profile, verifiedRecords),
    fhirBundle,
  };

  await db.handoverRecords.put(unified);

  if (options.submit && (options.broadcast ?? true)) {
    broadcastClinicalHandover(unified);
  }

  return unified;
}

export async function getAllHandoverRecords(): Promise<UnifiedClinicalHandoverRecord[]> {
  const db = getDB();
  const rows = await db.handoverRecords.toArray();
  return rows.sort((a, b) => compareHLC(b.hlcTimestamp, a.hlcTimestamp));
}

export async function getHandoverById(
  handoverId: string
): Promise<UnifiedClinicalHandoverRecord | undefined> {
  const db = getDB();
  return db.handoverRecords.get(handoverId);
}

export async function getLatestHandoverForPatient(
  patientId: string
): Promise<UnifiedClinicalHandoverRecord | undefined> {
  const db = getDB();
  const rows = await db.handoverRecords.where('patientId').equals(patientId).toArray();
  if (rows.length === 0) return undefined;
  return rows.sort((a, b) => compareHLC(b.hlcTimestamp, a.hlcTimestamp))[0];
}

export async function saveHandoverRecord(
  handover: UnifiedClinicalHandoverRecord
): Promise<UnifiedClinicalHandoverRecord> {
  const db = getDB();
  await db.handoverRecords.put(handover);
  return handover;
}

/**
 * Reconciles a clinical handover record in the ED and also reconciles all associated patient entries.
 */
export async function reconcileHandoverRecord(
  handoverId: string,
  reconciledBy: string = 'ED Physician · Trauma Bay 1'
): Promise<UnifiedClinicalHandoverRecord | null> {
  const db = getDB();
  const existing = await db.handoverRecords.get(handoverId);
  if (!existing) return null;

  const nowIso = new Date().toISOString();
  const entries = await getEntriesByPatient(existing.patientId);
  const reconciledEntries: ConfirmedRecord[] = [];
  for (const entry of entries) {
    const updated = await reconcileEntry(entry);
    if (updated) reconciledEntries.push(updated);
  }

  await db.patients.update(existing.patientId, {
    status: 'reconciled',
    updatedAt: nowIso,
  });

  const updatedHandover: UnifiedClinicalHandoverRecord = {
    ...existing,
    status: existing.doctorAcknowledged ? 'ACKNOWLEDGED' : 'RECONCILED',
    edReconciled: true,
    reconciledAt: existing.reconciledAt || nowIso,
    reconciledBy: existing.reconciledBy || reconciledBy,
    verifiedRecords: reconciledEntries.length > 0 ? reconciledEntries : existing.verifiedRecords,
    updatedAt: nowIso,
    hlcTimestamp: nextHLCTimestamp(),
  };

  updatedHandover.fhirBundle = buildUnifiedClinicalFHIRBundle(
    updatedHandover.clinicalProfile,
    updatedHandover.verifiedRecords,
    {
      handoverId: updatedHandover.handoverId,
      hlcTimestamp: updatedHandover.hlcTimestamp,
      status: updatedHandover.status,
    }
  );

  await db.handoverRecords.put(updatedHandover);
  await upsertHospitalAcceptedRecord(updatedHandover, updatedHandover.reconciledBy || reconciledBy);
  return updatedHandover;
}

/**
 * Permanently persists an ED-accepted & reconciled handover into the hospitalRecords store.
 * Separate from paramedic shift storage so closing/cleaning a paramedic shift never deletes ED records.
 */
export async function upsertHospitalAcceptedRecord(
  handover: UnifiedClinicalHandoverRecord,
  acceptedBy: string = 'ED Physician · Trauma Bay 1'
): Promise<HospitalAcceptedRecord> {
  const db = getDB();
  const existing = await db.hospitalRecords.get(handover.handoverId);
  const nowIso = new Date().toISOString();
  const p = handover.clinicalProfile;

  const permanentHandover: UnifiedClinicalHandoverRecord = {
    ...handover,
    status: handover.doctorAcknowledged ? 'ACKNOWLEDGED' : 'RECONCILED',
    edReconciled: true,
    reconciledAt: handover.reconciledAt || existing?.acceptedAt || nowIso,
    reconciledBy: handover.reconciledBy || existing?.acceptedBy || acceptedBy,
  };

  const record: HospitalAcceptedRecord = {
    handoverId: permanentHandover.handoverId,
    patientId: permanentHandover.patientId,
    encounterId: permanentHandover.encounterId,
    incidentId: permanentHandover.incidentId || p.emergency.incidentId || '',
    patientName: p.identification.fullName?.trim() || '',
    chiefComplaint: p.emergency.chiefComplaint?.trim() || '',
    unitId: p.paramedicDetails.ambulanceId?.trim() || DEFAULT_UNIT,
    acceptedAt: existing?.acceptedAt || permanentHandover.reconciledAt || nowIso,
    acceptedBy: existing?.acceptedBy || acceptedBy,
    hlcTimestamp: permanentHandover.hlcTimestamp || nextHLCTimestamp(),
    handover: permanentHandover,
  };

  await db.hospitalRecords.put(record);
  return record;
}

/**
 * Accepts & reconciles a handover in the ED (e.g., from scanned QR or incoming feed)
 * and permanently stores it in `hospitalRecords` inside an IndexedDB transaction.
 */
export async function acceptAndSaveHospitalRecord(
  handover: UnifiedClinicalHandoverRecord,
  acceptedBy: string = 'ED Physician · Trauma Bay 1'
): Promise<UnifiedClinicalHandoverRecord> {
  const db = getDB();
  return db.transaction(
    'rw',
    [
      db.hospitalRecords,
      db.handoverRecords,
      db.entries,
      db.patients,
      db.hospitalIncomingEncounters,
    ],
    async () => {
      const nowIso = new Date().toISOString();
      const reconciledEntries: ConfirmedRecord[] = [];
      for (const rec of handover.verifiedRecords) {
        const reconciledRec: ConfirmedRecord = {
          ...rec,
          patientId: handover.patientId,
          encounterId: handover.encounterId,
          edReconciled: true,
          isReconciled: true,
          reconciledAt: rec.reconciledAt || nowIso,
          syncStatus: 'SYNCED',
        };
        reconciledEntries.push(reconciledRec);
        if (reconciledRec.eventId) {
          const existingEntry = await db.entries.get(reconciledRec.eventId);
          if (existingEntry) {
            await db.entries.put({ ...existingEntry, ...reconciledRec });
          }
        }
      }

      const existingPat = await db.patients.get(handover.patientId);
      if (existingPat) {
        await db.patients.update(handover.patientId, {
          status: 'reconciled',
          updatedAt: nowIso,
        });
      }

      const updatedHandover: UnifiedClinicalHandoverRecord = {
        ...handover,
        status: handover.doctorAcknowledged ? 'ACKNOWLEDGED' : 'RECONCILED',
        edReconciled: true,
        reconciledAt: handover.reconciledAt || nowIso,
        reconciledBy: handover.reconciledBy || acceptedBy,
        verifiedRecords:
          reconciledEntries.length > 0 ? reconciledEntries : handover.verifiedRecords,
        updatedAt: nowIso,
        hlcTimestamp: nextHLCTimestamp(),
      };

      const existingLocalHandover = await db.handoverRecords.get(updatedHandover.handoverId);
      if (existingLocalHandover) {
        await db.handoverRecords.put(updatedHandover);
      }

      const saved = await upsertHospitalAcceptedRecord(updatedHandover, acceptedBy);

      const existingIncoming = await db.hospitalIncomingEncounters.get(
        updatedHandover.encounterId
      );
      if (existingIncoming) {
        await db.hospitalIncomingEncounters.put({
          ...existingIncoming,
          status: 'RECONCILED',
          fullRecordReceived: true,
          hospitalAccepted: true,
          reconciled: true,
          acceptedAt: existingIncoming.acceptedAt || nowIso,
          acceptedBy: existingIncoming.acceptedBy || acceptedBy,
          reconciledAt: nowIso,
          reconciledBy: acceptedBy,
          fullRecordHandover: saved.handover,
          updatedAt: nowIso,
          transferAudit: [
            ...existingIncoming.transferAudit,
            {
              channel: existingIncoming.receivedThrough,
              event: 'ED_ACCEPTED_AND_RECONCILED',
              at: nowIso,
              detail: `Accepted & reconciled by ${acceptedBy}`,
            },
          ],
        });
      }

      return saved.handover;
    }
  );
}

export async function getHospitalRecords(
  searchQuery: string = ''
): Promise<HospitalAcceptedRecord[]> {
  const db = getDB();
  const rows = await db.hospitalRecords.toArray();
  const sorted = rows.sort((a, b) => b.acceptedAt.localeCompare(a.acceptedAt));
  const q = searchQuery.trim().toLowerCase();
  if (!q) return sorted;
  return sorted.filter(
    (r) =>
      r.patientId.toLowerCase().includes(q) ||
      r.encounterId.toLowerCase().includes(q) ||
      r.incidentId.toLowerCase().includes(q) ||
      r.patientName.toLowerCase().includes(q) ||
      r.chiefComplaint.toLowerCase().includes(q) ||
      r.unitId.toLowerCase().includes(q)
  );
}

export async function getHospitalEncountersForPatient(
  patientId: string
): Promise<HospitalAcceptedRecord[]> {
  const db = getDB();
  const rows = await db.hospitalRecords.where('patientId').equals(patientId).toArray();
  return rows.sort((a, b) => b.acceptedAt.localeCompare(a.acceptedAt));
}

export async function getHospitalRecordById(
  handoverId: string
): Promise<HospitalAcceptedRecord | undefined> {
  const db = getDB();
  return db.hospitalRecords.get(handoverId);
}

/**
 * Ensures a handover record exists and is reconciled for a patient when an ED physician
 * clicks "Accept & Reconcile" on an incoming medication/telemetry alert.
 */
export async function ensureReconciledHandoverForPatient(
  patientId: string,
  reconciledBy: string = 'ED Physician · Trauma Bay 1'
): Promise<UnifiedClinicalHandoverRecord> {
  let latest = await getLatestHandoverForPatient(patientId);
  if (!latest) {
    latest = await generateUnifiedClinicalHandover(patientId, {
      submit: true,
      markVerified: true,
      broadcast: false,
    });
  }
  const reconciled = await reconcileHandoverRecord(latest.handoverId, reconciledBy);
  return reconciled || latest;
}

export async function acknowledgeHandoverByDoctor(
  handoverId: string,
  doctorName: string
): Promise<UnifiedClinicalHandoverRecord | null> {
  const db = getDB();
  const existing = await db.handoverRecords.get(handoverId);
  if (!existing) return null;

  const nowIso = new Date().toISOString();
  const updated: UnifiedClinicalHandoverRecord = {
    ...existing,
    status: 'ACKNOWLEDGED',
    doctorAcknowledged: true,
    acknowledgedAt: existing.acknowledgedAt || nowIso,
    acknowledgedBy: existing.acknowledgedBy || doctorName,
    updatedAt: nowIso,
    hlcTimestamp: nextHLCTimestamp(),
  };

  await db.handoverRecords.put(updated);
  const existingHospital = await db.hospitalRecords.get(updated.handoverId);
  if (existingHospital || updated.edReconciled) {
    await upsertHospitalAcceptedRecord(updated, existingHospital?.acceptedBy || doctorName);
  }
  return updated;
}

/**
 * Upserts a hospital incoming encounter strictly keyed by `encounterId`, merging
 * Radio alerts with subsequent Internet or QR full clinical records without creating duplicates.
 */
export async function upsertHospitalIncomingEncounter(params: {
  encounterId: string;
  patientId: string;
  patientRef?: string;
  receivedThrough: 'internet' | 'radio' | 'qr';
  priority?: RadioPriority;
  eta?: string;
  essentialVitals?: HospitalIncomingEncounter['essentialVitals'];
  status: HospitalIncomingEncounter['status'];
  fullRecordHandover?: UnifiedClinicalHandoverRecord;
  radioMessageId?: string;
  payloadIntegritySha256?: string;
  decryptionVerified?: boolean;
  decryptionError?: string;
  fullRecordStatus?: HospitalIncomingEncounter['fullRecordStatus'];
  alertStatus?: HospitalIncomingEncounter['alertStatus'];
  auditEvent: string;
  auditDetail?: string;
}): Promise<HospitalIncomingEncounter> {
  const db = getDB();
  return db.transaction('rw', db.hospitalIncomingEncounters, async () => {
    const existing = await db.hospitalIncomingEncounters.get(params.encounterId);
    const nowIso = new Date().toISOString();

    const channelsSet = new Set<'internet' | 'radio' | 'qr'>(existing?.channelsUsed ?? []);
    channelsSet.add(params.receivedThrough);

    const nextAudit = [
      ...(existing?.transferAudit ?? []),
      {
        channel: params.receivedThrough,
        event: params.auditEvent,
        at: nowIso,
        detail: params.auditDetail,
      },
    ];

    const resolvedFull = params.fullRecordHandover ?? existing?.fullRecordHandover;
    let nextStatus = params.status;
    if (existing?.status === 'RECONCILED') {
      nextStatus = 'RECONCILED';
    } else if (existing?.status === 'ACCEPTED' && !params.fullRecordHandover) {
      nextStatus = 'ACCEPTED';
    } else if (
      resolvedFull &&
      (nextStatus === 'ALERT_RECEIVED' || nextStatus === 'AWAITING_FULL_RECORD')
    ) {
      nextStatus = 'FULL_RECORD_RECEIVED';
    }

    const alertReceived =
      Boolean(existing?.alertReceived) ||
      params.receivedThrough === 'radio' ||
      (params.receivedThrough === 'internet' && params.status !== 'TRANSFER_FAILED');
    const fullRecordReceived = Boolean(resolvedFull);
    const hospitalAccepted =
      Boolean(existing?.hospitalAccepted) ||
      nextStatus === 'ACCEPTED' ||
      nextStatus === 'RECONCILED';
    const reconciled =
      Boolean(existing?.reconciled) || nextStatus === 'RECONCILED';

    const derivedAlertStatus: HospitalIncomingEncounter['alertStatus'] =
      params.alertStatus ||
      (existing?.alertAcknowledged || existing?.acknowledgedAt
        ? 'Acknowledged'
        : alertReceived
        ? 'Received'
        : params.status === 'TRANSFER_FAILED'
        ? 'Failed'
        : 'Pending');

    const derivedFullRecordStatus: HospitalIncomingEncounter['fullRecordStatus'] =
      params.fullRecordStatus ||
      (fullRecordReceived
        ? 'Received'
        : params.status === 'TRANSFER_FAILED'
        ? 'Failed'
        : 'Pending');

    const derivedHospitalAcceptanceStatus: HospitalIncomingEncounter['hospitalAcceptanceStatus'] =
      reconciled
        ? 'Reconciled'
        : hospitalAccepted
        ? 'Accepted'
        : fullRecordReceived
        ? 'Awaiting review'
        : 'Awaiting review';

    const merged: HospitalIncomingEncounter = {
      encounterId: params.encounterId,
      patientId: params.patientId || existing?.patientId || params.encounterId,
      patientRef: params.patientRef || existing?.patientRef || params.patientId,
      receivedThrough: params.fullRecordHandover
        ? params.receivedThrough
        : existing?.receivedThrough || params.receivedThrough,
      channelsUsed: Array.from(channelsSet),
      priority: params.priority || existing?.priority || 'URGENT',
      eta: params.eta || existing?.eta,
      essentialVitals: params.essentialVitals || existing?.essentialVitals,
      receivedAt: existing?.receivedAt || nowIso,
      updatedAt: nowIso,
      status: nextStatus,
      alertTransmitted:
        Boolean(existing?.alertTransmitted) ||
        params.receivedThrough === 'radio' ||
        params.receivedThrough === 'internet',
      alertReceived,
      alertAcknowledged: Boolean(existing?.alertAcknowledged || existing?.acknowledgedAt),
      fullRecordReceived,
      hospitalAccepted,
      reconciled,
      alertStatus: derivedAlertStatus,
      fullRecordStatus: derivedFullRecordStatus,
      hospitalAcceptanceStatus: derivedHospitalAcceptanceStatus,
      decryptionVerified:
        params.decryptionVerified ??
        (fullRecordReceived ? true : existing?.decryptionVerified),
      decryptionError: fullRecordReceived
        ? undefined
        : params.decryptionError ?? existing?.decryptionError,
      acknowledgedAt: existing?.acknowledgedAt,
      acknowledgedBy: existing?.acknowledgedBy,
      acceptedAt: existing?.acceptedAt,
      acceptedBy: existing?.acceptedBy,
      reconciledAt: existing?.reconciledAt,
      reconciledBy: existing?.reconciledBy,
      fullRecordHandover: resolvedFull,
      radioMessageId: params.radioMessageId || existing?.radioMessageId,
      payloadIntegritySha256:
        params.payloadIntegritySha256 || existing?.payloadIntegritySha256,
      transferAudit: nextAudit,
    };

    await db.hospitalIncomingEncounters.put(merged);
    return merged;
  });
}

export async function getHospitalIncomingEncounters(): Promise<HospitalIncomingEncounter[]> {
  const db = getDB();
  const rows = await db.hospitalIncomingEncounters.toArray();
  return rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function acknowledgeIncomingEncounterInED(
  encounterId: string,
  acknowledgedBy: string = 'ED Physician · Trauma Bay 1'
): Promise<HospitalIncomingEncounter | null> {
  const db = getDB();
  const existing = await db.hospitalIncomingEncounters.get(encounterId);
  if (!existing) return null;
  const nowIso = new Date().toISOString();
  const nextStatus: HospitalIncomingEncounter['status'] = existing.fullRecordHandover
    ? existing.status === 'RECONCILED'
      ? 'RECONCILED'
      : 'ACCEPTED'
    : 'AWAITING_FULL_RECORD';

  const updated: HospitalIncomingEncounter = {
    ...existing,
    status: nextStatus,
    alertAcknowledged: true,
    acknowledgedAt: existing.acknowledgedAt || nowIso,
    acknowledgedBy: existing.acknowledgedBy || acknowledgedBy,
    updatedAt: nowIso,
    transferAudit: [
      ...existing.transferAudit,
      {
        channel: existing.receivedThrough,
        event: 'ED_ACKNOWLEDGED',
        at: nowIso,
        detail: `Acknowledged by ${acknowledgedBy}`,
      },
    ],
  };
  await db.hospitalIncomingEncounters.put(updated);
  return updated;
}

export async function saveChannelState(state: HandoverChannelState): Promise<HandoverChannelState> {
  const db = getDB();
  await db.channelStates.put(state);
  return state;
}

export async function getChannelState(
  encounterId: string
): Promise<HandoverChannelState | undefined> {
  const db = getDB();
  return db.channelStates.get(encounterId);
}
