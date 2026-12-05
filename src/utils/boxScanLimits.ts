import type { UserRole } from "../types";

/**
 * Authoritative maximum quantity allowed per single box scan for each Mesh reference.
 * Operators MUST scan box-by-box (one box per scan) and cannot enter/scan more than
 * the physical single-box capacity in a single scan.
 */
export const OPERATOR_MAX_QTY_PER_BOX: Readonly<Record<string, number>> = {
  "34316011B": 80,   // HEATING ELEMENT ASSY P33B SW
  "34340679A": 162,  // SOFT PARA CUERO SINTETICO C519
  "34340681C": 100,  // MALLA CALEFACTADA CUERO SINTETICO C519
  "34340687B": 162,  // FOAM PAD SOFT B479 STLINE FOR TEP
  "34340689D": 100,  // HEATING ELEMENT ASSY B479 STLINE FOR TEP
  "34364719C": 100,  // XJF HEATING MAT
  "A025M750B": 100,  // OV64/OV85 HEATING MATERIAL
  "A025M751B": 110,  // HEATING-HOD MAT OV64
  "A026K122B": 140,  // HEATING MAT HES K9 MCM SW OVCTF
  "A026L577A": 100,  // HEAT MAT BJA PH2 ALPINE
  "R000B629B": 110,  // HEATING-HOD PZ1D
  "R000B630A": 110,  // HOD PZ1D
  "R000J600C": 100,  // HEATING MAT CR3 SW
  "R000J601B": 110,  // HEATING-HOD MAT CR3 SW
  "R000J610A": 144,  // SOFT-FOAM CR3 SW
  "R001L200A": 152,  // SOFT OVCTF TEP
  "R001W189B": 55,   // HEATING MAT HES+HOD L74 SW
  "R002W094A": 140   // HEATING MAT HES, K9 MCM SW OVCTF
};

/**
 * Returns the configured maximum PCS per single box scan for a reference code,
 * or null if no per-box limit is defined for that reference.
 */
export function getMaxBoxScanQty(referenceCode?: string | null): number | null {
  if (!referenceCode) return null;
  const normalized = referenceCode.trim().toUpperCase();
  if (!normalized) return null;
  const limit = OPERATOR_MAX_QTY_PER_BOX[normalized];
  return typeof limit === "number" && limit > 0 ? limit : null;
}

export interface BoxScanLimitValidationResult {
  allowed: boolean;
  maxQty: number | null;
  normalizedCode: string;
  error?: string;
}

/**
 * Validates that an operator's single-box scan quantity does not exceed the
 * configured maximum PCS per box for the reference.
 *
 * Applies strictly to operators (`role === "operator"`). Operators must scan
 * box by box (one scan per physical box) rather than combining multiple boxes.
 */
export function validateOperatorBoxScanQuantity(
  referenceCode: string,
  quantity: number,
  userRole?: UserRole | string
): BoxScanLimitValidationResult {
  const normalizedCode = (referenceCode || "").trim().toUpperCase();
  const maxQty = getMaxBoxScanQty(normalizedCode);

  if (userRole !== "operator" || maxQty === null) {
    return { allowed: true, maxQty, normalizedCode };
  }

  if (!Number.isFinite(quantity) || quantity <= 0) {
    return {
      allowed: false,
      maxQty,
      normalizedCode,
      error: "Please scan or enter a valid positive quantity."
    };
  }

  if (quantity > maxQty) {
    return {
      allowed: false,
      maxQty,
      normalizedCode,
      error: `Box scan limit exceeded for ${normalizedCode}: maximum is ${maxQty} PCS per box (attempted ${quantity} PCS). Please scan box by box — one box per scan.`
    };
  }

  return { allowed: true, maxQty, normalizedCode };
}
