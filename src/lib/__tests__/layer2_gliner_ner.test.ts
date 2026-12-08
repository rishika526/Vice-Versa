import { describe, it, expect, vi } from 'vitest';
import { extractNote } from '../extract';
import { extractMedicationNER, mergeGlinerSpans } from '../ner';

describe('Layer 2: GLiNER Unified Clinical Extraction & Fallback', () => {
  const refTime = new Date('2026-12-08T16:00:00.000Z');

  it('Normalizes clinical dose/units including mg, L/min, and 200 J Joules', async () => {
    const o2 = await extractMedicationNER(
      'Administered 15 L/min oxygen via non-rebreather mask for breathing difficulty',
      refTime
    );
    expect(o2.drug).toBe('Oxygen');
    expect(o2.dose).toBe(15);
    expect(o2.unit).toBe('L/min');
    expect(o2.reason).toBe('breathing difficulty');

    const defib = await extractMedicationNER(
      'Delivered 200 J defibrillation shock for cardiac arrest',
      refTime
    );
    expect(defib.isProcedure).toBe(true);
    expect(defib.procedureName).toBe('Defibrillation / AED Shock');
    expect(defib.dose).toBe(200);
    expect(defib.unit).toBe('J');
    expect(defib.route).toBeNull();
    expect(defib.reason).toBe('cardiac arrest');
  });

  it('Leaves Dose and Route blank for non-drug procedures like CPR and tourniquet', async () => {
    const cpr = await extractMedicationNER('Started CPR and chest compressions immediately', refTime);
    expect(cpr.isProcedure).toBe(true);
    expect(cpr.procedureName).toContain('CPR');
    expect(cpr.dose).toBeNull();
    expect(cpr.unit).toBeNull();
    expect(cpr.route).toBeNull();

    const tq = await extractMedicationNER('Applied tourniquet to right leg for trauma bleeding', refTime);
    expect(tq.isProcedure).toBe(true);
    expect(tq.procedureName).toContain('Tourniquet');
    expect(tq.dose).toBeNull();
    expect(tq.unit).toBeNull();
    expect(tq.route).toBeNull();
    expect(tq.reason).toBe('trauma / bleeding');
  });

  it('Merges unseen zero-shot GLiNER ONNX spans while keeping procedure Dose/Route safeguards', () => {
    const novelText = 'Gave 6 mg adenosine IV push for supraventricular tachycardia';
    const baseFallback = extractNote(novelText, refTime);

    const mergedNovel = mergeGlinerSpans(
      novelText,
      [
        { spanText: 'adenosine', start: 10, end: 19, label: 'medication', score: 0.91 },
        { spanText: '6 mg', start: 5, end: 9, label: 'dosage', score: 0.94 },
        { spanText: 'IV push', start: 20, end: 27, label: 'administration route', score: 0.89 },
        {
          spanText: 'supraventricular tachycardia',
          start: 32,
          end: 60,
          label: 'medical condition',
          score: 0.87,
        },
      ],
      baseFallback
    );

    expect(mergedNovel.drug).toBe('Adenosine');
    expect(mergedNovel.dose).toBe(6);
    expect(mergedNovel.unit).toBe('mg');
    expect(mergedNovel.route).toBe('IV push');
    expect(mergedNovel.reason).toBe('supraventricular tachycardia');
    expect(mergedNovel.isProcedure).toBe(false);

    // Ensure spurious route/dose spans from GLiNER never populate Dose/Route on non-drug CPR
    const cprText = 'Started 2 cycles of CPR compressions via backboard';
    const cprMerged = mergeGlinerSpans(
      cprText,
      [
        { spanText: 'CPR compressions', start: 20, end: 36, label: 'medical procedure', score: 0.93 },
        { spanText: '2', start: 8, end: 9, label: 'dosage', score: 0.55 },
        { spanText: 'backboard', start: 41, end: 50, label: 'administration route', score: 0.44 },
      ],
      extractNote(cprText, refTime)
    );
    expect(cprMerged.isProcedure).toBe(true);
    expect(cprMerged.dose).toBeNull();
    expect(cprMerged.unit).toBeNull();
    expect(cprMerged.route).toBeNull();
  });

  it('Logs [F2R GLiNER ONNX] telemetry with latency, engine, and entities to console.info', async () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const res = await extractMedicationNER('Gave 2 mg midazolam IV push for seizure', refTime);
      expect(['onnx', 'fallback']).toContain(res.engine);
      expect(infoSpy).toHaveBeenCalledWith(
        '[F2R GLiNER ONNX]',
        expect.objectContaining({
          latencyMs: expect.any(Number),
          engine: res.engine,
          entities: expect.objectContaining({
            intervention: 'Midazolam',
            dose: 2,
            unit: 'mg',
            route: 'IV push',
            indication: 'seizure',
          }),
        })
      );
    } finally {
      infoSpy.mockRestore();
    }
  });
});
