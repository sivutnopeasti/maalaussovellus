/**
 * Facade measurement — gross wall area from the user's polygon, minus
 * detected openings (windows/doors), with vertical perspective handled by
 * the plane model in `facadeGeometry.ts`.
 *
 * Scale comes from one reference segment of known length (preferably the
 * tape-measured wall base line). Camera pitch comes from the gyroscope
 * (`CaptureTilt.cameraTiltDeg`, positive = up) and the focal length from
 * the selected phone model (35 mm equivalent).
 */

import type { OpeningMask, Point, ReferenceData } from "./types";
import {
  makeCameraModel,
  pixelAreaM2,
  polygonAreaM2,
  polygonPixelArea,
  solvePlane,
  type PlaneModel,
} from "./facadeGeometry";

export interface PreciseMeasurementResult {
  /** Polygon area in image pixels (uncorrected, diagnostics only). */
  wallPixels: number;
  /** Gross wall area inside the polygon (m²). */
  grossAreaM2: number;
  /** Area of detected openings inside the polygon (m²). */
  openingAreaM2: number;
  /** Number of openings that were subtracted. */
  openingCount: number;
  /** Net paintable area (m²) = gross − openings. */
  wallAreaM2: number;
  /** Camera pitch used (°), or null if no sensor data. */
  verticalTiltDeg: number | null;
  verticalTiltSource: "sensor" | "none";
  /** Solved camera-to-wall distance (m) — sanity check. */
  distanceM: number;
  method: "basic" | "keystone";
  /** JPEG data URL: photo with polygon + subtracted openings highlighted. */
  previewDataUrl?: string;
}

/** Below this, a detected opening is ignored as noise (m²). */
const MIN_OPENING_M2 = 0.05;
/** A single "opening" covering more than this share of the wall is almost
 *  certainly a mis-detection (e.g. the whole facade segmented as "door"). */
const MAX_SINGLE_OPENING_SHARE = 0.35;
/** Never subtract more than this share of the gross area in total. */
const MAX_TOTAL_OPENING_SHARE = 0.6;
/** Raster resolution for mask integration (image px per grid cell). */
const STRIDE = 2;

export function buildPlane(
  imageWidth: number,
  imageHeight: number,
  reference: Pick<ReferenceData, "point1" | "point2" | "meters">,
  options?: { tiltDeg?: number | null; f35mm?: number | null },
): PlaneModel | null {
  const cam = makeCameraModel({
    width: imageWidth,
    height: imageHeight,
    f35mm: options?.f35mm,
    tiltDeg: options?.tiltDeg ?? 0,
  });
  return solvePlane(cam, reference);
}

export async function calculatePolygonMeasurement(
  polygonPoints: Point[],
  openings: OpeningMask[],
  imageWidth: number,
  imageHeight: number,
  reference: Pick<ReferenceData, "point1" | "point2" | "meters">,
  options?: {
    /** Camera pitch (°), positive = up. */
    tiltDeg?: number | null;
    /** 35 mm–equivalent focal length of the capturing camera. */
    f35mm?: number | null;
    /** Photo to draw the preview on (data URL or loaded image). */
    previewImage?: HTMLImageElement | null;
  },
): Promise<PreciseMeasurementResult> {
  const tiltDeg = options?.tiltDeg ?? null;
  const plane = buildPlane(imageWidth, imageHeight, reference, {
    tiltDeg,
    f35mm: options?.f35mm,
  });
  if (!plane) throw new Error("Mittakaavaa ei voitu laskea referenssistä.");

  const gross = polygonAreaM2(plane, polygonPoints);
  if (gross === null || !Number.isFinite(gross) || gross <= 0) {
    throw new Error(
      "Rajaus ulottuu kuvan horisontin yli — ota kuva vähemmän kallistettuna.",
    );
  }

  // ── Openings ──────────────────────────────────────────────────────────
  const gw = Math.ceil(imageWidth / STRIDE);
  const gh = Math.ceil(imageHeight / STRIDE);
  const polyMask = rasterisePolygon(polygonPoints, gw, gh);
  const rowArea = new Float64Array(gh);
  for (let gy = 0; gy < gh; gy++) {
    rowArea[gy] = pixelAreaM2(plane, (gy + 0.5) * STRIDE) * STRIDE * STRIDE;
  }

  const union = new Uint8Array(gw * gh);
  let openingCount = 0;
  for (const op of openings) {
    let bits: Uint8Array;
    try {
      bits = await loadMaskBits(op.url, gw, gh);
    } catch {
      continue;
    }
    let area = 0;
    for (let gy = 0; gy < gh; gy++) {
      const row = gy * gw;
      for (let gx = 0; gx < gw; gx++) {
        const i = row + gx;
        if (bits[i] && polyMask[i]) area += rowArea[gy];
      }
    }
    if (area < MIN_OPENING_M2) continue;
    if (area > gross * MAX_SINGLE_OPENING_SHARE) continue;
    openingCount++;
    for (let i = 0; i < union.length; i++) {
      if (bits[i] && polyMask[i]) union[i] = 1;
    }
  }

  let openingArea = 0;
  for (let gy = 0; gy < gh; gy++) {
    const row = gy * gw;
    for (let gx = 0; gx < gw; gx++) {
      if (union[row + gx]) openingArea += rowArea[gy];
    }
  }
  openingArea = Math.min(openingArea, gross * MAX_TOTAL_OPENING_SHARE);
  const net = Math.max(gross - openingArea, 0);

  let previewDataUrl: string | undefined;
  if (options?.previewImage) {
    try {
      previewDataUrl = renderPreview(
        options.previewImage,
        polygonPoints,
        union,
        gw,
        gh,
      );
    } catch {
      /* preview is optional */
    }
  }

  const hasTilt = tiltDeg !== null && Math.abs(tiltDeg) >= 0.5;
  return {
    wallPixels: polygonPixelArea(polygonPoints),
    grossAreaM2: gross,
    openingAreaM2: openingArea,
    openingCount,
    wallAreaM2: net,
    verticalTiltDeg: tiltDeg,
    verticalTiltSource: tiltDeg !== null ? "sensor" : "none",
    distanceM: plane.distanceM,
    method: hasTilt ? "keystone" : "basic",
    previewDataUrl,
  };
}

// ─── Raster helpers (browser only) ─────────────────────────────────────────

function rasterisePolygon(points: Point[], gw: number, gh: number): Uint8Array {
  const c = document.createElement("canvas");
  c.width = gw;
  c.height = gh;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.beginPath();
  ctx.moveTo(points[0].x / STRIDE, points[0].y / STRIDE);
  for (let i = 1; i < points.length; i++) {
    ctx.lineTo(points[i].x / STRIDE, points[i].y / STRIDE);
  }
  ctx.closePath();
  ctx.fill();
  const data = ctx.getImageData(0, 0, gw, gh).data;
  const out = new Uint8Array(gw * gh);
  for (let i = 0; i < out.length; i++) out[i] = data[i * 4] > 127 ? 1 : 0;
  return out;
}

/** Load a mask image (white-on-black or alpha) resampled to the grid. */
function loadMaskBits(url: string, gw: number, gh: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      const c = document.createElement("canvas");
      c.width = gw;
      c.height = gh;
      const ctx = c.getContext("2d")!;
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, gw, gh);
      ctx.drawImage(img, 0, 0, gw, gh);
      const data = ctx.getImageData(0, 0, gw, gh).data;
      const out = new Uint8Array(gw * gh);
      for (let i = 0; i < out.length; i++) {
        const j = i * 4;
        // Max of RGB handles both white masks and coloured overlays;
        // transparent areas composite to black.
        out[i] = Math.max(data[j], data[j + 1], data[j + 2]) > 127 ? 1 : 0;
      }
      resolve(out);
    };
    img.onerror = () => reject(new Error(`Cannot load ${url}`));
    img.src = url;
  });
}

function renderPreview(
  img: HTMLImageElement,
  polygon: Point[],
  union: Uint8Array,
  gw: number,
  gh: number,
): string {
  const maxSide = 900;
  const s = Math.min(1, maxSide / Math.max(img.width, img.height));
  const w = Math.round(img.width * s);
  const h = Math.round(img.height * s);
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d")!;
  ctx.drawImage(img, 0, 0, w, h);

  // Openings overlay (red).
  const ov = document.createElement("canvas");
  ov.width = gw;
  ov.height = gh;
  const octx = ov.getContext("2d")!;
  const id = octx.createImageData(gw, gh);
  for (let i = 0; i < union.length; i++) {
    if (!union[i]) continue;
    id.data[i * 4] = 239;
    id.data[i * 4 + 1] = 68;
    id.data[i * 4 + 2] = 68;
    id.data[i * 4 + 3] = 150;
  }
  octx.putImageData(id, 0, 0);
  ctx.drawImage(ov, 0, 0, w, h);

  // Polygon outline (blue).
  const k = w / img.width;
  ctx.strokeStyle = "#2563eb";
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(polygon[0].x * k, polygon[0].y * k);
  for (let i = 1; i < polygon.length; i++) {
    ctx.lineTo(polygon[i].x * k, polygon[i].y * k);
  }
  ctx.closePath();
  ctx.stroke();
  return c.toDataURL("image/jpeg", 0.8);
}
