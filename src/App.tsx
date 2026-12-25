import { useState, useEffect, useCallback, useRef } from 'react';
import { Plus, Clock, LogOut, AlertTriangle, RefreshCw } from 'lucide-react';
import { Header } from './components/Header';
import { Navigation, type TabType } from './components/Navigation';
import { CaptureTab, type SealedDictationBatch } from './components/CaptureTab';
import {
  ParamedicPatientInfoSection,
  ParamedicVitalsSection,
} from './components/ParamedicPatientSections';
import type {
  DraftPatientDetailsState,
  PatientDraftFieldKey,
} from './lib/patientSectionParser';
import { HospitalDashboard } from './components/HospitalDashboard';
import { ScannedHandoverPage } from './components/ScannedHandoverPage';
import { ThreeChannelTransferPanel } from './components/ThreeChannelTransferPanel';
import { useAuth } from './context/AuthContext';
import {
  refreshActiveSession,
  resolveAuthorizedRoute,
  signOutSession,
  type AuthenticatedUser,
} from './lib/authClient';
import { restoreInternetAndSync } from './lib/handoverManager';
import type {
  ConfirmedRecord,
  ViewMode,
  AmbulanceTelemetryEvent,
  ParamedicShift,
  PatientEncounter,
} from './lib/types';
import {
  createEncounterForPatient,
  createPatient,
  endShift,
  ensureActiveShift,
  ensureDefaultPatient,
  getAllPatients,
  getEntriesByPatient,
  getLatestHandoverForPatient,
  getPatientEntryCounts,
  setActivePatientId as persistActivePatientId,
  startShift,
} from './lib/db';
import { subscribeToHospitalFeed } from './lib/hospitalFeed';
import {
  buildFHIRBundle,
  buildFHIRMedicationAdministration,
  exportFHIRJson,
  formatRunSheetSummary,
} from './lib/fhir';
import { sortRecordsByHLC } from './lib/hlc';
import { initNERPipeline } from './lib/ner';
import { ensureBrandDbSeeded } from './codebook/brandDb';

ensureBrandDbSeeded().catch((err) => {
  console.error('Failed to seed offline brand index:', err);
});

function parseScannedRouteFromLocation(): string {
  if (typeof window === "undefined") return "";
  const combined = `${window.location.pathname}${window.location.hash}`;
  if (
    combined.includes("/#/handover/") ||
    combined.includes("/#/emergency-record/") ||
    window.location.pathname.startsWith("/handover/") ||
    window.location.pathname.startsWith("/emergency-record/")
  ) {
    return combined;
  }
  return "";
}

export function App() {
  const { user: firebaseUser, demoUser, role: authRole, logout: firebaseLogout } = useAuth();
  const [needsReverification, setNeedsReverification] = useState(false);
  const [permissionBanner, setPermissionBanner] = useState<string | null>(null);

  const authUser: AuthenticatedUser | null = firebaseUser
    ? {
        userId: firebaseUser.uid,
        fullName: firebaseUser.displayName || firebaseUser.email?.split('@')[0] || 'Clinician',
        email: firebaseUser.email || '',
        role: authRole,
        organisationId: authRole === 'ED' ? 'ED-TRAUMA-01' : 'EMS-UNIT-04',
        staffId: firebaseUser.uid.slice(0, 8).toUpperCase(),
        status: 'Active',
      }
    : demoUser
    ? {
        userId: demoUser.uid,
        fullName: demoUser.displayName,
        email: demoUser.email,
        role: authRole,
        organisationId: authRole === 'ED' ? 'ED-DEMO-01' : 'EMS-DEMO-04',
        staffId: authRole === 'ED' ? 'DEMO-ED' : 'DEMO-EMS',
        status: 'Active',
      }
    : null;
  const authChecking = false;

  const [scannedQrRoute, setScannedQrRoute] = useState<string>(() =>
    parseScannedRouteFromLocation(),
  );
  const [viewMode, setViewMode] = useState<ViewMode>("paramedic");
  const [activeTab, setActiveTab] = useState<TabType>("capture");
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [sidebarToast, setSidebarToast] = useState<string | null>(null);
  const [patients, setPatients] = useState<PatientEncounter[]>([]);
  const [activePatientId, setActivePatientId] = useState<string>('');
  const [activeShift, setActiveShift] = useState<ParamedicShift | null>(null);
  const [showEndShiftModal, setShowEndShiftModal] = useState(false);
  const [isEndingShift, setIsEndingShift] = useState(false);
  const [patientEntryCounts, setPatientEntryCounts] = useState<Record<string, number>>({});
  const [records, setRecords] = useState<ConfirmedRecord[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [pendingPatientDraft, setPendingPatientDraft] =
    useState<DraftPatientDetailsState | null>(null);

  const handleUpdatePendingPatientDraft = useCallback(
    (patch: Partial<DraftPatientDetailsState>, touchField?: PatientDraftFieldKey) => {
      setPendingPatientDraft((prev) => {
        if (!prev) return prev;
        const nextTouched = touchField
          ? Array.from(new Set([...prev.touchedFields, touchField]))
          : prev.touchedFields;
        return {
          ...prev,
          ...patch,
          touchedFields: nextTouched,
          unclearReason: touchField ? null : prev.unclearReason,
        };
      });
    },
    []
  );

  const activePatientIdRef = useRef(activePatientId);
  const loadSeqRef = useRef(0);
  useEffect(() => {
    activePatientIdRef.current = activePatientId;
  }, [activePatientId]);

  // Hospital ED View incoming alert state: strictly empty on initial mount
  const [incomingAlert, setIncomingAlert] =
    useState<AmbulanceTelemetryEvent | null>(null);
  const [hasUnreadAlert, setHasUnreadAlert] = useState(false);

  // Load persisted patients and active patient's HLC-ordered entries from Dexie IndexedDB
  const loadRecords = useCallback(async (overridePatientId?: string) => {
    const seq = ++loadSeqRef.current;
    const withTimeout = <T,>(promise: Promise<T>, ms: number, label: string): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const timer = window.setTimeout(
          () => reject(new Error(`${label} timed out after ${ms}ms`)),
          ms
        );
        promise.then(
          (val) => {
            window.clearTimeout(timer);
            resolve(val);
          },
          (err) => {
            window.clearTimeout(timer);
            reject(err);
          }
        );
      });

    try {
      const shift = await withTimeout(ensureActiveShift(), 5000, "ensureActiveShift");
      const defaultOrSaved = await withTimeout(ensureDefaultPatient(), 5000, "ensureDefaultPatient");
      const targetId = overridePatientId || defaultOrSaved.id;
      const [allPatients, counts, patientEntries] = await withTimeout(
        Promise.all([
          getAllPatients(),
          getPatientEntryCounts(),
          getEntriesByPatient(targetId),
        ]),
        5000,
        "loadPatientData"
      );

      // Ignore stale async responses if a newer patient switch happened in flight
      if (seq !== loadSeqRef.current) return;

      setActiveShift(shift);
      setPatients(allPatients);
      setActivePatientId(targetId);
      setPatientEntryCounts(counts);
      setRecords(patientEntries);
    } catch (err) {
      console.error("Failed to load records from IndexedDB:", err);
      if (seq === loadSeqRef.current) {
        const fallbackShift: ParamedicShift = {
          shiftId: `SHIFT-FALLBACK-${Date.now()}`,
          paramedicId: "PM-001",
          unitId: "ALS-108",
          startedAt: new Date().toISOString(),
          status: "active",
        };
        const fallbackPatient: PatientEncounter = {
          id: "PAT-1",
          encounterId: "ENC-1",
          shiftId: fallbackShift.shiftId,
          label: "Patient 1",
          unitInfo: "ALS-108",
          destination: "Trauma Bay 1",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          status: "active",
        };
        setActiveShift((prev) => prev ?? fallbackShift);
        setPatients((prev) => (prev.length > 0 ? prev : [fallbackPatient]));
        setActivePatientId((prev) => prev || fallbackPatient.id);
      }
    } finally {
      if (seq === loadSeqRef.current) {
        setIsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    loadRecords();
  }, [loadRecords]);

  // Quietly preload GLiNER ONNX Web Worker on app startup without blocking user interaction
  useEffect(() => {
    void initNERPipeline();
  }, []);

  // Subscribe to real-time hospital feed for live telemetry (cross-tab broadcasts)
  useEffect(() => {
    const unsub = subscribeToHospitalFeed((event) => {
      setIncomingAlert(event);
      setHasUnreadAlert(true);
      loadRecords(activePatientIdRef.current);
    });

    return () => unsub();
  }, [loadRecords]);

  // Sync viewMode with selected role from the unified AuthScreen
  useEffect(() => {
    if (!authUser) return;
    setViewMode(authUser.role === 'ED' ? 'hospital' : 'paramedic');
  }, [authUser?.role]);

  // Enforce role-based route protection on hashchange
  useEffect(() => {
    if (!authUser) return;
    const onHashGuard = () => {
      if (window.location.hash.startsWith('#/handover/') || window.location.hash.startsWith('#/emergency-record/')) {
        if (authUser.role !== 'ED') {
          setPermissionBanner('Access denied: QR clinical record review requires an ED account.');
          window.location.hash = '#/paramedic';
          setViewMode('paramedic');
        }
        return;
      }
      const check = resolveAuthorizedRoute(authUser.role, window.location.hash);
      setViewMode(check.authorizedView);
      if (check.permissionDeniedMessage) {
        setPermissionBanner(check.permissionDeniedMessage);
        window.location.hash = check.redirectHash;
      }
    };
    window.addEventListener('hashchange', onHashGuard);
    return () => window.removeEventListener('hashchange', onHashGuard);
  }, [authUser]);

  // Skip legacy cookie-based session refresh when authenticated via Firebase or Demo Mode
  useEffect(() => {
    if (!authUser || firebaseUser || demoUser) return;
    const interval = setInterval(() => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      void refreshActiveSession().then((snap) => {
        if (snap.user) {
          setNeedsReverification(snap.needsReverification);
        }
      });
    }, 5 * 60 * 1000);
    return () => clearInterval(interval);
  }, [authUser, firebaseUser, demoUser]);

  // Listen to browser online event to automatically upload queued Internet handovers
  useEffect(() => {
    const handleOnline = () => {
      if (!firebaseUser && !demoUser) {
        void refreshActiveSession().then((snap) => {
          if (snap.user) {
            setNeedsReverification(snap.needsReverification);
          }
        });
      }
      void restoreInternetAndSync({ force: true }).then((count) => {
        if (count > 0) {
          setSidebarToast(`Internet restored — synced ${count} queued handover(s)`);
          setTimeout(() => setSidebarToast(null), 3000);
          void loadRecords(activePatientIdRef.current);
        }
      });
    };
    window.addEventListener('online', handleOnline);
    return () => window.removeEventListener('online', handleOnline);
  }, [loadRecords]);

  // Listen to hash / popstate changes so scanned QR URLs open the Handover Record directly
  useEffect(() => {
    const syncRoute = () => {
      setScannedQrRoute(parseScannedRouteFromLocation());
    };
    window.addEventListener("hashchange", syncRoute);
    window.addEventListener("popstate", syncRoute);
    return () => {
      window.removeEventListener("hashchange", syncRoute);
      window.removeEventListener("popstate", syncRoute);
    };
  }, []);

  // Manage dark mode class on document.body for Hospital ED View (authenticated ED only)
  useEffect(() => {
    if (authUser?.role === 'ED') {
      document.body.classList.add('ed-dark-mode');
      setHasUnreadAlert(false);
    } else {
      document.body.classList.remove("ed-dark-mode");
    }

    return () => {
      document.body.classList.remove("ed-dark-mode");
    };
  }, [authUser?.role]);

  // When a dictation batch (1 or more interventions) is confirmed in Paramedic View:
  const handleBatchSealed = async (batch: SealedDictationBatch) => {
    const pid =
      batch.records[0]?.patientId || batch.handover?.patientId || activePatientIdRef.current;
    loadRecords(pid);
    const orderedBatch = sortRecordsByHLC(batch.records, 'asc');
    const primaryRecord = orderedBatch[0];
    if (!primaryRecord) return;
    const handoverRecord = batch.handover || (await getLatestHandoverForPatient(pid));
    const fhirJson =
      orderedBatch.length > 1
        ? buildFHIRBundle(orderedBatch)
        : primaryRecord.fhirResource || buildFHIRMedicationAdministration(primaryRecord);
    const telemetryEvent: AmbulanceTelemetryEvent = {
      id: batch.captureGroupId,
      captureGroupId: batch.captureGroupId,
      timestamp: Date.now(),
      record: primaryRecord,
      records: orderedBatch,
      fhirJson,
      receivedAt: new Date().toISOString(),
      handoverRecord,
    };
    setIncomingAlert(telemetryEvent);
    setHasUnreadAlert(true);
  };

  // When user clicks "Accept & Reconcile" in Hospital ED View:
  const handleAcknowledgeAlert = () => {
    setIncomingAlert(null);
    setHasUnreadAlert(false);
    loadRecords(activePatientIdRef.current);
  };

  const handleSelectPatient = async (patientId: string) => {
    setPendingPatientDraft(null);
    await persistActivePatientId(patientId);
    await loadRecords(patientId);
  };

  const handleCreatePatient = async () => {
    setPendingPatientDraft(null);
    const newPatient = await createPatient();
    await loadRecords(newPatient.id);
    setSidebarToast(`Created ${newPatient.id} (${newPatient.encounterId})`);
    setTimeout(() => setSidebarToast(null), 2600);
  };

  const handleCreateEncounter = async () => {
    if (!activePatient) return;
    const updated = await createEncounterForPatient(activePatient.id);
    await loadRecords(updated.id);
    setSidebarToast(`Started new encounter ${updated.encounterId} for ${updated.id}`);
    setTimeout(() => setSidebarToast(null), 2600);
  };

  const handleStartNewShift = async () => {
    const freshShift = await startShift();
    const freshPatient = await createPatient();
    setActiveShift(freshShift);
    await loadRecords(freshPatient.id);
    setSidebarToast(`Started ${freshShift.shiftId}`);
    setTimeout(() => setSidebarToast(null), 3000);
  };

  const handleConfirmEndShift = async () => {
    if (!activeShift) return;
    setIsEndingShift(true);
    try {
      const summary = await endShift(activeShift.shiftId);
      setShowEndShiftModal(false);
      const freshShift = await startShift();
      const freshPatient = await createPatient();
      setActiveShift(freshShift);
      await loadRecords(freshPatient.id);
      setSidebarToast(
        `Closed ${summary.closedShift?.shiftId ?? 'shift'} (${summary.clearedPatientCount} shift charts cleared; ${summary.preservedHospitalCount} ED records preserved).`
      );
      setTimeout(() => setSidebarToast(null), 4500);
    } finally {
      setIsEndingShift(false);
    }
  };

  const scrollToWorkspaceSection = (tab: TabType) => {
    setActiveTab(tab);
    const idMap: Record<TabType, string> = {
      capture: 'section-voice-capture',
      clinical: 'section-patient-info',
      runsheet: 'section-verified-runsheet',
    };
    const el = typeof document !== 'undefined' ? document.getElementById(idMap[tab]) : null;
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  const handleSelectViewMode = (mode: ViewMode) => {
    setViewMode(mode);
    setIsSidebarOpen(false);
    setScannedQrRoute("");
    if (
      typeof window !== "undefined" &&
      (window.location.hash.startsWith("#/handover") ||
        window.location.hash.startsWith("#/emergency-record"))
    ) {
      window.history.replaceState(null, "", window.location.pathname || "/");
    }
  };

  const handleExportRunSheet = () => {
    if (records.length === 0) return;
    exportFHIRJson(records);
  };

  const handleCopyRunSheet = async () => {
    if (records.length === 0) return;
    try {
      await navigator.clipboard.writeText(formatRunSheetSummary(records));
      setSidebarToast("Handover summary copied to clipboard");
      setTimeout(() => setSidebarToast(null), 2600);
    } catch (err) {
      console.error("Clipboard copy failed:", err);
    }
  };

  const handleLogout = async () => {
    await signOutSession().catch(() => undefined);
    await firebaseLogout();
    setNeedsReverification(false);
    setPermissionBanner(null);
    if (typeof window !== 'undefined') {
      window.location.hash = '';
    }
  };

  const activePatient = patients.find((p) => p.id === activePatientId) || patients[0] || null;
  const isHospital = authUser?.role === 'ED';

  if (authChecking || !authUser) {
    return null;
  }

  if (scannedQrRoute) {
    if (authUser.role !== 'ED') {
      return (
        <div className="min-h-screen bg-slate-100 flex items-center justify-center p-4">
          <div className="max-w-md w-full bg-white border border-rose-200 rounded-2xl p-6 space-y-3 text-center">
            <AlertTriangle className="w-8 h-8 text-rose-600 mx-auto" />
            <h2 className="text-base font-bold text-slate-900">Access Denied</h2>
            <p className="text-xs text-slate-600">
              Scanning and opening ED handover links requires an Emergency Department account.
            </p>
            <button
              type="button"
              onClick={() => handleSelectViewMode('paramedic')}
              className="px-4 py-2 rounded-lg bg-teal-600 text-white text-xs font-bold"
            >
              Return to Paramedic Workspace
            </button>
          </div>
        </div>
      );
    }
    return (
      <ScannedHandoverPage
        scanInput={scannedQrRoute}
        onReturnToApp={() => handleSelectViewMode("hospital")}
      />
    );
  }

  return (
    <div
      className={`min-h-screen flex flex-col font-sans transition-colors duration-300 ${
        isHospital
          ? "bg-[#06090F] text-slate-100 telemetry-grid selection:bg-teal-900/80 selection:text-teal-100"
          : "clinical-canvas text-slate-900 selection:bg-teal-100 selection:text-teal-950"
      }`}
    >
      {/* Top Header with Authenticated User, Role Badge & Logout */}
      <Header
        viewMode={isHospital ? 'hospital' : 'paramedic'}
        authenticatedUser={authUser}
        needsReverification={needsReverification}
        onLogout={() => void handleLogout()}
        isSidebarOpen={isSidebarOpen}
        onToggleSidebar={isHospital ? undefined : () => setIsSidebarOpen((prev) => !prev)}
      />

      {permissionBanner && (
        <div
          id="route-permission-banner"
          role="alert"
          className="bg-rose-600 text-white text-xs font-semibold px-4 py-2 flex items-center justify-between gap-2 print:hidden"
        >
          <span>{permissionBanner}</span>
          <button
            type="button"
            onClick={() => setPermissionBanner(null)}
            className="underline text-[11px]"
          >
            Dismiss
          </button>
        </div>
      )}

      {sidebarToast && (
        <div className="fixed bottom-20 md:bottom-6 right-4 sm:right-6 z-50 bg-slate-900 text-white text-xs font-semibold px-4 py-2.5 rounded-xl shadow-xl border border-slate-700 animate-fade-in">
          {sidebarToast}
        </div>
      )}

      {/* Main Container */}
      {isHospital ? (
        /* HOSPITAL ED CLINICAL MONITOR VIEW */
        <main className="flex-1 w-full">
          <HospitalDashboard
            onSwitchToParamedic={() => handleSelectViewMode("paramedic")}
            incomingAlert={incomingAlert}
            onAcknowledgeAlert={handleAcknowledgeAlert}
            authenticatedUser={authUser}
          />
        </main>
      ) : (
        /* PARAMEDIC PREHOSPITAL FIELD VIEW (Full-Width Workspace) */
        <div className="flex-1 flex flex-col w-full">
          {/* Collapsible Slide-Over Drawer + Mobile Bottom Dock */}
          <Navigation
            activeTab={activeTab}
            onSelectTab={scrollToWorkspaceSection}
            recordCount={records.length}
            viewMode={viewMode}
            onSelectViewMode={handleSelectViewMode}
            hasIncomingAlert={hasUnreadAlert}
            isOpen={isSidebarOpen}
            onClose={() => setIsSidebarOpen(false)}
            onExportRunSheet={handleExportRunSheet}
            onCopyRunSheet={handleCopyRunSheet}
            patients={patients}
            activePatientId={activePatientId}
            patientEntryCounts={patientEntryCounts}
            onSelectPatient={handleSelectPatient}
            onCreatePatient={handleCreatePatient}
          />

          {/* Compact Paramedic Shift & Patient Control Bar */}
          <div className="px-3 sm:px-6 lg:px-8 pt-3 w-full max-w-[1440px] mx-auto space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2.5 bg-white border border-slate-200 rounded-xl px-3.5 py-2 shadow-sm">
              <div className="flex flex-wrap items-center gap-2">
                {activeShift && (
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 text-slate-700 text-xs font-semibold border border-slate-200">
                    <Clock className="w-3.5 h-3.5 text-teal-600" />
                    <span className="font-mono">{activeShift.shiftId}</span>
                    <span className="text-slate-400">·</span>
                    <span>
                      Started{' '}
                      {new Date(activeShift.startedAt).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                  </span>
                )}

                <div className="flex items-center gap-1.5">
                  <label htmlFor="paramedic-patient-select" className="sr-only">
                    Active Patient
                  </label>
                  <select
                    id="paramedic-patient-select"
                    value={activePatientId}
                    onChange={(e) => void handleSelectPatient(e.target.value)}
                    className="h-8 rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-500"
                  >
                    {patients.map((pt) => (
                      <option key={pt.id} value={pt.id}>
                        {pt.id} · {pt.label} ({pt.encounterId})
                      </option>
                    ))}
                  </select>

                  <button
                    id="btn-bar-new-patient"
                    type="button"
                    onClick={() => void handleCreatePatient()}
                    className="inline-flex items-center gap-1 h-8 px-2.5 rounded-lg bg-teal-600 hover:bg-teal-700 text-white text-xs font-semibold transition-colors"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>New Patient</span>
                  </button>

                  {activePatient && (
                    <button
                      id="btn-bar-new-encounter"
                      type="button"
                      onClick={() => void handleCreateEncounter()}
                      title="Start another encounter for the selected patient"
                      className="inline-flex items-center gap-1 h-8 px-2.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-300 text-xs font-semibold transition-colors"
                    >
                      <RefreshCw className="w-3 h-3" />
                      <span>New Encounter</span>
                    </button>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-2">
                {activeShift ? (
                  <button
                    id="btn-end-shift"
                    type="button"
                    onClick={() => setShowEndShiftModal(true)}
                    className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-semibold transition-colors"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    <span>End Shift</span>
                  </button>
                ) : (
                  <button
                    id="btn-start-shift"
                    type="button"
                    onClick={() => void handleStartNewShift()}
                    className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-teal-600 hover:bg-teal-700 text-white text-xs font-semibold transition-colors"
                  >
                    <Clock className="w-3.5 h-3.5" />
                    <span>Start Shift</span>
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Unified Top-to-Bottom A–E Paramedic Workspace */}
          <main className="flex-1 px-3 sm:px-6 lg:px-8 py-4 sm:py-5 w-full max-w-[1320px] mx-auto space-y-5 pb-24 md:pb-10">
            {isLoading ? (
              <div className="flex flex-col items-center justify-center py-24 text-slate-500">
                <div className="w-8 h-8 border-2 border-teal-600 border-t-transparent rounded-full animate-spin mb-3" />
                <p className="text-xs font-semibold tracking-wide text-slate-600">
                  Opening patient chart...
                </p>
              </div>
            ) : (
              <>
                {/* Step 1 — Patient Details & Optional Vitals */}
                <section id="section-patient-info" className="scroll-mt-20 space-y-2.5">
                  <div className="flex items-center gap-2 px-1">
                    <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-[#0F766E] text-white text-[10px] font-bold">
                      1
                    </span>
                    <h2 className="text-xs font-bold uppercase tracking-wider text-slate-700">
                      Patient Details
                    </h2>
                  </div>
                  <ParamedicPatientInfoSection
                    key={`pat-info-${activePatient?.id ?? 'none'}-${activePatient?.encounterId ?? 'none'}`}
                    activePatient={activePatient}
                    pendingPatientDraft={pendingPatientDraft}
                    onUpdatePendingPatientDraft={handleUpdatePendingPatientDraft}
                    onProfileUpdated={() => loadRecords(activePatientId)}
                  />
                  <div id="section-vitals" className="scroll-mt-20">
                    <ParamedicVitalsSection
                      key={`vitals-${activePatient?.id ?? 'none'}-${activePatient?.encounterId ?? 'none'}`}
                      activePatient={activePatient}
                      onVitalsUpdated={() => loadRecords(activePatientId)}
                    />
                  </div>
                </section>

                {/* Step 2 — Clinical Documentation (Voice & Extraction) */}
                <section id="section-voice-capture" className="scroll-mt-20 space-y-2.5">
                  <div className="flex items-center gap-2 px-1">
                    <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-[#0F766E] text-white text-[10px] font-bold">
                      2
                    </span>
                    <h2 className="text-xs font-bold uppercase tracking-wider text-slate-700">
                      Clinical Documentation
                    </h2>
                  </div>
                  <CaptureTab
                    key={`capture-${activePatient?.id ?? 'none'}-${activePatient?.encounterId ?? 'none'}`}
                    activePatient={activePatient}
                    pendingPatientDraft={pendingPatientDraft}
                    onPendingPatientDraftChange={setPendingPatientDraft}
                    onBatchSealed={handleBatchSealed}
                    onNavigateToHospital={() => handleSelectViewMode('hospital')}
                    onNavigateToRunSheet={() => scrollToWorkspaceSection('runsheet')}
                    onNavigateToClinicalInfo={() => scrollToWorkspaceSection('clinical')}
                    recordCount={records.length}
                    embeddedUnifiedMode={true}
                  />
                </section>

                {/* Step 3 — Patient Handover (Unified 3-Channel Hub) */}
                <section id="section-three-channel-transfer" className="scroll-mt-20 space-y-2.5">
                  <div id="section-verified-runsheet" className="flex items-center gap-2 px-1 scroll-mt-20">
                    <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-[#0F766E] text-white text-[10px] font-bold">
                      3
                    </span>
                    <h2 className="text-xs font-bold uppercase tracking-wider text-slate-700">
                      Patient Handover
                    </h2>
                  </div>
                  <ThreeChannelTransferPanel
                    activePatient={activePatient}
                    records={records}
                    onHandoverDispatched={() => {
                      setHasUnreadAlert(true);
                      void loadRecords(activePatientId);
                    }}
                  />
                </section>
              </>
            )}
          </main>

          {/* End Shift Confirmation Modal */}
          {showEndShiftModal && (
            <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
              <div className="bg-white border border-slate-200 rounded-2xl max-w-md w-full p-5 shadow-2xl space-y-4">
                <div className="flex items-start gap-3">
                  <div className="w-10 h-10 rounded-xl bg-rose-100 text-rose-600 flex items-center justify-center shrink-0">
                    <AlertTriangle className="w-5 h-5" />
                  </div>
                  <div>
                    <h3 className="text-base font-bold text-slate-900">
                      End Paramedic Shift?
                    </h3>
                    <p className="text-xs text-slate-600 mt-1 leading-relaxed">
                      Ending shift <strong className="font-mono">{activeShift?.shiftId}</strong> closes all active shift patient charts on this paramedic device and starts a clean shift. Records already accepted by the Emergency Department remain permanently preserved in Hospital Accepted Records.
                    </p>
                  </div>
                </div>
                <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
                  <button
                    type="button"
                    disabled={isEndingShift}
                    onClick={() => setShowEndShiftModal(false)}
                    className="px-3.5 py-2 rounded-lg border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    Cancel
                  </button>
                  <button
                    id="btn-confirm-end-shift"
                    type="button"
                    disabled={isEndingShift}
                    onClick={() => void handleConfirmEndShift()}
                    className="px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold"
                  >
                    {isEndingShift ? 'Closing Shift...' : 'Confirm End Shift'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default App;
