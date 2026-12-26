<div align="center">

# 🚑 F2R — Field-to-Record

**100% Offline, Hands-Free Voice-to-Chart & Encrypted Multi-Channel Handover for Emergency Ambulances**

*Built by **Team Vice Versa** for **Virtusa Jatayu Season-6** — turning spoken ambulance care under 85 dB sirens into verified, ABDM/FHIR-ready hospital handovers with **₹0 cloud AI fees** and **₹0 new hospital hardware**.*

[![Live Demo](https://img.shields.io/badge/Live%20Demo-vice--versa.pages.dev-0F766E?style=for-the-badge&logo=cloudflarepages&logoColor=white)](https://vice-versa.pages.dev/)
[![React 19](https://img.shields.io/badge/React-19.3-12325C?style=flat-square&logo=react&logoColor=61DAFB)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.0-12325C?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Vite 8 PWA](https://img.shields.io/badge/Vite%208-PWA-3B0D2B?style=flat-square&logo=vite&logoColor=white)](https://vite.dev/)
[![MedASR WASM](https://img.shields.io/badge/MedASR-INT8%20WASM-0F766E?style=flat-square)](https://github.com/k2-fsa/sherpa-onnx)
[![GLiNER INT8](https://img.shields.io/badge/GLiNER-INT8%20ONNX-3B0D2B?style=flat-square)](https://onnxruntime.ai/)
[![AES-256-GCM](https://img.shields.io/badge/Security-AES--256--GCM-0F766E?style=flat-square&logo=lock&logoColor=white)](https://developer.mozilla.org/en-US/docs/Web/API/SubtleCrypto)
[![HL7 FHIR R4 / ABDM](https://img.shields.io/badge/Standard-HL7%20FHIR%20R4%20%2F%20ABDM-12325C?style=flat-square)](https://hl7.org/fhir/R4/)
[![100% Offline-First](https://img.shields.io/badge/100%25-Offline--First-0F766E?style=flat-square)](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps)

<br/>

**[Live Demo](https://vice-versa.pages.dev/) · [Why F2R](#the-clinical-problem--impact-at-a-glance) · [How It Works](#how-f2r-works) · [MedASR vs Whisper](#voice-pipeline-rd-why-we-chose-medasr-over-whisper) · [Tech Stack](#complete-technology-stack) · [Evaluator Quick Test](#evaluator-2-minute-live-test-guide) · [Roadmap](#validation-targets--phase-2-roadmap) · [Team](#team-vice-versa)**

</div>

---

## The Clinical Problem & Impact at a Glance

Inside moving ambulances, paramedics treat critical patients with **gloved hands, 85 dB sirens, and rural cellular dead zones**—where typing isn't an option and cloud AI simply drops out.

| 🚨 Pediatric Dosing Risk | 🗣️ Verbal Handover Loss | 📦 Codebook Compression | 💰 Cost to Deploy |
| :---: | :---: | :---: | :---: |
| **34.7%** | **66% Lost** | **~95% Shrink** | **₹0 / ₹0** |
| Pediatric EMS drug doses deviate ≥20% from weight-based standards under cognitive overload | ED nurses recall only **34%** of verbal ambulance handover details | `1–2 MB` audio / `2–5 KB` FHIR R4 packed into **`~176–196 B`** AES-256-GCM sealed tuples | **₹0 cloud AI fees** & **₹0 new hospital hardware** — runs in any budget Android or ED browser |

---

## How F2R Works

```mermaid
flowchart TD
    A["1. 'Hey Meddy' Wake-Word / Voice\n(Gloved Hands-Free Capture)"] --> B["2. DeepFilterNet3 (Siren Denoising)\n→ Google MedASR (105M INT8 WASM, Offline)"]
    B --> C["3. GLiNER INT8 (No-Hallucination NER)\n+ NRCeS CDCI Codebook (10,429 generics + 5.96 MB BrandMaster + Fuzzy Match)\n+ 91 NFI Safety Rules"]
    C --> D["4. Closed-Loop Readback & Mandatory Confirm\n→ IndexedDB (Dexie.js) + HLC + eventId"]
    D --> E["5. Codebook Numeric Tuples + AES-256-GCM (~176–196 B)"]
    E --> F1["Codebook → VHF Audio Transfer\n(ggwave-js simulation, 0% cell)"]
    E --> F2["Encrypted Network Sync\n(Weak 2G / 4G)"]
    E --> F3["Standalone Encrypted Offline QR\n(100% Airplane Mode, privacy-locked)"]
    F1 --> G["6. Hospital ED Dark Monitor\nDecrypt & Hydrate → Accept & Reconcile"]
    F2 --> G
    F3 --> G
    G --> H["1-Page IMIST-AMBO PDF  |  HL7 FHIR R4 / ABDM JSON  |  Plain-Text Summary"]
```

---

## Key Features

- **🎙️ Hands-Free Gloved Capture:** Trigger documentation with the **`"Hey Meddy"`** wake-word (`@sherpaw/kws`), suppress siren/cabin noise via **DeepFilterNet3** (`AudioWorklet`), transcribe offline with **Google MedASR (INT8 ONNX WASM)**, hear chunked voice readback with field highlighting, and finish with spoken **`"Confirm entry"`**, **`"Cancel entry"`**, or **`"Repeat details"`**.
- **💊 Indian Clinical Intelligence (Zero Assumptions):** Extractive **GLiNER INT8** (no LLM hallucinations), **10,429** NRCeS CDCI generic formulations + **5.96 MB** pre-compiled Indian `BrandMaster` index (`public/data/brandIndex.json`) with fuzzy typo matching (*"Dolo 650"* → `Paracetamol 650 mg`), **Escape ID `0`** for unknown/manual entries, strict blank-on-missing-dose rule, and **91 verified NFI dose-safety rules** (clinician tap acknowledgement required—never bypassed by voice).
- **🔒 Offline Persistence & Privacy-Locked Transfers:** Dual IndexedDB storage (`f2r-paramedic-db` + `f2r_nrces_db`), **Hybrid Logical Clocks (HLC)**, deterministic `eventId` (zero duplicates across channels), atomic `captureGroupId`, **Firebase Auth** (`browserLocalPersistence` + Offline Demo Fail-Safe), and **AES-256-GCM** encryption (`12 B` random IV + `16 B` GCM tag). Ordinary phone cameras scanning our QR see only unreadable ciphertext.
- **🏥 Zero-Hardware Hospital ED Monitor:** High-contrast dark trauma-bay monitor featuring the full-width **VHF Radio & Codebook Receiver** (with live multi-frame chunk pills + `Local / Network Packet` tab), full-width **Encrypted Offline QR Receiver** (camera scan or image upload), unified **`Accept & Reconcile`** workflow, and offline **IMIST-AMBO 1-Page PDF** + **HL7 FHIR R4 / ABDM** exports.

---

## Voice Pipeline R&D: Why We Chose MedASR Over Whisper

To make offline voice capture genuinely reliable for clinical terms, we benchmarked and iterated through three speech engines before locking in our production pipeline:

### 1. Three Voice Paths Tested in F2R

| Engine | Approach | Field Result | Decision |
| :--- | :--- | :--- | :---: |
| **Browser Web Speech API** | Initial baseline | Cloud-dependent; failed in Airplane Mode / dead zones & conflicted with `AudioWorklet` denoising | ❌ **Rejected** |
| **Whisper ONNX** (`whisper-base`) | Transformers.js WASM (`q8` / `fp32`, ~290 MB) | General non-medical model; `q8` dropped most words (~1–2 of 7–8 captured cleanly) and misspelled drug names; `fp32` was heavier and still weak on clinical terms | 🔁 **Replaced** |
| **Google MedASR 105M Conformer-CTC** | `sherpa-onnx` INT8 WASM + DeepFilterNet3 (~158 MB cached) | Trained on 5,000+ hrs of medical dictation; **~15× smaller** than Whisper Large-v3 (105M vs. 1.55B); paired with NRCeS fuzzy matching for Indian brands | ✅ **Selected & Deployed** |

### 2. Published Medical Dictation WER *(Lower is Better)*

| Clinical Domain | Whisper Large-v3 | MedASR (Greedy) | MedASR (w/ 6-gram LM) |
| :--- | :---: | :---: | :---: |
| **Radiology** | `25.3%` | **`5.4%`** | **`4.6%`** |
| **Family Medicine** | `32.5%` | **`6.7%`** | **`5.8%`** |
| **Internal Medicine** | `44.5%` | **`9.9%`** | **`8.7%`** |
| **Eye Gaze (Public)** | `12.5%` | **`6.0%`** | **`5.2%`** *(−58% rel.)* |

> [!NOTE]
> **Citation & Honest Context:** Published numbers are from Google Health AI (*"MedASR: An Open-Source Model for High-Accuracy Medical Dictation"*, `arXiv:2605.16555`). These represent English physician dictation benchmarks (not 85 dB sirens); F2R runs **MedASR INT8 CTC** offline behind **DeepFilterNet3** + **NRCeS fuzzy matching** + mandatory closed-loop human confirmation.

---

## Complete Technology Stack

| Layer | Technologies & Simulations | What It Does & Why |
| :--- | :--- | :--- |
| **App Shell & Delivery** | React 19, TypeScript 6, Vite 8, Tailwind CSS, Workbox PWA, Cloudflare Pages *(Capacitor `.apk`-ready)* | Fast, installable offline-first web app; keeps `dist/` bundles under Cloudflare Pages' 25 MiB limit via Workbox runtime caching. |
| **Voice & Siren Denoising** | `"Hey Meddy"` KWS (`@sherpaw/kws`), DeepFilterNet3 (`AudioWorklet`), Google MedASR INT8 ONNX (`sherpa-onnx` WASM) | Hands-free wake-word, neural siren suppression, and 100% on-device medical speech-to-text in Web Workers. |
| **Clinical AI & Standards** | GLiNER INT8 (`onnxruntime-web`), NRCeS CDCI Codebook (`10,429` generics + `5.96 MB` BrandMaster), Fuzzy Match, `91` NFI Safety Rules | Extractive entity parsing with zero hallucination, Indian brand-to-generic resolution, Escape ID `0`, and safety-rule enforcement. |
| **Offline Persistence & Audit** | IndexedDB (`Dexie.js`), Hybrid Logical Clocks (HLC), deterministic `eventId` & `captureGroupId` | Durable local-first clinical storage (`f2r-paramedic-db` + `f2r_nrces_db`) with causal ordering and duplicate-proof sync. |
| **Compression & Security** | Codebook Numeric Tuples, Web Crypto `AES-256-GCM` (`12 B IV + 16 B tag`), `pako` DEFLATE, Firebase Auth (`browserLocalPersistence`) | Shrinks clinical records to `~176–196 B` sealed ciphertext with tamper detection and offline-safe authentication. |
| **Handover & Simulation** | `ggwave-js` (VHF Audio Simulation), Encrypted Offline QR (`qrcode` / `html5-qrcode` / `jsQR`), Adaptive Network Sync | 3-path resilient handover ladder—including deterministic multi-frame `L1|C|` retry resilience over speaker-to-mic sound waves. |
| **Hospital Output & Export** | Dark ED Monitor (`Accept & Reconcile`), `jsPDF` (1-Page IMIST-AMBO PDF), HL7 FHIR R4 / ABDM Bundle, Plain-Text Copy | Zero-hardware trauma-bay display with one-click printable handover forms and standards-compliant EHR exports. |

---

## Evaluator 2-Minute Live Test Guide

> [!TIP]
> **Fastest way to judge F2R:** Open **[vice-versa.pages.dev](https://vice-versa.pages.dev/)** in two tabs (or a phone + laptop) and walk through these 5 quick steps!

1. **Sign In (or Demo Mode):** Authenticate with Google / Email & Password, or click **`Demo Paramedic`** and **`Demo ED Physician`** for zero-setup offline testing.
2. **Voice + Indian Brand Test:** Say **`"Hey Meddy"`** (or tap the mic / quick example) and dictate: *"Gave Dolo 650 orally for high fever"* → watch it resolve to **Paracetamol 650 mg**, read back aloud, and require mandatory confirmation.
3. **Offline Proof (DevTools):** Open Chrome DevTools → **Application → IndexedDB** (`f2r-paramedic-db` & `f2r_nrces_db`) and flip on **Airplane Mode / Offline** — logging and verification keep working seamlessly.
4. **Multi-Channel Handover:** Scroll to **Section 3 (Patient Handover)**:
   - Inspect the **`~176–196 B`** AES-256-GCM payload inside **Codebook → VHF Radio Transfer**, tap **Start Listening** in ED View, then click **`Transmit via VHF Radio`** to watch live multi-frame `ggwave` audio waves fill in **`Chunk 1/N ✓ ...`** pills.
   - *(Or)* Test the standalone **Encrypted Offline QR** card — scan it with a normal phone camera first to confirm it's unreadable ciphertext, then decode it in ED via **Scan with Camera** or **Upload QR Image**.
5. **ED Reconciliation & Export:** Click **`Accept & Reconcile`** on the dark ED monitor → export **`Handover Sheet (PDF)`** and **`EHR / ABDM Record (FHIR R4)`**.

---

## Local Setup & Repository Structure

```bash
# 1. Clone the repository
git clone https://github.com/rishika526/Vice-Versa.git
cd Vice-Versa

# 2. Install dependencies
npm install

# 3. Configure environment variables (see .env.example)
cp .env.example .env.local
# Required keys in .env.local:
#   VITE_FIREBASE_API_KEY
#   VITE_FIREBASE_AUTH_DOMAIN
#   VITE_FIREBASE_PROJECT_ID
#   VITE_FIREBASE_STORAGE_BUCKET
#   VITE_FIREBASE_MESSAGING_SENDER_ID
#   VITE_FIREBASE_APP_ID
# Optional (for shared AES-256-GCM demo QR/Codebook sync across browsers):
#   VITE_DEV_AES_KEY=<64-hex-char-key>

# 4. Run development server (`npm run dev:https` for LAN mic/camera testing)
npm run dev

# 5. Run tests, lint & production build
npm test
npm run lint
npm run build
```

<details>
<summary><strong>📂 View Project Architecture & Folder Structure</strong></summary>

```text
Vice-Versa/
├── public/
│   ├── data/brandIndex.json          # Pre-compiled NRCeS BrandMaster index (5.96 MB)
│   ├── favicon.svg
│   ├── pwa-192x192.png
│   ├── pwa-512x512.png
│   └── pwa-icon.svg
├── src/
│   ├── codebook/                     # NRCeS encoder, hydrator, bridge, dictionary, brandDb, tests
│   ├── components/
│   │   ├── AcousticRxPanel.tsx       # Unified ED VHF Radio & Codebook Receiver (+ Local Packet tab)
│   │   ├── AcousticTxPanel.tsx       # Codebook → VHF Audio wave transmitter (multi-frame TX)
│   │   ├── AuthScreen.tsx
│   │   ├── CaptureTab.tsx            # Paramedic voice-to-chart capture workspace
│   │   ├── DraftClinicalNoteCard.tsx # Closed-loop readback, safety ack & confirmation card
│   │   ├── EDQRScannerPanel.tsx      # Camera scan + image upload Encrypted Offline QR receiver
│   │   ├── HandoverDocumentView.tsx  # Full-width IMIST-AMBO handover document & PDF/Print view
│   │   ├── HospitalDashboard.tsx     # Dark ED Monitor (full-width stacked receivers + board)
│   │   ├── ParamedicPatientSections.tsx
│   │   ├── PatientClinicalInfoTab.tsx
│   │   ├── PatientQRModal.tsx
│   │   ├── RunSheetTab.tsx
│   │   ├── ScannedHandoverPage.tsx
│   │   ├── SignInPage.tsx
│   │   └── ThreeChannelTransferPanel.tsx  # 2-card handover hub (Codebook→VHF + Standalone QR)
│   ├── context/AuthContext.tsx       # Firebase Auth + offline Demo fail-safe
│   ├── data/
│   │   ├── indianDrugDictionary.ts
│   │   └── nfiSafetyRules.ts         # 91 verified NFI dose-safety rules
│   ├── lib/
│   │   ├── __tests__/                # Vitest suites (acoustic/Codebook roundtrip, QR, safety, HLC)
│   │   ├── acousticModem.ts          # ggwave-js 48 kHz encoder/decoder (2.2s gap, 0.85 peak norm)
│   │   ├── aesGcmFallback.ts
│   │   ├── audioPipeline.ts
│   │   ├── chain.ts
│   │   ├── commandMatcher.ts         # Spoken confirm / cancel / repeat commands
│   │   ├── db.ts                     # Dexie.js IndexedDB (f2r-paramedic-db)
│   │   ├── extract.ts
│   │   ├── fhir.ts                   # HL7 FHIR R4 / ABDM bundle builder
│   │   ├── firebase.ts
│   │   ├── handoverManager.ts
│   │   ├── handoverReport.ts         # jsPDF 1-page IMIST-AMBO generator
│   │   ├── hlc.ts                    # Hybrid Logical Clock
│   │   ├── internetTransfer.ts
│   │   ├── kwsWakeWord.ts            # "Hey Meddy" wake-word controller
│   │   ├── localReadback.ts
│   │   ├── loraPacket.ts             # L1|C| deterministic multi-frame chunker & reassembler
│   │   ├── medasrStt.ts              # On-device Google MedASR INT8 ONNX controller
│   │   ├── ner.ts                    # GLiNER INT8 NER controller
│   │   ├── noiseSuppression.ts       # DeepFilterNet3 AudioWorklet denoising
│   │   ├── patientSectionParser.ts
│   │   ├── qrHandover.ts             # DEFLATE + AES-256-GCM QR encoder/decoder
│   │   └── safety.ts                 # NFI dose & allergy-lock verification
│   ├── workers/
│   │   ├── kwsWorker.ts              # Wake-word Web Worker
│   │   ├── medasrWorker.ts           # MedASR ONNX Web Worker
│   │   └── nerWorker.ts              # GLiNER ONNX Web Worker
│   ├── App.tsx
│   └── main.tsx
├── scripts/generate-icons.js
├── .env.example                      # Firebase placeholder environment variables
├── package.json
├── tailwind.config.js
├── tsconfig.json
└── vite.config.ts
```

</details>

---

## Validation Targets & Phase-2 Roadmap

> **Design Evaluation Targets** *(goals for controlled fleet validation, not claimed lab/field-trial results)*: **WER `< 15%`** · **Clinical Entity F1 `> 0.90`** · **Edge NER Latency `< 500 ms`**.

| Pillar | Phase-2 Production & 108 Fleet Pilot Plan |
| :--- | :--- |
| **1. Real Ambulance VHF/UHF Radio Bridge** | Connect directly via **Bell 202 AFSK / AX.25** or **DMR + Direwolf** dispatch gateway. *(Honest note: ₹59,100 covers 2 example VHF radios only; real RF range awaits authorized radio-integrator field testing.)* |
| **2. Native Android Fleet App** | Package as a **Capacitor `.apk`** with native `sherpa-onnx`, **Google Nearby Connections** at the ED ramp, **NFC tap-to-handover**, and Cell-ID fallback alerts. |
| **3. Indian Multilingual Voice & Siren Benchmarks** | Fine-tune / evaluate across **Indian English, Hindi, Telugu, and Tamil** under real **85 dB siren** conditions, plus shift-start speaker diarization. |
| **4. ABDM / ABHA, BLE Vitals & Enterprise Crypto** | Live **NHA sandbox M1–M3 HIU** history pulls, direct BLE vital-monitor ingestion, IndexedDB at-rest encryption, and per-ambulance **X25519 / HKDF** asymmetric envelope encryption. |

---

<div align="center">

## Team Vice Versa

**Virtusa Jatayu Season-6**

| Penumetcha Rishika | Sivapuram Laxmi Sahya | Venkata Yashaswini CH | Jayadeep Varma | Sriram Raj P |
| :---: | :---: | :---: | :---: | :---: |

*Built with care for the paramedics working in the back of the ambulance—where every second, every milligram, and every byte matters.* 🚑💙

</div>
