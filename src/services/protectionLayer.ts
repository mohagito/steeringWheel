import {
  doc,
  getDoc,
  getDocFromCache,
  setDoc,
  updateDoc,
  deleteDoc,
  writeBatch,
  runTransaction,
  collection,
  Transaction,
  getDocs,
  serverTimestamp
} from "firebase/firestore";
import { db } from "../firebase";
import {
  ProtectionLog,
  ProtectionEventType,
  InventoryTransaction,
  Delivery,
  Production,
  DisassemblyEntry,
  ScrapEntry,
  Adjustment,
  ReceivingInvoice,
  Box,
  Reference,
  MeshInventoryAdjustment,
  MeshPhysicalInventoryParams,
  MeshExcelInvoicePublic,
  User
} from "../types";
import { getISOWeekCode } from "../utils/timeUtils";
import {
  executeReturnS3ToUnwrappedS2Core,
  ExecuteReturnS3Params,
  ExecuteReturnS3Result,
  RETURN_S3_MOVEMENT_TYPE,
  RETURN_S3_STOCK_FLOW,
  ReturnS3StoreAdapter
} from "./returnS3ToUnwrappedS2";
import {
  editReceivingInvoiceAfterScan,
  ReceivingInvoiceStoreAdapter
} from "./receivingInvoiceCorrection";

// In-Memory Idempotency / Duplicate Prevention Cache (Window: 10 seconds)
const duplicateGuardCache = new Map<string, { timestamp: number; result: any }>();

// Periodic cleanup of stale cache keys
const dedupCleanupInterval = setInterval(() => {
  const now = Date.now();
  for (const [key, val] of duplicateGuardCache.entries()) {
    if (now - val.timestamp > 60000) {
      duplicateGuardCache.delete(key);
    }
  }
}, 60000);
if (typeof dedupCleanupInterval.unref === "function") {
  dedupCleanupInterval.unref();
}

/**
 * Defensive Security: Operation ID validation (Blocks forged, script-injected, or malformed IDs)
 */
export function validateOperationId(id: any, fieldName = "operationId"): { valid: boolean; error?: string; cleanId: string } {
  if (typeof id !== "string" || !id.trim()) {
    return { valid: false, error: `${fieldName} must be a non-empty string.`, cleanId: "" };
  }
  const clean = id.trim();
  if (clean.length > 128) {
    return { valid: false, error: `${fieldName} exceeds maximum permitted length (128 characters).`, cleanId: clean };
  }
  // Safe ID pattern: letters, numbers, hyphens, underscores, dots, colons
  if (!/^[a-zA-Z0-9_\-\.:]+$/.test(clean)) {
    return { valid: false, error: `${fieldName} contains illegal or forged characters.`, cleanId: clean };
  }
  return { valid: true, cleanId: clean };
}

/**
 * Defensive Security: Reference code validation (Blocks invalid reference IDs, malformed references)
 */
export function validateReferenceCode(code: any, fieldName = "reference"): { valid: boolean; error?: string; cleanCode: string } {
  if (typeof code !== "string" || !code.trim()) {
    return { valid: false, error: `${fieldName} code must be a non-empty string.`, cleanCode: "" };
  }
  const clean = code.trim().toUpperCase();
  if (clean.length < 2 || clean.length > 60) {
    return { valid: false, error: `${fieldName} code must be between 2 and 60 characters (got: "${clean}").`, cleanCode: clean };
  }
  if (clean.includes("..") || clean.includes("/") || clean.includes("\\") || !/^[a-zA-Z0-9_\-\. ]+$/.test(clean)) {
    return { valid: false, error: `${fieldName} code "${clean}" contains invalid characters.`, cleanCode: clean };
  }
  return { valid: true, cleanCode: clean };
}

/**
 * Defensive Security: Timestamp validation (Blocks forged future timestamps or malformed date values)
 */
export function validateTimestamp(ts: any): { valid: boolean; cleanTimestamp: string } {
  if (!ts) {
    return { valid: true, cleanTimestamp: new Date().toISOString() };
  }
  const parsed = Date.parse(ts);
  if (isNaN(parsed)) {
    return { valid: false, cleanTimestamp: new Date().toISOString() };
  }
  // Block timestamps more than 24 hours in the future
  if (parsed > Date.now() + 24 * 60 * 60 * 1000) {
    return { valid: false, cleanTimestamp: new Date().toISOString() };
  }
  return { valid: true, cleanTimestamp: new Date(parsed).toISOString() };
}

/**
 * Defensive Security: Session verification (FAILS CLOSED if session is missing or unauthenticated)
 */
export function assertAuthorizedSession(
  user?: { id?: string; fullName?: string; role?: string } | null
): { id: string; fullName: string; role: "operator" | "supervisor" | "admin" } {
  if (!user || !user.fullName || !user.role) {
    const err = "UNAUTHORIZED_ACCESS: No authenticated user session.";
    logProtectionIncident({
      eventType: "UNAUTHORIZED_ACTION_BLOCKED",
      attemptedOperation: "SESSION_AUTHENTICATION",
      reason: err,
      operator: "Unauthenticated",
      source: "DefensiveSecurityLayer"
    });
    throw new Error(err);
  }
  const cleanRole = user.role.toLowerCase() as "operator" | "supervisor" | "admin";
  if (cleanRole !== "operator" && cleanRole !== "supervisor" && cleanRole !== "admin") {
    const err = `UNAUTHORIZED_ACCESS: Invalid user role "${user.role}".`;
    logProtectionIncident({
      eventType: "UNAUTHORIZED_ACTION_BLOCKED",
      attemptedOperation: "SESSION_AUTHENTICATION",
      reason: err,
      operator: user.fullName,
      source: "DefensiveSecurityLayer"
    });
    throw new Error(err);
  }
  return { id: user.id || user.fullName, fullName: user.fullName, role: cleanRole };
}

/**
 * Defensive Security: Manager/Admin Action Gate (BLOCKS Operators from performing Manager/Admin actions)
 */
export function assertManagerOrAdminAction(
  actionName: string,
  role?: string,
  operatorName?: string
): void {
  const cleanRole = (role || "").toLowerCase();
  if (cleanRole === "operator" || (cleanRole !== "admin" && cleanRole !== "supervisor")) {
    const err = `PERMISSION_DENIED: Operators are not authorized to perform Manager/Admin action "${actionName}". Supervisor or Manager authorization required.`;
    logProtectionIncident({
      eventType: "UNAUTHORIZED_ACTION_BLOCKED",
      attemptedOperation: actionName,
      reason: err,
      operator: operatorName || "Operator",
      source: "DefensiveSecurityLayer"
    });
    throw new Error(err);
  }
}

/**
 * Defensive Security: User Account and Role Protection
 * 1. BLOCKS non-admin users from creating, editing, or deleting accounts
 * 2. BLOCKS users from altering their own role or permissions (self-escalation defense)
 */
export function assertCanManageUser(
  actingUser: { id?: string; role?: string; fullName?: string } | null | undefined,
  targetUserId: string,
  updatedFields?: any
): void {
  if (!actingUser || (actingUser.role !== "admin" && actingUser.role !== "supervisor")) {
    const err = "PERMISSION_DENIED: Only Administrators can create, modify, or delete user accounts.";
    logProtectionIncident({
      eventType: "UNAUTHORIZED_ACTION_BLOCKED",
      attemptedOperation: "USER_MANAGEMENT",
      reason: err,
      operator: actingUser?.fullName || "Anonymous",
      source: "DefensiveSecurityLayer"
    });
    throw new Error(err);
  }

  // Self-role / Self-permission escalation defense
  if (actingUser.id === targetUserId && updatedFields && updatedFields.role && updatedFields.role !== actingUser.role) {
    const err = "SECURITY_VIOLATION: Users are strictly forbidden from altering their own role or permissions.";
    logProtectionIncident({
      eventType: "ROLE_MODIFICATION_BLOCKED",
      attemptedOperation: "SELF_ROLE_MODIFICATION",
      reason: err,
      operator: actingUser.fullName,
      source: "DefensiveSecurityLayer",
      payloadSummary: JSON.stringify({ targetUserId, attemptedRole: updatedFields.role })
    });
    throw new Error(err);
  }

  // Supervisor-to-Admin privilege escalation defense
  if (actingUser.role !== "admin" && updatedFields && updatedFields.role === "admin") {
    const err = "SECURITY_VIOLATION: Only Administrators may assign the admin role.";
    logProtectionIncident({
      eventType: "ROLE_MODIFICATION_BLOCKED",
      attemptedOperation: "ADMIN_ROLE_ESCALATION",
      reason: err,
      operator: actingUser.fullName,
      source: "DefensiveSecurityLayer",
      payloadSummary: JSON.stringify({ targetUserId, attemptedRole: updatedFields.role })
    });
    throw new Error(err);
  }
}

/**
 * Defensive Security: Audit Immutability Guard
 * BLOCKS deletion of historical audit logs in transactions, bezel_operations, or protection_logs.
 */
export function assertAuditImmutability(
  collectionName: string,
  docId: string,
  operation: "delete" | "modify",
  operatorName?: string
): void {
  if (collectionName === "transactions" || collectionName === "bezel_operations" || collectionName === "protection_logs") {
    if (operation === "delete") {
      const err = `SECURITY_VIOLATION: Historical audit record ${collectionName}/${docId} is immutable and cannot be deleted.`;
      logProtectionIncident({
        eventType: "AUDIT_MUTATION_BLOCKED",
        attemptedOperation: `DELETE_${collectionName.toUpperCase()}`,
        reason: err,
        operator: operatorName || "System",
        source: "DefensiveSecurityLayer"
      });
      throw new Error(err);
    }
  }
}

/**
 * Defensive Security: Direct Stock Modification Guard
 * BLOCKS direct stock field overwriting outside approved workflows.
 */
export function assertCanDirectlyModifyStock(
  userRole?: string,
  refCode?: string,
  operatorName?: string
): void {
  const cleanRole = (userRole || "").toLowerCase();
  if (cleanRole === "operator") {
    const err = `SECURITY_VIOLATION: Direct stock modification on reference "${refCode || "unknown"}" is blocked for Operators.`;
    logProtectionIncident({
      eventType: "DIRECT_STOCK_MODIFICATION_BLOCKED",
      attemptedOperation: "DIRECT_STOCK_EDIT",
      reason: err,
      operator: operatorName || "Operator",
      source: "DefensiveSecurityLayer"
    });
    throw new Error(err);
  }
}

/**
 * Recursively cleans undefined values from nested plain objects and arrays before saving to Firestore,
 * while preserving null, primitives, Date, and Firestore Timestamp / FieldValue sentinels.
 */
function deepCleanValue(val: any): any {
  if (val === undefined) return undefined;
  if (val === null || typeof val !== "object") return val;
  if (Array.isArray(val)) {
    return val
      .map((item) => deepCleanValue(item))
      .filter((item) => item !== undefined);
  }
  const proto = Object.getPrototypeOf(val);
  if (proto !== Object.prototype && proto !== null) {
    return val;
  }
  const cleanObj: Record<string, any> = {};
  for (const key of Object.keys(val)) {
    const cleaned = deepCleanValue(val[key]);
    if (cleaned !== undefined) {
      cleanObj[key] = cleaned;
    }
  }
  return cleanObj;
}

export const cleanDocData = <T extends Record<string, any>>(obj: T): T => {
  return deepCleanValue(obj) as T;
};

/**
 * Silently logs database protection incidents to the internal Firestore collection `protection_logs`.
 * This never throws or interferes with normal client-side operation.
 */
export async function logProtectionIncident(incident: Omit<ProtectionLog, "id" | "timestamp"> & { timestamp?: string }): Promise<void> {
  try {
    const logId = `prot-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    const logRef = doc(db, "protection_logs", logId);
    const fullLog: ProtectionLog = {
      id: logId,
      ...incident,
      timestamp: incident.timestamp || new Date().toISOString()
    };
    // Non-blocking fire-and-forget write
    setDoc(logRef, cleanDocData(fullLog)).catch((err) => {
      console.warn("[ProtectionLayer] Failed to write protection incident log:", err);
    });
  } catch (err) {
    console.warn("[ProtectionLayer] Error preparing incident log:", err);
  }
}

/**
 * Validates whether a quantity is a valid, finite positive number.
 */
export function validateQuantity(
  qty: any,
  fieldName = "quantity",
  options?: { allowZero?: boolean; allowNegative?: boolean }
): { valid: boolean; error?: string; value: number } {
  const num = Number(qty);
  if (qty === null || qty === undefined || typeof qty === "boolean" || isNaN(num) || !isFinite(num)) {
    return { valid: false, error: `${fieldName} must be a valid finite number`, value: 0 };
  }
  if (!options?.allowNegative && num < 0) {
    return { valid: false, error: `${fieldName} cannot be negative (${num})`, value: num };
  }
  if (!options?.allowZero && num === 0) {
    return { valid: false, error: `${fieldName} must be greater than zero`, value: num };
  }
  if (Math.abs(num) > 10000000) {
    return { valid: false, error: `${fieldName} exceeds maximum allowable physical threshold (10,000,000)`, value: num };
  }
  return { valid: true, value: num };
}

export interface ProtectedStockDelta {
  reference: string;
  delta1?: number;
  delta2?: number;
  delta2Subtype?: "normal" | "disassembly";
  targetStock2Normal?: number;
  targetStock2Disassembly?: number;
  delta3?: number;
  // If direct override is desired (e.g. physical count adjustment)
  isDirectOverride?: boolean;
  targetStock1?: number;
  targetStock2?: number;
  targetStock3?: number;
}

export interface ProtectedOperationParams {
  operationType: string;
  deltas?: ProtectedStockDelta[];
  operatorName: string;
  notes?: string;
  reason?: string;
  referenceCode?: string;
  idempotencyKey?: string;
  source?: string;
  // Transactions to log inside the same atomic commit
  transactions?: Omit<InventoryTransaction, "stock1Before" | "stock1After" | "stock2Before" | "stock2After" | "stock3Before" | "stock3After">[];
  // Additional entity writes to commit inside the same atomic transaction
  additionalWrites?: (transaction: Transaction, timestamp: string) => Promise<void> | void;
  // If true, any resulting negative stock will be floored/clamped to 0 instead of rejecting (used for production reversals when finished goods were partially dispatched)
  clampToZeroOnNegative?: boolean;
  // If true, negative resulting stock is allowed and will NOT throw PROTECTION_NEGATIVE_STOCK (e.g. for customer deliveries)
  allowNegativeStock?: boolean;
  // Direct callback execution mode (e.g., used by Dashboard quick actions and OperatorWorkspace)
  execute?: (
    refData: Reference,
    transaction: Transaction
  ) => Promise<{
    stockChanges?: {
      referenceCode: string;
      newStock1: number;
      newStock2: number;
      newStock2Normal?: number;
      newStock2Disassembly?: number;
      newStock3: number;
      newTotal?: number;
    }[];
  } | void>;
}

/**
 * Core Atomic Execution Engine for Protected Stock Operations:
 * 1. Checks duplicate cache
 * 2. Pre-validates all deltas and quantities
 * 3. Runs an atomic Firestore transaction (`runTransaction`)
 * 4. Reads authoritative reference documents directly from Firestore inside the transaction
 * 5. Computes resulting stock levels strictly from the fresh read
 * 6. Enforces Non-Negative Stock guard on stock1, stock2, and stock3
 * 7. Commits reference stock changes, transaction logs, and entity writes atomically
 * 8. Silently logs any blocked attempt to `protection_logs`
 */
export async function executeProtectedStockOperation(
  params: ProtectedOperationParams
): Promise<{ success: boolean; details?: any }> {
  const {
    operationType,
    deltas = [],
    operatorName,
    notes = "",
    reason = "",
    referenceCode,
    idempotencyKey,
    source = "application",
    transactions = [],
    additionalWrites,
    execute,
    clampToZeroOnNegative = false,
    allowNegativeStock = false
  } = params;

  // 1. Idempotency / Duplicate & Replay Check
  const effectiveDedupKey = idempotencyKey || (deltas.length > 0
    ? `auto-${operationType}-${(operatorName || "").trim().toLowerCase()}-${deltas.map(d => `${d.reference}:${d.delta1 || 0}:${d.delta2 || 0}:${d.delta3 || 0}`).join(";")}`
    : undefined);

  if (effectiveDedupKey) {
    const cached = duplicateGuardCache.get(effectiveDedupKey);
    if (cached && Date.now() - cached.timestamp < 10000) {
      console.warn(`[ProtectionLayer] Duplicate operation suppressed for key: ${effectiveDedupKey}`);
      logProtectionIncident({
        eventType: "DUPLICATE_OPERATION_BLOCKED",
        attemptedOperation: operationType,
        reason: `Replayed or duplicate operation suppressed (${effectiveDedupKey})`,
        operator: operatorName,
        source
      });
      return { success: true, details: cached.result };
    }
  }

  // Defensive validation: Operator identity must be present
  if (!operatorName || typeof operatorName !== "string" || !operatorName.trim()) {
    const errStr = `Operation ${operationType} rejected: Operator name is required.`;
    await logProtectionIncident({
      eventType: "UNAUTHORIZED_ACTION_BLOCKED",
      attemptedOperation: operationType,
      reason: errStr,
      operator: "Anonymous",
      source
    });
    throw new Error(errStr);
  }

  const timestamp = new Date().toISOString();

  // Functional callback execution branch (e.g. from Dashboard quick actions)
  if (execute) {
    const targetRefCode = (referenceCode || deltas[0]?.reference || "").trim().toUpperCase();
    if (!targetRefCode) {
      throw new Error(`Reference code is required for ${operationType}`);
    }
    const refCodeCheck = validateReferenceCode(targetRefCode, "Target reference");
    if (!refCodeCheck.valid) {
      throw new Error(refCodeCheck.error);
    }

    try {
      const result = await runTransaction(db, async (transaction) => {
        const refDocRef = doc(db, "references", targetRefCode);
        const refSnap = await transaction.get(refDocRef);

        if (!refSnap.exists()) {
          throw new Error(`Reference "${targetRefCode}" does not exist in master catalog.`);
        }

        const rawData = refSnap.data() as Reference;
        const currentRefData: Reference = {
          ...rawData,
          stock1: typeof rawData.stock1 === "number" ? rawData.stock1 : 0,
          stock2: typeof rawData.stock2 === "number" ? rawData.stock2 : 0,
          stock3: typeof rawData.stock3 === "number" ? rawData.stock3 : 0
        };

        const execResult = await execute(currentRefData, transaction);

        if (execResult && execResult.stockChanges) {
          for (const change of execResult.stockChanges) {
            const code = change.referenceCode.trim().toUpperCase();
            const isTargetRef = code === targetRefCode;
            const prevS1 = isTargetRef ? currentRefData.stock1 : 0;
            const prevS2 = isTargetRef ? currentRefData.stock2 : 0;
            const prevS3 = isTargetRef ? currentRefData.stock3 : 0;

            const s1Violated = change.newStock1 < 0 && (!isTargetRef || change.newStock1 < prevS1);
            const s2Violated = change.newStock2 < 0 && (!isTargetRef || change.newStock2 < prevS2);
            const s3Violated = change.newStock3 < 0 && (!isTargetRef || change.newStock3 < prevS3);

            if (s1Violated || s2Violated || s3Violated) {
              if (
                allowNegativeStock || 
                operationType === "DELIVERY" || 
                operationType === "DELIVERY_UPDATE" ||
                operationType === "SCRAP" ||
                operationType === "SCRAP_UPDATE"
              ) {
                // Negative stock allowed (e.g. customer deliveries, scrap)
              } else if (clampToZeroOnNegative) {
                if (s1Violated) change.newStock1 = 0;
                if (s2Violated) change.newStock2 = 0;
                if (s3Violated) change.newStock3 = 0;
              } else {
                const negStockDetails = [];
                if (s1Violated) negStockDetails.push(`Stock 1 would be ${change.newStock1} (available: ${prevS1})`);
                if (s2Violated) negStockDetails.push(`Stock 2 would be ${change.newStock2} (available: ${prevS2})`);
                if (s3Violated) negStockDetails.push(`Stock 3 would be ${change.newStock3} (available: ${prevS3})`);
                throw new Error(`PROTECTION_NEGATIVE_STOCK:Insufficient stock for Reference "${code}". ${negStockDetails.join(", ")}.`);
              }
            }

            const targetDoc = doc(db, "references", code);
            const total = change.newStock1 + change.newStock2 + change.newStock3;
            const patch: Record<string, any> = {
              stock1: change.newStock1,
              stock2: change.newStock2,
              stock3: change.newStock3,
              currentStock: total,
              lastUpdate: timestamp
            };
            if (change.newStock2Normal !== undefined) patch.stock2Normal = change.newStock2Normal;
            if (change.newStock2Disassembly !== undefined) patch.stock2Disassembly = change.newStock2Disassembly;
            transaction.set(targetDoc, cleanDocData(patch), { merge: true });
          }
        }

        return execResult;
      });

      if (effectiveDedupKey) {
        duplicateGuardCache.set(effectiveDedupKey, { timestamp: Date.now(), result });
      }

      return { success: true, details: result };
    } catch (err: any) {
      const rawMsg = err?.message || String(err);
      if (rawMsg.startsWith("PROTECTION_NEGATIVE_STOCK:")) {
        const cleanReason = rawMsg.replace("PROTECTION_NEGATIVE_STOCK:", "");
        await logProtectionIncident({
          eventType: "NEGATIVE_STOCK_BLOCKED",
          attemptedOperation: operationType,
          reason: cleanReason,
          timestamp,
          operator: operatorName,
          source,
          payloadSummary: JSON.stringify({ referenceCode: targetRefCode, reason })
        });
        throw new Error(cleanReason);
      }
      throw err;
    }
  }

  // Declarative deltas branch - rigorous defensive pre-validation
  for (const d of deltas) {
    const refCheck = validateReferenceCode(d.reference, `Reference in operation ${operationType}`);
    if (!refCheck.valid) {
      await logProtectionIncident({
        eventType: "UNKNOWN_REFERENCE_BLOCKED",
        attemptedOperation: operationType,
        reason: refCheck.error || "Invalid reference code",
        operator: operatorName,
        source
      });
      throw new Error(refCheck.error);
    }

    if (!d.isDirectOverride) {
      if (d.delta1 !== undefined) {
        const q1 = validateQuantity(d.delta1, `Stock 1 delta for ${d.reference}`, { allowNegative: true, allowZero: true });
        if (!q1.valid) throw new Error(q1.error);
      }
      if (d.delta2 !== undefined) {
        const q2 = validateQuantity(d.delta2, `Stock 2 delta for ${d.reference}`, { allowNegative: true, allowZero: true });
        if (!q2.valid) throw new Error(q2.error);
      }
      if (d.delta3 !== undefined) {
        const q3 = validateQuantity(d.delta3, `Stock 3 delta for ${d.reference}`, { allowNegative: true, allowZero: true });
        if (!q3.valid) throw new Error(q3.error);
      }
    }
  }

  // Validate incoming transactions
  for (const tx of transactions) {
    if (tx.id) {
      const idCheck = validateOperationId(tx.id, "Transaction ID");
      if (!idCheck.valid) {
        await logProtectionIncident({
          eventType: "FORGED_OPERATION_BLOCKED",
          attemptedOperation: operationType,
          reason: idCheck.error || "Forged transaction ID",
          operator: operatorName,
          source
        });
        throw new Error(idCheck.error);
      }
    }
  }

  try {
    const result = await runTransaction(db, async (transaction) => {
      // Gather all unique reference document paths
      const uniqueRefCodes = Array.from(new Set(deltas.map((d) => d.reference.trim().toUpperCase())));

      // Step A: Read authoritative reference documents
      const refSnapMap: Record<string, { refDocRef: any; data: Reference; code: string }> = {};

      for (const code of uniqueRefCodes) {
        const refDocRef = doc(db, "references", code);
        const refSnap = await transaction.get(refDocRef);

        if (!refSnap.exists()) {
          const errMsg = `Reference "${code}" does not exist in master catalog. Operation rejected.`;
          throw new Error(errMsg);
        }

        const data = refSnap.data() as Reference;
        refSnapMap[code] = {
          refDocRef,
          data: {
            ...data,
            stock1: typeof data.stock1 === "number" ? data.stock1 : 0,
            stock2: typeof data.stock2 === "number" ? data.stock2 : 0,
            stock3: typeof data.stock3 === "number" ? data.stock3 : 0
          },
          code
        };
      }

      // Step B: Calculate new stock values per reference
      const accumulatedChanges: Record<
        string,
        {
          s1Before: number;
          s2Before: number;
          s2NormalBefore: number;
          s2DisassemblyBefore: number;
          s3Before: number;
          s1After: number;
          s2After: number;
          s2NormalAfter: number;
          s2DisassemblyAfter: number;
          s3After: number;
          s1Overridden: boolean;
          s2Overridden: boolean;
          s3Overridden: boolean;
        }
      > = {};

      for (const code of uniqueRefCodes) {
        const refInfo = refSnapMap[code];
        const disBefore = typeof refInfo.data.stock2Disassembly === "number" ? refInfo.data.stock2Disassembly : 0;
        const s2TotalBefore = refInfo.data.stock2;
        const normBefore =
          typeof refInfo.data.stock2Normal === "number" &&
          refInfo.data.stock2Normal + disBefore === s2TotalBefore
            ? refInfo.data.stock2Normal
            : s2TotalBefore - disBefore;

        accumulatedChanges[code] = {
          s1Before: refInfo.data.stock1,
          s2Before: s2TotalBefore,
          s2NormalBefore: normBefore,
          s2DisassemblyBefore: disBefore,
          s3Before: refInfo.data.stock3,
          s1After: refInfo.data.stock1,
          s2After: s2TotalBefore,
          s2NormalAfter: normBefore,
          s2DisassemblyAfter: disBefore,
          s3After: refInfo.data.stock3,
          s1Overridden: false,
          s2Overridden: false,
          s3Overridden: false
        };
      }

      for (const d of deltas) {
        const code = d.reference.trim().toUpperCase();
        const cur = accumulatedChanges[code];

        if (d.isDirectOverride) {
          if (d.targetStock1 !== undefined) {
            cur.s1After = d.targetStock1;
            cur.s1Overridden = true;
          }
          if (d.targetStock2 !== undefined) {
            cur.s2After = d.targetStock2;
            cur.s2Overridden = true;
            if (d.targetStock2Normal !== undefined) cur.s2NormalAfter = d.targetStock2Normal;
            if (d.targetStock2Disassembly !== undefined) cur.s2DisassemblyAfter = d.targetStock2Disassembly;
            if (d.targetStock2Normal === undefined && d.targetStock2Disassembly === undefined) {
              cur.s2NormalAfter = d.targetStock2 - cur.s2DisassemblyAfter;
            }
          }
          if (d.targetStock3 !== undefined) {
            cur.s3After = d.targetStock3;
            cur.s3Overridden = true;
          }
        } else {
          if (d.delta1 !== undefined) cur.s1After += d.delta1;
          if (d.delta2 !== undefined) {
            if (d.delta2Subtype === "disassembly") {
              cur.s2DisassemblyAfter += d.delta2;
              if (
                d.delta2 < 0 &&
                cur.s2DisassemblyAfter < 0 && 
                !allowNegativeStock && 
                !clampToZeroOnNegative &&
                operationType !== "DELIVERY" &&
                operationType !== "DELIVERY_UPDATE" &&
                operationType !== "SCRAP" &&
                operationType !== "SCRAP_UPDATE"
              ) {
                throw new Error(`PROTECTION_NEGATIVE_STOCK:Insufficient Disassembly Stock 2 for Reference "${code}". Available: ${cur.s2DisassemblyBefore} pcs, requested: ${Math.abs(d.delta2)} pcs.`);
              }
              if (d.delta2 < 0 && cur.s2DisassemblyAfter < 0 && clampToZeroOnNegative) cur.s2DisassemblyAfter = 0;
            } else {
              cur.s2NormalAfter += d.delta2;
              if (
                d.delta2 < 0 &&
                cur.s2NormalAfter < 0 && 
                !allowNegativeStock && 
                !clampToZeroOnNegative &&
                operationType !== "DELIVERY" &&
                operationType !== "DELIVERY_UPDATE" &&
                operationType !== "SCRAP" &&
                operationType !== "SCRAP_UPDATE"
              ) {
                throw new Error(`PROTECTION_NEGATIVE_STOCK:Insufficient Normal Stock 2 for Reference "${code}". Available: ${cur.s2NormalBefore} pcs, requested: ${Math.abs(d.delta2)} pcs.`);
              }
              if (d.delta2 < 0 && cur.s2NormalAfter < 0 && clampToZeroOnNegative) cur.s2NormalAfter = 0;
            }
            cur.s2After = cur.s2NormalAfter + cur.s2DisassemblyAfter;
          }
          if (d.delta3 !== undefined) cur.s3After += d.delta3;
        }
      }

      // Step C: Strict Non-Negative Stock Validation
      // Only enforces non-negative checks on buckets actually decreased or directly overridden by THIS operation
      // (so pre-existing negative balances in unrelated buckets — e.g. Stock 3 = -3 from a delivery — never block S1->S2 Pegadas or replenishments).
      if (
        !allowNegativeStock && 
        operationType !== "DELIVERY" && 
        operationType !== "DELIVERY_UPDATE" &&
        operationType !== "SCRAP" &&
        operationType !== "SCRAP_UPDATE"
      ) {
        for (const code of uniqueRefCodes) {
          const cur = accumulatedChanges[code];
          const s1Violated = cur.s1After < 0 && (cur.s1After < cur.s1Before || cur.s1Overridden);
          const s2Violated = cur.s2After < 0 && (cur.s2After < cur.s2Before || cur.s2Overridden);
          const s3Violated = cur.s3After < 0 && (cur.s3After < cur.s3Before || cur.s3Overridden);

          if (s1Violated || s2Violated || s3Violated) {
            if (clampToZeroOnNegative) {
              if (s1Violated) cur.s1After = 0;
              if (s2Violated) {
                cur.s2After = 0;
                cur.s2NormalAfter = Math.max(0, cur.s2NormalAfter);
                cur.s2DisassemblyAfter = Math.max(0, cur.s2DisassemblyAfter);
                cur.s2After = cur.s2NormalAfter + cur.s2DisassemblyAfter;
              }
              if (s3Violated) cur.s3After = 0;
            } else {
              const negStockDetails = [];
              if (s1Violated) negStockDetails.push(`Stock 1 would be ${cur.s1After} (available: ${cur.s1Before})`);
              if (s2Violated) negStockDetails.push(`Stock 2 would be ${cur.s2After} (available: ${cur.s2Before})`);
              if (s3Violated) negStockDetails.push(`Stock 3 would be ${cur.s3After} (available: ${cur.s3Before})`);

              const rejectionReason = `Insufficient stock for Reference "${code}". ${negStockDetails.join(", ")}.`;
              throw new Error(`PROTECTION_NEGATIVE_STOCK:${rejectionReason}`);
            }
          }
        }
      }

      // Step D: Apply Reference Updates inside Transaction
      for (const code of uniqueRefCodes) {
        const cur = accumulatedChanges[code];
        const refInfo = refSnapMap[code];
        const newTotal = cur.s1After + cur.s2After + cur.s3After;

        transaction.set(
          refInfo.refDocRef,
          cleanDocData({
            stock1: cur.s1After,
            stock2: cur.s2After,
            stock2Normal: cur.s2NormalAfter,
            stock2Disassembly: cur.s2DisassemblyAfter,
            stock3: cur.s3After,
            currentStock: newTotal,
            lastUpdate: timestamp
          }),
          { merge: true }
        );
      }

      // Step E: Write Transaction Audit Records inside Transaction
      for (let i = 0; i < transactions.length; i++) {
        const tx = transactions[i];
        const code = (tx.reference || "").trim().toUpperCase();
        const cur = accumulatedChanges[code] || {
          s1Before: 0,
          s1After: 0,
          s2Before: 0,
          s2After: 0,
          s3Before: 0,
          s3After: 0
        };

        const txId = tx.id || `trans-${operationType.toLowerCase().replace(/[^a-z0-9]/g, "")}-${Date.now()}-${i}`;
        const transDocRef = doc(db, "transactions", txId);

        const fullTxRecord: InventoryTransaction = {
          ...tx,
          id: txId,
          reference: tx.reference || code,
          timestamp: tx.timestamp || timestamp,
          operatorName: tx.operatorName || operatorName,
          stock1Before: cur.s1Before,
          stock1After: cur.s1After,
          stock2Before: cur.s2Before,
          stock2After: cur.s2After,
          stock3Before: cur.s3Before,
          stock3After: cur.s3After
        };

        transaction.set(transDocRef, cleanDocData(fullTxRecord));
      }

      // Step F: Execute any additional entity writes inside the atomic transaction
      if (additionalWrites) {
        await additionalWrites(transaction, timestamp);
      }

      return {
        timestamp,
        updatedReferences: uniqueRefCodes,
        accumulatedChanges
      };
    });

    // Record in idempotency cache
    if (effectiveDedupKey) {
      duplicateGuardCache.set(effectiveDedupKey, { timestamp: Date.now(), result });
    }

    return { success: true, details: result };
  } catch (err: any) {
    const rawMsg = err?.message || String(err);

    if (rawMsg.startsWith("PROTECTION_NEGATIVE_STOCK:")) {
      const cleanReason = rawMsg.replace("PROTECTION_NEGATIVE_STOCK:", "");
      await logProtectionIncident({
        eventType: "NEGATIVE_STOCK_BLOCKED",
        attemptedOperation: operationType,
        reason: cleanReason,
        timestamp,
        operator: operatorName,
        source,
        payloadSummary: JSON.stringify({ deltas, notes })
      });
      throw new Error(cleanReason);
    }

    if (rawMsg.includes("does not exist in master catalog")) {
      await logProtectionIncident({
        eventType: "UNKNOWN_REFERENCE_BLOCKED",
        attemptedOperation: operationType,
        reason: rawMsg,
        timestamp,
        operator: operatorName,
        source
      });
    }

    throw err;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// SPECIFIC PROTECTED OPERATION HANDLERS
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 1. Deliveries / Dispatches (Deducts Stock 2 for Precosido or Stock 3 for Villanova)
 */
export async function executeProtectedDeliveries(
  deliveriesData: Omit<Delivery, "id" | "timestamp" | "operatorName">[],
  operatorName: string
) {
  if (!deliveriesData || deliveriesData.length === 0) return;

  const timestamp = new Date().toISOString();
  const deltas: ProtectedStockDelta[] = [];
  const transactions: any[] = [];
  const deliveryDocs: { id: string; doc: Delivery }[] = [];

  deliveriesData.forEach((d, idx) => {
    const qtyCheck = validateQuantity(d.quantity, `Delivery quantity for ${d.reference}`);
    if (!qtyCheck.valid) throw new Error(qtyCheck.error);

    const isPrecosido = d.deliveryType === "PRECOSIDO";
    const refCode = d.reference.trim().toUpperCase();
    const qty = qtyCheck.value;

    if (isPrecosido) {
      deltas.push({ reference: refCode, delta2: -qty });
    } else {
      deltas.push({ reference: refCode, delta3: -qty });
    }

    const delId = `del-${Date.now()}-${idx}-${Math.random().toString(36).substring(2, 6)}`;
    deliveryDocs.push({
      id: delId,
      doc: {
        ...d,
        id: delId,
        reference: refCode,
        quantity: qty,
        operatorName,
        timestamp
      }
    });

    const transId = `trans-del-${Date.now()}-${idx}-${Math.random().toString(36).substring(2, 5)}`;
    transactions.push({
      id: transId,
      reference: refCode,
      movementType: isPrecosido ? "STOCK 2 OUT" : "STOCK 3 OUT",
      stock: isPrecosido ? "Stock 2" : "Stock 3",
      quantity: qty,
      operatorName,
      timestamp,
      notes: `Delivery (${d.deliveryType || "Villanova"}): Invoice ${d.invoiceNumber} - Note: ${d.notes || "None"}`,
      deliveryType: d.deliveryType || "Villanova",
      invoiceNumber: d.invoiceNumber
    });
  });

  const idempotencyKey = `deliveries-${operatorName}-${deliveriesData.map((d) => `${d.reference}_${d.quantity}`).join(";")}`;

  await executeProtectedStockOperation({
    operationType: "DELIVERY",
    deltas,
    operatorName,
    idempotencyKey,
    transactions,
    allowNegativeStock: true,
    additionalWrites: (transaction) => {
      for (const item of deliveryDocs) {
        transaction.set(doc(db, "deliveries", item.id), cleanDocData(item.doc));
      }
    }
  });
}

/**
 * 2. Transfer from Stock 1 (Untouched Mesh) to Stock 2 (Pegadas / Gluing)
 */
export async function executeProtectedTransfer(
  transfers: { reference: string; quantity: number; notes?: string }[],
  operatorName: string
) {
  if (!transfers || transfers.length === 0) return;

  const timestamp = new Date().toISOString();
  const deltas: ProtectedStockDelta[] = [];
  const transactions: any[] = [];

  transfers.forEach((t, idx) => {
    const qtyCheck = validateQuantity(t.quantity, `Transfer quantity for ${t.reference}`);
    if (!qtyCheck.valid) throw new Error(qtyCheck.error);

    const refCode = t.reference.trim().toUpperCase();
    const qty = qtyCheck.value;

    const destSubtype = (t as any).destStock2Subtype || (t as any).stock2Subtype || "normal";
    deltas.push({
      reference: refCode,
      delta1: -qty,
      delta2: qty,
      delta2Subtype: destSubtype
    });

    const transId = `trans-trf-${Date.now()}-${idx}-${Math.random().toString(36).substring(2, 5)}`;
    transactions.push({
      id: transId,
      reference: refCode,
      movementType: "TRANSFER S1->S2",
      stock: "Stock 1 -> Stock 2",
      quantity: qty,
      operatorName,
      timestamp,
      notes: `Mallas Pegadas / Gluing Transfer: ${t.notes || "None"}`
    });
  });

  const idempotencyKey = `transfer-${operatorName}-${transfers.map((t) => `${t.reference}_${t.quantity}`).join(";")}`;

  await executeProtectedStockOperation({
    operationType: "TRANSFER_S1_TO_S2",
    deltas,
    operatorName,
    idempotencyKey,
    transactions
  });
}

/**
 * 3. Return from Stock 2 to Stock 1
 */
export async function executeProtectedReturnS2toS1(
  refCode: string,
  quantity: number,
  operatorName: string,
  notes?: string
) {
  const qtyCheck = validateQuantity(quantity, `Return quantity for ${refCode}`);
  if (!qtyCheck.valid) throw new Error(qtyCheck.error);

  const cleanRef = refCode.trim().toUpperCase();
  const qty = qtyCheck.value;
  const timestamp = new Date().toISOString();

  const deltas: ProtectedStockDelta[] = [
    {
      reference: cleanRef,
      delta1: qty,
      delta2: -qty
    }
  ];

  const transId = `trans-ret-${Date.now()}-${Math.random().toString(36).substring(2, 5)}`;
  const transactions: any[] = [
    {
      id: transId,
      reference: cleanRef,
      movementType: "RETURN S2->S1",
      stock: "Stock 2 -> Stock 1",
      quantity: qty,
      expectedQty: qty,
      actualQty: qty,
      difference: 0,
      operatorName,
      timestamp,
      notes: `Return from Stock 2 to Stock 1 (Not Touched). Qty: ${qty}. ${notes || ""}`
    }
  ];

  await executeProtectedStockOperation({
    operationType: "RETURN_S2_TO_S1",
    deltas,
    operatorName,
    transactions
  });
}

/**
 * 3b. Return from Stock 3 to Unwrapped S2 (Atomically moves quantity from Stock 3 Finished Goods to Unwrapped S2 / stock2Disassembly)
 *     - Decreases Stock 3 by returned quantity
 *     - Increases Unwrapped S2 (stock2Disassembly) by returned quantity
 *     - NEVER modifies Stock 1 or Normal S2 (stock2Normal)
 *     - Preserves original reference, QR payload, operator identity and timestamp
 */
export async function executeProtectedReturnS3toUnwrappedS2(
  params: ExecuteReturnS3Params,
  customStore?: ReturnS3StoreAdapter
): Promise<ExecuteReturnS3Result> {
  const firestoreStore: ReturnS3StoreAdapter = customStore || {
    runTransaction: async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
      return runTransaction(db, async (transaction) => {
        return fn({
          get: async (collectionName: string, docId: string) => {
            const snap = await transaction.get(doc(db, collectionName, docId));
            return snap.exists() ? (snap.data() as Record<string, any>) : null;
          },
          set: (collectionName: string, docId: string, data: Record<string, any>, options?: { merge?: boolean }) => {
            const targetRef = doc(db, collectionName, docId);
            if (options?.merge) {
              transaction.set(targetRef, cleanDocData(data), { merge: true });
            } else {
              transaction.set(targetRef, cleanDocData(data));
            }
          }
        });
      });
    }
  };

  try {
    return await executeReturnS3ToUnwrappedS2Core(params, firestoreStore);
  } catch (err: any) {
    const rawMsg = err?.message || String(err);
    if (!customStore) {
      if (rawMsg.startsWith("INSUFFICIENT_S3_STOCK:")) {
        const cleanMsg = rawMsg.replace("INSUFFICIENT_S3_STOCK:", "").trim();
        await logProtectionIncident({
          eventType: "NEGATIVE_STOCK_BLOCKED",
          attemptedOperation: "RETURN_S3_TO_UNWRAPPED_S2",
          reason: cleanMsg,
          operator: params.operatorName || "Unknown",
          source: "executeProtectedReturnS3toUnwrappedS2"
        });
        throw new Error(cleanMsg);
      }
      if (rawMsg.startsWith("DUPLICATE_RETURN_BLOCKED:")) {
        const cleanMsg = rawMsg.replace("DUPLICATE_RETURN_BLOCKED:", "").trim();
        await logProtectionIncident({
          eventType: "DUPLICATE_OPERATION_BLOCKED",
          attemptedOperation: "RETURN_S3_TO_UNWRAPPED_S2",
          reason: cleanMsg,
          operator: params.operatorName || "Unknown",
          source: "executeProtectedReturnS3toUnwrappedS2"
        });
        throw new Error(cleanMsg);
      }
    }
    throw err;
  }
}

/**
 * Legacy compatibility alias — routes all S3 returns strictly to Unwrapped S2 (NEVER to Stock 1).
 */
export async function executeProtectedReturnS3toS1(
  refCode: string,
  quantity: number,
  operatorName: string,
  notes?: string,
  options?: { rawQrCode?: string; requestId?: string; operatorRole?: ExecuteReturnS3Params["operatorRole"] }
): Promise<ExecuteReturnS3Result> {
  return executeProtectedReturnS3toUnwrappedS2({
    reference: refCode,
    quantity,
    operatorName,
    operatorRole: options?.operatorRole,
    rawQrCode: options?.rawQrCode,
    notes,
    requestId: options?.requestId
  });
}

/**
 * 4. Production Output (Moves quantity from Stock 2 WIP to Stock 3 Finished Goods)
 */
export async function executeProtectedProduction(
  productionEntries: { date: string; reference: string; quantity: number; notes?: string }[],
  operatorName: string
) {
  if (!productionEntries || productionEntries.length === 0) return;

  const timestamp = new Date().toISOString();
  const deltas: ProtectedStockDelta[] = [];
  const transactions: any[] = [];
  const prodDocs: { id: string; doc: Production }[] = [];

  productionEntries.forEach((p, idx) => {
    const qtyCheck = validateQuantity(p.quantity, `Production quantity for ${p.reference}`);
    if (!qtyCheck.valid) throw new Error(qtyCheck.error);

    const refCode = p.reference.trim().toUpperCase();
    const qty = qtyCheck.value;

    const subtype = (p as any).stock2Subtype || (p as any).sourceStock2Subtype || "normal";
    deltas.push({
      reference: refCode,
      delta2: -qty,
      delta2Subtype: subtype,
      delta3: qty
    });

    const prodId = `prod-${Date.now()}-${idx}-${Math.random().toString(36).substring(2, 6)}`;
    prodDocs.push({
      id: prodId,
      doc: {
        ...p,
        id: prodId,
        reference: refCode,
        quantity: qty,
        operatorName,
        timestamp
      }
    });

    const transId = `trans-prod-${Date.now()}-${idx}-${Math.random().toString(36).substring(2, 5)}`;
    transactions.push({
      id: transId,
      reference: refCode,
      movementType: "STOCK 2 OUT / STOCK 3 IN",
      stock: "Stock 2 -> Stock 3",
      quantity: qty,
      operatorName,
      timestamp,
      notes: `Production Output (${p.date}): ${p.notes || "None"}`
    });
  });

  const idempotencyKey = `prod-${operatorName}-${productionEntries.map((p) => `${p.reference}_${p.quantity}_${p.date}`).join(";")}`;

  await executeProtectedStockOperation({
    operationType: "PRODUCTION",
    deltas,
    operatorName,
    idempotencyKey,
    transactions,
    additionalWrites: (transaction) => {
      for (const item of prodDocs) {
        transaction.set(doc(db, "productions", item.id), cleanDocData(item.doc));
      }
    }
  });
}

/**
 * 4b. Daily Production Sheet Validation: Adds validated quantities directly to Stock 3 Finished Goods
 */
export async function executeProtectedValidateToStock3(
  entries: { 
    date: string; 
    reference: string; 
    quantity: number; 
    description?: string; 
    notes?: string; 
  }[],
  operatorName: string,
  mode: "DIRECT_STOCK_3" | "TRANSFER_S2_TO_S3" = "TRANSFER_S2_TO_S3",
  targetCollection: "productions" | "daily_productions" = "daily_productions"
) {
  if (!entries || entries.length === 0) return;

  const timestamp = new Date().toISOString();
  const deltas: ProtectedStockDelta[] = [];
  const transactions: any[] = [];
  const prodDocs: { id: string; doc: Production }[] = [];

  // 1. Ensure any missing reference documents exist in the catalog before the transaction
  for (const p of entries) {
    const refCode = p.reference.trim().toUpperCase();
    const refDocRef = doc(db, "references", refCode);
    const snap = await getDoc(refDocRef);
    if (!snap.exists()) {
      await setDoc(refDocRef, cleanDocData({
        id: refCode,
        code: refCode,
        description: p.description?.trim() || "Imported Daily Production Reference",
        materialType: "Mesh",
        currentStock: 0,
        stock1: 0,
        stock2: 0,
        stock3: 0,
        active: true,
        createdAt: timestamp,
        createdBy: operatorName,
        lastUpdate: timestamp
      }));
    }
  }

  // 2. Prepare deltas, production logs, and transactions
  const batchId = `drag-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
  entries.forEach((p, idx) => {
    const qtyCheck = validateQuantity(p.quantity, `Stock 3 quantity for ${p.reference}`);
    if (!qtyCheck.valid) throw new Error(qtyCheck.error);

    const refCode = p.reference.trim().toUpperCase();
    const qty = qtyCheck.value;

    if (mode === "DIRECT_STOCK_3") {
      deltas.push({
        reference: refCode,
        delta3: qty
      });
    } else {
      // Standard: Deduct from Stock 2 (WIP) and Add to Stock 3 (Finished Goods)
      const s2Subtype = (p as any).stock2Subtype || (p as any).sourceStock2Subtype || "normal";
      deltas.push({
        reference: refCode,
        delta2: -qty,
        delta2Subtype: s2Subtype,
        delta3: qty
      });
    }

    const prodId = `prod-val-${Date.now()}-${idx}-${Math.random().toString(36).substring(2, 6)}`;
    prodDocs.push({
      id: prodId,
      doc: {
        id: prodId,
        batchId,
        reference: refCode,
        quantity: qty,
        date: p.date,
        operatorName,
        timestamp,
        notes: p.notes || (mode === "DIRECT_STOCK_3" ? `Validated Daily Production: +${qty} PCS to Stock 3` : `Validated Daily Production: ${qty} PCS (Stock 2 -> Stock 3)`)
      }
    });

    const transId = `trans-val3-${Date.now()}-${idx}-${Math.random().toString(36).substring(2, 5)}`;
    transactions.push({
      id: transId,
      reference: refCode,
      movementType: mode === "DIRECT_STOCK_3" ? "STOCK 3 IN" : "STOCK 2 OUT / STOCK 3 IN",
      stock: mode === "DIRECT_STOCK_3" ? "Stock 3" : "Stock 2 -> Stock 3",
      quantity: qty,
      operatorName,
      timestamp,
      notes: `Daily Production (${p.date}): ${mode === "DIRECT_STOCK_3" ? "+Stock 3" : "Stock 2 -> Stock 3"} (${qty} PCS). ${p.notes || ""}`
    });
  });

  const idempotencyKey = `daily-val-stock3-${operatorName}-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;

  await executeProtectedStockOperation({
    operationType: "DAILY_PRODUCTION_STOCK_3",
    deltas,
    operatorName,
    clampToZeroOnNegative: true,
    idempotencyKey,
    transactions,
    additionalWrites: (transaction) => {
      for (const item of prodDocs) {
        transaction.set(doc(db, targetCollection, item.id), cleanDocData(item.doc));
      }
    }
  });
}

/**
 * 5. Scrap Entry (Deducts NOK pieces from Stock 1, Stock 2, or Stock 3)
 */
export async function executeProtectedScrap(
  scrapInput:
    | Omit<ScrapEntry, "id" | "timestamp" | "supervisorName" | "stockBefore" | "stockAfter">
    | Omit<ScrapEntry, "id" | "timestamp" | "supervisorName" | "stockBefore" | "stockAfter">[],
  operatorName: string,
  idempotencyKey?: string
) {
  const entries = Array.isArray(scrapInput) ? scrapInput : [scrapInput];
  if (entries.length === 0) return;

  const timestamp = new Date().toISOString();
  const deltas: ProtectedStockDelta[] = [];
  const transactions: any[] = [];
  const scrapDocs: { id: string; doc: any }[] = [];

  entries.forEach((entry, idx) => {
    const refCode = (entry.reference || "").trim().toUpperCase();
    if (!refCode) {
      throw new Error(`Scrap entry #${idx + 1}: Reference is required.`);
    }

    const cleanInvoice = (entry.invoiceNumber || "").trim().toUpperCase();
    if (!cleanInvoice) {
      throw new Error(`Scrap entry for ${refCode}: Invoice Number is required.`);
    }

    const rawCola = entry.cola || entry.colaStatus || (entry.condition === "CON COLA" ? "CON_COLA" : entry.condition === "SIN COLA" ? "SIN_COLA" : undefined);
    if (!rawCola || (rawCola !== "CON_COLA" && rawCola !== "SIN_COLA")) {
      throw new Error(`Scrap entry for ${refCode}: COLA status is required. Choose CON COLA or SIN COLA.`);
    }
    const colaStatus: "CON_COLA" | "SIN_COLA" = rawCola;

    const qtyCheck = validateQuantity(entry.quantity, `Scrap quantity for ${refCode}`);
    if (!qtyCheck.valid) throw new Error(qtyCheck.error);
    const qty = qtyCheck.value;

    const stockSource: "Stock 1" | "Stock 2" | "Stock 3" =
      entry.stockDeductedFrom || (entry.condition === "CON COLA" ? "Stock 3" : "Stock 2");

    if (stockSource === "Stock 1") {
      deltas.push({ reference: refCode, delta1: -qty });
    } else if (stockSource === "Stock 2") {
      const s2Subtype = (entry as any).stock2Subtype || (entry as any).sourceStock2Subtype || "normal";
      deltas.push({ reference: refCode, delta2: -qty, delta2Subtype: s2Subtype });
    } else {
      deltas.push({ reference: refCode, delta3: -qty });
    }

    const scrapId = (entry as any).id || `scrap-${Date.now()}-${idx}-${Math.random().toString(36).substring(2, 6)}`;
    const normalizedWeek = getISOWeekCode(entry.week || entry.date);
    scrapDocs.push({
      id: scrapId,
      doc: {
        ...entry,
        id: scrapId,
        date: normalizedWeek,
        week: normalizedWeek,
        operationId: scrapId,
        operationType: "SCRAP / NOK",
        reference: refCode,
        quantity: qty,
        sourceStock: stockSource,
        stockDeductedFrom: stockSource,
        invoiceNumber: cleanInvoice,
        cola: colaStatus,
        colaStatus: colaStatus,
        condition: colaStatus === "CON_COLA" ? "CON COLA" : "SIN COLA",
        operator: operatorName,
        operatorName,
        supervisorName: operatorName,
        timestamp,
        serverTimestamp: serverTimestamp(),
        status: entry.status || "completed"
      }
    });

    const transId = `trans-scrap-${Date.now()}-${idx}-${Math.random().toString(36).substring(2, 5)}`;
    transactions.push({
      id: transId,
      reference: refCode,
      movementType: colaStatus === "CON_COLA" ? "SCRAP (CON COLA)" : "SCRAP (SIN COLA)",
      stock: stockSource,
      quantity: qty,
      operatorName,
      timestamp,
      invoiceNumber: cleanInvoice,
      cola: colaStatus,
      colaStatus: colaStatus,
      notes: `SCRAP / NOK (${stockSource}) [${colaStatus === "CON_COLA" ? "CON COLA" : "SIN COLA"}]: Date ${entry.date || ""} | Invoice: ${cleanInvoice}`
    });
  });

  await executeProtectedStockOperation({
    operationType: "SCRAP",
    idempotencyKey,
    allowNegativeStock: true,
    deltas,
    operatorName,
    transactions,
    additionalWrites: (transaction) => {
      for (const item of scrapDocs) {
        transaction.set(doc(db, "scraps", item.id), cleanDocData(item.doc));
      }
    }
  });
}

/**
 * 6. Delete / Revert a Scrap Entry (Restores pieces to Stock 1, 2, or 3)
 */
export async function executeProtectedDeleteScrap(
  scrapIdOrData: string | ScrapEntry,
  operatorName: string,
  scrapsList?: ScrapEntry[],
  reason = ""
) {
  let scrapToDel: ScrapEntry | undefined;

  if (typeof scrapIdOrData === "object" && scrapIdOrData !== null) {
    scrapToDel = scrapIdOrData;
  } else if (scrapsList) {
    scrapToDel = scrapsList.find((s) => s.id === scrapIdOrData);
  }

  if (!scrapToDel) {
    const snap = await fastGetDoc("scraps", typeof scrapIdOrData === "string" ? scrapIdOrData : "");
    if (snap && snap.exists()) {
      scrapToDel = snap.data() as ScrapEntry;
    }
  }

  if (!scrapToDel) {
    throw new Error("Scrap entry not found.");
  }

  const scrapId = scrapToDel.id;
  const refCode = scrapToDel.reference.trim().toUpperCase();
  const qty = scrapToDel.quantity;
  const isConCola = scrapToDel.condition === "CON COLA";
  const stockToRestore: "Stock 1" | "Stock 2" | "Stock 3" =
    scrapToDel.stockDeductedFrom || (isConCola ? "Stock 3" : "Stock 2");

  const timestamp = new Date().toISOString();
  const deltas: ProtectedStockDelta[] = [];

  if (stockToRestore === "Stock 1") {
    deltas.push({ reference: refCode, delta1: qty });
  } else if (stockToRestore === "Stock 2") {
    deltas.push({ reference: refCode, delta2: qty });
  } else {
    deltas.push({ reference: refCode, delta3: qty });
  }

  const transId = `trans-delscrap-${Date.now()}`;
  const transactions: any[] = [
    {
      id: transId,
      reference: refCode,
      movementType: `${stockToRestore.toUpperCase()} IN`,
      stock: stockToRestore,
      quantity: qty,
      operatorName: `${operatorName} (Reversal)`,
      timestamp,
      notes: `Reverted scrap entry (${qty} PCS restored to ${stockToRestore}). ${reason ? `Reason: ${reason}` : ""}`
    }
  ];

  await executeProtectedStockOperation({
    operationType: "SCRAP_REVERT",
    deltas,
    operatorName,
    transactions,
    additionalWrites: (transaction) => {
      transaction.delete(doc(db, "scraps", scrapId));
    }
  });
}

/**
 * 7. Reconcile / Update a Scrap Entry
 */
export async function executeProtectedUpdateScrap(
  scrapId: string,
  updatedData: {
    reference: string;
    quantity: number;
    stockDeductedFrom?: "Stock 1" | "Stock 2" | "Stock 3";
    condition?: string;
    cola?: "CON_COLA" | "SIN_COLA";
    colaStatus?: "CON_COLA" | "SIN_COLA";
    invoiceNumber?: string;
    date?: string;
  },
  operatorName: string,
  reason = "",
  oldData?: ScrapEntry
) {
  let oldScrap = oldData;
  if (!oldScrap) {
    const snap = await getDoc(doc(db, "scraps", scrapId));
    if (snap.exists()) {
      oldScrap = snap.data() as ScrapEntry;
    }
  }

  if (!oldScrap) {
    throw new Error("Scrap record not found");
  }

  const oldQty = oldScrap.quantity || 0;
  const newQty = updatedData.quantity;
  const oldRefCode = oldScrap.reference.trim().toUpperCase();
  const newRefCode = updatedData.reference.trim().toUpperCase();
  const oldStock: "Stock 1" | "Stock 2" | "Stock 3" =
    oldScrap.stockDeductedFrom || (oldScrap.condition === "CON COLA" ? "Stock 3" : "Stock 2");
  const newStock: "Stock 1" | "Stock 2" | "Stock 3" =
    updatedData.stockDeductedFrom ||
    (updatedData.condition === "CON COLA"
      ? "Stock 3"
      : updatedData.condition === "SIN COLA"
      ? "Stock 2"
      : oldStock);

  const timestamp = new Date().toISOString();
  const deltas: ProtectedStockDelta[] = [];

  if (oldRefCode === newRefCode && oldStock === newStock) {
    const delta = newQty - oldQty; // positive means more scrapped (more deducted)
    if (delta !== 0) {
      if (newStock === "Stock 1") deltas.push({ reference: newRefCode, delta1: -delta });
      else if (newStock === "Stock 2") deltas.push({ reference: newRefCode, delta2: -delta });
      else deltas.push({ reference: newRefCode, delta3: -delta });
    }
  } else {
    // Restore old
    if (oldStock === "Stock 1") deltas.push({ reference: oldRefCode, delta1: oldQty });
    else if (oldStock === "Stock 2") deltas.push({ reference: oldRefCode, delta2: oldQty });
    else deltas.push({ reference: oldRefCode, delta3: oldQty });

    // Deduct new
    if (newStock === "Stock 1") deltas.push({ reference: newRefCode, delta1: -newQty });
    else if (newStock === "Stock 2") deltas.push({ reference: newRefCode, delta2: -newQty });
    else deltas.push({ reference: newRefCode, delta3: -newQty });
  }

  const historyEntry = {
    action: "EDIT",
    oldQty,
    newQty,
    delta: newQty - oldQty,
    modifiedBy: operatorName,
    timestamp: Date.now(),
    reason: reason || "Operator modified scrap entry"
  };

  const existingHistory = oldScrap.changeHistory || [];

  const transId = `trans-editscrap-${Date.now()}`;
  const transactions: any[] = [
    {
      id: transId,
      reference: newRefCode,
      movementType: "SCRAP",
      stock: newStock,
      quantity: newQty,
      operatorName: `${operatorName} (Correction)`,
      timestamp,
      notes: `Edited scrap entry ${oldRefCode} (${oldQty} PCS) → ${newRefCode} (${newQty} PCS). ${reason ? `Reason: ${reason}` : ""}`
    }
  ];

  await executeProtectedStockOperation({
    operationType: "SCRAP_UPDATE",
    allowNegativeStock: true,
    deltas,
    operatorName,
    transactions,
    additionalWrites: (transaction) => {
      const updatedCola = updatedData.cola || updatedData.colaStatus || (updatedData.condition === "CON COLA" ? "CON_COLA" : updatedData.condition === "SIN COLA" ? "SIN_COLA" : oldScrap?.cola || oldScrap?.colaStatus);
      transaction.update(
        doc(db, "scraps", scrapId),
        cleanDocData({
          reference: newRefCode,
          quantity: newQty,
          condition: updatedCola === "CON_COLA" ? "CON COLA" : updatedCola === "SIN_COLA" ? "SIN COLA" : updatedData.condition || oldScrap?.condition || "",
          cola: updatedCola,
          colaStatus: updatedCola,
          invoiceNumber: updatedData.invoiceNumber !== undefined ? updatedData.invoiceNumber : (oldScrap?.invoiceNumber || ""),
          date: updatedData.date ? getISOWeekCode(updatedData.date) : (oldScrap?.date ? getISOWeekCode(oldScrap.date) : undefined),
          week: (updatedData as any).week ? getISOWeekCode((updatedData as any).week) : (updatedData.date ? getISOWeekCode(updatedData.date) : (oldScrap?.week ? getISOWeekCode(oldScrap.week) : (oldScrap?.date ? getISOWeekCode(oldScrap.date) : undefined))),
          stockDeductedFrom: newStock,
          status: "edited",
          changeHistory: [...existingHistory, historyEntry]
        })
      );
    }
  });
}

/**
 * 8. Delete / Revert a Production Entry (Reverts Stock 3 back to Stock 2)
 */
export async function executeProtectedDeleteProduction(
  prodIdOrData: string | Production,
  operatorName: string,
  productionsList?: Production[],
  reason = ""
) {
  let prodData: Production | undefined;
  if (typeof prodIdOrData === "object" && prodIdOrData !== null) {
    prodData = prodIdOrData;
  } else if (productionsList) {
    prodData = productionsList.find((p) => p.id === prodIdOrData);
  }

  if (!prodData) {
    const snap = await fastGetDoc("productions", typeof prodIdOrData === "string" ? prodIdOrData : "");
    if (snap && snap.exists()) {
      prodData = snap.data() as Production;
    }
  }

  if (!prodData) {
    throw new Error("Production entry not found.");
  }

  const prodId = prodData.id;
  const refCode = prodData.reference.trim().toUpperCase();
  const qty = prodData.quantity;
  const timestamp = new Date().toISOString();

  const isDirectStock3 = isDirectStock3Production(prodData);

  const deltas: ProtectedStockDelta[] = isDirectStock3
    ? [{ reference: refCode, delta3: -qty }]
    : [{ reference: refCode, delta2: qty, delta3: -qty }];

  const transId = `trans-delprod-${Date.now()}`;
  const transactions: any[] = [
    {
      id: transId,
      reference: refCode,
      movementType: isDirectStock3 ? "STOCK 3 OUT" : "STOCK 3 OUT / STOCK 2 IN",
      stock: isDirectStock3 ? "Stock 3" : "Stock 3 -> Stock 2",
      quantity: qty,
      operatorName: `${operatorName} (Reversal)`,
      timestamp,
      notes: `Deleted production entry on ${prodData.date} (${qty} PCS removed from Stock 3${isDirectStock3 ? "" : ", restored to Stock 2"}). ${reason ? `Reason: ${reason}` : ""}`
    }
  ];

  await executeProtectedStockOperation({
    operationType: "PRODUCTION_REVERT",
    deltas,
    operatorName,
    clampToZeroOnNegative: true,
    transactions,
    additionalWrites: (transaction) => {
      transaction.delete(doc(db, "productions", prodId));
    }
  });
}

/**
 * 8b. Update / Modify a Production Entry
 */
export async function executeProtectedUpdateProduction(
  productionId: string,
  updatedData: { date: string; reference: string; quantity: number; notes?: string },
  operatorName: string,
  reason = "",
  oldData?: Production
) {
  let oldProd = oldData;
  if (!oldProd) {
    const snap = await getDoc(doc(db, "productions", productionId));
    if (snap.exists()) {
      oldProd = snap.data() as Production;
    }
  }

  if (!oldProd) {
    throw new Error("Production record not found");
  }

  const oldQty = oldProd.quantity || 0;
  const newQty = updatedData.quantity;
  const oldRef = oldProd.reference.trim().toUpperCase();
  const newRef = updatedData.reference.trim().toUpperCase();
  const timestamp = new Date().toISOString();

  const isDirectStock3 = isDirectStock3Production(oldProd);
  const deltas: ProtectedStockDelta[] = [];

  if (oldRef === newRef) {
    const delta = newQty - oldQty;
    if (delta !== 0) {
      deltas.push(
        isDirectStock3
          ? { reference: newRef, delta3: delta }
          : { reference: newRef, delta2: -delta, delta3: delta }
      );
    }
  } else {
    // Revert old production
    deltas.push(
      isDirectStock3
        ? { reference: oldRef, delta3: -oldQty }
        : { reference: oldRef, delta2: oldQty, delta3: -oldQty }
    );
    // Apply new production
    deltas.push(
      isDirectStock3
        ? { reference: newRef, delta3: newQty }
        : { reference: newRef, delta2: -newQty, delta3: newQty }
    );
  }

  const historyEntry = {
    action: "EDIT",
    oldQty,
    newQty,
    delta: newQty - oldQty,
    modifiedBy: operatorName,
    timestamp: Date.now(),
    reason: reason || "Operator modified production entry"
  };

  const existingHistory = oldProd.changeHistory || [];

  const transId = `trans-edit-prod-${Date.now()}`;
  const transactions: any[] = [
    {
      id: transId,
      reference: newRef,
      movementType: "STOCK 2 OUT / STOCK 3 IN",
      stock: "Stock 2 -> Stock 3",
      quantity: newQty,
      operatorName: `${operatorName} (Correction)`,
      timestamp,
      notes: `Edited Production ${oldRef} (${oldQty} PCS) → ${newRef} (${newQty} PCS). ${reason ? `Reason: ${reason}` : ""}`
    }
  ];

  await executeProtectedStockOperation({
    operationType: "PRODUCTION_UPDATE",
    deltas,
    operatorName,
    clampToZeroOnNegative: true,
    transactions,
    additionalWrites: (transaction) => {
      transaction.update(
        doc(db, "productions", productionId),
        cleanDocData({
          date: updatedData.date,
          reference: newRef,
          quantity: newQty,
          notes: updatedData.notes || "",
          status: "edited",
          changeHistory: [...existingHistory, historyEntry]
        })
      );
    }
  });
}

/**
 * 8b-2. Batch Update / Modify an Entire Day's Production Entries (date, references, quantities, notes)
 */
export async function executeProtectedUpdateProductionBatch(
  updates: {
    productionId: string;
    updatedData: { date: string; reference: string; quantity: number; notes?: string };
    oldData?: Production;
    isDailyProduction?: boolean;
  }[],
  operatorName: string,
  reason = ""
) {
  if (!updates || updates.length === 0) return;

  const dailyUpdates = updates.filter((u) => u.isDailyProduction);
  const standardUpdates = updates.filter((u) => !u.isDailyProduction);

  // 1. Update isolated daily_productions entries
  for (const item of dailyUpdates) {
    await executeProtectedUpdateDailyProduction(
      item.productionId,
      item.updatedData,
      operatorName,
      reason
    );
  }

  // 2. Atomically update standard productions entries (chunked by 40 to stay within Firestore limits)
  if (standardUpdates.length === 0) return;

  const CHUNK_SIZE = 40;
  for (let start = 0; start < standardUpdates.length; start += CHUNK_SIZE) {
    const chunk = standardUpdates.slice(start, start + CHUNK_SIZE);
    const timestamp = new Date().toISOString();
    const deltas: ProtectedStockDelta[] = [];
    const transactions: any[] = [];
    const docUpdates: { id: string; payload: Record<string, any> }[] = [];

    for (let idx = 0; idx < chunk.length; idx++) {
      const item = chunk[idx];
      let oldProd = item.oldData;
      if (!oldProd) {
        const snap = await getDoc(doc(db, "productions", item.productionId));
        if (snap.exists()) {
          oldProd = snap.data() as Production;
        }
      }
      if (!oldProd) {
        throw new Error(`Production record not found (${item.productionId})`);
      }

      const oldQty = oldProd.quantity || 0;
      const newQty = item.updatedData.quantity;
      const oldRef = (oldProd.reference || "").trim().toUpperCase();
      const newRef = item.updatedData.reference.trim().toUpperCase();
      const oldDate = oldProd.date || "";
      const newDate = item.updatedData.date;

      const isDirectStock3 = isDirectStock3Production(oldProd);

      if (oldRef === newRef) {
        const delta = newQty - oldQty;
        if (delta !== 0) {
          deltas.push(
            isDirectStock3
              ? { reference: newRef, delta3: delta }
              : { reference: newRef, delta2: -delta, delta3: delta }
          );
        }
      } else {
        deltas.push(
          isDirectStock3
            ? { reference: oldRef, delta3: -oldQty }
            : { reference: oldRef, delta2: oldQty, delta3: -oldQty }
        );
        deltas.push(
          isDirectStock3
            ? { reference: newRef, delta3: newQty }
            : { reference: newRef, delta2: -newQty, delta3: newQty }
        );
      }

      const historyEntry = {
        action: "EDIT",
        oldQty,
        newQty,
        delta: newQty - oldQty,
        modifiedBy: operatorName,
        timestamp: Date.now() + idx,
        reason:
          reason ||
          (oldDate !== newDate
            ? `Day batch edit: moved date ${oldDate} -> ${newDate}`
            : "Operator modified daily production batch")
      };

      const existingHistory = oldProd.changeHistory || [];

      docUpdates.push({
        id: item.productionId,
        payload: cleanDocData({
          date: newDate,
          reference: newRef,
          quantity: newQty,
          notes: item.updatedData.notes || "",
          status: "edited",
          changeHistory: [...existingHistory, historyEntry]
        })
      });

      const dateChangeNote = oldDate !== newDate ? ` [Date: ${oldDate} → ${newDate}]` : "";
      const transId = `trans-edit-day-${Date.now()}-${start + idx}-${Math.random().toString(36).slice(2, 6)}`;
      transactions.push({
        id: transId,
        reference: newRef,
        movementType: "STOCK 2 OUT / STOCK 3 IN",
        stock: "Stock 2 -> Stock 3",
        quantity: newQty,
        operatorName: `${operatorName} (Day Edit)`,
        timestamp,
        notes: `Day Batch Edit ${oldRef} (${oldQty} PCS) → ${newRef} (${newQty} PCS)${dateChangeNote}.${reason ? ` Reason: ${reason}` : ""}`
      });
    }

    const idempotencyKey = `edit-prod-batch-${operatorName}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    await executeProtectedStockOperation({
      operationType: "PRODUCTION_UPDATE",
      deltas,
      operatorName,
      idempotencyKey,
      clampToZeroOnNegative: true,
      transactions,
      additionalWrites: (transaction) => {
        for (const u of docUpdates) {
          transaction.update(doc(db, "productions", u.id), u.payload);
        }
      }
    });
  }
}

/**
 * 8c. Delete an Entire Batch of Production Entries (e.g. from a Daily Drag Intake)
 */
export async function executeProtectedDeleteBatch(
  productionsToRevert: Production[],
  operatorName: string,
  reason = ""
) {
  if (!productionsToRevert || productionsToRevert.length === 0) return;

  // If there are many records (e.g. bulk reset), process in chunks of 40 to stay well within Firestore limits
  const CHUNK_SIZE = 40;
  if (productionsToRevert.length > CHUNK_SIZE) {
    for (let i = 0; i < productionsToRevert.length; i += CHUNK_SIZE) {
      const chunk = productionsToRevert.slice(i, i + CHUNK_SIZE);
      await executeProtectedDeleteBatch(chunk, operatorName, `${reason} (Part ${Math.floor(i / CHUNK_SIZE) + 1})`);
    }
    return;
  }

  const timestamp = new Date().toISOString();
  const deltas: ProtectedStockDelta[] = [];
  const transactions: any[] = [];
  const idsToDelete: string[] = [];

  for (let idx = 0; idx < productionsToRevert.length; idx++) {
    const p = productionsToRevert[idx];
    const refCode = p.reference.trim().toUpperCase();
    const qty = p.quantity;
    const isDirectStock3 = isDirectStock3Production(p);

    if (isDirectStock3) {
      deltas.push({ reference: refCode, delta3: -qty });
    } else {
      deltas.push({ reference: refCode, delta2: qty, delta3: -qty });
    }

    idsToDelete.push(p.id);

    const transId = `trans-delbatch-${Date.now()}-${idx}`;
    transactions.push({
      id: transId,
      reference: refCode,
      movementType: isDirectStock3 ? "STOCK 3 OUT" : "STOCK 3 OUT / STOCK 2 IN",
      stock: isDirectStock3 ? "Stock 3" : "Stock 3 -> Stock 2",
      quantity: qty,
      operatorName: `${operatorName} (Batch Reversal)`,
      timestamp,
      notes: `Batch Reversal for ${p.date} (${qty} PCS removed from Stock 3). ${reason || ""}`
    });
  }

  const idempotencyKey = `del-batch-${operatorName}-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;

  await executeProtectedStockOperation({
    operationType: "PRODUCTION_BATCH_REVERT",
    deltas,
    operatorName,
    idempotencyKey,
    clampToZeroOnNegative: true,
    transactions,
    additionalWrites: (transaction) => {
      for (const id of idsToDelete) {
        transaction.delete(doc(db, "productions", id));
      }
    }
  });
}

/**
 * 8d. Delete / Revert an Entire Batch of Daily Production Entries (Isolated to daily_productions collection)
 */
export async function executeProtectedDeleteDailyProductionBatch(
  productionsToRevert: Production[],
  operatorName: string,
  reason = "",
  revertStock = false
) {
  if (!productionsToRevert || productionsToRevert.length === 0) return;

  const CHUNK_SIZE = 40;
  if (productionsToRevert.length > CHUNK_SIZE) {
    for (let i = 0; i < productionsToRevert.length; i += CHUNK_SIZE) {
      const chunk = productionsToRevert.slice(i, i + CHUNK_SIZE);
      await executeProtectedDeleteDailyProductionBatch(chunk, operatorName, `${reason} (Part ${Math.floor(i / CHUNK_SIZE) + 1})`, revertStock);
    }
    return;
  }

  const idsToDelete = productionsToRevert.map(p => p.id);

  if (revertStock) {
    const timestamp = new Date().toISOString();
    const deltas: ProtectedStockDelta[] = [];
    const transactions: any[] = [];

    for (let idx = 0; idx < productionsToRevert.length; idx++) {
      const p = productionsToRevert[idx];
      const refCode = p.reference.trim().toUpperCase();
      const qty = p.quantity;
      deltas.push({ reference: refCode, delta2: qty, delta3: -qty });

      const transId = `trans-deldailybatch-${Date.now()}-${idx}`;
      transactions.push({
        id: transId,
        reference: refCode,
        movementType: "DAILY PRODUCTION REVERT",
        stock: "Stock 3 -> Stock 2",
        quantity: qty,
        operatorName: `${operatorName} (Daily Reversal)`,
        timestamp,
        notes: `Daily Intake Reversal for ${p.date} (${qty} PCS reverted). ${reason || ""}`
      });
    }

    await executeProtectedStockOperation({
      operationType: "DAILY_PRODUCTION_BATCH_REVERT",
      deltas,
      operatorName,
      clampToZeroOnNegative: true,
      transactions,
      additionalWrites: (transaction) => {
        for (const id of idsToDelete) {
          transaction.delete(doc(db, "daily_productions", id));
        }
      }
    });
  } else {
    // Pure removal of daily intake records without altering official stock or main production entries
    const batch = writeBatch(db);
    for (const id of idsToDelete) {
      batch.delete(doc(db, "daily_productions", id));
    }
    await batch.commit();
  }
}

/**
 * 8e. Delete a Single Daily Production Entry (Isolated to daily_productions collection)
 */
export async function executeProtectedDeleteDailyProduction(
  productionId: string,
  operatorName: string,
  reason = "",
  revertStock = false
) {
  if (!productionId) return;
  if (revertStock) {
    const docRef = doc(db, "daily_productions", productionId);
    const snap = await getDoc(docRef);
    if (!snap.exists()) return;
    const p = snap.data() as Production;
    const refCode = p.reference.trim().toUpperCase();
    await executeProtectedStockOperation({
      operationType: "DAILY_PRODUCTION_REVERT",
      deltas: [{ reference: refCode, delta2: p.quantity, delta3: -p.quantity }],
      operatorName,
      clampToZeroOnNegative: true,
      additionalWrites: (transaction) => {
        transaction.delete(doc(db, "daily_productions", productionId));
      }
    });
  } else {
    await deleteDoc(doc(db, "daily_productions", productionId));
  }
}

/**
 * 8f. Modify an existing Daily Production Entry (Isolated to daily_productions collection)
 */
export async function executeProtectedUpdateDailyProduction(
  productionId: string,
  updatedData: { date: string; reference: string; quantity: number; notes?: string },
  operatorName: string,
  reason = ""
) {
  const docRef = doc(db, "daily_productions", productionId);
  await updateDoc(docRef, {
    date: updatedData.date,
    reference: updatedData.reference.trim().toUpperCase(),
    quantity: updatedData.quantity,
    notes: updatedData.notes || "",
    status: "edited",
    updatedAt: new Date().toISOString(),
    updatedBy: operatorName
  });
}

/**
 * 9. Delete / Revert a Delivery Entry (Restores Stock 2 for Precosido or Stock 3 for Villanova)
 */
export async function executeProtectedDeleteDelivery(
  delIdOrData: string | Delivery,
  operatorName: string,
  deliveriesList?: Delivery[],
  reason = ""
) {
  let delData: Delivery | undefined;
  if (typeof delIdOrData === "object" && delIdOrData !== null) {
    delData = delIdOrData;
  } else if (deliveriesList) {
    delData = deliveriesList.find((d) => d.id === delIdOrData);
  }

  if (!delData) {
    const snap = await fastGetDoc("deliveries", typeof delIdOrData === "string" ? delIdOrData : "");
    if (snap && snap.exists()) {
      delData = snap.data() as Delivery;
    }
  }

  if (!delData) {
    throw new Error("Delivery entry not found.");
  }

  const delId = delData.id;
  const refCode = delData.reference.trim().toUpperCase();
  const qty = delData.quantity;
  const isPrecosido = delData.deliveryType === "PRECOSIDO";
  const timestamp = new Date().toISOString();

  const deltas: ProtectedStockDelta[] = [
    {
      reference: refCode,
      delta2: isPrecosido ? qty : 0,
      delta3: isPrecosido ? 0 : qty
    }
  ];

  const transId = `trans-deldel-${Date.now()}`;
  const transactions: any[] = [
    {
      id: transId,
      reference: refCode,
      movementType: isPrecosido ? "STOCK 2 IN" : "STOCK 3 IN",
      stock: isPrecosido ? "Stock 2" : "Stock 3",
      quantity: qty,
      operatorName: `${operatorName} (Reversal)`,
      timestamp,
      notes: `Deleted delivery entry (${qty} PCS restored to ${isPrecosido ? "Stock 2" : "Stock 3"}). ${reason ? `Reason: ${reason}` : ""}`
    }
  ];

  await executeProtectedStockOperation({
    operationType: "DELIVERY_REVERT",
    deltas,
    operatorName,
    transactions,
    additionalWrites: (transaction) => {
      transaction.delete(doc(db, "deliveries", delId));
    }
  });
}

/**
 * 9b. Update / Modify a Delivery Entry
 */
export async function executeProtectedUpdateDelivery(
  deliveryId: string,
  updatedData: {
    invoiceNumber: string;
    reference: string;
    quantity: number;
    deliveryType: "PRECOSIDO" | "STEERING WHEELS";
    notes?: string;
  },
  operatorName: string,
  reason = "",
  oldData?: Delivery
) {
  let oldDel = oldData;
  if (!oldDel) {
    const snap = await getDoc(doc(db, "deliveries", deliveryId));
    if (snap.exists()) {
      oldDel = snap.data() as Delivery;
    }
  }

  if (!oldDel) {
    throw new Error("Delivery record not found");
  }

  const oldQty = oldDel.quantity || 0;
  const newQty = updatedData.quantity;
  const oldRef = oldDel.reference.trim().toUpperCase();
  const newRef = updatedData.reference.trim().toUpperCase();
  const oldPrecosido = oldDel.deliveryType === "PRECOSIDO";
  const newPrecosido = updatedData.deliveryType === "PRECOSIDO";
  const timestamp = new Date().toISOString();

  const deltas: ProtectedStockDelta[] = [];

  if (oldRef === newRef && oldPrecosido === newPrecosido) {
    const delta = newQty - oldQty;
    if (delta !== 0) {
      if (newPrecosido) {
        deltas.push({ reference: newRef, delta2: -delta });
      } else {
        deltas.push({ reference: newRef, delta3: -delta });
      }
    }
  } else {
    // Revert old
    if (oldPrecosido) {
      deltas.push({ reference: oldRef, delta2: oldQty });
    } else {
      deltas.push({ reference: oldRef, delta3: oldQty });
    }
    // Deduct new
    if (newPrecosido) {
      deltas.push({ reference: newRef, delta2: -newQty });
    } else {
      deltas.push({ reference: newRef, delta3: -newQty });
    }
  }

  const historyEntry = {
    action: "EDIT",
    oldQty,
    newQty,
    delta: newQty - oldQty,
    modifiedBy: operatorName,
    timestamp: Date.now(),
    reason: reason || "Operator modified delivery entry"
  };

  const existingHistory = oldDel.changeHistory || [];

  const transId = `trans-edit-del-${Date.now()}`;
  const transactions: any[] = [
    {
      id: transId,
      reference: newRef,
      movementType: "DELIVERY",
      stock: newPrecosido ? "Stock 2" : "Stock 3",
      quantity: newQty,
      operatorName: `${operatorName} (Correction)`,
      timestamp,
      notes: `Edited Delivery ${oldRef} (${oldQty} PCS) → ${newRef} (${newQty} PCS). ${reason ? `Reason: ${reason}` : ""}`
    }
  ];

  await executeProtectedStockOperation({
    operationType: "DELIVERY_UPDATE",
    deltas,
    operatorName,
    transactions,
    allowNegativeStock: true,
    additionalWrites: (transaction) => {
      transaction.update(
        doc(db, "deliveries", deliveryId),
        cleanDocData({
          invoiceNumber: updatedData.invoiceNumber,
          reference: newRef,
          quantity: newQty,
          deliveryType: updatedData.deliveryType,
          notes: updatedData.notes || "",
          status: "edited",
          changeHistory: [...existingHistory, historyEntry]
        })
      );
    }
  });
}

/**
 * 9c. Centralized Duplicate Invoice Number Guard (Cross-Collection: `invoices` + `mesh_excel_invoices`)
 * Ensures an invoice number cannot be added or approved twice by any operator or manager.
 */
export interface DuplicateInvoiceMatch {
  isDuplicate: boolean;
  source?: "invoices" | "mesh_excel_invoices";
  existingId?: string;
  existingInvoiceNumber?: string;
  existingStatus?: string;
  existingOperator?: string;
  isPendingExcelVerification?: boolean;
  reason?: string;
}

export function normalizeInvoiceNumberKey(raw: string | null | undefined): string {
  return (raw || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "");
}

export function findDuplicateInvoiceMatch(
  invoiceNumber: string,
  receivingInvoices: Pick<ReceivingInvoice, "id" | "invoiceNumber" | "status" | "operator">[],
  meshExcelInvoices: Pick<MeshExcelInvoicePublic, "id" | "invoiceNumber" | "status" | "stockPosted" | "confirmedBy">[],
  options?: {
    excludeInvoiceId?: string;
    allowSamePendingInvoiceNumber?: boolean;
  }
): DuplicateInvoiceMatch {
  const cleanKey = normalizeInvoiceNumberKey(invoiceNumber);
  if (!cleanKey) return { isDuplicate: false };

  const excludeId = (options?.excludeInvoiceId || "").trim();

  // 1. Check `invoices` collection (ignore cancelled/reversed invoices and self)
  for (const inv of receivingInvoices) {
    if (!inv || inv.status === "cancelled" || inv.status === "reversed") continue;
    if (excludeId && inv.id === excludeId) continue;
    if (normalizeInvoiceNumberKey(inv.invoiceNumber) === cleanKey) {
      if (options?.allowSamePendingInvoiceNumber && inv.status === "pending") {
        continue;
      }
      const statusLabel = inv.status === "approved" ? "already APPROVED & committed to stock" : "already exists (PENDING)";
      return {
        isDuplicate: true,
        source: "invoices",
        existingId: inv.id,
        existingInvoiceNumber: inv.invoiceNumber,
        existingStatus: inv.status,
        existingOperator: inv.operator,
        isPendingExcelVerification: false,
        reason: `Invoice "${inv.invoiceNumber}" ${statusLabel}${inv.operator ? ` by ${inv.operator}` : ""}. Duplicate entry is blocked.`
      };
    }
  }

  // 2. Check `mesh_excel_invoices` collection (ignore rejected invoices and self)
  for (const mxl of meshExcelInvoices) {
    if (!mxl || mxl.status === "rejected") continue;
    if (excludeId && mxl.id === excludeId) continue;
    if (normalizeInvoiceNumberKey(mxl.invoiceNumber) === cleanKey) {
      const isPosted = mxl.stockPosted === true || mxl.status === "stock_posted" || mxl.status === "approved";
      const isPendingVerification =
        !isPosted &&
        (mxl.status === "pending_operator" ||
          mxl.status === "operator_scanning" ||
          mxl.status === "recount_requested" ||
          mxl.status === "needs_review");
      return {
        isDuplicate: true,
        source: "mesh_excel_invoices",
        existingId: mxl.id,
        existingInvoiceNumber: mxl.invoiceNumber,
        existingStatus: mxl.status,
        existingOperator: mxl.confirmedBy,
        isPendingExcelVerification: isPendingVerification,
        reason: isPosted
          ? `Invoice "${mxl.invoiceNumber}" already exists and was already posted to Stock 1 via Excel Verification. Duplicate entry is blocked.`
          : `Invoice "${mxl.invoiceNumber}" already exists as a Pending Excel Verification invoice. Please open it from Pending Verification instead of adding it again.`
      };
    }
  }

  return { isDuplicate: false };
}

export async function checkDuplicateInvoiceAcrossSystem(
  invoiceNumber: string,
  options?: {
    excludeInvoiceId?: string;
    allowSamePendingInvoiceNumber?: boolean;
  }
): Promise<DuplicateInvoiceMatch> {
  const cleanKey = normalizeInvoiceNumberKey(invoiceNumber);
  if (!cleanKey) return { isDuplicate: false };

  const [invSnap, mxlSnap] = await Promise.all([
    getDocs(collection(db, "invoices")),
    getDocs(collection(db, "mesh_excel_invoices"))
  ]);

  const receivingInvoices: Pick<ReceivingInvoice, "id" | "invoiceNumber" | "status" | "operator">[] = [];
  invSnap.forEach((d) => {
    const data = d.data() as any;
    receivingInvoices.push({
      id: d.id,
      invoiceNumber: data.invoiceNumber || "",
      status: data.status || "pending",
      operator: data.operator || ""
    });
  });

  const meshExcelInvoices: Pick<MeshExcelInvoicePublic, "id" | "invoiceNumber" | "status" | "stockPosted" | "confirmedBy">[] = [];
  mxlSnap.forEach((d) => {
    const data = d.data() as any;
    meshExcelInvoices.push({
      id: d.id,
      invoiceNumber: data.invoiceNumber || "",
      status: data.status || "pending_operator",
      stockPosted: Boolean(data.stockPosted),
      confirmedBy: data.confirmedBy || ""
    });
  });

  return findDuplicateInvoiceMatch(invoiceNumber, receivingInvoices, meshExcelInvoices, options);
}

export async function assertInvoiceNumberNotDuplicate(
  invoiceNumber: string,
  options?: {
    excludeInvoiceId?: string;
    allowSamePendingInvoiceNumber?: boolean;
    operatorName?: string;
    attemptedOperation?: string;
  }
): Promise<void> {
  const match = await checkDuplicateInvoiceAcrossSystem(invoiceNumber, {
    excludeInvoiceId: options?.excludeInvoiceId,
    allowSamePendingInvoiceNumber: options?.allowSamePendingInvoiceNumber
  });

  if (match.isDuplicate) {
    const msg =
      match.reason ||
      `Invoice "${invoiceNumber.trim().toUpperCase()}" already exists. Duplicate invoice entry is not allowed.`;
    logProtectionIncident({
      eventType: "DUPLICATE_OPERATION_BLOCKED",
      attemptedOperation: options?.attemptedOperation || "INVOICE_CREATE",
      reason: msg,
      operator: options?.operatorName || "Operator",
      source: "ProtectionLayer"
    });
    throw new Error(`DUPLICATE_INVOICE_BLOCKED: ${msg}`);
  }
}

const inFlightApproveInvoiceLocks = new Set<string>();

function createReceivingInvoiceFirestoreAdapter(): ReceivingInvoiceStoreAdapter {
  return {
    async runTransaction<T>(fn: (tx: {
      get(collectionName: string, docId: string): Promise<Record<string, any> | null>;
      set(collectionName: string, docId: string, data: Record<string, any>, options?: { merge?: boolean }): void;
    }) => Promise<T>): Promise<T> {
      return await runTransaction(db, async (firestoreTx) => {
        return await fn({
          async get(collectionName: string, docId: string) {
            const snap = await firestoreTx.get(doc(db, collectionName, docId));
            return snap.exists() ? (snap.data() as Record<string, any>) : null;
          },
          set(collectionName: string, docId: string, data: Record<string, any>, options?: { merge?: boolean }) {
            const cleaned = cleanDocData(data);
            if (options?.merge) {
              firestoreTx.set(doc(db, collectionName, docId), cleaned, { merge: true });
            } else {
              firestoreTx.set(doc(db, collectionName, docId), cleaned);
            }
          }
        });
      });
    }
  };
}

/**
 * 10. Approve Intake Receiving Invoice (Atomically reads live invoice & posts final quantities to Stock 1/2/3)
 */
export async function executeProtectedApproveInvoice(
  invoiceId: string,
  operatorName: string
) {
  const cleanInvoiceId = (invoiceId || "").trim();
  if (!cleanInvoiceId) {
    throw new Error("Receiving invoice ID is required.");
  }

  if (inFlightApproveInvoiceLocks.has(cleanInvoiceId)) {
    throw new Error("Approval is already in progress for this invoice. Duplicate stock addition prevented.");
  }
  inFlightApproveInvoiceLocks.add(cleanInvoiceId);

  try {
    const invoiceRef = doc(db, "invoices", cleanInvoiceId);
    const preSnap = await getDoc(invoiceRef);

    if (!preSnap.exists()) {
      throw new Error("Receiving invoice session does not exist.");
    }

    const preData = preSnap.data() as ReceivingInvoice;
    if (preData.status === "approved") {
      throw new Error("This invoice has ALREADY been approved. Duplicate stock addition prevented.");
    }
    if (preData.status === "cancelled" || preData.status === "reversed") {
      throw new Error(`This invoice is ${preData.status} and cannot be approved.`);
    }

    // Strictly block approving a duplicate invoice number that already exists in invoices or mesh_excel_invoices
    await assertInvoiceNumberNotDuplicate(preData.invoiceNumber, {
      excludeInvoiceId: cleanInvoiceId,
      operatorName,
      attemptedOperation: "INVOICE_APPROVE"
    });

    await runTransaction(db, async (transaction) => {
      // 1. Read LIVE authoritative invoice inside the transaction so any post-scan pending edits are guaranteed to apply
      const liveSnap = await transaction.get(invoiceRef);
      if (!liveSnap.exists()) {
        throw new Error("Receiving invoice session does not exist.");
      }

      const invoiceData = liveSnap.data() as ReceivingInvoice;
      if (invoiceData.status === "approved") {
        throw new Error("This invoice has ALREADY been approved. Duplicate stock addition prevented.");
      }
      if (invoiceData.status === "cancelled" || invoiceData.status === "reversed") {
        throw new Error(`This invoice is ${invoiceData.status} and cannot be approved.`);
      }
      if (!invoiceData.items || invoiceData.items.length === 0) {
        throw new Error("Invoice contains no scanned boxes to approve.");
      }

      // Group final corrected quantities per reference
      const grouped: Record<string, { s1: number; s2Normal: number; s2Disassembly: number; s3: number }> = {};
      invoiceData.items.forEach((item) => {
        const code = (item.reference || "").trim().toUpperCase();
        if (!code) return;
        const qty = Number(item.quantity) || 0;
        if (qty <= 0) {
          throw new Error(`INVALID_QUANTITY: Reference "${code}" has non-positive quantity (${qty}).`);
        }
        if (!grouped[code]) grouped[code] = { s1: 0, s2Normal: 0, s2Disassembly: 0, s3: 0 };
        if (item.destinationStock === "Stock 3") {
          grouped[code].s3 += qty;
        } else if (item.destinationStock === "Stock 2") {
          if ((item as any).destStock2Subtype === "disassembly") {
            grouped[code].s2Disassembly += qty;
          } else {
            grouped[code].s2Normal += qty;
          }
        } else {
          grouped[code].s1 += qty;
        }
      });

      // 2. ALL READS FIRST inside transaction
      const refEntries: {
        code: string;
        refDocRef: ReturnType<typeof doc>;
        s1Before: number;
        s1After: number;
        s2Before: number;
        s2After: number;
        s2NormalAfter: number;
        s2DisassemblyAfter: number;
        s3Before: number;
        s3After: number;
      }[] = [];

      for (const [code, vals] of Object.entries(grouped)) {
        const refDocRef = doc(db, "references", code);
        const refSnap = await transaction.get(refDocRef);
        if (!refSnap.exists()) {
          throw new Error(`UNKNOWN_REFERENCE_BLOCKED: Reference "${code}" does not exist in master catalog.`);
        }
        const refData = refSnap.data() as Reference;
        const s1Before = Number(refData.stock1) || 0;
        const s2Before = Number(refData.stock2) || 0;
        const s3Before = Number(refData.stock3) || 0;
        const s2DisBefore = Number(refData.stock2Disassembly) || 0;
        const s2NormBefore =
          typeof refData.stock2Normal === "number" &&
          refData.stock2Normal + s2DisBefore === s2Before
            ? refData.stock2Normal
            : s2Before - s2DisBefore;

        const s1After = s1Before + vals.s1;
        const s2NormalAfter = s2NormBefore + vals.s2Normal;
        const s2DisassemblyAfter = s2DisBefore + vals.s2Disassembly;
        const s2After = s2NormalAfter + s2DisassemblyAfter;
        const s3After = s3Before + vals.s3;

        refEntries.push({
          code,
          refDocRef,
          s1Before,
          s1After,
          s2Before,
          s2After,
          s2NormalAfter,
          s2DisassemblyAfter,
          s3Before,
          s3After
        });
      }

      const timestamp = new Date().toISOString();
      const entryByCode = new Map(refEntries.map((e) => [e.code, e]));

      // 3. ALL WRITES: update references, save boxes, append audit transactions, mark invoice approved
      for (const entry of refEntries) {
        transaction.set(
          entry.refDocRef,
          cleanDocData({
            stock1: entry.s1After,
            stock2: entry.s2After,
            stock2Normal: entry.s2NormalAfter,
            stock2Disassembly: entry.s2DisassemblyAfter,
            stock3: entry.s3After,
            currentStock: entry.s1After + entry.s2After + entry.s3After,
            lastUpdate: timestamp
          }),
          { merge: true }
        );
      }

      invoiceData.items.forEach((item, i) => {
        const code = (item.reference || "").trim().toUpperCase();
        const isStock3 = item.destinationStock === "Stock 3";
        const isStock2 = item.destinationStock === "Stock 2";
        const targetStock: "Stock 1" | "Stock 2" | "Stock 3" = isStock3 ? "Stock 3" : isStock2 ? "Stock 2" : "Stock 1";
        const moveType: "STOCK 1 IN" | "STOCK 2 IN" | "STOCK 3 IN" = isStock3 ? "STOCK 3 IN" : isStock2 ? "STOCK 2 IN" : "STOCK 1 IN";
        const targetLabel = isStock3
          ? "Stock 3 (Steering Wheels)"
          : isStock2
          ? "Stock 2 (Production WIP / Precosido)"
          : "Stock 1 (Mallas Not Touched)";
        const diff = item.quantity - item.expectedQty;
        const discNote =
          diff !== 0
            ? `Discrepancy: Label=${item.expectedQty}, Real=${item.quantity} (${diff > 0 ? "+" : ""}${diff} PCS)`
            : "";

        const safeBoxDocId = (item.id || item.boxBarcode || `box-${cleanInvoiceId}-${i}`)
          .replace(/[\/\\]/g, "-")
          .replace(/\s+/g, "_");

        transaction.set(
          doc(db, "boxes", safeBoxDocId),
          cleanDocData({
            id: safeBoxDocId,
            barcode: item.boxBarcode,
            reference: code,
            expectedQty: item.expectedQty,
            actualQty: item.quantity,
            location: isStock3 ? "Finished Goods" : isStock2 ? "Production Line" : "Warehouse Storeroom",
            createdAt: item.scannedAt || timestamp,
            updatedAt: timestamp,
            materialType: item.materialType || (isStock3 ? "Steering Wheel" : isStock2 ? "Precosido / WIP" : "Mesh"),
            invoiceNumber: invoiceData.invoiceNumber,
            palletQuality: discNote,
            destinationStock: targetStock
          })
        );

        const prefix = isStock3 ? "s3in" : isStock2 ? "s2in" : "s1in";
        // Deterministic transaction ID prevents duplicate stock transactions on retry
        const transId = `trans-${prefix}-${cleanInvoiceId}-${i}`
          .replace(/[^a-zA-Z0-9_\-:.]/g, "_")
          .slice(0, 120);
        const refSnap = entryByCode.get(code);

        transaction.set(
          doc(db, "transactions", transId),
          cleanDocData({
            id: transId,
            barcode: item.boxBarcode,
            reference: code,
            movementType: moveType,
            stock: targetStock,
            quantity: item.quantity,
            expectedQty: item.expectedQty,
            actualQty: item.quantity,
            difference: diff,
            operatorName,
            timestamp,
            stock1Before: refSnap?.s1Before,
            stock1After: refSnap?.s1After,
            stock2Before: refSnap?.s2Before,
            stock2After: refSnap?.s2After,
            stock3Before: refSnap?.s3Before,
            stock3After: refSnap?.s3After,
            notes:
              diff !== 0
                ? `Received via Invoice ${invoiceData.invoiceNumber}${invoiceData.modifiedAfterScanning ? " (Modified After Scanning)" : ""} -> ${targetLabel} (Label: ${item.expectedQty} | Count: ${item.quantity} | Diff: ${diff > 0 ? "+" : ""}${diff} PCS)`
                : `Received via Invoice ${invoiceData.invoiceNumber}${invoiceData.modifiedAfterScanning ? " (Modified After Scanning)" : ""} -> ${targetLabel}`,
            invoiceNumber: invoiceData.invoiceNumber,
            palletQuality: discNote,
            destinationStock: targetStock
          })
        );
      });

      // Preserve modifiedAfterScanning, originalScannedItems, originalScannedTotalQuantity, and modificationHistory
      transaction.update(
        invoiceRef,
        cleanDocData({
          status: "approved",
          approvedAt: timestamp,
          approvedBy: operatorName,
          updatedAt: timestamp,
          updatedBy: operatorName
        })
      );
    });
  } finally {
    inFlightApproveInvoiceLocks.delete(cleanInvoiceId);
  }
}

/**
 * 11. Physical Count Inventory Adjustment
 */
export async function executeProtectedSubmitAdjustment(
  adjustmentData: Omit<Adjustment, "id" | "timestamp" | "status">,
  operatorName: string
) {
  const refCode = adjustmentData.reference.trim().toUpperCase();
  const actualQty = adjustmentData.actualQty;
  const timestamp = new Date().toISOString();

  // In physical inventory adjustment, Stock 1 is explicitly set to actualQty
  const newId = `adj-${Date.now()}`;
  const boxRef = doc(db, "boxes", adjustmentData.barcode);

  const deltas: ProtectedStockDelta[] = [
    {
      reference: refCode,
      isDirectOverride: true,
      targetStock1: actualQty
    }
  ];

  const transId = `trans-adj-${Date.now()}`;
  const transactions: any[] = [
    {
      id: transId,
      barcode: adjustmentData.barcode,
      reference: refCode,
      movementType: "STOCK 1 IN",
      stock: "Stock 1",
      quantity: actualQty,
      operatorName: adjustmentData.operatorName || operatorName,
      timestamp,
      notes: `Warehouse adjustment count: Override Stock 1`
    }
  ];

  await executeProtectedStockOperation({
    operationType: "ADJUSTMENT",
    deltas,
    operatorName,
    transactions,
    additionalWrites: (transaction) => {
      // Save adjustment record
      const newAdjustment: Adjustment = {
        ...adjustmentData,
        reference: refCode,
        id: newId,
        timestamp,
        status: "approved",
        stockBefore: adjustmentData.expectedQty,
        stockAdded: actualQty - adjustmentData.expectedQty,
        stockAfter: actualQty
      };
      transaction.set(doc(db, "adjustments", newId), cleanDocData(newAdjustment));

      // Save/update carton
      transaction.set(
        boxRef,
        cleanDocData({
          id: adjustmentData.barcode,
          barcode: adjustmentData.barcode,
          reference: refCode,
          expectedQty: actualQty,
          location: "Warehouse Storeroom",
          createdAt: timestamp,
          updatedAt: timestamp,
          materialType: adjustmentData.materialType || "Mesh"
        }),
        { merge: true }
      );
    }
  });
}

export const executeProtectedAdjustment = executeProtectedSubmitAdjustment;

/**
 * 12. Modify an existing Receiving Invoice (pending or approved) with atomic delta Stock 1/2/3
 *     reconciliation, immutable original scan preservation, and idempotent audit trail.
 */
export async function executeProtectedUpdateInvoice(
  updatedInvoice: ReceivingInvoice,
  previousInvoice: ReceivingInvoice | undefined,
  operatorName: string,
  options?: {
    reason?: string;
    editRequestId?: string;
    actingUser?: Pick<User, "id" | "fullName" | "role">;
  }
) {
  const cleanedNumber = (updatedInvoice.invoiceNumber || "").trim().toUpperCase();
  const actingUser: Pick<User, "id" | "fullName" | "role"> = options?.actingUser || {
    id: operatorName || "manager",
    fullName: operatorName || "Manager",
    role: "admin"
  };

  // Prevent renaming an invoice to a number that already exists on another active invoice
  if (
    updatedInvoice.status !== "cancelled" &&
    (!previousInvoice ||
      normalizeInvoiceNumberKey(previousInvoice.invoiceNumber) !==
        normalizeInvoiceNumberKey(cleanedNumber))
  ) {
    await assertInvoiceNumberNotDuplicate(cleanedNumber, {
      excludeInvoiceId: updatedInvoice.id,
      operatorName: actingUser.fullName,
      attemptedOperation: "INVOICE_UPDATE"
    });
  }

  const editRequestId =
    (options?.editRequestId || "").trim() ||
    `invedit-${updatedInvoice.id}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  const store = createReceivingInvoiceFirestoreAdapter();
  try {
    return await editReceivingInvoiceAfterScan(
      {
        invoiceId: updatedInvoice.id,
        updatedInvoiceNumber: cleanedNumber,
        updatedNotes: updatedInvoice.notes,
        updatedItems: updatedInvoice.items || [],
        reason: options?.reason ?? "",
        actingUser,
        editRequestId
      },
      store
    );
  } catch (err: any) {
    const msg = String(err?.message || err);
    if (
      msg.includes("NEGATIVE_STOCK_BLOCKED") ||
      msg.includes("DUPLICATE_EDIT_BLOCKED") ||
      msg.includes("PERMISSION_DENIED") ||
      msg.includes("CONCURRENT_EDIT_BLOCKED")
    ) {
      logProtectionIncident({
        eventType: msg.includes("NEGATIVE_STOCK_BLOCKED")
          ? "NEGATIVE_STOCK_BLOCKED"
          : msg.includes("PERMISSION_DENIED")
          ? "UNAUTHORIZED_ACTION_BLOCKED"
          : "DUPLICATE_BLOCKED",
        attemptedOperation: "MANAGER_INVOICE_POST_SCAN_EDIT",
        reason: msg,
        operator: actingUser.fullName,
        source: "ReceivingInvoiceCorrection"
      });
    }
    throw err;
  }
}

/**
 * Fast document fetcher:
 * Tries local Firestore persistent cache first (<1-2ms), falling back to network getDoc
 */
async function fastGetDoc(collectionName: string, docId: string) {
  if (!docId) return null;
  const docRef = doc(db, collectionName, docId);
  try {
    const cacheSnap = await getDocFromCache(docRef);
    if (cacheSnap && cacheSnap.exists()) {
      return cacheSnap;
    }
  } catch {
    // Cache miss or offline cache unavailable
  }
  try {
    const netSnap = await getDoc(docRef);
    if (netSnap && netSnap.exists()) {
      return netSnap;
    }
  } catch {}
  return null;
}

/**
 * Resilient & high-speed document finder across ID prefix variants
 * 1. Checks exact ID and candidate IDs in local cache first (<1ms)
 * 2. If not found in cache, queries candidates in parallel across network
 */
async function findFirestoreDoc(collectionName: string, id: string) {
  if (!id) return null;
  const candidates = new Set<string>();
  candidates.add(id);

  const prefixes = ["prod-", "del-", "scrap-", "inv-", "adj-", "tx-", "trans-", "batch-trf-"];
  for (const p of prefixes) {
    if (id.startsWith(p + p)) {
      candidates.add(id.slice(p.length));
      candidates.add(id.slice(p.length * 2));
    } else if (id.startsWith(p)) {
      candidates.add(id.slice(p.length));
      candidates.add(p + id);
    }
  }

  const candidateList = Array.from(candidates).filter(Boolean);

  // Phase 1: Fast cache check across all candidate variants (0-2ms total)
  for (const cand of candidateList) {
    try {
      const cacheSnap = await getDocFromCache(doc(db, collectionName, cand));
      if (cacheSnap && cacheSnap.exists()) {
        return cacheSnap;
      }
    } catch {
      // Not yet cached
    }
  }

  // Phase 2: Parallel network lookup fallback
  try {
    const promises = candidateList.map((cand) =>
      getDoc(doc(db, collectionName, cand))
        .then((s) => (s && s.exists() ? s : null))
        .catch(() => null)
    );
    const snaps = await Promise.all(promises);
    const found = snaps.find((s) => s !== null);
    if (found) return found;
  } catch {}

  return null;
}

/**
 * 13. Supervisor / Manager Action: Edit operation quantity & record audit history
 */
export async function executeProtectedEditOperation(
  opId: string,
  category: string,
  newQty: number,
  reason: string,
  operatorName: string
) {
  if (!reason || reason.trim() === "") {
    throw new Error("A reason for correction is required.");
  }

  const cleanOpId = opId.startsWith("prod-prod-")
    ? opId.replace("prod-", "")
    : opId.startsWith("del-del-")
    ? opId.replace("del-", "")
    : opId.startsWith("scrap-scrap-")
    ? opId.replace("scrap-", "")
    : opId.startsWith("inv-inv-")
    ? opId.replace("inv-", "")
    : opId.startsWith("adj-adj-")
    ? opId.replace("adj-", "")
    : opId;

  const timestamp = new Date().toISOString();
  const deltas: ProtectedStockDelta[] = [];
  const transactions: any[] = [];
  let additionalWrites: ((transaction: Transaction) => void) | undefined;

  if (category === "adjustment") {
    const adjSnap = await findFirestoreDoc("adjustments", opId);
    if (!adjSnap || !adjSnap.exists()) throw new Error("Adjustment record not found");
    const adjData = adjSnap.data() as Adjustment;
    const oldQty = adjData.actualQty;
    const delta = newQty - oldQty;
    const refCode = adjData.reference.trim().toUpperCase();

    deltas.push({ reference: refCode, delta1: delta });

    const historyEntry = {
      action: "EDIT",
      oldQty,
      newQty,
      delta,
      modifiedBy: operatorName,
      timestamp,
      reason
    };
    const existingHistory = adjData.changeHistory || [];

    const transId = `trans-edit-${Date.now()}`;
    transactions.push({
      id: transId,
      reference: refCode,
      movementType: "STOCK 1 IN",
      stock: "Stock 1",
      quantity: Math.abs(delta),
      operatorName: `${operatorName} (Correction)`,
      timestamp,
      notes: `Edited physical count ${oldQty} → ${newQty}. Reason: ${reason}`
    });

    additionalWrites = (transaction) => {
      transaction.update(
        doc(db, "adjustments", adjSnap.id),
        cleanDocData({
          actualQty: newQty,
          difference: newQty - adjData.expectedQty,
          stockAfter: newQty,
          status: "edited",
          changeHistory: [...existingHistory, historyEntry]
        })
      );
    };
  } else if (category === "delivery") {
    const delSnap = await findFirestoreDoc("deliveries", opId);
    if (!delSnap || !delSnap.exists()) throw new Error("Delivery record not found");
    const delData = delSnap.data() as Delivery;
    const oldQty = delData.quantity;
    const delta = newQty - oldQty;
    const refCode = delData.reference.trim().toUpperCase();

    if (delData.deliveryType === "PRECOSIDO") {
      deltas.push({ reference: refCode, delta2: -delta });
    } else {
      deltas.push({ reference: refCode, delta3: -delta });
    }

    const historyEntry = {
      action: "EDIT",
      oldQty,
      newQty,
      delta,
      modifiedBy: operatorName,
      timestamp,
      reason
    };
    const existingHistory = delData.changeHistory || [];

    const transId = `trans-edit-del-${Date.now()}`;
    transactions.push({
      id: transId,
      reference: refCode,
      movementType: "DELIVERY",
      stock: delData.deliveryType === "PRECOSIDO" ? "Stock 2" : "Stock 3",
      quantity: newQty,
      operatorName: `${operatorName} (Correction)`,
      timestamp,
      notes: `Edited Delivery ${oldQty} → ${newQty}. Reason: ${reason}`
    });

    additionalWrites = (transaction) => {
      transaction.update(
        doc(db, "deliveries", delSnap.id),
        cleanDocData({
          quantity: newQty,
          status: "edited",
          changeHistory: [...existingHistory, historyEntry]
        })
      );
    };
  } else if (category === "production") {
    let targetColl = "productions";
    const [pSnap, dpSnap] = await Promise.all([
      findFirestoreDoc("productions", opId),
      findFirestoreDoc("daily_productions", opId)
    ]);
    const prodSnap = (pSnap && pSnap.exists()) ? pSnap : dpSnap;
    if (prodSnap && prodSnap.exists()) {
      targetColl = (pSnap && pSnap.exists()) ? "productions" : "daily_productions";
    }
    if (!prodSnap || !prodSnap.exists()) {
      throw new Error("Production record not found");
    }
    const prodData = prodSnap.data() as Production;
    const oldQty = prodData.quantity;
    const delta = newQty - oldQty;
    const refCode = prodData.reference.trim().toUpperCase();

    const isDirectStock3 = isDirectStock3Production(prodData);
    deltas.push(
      isDirectStock3
        ? { reference: refCode, delta3: delta }
        : { reference: refCode, delta2: -delta, delta3: delta }
    );

    const historyEntry = {
      action: "EDIT",
      oldQty,
      newQty,
      delta,
      modifiedBy: operatorName,
      timestamp,
      reason
    };
    const existingHistory = prodData.changeHistory || [];

    const transId = `trans-edit-prod-${Date.now()}`;
    transactions.push({
      id: transId,
      reference: refCode,
      movementType: "STOCK 2 OUT / STOCK 3 IN",
      stock: "Stock 2 -> Stock 3",
      quantity: newQty,
      operatorName: `${operatorName} (Correction)`,
      timestamp,
      notes: `Edited Production ${oldQty} → ${newQty}. Reason: ${reason}`
    });

    additionalWrites = (transaction) => {
      transaction.update(
        doc(db, targetColl, prodSnap.id),
        cleanDocData({
          quantity: newQty,
          status: "edited",
          changeHistory: [...existingHistory, historyEntry]
        })
      );
    };
  } else if (category === "scrap") {
    const scrapSnap = await findFirestoreDoc("scraps", opId);
    if (!scrapSnap || !scrapSnap.exists()) throw new Error("Scrap record not found");
    const scrapData = scrapSnap.data() as ScrapEntry;
    const oldQty = scrapData.quantity;
    const delta = newQty - oldQty;
    const refCode = scrapData.reference.trim().toUpperCase();

    if (scrapData.stockDeductedFrom === "Stock 1") {
      deltas.push({ reference: refCode, delta1: -delta });
    } else if (scrapData.stockDeductedFrom === "Stock 2") {
      deltas.push({ reference: refCode, delta2: -delta });
    } else {
      deltas.push({ reference: refCode, delta3: -delta });
    }

    const historyEntry = {
      action: "EDIT",
      oldQty,
      newQty,
      delta,
      modifiedBy: operatorName,
      timestamp,
      reason
    };
    const existingHistory = scrapData.changeHistory || [];

    const transId = `trans-edit-scrap-${Date.now()}`;
    transactions.push({
      id: transId,
      reference: refCode,
      movementType: scrapData.condition === "CON COLA" ? "SCRAP (CON COLA)" : "SCRAP (SIN COLA)",
      stock: scrapData.stockDeductedFrom,
      quantity: newQty,
      operatorName: `${operatorName} (Correction)`,
      timestamp,
      notes: `Edited Scrap ${oldQty} → ${newQty}. Reason: ${reason}`
    });

    additionalWrites = (transaction) => {
      transaction.update(
        doc(db, "scraps", scrapSnap.id),
        cleanDocData({
          quantity: newQty,
          status: "edited",
          changeHistory: [...existingHistory, historyEntry]
        })
      );
    };
  } else if (category === "invoice") {
    const invSnap = await findFirestoreDoc("invoices", opId);
    if (!invSnap || !invSnap.exists()) throw new Error("Invoice record not found");
    const invData = invSnap.data() as ReceivingInvoice;
    const oldQty = invData.totalQuantity || 0;
    const delta = newQty - oldQty;

    if (invData.items && invData.items.length === 1) {
      const item = invData.items[0];
      const refCode = item.reference.trim().toUpperCase();
      if (item.destinationStock === "Stock 3") {
        deltas.push({ reference: refCode, delta3: delta });
      } else if (item.destinationStock === "Stock 2") {
        deltas.push({ reference: refCode, delta2: delta });
      } else {
        deltas.push({ reference: refCode, delta1: delta });
      }

      additionalWrites = (transaction) => {
        transaction.update(
          doc(db, "invoices", invSnap.id),
          cleanDocData({
            totalQuantity: newQty,
            status: "edited",
            items: [{ ...item, quantity: newQty }]
          })
        );
      };
    } else {
      throw new Error("Multi-item invoices must be edited directly in the Invoices workspace.");
    }
  } else if (category === "transfer" || category === "return" || category === "transaction") {
    const txSnap = await findFirestoreDoc("transactions", opId);
    if (!txSnap || !txSnap.exists()) throw new Error("Transaction record not found");
    const txData = txSnap.data();

    if (txData.status === "REVERSED") {
      throw new Error("Cannot modify an operation that has been reversed.");
    }

    const oldQty = txData.quantity || 0;
    const delta = newQty - oldQty;
    const refCode = (txData.reference || "").trim().toUpperCase();

    if (txData.movementType === "TRANSFER S1->S2" || txData.movementType === "TRANSFER") {
      deltas.push({ reference: refCode, delta1: -delta, delta2: delta });
    } else if (
      txData.movementType === RETURN_S3_MOVEMENT_TYPE ||
      txData.stock === RETURN_S3_STOCK_FLOW ||
      txData.operationType === "RETURN_S3_TO_UNWRAPPED_S2"
    ) {
      deltas.push({ reference: refCode, delta2: delta, delta2Subtype: "disassembly", delta3: -delta });
    } else if (txData.movementType === "RETURN S3->S1" || txData.stock === "Stock 3 -> Stock 1") {
      deltas.push({ reference: refCode, delta1: delta, delta3: -delta });
    } else if (txData.movementType === "RETURN S2->S1" || txData.movementType?.includes("RETURN")) {
      deltas.push({ reference: refCode, delta1: delta, delta2: -delta });
    } else {
      const isAddition =
        txData.movementType?.includes("IN") ||
        txData.movementType?.includes("ADD") ||
        txData.movementType?.includes("ADJUSTMENT");
      const change = isAddition ? delta : -delta;

      if (txData.stock === "Stock 1") deltas.push({ reference: refCode, delta1: change });
      else if (txData.stock === "Stock 2") deltas.push({ reference: refCode, delta2: change });
      else if (txData.stock === "Stock 3") deltas.push({ reference: refCode, delta3: change });
      else if (txData.stock === "Stock 2 -> Stock 3") deltas.push({ reference: refCode, delta2: -delta, delta3: delta });
    }

    const historyEntry = {
      action: "EDIT",
      oldQty,
      newQty,
      delta,
      modifiedBy: operatorName,
      timestamp,
      reason
    };
    const existingHistory = txData.changeHistory || [];

    const editTransId = `trans-edit-tx-${Date.now()}`;
    transactions.push({
      id: editTransId,
      reference: refCode,
      movementType: `${txData.movementType || "TRANSFER"} (EDIT)`,
      stock: txData.stock || "Stock 1 -> Stock 2",
      quantity: Math.abs(delta),
      operatorName: `${operatorName} (Correction)`,
      timestamp,
      notes: `Edited operation ${oldQty} → ${newQty} (Diff: ${delta > 0 ? `+${delta}` : delta}). Reason: ${reason}`
    });

    additionalWrites = (transaction) => {
      transaction.update(
        doc(db, "transactions", txSnap.id),
        cleanDocData({
          quantity: newQty,
          originalQuantity: txData.originalQuantity !== undefined ? txData.originalQuantity : oldQty,
          lastModifiedAt: timestamp,
          lastModifiedBy: operatorName,
          status: "edited",
          changeHistory: [...existingHistory, historyEntry],
          notes: `${txData.notes || ""} | Corrected from ${oldQty} to ${newQty} on ${timestamp} by ${operatorName}. Reason: ${reason}`
        })
      );
    };
  }

  await executeProtectedStockOperation({
    operationType: "OPERATION_EDIT",
    deltas,
    operatorName,
    transactions,
    additionalWrites,
    clampToZeroOnNegative: true
  });
}

/**
 * 14. Delete or Reverse Operation
 */
export async function executeProtectedDeleteOrReverseOperation(
  opId: string,
  category: string,
  reason: string,
  operatorName: string,
  mode: "delete" | "reverse" = "delete"
) {
  if (!reason || reason.trim() === "") {
    throw new Error("A reason for deletion or reversal is required.");
  }

  const cleanOpId = opId.startsWith("prod-prod-")
    ? opId.replace("prod-", "")
    : opId.startsWith("del-del-")
    ? opId.replace("del-", "")
    : opId.startsWith("scrap-scrap-")
    ? opId.replace("scrap-", "")
    : opId.startsWith("inv-inv-")
    ? opId.replace("inv-", "")
    : opId.startsWith("adj-adj-")
    ? opId.replace("adj-", "")
    : opId;

  const timestamp = new Date().toISOString();
  const deltas: ProtectedStockDelta[] = [];
  const transactions: any[] = [];
  let additionalWrites: ((transaction: Transaction) => void) | undefined;

  if (category === "adjustment") {
    const adjSnap = await findFirestoreDoc("adjustments", opId);
    if (!adjSnap || !adjSnap.exists()) throw new Error("Adjustment record not found");
    const adjData = adjSnap.data() as Adjustment;
    const refCode = adjData.reference.trim().toUpperCase();
    const stockAdded = adjData.stockAdded || 0;

    deltas.push({ reference: refCode, delta1: -stockAdded });

    const transId = `trans-del-${Date.now()}`;
    transactions.push({
      id: transId,
      reference: refCode,
      movementType: "STOCK 1 OUT",
      stock: "Stock 1",
      quantity: Math.abs(stockAdded),
      operatorName: `${operatorName} (Reversal)`,
      timestamp,
      notes: `${mode === "delete" ? "Deleted" : "Reversed"} operation. Reason: ${reason}`
    });

    if (mode === "reverse") {
      additionalWrites = (transaction) => {
        transaction.update(
          doc(db, "adjustments", adjSnap.id),
          cleanDocData({
            status: "reversed",
            reversedAt: timestamp,
            reversedBy: operatorName,
            reversalReason: reason
          })
        );
      };
    } else {
      additionalWrites = (transaction) => {
        transaction.delete(doc(db, "adjustments", adjSnap.id));
      };
    }
  } else if (category === "delivery") {
    const delSnap = await findFirestoreDoc("deliveries", opId);
    if (!delSnap || !delSnap.exists()) throw new Error("Delivery record not found");
    const delData = delSnap.data() as Delivery;
    const refCode = delData.reference.trim().toUpperCase();
    const isPrecosido = delData.deliveryType === "PRECOSIDO";

    deltas.push({
      reference: refCode,
      delta2: isPrecosido ? delData.quantity : 0,
      delta3: isPrecosido ? 0 : delData.quantity
    });

    const transId = `trans-del-del-${Date.now()}`;
    transactions.push({
      id: transId,
      reference: refCode,
      movementType: isPrecosido ? "STOCK 2 IN" : "STOCK 3 IN",
      stock: isPrecosido ? "Stock 2" : "Stock 3",
      quantity: delData.quantity,
      operatorName: `${operatorName} (Reversal)`,
      timestamp,
      notes: `${mode === "delete" ? "Deleted" : "Reversed"} delivery. Reason: ${reason}`
    });

    if (mode === "reverse") {
      additionalWrites = (transaction) => {
        transaction.update(
          doc(db, "deliveries", delSnap.id),
          cleanDocData({
            status: "reversed",
            reversedAt: timestamp,
            reversedBy: operatorName,
            reversalReason: reason,
            notes: `${delData.notes || ""} | REVERSED on ${timestamp} by ${operatorName}. Reason: ${reason}`
          })
        );
      };
    } else {
      additionalWrites = (transaction) => {
        transaction.delete(doc(db, "deliveries", delSnap.id));
      };
    }
  } else if (category === "production") {
    let targetColl = "productions";
    const [pSnap, dpSnap] = await Promise.all([
      findFirestoreDoc("productions", opId),
      findFirestoreDoc("daily_productions", opId)
    ]);
    const prodSnap = (pSnap && pSnap.exists()) ? pSnap : dpSnap;
    if (prodSnap && prodSnap.exists()) {
      targetColl = (pSnap && pSnap.exists()) ? "productions" : "daily_productions";
    }
    if (!prodSnap || !prodSnap.exists()) {
      throw new Error("Production record not found");
    }
    const prodData = prodSnap.data() as Production;
    const refCode = prodData.reference.trim().toUpperCase();

    const isDirectStock3 = isDirectStock3Production(prodData);
    deltas.push(
      isDirectStock3
        ? { reference: refCode, delta3: -prodData.quantity }
        : { reference: refCode, delta2: prodData.quantity, delta3: -prodData.quantity }
    );

    const transId = `trans-del-prod-${Date.now()}`;
    transactions.push({
      id: transId,
      reference: refCode,
      movementType: "STOCK 3 OUT / STOCK 2 IN",
      stock: "Stock 3 -> Stock 2",
      quantity: prodData.quantity,
      operatorName: `${operatorName} (Reversal)`,
      timestamp,
      notes: `${mode === "delete" ? "Deleted" : "Reversed"} production. Reason: ${reason}`
    });

    if (mode === "reverse") {
      additionalWrites = (transaction) => {
        transaction.update(
          doc(db, targetColl, prodSnap.id),
          cleanDocData({
            status: "reversed",
            reversedAt: timestamp,
            reversedBy: operatorName,
            reversalReason: reason,
            notes: `${prodData.notes || ""} | REVERSED on ${timestamp} by ${operatorName}. Reason: ${reason}`
          })
        );
      };
    } else {
      additionalWrites = (transaction) => {
        transaction.delete(doc(db, targetColl, prodSnap.id));
      };
    }
  } else if (category === "scrap") {
    const scrapSnap = await findFirestoreDoc("scraps", opId);
    if (!scrapSnap || !scrapSnap.exists()) throw new Error("Scrap record not found");
    const scrapData = scrapSnap.data() as ScrapEntry;
    const refCode = scrapData.reference.trim().toUpperCase();

    if (scrapData.stockDeductedFrom === "Stock 1") {
      deltas.push({ reference: refCode, delta1: scrapData.quantity });
    } else if (scrapData.stockDeductedFrom === "Stock 2") {
      deltas.push({ reference: refCode, delta2: scrapData.quantity });
    } else {
      deltas.push({ reference: refCode, delta3: scrapData.quantity });
    }

    const scrapStockLabel = scrapData.stockDeductedFrom || "Stock 3";
    const transId = `trans-del-scrap-${Date.now()}`;
    transactions.push({
      id: transId,
      reference: refCode,
      movementType: `${scrapStockLabel.toUpperCase()} IN`,
      stock: scrapStockLabel,
      quantity: scrapData.quantity,
      operatorName: `${operatorName} (Reversal)`,
      timestamp,
      notes: `${mode === "delete" ? "Deleted" : "Reversed"} scrap. Reason: ${reason}`
    });

    if (mode === "reverse") {
      additionalWrites = (transaction) => {
        transaction.update(
          doc(db, "scraps", scrapSnap.id),
          cleanDocData({
            status: "reversed",
            reversedAt: timestamp,
            reversedBy: operatorName,
            reversalReason: reason,
            notes: `${scrapData.notes || ""} | REVERSED on ${timestamp} by ${operatorName}. Reason: ${reason}`
          })
        );
      };
    } else {
      additionalWrites = (transaction) => {
        transaction.delete(doc(db, "scraps", scrapSnap.id));
      };
    }
  } else if (category === "invoice") {
    const invSnap = await findFirestoreDoc("invoices", opId);
    if (!invSnap || !invSnap.exists()) throw new Error("Invoice record not found");
    const invData = invSnap.data() as ReceivingInvoice;

    if (invData.status === "approved" && invData.items) {
      for (const item of invData.items) {
        const refCode = item.reference.trim().toUpperCase();
        if (item.destinationStock === "Stock 3") {
          deltas.push({ reference: refCode, delta3: -item.quantity });
        } else if (item.destinationStock === "Stock 2") {
          deltas.push({ reference: refCode, delta2: -item.quantity });
        } else {
          deltas.push({ reference: refCode, delta1: -item.quantity });
        }
      }
    }

    const transId = `trans-del-inv-${Date.now()}`;
    transactions.push({
      id: transId,
      reference: invData.invoiceNumber,
      movementType: "STOCK 1 OUT",
      stock: "Stock 1",
      quantity: invData.totalQuantity || 0,
      operatorName: `${operatorName} (Reversal)`,
      timestamp,
      notes: `${mode === "delete" ? "Deleted" : "Reversed"} invoice intake #${invData.invoiceNumber}. Reason: ${reason}`
    });

    if (mode === "reverse") {
      additionalWrites = (transaction) => {
        transaction.update(
          doc(db, "invoices", invSnap.id),
          cleanDocData({
            status: "reversed",
            reversedAt: timestamp,
            reversedBy: operatorName,
            reversalReason: reason
          })
        );
      };
    } else {
      additionalWrites = (transaction) => {
        transaction.delete(doc(db, "invoices", invSnap.id));
      };
    }
  } else if (category === "transfer" || category === "return" || category === "transaction") {
    const txSnap = await findFirestoreDoc("transactions", opId);
    if (!txSnap || !txSnap.exists()) throw new Error("Transaction record not found");
    const txData = txSnap.data();

    if (txData.status === "REVERSED") {
      throw new Error("This operation has already been reversed.");
    }

    const qty = txData.quantity || 0;
    const refCode = (txData.reference || "").trim().toUpperCase();

    if (txData.movementType === "TRANSFER S1->S2" || txData.movementType === "TRANSFER") {
      deltas.push({ reference: refCode, delta1: qty, delta2: -qty });
    } else if (
      txData.movementType === RETURN_S3_MOVEMENT_TYPE ||
      txData.stock === RETURN_S3_STOCK_FLOW ||
      txData.operationType === "RETURN_S3_TO_UNWRAPPED_S2"
    ) {
      deltas.push({ reference: refCode, delta2: -qty, delta2Subtype: "disassembly", delta3: qty });
    } else if (txData.movementType === "RETURN S3->S1" || txData.stock === "Stock 3 -> Stock 1") {
      deltas.push({ reference: refCode, delta1: -qty, delta3: qty });
    } else if (txData.movementType === "RETURN S2->S1" || txData.movementType?.includes("RETURN")) {
      deltas.push({ reference: refCode, delta1: -qty, delta2: qty });
    } else {
      const isAddition =
        txData.movementType?.includes("IN") ||
        txData.movementType?.includes("ADD") ||
        txData.movementType?.includes("ADJUSTMENT");
      const factor = isAddition ? -1 : 1;
      const change = qty * factor;

      if (txData.stock === "Stock 1") deltas.push({ reference: refCode, delta1: change });
      else if (txData.stock === "Stock 2") deltas.push({ reference: refCode, delta2: change });
      else if (txData.stock === "Stock 3") deltas.push({ reference: refCode, delta3: change });
      else if (txData.stock === "Stock 2 -> Stock 3") deltas.push({ reference: refCode, delta2: qty, delta3: -qty });
    }

    const transId = `trans-del-tx-${Date.now()}`;
    transactions.push({
      id: transId,
      reference: txData.reference || "System",
      movementType: "REVERSAL",
      stock: txData.stock || "Stock Balances",
      quantity: txData.quantity || 0,
      operatorName: `${operatorName} (Reversal)`,
      timestamp,
      notes: `${mode === "delete" ? "Deleted" : "Reversed"} operation (${txData.movementType}). Reason: ${reason}`
    });

    if (mode === "reverse" || category === "transfer" || txData.movementType === "TRANSFER S1->S2" || txData.movementType === "TRANSFER") {
      additionalWrites = (transaction) => {
        transaction.update(
          doc(db, "transactions", txSnap.id),
          cleanDocData({
            status: "REVERSED",
            reversedAt: timestamp,
            reversedBy: operatorName,
            reversalReason: reason,
            notes: `${txData.notes || ""} | REVERSED on ${timestamp} by ${operatorName}. Reason: ${reason}`
          })
        );
      };
    } else {
      // Historical audit records are immutable: mark as REVERSED with audit reason instead of deleting
      additionalWrites = (transaction) => {
        transaction.update(
          doc(db, "transactions", txSnap.id),
          cleanDocData({
            status: "REVERSED",
            reversedAt: timestamp,
            reversedBy: operatorName,
            reversalReason: reason,
            notes: `${txData.notes || ""} | REVERSED on ${timestamp} by ${operatorName}. Reason: ${reason}`
          })
        );
      };
    }
  }

  await executeProtectedStockOperation({
    operationType: "OPERATION_REVERSE",
    deltas,
    operatorName,
    transactions,
    additionalWrites,
    clampToZeroOnNegative: true
  });
}

/**
 * 15. Delete a single Carton Box (Atomically deducts Stock 1)
 */
export async function executeProtectedDeleteBox(
  boxId: string,
  operatorName: string,
  boxData?: Box
) {
  let box = boxData;
  if (!box) {
    const snap = await fastGetDoc("boxes", boxId);
    if (snap && snap.exists()) {
      box = snap.data() as Box;
    }
  }

  const refCode = (box?.reference || "").trim().toUpperCase();
  const boxQty = box?.actualQty !== undefined ? box.actualQty : box?.expectedQty || 0;
  const timestamp = new Date().toISOString();

  const boxStock: "Stock 1" | "Stock 2" | "Stock 3" =
    box?.destinationStock === "Stock 3"
      ? "Stock 3"
      : box?.destinationStock === "Stock 2"
      ? "Stock 2"
      : "Stock 1";

  const deltas: ProtectedStockDelta[] = refCode
    ? [
        boxStock === "Stock 3"
          ? { reference: refCode, delta3: -boxQty }
          : boxStock === "Stock 2"
          ? { reference: refCode, delta2: -boxQty }
          : { reference: refCode, delta1: -boxQty }
      ]
    : [];

  const transId = `trans-delbox-${Date.now()}`;
  const transactions: any[] = refCode
    ? [
        {
          id: transId,
          barcode: box?.barcode || boxId,
          reference: refCode,
          movementType: `${boxStock.toUpperCase()} REMOVED`,
          stock: boxStock,
          quantity: boxQty,
          operatorName,
          timestamp,
          notes: `Deleted carton box ${box?.barcode || boxId} (${boxQty} PCS removed from ${boxStock})`
        }
      ]
    : [];

  await executeProtectedStockOperation({
    operationType: "BOX_REMOVE",
    deltas,
    operatorName,
    transactions,
    additionalWrites: (transaction) => {
      transaction.delete(doc(db, "boxes", boxId));
    }
  });
}

/**
 * 16. Update a Carton Box (Handles qty change or reference reassignment)
 */
export async function executeProtectedUpdateBox(
  boxId: string,
  updatedFields: Partial<Box>,
  operatorName: string,
  oldBoxData?: Box
) {
  let oldBox = oldBoxData;
  if (!oldBox) {
    const snap = await getDoc(doc(db, "boxes", boxId));
    if (snap.exists()) {
      oldBox = snap.data() as Box;
    }
  }

  const oldQty = oldBox?.actualQty !== undefined ? oldBox.actualQty : oldBox?.expectedQty || 0;
  const newQty =
    updatedFields.actualQty !== undefined
      ? updatedFields.actualQty
      : updatedFields.expectedQty !== undefined
      ? updatedFields.expectedQty
      : oldQty;

  const oldRefCode = (oldBox?.reference || "").trim().toUpperCase();
  const newRefCode = updatedFields.reference ? updatedFields.reference.trim().toUpperCase() : oldRefCode;
  const timestamp = new Date().toISOString();

  const deltas: ProtectedStockDelta[] = [];
  const transactions: any[] = [];

  const boxStock: "Stock 1" | "Stock 2" | "Stock 3" =
    (updatedFields.destinationStock || oldBox?.destinationStock) === "Stock 3"
      ? "Stock 3"
      : (updatedFields.destinationStock || oldBox?.destinationStock) === "Stock 2"
      ? "Stock 2"
      : "Stock 1";
  const oldBoxStock: "Stock 1" | "Stock 2" | "Stock 3" =
    oldBox?.destinationStock === "Stock 3"
      ? "Stock 3"
      : oldBox?.destinationStock === "Stock 2"
      ? "Stock 2"
      : "Stock 1";
  const makeBoxDelta = (ref: string, stock: "Stock 1" | "Stock 2" | "Stock 3", qty: number): ProtectedStockDelta =>
    stock === "Stock 3"
      ? { reference: ref, delta3: qty }
      : stock === "Stock 2"
      ? { reference: ref, delta2: qty }
      : { reference: ref, delta1: qty };

  if (oldRefCode && newRefCode && (oldRefCode !== newRefCode || oldBoxStock !== boxStock)) {
    // Reassigned reference or destination stock
    deltas.push(makeBoxDelta(oldRefCode, oldBoxStock, -oldQty));
    deltas.push(makeBoxDelta(newRefCode, boxStock, newQty));

    const transId = `trans-reassigned-${Date.now()}`;
    transactions.push({
      id: transId,
      barcode: oldBox?.barcode || boxId,
      reference: newRefCode,
      movementType: "BOX REASSIGNED",
      stock: boxStock,
      quantity: newQty,
      operatorName,
      timestamp,
      notes: `Reassigned box ${oldBox?.barcode || boxId} from ${oldRefCode}/${oldBoxStock} (${oldQty} PCS) to ${newRefCode}/${boxStock} (${newQty} PCS)`
    });
  } else if (oldRefCode) {
    const delta = newQty - oldQty;
    if (delta !== 0) {
      deltas.push(makeBoxDelta(oldRefCode, boxStock, delta));

      const transId = `trans-updbox-${Date.now()}`;
      transactions.push({
        id: transId,
        barcode: oldBox?.barcode || boxId,
        reference: oldRefCode,
        movementType: delta > 0 ? `${boxStock.toUpperCase()} IN` : `${boxStock.toUpperCase()} REMOVED`,
        stock: boxStock,
        quantity: Math.abs(delta),
        operatorName,
        timestamp,
        notes: `Updated carton box ${oldBox?.barcode || boxId} qty from ${oldQty} to ${newQty} PCS (${boxStock})`
      });
    }
  }

  await executeProtectedStockOperation({
    operationType: "BOX_UPDATE",
    deltas,
    operatorName,
    transactions,
    additionalWrites: (transaction) => {
      transaction.set(
        doc(db, "boxes", boxId),
        cleanDocData({
          ...updatedFields,
          expectedQty:
            updatedFields.expectedQty !== undefined ? updatedFields.expectedQty : oldBox?.expectedQty,
          actualQty: newQty,
          updatedAt: timestamp
        }),
        { merge: true }
      );
    }
  });
}

/**
 * 17. Disassembly Sheet Validation: Deducts from Stock 3 (Finished Goods) and Adds to Stock 2 (Disassembly Stock)
 */
export async function executeProtectedDisassemblyIntake(
  entries: { 
    date: string; 
    reference: string; 
    quantity: number; 
    description?: string; 
    notes?: string; 
  }[],
  operatorName: string
) {
  if (!entries || entries.length === 0) return;

  const timestamp = new Date().toISOString();
  const deltas: ProtectedStockDelta[] = [];
  const transactions: any[] = [];
  const disassemblyDocs: { id: string; doc: DisassemblyEntry }[] = [];

  // 1. Ensure any missing reference documents exist in the catalog before the transaction
  for (const p of entries) {
    const refCode = p.reference.trim().toUpperCase();
    const refDocRef = doc(db, "references", refCode);
    const snap = await getDoc(refDocRef);
    if (!snap.exists()) {
      await setDoc(refDocRef, cleanDocData({
        id: refCode,
        code: refCode,
        description: p.description?.trim() || "Imported Disassembly Reference",
        materialType: "Mesh",
        currentStock: 0,
        stock1: 0,
        stock2: 0,
        stock2Normal: 0,
        stock2Disassembly: 0,
        stock3: 0,
        active: true,
        createdAt: timestamp,
        createdBy: operatorName,
        lastUpdate: timestamp
      }));
    }
  }

  // 2. Prepare deltas: deduct from Stock 3, add to Stock 2 (Disassembly)
  const batchId = `disasm-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
  entries.forEach((p, idx) => {
    const qtyCheck = validateQuantity(p.quantity, `Disassembly quantity for ${p.reference}`);
    if (!qtyCheck.valid) throw new Error(qtyCheck.error);

    const refCode = p.reference.trim().toUpperCase();
    const qty = qtyCheck.value;

    deltas.push({
      reference: refCode,
      delta3: -qty, // remove from s3
      delta2: qty,  // add to s2
      delta2Subtype: "disassembly" // specifically disassembly stock 2
    });

    const disasmId = `disasm-${Date.now()}-${idx}-${Math.random().toString(36).substring(2, 6)}`;
    disassemblyDocs.push({
      id: disasmId,
      doc: {
        id: disasmId,
        batchId,
        reference: refCode,
        quantity: qty,
        description: p.description || "",
        date: p.date,
        operatorName,
        timestamp,
        notes: p.notes || `Disassembly S3 -> S2 (Recovered ${qty} pcs to Stock 2 Disassembly)`
      }
    });

    const transId = `trans-disasm-${Date.now()}-${idx}-${Math.random().toString(36).substring(2, 5)}`;
    transactions.push({
      id: transId,
      reference: refCode,
      movementType: "STOCK 3 OUT / STOCK 2 IN (DISASSEMBLY)",
      stock: "Stock 3 -> Stock 2 (Disassembly)",
      quantity: qty,
      operatorName,
      timestamp,
      notes: `Disassembly (${p.date}): -Stock 3, +Stock 2 Disassembly (${qty} PCS). ${p.notes || ""}`
    });
  });

  const idempotencyKey = `disasm-batch-${operatorName}-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;

  await executeProtectedStockOperation({
    operationType: "DISASSEMBLY_INTAKE",
    deltas,
    operatorName,
    reason: `Disassembly Batch: S3 -> S2 Disassembly (${entries.length} items)`,
    idempotencyKey,
    source: "Desassemblage Workspace",
    transactions,
    additionalWrites: (transaction) => {
      for (const item of disassemblyDocs) {
        transaction.set(doc(db, "disassemblies", item.id), cleanDocData(item.doc));
      }
    }
  });

  return { batchId, count: entries.length };
}

/**
 * 18. Delete / Revert an Entire Batch of Disassembly Entries
 */
export async function executeProtectedDeleteDisassemblyBatch(
  batchRecords: DisassemblyEntry[],
  operatorName: string,
  reason: string = "Reverted disassembly batch"
) {
  if (!batchRecords || batchRecords.length === 0) return;

  const timestamp = new Date().toISOString();
  const deltas: ProtectedStockDelta[] = [];
  const transactions: any[] = [];

  // Group by reference to invert deltas: deduct from Stock 2 Disassembly, restore to Stock 3
  const refQtyMap = new Map<string, number>();
  batchRecords.forEach((r) => {
    const code = r.reference.trim().toUpperCase();
    refQtyMap.set(code, (refQtyMap.get(code) || 0) + (r.quantity || 0));
  });

  refQtyMap.forEach((qty, refCode) => {
    deltas.push({
      reference: refCode,
      delta2: -qty, // deduct from S2 Disassembly
      delta2Subtype: "disassembly",
      delta3: qty  // restore to S3
    });

    const transId = `trans-rev-disasm-${Date.now()}-${Math.random().toString(36).substring(2, 5)}`;
    transactions.push({
      id: transId,
      reference: refCode,
      movementType: "STOCK 2 OUT / STOCK 3 IN (DISASSEMBLY REVERSAL)",
      stock: "Stock 2 (Disassembly) -> Stock 3",
      quantity: qty,
      operatorName: `${operatorName} (Reversal)`,
      timestamp,
      notes: `Reverted Disassembly batch. Reason: ${reason}`
    });
  });

  await executeProtectedStockOperation({
    operationType: "DISASSEMBLY_BATCH_REVERSAL",
    deltas,
    operatorName,
    reason: `Revert Disassembly Batch (${batchRecords.length} records): ${reason}`,
    source: "Desassemblage Workspace",
    transactions,
    additionalWrites: (transaction) => {
      for (const rec of batchRecords) {
        transaction.delete(doc(db, "disassemblies", rec.id));
      }
    }
  });
}

/**
 * 19. Delete a Single Disassembly Entry
 */
export async function executeProtectedDeleteDisassembly(
  disassemblyId: string,
  operatorName: string,
  currentList: DisassemblyEntry[],
  reason: string = "Deleted disassembly entry"
) {
  const item = currentList.find((p) => p.id === disassemblyId);
  if (!item) throw new Error("Disassembly entry not found in active state");

  const timestamp = new Date().toISOString();
  const refCode = item.reference.trim().toUpperCase();
  const qty = item.quantity || 0;

  const deltas: ProtectedStockDelta[] = [
    {
      reference: refCode,
      delta2: -qty, // deduct from S2 Disassembly
      delta2Subtype: "disassembly",
      delta3: qty  // restore to S3
    }
  ];

  const transId = `trans-rev-disasm-single-${Date.now()}`;
  const transactions = [
    {
      id: transId,
      reference: refCode,
      movementType: "STOCK 2 OUT / STOCK 3 IN (DISASSEMBLY REVERSAL)",
      stock: "Stock 2 (Disassembly) -> Stock 3",
      quantity: qty,
      operatorName: `${operatorName} (Reversal)`,
      timestamp,
      notes: `Reverted Disassembly entry ${item.id}. Reason: ${reason}`
    }
  ];

  await executeProtectedStockOperation({
    operationType: "DISASSEMBLY_REVERSAL",
    deltas,
    operatorName,
    reason: `Revert Disassembly #${disassemblyId}: ${reason}`,
    source: "Desassemblage Workspace",
    transactions,
    additionalWrites: (transaction) => {
      transaction.delete(doc(db, "disassemblies", disassemblyId));
    }
  });
}

/**
 * 20. Mesh Physical Inventory Reconciliation (STOCK INVENTORY)
 * Creates traceable PHYSICAL_INVENTORY audit operations for every adjusted stock.
 * Stock update + inventory transaction executed in ONE atomic Firestore transaction.
 */
export async function executeMeshPhysicalInventory(
  params: MeshPhysicalInventoryParams
): Promise<{ success: boolean; operations: InventoryTransaction[] }> {
  // 1. Role validation: Managers only
  if (params.managerRole === "operator") {
    throw new Error("PERMISSION_DENIED: Operators are not authorized to perform Stock Inventory reconciliation.");
  }
  if (!params.adjustments || params.adjustments.length === 0) {
    throw new Error("No inventory adjustments provided.");
  }

  // 2. Validate parameters
  for (const item of params.adjustments) {
    if (!item.reference || !item.reference.trim()) {
      throw new Error("All adjustment items must have a valid reference.");
    }
    if (
      item.stockType !== "STOCK 1" &&
      item.stockType !== "STOCK 2" &&
      item.stockType !== "STOCK 2 NORMAL" &&
      item.stockType !== "STOCK 2 DISASSEMBLY" &&
      item.stockType !== "STOCK 2 UNWRAPPED" &&
      item.stockType !== "STOCK 3"
    ) {
      throw new Error(`Stock type for ${item.reference} must be STOCK 1, STOCK 2, STOCK 2 NORMAL, STOCK 2 DISASSEMBLY, STOCK 2 UNWRAPPED, or STOCK 3.`);
    }
    const counted = Number(item.physicalQuantity);
    if (isNaN(counted) || counted < 0) {
      throw new Error(`Physical count for ${item.reference} (${item.stockType}) must be a valid non-negative number.`);
    }
  }

  // 3. Idempotency guard to prevent duplicate rapid submissions
  const key =
    params.idempotencyKey ||
    `inv-mesh-${params.managerName}-${params.adjustments.map((a) => `${a.reference}:${a.stockType}:${a.physicalQuantity}`).join("-")}`;
  
  const cached = duplicateGuardCache.get(key);
  if (cached && Date.now() - cached.timestamp < 10000) {
    console.warn(`[ProtectionLayer] Duplicate Mesh Stock Inventory suppressed for key: ${key}`);
    return cached.result;
  }

  const nowIso = new Date().toISOString();
  const operationsCreated: InventoryTransaction[] = [];

  await runTransaction(db, async (transaction) => {
    // 1. Gather all unique reference codes
    const refCodes = Array.from(new Set(params.adjustments.map((a) => a.reference.trim().toUpperCase())));

    // 2. Read authoritative state for all affected references inside transaction
    const refDocs = new Map<string, { docRef: any; data: Reference }>();
    for (const refCode of refCodes) {
      let docRef = doc(db, "references", refCode);
      let snap = await transaction.get(docRef);
      if (!snap.exists()) {
        const sanitizedId = refCode.replace(/[^a-zA-Z0-9_-]/g, "_");
        if (sanitizedId !== refCode) {
          docRef = doc(db, "references", sanitizedId);
          snap = await transaction.get(docRef);
        }
      }
      if (!snap.exists()) {
        throw new Error(`Reference "${refCode}" does not exist in the master catalog.`);
      }
      refDocs.set(refCode, { docRef, data: snap.data() as Reference });
    }

    // 3. Process each adjustment and verify against concurrent modifications
    for (let idx = 0; idx < params.adjustments.length; idx++) {
      const item = params.adjustments[idx];
      const refCode = item.reference.trim().toUpperCase();
      const entry = refDocs.get(refCode)!;
      const curRef = entry.data;

      const s1Before = curRef.stock1 || 0;
      const s2Before = curRef.stock2 || 0;
      const s3Before = curRef.stock3 || 0;
      const s2DisBefore = curRef.stock2Disassembly || 0;
      const s2NormBefore =
        curRef.stock2Normal !== undefined && curRef.stock2Normal + s2DisBefore === s2Before
          ? curRef.stock2Normal
          : s2Before - s2DisBefore;

      let currentSystemStock = 0;
      if (item.stockType === "STOCK 1") currentSystemStock = s1Before;
      else if (item.stockType === "STOCK 2") currentSystemStock = s2Before;
      else if (item.stockType === "STOCK 2 NORMAL") currentSystemStock = s2NormBefore;
      else if (item.stockType === "STOCK 2 DISASSEMBLY" || item.stockType === "STOCK 2 UNWRAPPED") currentSystemStock = s2DisBefore;
      else if (item.stockType === "STOCK 3") currentSystemStock = s3Before;

      if (currentSystemStock !== item.previousSystemQuantity) {
        throw new Error(
          `Concurrent modification detected for ${refCode} (${item.stockType}). System stock changed from ${item.previousSystemQuantity} to ${currentSystemStock}. Please refresh and re-verify.`
        );
      }

      const countedQty = Number(item.physicalQuantity);
      const difference = countedQty - currentSystemStock;

      let s1After = s1Before;
      let s2After = s2Before;
      let s3After = s3Before;
      let s2NormAfter = s2NormBefore;
      let s2DisAfter = s2DisBefore;

      if (item.stockType === "STOCK 1") {
        s1After = countedQty;
        curRef.stock1 = s1After;
      } else if (item.stockType === "STOCK 2 NORMAL") {
        s2NormAfter = countedQty;
        s2After = s2NormAfter + s2DisAfter;
        curRef.stock2Normal = s2NormAfter;
        curRef.stock2 = s2After;
      } else if (item.stockType === "STOCK 2 DISASSEMBLY" || item.stockType === "STOCK 2 UNWRAPPED") {
        s2DisAfter = countedQty;
        s2After = s2NormAfter + s2DisAfter;
        curRef.stock2Disassembly = s2DisAfter;
        curRef.stock2 = s2After;
      } else if (item.stockType === "STOCK 2") {
        s2After = countedQty;
        curRef.stock2 = s2After;
        // Proportionally adjust normal vs disassembly if non-zero
        if (s2Before > 0 && s2DisAfter > 0) {
          const disRatio = s2DisAfter / s2Before;
          s2DisAfter = Math.round(countedQty * disRatio);
          s2NormAfter = countedQty - s2DisAfter;
        } else {
          s2NormAfter = countedQty;
          s2DisAfter = 0;
        }
        curRef.stock2Normal = s2NormAfter;
        curRef.stock2Disassembly = s2DisAfter;
      } else {
        s3After = countedQty;
        curRef.stock3 = s3After;
      }

      const newTotal = s1After + s2After + s3After;
      curRef.currentStock = newTotal;
      curRef.lastUpdate = nowIso;
      curRef.updatedAt = nowIso;
      curRef.updatedBy = params.managerName;

      // Update reference in transaction
      transaction.set(
        entry.docRef,
        cleanDocData({
          code: curRef.code || refCode,
          stock1: s1After,
          stock2: s2After,
          stock2Normal: s2NormAfter,
          stock2Disassembly: s2DisAfter,
          stock3: s3After,
          currentStock: newTotal,
          lastUpdate: nowIso,
          updatedAt: nowIso,
          updatedBy: params.managerName
        }),
        { merge: true }
      );

      // Create traceable PHYSICAL_INVENTORY transaction audit record
      const transId = `trans-inv-${Date.now()}-${idx}-${Math.random().toString(36).substring(2, 6)}`;
      const opStock = item.stockType === "STOCK 1" 
        ? "Stock 1" 
        : item.stockType === "STOCK 2 NORMAL" 
        ? "Stock 2 (Normal)"
        : item.stockType === "STOCK 2 DISASSEMBLY" || item.stockType === "STOCK 2 UNWRAPPED"
        ? "Stock 2 (Unwrapped)"
        : item.stockType === "STOCK 2"
        ? "Stock 2"
        : "Stock 3";

      const opRecord: InventoryTransaction = {
        id: transId,
        reference: refCode,
        movementType: "PHYSICAL_INVENTORY",
        operationType: "PHYSICAL_INVENTORY",
        stock: opStock,
        quantity: Math.abs(difference),
        previousQuantity: currentSystemStock,
        physicalQuantity: countedQty,
        difference: difference,
        stock1Before: s1Before,
        stock1After: s1After,
        stock2Before: s2Before,
        stock2After: s2After,
        stock3Before: s3Before,
        stock3After: s3After,
        operatorName: params.managerName,
        timestamp: nowIso,
        serverTimestamp: serverTimestamp(),
        status: "completed",
        notes: `Physical Stock Inventory Reconciliation (${item.stockType}): ${currentSystemStock} ➔ ${countedQty} PCS (Diff: ${difference > 0 ? `+${difference}` : difference}). ${params.notes || ""}`
      };

      transaction.set(doc(db, "transactions", transId), cleanDocData(opRecord));
      operationsCreated.push(opRecord);
    }
  });

  const finalResult = { success: true, operations: operationsCreated };
  duplicateGuardCache.set(key, { timestamp: Date.now(), result: finalResult });
  return finalResult;
}

// ============================================================================
// PURE DETERMINISTIC HELPERS (PRODUCTION CLASSIFICATION, S2/UNWRAPPED S2 MATH,
// OPERATION DEDUP GUARD & RETURN TRANSACTION SPEC/EDIT/REVERSAL)
// ============================================================================

export function isDirectStock3Production(
  record: { id?: string; stock?: string; notes?: string } | null | undefined
): boolean {
  if (!record) return false;
  const stock = String(record.stock || "").toUpperCase();
  const notes = String(record.notes || "").toUpperCase();

  // Explicit S2 -> S3 transfer markers ALWAYS take precedence over generic Stock 3 text
  if (
    stock.includes("STOCK 2 -> STOCK 3") ||
    stock.includes("S2 -> S3") ||
    stock.includes("S2->S3") ||
    notes.includes("STOCK 2 -> STOCK 3") ||
    notes.includes("S2 -> S3") ||
    notes.includes("S2->S3")
  ) {
    return false;
  }

  return (
    stock === "STOCK 3" ||
    notes.includes("DIRECT S3") ||
    notes.includes("DIRECT STOCK 3") ||
    notes.includes("DIRECT PRODUCTION ENTRY -> STOCK 3")
  );
}

export function isReturnS3ToUnwrappedS2Transaction(
  tx: Pick<InventoryTransaction, "movementType" | "stock" | "operationType" | "stock2Subtype"> | null | undefined
): boolean {
  if (!tx) return false;
  const move = String(tx.movementType || "").toUpperCase();
  const stock = String(tx.stock || "").toUpperCase();
  const op = String(tx.operationType || "").toUpperCase();
  return (
    op === "RETURN_S3_TO_UNWRAPPED_S2" ||
    move === "RETURN S3->UNWRAPPED S2" ||
    move === "RETURN S3->S2 (UNWRAPPED)" ||
    stock === "STOCK 3 -> UNWRAPPED S2"
  );
}

export interface ReferenceStockStateResult {
  s1Before: number;
  s1After: number;
  s2Before: number;
  s2After: number;
  s2NormalBefore: number;
  s2NormalAfter: number;
  s2DisassemblyBefore: number;
  s2DisassemblyAfter: number;
  s3Before: number;
  s3After: number;
  totalBefore: number;
  totalAfter: number;
}

export function applyStockDeltasToReferenceState(
  current: Pick<Reference, "stock1" | "stock2" | "stock2Normal" | "stock2Disassembly" | "stock3">,
  deltas: ProtectedStockDelta[],
  options: {
    refCode: string;
    operationType: string;
    allowNegativeStock?: boolean;
    clampToZeroOnNegative?: boolean;
  }
): ReferenceStockStateResult {
  const s1Before = Number(current.stock1) || 0;
  const s2Before = Number(current.stock2) || 0;
  const s3Before = Number(current.stock3) || 0;
  const s2DisassemblyBefore = Number(current.stock2Disassembly) || 0;
  const s2NormalBefore =
    typeof current.stock2Normal === "number" &&
    current.stock2Normal + s2DisassemblyBefore === s2Before
      ? current.stock2Normal
      : s2Before - s2DisassemblyBefore;

  let s1After = s1Before;
  let s2NormalAfter = s2NormalBefore;
  let s2DisassemblyAfter = s2DisassemblyBefore;
  let s3After = s3Before;

  for (const d of deltas) {
    if (d.delta1) s1After += d.delta1;
    if (d.delta2) {
      if (d.delta2Subtype === "disassembly") {
        s2DisassemblyAfter += d.delta2;
      } else {
        s2NormalAfter += d.delta2;
      }
    }
    if (d.delta3) s3After += d.delta3;
  }

  const s1Decreased = s1After < s1Before;
  const s2NormalDecreased = s2NormalAfter < s2NormalBefore;
  const s2DisDecreased = s2DisassemblyAfter < s2DisassemblyBefore;
  const s3Decreased = s3After < s3Before;

  if (options.clampToZeroOnNegative) {
    if (s1Decreased && s1After < 0) s1After = 0;
    if (s2NormalDecreased && s2NormalAfter < 0) s2NormalAfter = 0;
    if (s2DisDecreased && s2DisassemblyAfter < 0) s2DisassemblyAfter = 0;
    if (s3Decreased && s3After < 0) s3After = 0;
  } else if (!options.allowNegativeStock) {
    if (s1Decreased && s1After < 0) {
      throw new Error(
        `Insufficient stock for Reference "${options.refCode}": Stock 1 would be ${s1After} (available: ${s1Before}).`
      );
    }
    if (s2DisDecreased && s2DisassemblyAfter < 0) {
      throw new Error(
        `Insufficient Unwrapped S2 for Reference "${options.refCode}": Unwrapped S2 would be ${s2DisassemblyAfter} (available: ${s2DisassemblyBefore}).`
      );
    }
    if (s2NormalDecreased && s2NormalAfter < 0) {
      throw new Error(
        `Insufficient Normal S2 for Reference "${options.refCode}": Normal S2 would be ${s2NormalAfter} (available: ${s2NormalBefore}).`
      );
    }
    if (s3Decreased && s3After < 0) {
      throw new Error(
        `Insufficient stock for Reference "${options.refCode}": Stock 3 would be ${s3After} (available: ${s3Before}).`
      );
    }
  }

  const s2After = s2NormalAfter + s2DisassemblyAfter;
  return {
    s1Before,
    s1After,
    s2Before,
    s2After,
    s2NormalBefore,
    s2NormalAfter,
    s2DisassemblyBefore,
    s2DisassemblyAfter,
    s3Before,
    s3After,
    totalBefore: s1Before + s2Before + s3Before,
    totalAfter: s1After + s2After + s3After
  };
}

const inFlightOpGuards = new Set<string>();
const completedOpGuards = new Map<string, { timestamp: number; result: any }>();

export function acquireProtectedOperationGuard(
  idempotencyKey: string
): { status: "acquired" } | { status: "duplicate"; cachedResult: any } {
  const now = Date.now();
  const cached = completedOpGuards.get(idempotencyKey);
  if (cached && now - cached.timestamp < 10_000) {
    return { status: "duplicate", cachedResult: cached.result };
  }
  if (inFlightOpGuards.has(idempotencyKey)) {
    throw new Error(`Operation "${idempotencyKey}" is already in progress. Duplicate submission blocked.`);
  }
  inFlightOpGuards.add(idempotencyKey);
  return { status: "acquired" };
}

export function completeProtectedOperationGuard(
  idempotencyKey: string,
  result: any,
  succeeded: boolean
): void {
  inFlightOpGuards.delete(idempotencyKey);
  if (succeeded) {
    completedOpGuards.set(idempotencyKey, { timestamp: Date.now(), result });
  }
}

export function clearProtectedOperationGuardsForTest(): void {
  inFlightOpGuards.clear();
  completedOpGuards.clear();
}

export function buildReturnS3ToUnwrappedS2Spec(
  refCode: string,
  qty: number,
  operatorName: string,
  notes?: string,
  idempotencyKey?: string
): {
  operationType: "RETURN_S3_TO_UNWRAPPED_S2";
  idempotencyKey: string;
  deltas: ProtectedStockDelta[];
  transactions: InventoryTransaction[];
} {
  const cleanCode = (refCode || "").trim().toUpperCase();
  if (!cleanCode) {
    throw new Error("Reference code is required for return.");
  }
  if (typeof qty !== "number" || !Number.isFinite(qty) || !Number.isInteger(qty) || qty <= 0) {
    throw new Error(`Invalid return quantity (${qty}). Quantity must be a positive integer.`);
  }
  const cleanOperator = (operatorName || "").trim() || "OPERATOR";
  const key = (idempotencyKey || "").trim() || `ret-s3-u2-${cleanCode}-${qty}-${cleanOperator}`;
  const timestamp = new Date().toISOString();
  const txId = `trans-ret-s3-u2-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  return {
    operationType: "RETURN_S3_TO_UNWRAPPED_S2",
    idempotencyKey: key,
    deltas: [
      {
        reference: cleanCode,
        delta2: qty,
        delta2Subtype: "disassembly",
        delta3: -qty
      }
    ],
    transactions: [
      {
        id: txId,
        reference: cleanCode,
        movementType: "RETURN S3->S2 (UNWRAPPED)",
        stock: "Stock 3 -> Unwrapped S2",
        operationType: "RETURN_S3_TO_UNWRAPPED_S2",
        stock2Subtype: "disassembly",
        destinationStock: "Stock 2",
        quantity: qty,
        operatorName: cleanOperator,
        timestamp,
        notes: (notes || "").trim() || `Returned ${qty} PCS from Stock 3 to Unwrapped S2`
      }
    ]
  };
}

export function computeTransactionEditDeltas(
  tx: InventoryTransaction,
  newQty: number
): { deltas: ProtectedStockDelta[]; strictNonNegative: boolean } {
  const code = (tx.reference || "").trim().toUpperCase();
  const oldQty = Number(tx.quantity) || 0;
  const diff = newQty - oldQty;

  if (isReturnS3ToUnwrappedS2Transaction(tx)) {
    return {
      deltas: [{ reference: code, delta2: diff, delta2Subtype: "disassembly", delta3: -diff }],
      strictNonNegative: true
    };
  }

  const move = String(tx.movementType || "").toUpperCase();
  if (move === "RETURN S3->S1") {
    return {
      deltas: [{ reference: code, delta1: diff, delta3: -diff }],
      strictNonNegative: false
    };
  }
  if (move === "RETURN S2->S1") {
    return {
      deltas: [{ reference: code, delta1: diff, delta2: -diff, delta2Subtype: "normal" }],
      strictNonNegative: false
    };
  }
  return {
    deltas: [{ reference: code, delta1: diff }],
    strictNonNegative: false
  };
}

export function computeTransactionReversalDeltas(
  tx: InventoryTransaction
): { deltas: ProtectedStockDelta[]; strictNonNegative: boolean } {
  const code = (tx.reference || "").trim().toUpperCase();
  const qty = Number(tx.quantity) || 0;

  if (isReturnS3ToUnwrappedS2Transaction(tx)) {
    return {
      deltas: [{ reference: code, delta2: -qty, delta2Subtype: "disassembly", delta3: qty }],
      strictNonNegative: true
    };
  }

  const move = String(tx.movementType || "").toUpperCase();
  if (move === "RETURN S3->S1") {
    return {
      deltas: [{ reference: code, delta1: -qty, delta3: qty }],
      strictNonNegative: false
    };
  }
  if (move === "RETURN S2->S1") {
    return {
      deltas: [{ reference: code, delta1: -qty, delta2: qty, delta2Subtype: "normal" }],
      strictNonNegative: false
    };
  }
  return {
    deltas: [{ reference: code, delta1: -qty }],
    strictNonNegative: false
  };
}
