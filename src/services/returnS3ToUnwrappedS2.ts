import { InventoryTransaction, Reference, UserRole } from "../types";

export interface ReturnS3Tx {
  get(collectionName: string, docId: string): Promise<Record<string, any> | null>;
  set(
    collectionName: string,
    docId: string,
    data: Record<string, any>,
    options?: { merge?: boolean }
  ): void;
}

export interface ReturnS3StoreAdapter {
  runTransaction<T>(fn: (tx: ReturnS3Tx) => Promise<T>): Promise<T>;
}

export interface ParsedReturnQrResult {
  match: Reference;
  corrected: boolean;
  original: string;
  cleanCode: string;
  extractedQuantity?: number;
}

export interface ExecuteReturnS3Params {
  reference: string;
  quantity: number;
  operatorName: string;
  operatorRole?: UserRole;
  rawQrCode?: string;
  notes?: string;
  requestId?: string;
  timestamp?: string;
}

export interface ExecuteReturnS3Result {
  reference: string;
  quantity: number;
  transaction: InventoryTransaction;
  balances: {
    stock1Before: number;
    stock1After: number;
    stock2Before: number;
    stock2After: number;
    stock2NormalBefore: number;
    stock2NormalAfter: number;
    stock2UnwrappedBefore: number;
    stock2UnwrappedAfter: number;
    stock3Before: number;
    stock3After: number;
    currentStockBefore: number;
    currentStockAfter: number;
  };
}

export const RETURN_S3_MOVEMENT_TYPE = "RETURN S3->UNWRAPPED S2" as const;
export const RETURN_S3_STOCK_FLOW = "Stock 3 -> Unwrapped S2" as const;
export const RETURN_S3_OPERATION_TYPE = "RETURN_S3_TO_UNWRAPPED_S2" as const;

const ALLOWED_RETURN_ROLES: ReadonlySet<string> = new Set(["operator", "supervisor", "admin"]);

// In-flight mutex keyed by requestId (and per reference+operator for concurrent double-taps)
const inFlightReturnLocks = new Set<string>();

function sanitizeRequestKey(raw: string): string {
  return raw
    .trim()
    .replace(/[^a-zA-Z0-9_\-:.]/g, "_")
    .slice(0, 96);
}

function stripUndefinedDeep<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return value;
  }
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(value as Record<string, any>)) {
    if (v !== undefined) {
      out[k] = stripUndefinedDeep(v);
    }
  }
  return out as T;
}

/**
 * Identifies the catalog Reference (and optional embedded quantity) from a scanned QR code
 * or barcode string while preserving the exact raw scanned payload.
 */
export function parseReturnQrPayload(
  rawInput: string,
  references: Reference[]
): ParsedReturnQrResult | null {
  const trimmed = (rawInput || "").trim();
  if (!trimmed || !Array.isArray(references) || references.length === 0) return null;

  const upper = trimmed.toUpperCase();
  let match: Reference | undefined;
  let corrected = false;

  // 1. Direct exact match
  match = references.find((r) => r.code.trim().toUpperCase() === upper);

  // 2. Leading 1-character scanner prefix strip (e.g. "+REF", "PREF")
  if (!match && trimmed.length > 1) {
    const strippedFirst = trimmed.slice(1).trim().toUpperCase();
    match = references.find((r) => r.code.trim().toUpperCase() === strippedFirst);
    if (match) corrected = true;
  }

  // 3. Strip leading non-alphanumeric symbols
  if (!match) {
    const strippedSymbols = trimmed.replace(/^[^a-zA-Z0-9]+/, "").toUpperCase();
    if (strippedSymbols && strippedSymbols !== upper) {
      match = references.find((r) => r.code.trim().toUpperCase() === strippedSymbols);
      if (match) corrected = true;
    }
  }

  // 4. Embedded reference inside QR/composite barcode (longest code wins to avoid partial collisions)
  if (!match) {
    const sorted = [...references].sort((a, b) => b.code.length - a.code.length);
    for (const ref of sorted) {
      const codeUp = ref.code.trim().toUpperCase();
      if (codeUp.length >= 3 && upper.includes(codeUp)) {
        match = ref;
        corrected = upper !== codeUp;
        break;
      }
    }
  }

  if (!match) return null;

  // Extract optional quantity embedded in composite QR codes:
  // Supports: "P R000B630A Q 10", "R000B630A QTY:10", "R000B630A|10", "R000B630A;10;SN1"
  let extractedQuantity: number | undefined;
  const codeUp = match.code.trim().toUpperCase();
  const remainder = upper.replace(codeUp, " ");

  const taggedQtyMatch = remainder.match(/(?:^|[\s|;,/])(?:QTY|Q)[:=\-\s]*(\d{1,6})(?=$|[\s|;,/])/i);
  if (taggedQtyMatch) {
    const parsed = parseInt(taggedQtyMatch[1], 10);
    if (Number.isInteger(parsed) && parsed > 0 && parsed <= 100000) {
      extractedQuantity = parsed;
    }
  } else if (/[|;,/]/.test(trimmed)) {
    const segments = trimmed
      .split(/[|;,/]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const seg of segments) {
      const segUp = seg.toUpperCase();
      if (segUp === codeUp || segUp.includes(codeUp)) continue;
      if (/^\d{1,6}$/.test(seg)) {
        const parsed = parseInt(seg, 10);
        if (Number.isInteger(parsed) && parsed > 0 && parsed <= 100000) {
          extractedQuantity = parsed;
          break;
        }
      }
    }
  }

  return {
    match,
    corrected,
    original: trimmed,
    cleanCode: match.code,
    extractedQuantity
  };
}

/**
 * Atomically moves returned material from Stock 3 (S3) to Unwrapped S2 (`stock2Disassembly`).
 *
 * Strict Invariants Enforced:
 * - S3 decreases by `quantity` (rejected if insufficient S3 stock; never goes negative).
 * - Unwrapped S2 (`stock2Disassembly`) increases by `quantity`.
 * - Normal S2 (`stock2Normal`) is NEVER modified.
 * - Stock 1 (`stock1`) is NEVER modified.
 * - Total Stock 2 (`stock2`) = `stock2Normal + stock2Disassembly`.
 * - Total Reference Stock (`currentStock`) = `stock1 + stock2 + stock3` (preserved).
 * - Duplicate submissions sharing the same `requestId` are atomically rejected via transaction ID check.
 */
export async function executeReturnS3ToUnwrappedS2Core(
  params: ExecuteReturnS3Params,
  store: ReturnS3StoreAdapter
): Promise<ExecuteReturnS3Result> {
  const operatorName = typeof params.operatorName === "string" ? params.operatorName.trim() : "";
  if (!operatorName) {
    throw new Error("UNAUTHORIZED_OPERATOR: Operator identity is required to process a return.");
  }

  if (params.operatorRole !== undefined) {
    const normalizedRole = String(params.operatorRole).trim().toLowerCase();
    if (!ALLOWED_RETURN_ROLES.has(normalizedRole)) {
      throw new Error(`PERMISSION_DENIED: Role "${params.operatorRole}" is not authorized to process returns.`);
    }
  }

  const cleanRef = typeof params.reference === "string" ? params.reference.trim().toUpperCase() : "";
  if (!cleanRef || !/^[A-Z0-9_\-./]+$/.test(cleanRef)) {
    throw new Error(`INVALID_REFERENCE: Reference "${params.reference}" is invalid.`);
  }

  const qty = Number(params.quantity);
  if (!Number.isFinite(qty) || !Number.isInteger(qty) || qty <= 0 || qty > 100000) {
    throw new Error("INVALID_QUANTITY: Return quantity must be a positive whole number.");
  }

  const timestamp = params.timestamp || new Date().toISOString();
  const cleanQr = typeof params.rawQrCode === "string" ? params.rawQrCode.trim() : "";
  const cleanNotes = typeof params.notes === "string" ? params.notes.trim() : "";
  const explicitReqId = typeof params.requestId === "string" ? sanitizeRequestKey(params.requestId) : "";

  const transId = explicitReqId
    ? `trans-ret-s3-u2-${explicitReqId}`
    : `trans-ret-s3-u2-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;

  const lockKey = explicitReqId ? `req:${explicitReqId}` : `op:${cleanRef}:${operatorName.toLowerCase()}`;
  if (inFlightReturnLocks.has(lockKey)) {
    throw new Error("DUPLICATE_RETURN_BLOCKED: This return submission is already being processed.");
  }
  inFlightReturnLocks.add(lockKey);

  try {
    return await store.runTransaction(async (tx) => {
      // 1. Atomic duplicate submission guard when requestId is provided
      if (explicitReqId) {
        const existingTx = await tx.get("transactions", transId);
        if (existingTx) {
          throw new Error(
            `DUPLICATE_RETURN_BLOCKED: Return request "${explicitReqId}" was already processed. Duplicate stock movement blocked.`
          );
        }
      }

      // 2. Read authoritative reference document
      const rawRef = (await tx.get("references", cleanRef)) as Reference | null;
      if (!rawRef) {
        throw new Error(`REFERENCE_NOT_FOUND: Reference "${cleanRef}" does not exist in master catalog.`);
      }

      const stock1Before = typeof rawRef.stock1 === "number" ? rawRef.stock1 : 0;
      const stock2Before = typeof rawRef.stock2 === "number" ? rawRef.stock2 : 0;
      const stock3Before = typeof rawRef.stock3 === "number" ? rawRef.stock3 : 0;

      const stock2UnwrappedBefore =
        typeof rawRef.stock2Disassembly === "number" ? rawRef.stock2Disassembly : 0;
      const stock2NormalBefore =
        typeof rawRef.stock2Normal === "number" &&
        rawRef.stock2Normal + stock2UnwrappedBefore === stock2Before
          ? rawRef.stock2Normal
          : stock2Before - stock2UnwrappedBefore;

      // 3. Prevent negative S3 stock
      if (qty > stock3Before) {
        throw new Error(
          `INSUFFICIENT_S3_STOCK: Insufficient Stock 3 for Reference "${cleanRef}". Available: ${stock3Before} pcs, requested return: ${qty} pcs.`
        );
      }

      // 4. Compute exact post-return balances (ONLY S3 and Unwrapped S2 change)
      const stock1After = stock1Before; // NEVER modified
      const stock2NormalAfter = stock2NormalBefore; // NEVER modified
      const stock2UnwrappedAfter = stock2UnwrappedBefore + qty;
      const stock2After = stock2NormalAfter + stock2UnwrappedAfter;
      const stock3After = stock3Before - qty;

      const currentStockBefore = stock1Before + stock2Before + stock3Before;
      const currentStockAfter = stock1After + stock2After + stock3After;

      // 5. Commit atomic Reference balance update
      tx.set(
        "references",
        cleanRef,
        stripUndefinedDeep({
          stock1: stock1After,
          stock2: stock2After,
          stock2Normal: stock2NormalAfter,
          stock2Disassembly: stock2UnwrappedAfter,
          stock3: stock3After,
          currentStock: currentStockAfter,
          lastUpdate: timestamp
        }),
        { merge: true }
      );

      // 6. Commit atomic movement history transaction record preserving QR, ref, operator & timestamp
      const qrNoteSegment = cleanQr ? ` | QR: ${cleanQr}` : "";
      const extraNoteSegment = cleanNotes ? ` | ${cleanNotes}` : "";

      const txRecord: InventoryTransaction = stripUndefinedDeep({
        id: transId,
        barcode: cleanQr || cleanRef,
        reference: cleanRef,
        movementType: RETURN_S3_MOVEMENT_TYPE,
        stock: RETURN_S3_STOCK_FLOW,
        destinationStock: "Stock 2" as const,
        stock2Subtype: "disassembly" as const,
        operationType: RETURN_S3_OPERATION_TYPE,
        quantity: qty,
        expectedQty: qty,
        actualQty: qty,
        difference: 0,
        operatorName,
        timestamp,
        stock1Before,
        stock1After,
        stock2Before,
        stock2After,
        stock2NormalBefore,
        stock2NormalAfter,
        stock2DisassemblyBefore: stock2UnwrappedBefore,
        stock2DisassemblyAfter: stock2UnwrappedAfter,
        stock3Before,
        stock3After,
        notes: `Return from Stock 3 to Unwrapped S2. Qty: ${qty} pcs${qrNoteSegment}${extraNoteSegment}`
      });

      tx.set("transactions", transId, txRecord);

      return {
        reference: cleanRef,
        quantity: qty,
        transaction: txRecord,
        balances: {
          stock1Before,
          stock1After,
          stock2Before,
          stock2After,
          stock2NormalBefore,
          stock2NormalAfter,
          stock2UnwrappedBefore,
          stock2UnwrappedAfter,
          stock3Before,
          stock3After,
          currentStockBefore,
          currentStockAfter
        }
      };
    });
  } finally {
    inFlightReturnLocks.delete(lockKey);
  }
}
