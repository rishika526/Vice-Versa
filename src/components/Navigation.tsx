import React, { useEffect } from 'react';
import {
  Mic,
  ClipboardList,
  Shield,
  MonitorDot,
  Stethoscope,
  X,
  Download,
  Copy,
  Activity,
  UserPlus,
  UserCheck,
  User,
} from 'lucide-react';
import type { PatientEncounter, ViewMode } from '../lib/types';

export type TabType = 'capture' | 'runsheet';

interface NavigationProps {
  activeTab: TabType;
  onSelectTab: (tab: TabType) => void;
  recordCount: number;
  viewMode: ViewMode;
  onSelectViewMode: (mode: ViewMode) => void;
  hasIncomingAlert?: boolean;
  isOpen: boolean;
  onClose: () => void;
  onExportRunSheet?: () => void;
  onCopyRunSheet?: () => void;
  patients?: PatientEncounter[];
  activePatientId?: string;
  patientEntryCounts?: Record<string, number>;
  onSelectPatient?: (patientId: string) => void;
  onCreatePatient?: () => void;
}

export const Navigation: React.FC<NavigationProps> = ({
  activeTab,
  onSelectTab,
  recordCount,
  viewMode,
  onSelectViewMode,
  hasIncomingAlert,
  isOpen,
  onClose,
  onExportRunSheet,
  onCopyRunSheet,
  patients = [],
  activePatientId,
  patientEntryCounts = {},
  onSelectPatient,
  onCreatePatient,
}) => {
  const isHospital = viewMode === 'hospital';

  // Close drawer on Escape key
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  const handleSelectWorkflowTab = (tab: TabType) => {
    onSelectTab(tab);
    onClose();
  };

  return (
    <>
      {/* Collapsible Slide-Over Workflow Drawer (Closed by Default) */}
      <div
        aria-hidden={!isOpen}
        className={`fixed inset-0 z-50 transition-all duration-300 ${
          isOpen ? 'opacity-100 pointer-events-auto visible' : 'opacity-0 pointer-events-none invisible'
        }`}
      >
        {/* Backdrop Overlay */}
        <div
          id="sidebar-backdrop"
          onClick={onClose}
          className={`fixed inset-0 bg-slate-900/40 backdrop-blur-sm transition-opacity duration-300 ${
            isOpen ? 'opacity-100' : 'opacity-0'
          }`}
        />

        {/* Slide-Over Panel */}
        <aside
          id="paramedic-sidebar-drawer"
          role="dialog"
          aria-modal={isOpen}
          aria-label="Paramedic Workflow Navigation"
          className={`fixed top-0 left-0 bottom-0 w-72 max-w-[85vw] bg-white/95 backdrop-blur-xl border-r border-slate-200/90 text-slate-800 shadow-2xl flex flex-col transition-transform duration-300 ease-out ${
            isOpen ? 'translate-x-0' : '-translate-x-full'
          }`}
        >
          {/* Drawer Header */}
          <div className="h-14 sm:h-16 px-4 border-b border-slate-200/80 flex items-center justify-between flex-shrink-0">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-teal-600 to-cyan-700 flex items-center justify-center shadow-sm">
                <Activity className="w-4 h-4 text-white stroke-[2.4]" />
              </div>
              <div>
                <div className="font-display text-sm font-bold text-slate-900 leading-tight">
                  Workflow Menu
                </div>
                <div className="text-[11px] font-medium text-slate-500 leading-tight">
                  MEDIC-04 · Chart Navigation
                </div>
              </div>
            </div>

            <button
              id="btn-close-sidebar"
              type="button"
              onClick={onClose}
              aria-label="Close navigation menu"
              className="w-8 h-8 rounded-lg bg-slate-100/80 hover:bg-slate-200/80 text-slate-500 hover:text-slate-900 flex items-center justify-center transition-colors active:scale-95"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Drawer Body */}
          <div className="flex-1 overflow-y-auto p-4 flex flex-col justify-between gap-4">
            <div className="space-y-4">
              {/* Multi-Patient Switcher (Compact inside drawer) */}
              {patients.length > 0 && (
                <div className="pb-3.5 border-b border-slate-200/70 space-y-2">
                  <div className="flex items-center justify-between px-1">
                    <span className="text-[10px] font-bold uppercase tracking-widest text-slate-400">
                      Patients ({patients.length})
                    </span>
                    {onCreatePatient && (
                      <button
                        id="btn-new-patient"
                        type="button"
                        onClick={() => {
                          onCreatePatient();
                          onClose();
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-teal-50 hover:bg-teal-100 text-teal-800 border border-teal-200/90 text-[11px] font-bold transition-all active:scale-95"
                      >
                        <UserPlus className="w-3 h-3 text-teal-600" />
                        <span>+ New Patient</span>
                      </button>
                    )}
                  </div>

                  <div className="space-y-1 max-h-40 overflow-y-auto pr-0.5">
                    {patients.map((patient) => {
                      const isActive = patient.id === activePatientId;
                      const count = patientEntryCounts[patient.id] || 0;
                      const startedTime = new Date(patient.createdAt).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      });

                      return (
                        <button
                          key={patient.id}
                          id={`patient-select-${patient.id}`}
                          type="button"
                          onClick={() => {
                            onSelectPatient?.(patient.id);
                            onClose();
                          }}
                          className={`w-full flex items-center justify-between px-3 py-2 rounded-xl text-left transition-all text-xs ${
                            isActive
                              ? 'bg-teal-50/90 text-teal-950 border border-teal-300/90 shadow-sm'
                              : 'bg-slate-50/70 hover:bg-slate-100 text-slate-700 border border-slate-200/70'
                          }`}
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <div
                              className={`w-7 h-7 rounded-lg flex items-center justify-center flex-shrink-0 ${
                                isActive
                                  ? 'bg-teal-600 text-white'
                                  : 'bg-white border border-slate-200 text-slate-500'
                              }`}
                            >
                              {isActive ? (
                                <UserCheck className="w-3.5 h-3.5" />
                              ) : (
                                <User className="w-3.5 h-3.5" />
                              )}
                            </div>
                            <div className="min-w-0">
                              <div className="font-semibold text-xs truncate">
                                {patient.label}
                              </div>
                              <div className="text-[10px] text-slate-500 font-mono tabular-nums truncate">
                                {patient.id} · {startedTime}
                              </div>
                            </div>
                          </div>

                          <span
                            className={`text-[11px] font-bold tabular-nums px-2 py-0.5 rounded-full flex-shrink-0 ${
                              isActive
                                ? 'bg-teal-600 text-white'
                                : 'bg-white border border-slate-200 text-slate-600'
                            }`}
                          >
                            {count}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Paramedic Workflow Links */}
              <div className="space-y-2">
                <span className="text-[10px] font-bold uppercase tracking-widest text-slate-400 block px-1">
                  Paramedic Workflow
                </span>

                <button
                  id="nav-tab-capture-desktop"
                  type="button"
                  onClick={() => handleSelectWorkflowTab('capture')}
                  className={`w-full flex items-center gap-3 px-3.5 py-3 rounded-xl font-medium text-sm transition-all duration-200 text-left ${
                    activeTab === 'capture'
                      ? 'bg-teal-600 text-white shadow-md shadow-teal-700/20'
                      : 'text-slate-700 hover:bg-slate-100/90 hover:text-slate-900 border border-transparent hover:border-slate-200/70'
                  }`}
                >
                  <div
                    className={`p-2 rounded-lg transition-colors ${
                      activeTab === 'capture'
                        ? 'bg-white/15 text-white'
                        : 'bg-slate-100 text-slate-500'
                    }`}
                  >
                    <Mic className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <div className={`font-semibold text-sm ${activeTab === 'capture' ? 'text-white' : 'text-slate-900'}`}>
                      Capture Note
                    </div>
                    <div className={`text-[11px] truncate ${activeTab === 'capture' ? 'text-teal-100' : 'text-slate-500'}`}>
                      Voice & clinical entry
                    </div>
                  </div>
                </button>

                <button
                  id="nav-tab-runsheet-desktop"
                  type="button"
                  onClick={() => handleSelectWorkflowTab('runsheet')}
                  className={`w-full flex items-center justify-between px-3.5 py-3 rounded-xl font-medium text-sm transition-all duration-200 text-left ${
                    activeTab === 'runsheet'
                      ? 'bg-teal-600 text-white shadow-md shadow-teal-700/20'
                      : 'text-slate-700 hover:bg-slate-100/90 hover:text-slate-900 border border-transparent hover:border-slate-200/70'
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div
                      className={`p-2 rounded-lg transition-colors ${
                        activeTab === 'runsheet'
                          ? 'bg-white/15 text-white'
                          : 'bg-slate-100 text-slate-500'
                      }`}
                    >
                      <ClipboardList className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                      <div className={`font-semibold text-sm ${activeTab === 'runsheet' ? 'text-white' : 'text-slate-900'}`}>
                        Verified Run-sheet
                      </div>
                      <div className={`text-[11px] truncate ${activeTab === 'runsheet' ? 'text-teal-100' : 'text-slate-500'}`}>
                        Treatment timeline
                      </div>
                    </div>
                  </div>

                  <span
                    className={`text-xs font-bold tabular-nums px-2 py-0.5 rounded-full flex-shrink-0 ${
                      activeTab === 'runsheet'
                        ? 'bg-white text-teal-800'
                        : recordCount > 0
                        ? 'bg-teal-50 text-teal-800 border border-teal-200'
                        : 'bg-slate-100 text-slate-500 border border-slate-200/80'
                    }`}
                  >
                    {recordCount}
                  </span>
                </button>
              </div>

              {/* Run-Sheet Quick Options */}
              <div className="pt-3 border-t border-slate-200/70 space-y-1.5">
                <span className="text-[10px] font-bold uppercase tracking-widest text-slate-400 block px-1 mb-1">
                  Run-Sheet Options
                </span>

                <button
                  id="sidebar-action-export"
                  type="button"
                  disabled={recordCount === 0}
                  onClick={() => {
                    onExportRunSheet?.();
                    onClose();
                  }}
                  className={`w-full flex items-center gap-2.5 px-3 py-2.5 rounded-xl text-xs font-semibold transition-all text-left ${
                    recordCount > 0
                      ? 'text-slate-700 hover:bg-slate-100 hover:text-slate-900 border border-slate-200/70 bg-slate-50/70'
                      : 'text-slate-400 bg-slate-50/50 border border-slate-100 cursor-not-allowed'
                  }`}
                >
                  <Download className={`w-3.5 h-3.5 ${recordCount > 0 ? 'text-teal-600' : 'text-slate-400'}`} />
                  <span>Export Clinical Record</span>
                </button>

                <button
                  id="sidebar-action-copy"
                  type="button"
                  disabled={recordCount === 0}
                  onClick={() => {
                    onCopyRunSheet?.();
                    onClose();
                  }}
                  className={`w-full flex items-center gap-2.5 px-3 py-2.5 rounded-xl text-xs font-semibold transition-all text-left ${
                    recordCount > 0
                      ? 'text-slate-700 hover:bg-slate-100 hover:text-slate-900 border border-slate-200/70 bg-slate-50/70'
                      : 'text-slate-400 bg-slate-50/50 border border-slate-100 cursor-not-allowed'
                  }`}
                >
                  <Copy className={`w-3.5 h-3.5 ${recordCount > 0 ? 'text-teal-600' : 'text-slate-400'}`} />
                  <span>Copy Handover Summary</span>
                </button>
              </div>

              {/* Active Unit Summary */}
              <div className="rounded-2xl bg-slate-50/90 border border-slate-200/80 p-3.5 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[10px] uppercase tracking-wider font-bold text-slate-500 flex items-center gap-1.5">
                    <Stethoscope className="w-3.5 h-3.5 text-teal-600" />
                    Active Unit
                  </span>
                  <span className="inline-flex items-center gap-1 text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                    On Duty
                  </span>
                </div>
                <div className="font-display text-xs font-bold text-slate-900">MEDIC-04 · ALS Rescue</div>
                <div className="text-[11px] text-slate-500 flex items-center justify-between pt-1.5 border-t border-slate-200/70">
                  <span>Destination</span>
                  <span className="font-semibold text-teal-700">Trauma Bay 1</span>
                </div>
              </div>
            </div>

            {/* Clinical Safety Reminder */}
            <div className="pt-3 border-t border-slate-200/70">
              <div className="rounded-2xl p-3.5 border bg-gradient-to-br from-teal-50/70 to-slate-50 border-teal-200/70 text-slate-600">
                <div className="flex items-center gap-1.5 text-xs font-bold text-slate-800 mb-1">
                  <Shield className="w-4 h-4 text-teal-600 flex-shrink-0" />
                  <span>Clinical Safety</span>
                </div>
                <p className="text-[11px] leading-relaxed">
                  Review medication or procedure details before confirming each entry.
                </p>
              </div>
            </div>
          </div>
        </aside>
      </div>

      {/* Mobile Native-App Floating Bottom Dock */}
      <nav
        aria-label="Mobile Navigation"
        className={`md:hidden fixed bottom-0 left-0 right-0 z-40 pb-safe shadow-[0_-8px_28px_rgba(15,23,42,0.12)] backdrop-blur-xl border-t transition-colors ${
          isHospital
            ? 'bg-[#070B13]/95 border-white/[0.08] text-slate-300'
            : 'bg-white/95 border-slate-200/80 text-slate-700'
        }`}
      >
        <div className="grid grid-cols-3 max-w-md mx-auto px-2 py-1.5">
          {/* Tab 1: Capture */}
          <button
            id="nav-tab-capture-mobile"
            type="button"
            onClick={() => {
              onSelectViewMode('paramedic');
              onSelectTab('capture');
              onClose();
            }}
            className={`flex flex-col items-center justify-center py-1 px-1 min-h-[52px] rounded-2xl transition-all active:scale-95 ${
              viewMode === 'paramedic' && activeTab === 'capture'
                ? 'text-teal-700 font-bold'
                : 'text-slate-500 hover:text-slate-800 font-medium'
            }`}
          >
            <div
              className={`px-3.5 py-1 rounded-full mb-0.5 transition-all ${
                viewMode === 'paramedic' && activeTab === 'capture'
                  ? 'bg-teal-100/90 text-teal-700'
                  : ''
              }`}
            >
              <Mic className="w-4 h-4" />
            </div>
            <span className="text-[11px] tracking-tight">Capture</span>
          </button>

          {/* Tab 2: Run-sheet */}
          <button
            id="nav-tab-runsheet-mobile"
            type="button"
            onClick={() => {
              onSelectViewMode('paramedic');
              onSelectTab('runsheet');
              onClose();
            }}
            className={`flex flex-col items-center justify-center py-1 px-1 min-h-[52px] rounded-2xl transition-all active:scale-95 relative ${
              viewMode === 'paramedic' && activeTab === 'runsheet'
                ? 'text-teal-700 font-bold'
                : 'text-slate-500 hover:text-slate-800 font-medium'
            }`}
          >
            <div
              className={`px-3.5 py-1 rounded-full mb-0.5 transition-all ${
                viewMode === 'paramedic' && activeTab === 'runsheet'
                  ? 'bg-teal-100/90 text-teal-700'
                  : ''
              }`}
            >
              <ClipboardList className="w-4 h-4" />
            </div>
            <div className="flex items-center gap-1">
              <span className="text-[11px] tracking-tight">Run-Sheet</span>
              {recordCount > 0 && (
                <span className="bg-teal-600 text-white text-[9px] font-bold tabular-nums px-1.5 rounded-full min-w-[16px] text-center">
                  {recordCount}
                </span>
              )}
            </div>
          </button>

          {/* Tab 3: Emergency Dept */}
          <button
            id="nav-tab-hospital-mobile"
            type="button"
            onClick={() => {
              onClose();
              onSelectViewMode('hospital');
            }}
            className={`flex flex-col items-center justify-center py-1 px-1 min-h-[52px] rounded-2xl transition-all active:scale-95 relative ${
              viewMode === 'hospital'
                ? 'text-teal-300 font-bold'
                : 'text-slate-500 hover:text-slate-800 font-medium'
            }`}
          >
            <div
              className={`px-3.5 py-1 rounded-full mb-0.5 transition-all ${
                viewMode === 'hospital'
                  ? 'bg-teal-500/20 text-teal-300 ring-1 ring-teal-400/40'
                  : ''
              }`}
            >
              <MonitorDot className="w-4 h-4" />
            </div>
            <div className="flex items-center gap-1">
              <span className="text-[11px] tracking-tight">ED Bay</span>
              {hasIncomingAlert && (
                <span className="w-2 h-2 rounded-full bg-amber-400 animate-ping" />
              )}
            </div>
          </button>
        </div>
      </nav>
    </>
  );
};
