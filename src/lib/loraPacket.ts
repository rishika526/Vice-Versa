import { deflateRaw, inflateRaw } from 'pako';

export const MAX_PACKET_BYTES = 99;
export const CODEBOOK_VHF_MAX_BYTES = 82;
export const MAX_CHUNKS = 20;

/**
 * Deterministic 2-char base36 packet ID derived from a short CRC-16 hash of the payload.
 * Retransmitting the same ciphertext reuses the exact same msgId so receivers can fill
 * ONLY missing chunks without discarding already-received frames.
 */
export function deterministicMsgId(payload: string): string {
  const crcHex = crc16CcittFalse(payload);
  const num = parseInt(crcHex, 16) % 1296; // 36^2 = 1296
  return num.toString(36).toUpperCase().padStart(2, '0');
}

/**
 * Heuristic check to recognize a reassembled AES-256-GCM Base64 Codebook packet.
 */
export function looksLikeCodebookCiphertext(text: string): boolean {
  const cleaned = text.trim();
  if (cleaned.length < 44 || /\s/.test(cleaned)) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) return false;
  if (cleaned.length % 4 !== 0) return false;
  try {
    const bin = atob(cleaned);
    // AES-GCM minimum: 12B IV + 16B tag = 28B (+ payload)
    return bin.length >= 28;
  } catch {
    return false;
  }
}

/**
 * Splits an encrypted Base64 Codebook packet directly into ggwave-friendly
 * `L1|C|<seq>|<msgId>|<part>/<total>|<slice>|<crc16>` frames (~65–82 chars each).
 * Uses a deterministic msgId derived from the ciphertext hash for retry resilience.
 */
export function encodeCodebookVhfPackets(
  base64Ciphertext: string,
  startSeq = 1,
  maxFrameBytes = CODEBOOK_VHF_MAX_BYTES
): { packets: string[]; nextSeq: number; msgId: string; mode: 'chunked' } {
  const clean = base64Ciphertext.replace(/\s+/g, '').trim();
  if (!clean) {
    throw new Error('Encrypted Codebook payload is empty.');
  }

  const msgId = deterministicMsgId(clean);
  const chars = Array.from(clean);
  const slices: string[] = [];

  let idx = 0;
  while (idx < chars.length && slices.length < MAX_CHUNKS) {
    // Fixed worst-case header length (3-digit seq, 2-digit total) guarantees IDENTICAL
    // slice boundaries across retries regardless of seq number!
    const overheadSample = signFrame(`L1|C|999|${msgId}|${MAX_CHUNKS}/${MAX_CHUNKS}|`);
    const maxSliceBytes = Math.max(24, maxFrameBytes - utf8ByteLength(overheadSample));
    const slice = chars.slice(idx, idx + maxSliceBytes).join('');
    slices.push(slice);
    idx += slice.length;
  }

  if (idx < chars.length) {
    throw new Error(`Codebook payload too large for ${MAX_CHUNKS} VHF frames.`);
  }

  const total = slices.length;
  const packets = slices.map((slice, i) => {
    const seq = startSeq + i;
    const wire = signFrame(`L1|C|${seq}|${msgId}|${i + 1}/${total}|${slice}`);
    if (utf8ByteLength(wire) > MAX_PACKET_BYTES) {
      throw new Error(`Codebook chunk ${i + 1} exceeded ${MAX_PACKET_BYTES} bytes`);
    }
    return wire;
  });

  return { packets, nextSeq: startSeq + total, msgId, mode: 'chunked' };
}

/**
 * Shared EMS / prehospital clinical dictionary for pako deflateRaw compression.
 * Keeps typical trauma/medication notes <= 99 bytes in a single acoustic burst.
 */
export const MED_TEXT_ZLIB_DICT = new TextEncoder().encode(
  [
    'patient ',
    'Paramedic ',
    'midazolam ',
    'epinephrine ',
    'adrenaline ',
    'paracetamol ',
    'aspirin ',
    'oxygen ',
    'morphine ',
    'fentanyl ',
    'ondansetron ',
    'salbutamol ',
    'tourniquet ',
    'compression ',
    'compressions ',
    'anaphylaxis ',
    'seizure ',
    'chest pain ',
    'shortness of breath ',
    'cardiac arrest ',
    'IV push ',
    'IM ',
    'IO ',
    'oral ',
    'sublingual ',
    'nebulised ',
    'non-rebreather ',
    'SpO2 ',
    'BP ',
    'HR ',
    'RR ',
    'GCS ',
    'mg ',
    'mcg ',
    'ml ',
    'L/min ',
    'just now ',
    'minutes ago ',
    'Trauma Bay ',
    'CPR ',
    'AED ',
  ].join('')
);

export interface SimLoraTelemetry {
  seq: number;
  tempC: number;
  humPct: number;
  batPct: number;
  lat: number;
  lon: number;
  rssiDbm: number;
  snrDb: number;
  timestamp: number;
}

export type DecodedPacket =
  | {
      kind: 'telemetry';
      seq: number;
      telemetry: SimLoraTelemetry;
      rawWire: string;
    }
  | {
      kind: 'note';
      seq: number;
      text: string;
      compressed: boolean;
      rawWire: string;
    }
  | {
      kind: 'chunk';
      seq: number;
      msgId: string;
      part: number;
      total: number;
      slice: string;
      rawWire: string;
    };

export interface PacketLogEntry {
  id: string;
  timestamp: number;
  status: 'VALID' | 'CORRUPTED' | 'LOST';
  seq: number | null;
  detail: string;
  rawWire: string;
}

export function crc16CcittFalse(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let crc = 0xffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i] << 8;
    for (let bit = 0; bit < 8; bit++) {
      if (crc & 0x8000) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(b64u: string): Uint8Array {
  const padLen = (4 - (b64u.length % 4)) % 4;
  const b64 = b64u.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function signFrame(bodyWithoutTrailingPipe: string): string {
  const crc = crc16CcittFalse(bodyWithoutTrailingPipe);
  return `${bodyWithoutTrailingPipe}|${crc}`;
}

export function utf8ByteLength(str: string): number {
  return new TextEncoder().encode(str).length;
}

/**
 * Generates deterministic-looking realistic Simulated LoRa ambulance telemetry.
 */
export function generateSimLoraTelemetry(seq: number): SimLoraTelemetry {
  const phase = seq * 0.65;
  return {
    seq,
    tempC: Number((24.2 + Math.sin(phase) * 1.4).toFixed(1)),
    humPct: Number((52 + Math.cos(phase * 0.7) * 6).toFixed(0)),
    batPct: Math.max(15, Math.round(96 - (seq % 40) * 0.5)),
    lat: Number((12.9716 + Math.sin(phase * 0.25) * 0.0022).toFixed(4)),
    lon: Number((77.5946 + Math.cos(phase * 0.25) * 0.0022).toFixed(4)),
    rssiDbm: Math.round(-78 + Math.sin(phase * 1.2) * 9),
    snrDb: Number((8.5 + Math.cos(phase * 0.9) * 2.5).toFixed(1)),
    timestamp: Date.now(),
  };
}

export function encodeTelemetryPacket(t: SimLoraTelemetry): string {
  const body = `L1|T|${t.seq}|${t.tempC.toFixed(1)}|${Math.round(t.humPct)}|${Math.round(t.batPct)}|${t.lat.toFixed(4)},${t.lon.toFixed(4)}|${Math.round(t.rssiDbm)}|${t.snrDb.toFixed(1)}`;
  const wire = signFrame(body);
  if (utf8ByteLength(wire) > MAX_PACKET_BYTES) {
    throw new Error(`Telemetry wire frame exceeded ${MAX_PACKET_BYTES} bytes (${utf8ByteLength(wire)})`);
  }
  return wire;
}

function sanitizeInlineNoteText(text: string): string {
  return text.replace(/\|/g, '/').replace(/\s+/g, ' ').trim();
}

/**
 * Encodes a paramedic clinical note into <= 99-byte L1 wire frame(s):
 * - L1|M|<seq>|<text>|<crc16> if <= 99 bytes
 * - L1|Z|<seq>|<b64u>|<crc16> (pako.deflateRaw + MED_TEXT_ZLIB_DICT) if <= 99 bytes
 * - L1|C|<seq>|<msgId>|<part>/<total>|<slice>|<crc16> multi-chunk fallback (<= 20 chunks)
 */
export function encodeParamedicNotePackets(
  rawText: string,
  startSeq: number
): { packets: string[]; nextSeq: number; mode: 'plain' | 'compressed' | 'chunked' } {
  const clean = sanitizeInlineNoteText(rawText);
  if (!clean) {
    throw new Error('Note is empty');
  }

  const plainWire = signFrame(`L1|M|${startSeq}|${clean}`);
  if (utf8ByteLength(plainWire) <= MAX_PACKET_BYTES) {
    return { packets: [plainWire], nextSeq: startSeq + 1, mode: 'plain' };
  }

  const compressedBytes = deflateRaw(new TextEncoder().encode(clean), {
    level: 9,
    dictionary: MED_TEXT_ZLIB_DICT,
  });
  const b64u = toBase64Url(compressedBytes);
  const compWire = signFrame(`L1|Z|${startSeq}|${b64u}`);
  if (utf8ByteLength(compWire) <= MAX_PACKET_BYTES) {
    return { packets: [compWire], nextSeq: startSeq + 1, mode: 'compressed' };
  }

  const msgId = deterministicMsgId(clean);
  const chars = Array.from(clean);
  const slices: string[] = [];

  // Build chunks safely <= MAX_PACKET_BYTES even with multi-byte UTF-8 chars and up to 2-digit part/total
  let idx = 0;
  while (idx < chars.length && slices.length < MAX_CHUNKS) {
    let end = idx;
    const overheadSample = signFrame(`L1|C|999|${msgId}|${MAX_CHUNKS}/${MAX_CHUNKS}|`);
    const maxSliceBytes = MAX_PACKET_BYTES - utf8ByteLength(overheadSample);

    let slice = '';
    while (end < chars.length) {
      const candidate = slice + chars[end];
      if (utf8ByteLength(candidate) > maxSliceBytes) break;
      slice = candidate;
      end++;
    }
    if (!slice) {
      slice = chars[end];
      end++;
    }
    slices.push(slice);
    idx = end;
  }

  const total = slices.length;
  const packets = slices.map((slice, i) => {
    const seq = startSeq + i;
    const wire = signFrame(`L1|C|${seq}|${msgId}|${i + 1}/${total}|${slice}`);
    if (utf8ByteLength(wire) > MAX_PACKET_BYTES) {
      throw new Error(`Chunk ${i + 1} exceeded ${MAX_PACKET_BYTES} bytes`);
    }
    return wire;
  });

  return { packets, nextSeq: startSeq + total, mode: 'chunked' };
}

export function corruptWireFrameCrc(wire: string): string {
  const lastPipe = wire.lastIndexOf('|');
  if (lastPipe === -1) return `${wire}BAD`;
  const crc = wire.slice(lastPipe + 1);
  const flipped = crc === 'FFFF' ? '0000' : 'FFFF';
  return `${wire.slice(0, lastPipe + 1)}${flipped}`;
}

export function decodeWireFrame(rawWire: string): DecodedPacket {
  const trimmed = rawWire.trim();
  const lastPipe = trimmed.lastIndexOf('|');
  if (lastPipe <= 0) {
    throw new Error('Malformed packet: missing CRC delimiter');
  }
  const body = trimmed.slice(0, lastPipe);
  const receivedCrc = trimmed.slice(lastPipe + 1).toUpperCase();
  const expectedCrc = crc16CcittFalse(body);

  if (receivedCrc !== expectedCrc) {
    throw new Error(`CRC-16 mismatch (got ${receivedCrc}, expected ${expectedCrc})`);
  }

  const parts = body.split('|');
  if (parts[0] !== 'L1' || parts.length < 4) {
    throw new Error('Unsupported packet version or header');
  }

  const type = parts[1];
  const seq = Number(parts[2]);
  if (!Number.isFinite(seq) || seq < 0) {
    throw new Error('Invalid sequence number');
  }

  if (type === 'T') {
    if (parts.length !== 9) {
      throw new Error('Malformed telemetry packet');
    }
    const [latStr, lonStr] = parts[6].split(',');
    return {
      kind: 'telemetry',
      seq,
      rawWire: trimmed,
      telemetry: {
        seq,
        tempC: Number(parts[3]),
        humPct: Number(parts[4]),
        batPct: Number(parts[5]),
        lat: Number(latStr),
        lon: Number(lonStr),
        rssiDbm: Number(parts[7]),
        snrDb: Number(parts[8]),
        timestamp: Date.now(),
      },
    };
  }

  if (type === 'M') {
    return {
      kind: 'note',
      seq,
      text: parts.slice(3).join('|'),
      compressed: false,
      rawWire: trimmed,
    };
  }

  if (type === 'Z') {
    const rawBytes = fromBase64Url(parts[3]);
    const inflated = inflateRaw(rawBytes, { dictionary: MED_TEXT_ZLIB_DICT });
    const text = new TextDecoder('utf-8').decode(inflated);
    return {
      kind: 'note',
      seq,
      text,
      compressed: true,
      rawWire: trimmed,
    };
  }

  if (type === 'C') {
    if (parts.length < 6) {
      throw new Error('Malformed chunk packet');
    }
    const msgId = parts[3];
    const [partStr, totalStr] = parts[4].split('/');
    const part = Number(partStr);
    const total = Number(totalStr);
    if (!Number.isFinite(part) || !Number.isFinite(total) || part < 1 || part > total) {
      throw new Error('Invalid chunk index');
    }
    return {
      kind: 'chunk',
      seq,
      msgId,
      part,
      total,
      slice: parts.slice(5).join('|'),
      rawWire: trimmed,
    };
  }

  throw new Error(`Unknown packet type: ${type}`);
}

export interface PendingChunkGroup {
  msgId: string;
  total: number;
  receivedParts: number[];
  updatedAt: number;
}

export interface ChunkProgressEvent {
  msgId: string;
  part: number;
  total: number;
  receivedParts: number[];
  complete: boolean;
}

/**
 * Stateful RX accumulator for CRC verification, sequence gap detection, and multi-chunk reassembly.
 */
export class AcousticPacketReceiver {
  private lastSeq: number | null = null;
  private chunkBuffers = new Map<
    string,
    { total: number; parts: Map<number, string>; updatedAt: number }
  >();
  public validCount = 0;
  public corruptedCount = 0;
  public lostCount = 0;
  public packetLog: PacketLogEntry[] = [];

  public reset(): void {
    this.lastSeq = null;
    this.chunkBuffers.clear();
    this.validCount = 0;
    this.corruptedCount = 0;
    this.lostCount = 0;
    this.packetLog = [];
  }

  public getPendingChunks(): PendingChunkGroup[] {
    return Array.from(this.chunkBuffers.entries()).map(([msgId, entry]) => ({
      msgId,
      total: entry.total,
      receivedParts: Array.from(entry.parts.keys()).sort((a, b) => a - b),
      updatedAt: entry.updatedAt,
    }));
  }

  public ingestWire(rawWire: string): {
    status: 'VALID' | 'CORRUPTED';
    telemetry?: SimLoraTelemetry;
    completedNote?: { seq: number; text: string; compressed: boolean; msgId?: string; totalParts?: number };
    chunkProgress?: ChunkProgressEvent;
    lostDelta: number;
    error?: string;
  } {
    const now = Date.now();
    try {
      const decoded = decodeWireFrame(rawWire);
      this.validCount++;

      let lostDelta = 0;
      if (this.lastSeq !== null && decoded.seq > this.lastSeq + 1) {
        lostDelta = decoded.seq - this.lastSeq - 1;
        this.lostCount += lostDelta;
        this.packetLog.unshift({
          id: `lost-${now}-${decoded.seq}`,
          timestamp: now,
          status: 'LOST',
          seq: decoded.seq - 1,
          detail: `Sequence gap detected: missed ${lostDelta} packet(s) before #${decoded.seq}`,
          rawWire: '',
        });
      }
      if (this.lastSeq === null || decoded.seq > this.lastSeq) {
        this.lastSeq = decoded.seq;
      }

      if (decoded.kind === 'telemetry') {
        this.packetLog.unshift({
          id: `rx-${now}-${decoded.seq}`,
          timestamp: now,
          status: 'VALID',
          seq: decoded.seq,
          detail: `Sim LoRa #${decoded.seq}: ${decoded.telemetry.tempC}°C, Bat ${decoded.telemetry.batPct}%, RSSI ${decoded.telemetry.rssiDbm} dBm`,
          rawWire,
        });
        return { status: 'VALID', telemetry: decoded.telemetry, lostDelta };
      }

      if (decoded.kind === 'note') {
        this.packetLog.unshift({
          id: `rx-${now}-${decoded.seq}`,
          timestamp: now,
          status: 'VALID',
          seq: decoded.seq,
          detail: `Paramedic Note #${decoded.seq}${decoded.compressed ? ' (zlib)' : ''}: ${decoded.text}`,
          rawWire,
        });
        return {
          status: 'VALID',
          completedNote: {
            seq: decoded.seq,
            text: decoded.text,
            compressed: decoded.compressed,
          },
          lostDelta,
        };
      }

      // Multi-chunk reassembly (deterministic msgId lets retries fill only missed chunks)
      let entry = this.chunkBuffers.get(decoded.msgId);
      if (!entry || entry.total !== decoded.total) {
        entry = { total: decoded.total, parts: new Map(), updatedAt: now };
        this.chunkBuffers.set(decoded.msgId, entry);
      }
      entry.parts.set(decoded.part, decoded.slice);
      entry.updatedAt = now;

      const receivedParts = Array.from(entry.parts.keys()).sort((a, b) => a - b);
      const isComplete = entry.parts.size === entry.total;

      this.packetLog.unshift({
        id: `rx-${now}-${decoded.seq}`,
        timestamp: now,
        status: 'VALID',
        seq: decoded.seq,
        detail: `Chunk ${decoded.part}/${decoded.total} (${decoded.msgId}) #${decoded.seq}`,
        rawWire,
      });

      const chunkProgress: ChunkProgressEvent = {
        msgId: decoded.msgId,
        part: decoded.part,
        total: decoded.total,
        receivedParts,
        complete: isComplete,
      };

      if (isComplete) {
        const assembled: string[] = [];
        for (let p = 1; p <= entry.total; p++) {
          assembled.push(entry.parts.get(p) ?? '');
        }
        this.chunkBuffers.delete(decoded.msgId);
        return {
          status: 'VALID',
          completedNote: {
            seq: decoded.seq,
            text: assembled.join(''),
            compressed: false,
            msgId: decoded.msgId,
            totalParts: decoded.total,
          },
          chunkProgress,
          lostDelta,
        };
      }

      return { status: 'VALID', chunkProgress, lostDelta };
    } catch (err) {
      this.corruptedCount++;
      const message = err instanceof Error ? err.message : 'Corrupted packet';
      this.packetLog.unshift({
        id: `bad-${now}-${Math.random().toString(36).slice(2, 6)}`,
        timestamp: now,
        status: 'CORRUPTED',
        seq: null,
        detail: message,
        rawWire,
      });
      return { status: 'CORRUPTED', lostDelta: 0, error: message };
    }
  }
}
