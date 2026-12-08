import { NextRequest, NextResponse } from "next/server";
import { configureFal, OPENING_PROMPTS, runSam3 } from "@/lib/fal";
import type { OpeningMask } from "@/lib/types";

export const maxDuration = 60;

/** Masks below this confidence are dropped. */
const MIN_SCORE = 0.4;

/**
 * POST /api/openings
 *
 * Body: { imageUrl: string }  — fal-hosted image URL (from /api/upload)
 * Returns: { openings: OpeningMask[] }
 *
 * Runs SAM 3 once per opening concept (window, door, garage door) in
 * parallel. The client intersects the masks with the user's wall polygon
 * and subtracts their perspective-corrected area. A failed prompt is
 * skipped rather than failing the whole request — measurement must work
 * even if detection is unavailable.
 */
export async function POST(req: NextRequest) {
  try {
    const { imageUrl } = (await req.json()) as { imageUrl?: string };
    if (!imageUrl) {
      return NextResponse.json(
        { error: "imageUrl is required" },
        { status: 400 },
      );
    }
    configureFal();

    const results = await Promise.allSettled(
      OPENING_PROMPTS.map((p) => runSam3(imageUrl, p)),
    );

    const openings: OpeningMask[] = [];
    results.forEach((r, i) => {
      if (r.status !== "fulfilled") {
        console.error("[/api/openings]", OPENING_PROMPTS[i], r.reason);
        return;
      }
      const masks = r.value.masks ?? [];
      masks.forEach((m, j) => {
        const score = r.value.scores?.[j] ?? r.value.metadata?.[j]?.score;
        if (typeof score === "number" && score < MIN_SCORE) return;
        if (!m?.url) return;
        openings.push({ url: m.url, label: OPENING_PROMPTS[i], score });
      });
    });

    return NextResponse.json({
      openings,
      failedPrompts: results
        .map((r, i) => (r.status === "rejected" ? OPENING_PROMPTS[i] : null))
        .filter(Boolean),
    });
  } catch (err) {
    console.error("[/api/openings]", err);
    return NextResponse.json(
      { error: "Opening detection failed", detail: String(err) },
      { status: 500 },
    );
  }
}
