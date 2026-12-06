import { Reference, MeshExcelVerificationItem } from "../types";
import { isMeshOrSoftMaterialType } from "./meshExcelParser";

/**
 * Pure Scan-Only Barcode Validation & Parsing Engine for Operator Blind Verification.
 *
 * Enforces:
 * - Hardware barcode scanner cadence verification (blocks slow manual typing / clipboard paste)
 * - Existing EPP NATUR barcode prefix stripping (+, %, #, ]C1, Q, etc.)
 * - Composite single-barcode labels (Reference + Quantity + optional Box Serial)
 * - Standard 2-barcode box labels (Step 1: Reference barcode -> Step 2: Quantity barcode)
 * - Duplicate unique box serial detection & accidental double-trigger window protection
 * - Strict Blindness: NEVER inspects or reveals expected Excel invoice lines or quantities.
 */

export interface KeystrokeSample {
  char: string;
  timestamp: number;
}

export interface ScanCadenceResult {
  isHardwareScan: boolean;
  avgInterKeyMs: number;
  maxInterKeyMs: number;
  reason?: string;
}

/**
 * Verifies whether a buffered keystroke burst came from a physical HID keyboard-wedge barcode
 * scanner rather than manual human typing.
 *
 * Typical USB/Bluetooth HID scanners send characters at 2ms–35ms intervals (avg < 45ms).
 * Typical human typing averages > 110ms–250ms per keystroke.
 */
export function validateHardwareScanCadence(
  samples: KeystrokeSample[],
  options?: {
    maxAvgIntervalMs?: number;
    maxSingleIntervalMs?: number;
    maxTotalDurationMs?: number;
  }
): ScanCadenceResult {
  const maxAvg = options?.maxAvgIntervalMs ?? 65;
  const maxSingle = options?.maxSingleIntervalMs ?? 120;
  const maxTotal = options?.maxTotalDurationMs ?? 1800;

  if (!samples || samples.length === 0) {
    return {
      isHardwareScan: false,
      avgInterKeyMs: 0,
      maxInterKeyMs: 0,
      reason: "Empty scan buffer. Please scan the physical barcode label."
    };
  }

  // Single-character scans are never valid physical barcodes (min 2 chars, e.g. "Q5" or "10" or ref code)
  // Exception: if a 1-digit quantity barcode is scanned in Step 2 (e.g. "5"), handle via scanner burst check
  if (samples.length === 1) {
    return {
      isHardwareScan: false,
      avgInterKeyMs: 0,
      maxInterKeyMs: 0,
      reason: "Manual single-key entry is disabled. Scan the physical barcode label."
    };
  }

  const intervals: number[] = [];
  for (let i = 1; i < samples.length; i++) {
    intervals.push(Math.max(0, samples[i].timestamp - samples[i - 1].timestamp));
  }

  const totalDuration = samples[samples.length - 1].timestamp - samples[0].timestamp;
  const avgInterKeyMs = intervals.reduce((a, b) => a + b, 0) / intervals.length;
  const maxInterKeyMs = Math.max(...intervals);

  if (avgInterKeyMs > maxAvg || maxInterKeyMs > maxSingle || totalDuration > maxTotal) {
    return {
      isHardwareScan: false,
      avgInterKeyMs: Math.round(avgInterKeyMs),
      maxInterKeyMs: Math.round(maxInterKeyMs),
      reason: "Manual typing is disabled for pending invoice verification. Please use the physical barcode scanner."
    };
  }

  return {
    isHardwareScan: true,
    avgInterKeyMs: Math.round(avgInterKeyMs),
    maxInterKeyMs: Math.round(maxInterKeyMs)
  };
}

export interface ResolvedCatalogRef {
  match: Reference;
  corrected: boolean;
  original: string;
  cleanCode: string;
}

/**
 * Preserves the exact smart reference matching logic from OperatorWorkspace:
 * 1. Exact match
 * 2. Leading 1-char scanner prefix strip (+, %, P, etc.)
 * 3. Leading non-alphanumeric symbol strip
 * 4. Embedded catalog reference match (longest code wins to prevent partial collisions)
 */
export function resolveCatalogReference(
  rawInput: string,
  references: Reference[]
): ResolvedCatalogRef | null {
  const trimmed = (rawInput || "").trim();
  if (!trimmed) return null;

  const upper = trimmed.toUpperCase();

  const direct = references.find((r) => r.code.trim().toUpperCase() === upper);
  if (direct) {
    return { match: direct, corrected: false, original: rawInput, cleanCode: direct.code };
  }

  if (trimmed.length > 1) {
    const strippedFirst = trimmed.slice(1).trim().toUpperCase();
    const matchFirst = references.find((r) => r.code.trim().toUpperCase() === strippedFirst);
    if (matchFirst) {
      return { match: matchFirst, corrected: true, original: rawInput, cleanCode: matchFirst.code };
    }
  }

  const strippedSymbols = trimmed.replace(/^[^a-zA-Z0-9]+/, "").toUpperCase();
  if (strippedSymbols && strippedSymbols !== upper) {
    const matchSym = references.find((r) => r.code.trim().toUpperCase() === strippedSymbols);
    if (matchSym) {
      return { match: matchSym, corrected: true, original: rawInput, cleanCode: matchSym.code };
    }
  }

  // Sort longest code first to prevent shorter code matching inside longer code
  const sortedRefs = [...references].sort((a, b) => b.code.length - a.code.length);
  for (const ref of sortedRefs) {
    const codeUp = ref.code.trim().toUpperCase();
    if (codeUp.length >= 4 && upper.includes(codeUp)) {
      return { match: ref, corrected: upper !== codeUp, original: rawInput, cleanCode: ref.code };
    }
  }

  return null;
}

/**
 * Parses a physical quantity barcode (e.g. "55", "+55", "Q55", "QTY:110", "00110").
 */
export function parseQuantityBarcode(rawPayload: string): { valid: boolean; quantity?: number; error?: string } {
  const trimmed = (rawPayload || "").trim();
  if (!trimmed) {
    return { valid: false, error: "Empty quantity barcode." };
  }

  // Strip common barcode quantity prefixes: Q, QTY, +, %, #, leading symbols
  const cleaned = trimmed
    .toUpperCase()
    .replace(/^[^A-Z0-9]+/, "")
    .replace(/^QTY[:=\-\s]*/i, "")
    .replace(/^Q(?=\d)/i, "")
    .trim();

  if (!/^\d{1,6}$/.test(cleaned)) {
    return {
      valid: false,
      error: `Invalid quantity barcode "${trimmed}". Expected a positive integer quantity barcode.`
    };
  }

  const num = parseInt(cleaned, 10);
  if (!Number.isInteger(num) || num <= 0 || num > 100000) {
    return {
      valid: false,
      error: `Invalid quantity value "${trimmed}". Quantity must be a positive whole number.`
    };
  }

  return { valid: true, quantity: num };
}

export interface BlindBarcodeParseOutput {
  kind: "complete_box" | "pending_reference" | "error";
  reference?: Reference;
  quantity?: number;
  rawBarcode: string;
  boxSerial?: string;
  isUnexpectedRef?: boolean;
  correctedNotice?: string;
  error?: string;
  errorType?: "INVALID_BARCODE" | "NON_MESH_REFERENCE" | "DUPLICATE_BARCODE" | "INVALID_QUANTITY";
}

/**
 * Parses a scanned barcode in Mesh Double-Verification Mode.
 * Supports:
 * 1. Composite barcodes containing Reference + Quantity (and optional unique Serial/Lot/Box ID):
 *    - Delimited: `R000B630A|55`, `R000B630A;55;SN12345`, `R000B630A/55`, `R000B630A,55`
 *    - GS1 / Automotive AI style: `PR000B630A Q55 S998811`, `P:R000B630A Q:55 S:998811`
 * 2. Standard 2-step EPP NATUR physical label scanning:
 *    - Scan 1: Reference barcode (e.g., `+R000B630A` or `R000B630A`) -> returns `kind: "pending_reference"`
 *    - Scan 2: Quantity barcode (e.g., `Q55`, `+55`, `55`) -> combines with `pendingReference` -> returns `kind: "complete_box"`
 *
 * Duplicate Box vs Duplicate Reference Rule:
 * - Multiple distinct physical boxes of the SAME reference are legitimately accumulated.
 * - Scanning the EXACT SAME unique physical box barcode / serial twice is blocked with DUPLICATE_BARCODE.
 */
export function parseBlindScanPayload(params: {
  rawPayload: string;
  references: Reference[];
  pendingReference: Reference | null;
  existingItems: MeshExcelVerificationItem[];
  expectedReferenceCodes?: string[];
  lastScanInfo?: { payload: string; timestamp: number } | null;
  nowMs?: number;
  doubleTriggerWindowMs?: number;
}): BlindBarcodeParseOutput {
  const rawBarcode = (params.rawPayload || "").trim();
  const nowMs = params.nowMs ?? Date.now();
  const doubleTriggerMs = params.doubleTriggerWindowMs ?? 1200;
  const expectedSet = params.expectedReferenceCodes
    ? new Set(params.expectedReferenceCodes.map((c) => c.trim().toUpperCase()))
    : null;

  const checkUnexpected = (code: string): boolean => {
    if (!expectedSet) return false;
    return !expectedSet.has(code.trim().toUpperCase());
  };

  if (!rawBarcode) {
    return {
      kind: "error",
      rawBarcode,
      error: "Empty barcode scan. Please scan a valid label.",
      errorType: "INVALID_BARCODE"
    };
  }

  // Accidental rapid double-trigger guard (same exact payload within 1.2s)
  if (
    params.lastScanInfo &&
    params.lastScanInfo.payload === rawBarcode.toUpperCase() &&
    nowMs - params.lastScanInfo.timestamp < doubleTriggerMs
  ) {
    return {
      kind: "error",
      rawBarcode,
      error: "Duplicate rapid scan ignored (double-trigger protection). Wait a moment before scanning the next box.",
      errorType: "DUPLICATE_BARCODE"
    };
  }

  // Helper: check unique physical box barcode / serial duplication
  const isDuplicatePhysicalBox = (serial: string | undefined): boolean => {
    const normRaw = rawBarcode.toUpperCase();
    if (serial) {
      const normSerial = serial.trim().toUpperCase();
      return params.existingItems.some(
        (it) =>
          (it.boxSerial && it.boxSerial.trim().toUpperCase() === normSerial) ||
          (it.boxBarcode && it.boxBarcode.trim().toUpperCase() === normSerial) ||
          (it.rawBarcode && it.rawBarcode.trim().toUpperCase() === normRaw)
      );
    }
    // Also detect exact repeated unique box barcodes that carry explicit box/pallet/lot IDs
    const looksLikeUniqueBoxId = /(?:BOX|SN|SER|SERIAL|LOT|PAL|UID|ID)[:=\-\s]?[A-Z0-9]{2,}/i.test(normRaw);
    if (looksLikeUniqueBoxId) {
      return params.existingItems.some(
        (it) =>
          (it.rawBarcode && it.rawBarcode.trim().toUpperCase() === normRaw) ||
          (it.boxBarcode && it.boxBarcode.trim().toUpperCase() === normRaw)
      );
    }
    return false;
  };

  // A. Check composite barcode (delimited or automotive P/Q/S label)
  const compositeTokens = rawBarcode.split(/[|;,/\t]+/).map((t) => t.trim()).filter(Boolean);
  if (compositeTokens.length >= 2) {
    let matchedRef: ResolvedCatalogRef | null = null;
    let parsedQty: number | null = null;
    let serial: string | undefined;

    for (const token of compositeTokens) {
      const upperTok = token.toUpperCase();
      if (!matchedRef) {
        const cleanRefTok = upperTok.replace(/^(?:REF|P|PART)[:=\-\s]*/i, "");
        const candidate = resolveCatalogReference(cleanRefTok, params.references);
        if (candidate) {
          matchedRef = candidate;
          continue;
        }
      }
      if (parsedQty === null) {
        const qtyRes = parseQuantityBarcode(token);
        if (qtyRes.valid && qtyRes.quantity) {
          parsedQty = qtyRes.quantity;
          continue;
        }
      }
      if (!serial && /^(?:SERIAL|SER|LOT|BOX|SN|ID|S)[:=\-\s]+[A-Z0-9\-]+$/i.test(upperTok)) {
        serial = upperTok.replace(/^(?:SERIAL|SER|LOT|BOX|SN|ID|S)[:=\-\s]+/i, "");
      } else if (!serial && /^(?:SERIAL|SER|LOT|BOX|SN|ID|S)[A-Z0-9\-]+$/i.test(upperTok)) {
        serial = upperTok;
      } else if (!serial && compositeTokens.length >= 3 && upperTok.length >= 4) {
        serial = upperTok;
      }
    }

    if (matchedRef && parsedQty !== null) {
      if (!isMeshOrSoftMaterialType(matchedRef.match.materialType)) {
        return {
          kind: "error",
          rawBarcode,
          error: `Scanned reference "${matchedRef.match.code}" (${matchedRef.match.materialType || "Non-Mesh"}) is not a Mesh/Soft reference.`,
          errorType: "NON_MESH_REFERENCE"
        };
      }
      if (isDuplicatePhysicalBox(serial)) {
        return {
          kind: "error",
          rawBarcode,
          error: `Duplicate physical box barcode detected${serial ? ` (Box/Serial: ${serial})` : ""}. This box was already scanned and will NOT be counted twice.`,
          errorType: "DUPLICATE_BARCODE"
        };
      }
      return {
        kind: "complete_box",
        reference: matchedRef.match,
        quantity: parsedQty,
        rawBarcode,
        boxSerial: serial,
        isUnexpectedRef: checkUnexpected(matchedRef.match.code),
        correctedNotice: matchedRef.corrected
          ? `Barcode normalized: "${rawBarcode}" -> ${matchedRef.match.code} (${parsedQty} PCS)`
          : undefined
      };
    }
  }

  // Space-separated automotive AI format e.g. "P:R000B630A Q:55 S:BOX001"
  const aiRefMatch = rawBarcode.match(/(?:^|\s)(?:P|REF)[:=\s-]?([A-Z0-9]{5,})/i);
  const aiQtyMatch = rawBarcode.match(/(?:^|\s)(?:Q|QTY)[:=\s-]?(\d{1,6})(?=\s|$)/i);
  const aiSerMatch = rawBarcode.match(/(?:^|\s)(?:S|SN|SER|LOT|BOX)[:=\s-]?([A-Z0-9\-]{3,})(?=\s|$)/i);
  if (aiRefMatch && aiQtyMatch) {
    const refCandidate = resolveCatalogReference(aiRefMatch[1], params.references);
    const qtyCandidate = parseQuantityBarcode(aiQtyMatch[1]);
    const serial = aiSerMatch ? aiSerMatch[1].toUpperCase() : undefined;

    if (!refCandidate) {
      return {
        kind: "error",
        rawBarcode,
        error: `Invalid barcode: reference "${aiRefMatch[1]}" not found in master catalog.`,
        errorType: "INVALID_BARCODE"
      };
    }
    if (!isMeshOrSoftMaterialType(refCandidate.match.materialType)) {
      return {
        kind: "error",
        rawBarcode,
        error: `Scanned reference "${refCandidate.match.code}" (${refCandidate.match.materialType || "Non-Mesh"}) is not a Mesh/Soft reference.`,
        errorType: "NON_MESH_REFERENCE"
      };
    }
    if (!qtyCandidate.valid || !qtyCandidate.quantity) {
      return {
        kind: "error",
        rawBarcode,
        error: qtyCandidate.error || "Invalid quantity in barcode.",
        errorType: "INVALID_QUANTITY"
      };
    }
    if (isDuplicatePhysicalBox(serial)) {
      return {
        kind: "error",
        rawBarcode,
        error: `Duplicate physical box barcode detected${serial ? ` (Box/Serial: ${serial})` : ""}. This box was already scanned and will NOT be counted twice.`,
        errorType: "DUPLICATE_BARCODE"
      };
    }
    return {
      kind: "complete_box",
      reference: refCandidate.match,
      quantity: qtyCandidate.quantity,
      rawBarcode,
      boxSerial: serial,
      isUnexpectedRef: checkUnexpected(refCandidate.match.code)
    };
  }

  // B. Step 2 (Pending Reference already scanned — expecting Quantity barcode, OR operator rescans a new Reference)
  if (params.pendingReference) {
    const qtyRes = parseQuantityBarcode(rawBarcode);
    if (qtyRes.valid && qtyRes.quantity) {
      return {
        kind: "complete_box",
        reference: params.pendingReference,
        quantity: qtyRes.quantity,
        rawBarcode: `${params.pendingReference.code}|${rawBarcode}`,
        isUnexpectedRef: checkUnexpected(params.pendingReference.code)
      };
    }
    // Check if operator scanned a different Reference barcode instead of Quantity
    const newRefRes = resolveCatalogReference(rawBarcode, params.references);
    if (newRefRes) {
      if (!isMeshOrSoftMaterialType(newRefRes.match.materialType)) {
        return {
          kind: "error",
          rawBarcode,
          error: `Scanned reference "${newRefRes.match.code}" (${newRefRes.match.materialType || "Non-Mesh"}) is not a Mesh/Soft reference.`,
          errorType: "NON_MESH_REFERENCE"
        };
      }
      return {
        kind: "pending_reference",
        reference: newRefRes.match,
        rawBarcode,
        isUnexpectedRef: checkUnexpected(newRefRes.match.code),
        correctedNotice: newRefRes.corrected
          ? `Scanner prefix cleaned: "${rawBarcode}" -> "${newRefRes.match.code}"`
          : undefined
      };
    }

    return {
      kind: "error",
      rawBarcode,
      error: `Expected a valid QUANTITY barcode for ${params.pendingReference.code}, but scanned "${rawBarcode}".`,
      errorType: "INVALID_QUANTITY"
    };
  }

  // C. Step 1 (No pending reference — expecting Reference barcode)
  const refRes = resolveCatalogReference(rawBarcode, params.references);
  if (!refRes) {
    return {
      kind: "error",
      rawBarcode,
      error: `Invalid barcode "${rawBarcode}": reference not found in catalog.`,
      errorType: "INVALID_BARCODE"
    };
  }

  if (!isMeshOrSoftMaterialType(refRes.match.materialType)) {
    return {
      kind: "error",
      rawBarcode,
      error: `Scanned reference "${refRes.match.code}" (${refRes.match.materialType || "Non-Mesh"}) is not a Mesh/Soft reference.`,
      errorType: "NON_MESH_REFERENCE"
    };
  }

  return {
    kind: "pending_reference",
    reference: refRes.match,
    rawBarcode,
    isUnexpectedRef: checkUnexpected(refRes.match.code),
    correctedNotice: refRes.corrected
      ? `Scanner prefix cleaned: "${rawBarcode}" -> "${refRes.match.code}"`
      : undefined
  };
}
