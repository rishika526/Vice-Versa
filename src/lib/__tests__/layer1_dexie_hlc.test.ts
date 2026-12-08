import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach } from 'vitest';
import {
  clearAllRecords,
  clearPatientRecords,
  createPatient,
  ensureDefaultPatient,
  getActivePatientId,
  getAllPatients,
  getAllRecords,
  getEntriesByPatient,
  getPatientEntryCounts,
  reconcileEntry,
  resetDatabaseInstanceForTests,
  saveRecord,
  setActivePatientId,
} from '../db';
import {
  HybridLogicalClock,
  compareHLC,
  computeDeterministicEventId,
  sortRecordsByHLC,
} from '../hlc';
import { buildFHIRMedicationAdministration } from '../fhir';
import type { ConfirmedRecord } from '../types';

describe('Layer 1: Dexie Persistence, HLC Ordering & Multi-Patient Support', () => {
  beforeEach(async () => {
    await resetDatabaseInstanceForTests();
    await ensureDefaultPatient();
    await clearAllRecords();
  });

  it('Enforces strictly monotonic HLC timestamps across clock regressions and bursts', () => {
    const clock = new HybridLogicalClock('MEDIC-04');

    const hlc1 = clock.tick(1796740000000);
    const hlc2 = clock.tick(1796740000000); // same millisecond
    const hlc3 = clock.tick(1796739990000); // clock moved backward 10 seconds

    expect(hlc1).toBe('1796740000000:0001:MEDIC-04');
    expect(hlc2).toBe('1796740000000:0002:MEDIC-04');
    expect(hlc3).toBe('1796740000000:0003:MEDIC-04');

    expect(compareHLC(hlc1, hlc2)).toBeLessThan(0);
    expect(compareHLC(hlc2, hlc3)).toBeLessThan(0);

    // Remote HLC ahead of local clock pulls local physical clock forward safely
    const hlc4 = clock.receive('1796740005000:0007:MEDIC-09', 1796740001000);
    expect(hlc4).toBe('1796740005000:0008:MEDIC-04');
    expect(compareHLC(hlc3, hlc4)).toBeLessThan(0);
  });

  it('Computes deterministic unique eventId and embeds eventId + hlcTimestamp in FHIR output', async () => {
    const payload = {
      hlcTimestamp: '1796740000000:0001:MEDIC-04',
      patientId: 'PAT-001',
      intervention: 'Midazolam',
      dose: 2,
      unit: 'mg',
      route: 'IV push',
      reason: 'seizure',
      administeredAt: '2026-12-08T15:00:00.000Z',
      rawText: 'Gave 2 mg midazolam IV push for seizure',
    };

    const evtA = await computeDeterministicEventId(payload);
    const evtB = await computeDeterministicEventId(payload);
    expect(evtA).toBe(evtB);
    expect(evtA).toMatch(/^evt-/);

    const evtDifferentHlc = await computeDeterministicEventId({
      ...payload,
      hlcTimestamp: '1796740000000:0002:MEDIC-04',
    });
    expect(evtDifferentHlc).not.toBe(evtA);

    const fhir = buildFHIRMedicationAdministration({
      id: 'rec-fhir-1',
      eventId: evtA,
      hlcTimestamp: payload.hlcTimestamp,
      patientId: 'PAT-001',
      patientLabel: 'Patient 1',
      drug: 'Midazolam',
      dose: 2,
      unit: 'mg',
      route: 'IV push',
      reason: 'seizure',
      administeredAt: payload.administeredAt,
      capturedAt: payload.administeredAt,
      rawText: payload.rawText,
      previousHash: '0'.repeat(64),
      hash: 'abc',
      timestamp: 1796740000000,
      safetyWarnings: [],
      safetyAcknowledged: false,
    });

    expect(fhir.subject).toEqual({
      reference: 'Patient/PAT-001',
      display: 'Patient 1',
    });
    expect(fhir.identifier).toContainEqual({
      system: 'urn:f2r:hlc:timestamp',
      value: payload.hlcTimestamp,
    });
    expect(fhir.identifier).toContainEqual({
      system: 'urn:f2r:event:id',
      value: evtA,
    });
  });

  it('Deduplicates identical eventIds cleanly in Dexie and sorts strictly by hlcTimestamp', async () => {
    const recEarly: ConfirmedRecord = {
      id: 'rec-early',
      eventId: 'evt-hlc-001',
      hlcTimestamp: '1796740001000:0001:MEDIC-04',
      patientId: 'PAT-001',
      drug: 'Aspirin',
      dose: 324,
      unit: 'mg',
      route: 'oral',
      reason: 'chest pain',
      administeredAt: '2026-12-08T15:01:00.000Z',
      capturedAt: '2026-12-08T15:01:00.000Z',
      rawText: 'Aspirin 324mg oral',
      previousHash: '0'.repeat(64),
      hash: 'h1',
      // Deliberately inverted numeric timestamp to confirm HLC takes priority
      timestamp: 9999999999999,
      safetyWarnings: [],
      safetyAcknowledged: false,
      syncStatus: 'PENDING',
      edReconciled: false,
      isReconciled: false,
    };

    const recLaterSameMs: ConfirmedRecord = {
      id: 'rec-later',
      eventId: 'evt-hlc-002',
      hlcTimestamp: '1796740001000:0002:MEDIC-04',
      patientId: 'PAT-001',
      drug: 'CPR (Compressions)',
      dose: 1,
      unit: 'N/A',
      route: 'N/A',
      reason: 'cardiac arrest',
      isProcedure: true,
      procedureName: 'CPR (Compressions)',
      administeredAt: '2026-12-08T15:01:00.000Z',
      capturedAt: '2026-12-08T15:01:01.000Z',
      rawText: 'Started CPR',
      additionalDetails: '2-rescuer compressions started',
      previousHash: 'h1',
      hash: 'h2',
      timestamp: 1000,
      safetyWarnings: [],
      safetyAcknowledged: false,
      syncStatus: 'PENDING',
      edReconciled: false,
      isReconciled: false,
    };

    await saveRecord(recEarly, false);
    // Saving same eventId again should deduplicate cleanly
    await saveRecord({ ...recEarly, id: 'rec-early-dup-attempt' }, false);
    await saveRecord(recLaterSameMs, false);

    const all = await getAllRecords();
    expect(all).toHaveLength(2);
    // Ordered newest HLC first -> recLaterSameMs (counter 0002) comes before recEarly (counter 0001)
    expect(all[0].eventId).toBe('evt-hlc-002');
    expect(all[1].eventId).toBe('evt-hlc-001');

    const asc = sortRecordsByHLC(all, 'asc');
    expect(asc[0].eventId).toBe('evt-hlc-001');
    expect(asc[1].eventId).toBe('evt-hlc-002');
  });

  it('Supports multi-patient isolation and persists ED Accept & Reconcile state in IndexedDB', async () => {
    const patientsInitial = await getAllPatients();
    expect(patientsInitial).toHaveLength(1);
    expect(patientsInitial[0].id).toBe('PAT-001');

    await saveRecord(
      {
        id: 'rec-p1-1',
        eventId: 'evt-p1-1',
        hlcTimestamp: '1796740001000:0001:MEDIC-04',
        patientId: 'PAT-001',
        drug: 'Epinephrine',
        dose: 0.5,
        unit: 'mg',
        route: 'IM',
        reason: 'anaphylaxis',
        administeredAt: '2026-12-08T15:05:00.000Z',
        capturedAt: '2026-12-08T15:05:00.000Z',
        rawText: '0.5mg epi IM for Patient 1',
        previousHash: '0'.repeat(64),
        hash: 'hp1',
        timestamp: 1796740001000,
        safetyWarnings: [],
        safetyAcknowledged: false,
        syncStatus: 'PENDING',
        edReconciled: false,
      },
      false
    );

    const patient2 = await createPatient('Patient 2 (MVC Passenger)');
    expect(patient2.id).toBe('PAT-002');
    expect(await getActivePatientId()).toBe('PAT-002');

    await saveRecord(
      {
        id: 'rec-p2-1',
        eventId: 'evt-p2-1',
        hlcTimestamp: '1796740002000:0001:MEDIC-04',
        patientId: 'PAT-002',
        drug: 'Tourniquet',
        dose: 1,
        unit: 'N/A',
        route: 'N/A',
        reason: 'trauma / bleeding',
        isProcedure: true,
        procedureName: 'Tourniquet Application',
        administeredAt: '2026-12-08T15:06:00.000Z',
        capturedAt: '2026-12-08T15:06:00.000Z',
        rawText: 'Applied tourniquet to right leg',
        previousHash: '0'.repeat(64),
        hash: 'hp2',
        timestamp: 1796740002000,
        safetyWarnings: [],
        safetyAcknowledged: false,
        syncStatus: 'PENDING',
        edReconciled: false,
      },
      false
    );

    // Patient scoping & counts
    const p1Entries = await getEntriesByPatient('PAT-001');
    const p2Entries = await getEntriesByPatient('PAT-002');
    expect(p1Entries).toHaveLength(1);
    expect(p2Entries).toHaveLength(1);
    expect(p1Entries[0].drug).toBe('Epinephrine');
    expect(p2Entries[0].drug).toBe('Tourniquet');

    const counts = await getPatientEntryCounts();
    expect(counts['PAT-001']).toBe(1);
    expect(counts['PAT-002']).toBe(1);

    // Hospital ED reads all entries across patients in strict HLC order & reconciles PAT-001 entry
    const reconciled = await reconcileEntry('evt-p1-1');
    expect(reconciled?.edReconciled).toBe(true);
    expect(reconciled?.isReconciled).toBe(true);
    expect(reconciled?.syncStatus).toBe('SYNCED');

    const edAll = await getAllRecords();
    expect(edAll).toHaveLength(2);
    expect(edAll[0].eventId).toBe('evt-p2-1');
    expect(edAll[0].edReconciled).toBe(false);
    expect(edAll[1].eventId).toBe('evt-p1-1');
    expect(edAll[1].edReconciled).toBe(true);

    // Switching back to PAT-001 persists cleanly and clearing PAT-002 leaves PAT-001 untouched
    await setActivePatientId('PAT-001');
    expect(await getActivePatientId()).toBe('PAT-001');
    await clearPatientRecords('PAT-002');
    expect(await getEntriesByPatient('PAT-002')).toHaveLength(0);
    expect(await getEntriesByPatient('PAT-001')).toHaveLength(1);
    expect((await getEntriesByPatient('PAT-001'))[0].edReconciled).toBe(true);
  });
});
