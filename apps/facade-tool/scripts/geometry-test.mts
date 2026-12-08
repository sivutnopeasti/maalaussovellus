// Synthetic tests for lib/facadeGeometry.ts.
// Projects a wall of known size into an image with a known camera, then
// checks that the measurement pipeline recovers the true area.
//
// Run: node scripts/geometry-test.mts   (Node ≥ 22.18, type stripping)

import {
  backProject,
  cameraPitchDegFromOrientation,
  focalPxFromF35,
  makeCameraModel,
  pixelAreaM2,
  pointInPolygon,
  polygonAreaM2,
  solvePlane,
  type PlaneModel,
} from "../lib/facadeGeometry.ts";

type P = { x: number; y: number };
let failures = 0;
function check(name: string, got: number, want: number, tolPct: number) {
  const err = ((got - want) / want) * 100;
  const ok = Math.abs(err) <= tolPct;
  if (!ok) failures++;
  console.log(
    `${ok ? "OK  " : "FAIL"} ${name}: got ${got.toFixed(4)}, want ${want.toFixed(4)} (${err >= 0 ? "+" : ""}${err.toFixed(3)} %)`,
  );
}

/** Forward projection of a wall point (X right, Y up relative to camera
 *  height, wall at distance d) into image pixels. */
function project(
  X: number,
  Y: number,
  d: number,
  f: number,
  beta: number,
  w: number,
  h: number,
): P {
  const yc = Y * Math.cos(beta) - d * Math.sin(beta);
  const zc = Y * Math.sin(beta) + d * Math.cos(beta);
  return { x: w / 2 + (f * X) / zc, y: h / 2 - (f * yc) / zc };
}

const scenarios = [
  { name: "vaaka 1920x1080, kallistus 0°", w: 1920, h: 1080, tilt: 0 },
  { name: "vaaka 1920x1080, kallistus +8°", w: 1920, h: 1080, tilt: 8 },
  { name: "vaaka 1920x1080, kallistus +12°", w: 1920, h: 1080, tilt: 12 },
  { name: "pysty 1080x1920, kallistus +15°", w: 1080, h: 1920, tilt: 15 },
  { name: "pysty 1080x1920, kallistus −5°", w: 1080, h: 1920, tilt: -5 },
];

for (const s of scenarios) {
  const cam = makeCameraModel({ width: s.w, height: s.h, f35mm: 26, tiltDeg: s.tilt });
  const beta = cam.tiltRad;
  const f = cam.focalPx;
  const d = 14;
  const camH = 1.5;
  // Gable wall: 8 m wide, 3 m corner height, ridge at 5.5 m, plinth at 0.4 m.
  const yb = 0.4 - camH;
  const corners = [
    project(-4, yb, d, f, beta, s.w, s.h),
    project(4, yb, d, f, beta, s.w, s.h),
    project(4, 3 - camH, d, f, beta, s.w, s.h),
    project(0, 5.5 - camH, d, f, beta, s.w, s.h),
    project(-4, 3 - camH, d, f, beta, s.w, s.h),
  ];
  const trueArea = 8 * (3 - 0.4) + 0.5 * 8 * 2.5;

  // Reference 1: measured base line (8.00 m) between the bottom corners.
  const plane = solvePlane(cam, { point1: corners[0], point2: corners[1], meters: 8 });
  if (!plane) throw new Error("solvePlane failed");
  check(`${s.name} — pohjaviiva-referenssi, pinta-ala`, polygonAreaM2(plane, corners)!, trueArea, 0.01);
  check(`${s.name} — ratkaistu etäisyys`, plane.distanceM, d, 0.01);

  // Reference 2: vertical door edge 2.1 m (door bottom at plinth).
  const door0 = project(1, yb, d, f, beta, s.w, s.h);
  const door1 = project(1, yb + 2.1, d, f, beta, s.w, s.h);
  const plane2 = solvePlane(cam, { point1: door0, point2: door1, meters: 2.1 });
  check(`${s.name} — pystyreferenssi, pinta-ala`, polygonAreaM2(plane2!, corners)!, trueArea, 0.01);

  // Raster integration of a 1.2 × 1.4 m window (as a mask would be).
  const win = [
    project(-2.5, 1.2 - camH, d, f, beta, s.w, s.h),
    project(-1.3, 1.2 - camH, d, f, beta, s.w, s.h),
    project(-1.3, 2.6 - camH, d, f, beta, s.w, s.h),
    project(-2.5, 2.6 - camH, d, f, beta, s.w, s.h),
  ];
  let rasterArea = 0;
  const minX = Math.floor(Math.min(...win.map((p) => p.x)));
  const maxX = Math.ceil(Math.max(...win.map((p) => p.x)));
  const minY = Math.floor(Math.min(...win.map((p) => p.y)));
  const maxY = Math.ceil(Math.max(...win.map((p) => p.y)));
  for (let y = minY; y <= maxY; y++) {
    const pa = pixelAreaM2(plane as PlaneModel, y + 0.5);
    for (let x = minX; x <= maxX; x++) {
      if (pointInPolygon({ x: x + 0.5, y: y + 0.5 }, win)) rasterArea += pa;
    }
  }
  check(`${s.name} — ikkunamaskin pinta-ala (rasteri)`, rasterArea, 1.2 * 1.4, 3);

  // Round trip of a single point.
  const bp = backProject(plane, corners[3], plane.distanceM)!;
  check(`${s.name} — harjan korkeus`, bp.Y + camH, 5.5, 0.01);
}

// Pitch from device orientation.
check("pitch: beta 90 → 0°", cameraPitchDegFromOrientation(90, 0) + 100, 100, 0.001);
check("pitch: beta 100 → +10° (kamera ylös)", cameraPitchDegFromOrientation(100, 0), 10, 0.01);
check("pitch: beta 80 → −10° (kamera alas)", cameraPitchDegFromOrientation(80, 0), -10, 0.01);
check("pitch: vaaka-asento beta 0, gamma −80 → −10°", cameraPitchDegFromOrientation(0, -80), -10, 0.01);
check("focal: 26 mm, 1920x1080 → 1442.8 px", focalPxFromF35(26, 1920, 1080), 1442.77, 0.01);

if (failures > 0) {
  console.error(`\n${failures} testiä epäonnistui`);
  process.exit(1);
}
console.log("\nKaikki testit läpi.");
