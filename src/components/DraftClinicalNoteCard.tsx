import React from 'react';
import {
  CheckCircle2,
  Clock,
  ShieldAlert,
  ArrowRight,
  ShieldCheck,
  FilePlus2,
  Stethoscope,
  X,
} from 'lucide-react';
import type { ExtractedNERResult, MedRoute, MedReason, MedUnit } from '../lib/types';
import { formatTimeHHMM } from '../lib/fhir';

const COMPACT_UNITS: MedUnit[] = ['mg', 'mcg', 'ml', 'g', 'L/min', 'J'];
const QUICK_ROUTE_CHIPS: { value: MedRoute; label: string }[] = [
  { value: 'IV', label: 'IV' },
  { value: 'IM', label: 'IM' },
  { value: 'oral', label: 'Oral' },
  { value: 'intranasal', label: 'Intranasal' },
  { value: 'inhaled', label: 'Inhaled' },
];

function formatHumanDate(iso: string): string {
  try {
    const d = new Date(iso);
    const today = new Date();
    const isToday =
      d.getFullYear() === today.getFullYear() &&
      d.getMonth() === today.getMonth() &&
      d.getDate() === today.getDate();
    return isToday ? 'Today' : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  } catch {
    return 'Today';
  }
}

function toTimeInputValue(iso: string): string {
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '12:00';
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  } catch {
    return '12:00';
  }
}

interface DraftClinicalNoteCardProps {
  extracted: ExtractedNERResult;
  selectedTreatment: string;
  selectedDose: string;
  selectedUnit: MedUnit | null;
  selectedRoute: MedRoute | null;
  selectedReason: MedReason | null;
  administeredTime: string;
  additionalDetails: string;
  safetyWarnings: string[];
  safetyAcknowledged: boolean;
  isSealing: boolean;
  onChangeTreatment: (val: string) => void;
  onSelectDose: (dose: string) => void;
  onSelectUnit: (unit: MedUnit | null) => void;
  onSelectRoute: (route: MedRoute | null) => void;
  onSelectReason: (reason: MedReason | null) => void;
  onSetAdministeredTime: (iso: string) => void;
  onChangeAdditionalDetails: (text: string) => void;
  onToggleSafetyAcknowledge: (val: boolean) => void;
  onConfirmEntry: () => void;
}

export const DraftClinicalNoteCard: React.FC<DraftClinicalNoteCardProps> = ({
  extracted,
  selectedTreatment,
  selectedDose,
  selectedUnit,
  selectedRoute,
  selectedReason,
  administeredTime,
  additionalDetails,
  safetyWarnings,
  safetyAcknowledged,
  isSealing,
  onChangeTreatment,
  onSelectDose,
  onSelectUnit,
  onSelectRoute,
  onSelectReason,
  onSetAdministeredTime,
  onChangeAdditionalDetails,
  onToggleSafetyAcknowledge,
  onConfirmEntry,
}) => {
  const missingTreatment = !selectedTreatment.trim();
  const hasUnacknowledgedWarning = safetyWarnings.length > 0 && !safetyAcknowledged;
  const canConfirm = !missingTreatment && !hasUnacknowledgedWarning && !isSealing;

  const handleTimeInputChange = (timeStr: string) => {
    const parts = timeStr.split(':');
    if (parts.length !== 2) return;
    const hours = parseInt(parts[0], 10);
    const minutes = parseInt(parts[1], 10);
    if (isNaN(hours) || isNaN(minutes)) return;
    const base = administeredTime ? new Date(administeredTime) : new Date();
    const updated = isNaN(base.getTime()) ? new Date() : new Date(base);
    updated.setHours(hours, minutes, 0, 0);
    onSetAdministeredTime(updated.toISOString());
  };

  return (
    <section
      id="draft-clinical-note-card"
      className="clinical-card rounded-3xl overflow-hidden animate-in fade-in slide-in-from-bottom-3 duration-300 transition-all select-text"
    >
      {/* Top Status Hairline */}
      <div
        className={`h-1 w-full ${
          missingTreatment
            ? 'bg-gradient-to-r from-amber-500 to-orange-400'
            : 'bg-gradient-to-r from-teal-500 to-emerald-500'
        }`}
      />

      {/* COMPACT CARD HEADER */}
      <div className="bg-slate-50/75 px-4 sm:px-6 py-3.5 border-b border-slate-200/80 flex items-center justify-between gap-3 flex-wrap">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="font-display text-base sm:text-lg font-bold text-slate-900 tracking-tight">
              Draft Clinical Note
            </h2>
            <span
              className={`text-[11px] font-bold px-2.5 py-0.5 rounded-full border ${
                missingTreatment
                  ? 'bg-amber-50 text-amber-800 border-amber-200'
                  : 'bg-emerald-50 text-emerald-800 border-emerald-200'
              }`}
            >
              {missingTreatment ? 'Add Entry' : 'Ready to Sign'}
            </span>
          </div>
          <p className="text-xs text-slate-500 mt-0.5">
            Review or edit extracted details below. Dose, route, and extra context are optional.
          </p>
        </div>
      </div>

      <div className="p-4 sm:p-6 space-y-3.5 select-text">
        {/* COMPACT HIGHLIGHTED DICTATION PREVIEW */}
        <div className="bg-slate-50/80 rounded-2xl p-3 sm:p-3.5 border border-slate-200/80 space-y-2 select-text">
          <div className="flex items-center justify-between text-[10px] font-bold text-slate-500 uppercase tracking-wider">
            <span>Dictated Note</span>
            <span className="font-mono font-medium text-slate-500 tabular-nums">
              {formatTimeHHMM(extracted.capturedAt)}
            </span>
          </div>

          <div className="text-sm leading-relaxed font-sans text-slate-900 bg-white px-3.5 py-2.5 rounded-xl border border-slate-200/80 shadow-sm select-text">
            {extracted.tokens.map((token, idx) => {
              if (token.tag === 'PROCEDURE') {
                return (
                  <mark
                    key={idx}
                    className="bg-cyan-100/80 text-cyan-950 font-bold px-1.5 py-0.5 rounded-md border border-cyan-300/80 mx-0.5 inline-block select-text"
                  >
                    {token.text}
                  </mark>
                );
              }
              if (token.tag === 'DRUG') {
                return (
                  <mark
                    key={idx}
                    className="bg-teal-100/80 text-teal-950 font-bold px-1.5 py-0.5 rounded-md border border-teal-300/80 mx-0.5 inline-block select-text"
                  >
                    {token.text}
                  </mark>
                );
              }
              if (token.tag === 'DOSE') {
                return (
                  <mark
                    key={idx}
                    className="bg-sky-100/80 text-sky-950 font-bold px-1.5 py-0.5 rounded-md border border-sky-300/80 mx-0.5 inline-block select-text"
                  >
                    {token.text}
                  </mark>
                );
              }
              if (token.tag === 'ROUTE') {
                return (
                  <mark
                    key={idx}
                    className="bg-violet-100/80 text-violet-950 font-bold px-1.5 py-0.5 rounded-md border border-violet-300/80 mx-0.5 inline-block select-text"
                  >
                    {token.text}
                  </mark>
                );
              }
              if (token.tag === 'REASON') {
                return (
                  <mark
                    key={idx}
                    className="bg-indigo-50 text-indigo-950 font-semibold px-1.5 py-0.5 rounded-md border border-indigo-200 mx-0.5 inline-block select-text"
                  >
                    {token.text}
                  </mark>
                );
              }
              if (token.tag === 'TIME') {
                return (
                  <mark
                    key={idx}
                    className="bg-slate-100 text-slate-700 font-medium px-1.5 py-0.5 rounded-md border border-slate-200 mx-0.5 inline-block select-text"
                  >
                    {token.text}
                  </mark>
                );
              }
              return (
                <span key={idx} className="select-text">
                  {token.text}
                </span>
              );
            })}
          </div>
        </div>

        {/* 1. UNIFIED MEDICATION / PROCEDURE FIELD */}
        <div
          id="draft-entity-treatment"
          className={`p-3.5 sm:p-4 rounded-2xl border transition-all ${
            missingTreatment
              ? 'bg-amber-50/70 border-amber-300 border-l-4 border-l-amber-500'
              : 'bg-white border-slate-200/90 shadow-sm'
          }`}
        >
          <div className="flex items-center justify-between gap-2 mb-2">
            <label
              htmlFor="input-treatment-field"
              className="text-xs font-bold uppercase tracking-wider text-slate-800 flex items-center gap-1.5"
            >
              <Stethoscope className="w-3.5 h-3.5 text-teal-600" />
              <span>1. Medication / Procedure</span>
            </label>
            <span
              className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                missingTreatment
                  ? 'bg-amber-100 text-amber-900 border-amber-300'
                  : 'bg-teal-50 text-teal-800 border-teal-200'
              }`}
            >
              {missingTreatment ? 'Required' : 'Confirmed ✓'}
            </span>
          </div>

          <div className="relative flex items-center">
            <input
              id="input-treatment-field"
              type="text"
              value={selectedTreatment}
              onChange={(e) => onChangeTreatment(e.target.value)}
              placeholder="e.g. Midazolam, Epinephrine, CPR, Tourniquet, Oxygen"
              className="w-full text-base sm:text-sm font-semibold text-slate-900 bg-slate-50/80 border border-slate-200 focus:bg-white focus:border-teal-500 rounded-xl px-3.5 py-2.5 pr-9 focus:ring-4 focus:ring-teal-500/15 focus:outline-none transition-all select-text min-h-[44px]"
            />
            {selectedTreatment && (
              <button
                type="button"
                onClick={() => onChangeTreatment('')}
                aria-label="Clear medication or procedure"
                className="absolute right-2.5 p-1 rounded-full text-slate-400 hover:text-slate-700 hover:bg-slate-200/60 transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>

        {/* ROW: 2. DOSE (OPTIONAL) + 3. ROUTE (OPTIONAL) */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
          {/* 2. DOSE (OPTIONAL) */}
          <div
            id="draft-entity-dose"
            className="p-3.5 sm:p-4 rounded-2xl border border-slate-200/90 bg-white shadow-sm space-y-2"
          >
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="input-dose-field" className="text-xs font-bold uppercase tracking-wider text-slate-800 flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-sky-600" />
                <span>2. Dose</span>
              </label>
              <span className="text-[10px] font-semibold text-slate-500 bg-slate-100 border border-slate-200 px-2 py-0.5 rounded-full">
                Optional
              </span>
            </div>

            <div className="flex items-center gap-2">
              <input
                id="input-dose-field"
                type="number"
                step="any"
                min="0"
                value={selectedDose}
                onChange={(e) => onSelectDose(e.target.value)}
                placeholder="Amount"
                className="w-24 sm:w-28 text-base sm:text-sm font-bold tabular-nums px-3 py-2 bg-slate-50/80 border border-slate-200 focus:bg-white focus:border-sky-500 rounded-xl focus:ring-4 focus:ring-sky-500/15 focus:outline-none transition-all select-text min-h-[42px]"
              />
              <div className="flex-1 flex flex-wrap gap-1">
                {COMPACT_UNITS.map((u) => {
                  const active = selectedUnit === u;
                  return (
                    <button
                      key={u}
                      id={`unit-button-${u.replace('/', '-')}`}
                      type="button"
                      onClick={() => onSelectUnit(active ? null : u)}
                      className={`px-2 py-1.5 text-xs font-bold rounded-lg border transition-all min-h-[38px] active:scale-95 ${
                        active
                          ? 'bg-sky-600 text-white border-sky-600 shadow-sm'
                          : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-sky-50 hover:border-sky-300'
                      }`}
                    >
                      {u}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* 3. ROUTE (OPTIONAL) */}
          <div
            id="draft-entity-route"
            className="p-3.5 sm:p-4 rounded-2xl border border-slate-200/90 bg-white shadow-sm space-y-2"
          >
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="input-route-field" className="text-xs font-bold uppercase tracking-wider text-slate-800 flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-violet-600" />
                <span>3. Route</span>
              </label>
              <span className="text-[10px] font-semibold text-slate-500 bg-slate-100 border border-slate-200 px-2 py-0.5 rounded-full">
                Optional
              </span>
            </div>

            <input
              id="input-route-field"
              type="text"
              value={selectedRoute && selectedRoute !== 'N/A' ? selectedRoute : ''}
              onChange={(e) => onSelectRoute(e.target.value ? e.target.value : null)}
              placeholder="e.g. IV push, IM, Oral, or leave blank"
              className="w-full text-base sm:text-sm font-medium text-slate-900 bg-slate-50/80 border border-slate-200 focus:bg-white focus:border-violet-500 rounded-xl px-3 py-2 focus:ring-4 focus:ring-violet-500/15 focus:outline-none transition-all select-text min-h-[42px]"
            />

            <div className="flex flex-wrap gap-1">
              {QUICK_ROUTE_CHIPS.map((item) => {
                const active = selectedRoute?.toLowerCase() === item.value.toLowerCase();
                return (
                  <button
                    key={item.value}
                    id={`route-chip-${item.value.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`}
                    type="button"
                    onClick={() => onSelectRoute(active ? null : item.value)}
                    className={`px-2.5 py-1 text-[11px] font-semibold rounded-lg border transition-all min-h-[30px] active:scale-95 ${
                      active
                        ? 'bg-violet-600 text-white border-violet-600 shadow-sm'
                        : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-violet-50 hover:border-violet-300'
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* ROW: 4. INDICATION + 5. EDITABLE TIME */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
          {/* 4. INDICATION (FREE INPUT - ZERO BUTTON CLUTTER) */}
          <div className="p-3.5 sm:p-4 rounded-2xl border border-slate-200/90 bg-white shadow-sm space-y-2 flex flex-col justify-between">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="input-reason-field" className="text-xs font-bold uppercase tracking-wider text-slate-700 flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-indigo-500" />
                <span>4. Clinical Indication</span>
              </label>
              <span className="text-[10px] font-semibold text-slate-500 bg-slate-100 border border-slate-200 px-2 py-0.5 rounded-full">
                Optional
              </span>
            </div>

            <input
              id="input-reason-field"
              type="text"
              value={selectedReason || ''}
              onChange={(e) => onSelectReason(e.target.value ? e.target.value : null)}
              placeholder="e.g. Seizure, Anaphylaxis, Chest pain, Trauma"
              className="w-full text-base sm:text-sm font-medium capitalize text-slate-900 bg-slate-50/80 border border-slate-200 focus:bg-white focus:border-teal-500 rounded-xl px-3.5 py-2.5 focus:ring-4 focus:ring-teal-500/15 focus:outline-none transition-all select-text min-h-[44px]"
            />
          </div>

          {/* 5. TIME GIVEN (MANUAL TYPEABLE TIME + QUICK PILLS) */}
          <div className="p-3.5 sm:p-4 rounded-2xl border border-slate-200/90 bg-white shadow-sm space-y-2 select-text">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="input-admin-time" className="text-xs font-bold uppercase tracking-wider text-slate-700 flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-teal-600" />
                <span>5. Time Given</span>
              </label>
              <span className="text-[11px] font-semibold text-slate-500">
                {formatHumanDate(administeredTime)}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <input
                id="input-admin-time"
                type="time"
                value={toTimeInputValue(administeredTime)}
                onChange={(e) => handleTimeInputChange(e.target.value)}
                className="font-display text-base font-bold text-slate-900 tabular-nums bg-slate-50/80 border border-slate-200 focus:bg-white focus:border-teal-500 rounded-xl px-3 py-2 focus:ring-4 focus:ring-teal-500/15 focus:outline-none min-h-[42px]"
              />

              <div className="flex items-center gap-1 flex-wrap">
                <button
                  type="button"
                  onClick={() => onSetAdministeredTime(new Date().toISOString())}
                  className="px-2.5 py-1.5 text-xs bg-slate-50 hover:bg-teal-50 text-slate-700 hover:text-teal-800 rounded-lg border border-slate-200 font-semibold min-h-[36px] active:scale-95 transition-all"
                >
                  Now
                </button>
                {[5, 10, 15].map((mins) => (
                  <button
                    key={mins}
                    type="button"
                    onClick={() => {
                      const d = new Date(Date.now() - mins * 60000);
                      onSetAdministeredTime(d.toISOString());
                    }}
                    className="px-2.5 py-1.5 text-xs bg-slate-50 hover:bg-teal-50 text-slate-700 hover:text-teal-800 rounded-lg border border-slate-200 font-semibold min-h-[36px] active:scale-95 transition-all"
                  >
                    -{mins}m
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* 6. OTHER DETAILS (PATIENT REACTION, FOLLOW-UP CARE & CONTEXT) */}
        <div
          id="draft-entity-other-details"
          className="p-3.5 sm:p-4 rounded-2xl border border-slate-200/90 bg-white shadow-sm space-y-2 select-text"
        >
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="input-other-details"
              className="text-xs font-bold uppercase tracking-wider text-slate-700 flex items-center gap-1.5"
            >
              <FilePlus2 className="w-3.5 h-3.5 text-teal-600" />
              <span>6. Other Details</span>
            </label>
            <span className="text-[10px] font-semibold text-slate-500 bg-slate-100 border border-slate-200 px-2 py-0.5 rounded-full">
              Optional
            </span>
          </div>

          <textarea
            id="input-other-details"
            rows={2}
            value={additionalDetails}
            onChange={(e) => onChangeAdditionalDetails(e.target.value)}
            placeholder="Patient reaction, vitals, follow-up procedure done later, or additional context..."
            className="w-full text-base sm:text-sm text-slate-900 bg-slate-50/80 border border-slate-200 rounded-xl p-3 focus:bg-white focus:outline-none focus:ring-4 focus:ring-teal-500/15 focus:border-teal-500 transition-all placeholder:text-slate-400 select-text resize-y"
          />
        </div>

        {/* CLINICAL SAFETY WARNINGS */}
        {safetyWarnings.length > 0 && (
          <div className="bg-rose-50/90 border border-rose-200 border-l-4 border-l-rose-600 rounded-2xl p-3.5 sm:p-4 space-y-2.5 animate-in fade-in select-text">
            <div className="flex items-start gap-2.5">
              <ShieldAlert className="w-5 h-5 text-rose-600 flex-shrink-0 mt-0.5" />
              <div className="flex-1">
                <h4 className="text-xs font-bold text-rose-950 uppercase tracking-wide">
                  Clinical Safety Alert
                </h4>
                <div className="space-y-1 mt-1 text-xs text-rose-900">
                  {safetyWarnings.map((warn, i) => (
                    <p key={i} className="font-semibold select-text">
                      • {warn}
                    </p>
                  ))}
                </div>
              </div>
            </div>

            <div className="pt-2 border-t border-rose-200/80">
              <label className="flex items-center gap-2.5 cursor-pointer">
                <input
                  id="checkbox-safety-acknowledge"
                  type="checkbox"
                  checked={safetyAcknowledged}
                  onChange={(e) => onToggleSafetyAcknowledge(e.target.checked)}
                  className="w-5 h-5 text-teal-600 rounded border-slate-300 focus:ring-teal-500"
                />
                <span className="text-xs font-bold text-rose-950">
                  I acknowledge this alert and confirm entry.
                </span>
              </label>
            </div>
          </div>
        )}
      </div>

      {/* UNIFIED CONFIRMATION FOOTER */}
      <div className="bg-slate-50/90 px-4 sm:px-6 py-3.5 border-t border-slate-200/80 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
        <div className="space-y-0.5">
          {!missingTreatment && !hasUnacknowledgedWarning ? (
            <p className="text-xs font-bold text-emerald-800 flex items-center gap-1.5">
              <CheckCircle2 className="w-4 h-4 text-emerald-600" />
              <span>Ready to log & send to Trauma Bay 1.</span>
            </p>
          ) : hasUnacknowledgedWarning ? (
            <p className="text-xs font-bold text-rose-800">
              Acknowledge safety alert above before signing.
            </p>
          ) : (
            <p className="text-xs font-bold text-amber-800">
              Enter a medication or procedure name above.
            </p>
          )}
        </div>

        <button
          id="btn-confirm-medication"
          onClick={onConfirmEntry}
          disabled={!canConfirm}
          className={`min-h-[50px] px-6 py-3 rounded-2xl font-bold text-sm uppercase tracking-wider transition-all duration-200 flex items-center justify-center gap-2 w-full sm:w-auto ${
            canConfirm
              ? 'bg-gradient-to-r from-teal-700 to-teal-600 hover:from-teal-600 hover:to-emerald-600 text-white shadow-lg shadow-teal-900/20 ring-4 ring-teal-500/15 cursor-pointer active:scale-[0.98]'
              : 'bg-slate-200/80 text-slate-400 cursor-not-allowed border border-slate-300/70 shadow-none'
          }`}
        >
          <ShieldCheck className="w-5 h-5" />
          <span>{isSealing ? 'Saving Entry...' : 'Confirm & Log Entry'}</span>
          {canConfirm && <ArrowRight className="w-4 h-4" />}
        </button>
      </div>
    </section>
  );
};
