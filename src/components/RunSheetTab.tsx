import React, { useState } from 'react';
import {
  Download,
  Copy,
  Clock,
  Check,
  RotateCcw,
  Sparkles,
  CheckCircle2,
} from 'lucide-react';
import type { ConfirmedRecord, PatientEncounter } from '../lib/types';
import { exportFHIRJson, formatRunSheetSummary, formatTimeHHMM } from '../lib/fhir';
import { clearAllRecords, clearPatientRecords } from '../lib/db';

interface RunSheetTabProps {
  activePatient?: PatientEncounter | null;
  records: ConfirmedRecord[];
  onRefreshRecords: () => void;
  onGoToCapture: () => void;
}

export const RunSheetTab: React.FC<RunSheetTabProps> = ({
  activePatient,
  records,
  onRefreshRecords,
  onGoToCapture,
}) => {
  const [copiedToast, setCopiedToast] = useState(false);
  const [showClearConfirm, setShowClearConfirm] = useState(false);

  const handleCopyRunSheet = async () => {
    const summary = formatRunSheetSummary(records);
    try {
      await navigator.clipboard.writeText(summary);
      setCopiedToast(true);
      setTimeout(() => setCopiedToast(false), 3000);
    } catch (err) {
      console.error('Clipboard copy failed:', err);
    }
  };

  const handleExportRecord = () => {
    exportFHIRJson(records);
  };

  const handleClearAll = async () => {
    if (activePatient?.id) {
      await clearPatientRecords(activePatient.id);
    } else {
      await clearAllRecords();
    }
    onRefreshRecords();
    setShowClearConfirm(false);
  };

  return (
    <div className="space-y-5 sm:space-y-6 pb-28 md:pb-10">
      {/* HEADER SUMMARY BAR */}
      <section className="clinical-card rounded-3xl overflow-hidden">
        <div className="h-1 w-full bg-gradient-to-r from-teal-500 via-emerald-500 to-cyan-500" />
        <div className="p-4 sm:p-6 flex flex-col lg:flex-row items-stretch lg:items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2.5 flex-wrap">
              <h2 className="font-display text-base sm:text-lg font-bold text-slate-900 tracking-tight">
                Patient Treatment Run-Sheet
              </h2>
              {activePatient && (
                <span className="bg-slate-100 text-slate-700 border border-slate-200/80 text-xs font-bold px-2.5 py-0.5 rounded-full">
                  {activePatient.label}
                </span>
              )}
              <span className="bg-teal-50 text-teal-800 border border-teal-200/80 text-xs font-bold tabular-nums px-2.5 py-0.5 rounded-full">
                {records.length} {records.length === 1 ? 'Entry' : 'Entries'}
              </span>
            </div>
            <p className="text-xs sm:text-sm text-slate-500 mt-0.5">
              Chronological prehospital medication & intervention log
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              id="btn-export-fhir"
              onClick={handleExportRecord}
              disabled={records.length === 0}
              className={`flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-xl text-xs font-bold transition-all min-h-[42px] ${
                records.length > 0
                  ? 'bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 shadow-sm active:scale-95'
                  : 'bg-slate-100 text-slate-400 border border-slate-200/80 cursor-not-allowed'
              }`}
            >
              <Download className="w-4 h-4 text-teal-600" />
              <span>Export Record</span>
            </button>

            <button
              id="btn-copy-runsheet"
              onClick={handleCopyRunSheet}
              disabled={records.length === 0}
              className={`flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-xl text-xs font-bold transition-all min-h-[42px] relative ${
                records.length > 0
                  ? 'bg-teal-50 hover:bg-teal-100 text-teal-800 border border-teal-200 shadow-sm active:scale-95'
                  : 'bg-slate-100 text-slate-400 border border-slate-200/80 cursor-not-allowed'
              }`}
            >
              {copiedToast ? (
                <>
                  <Check className="w-4 h-4 text-emerald-600" />
                  <span className="text-emerald-700">Copied!</span>
                </>
              ) : (
                <>
                  <Copy className="w-4 h-4 text-teal-600" />
                  <span>Copy Summary</span>
                </>
              )}
            </button>

            {records.length > 0 && (
              <button
                onClick={() => setShowClearConfirm(true)}
                title="Start new patient chart"
                className="p-2.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-xl border border-transparent hover:border-rose-200 transition-all min-h-[42px] min-w-[42px] flex items-center justify-center active:scale-95"
              >
                <RotateCcw className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>
      </section>

      {/* EMPTY STATE */}
      {records.length === 0 ? (
        <div className="clinical-card rounded-3xl border-dashed border-slate-300 p-8 sm:p-14 text-center">
          <div className="w-16 h-16 rounded-2xl bg-gradient-to-br from-teal-50 to-cyan-50 border border-teal-200/80 text-teal-600 flex items-center justify-center mx-auto mb-4 shadow-sm">
            <Clock className="w-8 h-8" />
          </div>
          <h3 className="font-display text-lg font-bold text-slate-900 mb-1.5">
            No Treatments Logged Yet
          </h3>
          <p className="text-sm text-slate-500 max-w-sm mx-auto mb-6 leading-relaxed">
            Record a medication or emergency procedure in Capture to populate this patient run-sheet.
          </p>
          <button
            onClick={onGoToCapture}
            className="inline-flex items-center gap-2 px-5 py-2.5 bg-gradient-to-r from-teal-600 to-teal-700 hover:from-teal-500 hover:to-teal-600 text-white font-semibold rounded-xl text-xs sm:text-sm transition-all shadow-md shadow-teal-700/20 active:scale-95 min-h-[44px]"
          >
            <Sparkles className="w-4 h-4" />
            <span>Record First Treatment</span>
          </button>
        </div>
      ) : (
        /* MOBILE-RESPONSIVE CLINICAL TIMELINE */
        <div className="relative pl-5 sm:pl-8 space-y-4 before:content-[''] before:absolute before:left-[9px] sm:before:left-[13px] before:top-6 before:bottom-6 before:w-0.5 before:bg-gradient-to-b before:from-teal-400/70 before:via-slate-200 before:to-slate-200">
          {records.map((rec, index) => {
            return (
              <div key={rec.id} className="relative">
                {/* Timeline Anchor Dot */}
                <span
                  className={`absolute -left-5 sm:-left-8 top-6 w-5 h-5 sm:w-6 sm:h-6 rounded-full border-4 border-[#F2F6F9] shadow-sm flex items-center justify-center ${
                    rec.isProcedure ? 'bg-cyan-500' : 'bg-teal-600'
                  }`}
                >
                  <span className="w-1.5 h-1.5 rounded-full bg-white" />
                </span>

                <div
                  id={`record-card-${index}`}
                  className="clinical-card rounded-2xl hover:border-teal-300/90 p-4 sm:p-6 transition-all duration-200 relative overflow-hidden select-text"
                >
                  <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2.5 sm:gap-3 mb-3">
                    <div className="flex items-center gap-2 flex-wrap">
                      <div className="flex items-center gap-1.5 bg-slate-100 border border-slate-200/80 text-slate-800 text-xs font-bold tabular-nums font-mono px-2.5 py-1 rounded-lg">
                        <Clock className="w-3.5 h-3.5 text-teal-600" />
                        <span>{formatTimeHHMM(rec.administeredAt)}</span>
                      </div>

                      <h3 className="font-display text-base sm:text-lg font-bold text-slate-900 tracking-tight">
                        {rec.isProcedure ? (rec.procedureName || rec.drug) : rec.drug}
                      </h3>

                      {rec.isProcedure ? (
                        <span className="bg-cyan-50 text-cyan-800 border border-cyan-200 text-[11px] font-bold px-2.5 py-0.5 rounded-full uppercase tracking-wide">
                          Procedure
                        </span>
                      ) : (
                        <>
                          {rec.unit !== 'N/A' && (
                            <span className="bg-sky-50 text-sky-900 border border-sky-200 text-xs font-bold tabular-nums px-2.5 py-0.5 rounded-full">
                              {rec.dose} {rec.unit}
                            </span>
                          )}

                          {rec.route && rec.route !== 'N/A' && (
                            <span className="bg-violet-50 text-violet-900 border border-violet-200 text-xs font-bold px-2.5 py-0.5 rounded-full uppercase">
                              {rec.route}
                            </span>
                          )}
                        </>
                      )}
                    </div>

                    {/* Clinical Handover Badges */}
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="inline-flex items-center gap-1 text-[11px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200 px-2.5 py-1 rounded-full">
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                        Signed
                      </span>
                      {(rec.edReconciled ?? rec.isReconciled) && (
                        <span className="inline-flex items-center gap-1 text-[11px] font-bold bg-teal-600 text-white px-2.5 py-1 rounded-full shadow-sm">
                          ✓ ED Reconciled
                        </span>
                      )}
                      <span className="text-[11px] font-mono tabular-nums text-slate-400">
                        #{records.length - index}
                      </span>
                    </div>
                  </div>

                  {/* Compact Full-Width Clinical Details & Narrative Grid */}
                  <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 mb-2.5 items-start">
                    <div className="lg:col-span-5 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-1 gap-1.5 text-xs sm:text-sm text-slate-600 bg-slate-50/80 p-3 rounded-xl border border-slate-200/70">
                      <div>
                        <span className="font-semibold text-slate-500">Indication:</span>{' '}
                        <span className="capitalize font-bold text-slate-900">{rec.reason}</span>
                      </div>
                      <div>
                        <span className="font-semibold text-slate-500">Time Given:</span>{' '}
                        <span className="font-medium text-slate-800 tabular-nums">
                          {new Date(rec.administeredAt).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                          })}{' '}
                          ·{' '}
                          {new Date(rec.administeredAt).toLocaleDateString([], {
                            month: 'short',
                            day: 'numeric',
                          })}
                        </span>
                      </div>
                    </div>

                    <div className="lg:col-span-7 space-y-2">
                      {/* Scene Voice / Note Quote */}
                      <div className="text-xs sm:text-sm text-slate-700 italic pl-3 py-1 border-l-2 border-teal-400/70 select-text">
                        "{rec.rawText}"
                      </div>

                      {/* Additional Details / Patient Reaction */}
                      {rec.additionalDetails && (
                        <div className="text-xs sm:text-sm bg-teal-50/60 border border-teal-200/80 text-slate-800 p-2.5 sm:p-3 rounded-xl select-text">
                          <span className="font-bold text-teal-900">Other Details: </span>
                          <span>{rec.additionalDetails}</span>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Simple Human Handover Status Footer */}
                  <div className="pt-2.5 border-t border-slate-100 flex items-center justify-between gap-2 text-[11px] text-slate-500">
                    <span>Unit: MEDIC-04</span>
                    <span
                      className={
                        rec.edReconciled ?? rec.isReconciled
                          ? 'text-teal-700 font-semibold'
                          : 'text-emerald-700 font-semibold'
                      }
                    >
                      {rec.edReconciled ?? rec.isReconciled
                        ? 'Received by Trauma Bay 1 ✓'
                        : 'Saved on Device'}
                    </span>
                  </div>

                  {rec.safetyWarnings && rec.safetyWarnings.length > 0 && (
                    <div className="mt-3 text-xs bg-amber-50 border border-amber-200 border-l-4 border-l-amber-500 text-amber-950 p-3 rounded-xl font-medium">
                      Clinical Override Noted: {rec.safetyWarnings[0]}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* RESET PATIENT CHART MODAL */}
      {showClearConfirm && (
        <div className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl max-w-sm w-full p-6 shadow-2xl border border-slate-200 animate-in fade-in zoom-in-95">
            <div className="w-11 h-11 rounded-2xl bg-rose-50 border border-rose-200 text-rose-600 flex items-center justify-center mb-3.5">
              <RotateCcw className="w-5 h-5" />
            </div>
            <h3 className="font-display text-base font-bold text-slate-900 mb-1">
              Start New Patient Run-Sheet?
            </h3>
            <p className="text-sm text-slate-500 mb-5 leading-relaxed">
              This clears all {records.length} current entries to prepare a clean chart for the next patient call.
            </p>
            <div className="flex items-center justify-end gap-2">
              <button
                onClick={() => setShowClearConfirm(false)}
                className="px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100 rounded-xl min-h-[42px] transition-colors"
              >
                Cancel
              </button>
              <button
                id="btn-confirm-reset"
                onClick={handleClearAll}
                className="px-4 py-2 text-xs font-bold bg-rose-600 hover:bg-rose-700 text-white rounded-xl shadow-sm min-h-[42px] transition-colors active:scale-95"
              >
                Clear Chart
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
