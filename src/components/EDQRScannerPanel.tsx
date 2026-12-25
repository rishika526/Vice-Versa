import React, { useEffect, useId, useRef, useState } from 'react';
import { Html5Qrcode } from 'html5-qrcode';
import jsQR from 'jsqr';
import {
  AlertTriangle,
  Camera,
  CameraOff,
  CheckCircle2,
  ClipboardCheck,
  FileText,
  ImageUp,
  KeyRound,
  QrCode,
  ShieldCheck,
  X,
} from 'lucide-react';
import type {
  AuthenticatedClinician,
  UnifiedClinicalHandoverRecord,
} from '../lib/types';
import {
  getConfiguredSharedQRKeyBytes,
  getProvisionedQRKeySnapshot,
  provisionQRHandoverKey,
  provisionQRHandoverPassphrase,
  resolveEDScannedQR,
  type EDScannedQRResult,
} from '../lib/qrHandover';
import { recordEDQRScanIntoIncomingHub } from '../lib/handoverManager';
import { HandoverDocumentView } from './HandoverDocumentView';

interface EDQRScannerPanelProps {
  actor: AuthenticatedClinician;
  onReconcileScannedHandover: (
    handover: UnifiedClinicalHandoverRecord
  ) => Promise<UnifiedClinicalHandoverRecord | null>;
  onScannedIntoHub?: () => void;
}

async function decodeImageFileWithJsQR(file: File): Promise<string | null> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return null;
  }

  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = img.width;
          canvas.height = img.height;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            resolve(null);
            return;
          }
          ctx.drawImage(img, 0, 0);
          const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const code = jsQR(imageData.data, imageData.width, imageData.height, {
            inversionAttempts: 'attemptBoth',
          });
          resolve(code?.data ?? null);
        } catch {
          resolve(null);
        }
      };
      img.onerror = () => resolve(null);
      img.src = typeof reader.result === 'string' ? reader.result : '';
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

export const EDQRScannerPanel: React.FC<EDQRScannerPanelProps> = ({
  actor,
  onReconcileScannedHandover,
  onScannedIntoHub,
}) => {
  const reactId = useId().replace(/:/g, '');
  const readerElementId = `f2r-ed-qr-reader-${reactId}`;

  const scannerRef = useRef<Html5Qrcode | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [scannerOpen, setScannerOpen] = useState(false);
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraStarting, setCameraStarting] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [manualTextInput, setManualTextInput] = useState('');
  const [showManualFallback, setShowManualFallback] = useState(false);
  const [scannedResult, setScannedResult] = useState<EDScannedQRResult | null>(null);
  const [isReconcilingScan, setIsReconcilingScan] = useState(false);
  const [lastAttemptedPayload, setLastAttemptedPayload] = useState('');
  const [showKeyProvisionBox, setShowKeyProvisionBox] = useState(false);
  const [keyOrPassphraseInput, setKeyOrPassphraseInput] = useState('');
  const [keyFingerprint, setKeyFingerprint] = useState('');
  const [keyProvisionFeedback, setKeyProvisionFeedback] = useState<string | null>(null);

  const stopCameraSafely = async () => {
    const inst = scannerRef.current;
    scannerRef.current = null;
    if (inst) {
      try {
        if (inst.isScanning) {
          await inst.stop();
        }
      } catch {
        // ignore stop errors when camera was already closed
      }
      try {
        inst.clear();
      } catch {
        // ignore DOM cleanup errors
      }
    }
    setCameraActive(false);
    setCameraStarting(false);
  };

  useEffect(() => {
    getProvisionedQRKeySnapshot()
      .then((snap) => setKeyFingerprint(snap.fingerprint))
      .catch(() => undefined);
    return () => {
      void stopCameraSafely();
    };
  }, []);

  const handleDecodedPayload = async (rawPayload: string) => {
    setScanError(null);
    setKeyProvisionFeedback(null);
    setLastAttemptedPayload(rawPayload);
    try {
      let resolved: EDScannedQRResult;
      try {
        resolved = await resolveEDScannedQR({
          scanInput: rawPayload,
          actor,
        });
      } catch (firstErr) {
        // Seamless demo fallback: if this browser had a stale local random key cached,
        // auto-switch once to the configured shared AES-256-GCM agency key and retry.
        const sharedKey = getConfiguredSharedQRKeyBytes();
        if (!sharedKey) throw firstErr;
        provisionQRHandoverKey(sharedKey, { source: 'admin-provisioned' });
        resolved = await resolveEDScannedQR({
          scanInput: rawPayload,
          actor,
        });
        getProvisionedQRKeySnapshot()
          .then((snap) => setKeyFingerprint(snap.fingerprint))
          .catch(() => undefined);
      }
      await recordEDQRScanIntoIncomingHub(resolved.handover, resolved.tokenId);
      onScannedIntoHub?.();
      setScannedResult(resolved);
      setManualTextInput('');
      setLastAttemptedPayload('');
      await stopCameraSafely();
      setScannerOpen(false);
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Invalid or unreadable QR code: unable to decode patient handover.';
      setScannedResult(null);
      setScanError(msg);
    }
  };

  const handleProvisionAgencyKey = async () => {
    const val = keyOrPassphraseInput.trim();
    if (!val) return;
    setKeyProvisionFeedback(null);
    try {
      if (/^[A-Za-z0-9_-]{43,44}=*$/.test(val) || /^[0-9a-fA-F]{64}$/.test(val)) {
        provisionQRHandoverKey(val);
      } else {
        await provisionQRHandoverPassphrase(val);
      }
      const snap = await getProvisionedQRKeySnapshot();
      setKeyFingerprint(snap.fingerprint);
      setKeyProvisionFeedback(`Provisioned Key ${snap.fingerprint} active.`);
      setKeyOrPassphraseInput('');
      if (lastAttemptedPayload) {
        await handleDecodedPayload(lastAttemptedPayload);
      }
    } catch (err) {
      setKeyProvisionFeedback(
        err instanceof Error ? err.message : 'Unable to provision key.'
      );
    }
  };

  const handleWorkspacePaste = async (e: React.ClipboardEvent<HTMLElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          const decoded = await decodeImageFileWithJsQR(file);
          if (decoded) {
            await handleDecodedPayload(decoded);
          } else {
            setScanError('Could not read a valid QR from pasted clipboard image.');
          }
          return;
        }
      }
    }
  };

  const handleStartCamera = async () => {
    setScanError(null);
    setScannerOpen(true);
    setCameraStarting(true);

    // Give React one frame to mount the reader element before attaching Html5Qrcode
    await new Promise((resolve) => setTimeout(resolve, 60));

    try {
      await stopCameraSafely();
      const html5Qr = new Html5Qrcode(readerElementId, { verbose: false });
      scannerRef.current = html5Qr;

      const scanConfig = {
        fps: 10,
        qrbox: { width: 240, height: 240 },
        aspectRatio: 1,
      };

      const onScanSuccess = (decodedText: string) => {
        void handleDecodedPayload(decodedText);
      };
      const onScanFailure = () => {
        // Expected on video frames that do not contain a QR code
      };

      try {
        await html5Qr.start(
          { facingMode: 'environment' },
          scanConfig,
          onScanSuccess,
          onScanFailure
        );
      } catch {
        const cameras = await Html5Qrcode.getCameras();
        if (!cameras || cameras.length === 0) {
          throw new Error(
            'No camera device found or camera permission denied. Use "Upload QR Image" as fallback.'
          );
        }
        await html5Qr.start(cameras[0].id, scanConfig, onScanSuccess, onScanFailure);
      }

      setCameraActive(true);
    } catch (err) {
      await stopCameraSafely();
      setScanError(
        err instanceof Error
          ? err.message
          : 'Unable to start built-in camera scanner. Use Upload QR Image instead.'
      );
    } finally {
      setCameraStarting(false);
    }
  };

  const handleImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setScanError(null);
    setScannerOpen(true);

    let decoded: string | null = null;
    try {
      const fileScanner = new Html5Qrcode(`${readerElementId}-file`, { verbose: false });
      try {
        decoded = await fileScanner.scanFile(file, false);
      } finally {
        try {
          fileScanner.clear();
        } catch {
          // ignore
        }
      }
    } catch {
      decoded = await decodeImageFileWithJsQR(file);
    }

    if (!decoded) {
      setScannedResult(null);
      setScanError(
        'No valid QR code found in uploaded image. Ensure the Patient QR PNG/photo is clear and unobstructed.'
      );
      return;
    }

    await handleDecodedPayload(decoded);
  };

  const handleReconcileScanned = async () => {
    if (!scannedResult) return;
    setIsReconcilingScan(true);
    try {
      const reconciled = await onReconcileScannedHandover(scannedResult.handover);
      if (reconciled) {
        setScannedResult({
          ...scannedResult,
          handover: reconciled,
        });
      }
    } finally {
      setIsReconcilingScan(false);
    }
  };

  return (
    <section
      id="scan-patient-qr-section"
      onPaste={handleWorkspacePaste}
      className="ed-panel rounded-3xl p-4 sm:p-7 space-y-5 select-text border border-teal-500/25 print:border-0 print:bg-transparent print:p-0 print:space-y-0"
    >
      {/* Header + Scan Actions (SCAN ONLY — NO QR GENERATOR IN ED) */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-white/[0.08] pb-4 print:hidden">
        <div>
          <div className="flex items-center gap-2.5 flex-wrap">
            <h2 className="font-display text-sm sm:text-base font-bold text-white flex items-center gap-2">
              <QrCode className="w-4 h-4 text-teal-400" />
              <span>Scan or Upload Patient QR</span>
            </h2>
          </div>
          <p className="text-xs text-slate-400 mt-1">
            Decrypts an offline handover QR generated by an F2R paramedic.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            id="btn-ed-scan-patient-qr"
            type="button"
            onClick={() => {
              if (cameraActive) {
                void stopCameraSafely();
              } else {
                void handleStartCamera();
              }
            }}
            disabled={cameraStarting}
            className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-gradient-to-r from-teal-400 to-emerald-400 hover:from-teal-300 hover:to-emerald-300 text-slate-950 text-xs font-bold shadow-lg shadow-teal-950/40 min-h-[40px] active:scale-95 transition-all"
          >
            {cameraActive ? <CameraOff className="w-4 h-4" /> : <Camera className="w-4 h-4" />}
            <span>
              {cameraStarting
                ? 'Starting Camera...'
                : cameraActive
                ? 'Stop Camera'
                : 'Scan with Camera'}
            </span>
          </button>

          <button
            id="btn-ed-upload-qr-image"
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.12] text-xs font-bold text-slate-100 min-h-[40px] active:scale-95 transition-all"
          >
            <ImageUp className="w-4 h-4 text-teal-300" />
            <span>Upload QR Image</span>
          </button>

          <button
            id="btn-ed-toggle-manual-qr"
            type="button"
            onClick={() => {
              setScannerOpen(true);
              setShowManualFallback((prev) => !prev);
            }}
            title="Paste handover text"
            className="inline-flex items-center gap-1.5 px-2.5 py-2.5 rounded-xl bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] text-xs font-semibold text-slate-300 min-h-[40px]"
          >
            <FileText className="w-3.5 h-3.5 text-slate-400" />
          </button>

          <button
            id="btn-ed-toggle-key-provision"
            type="button"
            onClick={() => setShowKeyProvisionBox((prev) => !prev)}
            className="inline-flex items-center justify-center p-2.5 rounded-xl bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] text-teal-300 min-h-[40px] min-w-[40px]"
            title="Configure pairing key"
            aria-label="Configure pairing key"
          >
            <KeyRound className="w-3.5 h-3.5" />
          </button>

          <input
            ref={fileInputRef}
            id="input-ed-qr-image-file"
            type="file"
            accept="image/*"
            onChange={handleImageUpload}
            className="hidden"
          />
        </div>
      </div>

      {/* Scanner Viewport + Hidden File Container */}
      <div id={`${readerElementId}-file`} className="hidden" />

      {scannerOpen && (
        <div className="rounded-2xl bg-slate-950/80 border border-white/[0.1] p-4 space-y-3 print:hidden">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-bold text-teal-300 uppercase tracking-wider">
              {cameraActive
                ? 'Live Camera QR Scanner Active — Point at Paramedic Patient QR'
                : 'ED QR Scanner Workspace'}
            </span>
            <button
              type="button"
              onClick={() => {
                void stopCameraSafely();
                setScannerOpen(false);
              }}
              className="p-1.5 rounded-lg bg-white/[0.06] text-slate-300 hover:text-white"
              aria-label="Close scanner workspace"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div
            id={readerElementId}
            className={`mx-auto max-w-sm rounded-2xl overflow-hidden bg-slate-900 border border-white/[0.08] ${
              cameraActive || cameraStarting ? 'min-h-[260px]' : 'hidden'
            }`}
          />

          {showManualFallback && (
            <div className="space-y-2 pt-1">
              <label
                htmlFor="input-ed-qr-payload"
                className="text-[11px] font-bold uppercase tracking-wider text-slate-400 block"
              >
                Manual / Offline QR Text or Link Fallback
              </label>
              <textarea
                id="input-ed-qr-payload"
                rows={3}
                value={manualTextInput}
                onChange={(e) => setManualTextInput(e.target.value)}
                placeholder="Paste Encrypted Offline QR (e2_...), Encrypted Web Link (#/handover/e2_...), Text Card (F2R EMERGENCY HANDOVER...), or press Ctrl+V with a copied QR image..."
                className="w-full rounded-xl bg-slate-900 border border-white/[0.12] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 font-mono focus:outline-none focus:border-teal-400"
              />
              <div className="flex justify-end gap-2">
                <button
                  id="btn-ed-decode-qr-payload"
                  type="button"
                  onClick={() => void handleDecodedPayload(manualTextInput)}
                  className="px-4 py-2 rounded-xl bg-teal-500 hover:bg-teal-400 text-slate-950 text-xs font-black uppercase tracking-wider min-h-[38px]"
                >
                  Decode Handover QR
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Out-of-band Agency Key Provisioning Box */}
      {showKeyProvisionBox && (
        <div className="rounded-2xl bg-slate-950/90 border border-teal-500/30 p-4 space-y-2.5 text-xs print:hidden">
          <div className="flex items-center justify-between gap-2">
            <span className="font-bold text-teal-200 flex items-center gap-1.5">
              <KeyRound className="w-3.5 h-3.5" />
              <span>Out-of-Band AES-256-GCM Key Pairing</span>
            </span>
            {keyFingerprint && (
              <span className="font-mono text-[11px] text-slate-400">
                Current Key ID: {keyFingerprint}
              </span>
            )}
          </div>
          <p className="text-slate-400 text-[11px]">
            If this QR was encrypted on a different browser or device, paste the EMS Agency Key copied from Paramedic QR Modal (never embedded inside the QR) to decrypt locally.
          </p>
          <div className="flex flex-wrap gap-2">
            <input
              id="input-ed-agency-key"
              type="text"
              value={keyOrPassphraseInput}
              onChange={(e) => setKeyOrPassphraseInput(e.target.value)}
              placeholder="Paste AES-256 Key from Paramedic modal or agency passphrase..."
              className="flex-1 min-w-[220px] rounded-xl bg-slate-900 border border-white/[0.12] px-3 py-2 text-xs font-mono text-slate-100 focus:outline-none focus:border-teal-400"
            />
            <button
              id="btn-ed-provision-key"
              type="button"
              onClick={() => void handleProvisionAgencyKey()}
              className="px-4 py-2 rounded-xl bg-teal-500 hover:bg-teal-400 text-slate-950 text-xs font-black uppercase tracking-wider min-h-[38px]"
            >
              Provision &amp; Unlock
            </button>
          </div>
          {keyProvisionFeedback && (
            <div className="text-[11px] text-teal-300 font-semibold">{keyProvisionFeedback}</div>
          )}
        </div>
      )}

      {/* Error State for Invalid / Malformed / Expired / Revoked QRs */}
      {scanError && (
        <div
          id="ed-qr-scan-error"
          role="alert"
          className="rounded-2xl bg-rose-500/15 border border-rose-500/40 px-4 py-3 flex items-start gap-3 text-xs text-rose-200 print:hidden"
        >
          <AlertTriangle className="w-4 h-4 text-rose-400 flex-shrink-0 mt-0.5" />
          <div className="flex-1">
            <div className="font-bold text-rose-100">QR Validation Failed</div>
            <p className="mt-0.5 text-rose-200/90">{scanError}</p>
          </div>
          <button
            type="button"
            onClick={() => setScanError(null)}
            className="text-rose-300 hover:text-white"
            aria-label="Dismiss QR error"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Decoded Patient Clinical Record — Official Hospital Handover Form */}
      {scannedResult && (
        <div className="space-y-3 pt-2 border-t border-white/[0.08] print:border-0 print:pt-0 print:space-y-0">
          {/* ED Reconciliation Action Bar (hidden when printing) */}
          <div className="print:hidden flex flex-wrap items-center justify-between gap-2.5 bg-white/[0.03] border border-white/[0.08] rounded-xl px-4 py-2.5">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="inline-flex items-center gap-1.5 font-bold px-2.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                <ShieldCheck className="w-3.5 h-3.5" />
                Verified Decoded
              </span>
              <span className="font-mono font-semibold text-slate-300">
                {scannedResult.tokenId} · {scannedResult.sourceType}
              </span>
              {scannedResult.handover.edReconciled ? (
                <span className="inline-flex items-center gap-1 font-bold px-2.5 py-0.5 rounded-full bg-teal-500/20 text-teal-200 border border-teal-400/40">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  Saved to Permanent ED Archive
                </span>
              ) : (
                <span className="font-bold px-2.5 py-0.5 rounded-full bg-amber-500/20 text-amber-200 border border-amber-400/40">
                  Awaiting ED Acceptance
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {!scannedResult.handover.edReconciled && (
                <button
                  id="btn-reconcile-scanned-qr"
                  type="button"
                  disabled={isReconcilingScan}
                  onClick={handleReconcileScanned}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-gradient-to-r from-emerald-400 to-teal-400 hover:from-emerald-300 hover:to-teal-300 text-slate-950 text-xs font-black uppercase tracking-wider min-h-[38px]"
                >
                  <ClipboardCheck className="w-4 h-4" />
                  <span>
                    {isReconcilingScan ? 'Accepting...' : 'Accept & Reconcile Record'}
                  </span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setScannedResult(null)}
                className="inline-flex items-center gap-1 px-3 py-2 rounded-xl bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] text-xs font-semibold text-slate-400 min-h-[38px]"
              >
                <X className="w-3.5 h-3.5" />
                <span>Clear</span>
              </button>
            </div>
          </div>

          <HandoverDocumentView
            printableId="ed-scanned-patient-record"
            handover={scannedResult.handover}
            tokenId={scannedResult.tokenId}
            hospitalName={scannedResult.hospitalName}
            verificationBadge={scannedResult.verificationNote}
          />
        </div>
      )}
    </section>
  );
};
