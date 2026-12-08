/**
 * Facade plane geometry — pure functions (no DOM), unit-testable in Node.
 *
 * Model: the wall is a vertical plane at perpendicular distance d (m) in
 * front of the camera. The camera is pitched by β (positive = tilted up,
 * from the gyroscope) and has a pixel focal length f. Horizontal yaw and
 * roll are assumed ~0 (the user is guided to stand in front of the wall).
 *
 * Image coordinates: (x, y) in pixels, y down. u = x − cx, v = y − cy.
 *
 * Back-projecting an image point onto the wall plane gives
 *
 *   D(v) = v·sinβ + f·cosβ
 *   X    = d · u / D(v)
 *   Y    = d · (f·sinβ − v·cosβ) / D(v)
 *
 * This is a homography, so straight lines in the image stay straight on
 * the wall and a polygon's real-world area is simply the shoelace area of
 * its back-projected vertices. Per-pixel area (needed for raster masks
 * such as detected windows) is  dA = d²·f / D(v)³.
 *
 * With β = 0 the model collapses to a constant scale f/d px per metre,
 * i.e. the plain "pixels per metre" approach.
 *
 * The unknown wall distance d is solved from one reference segment of
 * known real length (any orientation): every back-projected coordinate is
 * linear in d, so d = meters / length_on_plane(d = 1).
 */

import type { Point } from "./types";

export interface CameraModel {
  width: number;
  height: number;
  /** Focal length in pixels. */
  focalPx: number;
  /** Camera pitch in radians, positive = tilted up. */
  tiltRad: number;
}

export interface PlaneModel extends CameraModel {
  /** Perpendicular distance from camera to wall plane, in metres. */
  distanceM: number;
}

/** Typical smartphone main camera ≈ 24–26 mm equivalent. */
export const DEFAULT_F35_MM = 25;

/**
 * Pixel focal length from a 35 mm–equivalent focal length.
 *
 * The 35 mm equivalent is defined by the diagonal (43.27 mm). Phone main
 * sensors are 4:3, whose long side is then 34.6 mm-equivalent. Both full
 * 4:3 photos and 16:9 video frames (cropped from the full sensor width)
 * keep the full long side, so f_px = f35 · longSide / 34.6 regardless of
 * portrait/landscape orientation.
 */
export function focalPxFromF35(
  f35mm: number,
  width: number,
  height: number,
): number {
  return (f35mm * Math.max(width, height)) / 34.6;
}

/**
 * Camera pitch (degrees, positive = pointing above the horizon) from a
 * DeviceOrientationEvent's beta/gamma.
 *
 * Per the W3C spec (intrinsic Z-X'-Y'' rotation), the device z-axis (out of
 * the screen) has world-up component cosβ·cosγ. The rear camera looks along
 * −z, so its elevation is asin(−cosβ·cosγ). This works in both portrait
 * and landscape, and is stable near β = 90° where gamma is ill-defined.
 * (beta = 90 → phone upright → 0°; beta > 90 → top tilted toward the user
 * → camera points up.)
 */
export function cameraPitchDegFromOrientation(
  betaDeg: number,
  gammaDeg: number,
): number {
  const b = (betaDeg * Math.PI) / 180;
  const g = (gammaDeg * Math.PI) / 180;
  const s = Math.max(-1, Math.min(1, -Math.cos(b) * Math.cos(g)));
  return (Math.asin(s) * 180) / Math.PI;
}

function denom(cam: CameraModel, v: number): number {
  return v * Math.sin(cam.tiltRad) + cam.focalPx * Math.cos(cam.tiltRad);
}

/** Back-project an image point onto the wall plane at distance d (metres).
 *  X to the right, Y up, origin at the camera's horizontal axis. */
export function backProject(
  cam: CameraModel,
  p: Point,
  distanceM: number,
): { X: number; Y: number } | null {
  const u = p.x - cam.width / 2;
  const v = p.y - cam.height / 2;
  const D = denom(cam, v);
  if (D <= 1e-6) return null; // at or beyond the vanishing line
  const s = Math.sin(cam.tiltRad);
  const c = Math.cos(cam.tiltRad);
  return {
    X: (distanceM * u) / D,
    Y: (distanceM * (cam.focalPx * s - v * c)) / D,
  };
}

/** Length of an image segment on the wall plane, for distance d. */
export function segmentLengthOnPlane(
  cam: CameraModel,
  a: Point,
  b: Point,
  distanceM: number,
): number | null {
  const A = backProject(cam, a, distanceM);
  const B = backProject(cam, b, distanceM);
  if (!A || !B) return null;
  return Math.hypot(A.X - B.X, A.Y - B.Y);
}

/** Solve the wall distance from one reference segment of known length. */
export function solvePlane(
  cam: CameraModel,
  ref: { point1: Point; point2: Point; meters: number },
): PlaneModel | null {
  const unit = segmentLengthOnPlane(cam, ref.point1, ref.point2, 1);
  if (!unit || unit <= 0 || !(ref.meters > 0)) return null;
  return { ...cam, distanceM: ref.meters / unit };
}

/** Real-world area (m²) of an image polygon lying on the wall plane. */
export function polygonAreaM2(plane: PlaneModel, points: Point[]): number | null {
  if (points.length < 3) return null;
  const world: { X: number; Y: number }[] = [];
  for (const p of points) {
    const w = backProject(plane, p, plane.distanceM);
    if (!w) return null;
    world.push(w);
  }
  let a = 0;
  for (let i = 0; i < world.length; i++) {
    const j = (i + 1) % world.length;
    a += world[i].X * world[j].Y - world[j].X * world[i].Y;
  }
  return Math.abs(a) / 2;
}

/** Real-world area (m²) represented by one image pixel at row y. */
export function pixelAreaM2(plane: PlaneModel, y: number): number {
  const v = y - plane.height / 2;
  const D = denom(plane, v);
  if (D <= 1e-6) return 0;
  return (plane.distanceM * plane.distanceM * plane.focalPx) / (D * D * D);
}

/** Plain shoelace area in pixels (for diagnostics). */
export function polygonPixelArea(points: Point[]): number {
  let a = 0;
  for (let i = 0; i < points.length; i++) {
    const j = (i + 1) % points.length;
    a += points[i].x * points[j].y - points[j].x * points[i].y;
  }
  return Math.abs(a) / 2;
}

/** Even-odd point-in-polygon test. */
export function pointInPolygon(p: Point, poly: Point[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i];
    const b = poly[j];
    if (
      a.y > p.y !== b.y > p.y &&
      p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x
    ) {
      inside = !inside;
    }
  }
  return inside;
}

/** Build a camera model from capture metadata. */
export function makeCameraModel(opts: {
  width: number;
  height: number;
  f35mm?: number | null;
  tiltDeg?: number | null;
}): CameraModel {
  const f35 = opts.f35mm && opts.f35mm > 0 ? opts.f35mm : DEFAULT_F35_MM;
  const tilt = opts.tiltDeg ?? 0;
  // Ignore implausible readings (sensor glitches, phone lying flat).
  const safeTilt = Number.isFinite(tilt) && Math.abs(tilt) < 45 ? tilt : 0;
  return {
    width: opts.width,
    height: opts.height,
    focalPx: focalPxFromF35(f35, opts.width, opts.height),
    tiltRad: (safeTilt * Math.PI) / 180,
  };
}
