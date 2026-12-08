import type { ExtractedRecord, MedReason, MedRoute, MedUnit } from './types';
import {
  extractNote,
  inferProcedureReason,
  normalizeDoseUnitSpan,
  normalizeDrugName,
  normalizeProcedureName,
  normalizeReasonSpan,
  normalizeRouteSpan,
} from './extract';

export type NEREngineType = 'onnx' | 'fallback' | 'transformers-quantized' | 'clinical-rule-hybrid';
export type NERModelStatus = 'idle' | 'loading' | 'cached' | 'ready' | 'fallback';

export type EntityTag = 'DRUG' | 'DOSE' | 'ROUTE' | 'REASON' | 'TIME' | 'PROCEDURE' | 'O';

export interface NERToken {
  text: string;
  tag: EntityTag;
  confidence: number;
}

export interface GlinerEntitySpan {
  spanText: string;
  start: number;
  end: number;
  label: string;
  score: number;
}

export interface ExtractedNERResult {
  drug: string | null;
  dose: number | null;
  unit: MedUnit | null;
  route: MedRoute | null;
  reason: MedReason | null;
  administeredAt: string; // ISO 8601
  capturedAt: string; // ISO 8601
  rawText: string;
  timeType: 'just_now' | 'relative' | 'explicit' | 'default_now';
  engine: NEREngineType;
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
  extractedFields: {
    drug: boolean;
    dose: boolean;
    unit: boolean;
    route: boolean;
    reason: boolean;
    time: boolean;
  };
}

type WorkerOutMessage =
  | { type: 'status'; status: 'loading'; modelName: string }
  | { type: 'ready'; modelName: string }
  | { type: 'fallback'; reason: string }
  | {
      type: 'result';
      requestId: number;
      engine: 'onnx' | 'fallback';
      modelName: string;
      entities: GlinerEntitySpan[];
      latencyMs: number;
    };

const GLINER_MODEL_NAME = 'onnx-community/gliner_small-v2.1';
const LOCAL_FALLBACK_NAME = 'Local Clinical Parser (Fallback)';

let nerWorkerInstance: Worker | null = null;
let initStarted = false;
let currentStatus: NERModelStatus = 'idle';
let currentProgress = 0;
let statusMessage = 'Clinical data is processed and stored securely on this device.';
let activeModelName = GLINER_MODEL_NAME;
let nextRequestId = 1;

const pendingPreloadResolvers: Array<(ready: boolean) => void> = [];
const pendingExtractions = new Map<
  number,
  {
    resolve: (res: {
      engine: 'onnx' | 'fallback';
      modelName: string;
      entities: GlinerEntitySpan[];
      latencyMs: number;
    }) => void;
    timer: ReturnType<typeof setTimeout>;
  }
>();

const statusListeners = new Set<(status: NERModelStatus, progress: number, message: string) => void>();

export function subscribeNERStatus(
  cb: (status: NERModelStatus, progress: number, message: string) => void
) {
  statusListeners.add(cb);
  cb(currentStatus, currentProgress, statusMessage);
  return () => {
    statusListeners.delete(cb);
  };
}

function notifyStatus(status: NERModelStatus, progress: number, msg: string) {
  currentStatus = status;
  currentProgress = progress;
  statusMessage = msg;
  statusListeners.forEach((fn) => fn(status, progress, msg));
}

export function getNERStatus() {
  return {
    status: currentStatus,
    progress: currentProgress,
    message: statusMessage,
    modelName: activeModelName,
    isReady: currentStatus === 'ready',
    isFallback: currentStatus === 'fallback',
  };
}

function ensureNERWorker(): Worker | null {
  if (typeof window === 'undefined' || typeof Worker === 'undefined') {
    return null;
  }

  if (!nerWorkerInstance) {
    try {
      nerWorkerInstance = new Worker(new URL('../workers/nerWorker.ts', import.meta.url), {
        type: 'module',
      });

      nerWorkerInstance.addEventListener('message', (event: MessageEvent<WorkerOutMessage>) => {
        const msg = event.data;
        if (!msg) return;

        if (msg.type === 'status') {
          activeModelName = msg.modelName || GLINER_MODEL_NAME;
          notifyStatus('loading', 35, 'Loading on-device GLiNER clinical extractor...');
          return;
        }

        if (msg.type === 'ready') {
          activeModelName = msg.modelName || GLINER_MODEL_NAME;
          notifyStatus('ready', 100, 'On-device clinical extractor ready.');
          while (pendingPreloadResolvers.length > 0) {
            pendingPreloadResolvers.shift()?.(true);
          }
          return;
        }

        if (msg.type === 'fallback') {
          notifyStatus('fallback', 100, 'Local clinical parser active.');
          while (pendingPreloadResolvers.length > 0) {
            pendingPreloadResolvers.shift()?.(false);
          }
          return;
        }

        if (msg.type === 'result') {
          const pending = pendingExtractions.get(msg.requestId);
          if (pending) {
            clearTimeout(pending.timer);
            pendingExtractions.delete(msg.requestId);
            pending.resolve({
              engine: msg.engine,
              modelName: msg.modelName,
              entities: msg.entities || [],
              latencyMs: msg.latencyMs,
            });
          }
        }
      });

      nerWorkerInstance.addEventListener('error', (err) => {
        console.warn('[F2R GLiNER ONNX] Worker error, activating fallback:', err.message);
        notifyStatus('fallback', 100, 'Local clinical parser active.');
        while (pendingPreloadResolvers.length > 0) {
          pendingPreloadResolvers.shift()?.(false);
        }
        for (const [reqId, pending] of pendingExtractions.entries()) {
          clearTimeout(pending.timer);
          pending.resolve({
            engine: 'fallback',
            modelName: LOCAL_FALLBACK_NAME,
            entities: [],
            latencyMs: 1,
          });
          pendingExtractions.delete(reqId);
        }
      });
    } catch (err) {
      console.warn('[F2R GLiNER ONNX] Unable to start Web Worker, using fallback:', err);
      return null;
    }
  }

  return nerWorkerInstance;
}

/**
 * Quietly preloads & caches the INT8 GLiNER ONNX model inside a background Web Worker.
 * Never blocks UI interaction and safely falls back to the local clinical parser.
 */
export async function initNERPipeline(): Promise<boolean> {
  if (currentStatus === 'ready') return true;
  if (currentStatus === 'fallback') return false;

  const worker = ensureNERWorker();
  if (!worker) {
    notifyStatus('fallback', 100, 'Local clinical parser active.');
    return false;
  }

  return new Promise<boolean>((resolve) => {
    pendingPreloadResolvers.push(resolve);
    if (!initStarted) {
      initStarted = true;
      notifyStatus('loading', 15, 'Preparing clinical extractor in background...');
      worker.postMessage({ type: 'preload' });
    }
  });
}

function runWorkerInference(
  text: string,
  timeoutMs: number = 4000
): Promise<{
  engine: 'onnx' | 'fallback';
  modelName: string;
  entities: GlinerEntitySpan[];
  latencyMs: number;
}> {
  const worker = ensureNERWorker();
  if (!worker) {
    return Promise.resolve({
      engine: 'fallback',
      modelName: LOCAL_FALLBACK_NAME,
      entities: [],
      latencyMs: 1,
    });
  }

  const requestId = nextRequestId++;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingExtractions.delete(requestId);
      resolve({
        engine: 'fallback',
        modelName: LOCAL_FALLBACK_NAME,
        entities: [],
        latencyMs: timeoutMs,
      });
    }, timeoutMs);

    pendingExtractions.set(requestId, { resolve, timer });
    worker.postMessage({ type: 'extract', requestId, text });
  });
}

function toTitleCase(input: string): string {
  return input
    .trim()
    .split(/\s+/)
    .map((word) => (word.length > 0 ? word[0].toUpperCase() + word.slice(1).toLowerCase() : ''))
    .join(' ');
}

function pickTopEntity(entities: GlinerEntitySpan[], labels: string[]): GlinerEntitySpan | null {
  const matching = entities
    .filter((e) => labels.includes(e.label.toLowerCase()) && e.spanText.trim().length > 0)
    .sort((a, b) => b.score - a.score);
  return matching[0] || null;
}

/**
 * Merges GLiNER ONNX zero-shot entity spans cleanly with deterministic clinical normalization
 * and preserves non-drug procedure safeguards (blank Dose/Route for CPR, tourniquet, etc.).
 */
export function mergeGlinerSpans(
  text: string,
  entities: GlinerEntitySpan[],
  baseResult: ExtractedRecord
): ExtractedRecord {
  if (!entities || entities.length === 0) {
    return baseResult;
  }

  const medSpan = pickTopEntity(entities, ['medication']);
  const procSpan = pickTopEntity(entities, ['medical procedure']);
  const doseSpan = pickTopEntity(entities, ['dosage']);
  const routeSpan = pickTopEntity(entities, ['administration route']);
  const reasonSpan = pickTopEntity(entities, ['medical condition', 'symptom']);

  let drug = baseResult.drug;
  let isProcedure = Boolean(baseResult.isProcedure);
  let procedureName = baseResult.procedureName || null;

  // Prefer explicit clinical lexicon normalization, or accept unseen GLiNER medication/procedure spans
  if (!drug && medSpan) {
    const procAlias = normalizeProcedureName(medSpan.spanText);
    if (procAlias) {
      isProcedure = true;
      procedureName = procAlias;
    } else {
      drug = normalizeDrugName(medSpan.spanText) || toTitleCase(medSpan.spanText);
      isProcedure = false;
      procedureName = null;
    }
  } else if (!drug && !normalizeProcedureName(text) && procSpan) {
    isProcedure = true;
    procedureName = normalizeProcedureName(procSpan.spanText) || toTitleCase(procSpan.spanText);
  }

  let dose = baseResult.dose;
  let unit = baseResult.unit;
  if ((dose === null || unit === null) && doseSpan) {
    const parsedDose = normalizeDoseUnitSpan(doseSpan.spanText);
    if (parsedDose.unit !== null) {
      dose = parsedDose.dose;
      unit = parsedDose.unit;
    } else if (parsedDose.dose !== null && !isProcedure) {
      dose = parsedDose.dose;
    }
  }

  let route = baseResult.route;
  if (!route && routeSpan && !isProcedure) {
    route = normalizeRouteSpan(routeSpan.spanText) || routeSpan.spanText.trim();
  }

  // Strictly leave Dose & Route blank for non-drug procedures without quantified unit (CPR, tourniquet, etc.)
  if (isProcedure && !unit) {
    dose = null;
    route = null;
  }

  let reason = baseResult.reason;
  if (!reason && reasonSpan) {
    reason = normalizeReasonSpan(reasonSpan.spanText) || reasonSpan.spanText.trim().toLowerCase();
  }
  if (isProcedure && !reason) {
    reason = inferProcedureReason(procedureName);
  }

  return {
    ...baseResult,
    drug,
    dose,
    unit,
    route,
    reason,
    isProcedure,
    procedureName,
    extractedFields: {
      drug: drug !== null,
      dose: dose !== null,
      unit: unit !== null,
      route: route !== null,
      reason: reason !== null,
      time: baseResult.extractedFields.time,
    },
  };
}

/**
 * Splits raw text into token segments and labels each segment with DRUG, DOSE, ROUTE, REASON, TIME, PROCEDURE, or O.
 */
export function tokenizeAndTag(
  text: string,
  drug: string | null,
  dose: number | null,
  unit: MedUnit | null,
  route: MedRoute | null,
  reason: MedReason | null,
  timeType: string,
  isProcedure: boolean = false,
  procedureName: string | null = null,
  glinerEntities: GlinerEntitySpan[] = []
): NERToken[] {
  if (!text.trim()) return [];

  interface Span {
    start: number;
    end: number;
    tag: EntityTag;
    confidence: number;
  }

  const spans: Span[] = [];

  // Map GLiNER ONNX spans directly when available
  for (const ent of glinerEntities) {
    if (typeof ent.start !== 'number' || typeof ent.end !== 'number' || ent.end <= ent.start) continue;
    const lbl = ent.label.toLowerCase();
    let tag: EntityTag | null = null;
    if (lbl === 'medication') tag = normalizeProcedureName(ent.spanText) ? 'PROCEDURE' : 'DRUG';
    else if (lbl === 'medical procedure') tag = 'PROCEDURE';
    else if (lbl === 'dosage' && (!isProcedure || unit !== null)) tag = 'DOSE';
    else if (lbl === 'administration route' && (!isProcedure || route !== null)) tag = 'ROUTE';
    else if (lbl === 'medical condition' || lbl === 'symptom') tag = 'REASON';

    if (tag) {
      spans.push({
        start: Math.max(0, ent.start),
        end: Math.min(text.length, ent.end),
        tag,
        confidence: Number(ent.score.toFixed(2)),
      });
    }
  }

  // Fallback/supplemental tagging for lexical and normalized time spans
  if (isProcedure && !spans.some((s) => s.tag === 'PROCEDURE')) {
    const procRegex =
      /\b(cpr|chest\s*compressions?|cardiopulmonary\s*resuscitation|defibrillat(?:ion|ed|or)?|defib|shock(?:ed)?|intubat(?:ion|ed)?|advanced\s*airway|ett|endotracheal\s*tube|bvm|bag\s*valve\s*mask|tourniquet|pressure\s*dressing|wound\s*packing|pacing|cardioversion|suction(?:ing)?|i-?gel|non-rebreather|nrb|nasal\s*cannula|12-?lead|ec?g|c-collar|cervical\s*collar|splint(?:ed)?|blood\s*sugar|bgl|iv\s*access)\b/gi;
    let m: RegExpExecArray | null;
    let matchedAny = false;
    while ((m = procRegex.exec(text)) !== null) {
      spans.push({
        start: m.index,
        end: m.index + m[0].length,
        tag: 'PROCEDURE',
        confidence: 0.99,
      });
      matchedAny = true;
    }
    if (!matchedAny && procedureName && text.toLowerCase().includes(procedureName.toLowerCase())) {
      const idx = text.toLowerCase().indexOf(procedureName.toLowerCase());
      spans.push({
        start: idx,
        end: idx + procedureName.length,
        tag: 'PROCEDURE',
        confidence: 0.95,
      });
    }
  }

  if (drug && !spans.some((s) => s.tag === 'DRUG')) {
    const escapedDrug = drug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const drugPattern = new RegExp(
      `\\b${escapedDrug.toLowerCase()}\\b|\\b(versed|adrenaline|epi|morphine|sublimaze|narcan|asa|aspirin|nitro|gtn|txa|cordarone|zofran|albuterol|ventolin|atrovent|valium|ketalar|d50|dextrose|oral glucose|glucagon|oxygen|o2|saline|nacl)\\b`,
      'gi'
    );
    let m: RegExpExecArray | null;
    while ((m = drugPattern.exec(text)) !== null) {
      spans.push({
        start: m.index,
        end: m.index + m[0].length,
        tag: 'DRUG',
        confidence: 0.99,
      });
      break;
    }
  }

  if (route && !spans.some((s) => s.tag === 'ROUTE')) {
    const routeRegexMap: Partial<Record<string, RegExp>> = {
      'IV push': /\b(iv\s*push|intravenous\s*push|i\.v\.\s*push)\b/i,
      IV: /\b(iv|intravenous|i\.v\.)\b/i,
      IM: /\b(im|intramuscular|i\.m\.)\b/i,
      IO: /\b(io|intraosseous|i\.o\.)\b/i,
      SC: /\b(subcut|subcutaneous|sq|s\.c\.)\b/i,
      sublingual: /\b(sublingual|sublingually|sub-lingual|s\.l\.|sl|under\s*tongue)\b/i,
      intranasal: /\b(intranasal|intranasally|intra-nasal|nasal|i\.n\.)\b/i,
      nebulised: /\b(nebulised|nebulized|nebuliser|nebulizer|neb|nebs)\b/i,
      inhaled: /\b(inhaled|inhaler|mdi|puff|mask|cannula)\b/i,
      topical: /\b(topical|topically|ointment|patch|transdermal)\b/i,
      oral: /\b(oral|orally|chewed|by\s*mouth|po|p\.o\.)\b/i,
      'N/A': /\b(n\/a|none)\b/i,
    };

    const reg = routeRegexMap[route];
    if (reg) {
      const match = text.match(reg);
      if (match && match.index !== undefined) {
        spans.push({
          start: match.index,
          end: match.index + match[0].length,
          tag: 'ROUTE',
          confidence: 0.97,
        });
      }
    }
  }

  if ((dose !== null || unit !== null) && !spans.some((s) => s.tag === 'DOSE')) {
    const doseRegex =
      /\b(zero\s*point\s*five|point\s*five|one\s*point\s*five|two\s*point\s*five|half|quarter|zero|one|two|three|four|five|six|seven|eight|nine|ten|\d+(?:\.\d+)?)\s*(?:milligrams?|milligrammes?|mg|micrograms?|microgrammes?|mcg|milliliters?|millilitres?|ml|grams?|g|l\/min|lpm|liters?\s*per\s*minute|joules?|j)?\b/i;
    const match = text.match(doseRegex);
    if (match && match.index !== undefined && match[0].trim().length > 0) {
      const isTimeNumber = /at\s+\d+:\d+/i.test(
        text.substring(Math.max(0, match.index - 5), match.index + match[0].length + 5)
      );
      if (!isTimeNumber) {
        spans.push({
          start: match.index,
          end: match.index + match[0].length,
          tag: 'DOSE',
          confidence: 0.98,
        });
      }
    }
  }

  if (reason && !spans.some((s) => s.tag === 'REASON')) {
    const reasonRegex =
      /\b(active\s*seizure|seizure|seizures|seizing|cardiac\s*arrest|asystole|anaphylaxis|anaphylactic|severe\s*pain|pain|overdose|opioid\s*overdose|low\s*sugar|hypoglycemia|chest\s*pain|breathing\s*difficulty|shortness\s*of\s*breath|asthma\s*attack|trauma|bleeding|hemorrhage|stroke|cva|nausea|vomiting|burns?)\b/i;
    const match = text.match(reasonRegex);
    if (match && match.index !== undefined) {
      spans.push({
        start: match.index,
        end: match.index + match[0].length,
        tag: 'REASON',
        confidence: 0.96,
      });
    }
  }

  if (timeType !== 'default_now') {
    const timeRegex =
      /\b(just\s*now|right\s*now|now|\d+\s*(?:minute|minutes|min|mins)\s*ago|(?:zero|one|two|three|four|five|six|seven|eight|nine|ten)\s*(?:minute|minutes|min|mins)\s*ago|at\s+\d{1,2}:\d{2})\b/i;
    const match = text.match(timeRegex);
    if (match && match.index !== undefined) {
      spans.push({
        start: match.index,
        end: match.index + match[0].length,
        tag: 'TIME',
        confidence: 0.99,
      });
    }
  }

  // Sort spans by start position and higher confidence, removing overlaps
  spans.sort((a, b) => (a.start !== b.start ? a.start - b.start : b.confidence - a.confidence));
  const cleanSpans: Span[] = [];
  let lastEnd = 0;
  for (const s of spans) {
    if (s.start >= lastEnd) {
      cleanSpans.push(s);
      lastEnd = s.end;
    }
  }

  const tokens: NERToken[] = [];
  let cursor = 0;

  for (const s of cleanSpans) {
    if (s.start > cursor) {
      tokens.push({
        text: text.slice(cursor, s.start),
        tag: 'O',
        confidence: 1.0,
      });
    }
    tokens.push({
      text: text.slice(s.start, s.end),
      tag: s.tag,
      confidence: s.confidence,
    });
    cursor = s.end;
  }

  if (cursor < text.length) {
    tokens.push({
      text: text.slice(cursor),
      tag: 'O',
      confidence: 1.0,
    });
  }

  return tokens;
}

/**
 * Main In-Browser Clinical Entity Extraction function.
 * Routes extraction through the dedicated GLiNER ONNX INT8 Web Worker when loaded,
 * with automatic sub-millisecond local fallback while caching or on constrained devices.
 */
export async function extractMedicationNER(
  text: string,
  referenceTime: Date = new Date()
): Promise<ExtractedNERResult> {
  const startTime = typeof performance !== 'undefined' ? performance.now() : Date.now();

  const fallbackRecord = extractNote(text, referenceTime);
  const workerRes = await runWorkerInference(text);

  const engineUsed: NEREngineType = workerRes.engine === 'onnx' ? 'onnx' : 'fallback';
  const modelNameUsed =
    engineUsed === 'onnx' ? workerRes.modelName : LOCAL_FALLBACK_NAME;

  const finalRecord =
    engineUsed === 'onnx' && workerRes.entities.length > 0
      ? mergeGlinerSpans(text, workerRes.entities, fallbackRecord)
      : fallbackRecord;

  const drugConf = finalRecord.drug ? (finalRecord.extractedFields.drug ? 0.99 : 0.85) : 0;
  const doseConf = finalRecord.dose !== null ? (finalRecord.unit ? 0.98 : 0.8) : 0;
  const routeConf = finalRecord.route ? 0.97 : 0;
  const reasonConf = finalRecord.reason ? 0.95 : 0;

  const validScores = [drugConf, doseConf, routeConf, reasonConf].filter((s) => s > 0);
  const overallConf =
    validScores.length > 0
      ? parseFloat((validScores.reduce((a, b) => a + b, 0) / validScores.length).toFixed(2))
      : 0;

  const tokens = tokenizeAndTag(
    text,
    finalRecord.drug,
    finalRecord.dose,
    finalRecord.unit,
    finalRecord.route,
    finalRecord.reason,
    finalRecord.timeType,
    finalRecord.isProcedure,
    finalRecord.procedureName,
    workerRes.entities
  );

  const endTime = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const latencyMs = Math.max(1, Math.round(endTime - startTime));

  console.info('[F2R GLiNER ONNX]', {
    latencyMs,
    engine: engineUsed,
    model: modelNameUsed,
    entities: {
      intervention: finalRecord.isProcedure
        ? finalRecord.procedureName || finalRecord.drug
        : finalRecord.drug,
      isProcedure: Boolean(finalRecord.isProcedure),
      dose: finalRecord.dose,
      unit: finalRecord.unit,
      route: finalRecord.route,
      indication: finalRecord.reason,
      spans: workerRes.entities,
    },
  });

  return {
    drug: finalRecord.drug,
    dose: finalRecord.dose,
    unit: finalRecord.unit,
    route: finalRecord.route,
    reason: finalRecord.reason,
    administeredAt: finalRecord.administeredAt,
    capturedAt: finalRecord.capturedAt,
    rawText: finalRecord.rawText,
    timeType: finalRecord.timeType,
    isProcedure: Boolean(finalRecord.isProcedure),
    procedureName: finalRecord.procedureName || null,
    engine: engineUsed,
    modelName: modelNameUsed,
    latencyMs,
    confidence: {
      drug: drugConf,
      dose: doseConf,
      route: routeConf,
      reason: reasonConf,
      overall: overallConf,
    },
    tokens,
    extractedFields: finalRecord.extractedFields,
  };
}
