import { describe, expect, it } from 'vitest';
import {
  GGWAVE_SAMPLE_RATE,
  GGWAVE_SAMPLES_PER_FRAME,
  convertTypedArray,
  encodeTextToPcm48k,
  getGGWaveModule,
  resamplePcmLinear,
} from '../acousticModem';
import {
  AcousticPacketReceiver,
  MAX_CHUNKS,
  MAX_PACKET_BYTES,
  corruptWireFrameCrc,
  encodeCodebookRadioPackets,
  encodeParamedicNotePackets,
  encodeTelemetryPacket,
  generateSimLoraTelemetry,
  utf8ByteLength,
} from '../loraPacket';
import { receiveAndSyncPacket, sendTier1Packet } from '../../codebook/bridge';
import { normalizeMedicalTranscript } from '../medicalTranscript';

async function decodePcm48kInWasm(pcm48k: Float32Array): Promise<string[]> {
  const mod = await getGGWaveModule();
  const params = mod.getDefaultParameters();
  params.sampleRateInp = GGWAVE_SAMPLE_RATE;
  params.sampleRateOut = GGWAVE_SAMPLE_RATE;
  params.sampleRate = GGWAVE_SAMPLE_RATE;
  params.samplesPerFrame = GGWAVE_SAMPLES_PER_FRAME;
  params.soundMarkerThreshold = 3;
  params.sampleFormatInp = mod.SampleFormat.GGWAVE_SAMPLE_FORMAT_F32;
  params.sampleFormatOut = mod.SampleFormat.GGWAVE_SAMPLE_FORMAT_F32;
  params.operatingMode = mod.GGWAVE_OPERATING_MODE_RX;

  const rxInstance = mod.init(params);
  expect(rxInstance).toBeGreaterThanOrEqual(0);

  const decoded: string[] = [];
  // Pad with 0.5s silence after waveform so end marker flushes cleanly
  const padded = new Float32Array(pcm48k.length + GGWAVE_SAMPLE_RATE);
  padded.set(pcm48k, 0);

  try {
    for (
      let offset = 0;
      offset + GGWAVE_SAMPLES_PER_FRAME <= padded.length;
      offset += GGWAVE_SAMPLES_PER_FRAME
    ) {
      const frame = padded.subarray(offset, offset + GGWAVE_SAMPLES_PER_FRAME);
      const int8Frame = convertTypedArray(frame, Int8Array);
      const out = mod.decode(rxInstance, int8Frame);
      if (out && out.length > 0) {
        const copy = new Uint8Array(out.length);
        copy.set(out);
        decoded.push(new TextDecoder('utf-8').decode(copy));
      }
    }
  } finally {
    mod.free(rxInstance);
  }
  return decoded;
}

describe('F2R Acoustic LoRa + ggwave 48 kHz WASM suite', () => {
  it('normalizes dotted clinical abbreviations with (?!\\w)', () => {
    const out = normalizeMedicalTranscript(
      'Gave 2 milligrams midazolam i.v. push, 0.5 mg epinephrine i.m., spo2 94%'
    );
    expect(out).toBe('Gave 2 mg midazolam IV push, 0.5 mg epinephrine IM, SpO2 94%');
  });

  it('round-trips Simulated LoRa telemetry through ggwave 48 kHz WASM', async () => {
    const sim = generateSimLoraTelemetry(1);
    const wire = encodeTelemetryPacket(sim);
    expect(utf8ByteLength(wire)).toBeLessThanOrEqual(MAX_PACKET_BYTES);
    expect(wire.startsWith('L1|T|1|')).toBe(true);

    const pcm = await encodeTextToPcm48k(wire, 'AUDIBLE_NORMAL', 55);
    expect(pcm.length).toBeGreaterThan(GGWAVE_SAMPLES_PER_FRAME);

    const decodedWires = await decodePcm48kInWasm(pcm);
    expect(decodedWires).toEqual([wire]);

    const rx = new AcousticPacketReceiver();
    const ingested = rx.ingestWire(decodedWires[0]);
    expect(ingested.status).toBe('VALID');
    expect(ingested.telemetry?.seq).toBe(1);
    expect(ingested.telemetry?.tempC).toBe(sim.tempC);
  });

  it('compresses trauma note <= 99 bytes (L1|Z|) and round-trips via ggwave WASM', async () => {
    const note =
      'Paramedic gave 2 mg midazolam IV push and 15 L/min oxygen via non-rebreather for active seizure';
    const enc = encodeParamedicNotePackets(note, 5);
    expect(enc.mode).toBe('compressed');
    expect(enc.packets.length).toBe(1);
    expect(utf8ByteLength(enc.packets[0])).toBeLessThanOrEqual(MAX_PACKET_BYTES);

    const pcm48k = await encodeTextToPcm48k(enc.packets[0], 'AUDIBLE_FAST', 60);
    // Simulate 44.1 kHz hardware audio resampling (48k -> 44.1k -> 48k)
    const pcm44k = resamplePcmLinear(pcm48k, 48000, 44100);
    const resampledBack48k = resamplePcmLinear(pcm44k, 44100, 48000);

    const decodedWires = await decodePcm48kInWasm(resampledBack48k);
    expect(decodedWires).toEqual([enc.packets[0]]);

    const rx = new AcousticPacketReceiver();
    const ingested = rx.ingestWire(decodedWires[0]);
    expect(ingested.status).toBe('VALID');
    expect(ingested.completedNote?.text).toBe(note);
    expect(ingested.completedNote?.compressed).toBe(true);
  });

  it('splits oversized notes into <= 99 B chunks (<= 20) and reassembles cleanly', () => {
    const longNote =
      'High-speed MVC trauma patient with suspected pelvic fracture, applied pelvic binder, started 2 large-bore IV lines, gave 1 g tranexamic acid IV over 10 minutes, SpO2 96% on 15 L/min oxygen, BP 98/64, HR 118, GCS 14, ETA 6 minutes to Trauma Bay 1.';
    const enc = encodeParamedicNotePackets(longNote, 10);
    expect(enc.mode).toBe('chunked');
    expect(enc.packets.length).toBeGreaterThan(1);
    expect(enc.packets.length).toBeLessThanOrEqual(MAX_CHUNKS);
    for (const p of enc.packets) {
      expect(utf8ByteLength(p)).toBeLessThanOrEqual(MAX_PACKET_BYTES);
    }

    const rx = new AcousticPacketReceiver();
    let finalNote: string | undefined;
    for (const p of enc.packets) {
      const res = rx.ingestWire(p);
      expect(res.status).toBe('VALID');
      if (res.completedNote) {
        finalNote = res.completedNote.text;
      }
    }
    expect(finalNote).toBe(longNote);
  });

  it('rejects CRC-16 corruption and detects sequence gaps', () => {
    const rx = new AcousticPacketReceiver();
    const p1 = encodeTelemetryPacket(generateSimLoraTelemetry(1));
    const p3 = encodeTelemetryPacket(generateSimLoraTelemetry(3));
    const bad = corruptWireFrameCrc(p1);

    const badRes = rx.ingestWire(bad);
    expect(badRes.status).toBe('CORRUPTED');
    expect(rx.corruptedCount).toBe(1);

    expect(rx.ingestWire(p1).status).toBe('VALID');
    const gapRes = rx.ingestWire(p3);
    expect(gapRes.status).toBe('VALID');
    expect(gapRes.lostDelta).toBe(1);
    expect(rx.lostCount).toBe(1);
  });

  it('encrypts a Tier1 codebook packet, chunks for VHF radio, and hydrates on RX', async () => {
    const sent = await sendTier1Packet({
      unitId: 'MEDIC-04 · ALS',
      patientId: 'P09',
      priority: 'CRITICAL',
      medName: 'Midazolam',
      doseVal: 2,
      unit: 'mg',
      route: 'IV Push',
      indication: 'Seizure',
      givenAtSec: 1735000000,
    });

    const enc = encodeCodebookRadioPackets(sent.base64, 20);
    expect(enc.packets.length).toBeGreaterThanOrEqual(1);
    for (const p of enc.packets) {
      expect(utf8ByteLength(p)).toBeLessThanOrEqual(MAX_PACKET_BYTES);
    }

    // Round-trip the first frame through ggwave 48 kHz WASM and all frames through receiver
    const pcm = await encodeTextToPcm48k(enc.packets[0], 'AUDIBLE_FAST', 60);
    const decodedFirst = await decodePcm48kInWasm(pcm);
    expect(decodedFirst).toEqual([enc.packets[0]]);

    const rx = new AcousticPacketReceiver();
    let recoveredB64: string | undefined;
    for (const p of enc.packets) {
      const res = rx.ingestWire(p);
      expect(res.status).toBe('VALID');
      if (res.completedCodebook) {
        recoveredB64 = res.completedCodebook.base64;
      }
    }
    expect(recoveredB64).toBe(sent.base64);

    const hydrated = await receiveAndSyncPacket(recoveredB64);
    expect(hydrated.patientKey).toBe('MEDIC-04-P09');
    expect(hydrated.priority).toBe('CRITICAL');
    expect(hydrated.doseDisplay).toBe('2 mg');
    expect(hydrated.routeDisplay).toBe('IV Push');
    expect(hydrated.indicationDisplay).toBe('Seizure');
  });
});
