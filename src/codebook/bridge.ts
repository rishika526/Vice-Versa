// src/codebook/bridge.ts
import { ID_TO_DRUG } from "./dictionary";
import { lookupBrandWireId } from "./brandDb";

export type PriorityLevel = "URGENT" | "CRITICAL";

// Compact wire formats before AES-256-GCM
export type Tier1Wire = [
  version: 1,
  msgType: 0,
  meta: [
    patientKey: string, // e.g. "M04-P01"
    unitLabel: string, // e.g. "MEDIC-04 · ALS"
    priority: 1 | 2, // 1=URGENT, 2=CRITICAL
    givenAtSec: number | null, // null if omitted (never hallucinate)
    etaMin: null, // reserved for GPS later
  ],
  med: [
    drugId: number, // 0 = manual entry
    doseVal: number | null, // null if omitted
    unit: string, // "mg" | "mcg" | "ml" | "g" | "L/min" | "J" | ""
    route: string, // e.g. "IV Push"
    indication: string, // e.g. "Seizure"
    needsVerify: 0 | 1,
    safeName?: string, // ONLY sent when drugId === 0 (max 20 ASCII)
  ],
];

export type AllergyDeltaWire = [
  version: 1,
  msgType: 1,
  patientKey: string,
  seq: number,
  allergyNote: string, // concise ASCII, max 40 chars
];

export interface EdHandoverRecord {
  patientKey: string;
  respondingUnit: string;
  priority: PriorityLevel;
  receivedAt: string; // stamped locally on ED device
  givenAt: string; // blank "" if paramedic didn't log it
  estArrival: number | null; // null until GPS is added
  crewStatus: string; // "Verified Crew Entry" | "Needed Verification (...)"
  drugName: string;
  drugId: number;
  doseDisplay: string;
  routeDisplay: string;
  indicationDisplay: string; // renders as "For: Seizure" if non-empty
  allergyAlert: string | null; // populated in-place by delta packet
  appliedSeqs: number[];
}

export interface ConfirmEntryInput {
  unitId: string; // e.g. "MEDIC-04 · ALS"
  patientId: string; // e.g. "P01"
  priority: PriorityLevel;
  medName: string;
  doseVal?: number | null;
  unit?: string;
  route?: string;
  indication?: string;
  givenAtSec?: number | null; // pass undefined/null if paramedic didn't set
}

const OUTBOX_KEY = "f2r_last_wire_packet";
const RECORDS_KEY = "f2r_ed_records";
const memoryStorage = new Map<string, string>();

function storageGet(key: string): string | null {
  try {
    if (typeof localStorage !== "undefined") {
      return localStorage.getItem(key);
    }
  } catch {
    // ignore storage errors
  }
  return memoryStorage.get(key) ?? null;
}

function storageSet(key: string, value: string): void {
  memoryStorage.set(key, value);
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(key, value);
    }
  } catch {
    // ignore storage errors
  }
}

const b64Encode = (bytes: Uint8Array) =>
  btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
const b64Decode = (b64: string) =>
  Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

const DEV_FALLBACK_PASSPHRASE = "F2R-DEV-FLEET-AES256-KEY-V1";

async function getAesKey(): Promise<CryptoKey> {
  const hex = import.meta.env.VITE_DEV_AES_KEY as string | undefined;
  if (hex && /^[0-9a-fA-F]{64}$/.test(hex)) {
    const keyBytes = new Uint8Array(
      hex.match(/.{2}/g)!.map((byte) => parseInt(byte, 16)),
    );
    return globalThis.crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, [
      "encrypt",
      "decrypt",
    ]);
  }
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(DEV_FALLBACK_PASSPHRASE),
  );
  return globalThis.crypto.subtle.importKey("raw", digest, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

async function seal(payload: Tier1Wire | AllergyDeltaWire): Promise<string> {
  const key = await getAesKey();
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const plain = new TextEncoder().encode(JSON.stringify(payload));
  const cipher = new Uint8Array(
    await globalThis.crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain),
  );
  const packed = new Uint8Array(iv.length + cipher.length);
  packed.set(iv, 0);
  packed.set(cipher, iv.length);
  return b64Encode(packed);
}

async function openPacket(b64: string): Promise<Tier1Wire | AllergyDeltaWire> {
  const key = await getAesKey();
  const packed = b64Decode(b64);
  const iv = packed.slice(0, 12);
  const cipher = packed.slice(12);
  const plain = await globalThis.crypto.subtle.decrypt(
    { name: "AES-GCM", iv },
    key,
    cipher,
  );
  return JSON.parse(new TextDecoder().decode(plain));
}

const makePatientKey = (unitId: string, patientId: string) =>
  `${unitId.split(/\s/)[0]}-${patientId}`.trim();

const loadRecords = (): Record<string, EdHandoverRecord> =>
  JSON.parse(storageGet(RECORDS_KEY) || "{}");

// 1) SENDER: Call inside CONFIRM & LOG ENTRY
export async function sendTier1Packet(input: ConfirmEntryInput) {
  const brandId = await lookupBrandWireId(input.medName);
  const drugId = brandId ?? 0; // swap/prepend your in-memory NRCeS Map lookup here
  const hasDose = typeof input.doseVal === "number" && input.doseVal > 0;
  const needsVerify: 0 | 1 = drugId === 0 || !hasDose ? 1 : 0;

  const patientKey = makePatientKey(input.unitId, input.patientId);
  const safeName =
    drugId === 0
      ? input.medName.replace(/[^\x20-\x7E]/g, "").slice(0, 20)
      : undefined;

  const med: Tier1Wire[3] = safeName
    ? [
        drugId,
        hasDose ? input.doseVal! : null,
        input.unit?.trim() ?? "",
        input.route?.trim() ?? "",
        input.indication?.trim() ?? "",
        needsVerify,
        safeName,
      ]
    : [
        drugId,
        hasDose ? input.doseVal! : null,
        input.unit?.trim() ?? "",
        input.route?.trim() ?? "",
        input.indication?.trim() ?? "",
        needsVerify,
      ];

  const wire: Tier1Wire = [
    1,
    0,
    [
      patientKey,
      input.unitId.trim(),
      input.priority === "CRITICAL" ? 2 : 1,
      input.givenAtSec ?? null,
      null,
    ],
    med,
  ];

  const base64 = await seal(wire);
  storageSet(OUTBOX_KEY, base64);
  return {
    base64,
    bytes: base64.length,
    patientKey,
    needsVerify: Boolean(needsVerify),
  };
}

// 2) SENDER: Tiny standalone allergy patch (1–2 hrs later in transit)
export async function sendAllergyDelta(
  patientKey: string,
  allergyNote: string,
  seq = 1,
) {
  const cleanNote = allergyNote
    .replace(/[^\x20-\x7E]/g, "")
    .trim()
    .slice(0, 40);
  const wire: AllergyDeltaWire = [1, 1, patientKey, seq, cleanNote];
  const base64 = await seal(wire);
  storageSet(OUTBOX_KEY, base64);
  return { base64, bytes: base64.length };
}

// 3) RECEIVER: Decrypts Tier 1 OR merges Allergy Delta in-place on same record
export async function receiveAndSyncPacket(
  overrideB64?: string,
): Promise<EdHandoverRecord> {
  const b64 = overrideB64 ?? storageGet(OUTBOX_KEY);
  if (!b64) throw new Error("No packet available to decrypt.");

  const packet = await openPacket(b64);
  const records = loadRecords();
  const receivedAt = new Date().toLocaleTimeString("en-GB", { hour12: false });

  if (packet[1] === 0) {
    const [
      ,
      ,
      [patientKey, unitLabel, priority, givenAtSec, etaMin],
      [drugId, doseVal, unit, route, indication, needsVerify, safeName],
    ] = packet;
    const reasons: string[] = [];
    if (drugId === 0) reasons.push("Manual drug ID 0");
    if (!doseVal) reasons.push("Dose missing");

    // Preserve any allergy delta that arrived out-of-order first
    const prev = records[patientKey];
    const allergyAlert = prev?.allergyAlert ?? null;
    if (allergyAlert) reasons.push("Allergy");

    const record: EdHandoverRecord = {
      patientKey,
      respondingUnit: unitLabel,
      priority: priority === 2 || allergyAlert ? "CRITICAL" : "URGENT",
      receivedAt,
      givenAt: givenAtSec
        ? new Date(givenAtSec * 1000).toLocaleTimeString("en-GB", {
            hour12: false,
          })
        : "",
      estArrival: etaMin,
      crewStatus:
        needsVerify || allergyAlert
          ? `Needed Verification (${reasons.join(", ")})`
          : "Verified Crew Entry",
      drugName:
        drugId === 0
          ? `${safeName ?? "Unknown"} (MANUAL ENTRY)`
          : (ID_TO_DRUG.get(drugId)?.genericName ?? `NRCeS #${drugId}`),
      drugId,
      doseDisplay: doseVal ? `${doseVal} ${unit}`.trim() : "",
      routeDisplay: route,
      indicationDisplay: indication,
      allergyAlert,
      appliedSeqs: prev?.appliedSeqs
        ? [...new Set([0, ...prev.appliedSeqs])]
        : [0],
    };

    records[patientKey] = record;
    storageSet(RECORDS_KEY, JSON.stringify(records));
    return record;
  }

  // Delta allergy patch: sync into SAME record without duplicating
  const [, , patientKey, seq, allergyNote] = packet;
  const existing = records[patientKey];

  if (!existing) {
    // Out-of-order fallback: hold alert under same patientKey until Tier 1 lands
    const provisional: EdHandoverRecord = {
      patientKey,
      respondingUnit: patientKey.split("-")[0],
      priority: "CRITICAL",
      receivedAt,
      givenAt: "",
      estArrival: null,
      crewStatus: "Needed Verification (Allergy)",
      drugName: "Awaiting Tier 1 handover",
      drugId: 0,
      doseDisplay: "",
      routeDisplay: "",
      indicationDisplay: "",
      allergyAlert: allergyNote,
      appliedSeqs: [seq],
    };
    records[patientKey] = provisional;
    storageSet(RECORDS_KEY, JSON.stringify(records));
    return provisional;
  }

  if (existing.appliedSeqs.includes(seq)) return existing; // idempotent dedupe

  existing.allergyAlert = allergyNote;
  existing.priority = "CRITICAL";
  existing.crewStatus = `Needed Verification (Allergy)`;
  existing.receivedAt = receivedAt;
  existing.appliedSeqs.push(seq);
  records[patientKey] = existing;
  storageSet(RECORDS_KEY, JSON.stringify(records));
  return existing;
}

/** Read-only helper for UI ciphertext inspection without altering encryption logic. */
export function peekOutboxPacket(): string | null {
  try {
    return storageGet(OUTBOX_KEY);
  } catch {
    return null;
  }
}

/** Read-only helper for UI display of decrypted Tier 1 ED records. */
export function loadEdTier1Records(): EdHandoverRecord[] {
  try {
    return Object.values(loadRecords());
  } catch {
    return [];
  }
}
