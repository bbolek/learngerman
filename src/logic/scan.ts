import type { QueryDb } from '@/logic/lookup';
import { normalize } from '@/logic/normalize';

/**
 * Pure logic for the camera scanner: turning ML Kit OCR output into clean,
 * tappable German words and resolving them against the bundled dictionary.
 * OCR frames are in photo pixel coordinates; mapFrameToView projects them
 * onto the preview image shown with "contain" fit.
 */

export interface ScanFrame {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ScanPoint {
  x: number;
  y: number;
}

/** A word box that follows the text's slant: `frame` rotated by `angle` around its center. */
export interface ScanBox {
  frame: ScanFrame;
  /** Clockwise rotation in radians. */
  angle: number;
}

/** Minimal shape of an ML Kit text element (one recognized word). */
export interface ScanElement {
  text: string;
  /** Axis-aligned bounds; much larger than the word when the text is slanted. */
  frame?: ScanFrame | null;
  /** The word's actual corners, clockwise from the text's own top-left. */
  cornerPoints?: readonly ScanPoint[] | null;
}

export interface ScanWord {
  /** Cleaned spelling as printed ("Bäckerei", "S-Bahn"). */
  word: string;
  /** normalize()d key used for dictionary matching. */
  norm: string;
  frame: ScanFrame | null;
  cornerPoints: readonly ScanPoint[] | null;
}

/**
 * Strip surrounding punctuation/quotes/digits from an OCR token, keeping
 * inner hyphens and apostrophes ("S-Bahn", "geht's"). Returns null for
 * tokens that aren't a plausible word: no letters, single letters, numbers,
 * or leftover symbol runs.
 */
export function cleanScannedWord(raw: string): string | null {
  const stripped = raw.normalize('NFC').replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '');
  if (stripped.length < 2 || stripped.length > 40) return null;
  if (!/^\p{L}+(?:[-'’]\p{L}+)*$/u.test(stripped)) return null;
  return stripped;
}

/** Clean every OCR element into a ScanWord, dropping non-words. */
export function collectScanWords(elements: ScanElement[]): ScanWord[] {
  const words: ScanWord[] = [];
  for (const el of elements) {
    const word = cleanScannedWord(el.text);
    if (!word) continue;
    words.push({
      word,
      norm: normalize(word),
      frame: el.frame ?? null,
      cornerPoints: el.cornerPoints ?? null,
    });
  }
  return words;
}

/** Unique words by normalized spelling, keeping first-seen (reading) order. */
export function dedupeScanWords(words: ScanWord[]): ScanWord[] {
  const seen = new Set<string>();
  const out: ScanWord[] = [];
  for (const w of words) {
    if (seen.has(w.norm)) continue;
    seen.add(w.norm);
    out.push(w);
  }
  return out;
}

export interface ScanHit {
  lemmaId: number;
  lemma: string;
  pos: string;
  gender: string | null;
  level: string;
  gloss: string;
}

const HIT_COLS = `l.id AS lemmaId, l.lemma, l.pos, l.gender, l.level,
  (SELECT en FROM senses WHERE lemma_id = l.id ORDER BY sense_order LIMIT 1) AS gloss`;

/**
 * Batch-resolve scanned words to dictionary entries: exact lemma match first,
 * then inflected forms ("Häuser" → Haus). Returns a map keyed by norm;
 * unmatched words are simply absent. Mirrors the precedence of
 * resolveExampleWords but stays on the injectable QueryDb surface so jest
 * can run it against the real built DB.
 */
export async function resolveScanWords(
  db: QueryDb,
  norms: string[]
): Promise<Map<string, ScanHit>> {
  const map = new Map<string, ScanHit>();
  const unique = [...new Set(norms)];
  if (unique.length === 0) return map;

  const marks = unique.map(() => '?').join(',');
  const lemmaRows = await db.getAllAsync<ScanHit & { lemma_norm: string }>(
    `SELECT ${HIT_COLS}, l.lemma_norm FROM lemmas l WHERE l.lemma_norm IN (${marks})
     ORDER BY l.freq_rank IS NULL, l.freq_rank`,
    unique
  );
  for (const r of lemmaRows) {
    if (!map.has(r.lemma_norm)) {
      const { lemma_norm: _n, ...hit } = r;
      map.set(r.lemma_norm, hit);
    }
  }

  const rest = unique.filter((n) => !map.has(n));
  if (rest.length > 0) {
    const formRows = await db.getAllAsync<ScanHit & { form_norm: string }>(
      `SELECT ${HIT_COLS}, f.form_norm FROM forms f JOIN lemmas l ON l.id = f.lemma_id
       WHERE f.form_norm IN (${rest.map(() => '?').join(',')})
       ORDER BY l.freq_rank IS NULL, l.freq_rank`,
      rest
    );
    for (const r of formRows) {
      if (!map.has(r.form_norm)) {
        const { form_norm: _n, ...hit } = r;
        map.set(r.form_norm, hit);
      }
    }
  }
  return map;
}

/**
 * Rotate/mirror an OCR frame from the photo's stored-pixel (buffer) space
 * into the upright space the photo is displayed in.
 *
 * iOS saves camera photos with the sensor's landscape pixels plus an EXIF
 * orientation tag (expo-camera reports upright width/height and the tag via
 * `exif.Orientation`), and ML Kit on iOS returns frames in the raw buffer's
 * coordinates — so a portrait shot (orientation 6) comes back with frames
 * rotated 90° against the displayed image. Android's ML Kit input applies
 * the EXIF rotation itself, so callers pass 1 there (no-op).
 *
 * `photo` is the upright size as reported by the camera. Unknown/missing
 * orientation values leave the frame untouched.
 */
export function uprightScanFrame(
  frame: ScanFrame,
  exifOrientation: number,
  photo: { width: number; height: number }
): ScanFrame {
  const { left: x, top: y, width: w, height: h } = frame;
  const pw = photo.width;
  const ph = photo.height;
  switch (exifOrientation) {
    case 2: // mirrored horizontally
      return { left: pw - (x + w), top: y, width: w, height: h };
    case 3: // rotated 180°
      return { left: pw - (x + w), top: ph - (y + h), width: w, height: h };
    case 4: // mirrored vertically
      return { left: x, top: ph - (y + h), width: w, height: h };
    case 5: // mirrored + rotated 90° CW
      return { left: y, top: x, width: h, height: w };
    case 6: // rotated 90° CW (portrait, home button right)
      return { left: pw - (y + h), top: x, width: h, height: w };
    case 7: // mirrored + rotated 90° CCW
      return { left: pw - (y + h), top: ph - (x + w), width: h, height: w };
    case 8: // rotated 90° CCW (portrait upside-down grip)
      return { left: y, top: ph - (x + w), width: h, height: w };
    default:
      return frame;
  }
}

/** uprightScanFrame for a single point (a frame without extent). */
export function uprightScanPoint(
  point: ScanPoint,
  exifOrientation: number,
  photo: { width: number; height: number }
): ScanPoint {
  const { left, top } = uprightScanFrame(
    { left: point.x, top: point.y, width: 0, height: 0 },
    exifOrientation,
    photo
  );
  return { x: left, y: top };
}

/**
 * The tight, possibly rotated box around a word. OCR frames are axis-aligned,
 * so on slanted text they balloon over neighboring words; the corner points
 * describe the word itself. Falls back to the plain frame when the corners
 * are missing, degenerate, or don't describe the same region as the frame.
 */
export function scanWordBox(word: Pick<ScanWord, 'frame' | 'cornerPoints'>): ScanBox | null {
  const { frame, cornerPoints } = word;
  if (!frame) return null;
  const fallback: ScanBox = { frame, angle: 0 };
  if (cornerPoints?.length !== 4) return fallback;

  const xs = cornerPoints.map((p) => p.x);
  const ys = cornerPoints.map((p) => p.y);
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  const right = Math.max(...xs);
  const bottom = Math.max(...ys);
  const tolerance = Math.max(4, 0.25 * Math.min(frame.width, frame.height));
  const matchesFrame =
    Math.abs(left - frame.left) <= tolerance &&
    Math.abs(top - frame.top) <= tolerance &&
    Math.abs(right - (frame.left + frame.width)) <= tolerance &&
    Math.abs(bottom - (frame.top + frame.height)) <= tolerance;
  if (!matchesFrame) return fallback;

  // Average opposite edges: perspective makes the corners a slight trapezoid.
  const [tl, tr, br, bl] = cornerPoints;
  const alongX = (tr.x - tl.x + br.x - bl.x) / 2;
  const alongY = (tr.y - tl.y + br.y - bl.y) / 2;
  const width = Math.hypot(alongX, alongY);
  const height = Math.hypot((bl.x - tl.x + br.x - tr.x) / 2, (bl.y - tl.y + br.y - tr.y) / 2);
  if (!(width >= 1 && height >= 1)) return fallback;

  const cx = (tl.x + tr.x + br.x + bl.x) / 4;
  const cy = (tl.y + tr.y + br.y + bl.y) / 4;
  return {
    frame: { left: cx - width / 2, top: cy - height / 2, width, height },
    angle: Math.atan2(alongY, alongX),
  };
}

/** Padding around a word box, as a fraction of its height. */
const PAD_LEFT = 0.6;
const PAD_RIGHT = 0.25;
const PAD_Y = 0.08;
/** Share of the gap between two words that the right-hand word may fill. */
const GAP_SHARE_LEFT = 0.7;

/**
 * Widen word boxes so they cover the whole word. ML Kit's word boundaries are
 * imprecise on small text and often cut off the first letter, sometimes part
 * of the last. The padding grows into the gap to the neighboring words on the
 * same line but never past it, so padded boxes don't run into each other.
 * Entries line up with the input; null stays null.
 */
export function padScanBoxes(boxes: readonly (ScanBox | null)[]): (ScanBox | null)[] {
  return boxes.map((box) => {
    if (!box) return null;
    const { left, top, width, height } = box.frame;
    const cx = left + width / 2;
    const cy = top + height / 2;
    const cos = Math.cos(box.angle);
    const sin = Math.sin(box.angle);

    let gapLeft = Infinity;
    let gapRight = Infinity;
    for (const other of boxes) {
      if (!other || other === box) continue;
      const dx = other.frame.left + other.frame.width / 2 - cx;
      const dy = other.frame.top + other.frame.height / 2 - cy;
      // Offset along and across this word's own text direction.
      const along = dx * cos + dy * sin;
      const across = dy * cos - dx * sin;
      if (Math.abs(across) > height / 2) continue;
      const gap = Math.max(0, Math.abs(along) - (width + other.frame.width) / 2);
      if (along < 0) gapLeft = Math.min(gapLeft, gap);
      else gapRight = Math.min(gapRight, gap);
    }

    const padLeft = Math.min(PAD_LEFT * height, GAP_SHARE_LEFT * gapLeft);
    const padRight = Math.min(PAD_RIGHT * height, (1 - GAP_SHARE_LEFT) * gapRight);
    const padY = PAD_Y * height;
    // Uneven padding moves the center along the text direction.
    const shift = (padRight - padLeft) / 2;
    const w = width + padLeft + padRight;
    const h = height + 2 * padY;
    return {
      frame: {
        left: cx + shift * cos - w / 2,
        top: cy + shift * sin - h / 2,
        width: w,
        height: h,
      },
      angle: box.angle,
    };
  });
}

/**
 * Project a photo-pixel frame onto a view that shows the photo with
 * "contain" fit (letterboxed, centered). Returns null when the photo
 * dimensions are unusable so callers can skip the overlay.
 */
export function mapFrameToView(
  frame: ScanFrame,
  photo: { width: number; height: number },
  view: { width: number; height: number }
): ScanFrame | null {
  if (photo.width <= 0 || photo.height <= 0 || view.width <= 0 || view.height <= 0) return null;
  const scale = Math.min(view.width / photo.width, view.height / photo.height);
  const offsetX = (view.width - photo.width * scale) / 2;
  const offsetY = (view.height - photo.height * scale) / 2;
  return {
    left: offsetX + frame.left * scale,
    top: offsetY + frame.top * scale,
    width: frame.width * scale,
    height: frame.height * scale,
  };
}

/**
 * Reconcile the camera-reported photo size with the size the image actually
 * decodes to (EXIF applied). When EXIF data is requested on Android,
 * expo-camera leaves the sensor's landscape pixels un-rotated and reports
 * those dimensions, while ML Kit and the image view both work in the upright
 * orientation. The scanner no longer requests EXIF there, so this is only a
 * safety net. If the decoded aspect disagrees with the reported
 * one, swap width/height so frames and the preview share one space.
 */
export function uprightPhotoSize(
  reported: { width: number; height: number },
  decoded: { width: number; height: number } | null
): { width: number; height: number } {
  if (!decoded || decoded.width <= 0 || decoded.height <= 0) return reported;
  if (reported.width === reported.height) return reported;
  const reportedPortrait = reported.height > reported.width;
  const decodedPortrait = decoded.height > decoded.width;
  if (decoded.width === decoded.height || reportedPortrait === decodedPortrait) return reported;
  return { width: reported.height, height: reported.width };
}
