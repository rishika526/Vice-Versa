import React from 'react';
import { Wifi, WifiOff, Activity, Ambulance, MonitorDot, Stethoscope, Menu, X } from 'lucide-react';
import { useNetworkStatus } from '../lib/useNetworkStatus';
import type { ViewMode } from '../lib/types';

interface HeaderProps {
  viewMode: ViewMode;
  onSelectViewMode: (mode: ViewMode) => void;
  hasIncomingAlert?: boolean;
  isSidebarOpen?: boolean;
  onToggleSidebar?: () => void;
}

export const Header: React.FC<HeaderProps> = ({
  viewMode,
  onSelectViewMode,
  hasIncomingAlert,
  isSidebarOpen = false,
  onToggleSidebar,
}) => {
  const { isOnline } = useNetworkStatus();
  const isHospital = viewMode === 'hospital';

  return (
    <header
      className={`h-14 sm:h-16 border-b sticky top-0 z-30 transition-colors duration-300 backdrop-blur-xl ${
        isHospital
          ? 'bg-[#070B13]/90 border-white/[0.08] text-slate-100 shadow-[0_4px_24px_rgba(0,0,0,0.45)]'
          : 'bg-white/90 border-slate-200/80 text-slate-900 shadow-[0_1px_12px_rgba(15,23,42,0.04)]'
      }`}
    >
      <div className="max-w-[1480px] h-full mx-auto px-3 sm:px-6 lg:px-8 flex items-center justify-between gap-2 sm:gap-3">
        {/* Top-Left Sidebar Toggle + Clinical Brand Crest */}
        <div className="flex items-center gap-2 sm:gap-2.5 min-w-0">
          {!isHospital && onToggleSidebar && (
            <button
              id="btn-toggle-sidebar"
              type="button"
              onClick={onToggleSidebar}
              aria-expanded={isSidebarOpen}
              aria-controls="paramedic-sidebar-drawer"
              aria-label={isSidebarOpen ? 'Close navigation menu' : 'Open navigation menu'}
              title={isSidebarOpen ? 'Close menu' : 'Open menu'}
              className={`w-9 h-9 sm:w-10 sm:h-10 rounded-xl flex items-center justify-center flex-shrink-0 border transition-all duration-200 active:scale-95 ${
                isSidebarOpen
                  ? 'bg-teal-50 border-teal-300 text-teal-700 shadow-sm'
                  : 'bg-slate-50/90 hover:bg-slate-100 border-slate-200/90 text-slate-600 hover:text-slate-900'
              }`}
            >
              {isSidebarOpen ? (
                <X className="w-4 h-4 sm:w-[18px] sm:h-[18px] stroke-[2.2]" />
              ) : (
                <Menu className="w-4 h-4 sm:w-[18px] sm:h-[18px] stroke-[2.2]" />
              )}
            </button>
          )}

          <div
            className={`w-9 h-9 sm:w-10 sm:h-10 rounded-xl flex items-center justify-center flex-shrink-0 transition-all ${
              isHospital
                ? 'bg-gradient-to-br from-teal-500/20 to-cyan-500/10 border border-teal-400/30 shadow-[0_0_20px_rgba(20,184,166,0.18)]'
                : 'bg-gradient-to-br from-teal-600 to-cyan-700 shadow-md shadow-teal-700/20 ring-1 ring-teal-500/20'
            }`}
          >
            <Activity className={`w-4 h-4 sm:w-5 sm:h-5 stroke-[2.4] ${isHospital ? 'text-teal-300' : 'text-white'}`} />
          </div>

          <div className="min-w-0">
            <div className="flex items-center gap-1.5 sm:gap-2">
              <span
                className={`font-display text-base sm:text-xl font-extrabold tracking-tight ${
                  isHospital ? 'text-white' : 'text-slate-900'
                }`}
              >
                F2R
              </span>
              <span
                className={`hidden xs:inline-block text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full border ${
                  isHospital
                    ? 'bg-teal-500/10 text-teal-300 border-teal-500/30'
                    : 'bg-teal-50 text-teal-700 border-teal-200/80'
                }`}
              >
                {isHospital ? 'ED Receiving' : 'EMS Care'}
              </span>
            </div>
            <p
              className={`text-[11px] font-medium hidden lg:block tracking-tight truncate ${
                isHospital ? 'text-slate-400' : 'text-slate-500'
              }`}
            >
              {isHospital
                ? 'Emergency Department Inbound Handover Board'
                : 'Rapid voice-to-chart prehospital documentation'}
            </p>
          </div>
        </div>

        {/* Center Segmented Care Setting Switch */}
        <div className="flex items-center">
          <div
            id="view-mode-toggle"
            className={`flex items-center p-1 rounded-2xl border transition-all ${
              isHospital
                ? 'bg-[#0C121E] border-white/[0.08] shadow-inner'
                : 'bg-slate-100/90 border-slate-200/80 shadow-inner'
            }`}
          >
            <button
              id="toggle-view-paramedic"
              onClick={() => onSelectViewMode('paramedic')}
              className={`px-2.5 sm:px-3.5 py-1.5 rounded-xl text-xs font-semibold transition-all duration-200 flex items-center gap-1.5 min-h-[32px] ${
                viewMode === 'paramedic'
                  ? 'bg-white text-teal-800 shadow-sm ring-1 ring-slate-200/80 font-bold'
                  : isHospital
                  ? 'text-slate-400 hover:text-slate-200'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Ambulance className={`w-3.5 h-3.5 ${viewMode === 'paramedic' ? 'text-teal-600' : ''}`} />
              <span className="hidden sm:inline">Paramedic</span>
              <span className="sm:hidden">Medic</span>
            </button>

            <button
              id="toggle-view-hospital"
              onClick={() => onSelectViewMode('hospital')}
              className={`px-2.5 sm:px-3.5 py-1.5 rounded-xl text-xs font-semibold transition-all duration-200 flex items-center gap-1.5 relative min-h-[32px] ${
                viewMode === 'hospital'
                  ? 'bg-gradient-to-r from-teal-500/20 to-cyan-500/15 text-teal-200 shadow-sm ring-1 ring-teal-400/40 font-bold'
                  : isHospital
                  ? 'text-slate-400 hover:text-slate-200'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <MonitorDot className={`w-3.5 h-3.5 ${viewMode === 'hospital' ? 'text-teal-300' : 'text-teal-600'}`} />
              <span className="hidden sm:inline">Emergency Dept</span>
              <span className="sm:hidden">ED Bay</span>
              {hasIncomingAlert && (
                <span className="flex h-2.5 w-2.5 absolute -top-0.5 -right-0.5">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75" />
                  <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-amber-400" />
                </span>
              )}
            </button>
          </div>
        </div>

        {/* Right Clinical Context & Minimal Signal Indicator */}
        <div className="flex items-center gap-2 flex-shrink-0">
          <div
            id="status-pill"
            className={`inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-full text-[11px] font-semibold border transition-all ${
              isHospital
                ? isOnline
                  ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/25'
                  : 'bg-amber-500/10 text-amber-300 border-amber-500/30'
                : isOnline
                ? 'bg-emerald-50/90 text-emerald-800 border-emerald-200/80'
                : 'bg-amber-50 text-amber-800 border-amber-200'
            }`}
            title={isOnline ? 'Connected to hospital dispatch' : 'No cellular signal — entries saved'}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                isOnline ? 'bg-emerald-500 animate-pulse' : 'bg-amber-500'
              }`}
            />
            {isOnline ? (
              <span className="flex items-center gap-1">
                <Wifi className="w-3.5 h-3.5 text-emerald-500" />
                <span className="hidden sm:inline">Connected</span>
              </span>
            ) : (
              <span className="flex items-center gap-1">
                <WifiOff className="w-3.5 h-3.5 text-amber-500" />
                <span className="hidden sm:inline">No Signal</span>
              </span>
            )}
          </div>

          <div
            id="hlc-sync-badge"
            className={`hidden md:flex items-center gap-1.5 text-[11px] font-semibold px-3 py-1.5 rounded-full border transition-all ${
              isHospital
                ? 'bg-white/[0.04] border-white/[0.1] text-teal-300'
                : 'bg-teal-50/80 border-teal-200/80 text-teal-800'
            }`}
          >
            <Stethoscope className={`w-3.5 h-3.5 ${isHospital ? 'text-teal-400' : 'text-teal-600'}`} />
            <span>{isHospital ? 'Trauma Bay 1' : 'MEDIC-04'}</span>
          </div>
        </div>
      </div>
    </header>
  );
};
