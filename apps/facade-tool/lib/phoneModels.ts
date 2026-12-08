/**
 * Phone model focal length database.
 *
 * f35mm = 35 mm–equivalent focal length of the main (1×) camera lens.
 * Source: manufacturer specs pages (Apple, Samsung) and GSMArena.
 *
 * Pixel focal length used in perspective correction:
 *   f_px = f35mm × longSide / 34.6   (see facadeGeometry.focalPxFromF35)
 */

export interface PhoneModel {
  id: string;
  name: string;
  /** 35 mm–equivalent focal length of main camera (mm). */
  f35mm: number;
}

/** Pixel focal length as a fraction of the image LONG side.
 *  35 mm equivalents refer to the diagonal (43.27 mm); a 4:3 phone sensor's
 *  long side is 34.6 mm-equivalent, so f_px / longSide = f35mm / 34.6. */
export function focalRatioFromModel(model: PhoneModel): number {
  return model.f35mm / 34.6;
}

export const PHONE_MODELS: PhoneModel[] = [
  // ── Apple iPhone ──────────────────────────────────────────────────────────
  // Source: apple.com/fi/iphone-*/specs/
  { id: "iphone16pro",   name: "iPhone 16 Pro / Pro Max",   f35mm: 24 },
  { id: "iphone16",      name: "iPhone 16 / Plus",           f35mm: 26 },
  { id: "iphone15pro",   name: "iPhone 15 Pro / Pro Max",   f35mm: 24 },
  { id: "iphone15",      name: "iPhone 15 / Plus",           f35mm: 26 },
  { id: "iphone14pro",   name: "iPhone 14 Pro / Pro Max",   f35mm: 24 },
  { id: "iphone14",      name: "iPhone 14 / Plus",           f35mm: 26 },
  { id: "iphone13",      name: "iPhone 13 / mini",           f35mm: 26 },
  { id: "iphone12",      name: "iPhone 12 (kaikki)",         f35mm: 26 },
  { id: "iphonese3",     name: "iPhone SE (3. sukupolvi)",   f35mm: 28 },

  // ── Samsung Galaxy ────────────────────────────────────────────────────────
  // Source: samsung.com/fi/smartphones/ ja gsmarena.com
  { id: "s25ultra",      name: "Samsung Galaxy S25 Ultra",  f35mm: 23 },
  { id: "s25",           name: "Samsung Galaxy S25 / S25+", f35mm: 23 },
  { id: "s24ultra",      name: "Samsung Galaxy S24 Ultra",  f35mm: 24 },
  { id: "s24",           name: "Samsung Galaxy S24 / S24+", f35mm: 24 },
  { id: "a55",           name: "Samsung Galaxy A55",         f35mm: 23 },
  { id: "a35",           name: "Samsung Galaxy A35",         f35mm: 26 },

  // ── Google Pixel ──────────────────────────────────────────────────────────
  // Source: store.google.com/fi/ ja gsmarena.com
  { id: "pixel9pro",     name: "Google Pixel 9 Pro",         f35mm: 27 },
  { id: "pixel9",        name: "Google Pixel 9",             f35mm: 25 },

  // ── Generic fallback ─────────────────────────────────────────────────────
  { id: "other",         name: "Muu / En tiedä",             f35mm: 24 },
];

const LS_KEY = "facade-phone-model-id";

export function getStoredPhoneModel(): PhoneModel | null {
  try {
    const id = localStorage.getItem(LS_KEY);
    if (!id) return null;
    return PHONE_MODELS.find((m) => m.id === id) ?? null;
  } catch {
    return null;
  }
}

export function storePhoneModel(model: PhoneModel): void {
  try {
    localStorage.setItem(LS_KEY, model.id);
  } catch {
    /* private mode */
  }
}

/** Stored 35 mm–equivalent focal length, or null if no model selected
 *  (callers then fall back to DEFAULT_F35_MM in facadeGeometry). */
export function getStoredF35mm(): number | null {
  const model = getStoredPhoneModel();
  return model && model.id !== "other" ? model.f35mm : null;
}
