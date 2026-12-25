import React from 'react';
import { Download, Printer } from 'lucide-react';
import { exportHandoverFormPdf } from '../lib/handoverReport';
import { formatTimeHHMMSS } from '../lib/fhir';
import type { UnifiedClinicalHandoverRecord } from '../lib/types';

export interface HandoverDocumentViewProps {
  handover: UnifiedClinicalHandoverRecord;
  tokenId?: string;
  hospitalName?: string;
  printableId?: string;
  showActions?: boolean;
  onPrint?: () => void;
  verificationBadge?: string;
}

function formatDocDateTime(iso?: string | null): string {
  if (!iso || !iso.trim()) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.trim();
  return d.toLocaleString([], {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

interface FieldEntry {
  label: string;
  value: string;
}

function DocumentSectionTable({
  title,
  fields,
}: {
  title: string;
  fields: FieldEntry[];
}) {
  const presentFields = fields.filter((f) => f.value && f.value.trim().length > 0);
  if (presentFields.length === 0) return null;

  // Pair fields into 2-column rows for compact hospital-form layout
  const rows: Array<[FieldEntry, FieldEntry | null]> = [];
  for (let i = 0; i < presentFields.length; i += 2) {
    rows.push([presentFields[i], presentFields[i + 1] ?? null]);
  }

  return (
    <section className="handover-form-section border border-slate-300 bg-white">
      <div className="bg-slate-100 px-3 py-1.5 border-b border-slate-300">
        <h4 className="text-[11px] font-bold uppercase tracking-wider text-slate-800">
          {title}
        </h4>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-xs sm:text-[13px]">
          <tbody>
            {rows.map(([left, right], idx) => (
              <tr key={`${title}-${idx}`} className="border-b border-slate-200 last:border-b-0">
                <th className="w-[20%] min-w-[125px] bg-slate-50/70 px-3 py-2 text-left font-semibold text-slate-600 border-r border-slate-200 align-top whitespace-normal break-words">
                  {left.label}
                </th>
                <td
                  colSpan={right ? 1 : 3}
                  className={`${right ? 'w-[30%]' : 'w-[80%]'} px-3 py-2 text-slate-900 font-medium ${right ? 'border-r border-slate-200' : ''} align-top whitespace-normal break-words`}
                >
                  {left.value}
                </td>
                {right && (
                  <>
                    <th className="w-[20%] min-w-[125px] bg-slate-50/70 px-3 py-2 text-left font-semibold text-slate-600 border-r border-slate-200 align-top whitespace-normal break-words">
                      {right.label}
                    </th>
                    <td className="w-[30%] px-3 py-2 text-slate-900 font-medium align-top whitespace-normal break-words">
                      {right.value}
                    </td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export const HandoverDocumentView: React.FC<HandoverDocumentViewProps> = ({
  handover,
  tokenId,
  hospitalName,
  printableId,
  showActions = true,
  onPrint,
  verificationBadge,
}) => {
  const p = handover.clinicalProfile;

  const agePart =
    p.identification.age !== null
      ? `${p.identification.age} ${p.identification.ageUnit}`
      : '';
  const sexPart =
    p.identification.gender && p.identification.gender !== 'Unknown'
      ? p.identification.gender
      : '';
  const ageSex = [agePart, sexPart].filter(Boolean).join(' / ');

  const handoverDateTime = formatDocDateTime(
    p.paramedicDetails.handoverTime || handover.submittedAt || handover.createdAt
  );

  // A. PATIENT AND ENCOUNTER INFORMATION
  const sectionA: FieldEntry[] = [
    { label: 'Patient ID', value: handover.patientId },
    { label: 'Encounter ID', value: handover.encounterId },
    { label: 'Patient Name', value: p.identification.fullName || '' },
    { label: 'Age / Sex', value: ageSex },
    { label: 'Date of Birth', value: p.identification.dateOfBirth || '' },
    { label: 'Date & Time', value: handoverDateTime },
    { label: 'Referring Paramedic', value: p.paramedicDetails.paramedicId || '' },
    { label: 'Ambulance / Unit ID', value: p.paramedicDetails.ambulanceId || '' },
  ];

  // B. INCIDENT DETAILS
  const clinicalObs = [
    p.clinicalAssessment.injuryObservations,
    p.clinicalAssessment.symptoms,
    p.clinicalAssessment.paramedicAssessmentNotes ||
    (handover.paramedicNarrative !== p.clinicalAssessment.paramedicAssessmentNotes
      ? handover.paramedicNarrative
      : ''),
  ]
    .map((s) => (s || '').trim())
    .filter(Boolean)
    .join('; ');

  const sectionB: FieldEntry[] = [
    { label: 'Incident ID', value: handover.incidentId || p.emergency.incidentId || '' },
    { label: 'Chief Complaint', value: p.emergency.chiefComplaint || '' },
    { label: 'Injury / Illness Details', value: p.emergency.mechanismOfInjury || '' },
    { label: 'Presenting Condition', value: p.emergency.emergencyType || '' },
    { label: 'Incident Date / Time', value: formatDocDateTime(p.emergency.incidentDateTime) },
    { label: 'Clinical Observations', value: clinicalObs },
  ];

  // C. VITAL SIGNS AND ASSESSMENT
  const latestVitals = p.vitals[0];
  const sectionC: FieldEntry[] = [];
  if (latestVitals) {
    if (
      latestVitals.bloodPressureSystolic !== null ||
      latestVitals.bloodPressureDiastolic !== null
    ) {
      sectionC.push({
        label: 'Blood Pressure',
        value: `${latestVitals.bloodPressureSystolic ?? '--'}/${latestVitals.bloodPressureDiastolic ?? '--'} mmHg`,
      });
    }
    if (latestVitals.heartRate !== null) {
      sectionC.push({ label: 'Heart Rate', value: `${latestVitals.heartRate} bpm` });
    }
    if (latestVitals.respiratoryRate !== null) {
      sectionC.push({
        label: 'Respiratory Rate',
        value: `${latestVitals.respiratoryRate} /min`,
      });
    }
    if (latestVitals.spo2 !== null) {
      sectionC.push({ label: 'SpO2', value: `${latestVitals.spo2}%` });
    }
    if (latestVitals.temperature !== null) {
      sectionC.push({
        label: 'Temperature',
        value: `${latestVitals.temperature}°${latestVitals.temperatureUnit}`,
      });
    }
    if (latestVitals.gcs !== null) {
      sectionC.push({ label: 'GCS', value: `${latestVitals.gcs}/15` });
    }
  }
  if (p.clinicalAssessment.consciousnessLevel) {
    sectionC.push({
      label: 'Consciousness / AVPU',
      value: p.clinicalAssessment.consciousnessLevel,
    });
  }
  const abcSummary = [
    p.clinicalAssessment.airwayCondition
      ? `Airway: ${p.clinicalAssessment.airwayCondition}`
      : '',
    p.clinicalAssessment.breathingCondition
      ? `Breathing: ${p.clinicalAssessment.breathingCondition}`
      : '',
    p.clinicalAssessment.circulation
      ? `Circulation: ${p.clinicalAssessment.circulation}`
      : '',
  ]
    .filter(Boolean)
    .join(' | ');
  if (abcSummary) {
    sectionC.push({ label: 'Primary Assessment', value: abcSummary });
  }
  if (p.medicalHistory.knownAllergies) {
    sectionC.push({ label: 'Known Allergies', value: p.medicalHistory.knownAllergies });
  }
  if (p.medicalHistory.existingConditions) {
    sectionC.push({
      label: 'Existing Conditions',
      value: p.medicalHistory.existingConditions,
    });
  }

  // D & E. VERIFIED MEDICATIONS AND PROCEDURES
  const meds = handover.verifiedRecords.filter((r) => !r.isProcedure);
  const procs = handover.verifiedRecords.filter((r) => r.isProcedure);

  // F. HANDOVER AND ACCEPTANCE INFORMATION
  const sectionE: FieldEntry[] = [
    { label: 'Handover Date & Time', value: handoverDateTime },
    {
      label: 'Receiving Hospital / Dept',
      value: hospitalName || p.paramedicDetails.hospitalDestination || '',
    },
    { label: 'Handover Status', value: handover.status },
    {
      label: 'Paramedic Verification',
      value: p.verifiedByParamedic ? 'Verified' : 'Pending Verification',
    },
    {
      label: 'ED Reconciliation',
      value: handover.edReconciled
        ? `Accepted & Reconciled${handover.reconciledBy ? ` by ${handover.reconciledBy}` : ''}`
        : 'Pending ED Acceptance',
    },
  ];

  const handlePrint = () => {
    if (onPrint) {
      onPrint();
    } else if (typeof window !== 'undefined' && typeof window.print === 'function') {
      window.print();
    }
  };

  return (
    <div
      id={printableId}
      className="ed-print-document handover-official-form bg-white text-slate-900 border border-slate-300 rounded-lg overflow-hidden shadow-sm"
    >
      {/* Official Document Banner */}
      <div className="bg-slate-900 text-white px-4 py-3 flex flex-wrap items-center justify-between gap-3 border-b border-slate-300">
        <div>
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-bold uppercase tracking-widest text-cyan-300">
              F2R · Field-to-Record Emergency Patient Handover
            </span>
            {verificationBadge && (
              <span className="no-print text-[10px] font-semibold px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-200 border border-emerald-400/30">
                {verificationBadge}
              </span>
            )}
          </div>
          <h3 className="text-sm sm:text-base font-bold tracking-tight text-white mt-0.5">
            EMERGENCY PATIENT HANDOVER RECORD
          </h3>
          <p className="text-[11px] text-slate-300 font-mono mt-0.5">
            Patient: {handover.patientId} · Encounter: {handover.encounterId}
            {tokenId ? ` · QR Ref: ${tokenId}` : ''}
          </p>
        </div>

        {showActions && (
          <div className="no-print print:hidden flex items-center gap-2">
            <button
              type="button"
              onClick={handlePrint}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-white text-slate-900 hover:bg-slate-100 text-xs font-semibold transition-colors"
            >
              <Printer className="w-3.5 h-3.5" />
              Print
            </button>
            <button
              type="button"
              onClick={() => exportHandoverFormPdf(handover, tokenId)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-cyan-600 text-white hover:bg-cyan-500 text-xs font-semibold transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              Download PDF
            </button>
          </div>
        )}
      </div>

      {/* Form Body */}
      <div className="p-3 sm:p-4 space-y-3 bg-white">
        <DocumentSectionTable
          title="A. Patient and Encounter Information"
          fields={sectionA}
        />

        <DocumentSectionTable title="B. Incident Details" fields={sectionB} />

        <DocumentSectionTable title="C. Vitals and Clinical Assessment" fields={sectionC} />

        {(meds.length > 0 || Boolean(p.paramedicDetails.additionalHandoverNotes)) && (
          <section className="handover-form-section border border-slate-300 bg-white">
            <div className="bg-slate-100 px-3 py-1.5 border-b border-slate-300">
              <h4 className="text-[11px] font-bold uppercase tracking-wider text-slate-800">
                D. Verified Medications and Treatments
              </h4>
            </div>
            {meds.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full table-fixed border-collapse text-xs">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-300 text-slate-700">
                      <th className="w-[34%] px-2.5 py-1.5 text-left font-semibold border-r border-slate-200">
                        Medication / Treatment
                      </th>
                      <th className="w-[22%] px-2.5 py-1.5 text-left font-semibold border-r border-slate-200">
                        Strength / Dose
                      </th>
                      <th className="w-[22%] px-2.5 py-1.5 text-left font-semibold border-r border-slate-200">
                        Route
                      </th>
                      <th className="w-[22%] px-2.5 py-1.5 text-left font-semibold">
                        Time
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {meds.map((m) => (
                      <tr key={m.id} className="border-b border-slate-200 last:border-b-0">
                        <td className="px-2.5 py-1.5 text-slate-900 font-semibold border-r border-slate-200">
                          {m.drug}
                        </td>
                        <td className="px-2.5 py-1.5 text-slate-800 border-r border-slate-200 font-mono">
                          {m.unit !== 'N/A' || m.dose !== 0
                            ? `${m.dose} ${m.unit !== 'N/A' ? m.unit : ''}`.trim()
                            : 'Recorded'}
                        </td>
                        <td className="px-2.5 py-1.5 text-slate-800 border-r border-slate-200">
                          {m.route !== 'N/A' ? m.route : '-'}
                        </td>
                        <td className="px-2.5 py-1.5 text-slate-700 font-mono">
                          {formatTimeHHMMSS(m.administeredAt)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {p.paramedicDetails.additionalHandoverNotes && (
              <div className="px-3 py-2 border-t border-slate-200 bg-slate-50/60 text-xs text-slate-800">
                <span className="font-semibold text-slate-600 mr-1.5">Treatment Notes:</span>
                {p.paramedicDetails.additionalHandoverNotes}
              </div>
            )}
          </section>
        )}

        {procs.length > 0 && (
          <section className="handover-form-section border border-slate-300 bg-white">
            <div className="bg-slate-100 px-3 py-1.5 border-b border-slate-300">
              <h4 className="text-[11px] font-bold uppercase tracking-wider text-slate-800">
                E. Procedures
              </h4>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full table-fixed border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-300 text-slate-700">
                    <th className="w-[56%] px-2.5 py-1.5 text-left font-semibold border-r border-slate-200">
                      Procedure Performed
                    </th>
                    <th className="w-[22%] px-2.5 py-1.5 text-left font-semibold border-r border-slate-200">
                      Verification
                    </th>
                    <th className="w-[22%] px-2.5 py-1.5 text-left font-semibold">
                      Time
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {procs.map((pr) => (
                    <tr key={pr.id} className="border-b border-slate-200 last:border-b-0">
                      <td className="px-2.5 py-1.5 text-slate-900 font-semibold border-r border-slate-200">
                        {pr.procedureName || pr.drug}
                      </td>
                      <td className="px-2.5 py-1.5 text-slate-700 border-r border-slate-200">
                        {pr.verifiedByParamedic ? 'Verified' : 'Recorded'}
                      </td>
                      <td className="px-2.5 py-1.5 text-slate-700 font-mono">
                        {formatTimeHHMMSS(pr.administeredAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        <DocumentSectionTable title="F. Handover and Acceptance Information" fields={sectionE} />
      </div>
    </div>
  );
};
