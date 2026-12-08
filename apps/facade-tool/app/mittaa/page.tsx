"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { ArrowLeft, Check, HelpCircle } from "lucide-react";

import ReferenceMeasure from "@/components/ReferenceMeasure";
import PolygonSelect from "@/components/PolygonSelect";
import type {
  AnalysisSession,
  CaptureTilt,
  OpeningMask,
  Point,
  PolygonData,
  ReferenceData,
} from "@/lib/types";
import { buildPlane, calculatePolygonMeasurement } from "@/lib/measure";
import { segmentLengthOnPlane } from "@/lib/facadeGeometry";
import {
  addMeasurement,
  clearProject,
  clearStoredWallHeight,
  getProject,
  setLastOpeningsIgnored,
  type FacadeProject,
} from "@/lib/wallHeight";
import { getStoredF35mm } from "@/lib/phoneModels";
import IntroScreen from "../_screens/IntroScreen";
import InstructionModal from "../_screens/InstructionModal";
import AnalysingScreen from "../_screens/AnalysingScreen";
import BetweenWallsScreen from "../_screens/BetweenWallsScreen";
import FinalSummaryScreen from "../_screens/FinalSummaryScreen";
import PinchZoomBlocker from "../_screens/PinchZoomBlocker";

const CameraCapture = dynamic(() => import("@/components/CameraCapture"), {
  ssr: false,
});

/**
 * Single-page Snapchat-style flow.
 *
 *   intro → camera → ref-intro → ref-draw → poly-intro → poly-draw →
 *   analysing → between (or final)
 *
 * Every wall gets its own tape-measured reference (no chaining from wall
 * 1 — errors used to compound). Previously entered lengths are offered as
 * one-tap chips, since opposite walls are normally equally long. Windows
 * and doors are detected with SAM 3 and subtracted automatically. Every
 * step is locked to the viewport (no scrolling) except the final summary.
 */
type Step =
  | "intro"
  | "camera"
  | "ref-intro"
  | "ref-draw"
  | "poly-intro"
  | "poly-draw"
  | "analysing"
  | "between"
  | "final";

const ANALYSING_MESSAGES: Record<string, string> = {
  upload: "Ladataan kuvaa pilveen...",
  lines: "Tunnistetaan rakenteen reunoja...",
  measure: "Lasketaan pinta-alaa...",
  openings: "Tunnistetaan ikkunoita ja ovia...",
};

/** How long the analysis waits for window/door detection before giving up
 *  and reporting the gross area only. */
const OPENINGS_TIMEOUT_MS = 30_000;

type OpeningsResult = { openings: OpeningMask[]; ok: boolean };

export default function HomePage() {
  const [step, setStep] = useState<Step>("intro");
  const [project, setProject] = useState<FacadeProject | null>(null);
  /** In-flight SAM 3 window/door detection for the current photo. */
  const openingsPromiseRef = useRef<Promise<OpeningsResult> | null>(null);
  /** Preview of the last measured wall (polygon + subtracted openings). */
  const [lastPreview, setLastPreview] = useState<string | null>(null);
  const [lastOpeningsDetected, setLastOpeningsDetected] = useState(true);

  // ── Current photo state ───────────────────────────────────────────────────
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [imageDataUrl, setImageDataUrl] = useState<string>("");
  const [imageDims, setImageDims] = useState({ w: 0, h: 0 });
  const [captureTilt, setCaptureTilt] = useState<CaptureTilt | null>(null);
  const [uploadedImageUrl, setUploadedImageUrl] = useState<string | null>(null);
  const [uploadedStoragePath, setUploadedStoragePath] = useState<string | null>(
    null,
  );
  const [mlsdMapUrl, setMlsdMapUrl] = useState<string | null>(null);
  const [reference, setReference] = useState<ReferenceData | null>(null);
  const [polygon, setPolygon] = useState<PolygonData | null>(null);
  const [analysingMessage, setAnalysingMessage] = useState<string>(
    ANALYSING_MESSAGES.upload,
  );
  const [error, setError] = useState<string | null>(null);
  /** When true, the instruction modal for the CURRENT step is shown
   *  on top of the active screen (triggered by the "Ohjeet" button in
   *  the header). The modal closes the same way the auto-shown one
   *  does — by tapping the continue button. */
  const [showHelp, setShowHelp] = useState(false);

  // ── Mount: restore project ────────────────────────────────────────────────
  useEffect(() => {
    setProject(getProject());
    // Legacy: wall height used to be chained between photos. Drop it.
    clearStoredWallHeight();
  }, []);

  // Auto-close any help modal whenever the step changes.
  useEffect(() => {
    setShowHelp(false);
  }, [step]);

  // ── Helpers ───────────────────────────────────────────────────────────────
  const resetCurrentPhoto = useCallback(() => {
    setImageFile(null);
    setImageDataUrl("");
    setImageDims({ w: 0, h: 0 });
    setCaptureTilt(null);
    setUploadedImageUrl(null);
    setUploadedStoragePath(null);
    setMlsdMapUrl(null);
    setReference(null);
    setPolygon(null);
    setError(null);
    openingsPromiseRef.current = null;
  }, []);

  /** Upload to Supabase Storage + request MLSD in the background. */
  const runUploadAndMlsdForFile = useCallback(async (file: File) => {
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch("/api/upload", { method: "POST", body: fd });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          error?: string;
          detail?: string;
        } | null;
        console.error("[upload]", body?.detail ?? body?.error ?? res.status);
        return;
      }
      const { url, storageUrl, path } = (await res.json()) as {
        url: string;
        storageUrl?: string;
        path?: string;
      };
      setUploadedImageUrl(storageUrl ?? url);
      if (path) setUploadedStoragePath(path);
      // Window/door detection runs in parallel with the line map; the
      // analysis step awaits it.
      openingsPromiseRef.current = detectOpenings(url);
      try {
        const r = await fetch("/api/lines", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ imageUrl: url }),
        });
        if (r.ok) {
          const { url: mlsdUrl } = await r.json();
          if (mlsdUrl) setMlsdMapUrl(mlsdUrl);
        } else {
          console.error("[mlsd]", await r.text().catch(() => r.status));
        }
      } catch (err) {
        console.error("[mlsd]", err);
      }
    } catch (err) {
      console.error("[upload]", err);
    }
  }, []);

  const wallCount = project?.measurements.length ?? 0;
  const wallIndex = wallCount + 1;
  // ── 1. Intro → open camera ────────────────────────────────────────────────
  const handleOpenCamera = useCallback(() => {
    resetCurrentPhoto();
    setStep("camera");
  }, [resetCurrentPhoto]);

  const handleClearAll = useCallback(() => {
    clearProject();
    clearStoredWallHeight();
    setProject(null);
    setLastPreview(null);
    resetCurrentPhoto();
    setStep("intro");
  }, [resetCurrentPhoto]);

  // ── 2. Camera → capture done → ref-intro OR poly-intro (auto) ────────────
  const handleCaptured = useCallback(
    (file: File, dataUrl: string, tilt: CaptureTilt | null) => {
      setImageFile(file);
      setImageDataUrl(dataUrl);
      setCaptureTilt(tilt);

      const img = new Image();
      img.onload = () => {
        setImageDims({ w: img.width, h: img.height });
        setStep("ref-intro");
        // Warm up hosted image + MLSD + opening detection while the user
        // reads the instructions.
        void runUploadAndMlsdForFile(file);
      };
      img.src = dataUrl;
    },
    [runUploadAndMlsdForFile],
  );

  const handleCancelCamera = useCallback(() => {
    setStep(wallCount > 0 ? "between" : "intro");
  }, [wallCount]);

  // ── 3. Reference intro → ref-draw ────────────────────────────────────────
  const handleReferenceIntroDone = useCallback(() => setStep("ref-draw"), []);

  // ── 4. Reference set → poly-intro ────────────────────────────────────────
  const handleReferenceSet = useCallback((data: ReferenceData) => {
    setReference(data);
  }, []);

  const handleReferenceConfirm = useCallback(() => {
    if (!reference || reference.pixelsPerMeter <= 0) return;
    setStep("poly-intro");
  }, [reference]);

  // ── 5. Polygon intro → poly-draw (kick off upload + MLSD in parallel) ────
  const handlePolygonIntroDone = useCallback(async () => {
    if (!imageFile) return;
    setStep("poly-draw");

    // Upload + MLSD normally started right after capture; retry here if
    // that failed.
    if (!uploadedImageUrl && !openingsPromiseRef.current && imageFile) {
      void runUploadAndMlsdForFile(imageFile);
    }
  }, [imageFile, uploadedImageUrl, runUploadAndMlsdForFile]);

  // ── 6. Polygon drawn → analyse ───────────────────────────────────────────
  const handlePolygonSet = useCallback(
    async (data: PolygonData) => {
      setPolygon(data);
      setStep("analysing");
      setAnalysingMessage(ANALYSING_MESSAGES.measure);
      setError(null);

      try {
        // Ensure we have an uploaded URL (in case the user drew faster
        // than the upload completed).
        let imgUrl = uploadedImageUrl;
        let storagePath = uploadedStoragePath;
        if (!imgUrl && imageFile) {
          setAnalysingMessage(ANALYSING_MESSAGES.upload);
          const fd = new FormData();
          fd.append("file", imageFile);
          const res = await fetch("/api/upload", { method: "POST", body: fd });
          if (!res.ok) throw new Error("Kuvan lataaminen epäonnistui.");
          const payload = (await res.json()) as {
            url: string;
            storageUrl?: string;
            path?: string;
          };
          imgUrl = payload.storageUrl ?? payload.url;
          storagePath = payload.path ?? null;
          if (!openingsPromiseRef.current && payload.url) {
            openingsPromiseRef.current = detectOpenings(payload.url);
          }
          setUploadedImageUrl(imgUrl);
          setUploadedStoragePath(storagePath);
        }

        if (!reference || !(reference.meters > 0)) {
          throw new Error("Referenssimitta puuttuu — palaa ja merkitse mitattu pituus.");
        }
        const activeReference = reference;

        // Wait for window/door detection (started at upload).
        setAnalysingMessage(ANALYSING_MESSAGES.openings);
        let openingsResult: OpeningsResult = { openings: [], ok: false };
        if (openingsPromiseRef.current) {
          openingsResult = await Promise.race([
            openingsPromiseRef.current,
            new Promise<OpeningsResult>((resolve) =>
              setTimeout(
                () => resolve({ openings: [], ok: false }),
                OPENINGS_TIMEOUT_MS,
              ),
            ),
          ]);
        }

        setAnalysingMessage(ANALYSING_MESSAGES.measure);
        const photo = await loadImage(imageDataUrl);
        const result = await calculatePolygonMeasurement(
          data.points,
          openingsResult.openings,
          imageDims.w,
          imageDims.h,
          activeReference,
          {
            tiltDeg: captureTilt?.cameraTiltDeg ?? null,
            f35mm: getStoredF35mm(),
            previewImage: photo,
          },
        );

        const updated = addMeasurement(result.wallAreaM2, {
          imageUrl: imgUrl ?? undefined,
          storagePath: storagePath ?? undefined,
          grossM2: result.grossAreaM2,
          openingsM2: result.openingAreaM2,
          openingCount: result.openingCount,
        });
        setProject(updated);
        setLastPreview(result.previewDataUrl ?? null);
        setLastOpeningsDetected(openingsResult.ok);

        // Cache the analysed session in sessionStorage purely for any
        // post-hoc inspection (e.g. opening /result manually). The new
        // flow doesn't navigate there.
        const session: AnalysisSession = {
          uploadedImageUrl: imgUrl!,
          imageWidth: imageDims.w,
          imageHeight: imageDims.h,
          reference: activeReference,
          captureTilt: captureTilt ?? undefined,
          polygon: data,
        };
        try {
          sessionStorage.setItem("facadeSession", JSON.stringify(session));
        } catch {
          /* private mode — ignore */
        }

        setStep("between");
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : "Laskenta epäonnistui.";
        setError(msg);
        setStep("poly-draw");
      }
    },
    [
      uploadedImageUrl,
      uploadedStoragePath,
      imageFile,
      imageDataUrl,
      imageDims,
      reference,
      captureTilt,
    ],
  );

  /** Perspective-correct segment length for the polygon's edge labels. */
  const segmentLengthM = useMemo(() => {
    if (!reference || !(reference.meters > 0) || imageDims.w === 0) return undefined;
    const plane = buildPlane(imageDims.w, imageDims.h, reference, {
      tiltDeg: captureTilt?.cameraTiltDeg ?? null,
      f35mm: getStoredF35mm(),
    });
    if (!plane) return undefined;
    return (a: Point, b: Point) =>
      segmentLengthOnPlane(plane, a, b, plane.distanceM);
  }, [reference, imageDims, captureTilt]);

  const handleToggleOpenings = useCallback((ignored: boolean) => {
    const next = setLastOpeningsIgnored(ignored);
    if (next) setProject(next);
  }, []);

  // ── 7. Between → next wall (re-open camera) or final ─────────────────────
  const handleNextWall = useCallback(() => {
    resetCurrentPhoto();
    setStep("camera");
  }, [resetCurrentPhoto]);

  const handleFinish = useCallback(() => setStep("final"), []);

  // Used by the "back" button on individual steps (e.g. polygon)
  const handleBackToCamera = useCallback(() => {
    resetCurrentPhoto();
    setStep("camera");
  }, [resetCurrentPhoto]);

  // ── Bound the visible area & lock scrolling per-step ─────────────────────
  // Only the final summary scrolls; all measurement steps stay viewport-locked.
  const allowScroll = step === "final";
  const lastMeasurement = project?.measurements[project.measurements.length - 1];

  return (
    <div
      className="relative w-full h-full overflow-hidden"
      data-scroll={allowScroll ? "true" : "false"}
    >
      {/* iOS Safari pinch-zoom blocker — keeps the whole page from
          zooming when the user pinches anywhere outside the canvas. */}
      <PinchZoomBlocker />

      {/* ── 1. INTRO ─────────────────────────────────────────────────────── */}
      {step === "intro" && (
        <IntroScreen
          project={project}
          onOpenCamera={handleOpenCamera}
          onClearProject={handleClearAll}
        />
      )}

      {/* ── 2. CAMERA — fullscreen overlay ───────────────────────────────── */}
      {step === "camera" && (
        <CameraCapture
          onCapture={handleCaptured}
          onClose={handleCancelCamera}
          title={`Seinä ${wallIndex}`}
          hint={
            wallCount === 0
              ? "Seiso seinän keskikohdalla suoraan sen edessä. Koko seinä ja sen alareuna näkyviin."
              : "Seiso suoraan seinän edessä. Molemmat nurkat ja alareuna näkyviin."
          }
        />
      )}

      {/* ── 3. REFERENCE INTRO ───────────────────────────────────────────── */}
      {step === "ref-intro" && (
        <>
          {imageDataUrl ? (
            <PhotoBackground dataUrl={imageDataUrl} />
          ) : (
            <IntroBackdrop />
          )}
          <InstructionModal
            kind="reference"
            onContinue={handleReferenceIntroDone}
          />
        </>
      )}

      {/* ── 4. REFERENCE DRAW ────────────────────────────────────────────── */}
      {step === "ref-draw" && imageDataUrl && (
        <ReferenceDrawScreen
          imageDataUrl={imageDataUrl}
          imageDims={imageDims}
          mlsdMapUrl={mlsdMapUrl}
          reference={reference}
          onReferenceSet={handleReferenceSet}
          onConfirm={handleReferenceConfirm}
          onBack={handleBackToCamera}
          onShowHelp={() => setShowHelp(true)}
        />
      )}
      {step === "ref-draw" && showHelp && (
        <InstructionModal
          kind="reference"
          onContinue={() => setShowHelp(false)}
        />
      )}

      {/* ── 5. POLYGON INTRO ─────────────────────────────────────────────── */}
      {step === "poly-intro" && (
        <>
          {imageDataUrl ? (
            <PhotoBackground dataUrl={imageDataUrl} />
          ) : (
            <IntroBackdrop />
          )}
          <InstructionModal
            kind="polygon"
            onContinue={handlePolygonIntroDone}
          />
        </>
      )}

      {/* ── 6. POLYGON DRAW ──────────────────────────────────────────────── */}
      {step === "poly-draw" && (
        <PolygonDrawScreen
          imageDataUrl={imageDataUrl}
          imageDims={imageDims}
          mlsdMapUrl={mlsdMapUrl}
          reference={reference ?? undefined}
          segmentLengthM={segmentLengthM}
          onPolygonSet={handlePolygonSet}
          onBack={handleBackToCamera}
          onShowHelp={() => setShowHelp(true)}
          error={error}
        />
      )}
      {step === "poly-draw" && showHelp && (
        <InstructionModal
          kind="polygon"
          onContinue={() => setShowHelp(false)}
        />
      )}

      {/* ── 7. ANALYSING ─────────────────────────────────────────────────── */}
      {step === "analysing" && <AnalysingScreen message={analysingMessage} />}

      {/* ── 8. BETWEEN WALLS ─────────────────────────────────────────────── */}
      {step === "between" && project && lastMeasurement && (
        <BetweenWallsScreen
          project={project}
          previewDataUrl={lastPreview}
          openingsDetectionOk={lastOpeningsDetected}
          onToggleOpenings={handleToggleOpenings}
          onNextWall={handleNextWall}
          onFinish={handleFinish}
        />
      )}

      {/* ── 9. FINAL SUMMARY ─────────────────────────────────────────────── */}
      {step === "final" && project && (
        <FinalSummaryScreen
          project={project}
          onBack={() => setStep("between")}
          onStartOver={handleClearAll}
        />
      )}
    </div>
  );
}

// ── Sub-screens (kept here because they share the page's state shape) ──────

function IntroBackdrop() {
  return <div className="absolute inset-0 bg-slate-900" />;
}

function PhotoBackground({ dataUrl }: { dataUrl: string }) {
  if (!dataUrl) return null;
  return (
    <div className="absolute inset-0 bg-slate-900">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={dataUrl}
        alt=""
        className="absolute inset-0 w-full h-full object-cover opacity-60"
      />
    </div>
  );
}

// ─── Reference draw ─────────────────────────────────────────────────────────

interface ReferenceDrawProps {
  imageDataUrl: string;
  imageDims: { w: number; h: number };
  mlsdMapUrl: string | null;
  reference: ReferenceData | null;
  onReferenceSet: (data: ReferenceData) => void;
  onConfirm: () => void;
  onBack: () => void;
  onShowHelp: () => void;
}

function ReferenceDrawScreen({
  imageDataUrl,
  imageDims,
  mlsdMapUrl,
  reference,
  onReferenceSet,
  onConfirm,
  onBack,
  onShowHelp,
}: ReferenceDrawProps) {
  const canConfirm = !!reference && reference.pixelsPerMeter > 0;
  return (
    <div className="absolute inset-0 flex flex-col bg-white">
      <header className="px-3 py-2.5 border-b border-slate-200 flex items-center gap-2 shrink-0">
        <button
          onClick={onBack}
          className="p-1.5 rounded-lg hover:bg-slate-100"
          aria-label="Takaisin"
        >
          <ArrowLeft className="w-5 h-5 text-slate-600" />
        </button>
        <div className="flex-1 min-w-0">
          <p className="font-semibold text-sm text-slate-900 leading-tight">
            Referenssimitta
          </p>
        </div>
        <button
          onClick={onShowHelp}
          className="flex items-center gap-1 px-2.5 py-1.5 rounded-full bg-blue-50 text-blue-700 text-xs font-semibold hover:bg-blue-100"
          aria-label="Näytä ohjeet"
        >
          <HelpCircle className="w-4 h-4" />
          Ohjeet
        </button>
      </header>

      <div className="flex-1 min-h-0 overflow-hidden p-2.5">
        <ReferenceMeasure
          imageDataUrl={imageDataUrl}
          imageWidth={imageDims.w}
          imageHeight={imageDims.h}
          mlsdMapUrl={mlsdMapUrl ?? undefined}
          onReferenceSet={onReferenceSet}
        />
      </div>

      <div className="px-3 pb-3 pt-2 border-t border-slate-200 shrink-0">
        <button
          onClick={onConfirm}
          disabled={!canConfirm}
          className="w-full py-3 rounded-2xl bg-blue-600 disabled:bg-slate-300 text-white font-bold text-base shadow-lg shadow-blue-200 flex items-center justify-center gap-2 active:scale-[0.98]"
        >
          <Check className="w-5 h-5" />
          {canConfirm
            ? `Jatka — ${reference!.meters} m`
            : "Napauta aukko tai piirrä viiva"}
        </button>
      </div>
    </div>
  );
}

// ─── Polygon draw ───────────────────────────────────────────────────────────

interface PolygonDrawProps {
  imageDataUrl: string;
  imageDims: { w: number; h: number };
  mlsdMapUrl: string | null;
  reference?: ReferenceData;
  segmentLengthM?: (a: Point, b: Point) => number | null;
  onPolygonSet: (data: PolygonData) => void;
  onBack: () => void;
  onShowHelp: () => void;
  error: string | null;
}

function PolygonDrawScreen({
  imageDataUrl,
  imageDims,
  mlsdMapUrl,
  reference,
  segmentLengthM,
  onPolygonSet,
  onBack,
  onShowHelp,
  error,
}: PolygonDrawProps) {
  return (
    <div className="absolute inset-0 flex flex-col bg-white">
      <header className="px-3 py-2.5 border-b border-slate-200 flex items-center gap-2 shrink-0 z-20 bg-white">
        <button
          onClick={onBack}
          className="p-1.5 rounded-lg hover:bg-slate-100"
          aria-label="Takaisin"
        >
          <ArrowLeft className="w-5 h-5 text-slate-600" />
        </button>
        <div className="flex-1 min-w-0">
          <p className="font-semibold text-sm text-slate-900 leading-tight">
            Rajaa maalattava alue
          </p>
        </div>
        <button
          onClick={onShowHelp}
          className="flex items-center gap-1 px-2.5 py-1.5 rounded-full bg-blue-50 text-blue-700 text-xs font-semibold hover:bg-blue-100"
          aria-label="Näytä ohjeet"
        >
          <HelpCircle className="w-4 h-4" />
          Ohjeet
        </button>
      </header>

      {error && (
        <div className="mx-3 mt-2 px-3 py-2 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700 shrink-0">
          {error}
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-hidden p-2.5">
        {imageDataUrl && imageDims.w > 0 && (
          <PolygonSelect
            imageUrl={imageDataUrl}
            imageWidth={imageDims.w}
            imageHeight={imageDims.h}
            onPolygonSet={onPolygonSet}
            reference={reference}
            segmentLengthM={segmentLengthM}
            mlsdMapUrl={mlsdMapUrl ?? undefined}
          />
        )}
      </div>
    </div>
  );
}

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    if (!src) return resolve(null);
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

/** Run SAM 3 window/door detection on a hosted image. Never rejects. */
function detectOpenings(imageUrl: string): Promise<OpeningsResult> {
  return fetch("/api/openings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ imageUrl }),
  })
    .then(async (r) => {
      if (!r.ok) {
        console.error("[openings]", await r.text().catch(() => r.status));
        return { openings: [], ok: false };
      }
      const j = (await r.json()) as {
        openings?: OpeningMask[];
        failedPrompts?: string[];
      };
      return {
        openings: j.openings ?? [],
        ok: (j.failedPrompts ?? []).length === 0,
      };
    })
    .catch((err) => {
      console.error("[openings]", err);
      return { openings: [], ok: false };
    });
}
