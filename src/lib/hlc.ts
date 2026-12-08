import type { ConfirmedRecord } from './types';

export interface ParsedHLC {
  physicalTime: number;
  counter: number;
  deviceId: string;
}

const DEFAULT_DEVICE_ID = 'MEDIC-04';

/**
 * Formats an HLC tuple into canonical sortable string: `physicalTime:logicalCounter:deviceId`.
 */
export function formatHLC(physicalTime: number, counter: number, deviceId: string = DEFAULT_DEVICE_ID): string {
  const pt = Math.max(0, Math.floor(physicalTime));
  const cnt = Math.max(0, Math.floor(counter));
  const dev = (deviceId || DEFAULT_DEVICE_ID).trim();
  return `${String(pt).padStart(13, '0')}:${String(cnt).padStart(4, '0')}:${dev}`;
}

/**
 * Parses `physicalTime:logicalCounter:deviceId` safely.
 */
export function parseHLC(hlcTimestamp?: string | null): ParsedHLC | null {
  if (!hlcTimestamp || typeof hlcTimestamp !== 'string') return null;
  const parts = hlcTimestamp.split(':');
  if (parts.length < 3) return null;

  const physicalTime = Number(parts[0]);
  const counter = Number(parts[1]);
  const deviceId = parts.slice(2).join(':') || DEFAULT_DEVICE_ID;

  if (!Number.isFinite(physicalTime) || !Number.isFinite(counter)) return null;
  return { physicalTime, counter, deviceId };
}

/**
 * Compares two HLC timestamps strictly:
 * 1. Physical time (numeric)
 * 2. Logical counter (numeric)
 * 3. Device ID (lexicographic tie-breaker)
 */
export function compareHLC(a?: string | null, b?: string | null): number {
  const pa = parseHLC(a);
  const pb = parseHLC(b);

  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;

  if (pa.physicalTime !== pb.physicalTime) {
    return pa.physicalTime - pb.physicalTime;
  }
  if (pa.counter !== pb.counter) {
    return pa.counter - pb.counter;
  }
  return pa.deviceId.localeCompare(pb.deviceId);
}

/**
 * Compares two clinical records strictly by HLC timestamp (with timestamp fallback only if HLC is missing).
 */
export function compareRecordsByHLC(
  a: Pick<ConfirmedRecord, 'hlcTimestamp' | 'timestamp' | 'id'>,
  b: Pick<ConfirmedRecord, 'hlcTimestamp' | 'timestamp' | 'id'>
): number {
  if (a.hlcTimestamp && b.hlcTimestamp) {
    const cmp = compareHLC(a.hlcTimestamp, b.hlcTimestamp);
    if (cmp !== 0) return cmp;
  } else if (a.hlcTimestamp && !b.hlcTimestamp) {
    return 1;
  } else if (!a.hlcTimestamp && b.hlcTimestamp) {
    return -1;
  }

  if (a.timestamp !== b.timestamp) {
    return a.timestamp - b.timestamp;
  }
  return a.id.localeCompare(b.id);
}

/**
 * Sorts records strictly by HLC timestamp. Defaults to descending (newest first) for display feeds.
 */
export function sortRecordsByHLC<T extends Pick<ConfirmedRecord, 'hlcTimestamp' | 'timestamp' | 'id'>>(
  records: T[],
  direction: 'asc' | 'desc' = 'desc'
): T[] {
  const sorted = [...records].sort((a, b) => compareRecordsByHLC(a, b));
  return direction === 'desc' ? sorted.reverse() : sorted;
}

/**
 * Stateful Hybrid Logical Clock (HLC) instance guaranteeing monotonic causal ordering
 * across clock regressions and same-millisecond bursts.
 */
export class HybridLogicalClock {
  private lastPhysicalTime = 0;
  private logicalCounter = 0;
  private readonly deviceId: string;

  constructor(deviceId: string = DEFAULT_DEVICE_ID) {
    this.deviceId = deviceId;
  }

  /**
   * Generates the next strictly monotonic HLC timestamp for a local event.
   */
  tick(wallTimeMs: number = Date.now()): string {
    const physicalNow = Math.max(0, Math.floor(wallTimeMs));
    if (physicalNow > this.lastPhysicalTime) {
      this.lastPhysicalTime = physicalNow;
      this.logicalCounter = 1;
    } else {
      this.logicalCounter += 1;
    }
    return formatHLC(this.lastPhysicalTime, this.logicalCounter, this.deviceId);
  }

  /**
   * Merges an incoming remote HLC timestamp and returns the next local causal timestamp.
   */
  receive(remoteHlcTimestamp: string, wallTimeMs: number = Date.now()): string {
    const remote = parseHLC(remoteHlcTimestamp);
    if (!remote) {
      return this.tick(wallTimeMs);
    }

    const physicalNow = Math.max(0, Math.floor(wallTimeMs));
    const maxPt = Math.max(this.lastPhysicalTime, remote.physicalTime, physicalNow);

    if (maxPt === this.lastPhysicalTime && maxPt === remote.physicalTime) {
      this.logicalCounter = Math.max(this.logicalCounter, remote.counter) + 1;
    } else if (maxPt === this.lastPhysicalTime) {
      this.logicalCounter += 1;
    } else if (maxPt === remote.physicalTime) {
      this.lastPhysicalTime = maxPt;
      this.logicalCounter = remote.counter + 1;
    } else {
      this.lastPhysicalTime = maxPt;
      this.logicalCounter = 1;
    }

    return formatHLC(this.lastPhysicalTime, this.logicalCounter, this.deviceId);
  }

  /**
   * Advances internal clock state past a persisted HLC timestamp without decrementing.
   */
  observe(storedHlcTimestamp?: string | null): void {
    const parsed = parseHLC(storedHlcTimestamp);
    if (!parsed) return;

    if (parsed.physicalTime > this.lastPhysicalTime) {
      this.lastPhysicalTime = parsed.physicalTime;
      this.logicalCounter = parsed.counter;
    } else if (parsed.physicalTime === this.lastPhysicalTime) {
      this.logicalCounter = Math.max(this.logicalCounter, parsed.counter);
    }
  }

  getState(): { physicalTime: number; counter: number; deviceId: string } {
    return {
      physicalTime: this.lastPhysicalTime,
      counter: this.logicalCounter,
      deviceId: this.deviceId,
    };
  }

  reset(): void {
    this.lastPhysicalTime = 0;
    this.logicalCounter = 0;
  }
}

export const deviceClock = new HybridLogicalClock(DEFAULT_DEVICE_ID);

/**
 * Generates the next monotonic HLC timestamp on the device clock.
 */
export function nextHLCTimestamp(wallTimeMs: number = Date.now()): string {
  return deviceClock.tick(wallTimeMs);
}

/**
 * Syncs the device clock from persisted IndexedDB records so refreshes never regress HLC order.
 */
export function syncDeviceClockFromRecords(records: Array<Pick<ConfirmedRecord, 'hlcTimestamp'>>): void {
  for (const rec of records) {
    deviceClock.observe(rec.hlcTimestamp);
  }
}

/**
 * Synchronous deterministic 64-bit dual FNV-1a hash fallback for deterministic event IDs.
 */
function deterministicHexHashSync(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const part1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const part2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `${part1}${part2}`;
}

export interface DeterministicEventPayload {
  hlcTimestamp: string;
  patientId: string;
  intervention: string;
  dose?: number;
  unit?: string;
  route?: string;
  reason?: string;
  administeredAt: string;
  rawText: string;
}

/**
 * Computes a deterministic, unique `eventId` from canonical clinical event fields + HLC timestamp.
 * Same inputs + HLC stamp always yield the exact same `eventId`, enabling idempotent deduplication.
 */
export async function computeDeterministicEventId(payload: DeterministicEventPayload): Promise<string> {
  const canonical = JSON.stringify({
    hlcTimestamp: payload.hlcTimestamp,
    patientId: payload.patientId,
    intervention: payload.intervention,
    dose: payload.dose ?? 0,
    unit: payload.unit ?? 'N/A',
    route: payload.route ?? 'N/A',
    reason: payload.reason ?? '',
    administeredAt: payload.administeredAt,
    rawText: payload.rawText,
  });

  if (typeof crypto !== 'undefined' && crypto.subtle) {
    try {
      const data = new TextEncoder().encode(canonical);
      const digest = await crypto.subtle.digest('SHA-256', data);
      const hex = Array.from(new Uint8Array(digest))
        .slice(0, 10)
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      return `evt-${hex}`;
    } catch {
      // Fallback below
    }
  }

  return `evt-${deterministicHexHashSync(canonical)}`;
}

/**
 * Synchronous deterministic eventId builder (useful for immediate mock/sync paths).
 */
export function computeDeterministicEventIdSync(payload: DeterministicEventPayload): string {
  const canonical = JSON.stringify({
    hlcTimestamp: payload.hlcTimestamp,
    patientId: payload.patientId,
    intervention: payload.intervention,
    dose: payload.dose ?? 0,
    unit: payload.unit ?? 'N/A',
    route: payload.route ?? 'N/A',
    reason: payload.reason ?? '',
    administeredAt: payload.administeredAt,
    rawText: payload.rawText,
  });
  return `evt-${deterministicHexHashSync(canonical)}`;
}
