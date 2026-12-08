import type { ExtractedRecord, MedReason, MedRoute, MedUnit } from './types';

// Lexicon dictionaries
export interface DrugLexiconEntry {
  canonical: string;
  aliases: string[];
}

export const DRUG_LEXICON: DrugLexiconEntry[] = [
  { canonical: 'Midazolam', aliases: ['midazolam', 'versed'] },
  { canonical: 'Epinephrine', aliases: ['epinephrine', 'adrenaline', 'epi'] },
  { canonical: 'Morphine', aliases: ['morphine', 'morphine sulfate'] },
  { canonical: 'Fentanyl', aliases: ['fentanyl', 'sublimaze'] },
  { canonical: 'Naloxone', aliases: ['naloxone', 'narcan'] },
  { canonical: 'Aspirin', aliases: ['aspirin', 'asa', 'acetylsalicylic acid'] },
  { canonical: 'Nitroglycerin', aliases: ['nitroglycerin', 'nitro', 'gtn', 'nitrostat'] },
  { canonical: 'Amiodarone', aliases: ['amiodarone', 'cordarone'] },
  { canonical: 'TXA (Tranexamic Acid)', aliases: ['txa', 'tranexamic acid'] },
  { canonical: 'Atropine', aliases: ['atropine', 'atropine sulfate'] },
  { canonical: 'Ondansetron', aliases: ['ondansetron', 'zofran'] },
  { canonical: 'Salbutamol', aliases: ['salbutamol', 'albuterol', 'ventolin'] },
  { canonical: 'Ipratropium', aliases: ['ipratropium', 'atrovent'] },
  { canonical: 'Diazepam', aliases: ['diazepam', 'valium'] },
  { canonical: 'Ketamine', aliases: ['ketamine', 'ketalar'] },
  { canonical: 'Dextrose (D50)', aliases: ['dextrose', 'd50', 'd 50'] },
  { canonical: 'Oral Glucose', aliases: ['oral glucose', 'glucose gel', 'glutose'] },
  { canonical: 'Glucagon', aliases: ['glucagon'] },
  { canonical: 'Oxygen', aliases: ['oxygen', 'o2'] },
  { canonical: 'Normal Saline', aliases: ['normal saline', 'saline', '0.9 nacl', 'nacl'] },
];

export interface ProcedureLexiconEntry {
  canonical: string;
  aliases: string[];
}

export const PROCEDURE_LEXICON: ProcedureLexiconEntry[] = [
  { canonical: 'CPR (Cardiopulmonary Resuscitation)', aliases: ['cpr', 'chest compressions', 'cardiopulmonary resuscitation', 'compressions', 'hands-only cpr', 'cardiac massage'] },
  { canonical: 'Defibrillation / AED Shock', aliases: ['defibrillation', 'defib', 'shock delivered', 'aed shock', 'defibrillated', 'shocked'] },
  { canonical: 'Endotracheal Intubation', aliases: ['intubation', 'intubated', 'ett', 'endotracheal tube', 'advanced airway'] },
  { canonical: 'Bag Valve Mask (BVM) Ventilation', aliases: ['bvm', 'bag valve mask', 'bvm ventilation', 'bagging', 'ventilated'] },
  { canonical: 'Oxygen Therapy (NRB / Nasal Cannula)', aliases: ['oxygen therapy', 'non-rebreather', 'nrb', 'nasal cannula', 'oxygen mask'] },
  { canonical: 'Tourniquet / Bleeding Control', aliases: ['tourniquet', 'applied tourniquet', 'cat tourniquet', 'pressure dressing', 'wound packing', 'hemostatic gauze', 'bleeding control'] },
  { canonical: 'IV / IO Vascular Access', aliases: ['iv access', 'started iv', 'inserted iv', 'iv line', 'cannulated', 'io drill', 'ez-io'] },
  { canonical: '12-Lead ECG Acquisition', aliases: ['12-lead', '12 lead', 'ecg', 'ekg', 'cardiac monitor'] },
  { canonical: 'C-Spine / Trauma Splinting', aliases: ['c-collar', 'cervical collar', 'spinal immobilization', 'splint', 'splinted', 'pelvic binder', 'traction splint'] },
  { canonical: 'Blood Glucose / Vitals Check', aliases: ['blood sugar', 'bgl', 'fingerstick', 'glucose check', 'vitals', 'blood pressure', 'pulse ox'] },
  { canonical: 'Transcutaneous Pacing', aliases: ['transcutaneous pacing', 'cardiac pacing', 'pacing', 'external pacing'] },
  { canonical: 'Synchronized Cardioversion', aliases: ['cardioversion', 'synchronized cardioversion'] },
  { canonical: 'Needle Decompression', aliases: ['needle decompression', 'chest decompression', 'needle thoracostomy'] },
  { canonical: 'Airway Suctioning', aliases: ['suctioning', 'suctioned airway', 'suction'] },
  { canonical: 'Supraglottic Airway (i-Gel / King LTS-D)', aliases: ['i-gel', 'igel', 'king airway', 'laryngeal mask', 'supraglottic airway'] },
];

const ROUTE_RULES: { route: MedRoute; regex: RegExp }[] = [
  { route: 'IV push', regex: /\b(iv\s*push|intravenous\s*push|i\.v\.\s*push)\b/i },
  { route: 'IV', regex: /\b(iv|intravenous|i\.v\.)\b/i },
  { route: 'IM', regex: /\b(im|intramuscular|i\.m\.)\b/i },
  { route: 'IO', regex: /\b(io|intraosseous|i\.o\.)\b/i },
  { route: 'SC', regex: /\b(subcut|subcutaneous|sq|s\.c\.)\b/i },
  { route: 'sublingual', regex: /\b(sublingual|sublingually|sub-lingual|s\.l\.|sl|under\s*tongue)\b/i },
  { route: 'intranasal', regex: /\b(intranasal|intranasally|intra-nasal|nasal|i\.n\.)\b/i },
  { route: 'nebulised', regex: /\b(nebulised|nebulized|nebuliser|nebulizer|neb|nebs)\b/i },
  { route: 'inhaled', regex: /\b(inhaled|inhaler|mdi|puff|mask|cannula)\b/i },
  { route: 'topical', regex: /\b(topical|topically|ointment|patch|transdermal)\b/i },
  { route: 'oral', regex: /\b(oral|orally|chewed|by\s*mouth|po|p\.o\.)\b/i },
];

const REASON_RULES: { reason: MedReason; regex: RegExp }[] = [
  { reason: 'seizure', regex: /\b(active\s*seizure|seizure|seizures|seizing|convulsion|convulsions|convulsing|status\s*epilepticus)\b/i },
  { reason: 'cardiac arrest', regex: /\b(cardiac\s*arrest|arrest|asystole|pulseless|code\s*blue|ventricular\s*fibrillation|v-fib)\b/i },
  { reason: 'anaphylaxis', regex: /\b(anaphylaxis|anaphylactic|severe\s*allergy|allergic\s*reaction)\b/i },
  { reason: 'chest pain', regex: /\b(chest\s*pain|angina|myocardial\s*infarction|acs|heart\s*attack|stemi)\b/i },
  { reason: 'pain', regex: /\b(pain|severe\s*pain|acute\s*pain|analgesia)\b/i },
  { reason: 'overdose', regex: /\b(overdose|od|narcotic\s*overdose|opioid\s*overdose|opioid\s*toxicity)\b/i },
  { reason: 'low sugar', regex: /\b(low\s*sugar|hypoglycemia|hypoglycemic|hypo|low\s*blood\s*sugar)\b/i },
  { reason: 'breathing difficulty', regex: /\b(breathing\s*difficulty|shortness\s*of\s*breath|dyspnea|sob|respiratory\s*distress|asthma\s*attack|wheezing|hypoxia)\b/i },
  { reason: 'trauma / bleeding', regex: /\b(trauma|bleeding|hemorrhage|laceration|fracture|mvc|accident|fall|gunshot|stabbing)\b/i },
  { reason: 'stroke / neuro', regex: /\b(stroke|cva|fast\s*positive|facial\s*droop|slurred\s*speech|altered\s*mental|unresponsive|unconscious|syncope)\b/i },
  { reason: 'nausea / vomiting', regex: /\b(nausea|vomiting|emesis|throwing\s*up)\b/i },
  { reason: 'burns', regex: /\b(burn|burns|thermal\s*burn|smoke\s*inhalation)\b/i },
];

const SPOKEN_NUMBERS: Record<string, number> = {
  'zero': 0,
  'one': 1,
  'two': 2,
  'three': 3,
  'four': 4,
  'five': 5,
  'six': 6,
  'seven': 7,
  'eight': 8,
  'nine': 9,
  'ten': 10,
  'half': 0.5,
  'quarter': 0.25,
  'point five': 0.5,
  'zero point five': 0.5,
  'one point five': 1.5,
  'two point five': 2.5,
};

export function normalizeDrugName(text: string): string | null {
  const lower = text.toLowerCase();
  for (const entry of DRUG_LEXICON) {
    for (const alias of entry.aliases) {
      const regex = new RegExp(`\\b${alias.replace(/\s+/g, '\\s+')}\\b`, 'i');
      if (regex.test(lower)) {
        return entry.canonical;
      }
    }
  }
  return null;
}

export function normalizeProcedureName(text: string): string | null {
  const lower = text.toLowerCase();
  for (const entry of PROCEDURE_LEXICON) {
    for (const alias of entry.aliases) {
      const regex = new RegExp(`\\b${alias.replace(/\s+/g, '\\s+')}\\b`, 'i');
      if (regex.test(lower)) {
        return entry.canonical;
      }
    }
  }
  return null;
}

export function normalizeRouteSpan(text: string): MedRoute | null {
  const lower = text.toLowerCase();
  for (const rule of ROUTE_RULES) {
    if (rule.regex.test(lower)) {
      return rule.route;
    }
  }
  return null;
}

export function normalizeReasonSpan(text: string): MedReason | null {
  const lower = text.toLowerCase();
  for (const rule of REASON_RULES) {
    if (rule.regex.test(lower)) {
      return rule.reason;
    }
  }
  return null;
}

export function normalizeDoseUnitSpan(rawSpan: string): { dose: number | null; unit: MedUnit | null } {
  const unitPatterns = [
    { canonical: 'mcg' as MedUnit, regex: /\b(micrograms?|mcgs?|ug)\b/i },
    { canonical: 'mg' as MedUnit, regex: /\b(milligrams?|mgs?|mg)\b/i },
    { canonical: 'ml' as MedUnit, regex: /\b(milliliters?|millilitres?|mls?|ml|ccs?|cc)\b/i },
    { canonical: 'L/min' as MedUnit, regex: /\b(l\/min|lpm|liters?\s*per\s*minute|litres?\s*per\s*minute)\b/i },
    { canonical: 'J' as MedUnit, regex: /\b(joules?|j)\b/i },
    { canonical: 'g' as MedUnit, regex: /\b(grams?|g)\b/i },
  ];

  const normalizedSearch = rawSpan
    .toLowerCase()
    .replace(/\bzero\s*point\s*five\b/gi, '0.5')
    .replace(/\bpoint\s*five\b/gi, '0.5')
    .replace(/\bone\s*point\s*five\b/gi, '1.5')
    .replace(/\btwo\s*point\s*five\b/gi, '2.5')
    .replace(/\bhalf\b/gi, '0.5');

  const doseWithUnitRegex =
    /\b(\d+(?:\.\d+)?|zero|one|two|three|four|five|six|seven|eight|nine|ten)\s*(milligrams?|mgs?|mg|micrograms?|mcgs?|ug|milliliters?|millilitres?|mls?|ml|ccs?|cc|grams?|g|l\/min|lpm|liters?\s*per\s*minute|litres?\s*per\s*minute|joules?|j)\b/i;
  const matchA = normalizedSearch.match(doseWithUnitRegex);

  let dose: number | null = null;
  let unit: MedUnit | null = null;

  if (matchA) {
    const rawNum = matchA[1].toLowerCase();
    if (SPOKEN_NUMBERS[rawNum] !== undefined) {
      dose = SPOKEN_NUMBERS[rawNum];
    } else {
      const parsed = parseFloat(rawNum);
      if (!isNaN(parsed)) dose = parsed;
    }

    const rawUnit = matchA[2].toLowerCase();
    for (const u of unitPatterns) {
      if (u.regex.test(rawUnit)) {
        unit = u.canonical;
        break;
      }
    }
    return { dose, unit };
  }

  for (const u of unitPatterns) {
    // Avoid matching standalone letter 'j' unless paired with digits or spelled out 'joule'
    if (u.canonical === 'J' && !/\bjoules?\b/i.test(normalizedSearch)) continue;
    if (u.regex.test(normalizedSearch)) {
      unit = u.canonical;
      break;
    }
  }

  const standaloneNum = normalizedSearch.match(
    /\b(\d+(?:\.\d+)?|zero|one|two|three|four|five|six|seven|eight|nine|ten)\b/i
  );
  if (standaloneNum) {
    const rawNum = standaloneNum[1].toLowerCase();
    if (SPOKEN_NUMBERS[rawNum] !== undefined) {
      dose = SPOKEN_NUMBERS[rawNum];
    } else {
      const parsed = parseFloat(rawNum);
      if (!isNaN(parsed)) dose = parsed;
    }
  }

  return { dose, unit };
}

export function inferProcedureReason(procedureName: string | null): MedReason | null {
  if (!procedureName) return null;
  const procLower = procedureName.toLowerCase();
  if (procLower.includes('cpr') || procLower.includes('defib') || procLower.includes('pacing')) {
    return 'cardiac arrest';
  }
  if (procLower.includes('tourniquet') || procLower.includes('bleeding') || procLower.includes('splint')) {
    return 'trauma / bleeding';
  }
  if (procLower.includes('oxygen') || procLower.includes('bvm') || procLower.includes('intubation') || procLower.includes('airway')) {
    return 'breathing difficulty';
  }
  if (procLower.includes('12-lead')) {
    return 'chest pain';
  }
  return null;
}

/**
 * Extracts structured medication fields from plain text note.
 * Pure typescript, local rule-based extractor (also serves as instant offline fallback).
 */
export function extractNote(text: string, referenceTime: Date = new Date()): ExtractedRecord {
  const normalized = text.trim();
  const lower = normalized.toLowerCase();

  // 1. Extract Time first to prevent numbers in time (e.g. "at 1:44", "5 minutes ago")
  // from being confused with medication doses.
  let administeredAt = referenceTime.toISOString();
  const capturedAt = referenceTime.toISOString();
  let timeType: 'just_now' | 'relative' | 'explicit' | 'default_now' = 'default_now';
  let timeExtracted = false;

  // Mask string to remove time fragments from dose matching
  let textForDose = lower;

  // Check "just now" / "right now" / "now"
  if (/\b(just\s*now|right\s*now)\b/i.test(lower)) {
    administeredAt = referenceTime.toISOString();
    timeType = 'just_now';
    timeExtracted = true;
    textForDose = textForDose.replace(/\b(just\s*now|right\s*now)\b/gi, ' ');
  } 
  // Check "N minutes ago" e.g. "five minutes ago", "5 minutes ago", "10 min ago"
  else {
    const relativeMatch = lower.match(/\b(zero|one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s*(?:minute|minutes|min|mins)\s*ago\b/i);
    if (relativeMatch) {
      let mins = 0;
      const numStr = relativeMatch[1].toLowerCase();
      if (SPOKEN_NUMBERS[numStr] !== undefined) {
        mins = SPOKEN_NUMBERS[numStr];
      } else {
        mins = parseInt(numStr, 10) || 0;
      }
      const adminDate = new Date(referenceTime.getTime() - mins * 60 * 1000);
      administeredAt = adminDate.toISOString();
      timeType = 'relative';
      timeExtracted = true;
      textForDose = textForDose.replace(relativeMatch[0], ' ');
    } else {
      // Check explicit clock time e.g. "at 1:44", "at 01:44", "at 13:45", "1:44"
      const explicitMatch = lower.match(/(?:at\s+)?\b([0-2]?\d):([0-5]\d)\b/i);
      if (explicitMatch) {
        const hours = parseInt(explicitMatch[1], 10);
        const minutes = parseInt(explicitMatch[2], 10);
        const adminDate = new Date(referenceTime);
        adminDate.setHours(hours, minutes, 0, 0);

        administeredAt = adminDate.toISOString();
        timeType = 'explicit';
        timeExtracted = true;
        textForDose = textForDose.replace(explicitMatch[0], ' ');
      }
    }
  }

  // 2. Extract Drug
  const drug = normalizeDrugName(lower);

  // 3. Extract Route
  const route = normalizeRouteSpan(lower);

  // 4. Extract Reason
  let reason = normalizeReasonSpan(lower);

  // 5. Extract Dose and Unit
  let dose: number | null = null;
  let unit: MedUnit | null = null;

  const doseSearchText = textForDose
    .replace(/\bzero\s*point\s*five\b/gi, '0.5')
    .replace(/\bpoint\s*five\b/gi, '0.5')
    .replace(/\bone\s*point\s*five\b/gi, '1.5')
    .replace(/\btwo\s*point\s*five\b/gi, '2.5')
    .replace(/\bhalf\b/gi, '0.5');

  const parsedWithUnit = normalizeDoseUnitSpan(doseSearchText);
  if (parsedWithUnit.unit) {
    dose = parsedWithUnit.dose;
    unit = parsedWithUnit.unit;
  } else {
    // Check if numeric dose alone was mentioned with administration verb (e.g. "gave 2 of midazolam")
    const gaveNumRegex =
      /\b(?:gave|administer(?:ed)?|push(?:ed)?|deliver(?:ed)?)\s+(\d+(?:\.\d+)?|zero|one|two|three|four|five|six|seven|eight|nine|ten)\b/i;
    const matchGave = doseSearchText.match(gaveNumRegex);
    if (matchGave) {
      const rawNum = matchGave[1].toLowerCase();
      if (SPOKEN_NUMBERS[rawNum] !== undefined) {
        dose = SPOKEN_NUMBERS[rawNum];
      } else {
        const parsed = parseFloat(rawNum);
        if (!isNaN(parsed)) dose = parsed;
      }
    }
  }

  // 6. Check for Procedures (CPR, Defibrillation, Tourniquet, etc.)
  const detectedProcedure = normalizeProcedureName(lower);

  const hasText = normalized.length > 0;
  // Switch into Procedure Mode if a clinical procedure is matched (when no medication is specified) or no drug is extracted
  const isProcedure = Boolean(!drug && (detectedProcedure || hasText));
  const procedureName = isProcedure ? detectedProcedure || normalized : null;

  // Leave Dose/Route blank for non-drug procedures unless an explicit quantified intervention unit (e.g. 200 J, 15 L/min) is stated
  if (isProcedure && !unit) {
    dose = null;
  }

  // Infer clinical reason for common resuscitation or trauma procedures when none was spoken
  if (isProcedure && !reason) {
    reason = inferProcedureReason(procedureName);
  }

  return {
    drug,
    dose,
    unit,
    route,
    reason,
    administeredAt,
    capturedAt,
    rawText: normalized,
    timeType,
    isProcedure,
    procedureName,
    extractedFields: {
      drug: drug !== null,
      dose: dose !== null,
      unit: unit !== null,
      route: route !== null,
      reason: reason !== null,
      time: timeExtracted,
    },
  };
}
