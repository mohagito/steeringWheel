import {
  collection,
  doc,
  documentId,
  enableNetwork,
  getDoc,
  getDocs,
  onSnapshot,
  runTransaction,
  updateDoc,
  query,
  where,
  Firestore
} from "firebase/firestore";
import { db, auth } from "../firebase";
import {
  Reference,
  User,
  InventoryTransaction,
  MeshExcelParseResult,
  MeshExcelExpectedLine,
  MeshExcelInvoicePublic,
  MeshExcelInvoicePrivate,
  MeshExcelVerificationItem,
  MeshExcelVerificationAttempt,
  MeshExcelAggregatedActualLine,
  MeshExcelComparisonResult,
  MeshExcelComparisonRow,
  MeshExcelManagerDecisionRecord,
  MeshExcelEmailNotificationRecord,
  MeshExcelApprovedLine,
  MeshExcelScanCorrectionRecord,
  MeshExcelPostedRefRecord,
  MeshExcelPostScanAdjustment
} from "../types";
import {
  cleanDocData,
  logProtectionIncident,
  validateQuantity
} from "./protectionLayer";
import { compareTimestampsDesc, normalizeDocTimestamps } from "../utils/timeUtils";
import { isMeshOrSoftMaterialType } from "./meshExcelParser";

/**
 * Local session/role guards that only log protection incidents to Firestore when running against
 * the live production store (never during isolated offline unit/regression tests).
 */
function guardSession(
  user: User | null | undefined,
  logToFirestore: boolean
): { id: string; fullName: string; role: "operator" | "supervisor" | "admin" } {
  if (!user || !user.fullName || !user.role) {
    const err = "UNAUTHORIZED_ACCESS: No authenticated user session.";
    if (logToFirestore) {
      logProtectionIncident({
        eventType: "UNAUTHORIZED_ACTION_BLOCKED",
        attemptedOperation: "MESH_EXCEL_SESSION",
        reason: err,
        operator: "Unauthenticated",
        source: "MeshExcelWorkflowService"
      });
    }
    throw new Error(err);
  }
  const cleanRole = user.role.toLowerCase() as "operator" | "supervisor" | "admin";
  if (cleanRole !== "operator" && cleanRole !== "supervisor" && cleanRole !== "admin") {
    throw new Error(`UNAUTHORIZED_ACCESS: Invalid user role "${user.role}".`);
  }
  return { id: user.id || user.fullName, fullName: user.fullName, role: cleanRole };
}

function guardManagerOrAdmin(
  actionName: string,
  role: string,
  operatorName: string,
  logToFirestore: boolean
): void {
  const cleanRole = (role || "").toLowerCase();
  if (cleanRole !== "admin" && cleanRole !== "supervisor") {
    const err = `PERMISSION_DENIED: Operators are not authorized to perform Manager/Admin action "${actionName}". Supervisor or Manager authorization required.`;
    if (logToFirestore) {
      logProtectionIncident({
        eventType: "UNAUTHORIZED_ACTION_BLOCKED",
        attemptedOperation: actionName,
        reason: err,
        operator: operatorName || "Operator",
        source: "MeshExcelWorkflowService"
      });
    }
    throw new Error(err);
  }
}

export const MESH_EXCEL_PUBLIC_COLLECTION = "mesh_excel_invoices";
export const MESH_EXCEL_PRIVATE_COLLECTION = "mesh_excel_invoices_private";
export const MESH_EXCEL_LOCK_COLLECTION = "mesh_excel_post_locks";

// In-flight client-side mutexes to stop rapid double-clicks before Firestore roundtrip completes
const inFlightImportLocks = new Set<string>();
const inFlightApprovalLocks = new Set<string>();
const inFlightEmailLocks = new Set<string>();
const inFlightPostScanEditLocks = new Set<string>();
const inFlightDeleteLocks = new Set<string>();

/**
 * Normalizes invoice number / supplier for deterministic duplicate detection keys.
 */
export function normalizeDedupToken(value: string): string {
  return (value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export function buildInvoiceSupplierLockId(supplier: string, invoiceNumber: string): string {
  const normInv = normalizeDedupToken(invoiceNumber);
  const normSup = normalizeDedupToken(supplier || "GENERIC");
  return `inv__${normSup}__${normInv}`.slice(0, 120);
}

export function buildFileFingerprintLockId(fileFingerprint: string): string {
  const cleanFp = (fileFingerprint || "").trim().toLowerCase().replace(/[^a-f0-9]/g, "");
  return `fp__${cleanFp}`.slice(0, 120);
}

export function buildInvoiceNumberOnlyLockId(invoiceNumber: string): string {
  const normInv = normalizeDedupToken(invoiceNumber);
  return `invnum__${normInv}`.slice(0, 120);
}

/**
 * Dedicated atomic invoice-level stock posting identity created ONLY once all approved lines post.
 * Matches Firestore rule: `existsAfter(.../mesh_excel_post_locks/$('stock_post__' + invoiceId))`.
 */
export function buildStockApprovalLockId(invoiceId: string): string {
  return `stock_post__${invoiceId}`.slice(0, 128);
}

/**
 * Dedicated per-reference atomic stock posting lock for safe multi-reference partial failure recovery.
 * Guarantees an already-posted reference line can NEVER be incremented twice on retry/recovery.
 */
export function buildStockRefPostLockId(invoiceId: string, reference: string): string {
  const safeRef = normalizeDedupToken(reference);
  return `stock_ref__${invoiceId}__${safeRef}`.slice(0, 128);
}

/**
 * Deterministic idempotency lock ID for Manager post-scan edit requests.
 * Ensures network retries or duplicate submissions can never apply the same adjustment twice.
 */
export function buildPostScanEditLockId(invoiceId: string, requestId: string): string {
  const safeReq = normalizeDedupToken(requestId);
  return `edit_req__${invoiceId}__${safeReq}`.slice(0, 128);
}

/**
 * Strips/rejects any forbidden Manager-only expected fields from public documents.
 */
const FORBIDDEN_PUBLIC_KEYS = [
  "expectedLines",
  "expectedTotalQuantity",
  "expectedMeshRefCount",
  "expectedReferences",
  "comparison",
  "rawRows",
  "stockOperationIds",
  "zeroQtyMeshLines",
  "unknownOrAmbiguousRefs",
  "approvedLines"
] as const;

export function assertPublicInvoiceIsBlind(docData: Record<string, any>): void {
  for (const key of FORBIDDEN_PUBLIC_KEYS) {
    if (key in docData && docData[key] !== undefined) {
      throw new Error(
        `SECURITY_VIOLATION: Attempted to store Manager-only field "${key}" in Operator-accessible mesh_excel_invoices document.`
      );
    }
  }
}

/**
 * Minimal transactional store interface allowing production Firestore and isolated
 * in-memory test stores to execute the exact same atomic workflow code.
 */
export interface MeshWorkflowTransaction {
  get(collectionName: string, docId: string): Promise<Record<string, any> | null>;
  set(collectionName: string, docId: string, data: Record<string, any>, options?: { merge?: boolean }): void;
  delete?(collectionName: string, docId: string): void;
}

export interface MeshWorkflowStoreAdapter {
  getDoc(collectionName: string, docId: string): Promise<Record<string, any> | null>;
  queryByField(collectionName: string, field: string, value: any): Promise<Record<string, any>[]>;
  runTransaction<T>(fn: (tx: MeshWorkflowTransaction) => Promise<T>): Promise<T>;
}

/**
 * Default live Firestore adapter (production runtime).
 */
export function createLiveFirestoreAdapter(firestoreDb: Firestore = db): MeshWorkflowStoreAdapter {
  return {
    async getDoc(collectionName, docId) {
      const ref = doc(firestoreDb, collectionName, docId);
      let lastErr: any;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const snap = await getDoc(ref);
          return snap.exists() ? { id: snap.id, ...snap.data() } : null;
        } catch (err: any) {
          lastErr = err;
          const msg = String(err?.message || "").toLowerCase();
          const isTransientOffline =
            err?.code === "unavailable" ||
            msg.includes("client is offline") ||
            msg.includes("could not reach cloud firestore");
          if (!isTransientOffline || attempt === 2) {
            throw err;
          }
          try {
            await enableNetwork(firestoreDb);
          } catch {}
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        }
      }
      throw lastErr;
    },
    async queryByField(collectionName, field, value) {
      const q = query(collection(firestoreDb, collectionName), where(field, "==", value));
      const snap = await getDocs(q);
      const out: Record<string, any>[] = [];
      snap.forEach((d) => out.push({ id: d.id, ...d.data() }));
      return out;
    },
    async runTransaction<T>(fn: (tx: MeshWorkflowTransaction) => Promise<T>): Promise<T> {
      return runTransaction(firestoreDb, async (fsTx) => {
        const wrapped: MeshWorkflowTransaction = {
          async get(collectionName, docId) {
            const snap = await fsTx.get(doc(firestoreDb, collectionName, docId));
            return snap.exists() ? { id: snap.id, ...snap.data() } : null;
          },
          set(collectionName, docId, data, options) {
            const ref = doc(firestoreDb, collectionName, docId);
            if (options?.merge) {
              fsTx.set(ref, cleanDocData(data), { merge: true });
            } else {
              fsTx.set(ref, cleanDocData(data));
            }
          },
          delete(collectionName, docId) {
            const ref = doc(firestoreDb, collectionName, docId);
            fsTx.delete(ref);
          }
        };
        return fn(wrapped);
      });
    }
  };
}

export interface DuplicateCheckResult {
  isDuplicate: boolean;
  reasons: string[];
  existingInvoiceId?: string;
  existingInvoiceNumber?: string;
  existingStatus?: string;
}

/**
 * Checks whether an invoice (by supplier + invoice number, invoice number, or SHA-256 file fingerprint)
 * has already been imported.
 */
export async function checkDuplicateMeshExcelInvoice(
  params: {
    invoiceNumber: string;
    supplier: string;
    fileFingerprint: string;
  },
  store: MeshWorkflowStoreAdapter = createLiveFirestoreAdapter()
): Promise<DuplicateCheckResult> {
  const reasons: string[] = [];
  let existingInvoiceId: string | undefined;
  let existingInvoiceNumber: string | undefined;
  let existingStatus: string | undefined;

  const invSupLockId = buildInvoiceSupplierLockId(params.supplier, params.invoiceNumber);
  const fpLockId = buildFileFingerprintLockId(params.fileFingerprint);
  const invNumLockId = buildInvoiceNumberOnlyLockId(params.invoiceNumber);

  const [invSupLock, fpLock, invNumLock] = await Promise.all([
    store.getDoc(MESH_EXCEL_LOCK_COLLECTION, invSupLockId),
    params.fileFingerprint ? store.getDoc(MESH_EXCEL_LOCK_COLLECTION, fpLockId) : Promise.resolve(null),
    store.getDoc(MESH_EXCEL_LOCK_COLLECTION, invNumLockId)
  ]);

  if (fpLock) {
    reasons.push(
      `Identical Excel file (matching SHA-256 fingerprint) was already imported under Invoice ${fpLock.invoiceNumber || fpLock.invoiceId}.`
    );
    existingInvoiceId = fpLock.invoiceId;
    existingInvoiceNumber = fpLock.invoiceNumber;
  }

  if (invSupLock) {
    reasons.push(
      `Invoice ${params.invoiceNumber} for supplier "${params.supplier}" was already imported.`
    );
    existingInvoiceId = existingInvoiceId || invSupLock.invoiceId;
    existingInvoiceNumber = existingInvoiceNumber || invSupLock.invoiceNumber;
  } else if (invNumLock) {
    reasons.push(
      `Invoice number ${params.invoiceNumber} was already imported (Supplier: ${invNumLock.supplier || "N/A"}).`
    );
    existingInvoiceId = existingInvoiceId || invNumLock.invoiceId;
    existingInvoiceNumber = existingInvoiceNumber || invNumLock.invoiceNumber;
  }

  // Also verify against the standard `invoices` register (prevent re-importing an already received invoice)
  const cleanUpperInv = (params.invoiceNumber || "").trim().toUpperCase();
  if (cleanUpperInv) {
    try {
      const existingRegInvoices = await store.queryByField("invoices", "invoiceNumber", cleanUpperInv);
      const activeReg = existingRegInvoices.find((docItem) => docItem && docItem.status !== "cancelled");
      if (activeReg) {
        reasons.push(
          `Invoice ${cleanUpperInv} already exists in the Incoming Invoices Register (Status: ${String(activeReg.status || "approved").toUpperCase()}). Duplicate entry blocked.`
        );
        existingInvoiceId = existingInvoiceId || activeReg.id;
        existingInvoiceNumber = existingInvoiceNumber || activeReg.invoiceNumber;
        existingStatus = existingStatus || activeReg.status;
      }
    } catch {
      // Ignore if store does not hold `invoices`
    }
  }

  if (existingInvoiceId && !existingStatus) {
    const pubDoc = await store.getDoc(MESH_EXCEL_PUBLIC_COLLECTION, existingInvoiceId);
    if (pubDoc?.status) {
      existingStatus = pubDoc.status;
    }
  }

  return {
    isDuplicate: reasons.length > 0,
    reasons,
    existingInvoiceId,
    existingInvoiceNumber,
    existingStatus
  };
}

export interface ConfirmMeshExcelResult {
  invoiceId: string;
  publicInvoice: MeshExcelInvoicePublic;
  privateInvoice: MeshExcelInvoicePrivate;
  stockOperationIds: string[];
  postedReferences: { reference: string; addedQty: number; stock1Before: number; stock1After: number }[];
}

/**
 * STEP 1 (Manager — Confirm & Save Pending Excel Invoice — ZERO STOCK CHANGE):
 *
 * CRITICAL BUSINESS RULE:
 * - NO STOCK IS ADDED OR MODIFIED HERE! Stock 1, Stock 2, and Stock 3 remain 100% UNCHANGED.
 * - Atomically:
 *   1. Verifies Manager/Admin authorization.
 *   2. Acquires deterministic import lock documents (supplier+invoiceNumber, invoiceNumber, fileFingerprint).
 *   3. Verifies (read-only) that every positive Mesh reference exists in `references` with `materialType === "Mesh"`.
 *   4. Writes Operator-accessible BLIND document to `mesh_excel_invoices/{invoiceId}` (`status: "pending_operator"`, `stockPosted: false`, ZERO expected data).
 *   5. Writes Manager-only immutable expected document to `mesh_excel_invoices_private/{invoiceId}` (`stockPostingStatus: "pending"`, `stockOperationIds: []`).
 *
 * Stock 1 is ONLY added later during `approveAndPostMeshExcelInvoice` after Operator scanning & Manager final approval.
 */
export async function confirmAndPostMeshExcelInvoice(
  params: {
    parseResult: MeshExcelParseResult;
    supplierOverride?: string;
    invoiceNumberOverride?: string;
    actingUser: User;
    invoiceIdOverride?: string;
  },
  store?: MeshWorkflowStoreAdapter
): Promise<ConfirmMeshExcelResult> {
  const isLiveStore = !store;
  const activeStore = store || createLiveFirestoreAdapter();
  const session = guardSession(params.actingUser, isLiveStore);
  guardManagerOrAdmin("MESH_EXCEL_SAVE_PENDING_INVOICE", session.role, session.fullName, isLiveStore);

  const { parseResult } = params;
  if (!parseResult.valid || parseResult.blockingErrors.length > 0) {
    throw new Error(
      `Cannot confirm invalid Excel parse result: ${parseResult.blockingErrors.join("; ")}`
    );
  }

  const invoiceNumber = (params.invoiceNumberOverride ?? parseResult.invoiceNumber).trim().toUpperCase();
  const supplier = (params.supplierOverride ?? parseResult.supplier).trim();
  const invoiceDate = parseResult.invoiceDate.trim();
  const fileFingerprint = parseResult.fileFingerprint.trim().toLowerCase();

  if (!invoiceNumber) throw new Error("Invoice number is required.");
  if (!invoiceDate) throw new Error("Authoritative worksheet invoice date is required.");
  if (!fileFingerprint) throw new Error("File SHA-256 fingerprint is required.");

  const expectedLines: MeshExcelExpectedLine[] = parseResult.matchedPositiveMeshLines.map((line) => {
    const qtyCheck = validateQuantity(line.quantity, `Mesh quantity for ${line.reference}`);
    if (!qtyCheck.valid) throw new Error(qtyCheck.error);
    return {
      reference: line.reference.trim().toUpperCase(),
      description: line.description || line.catalogDescription || "",
      catalogDescription: line.catalogDescription,
      customer: line.customer,
      quantity: qtyCheck.value,
      sourceRows: [...line.sourceRows],
      occurrenceCount: line.occurrenceCount
    };
  });

  if (expectedLines.length === 0) {
    throw new Error("No positive Mesh reference lines found to save for this invoice.");
  }

  const invSupLockId = buildInvoiceSupplierLockId(supplier, invoiceNumber);
  const invNumLockId = buildInvoiceNumberOnlyLockId(invoiceNumber);
  const fpLockId = buildFileFingerprintLockId(fileFingerprint);

  // Client-side mutex against simultaneous clicks in the same session
  const mutexKeys = [invSupLockId, invNumLockId, fpLockId];
  for (const key of mutexKeys) {
    if (inFlightImportLocks.has(key)) {
      throw new Error("Import confirmation is already in progress for this invoice. Duplicate submission blocked.");
    }
  }
  mutexKeys.forEach((k) => inFlightImportLocks.add(k));

  const invoiceId =
    params.invoiceIdOverride ||
    `mxl-${normalizeDedupToken(invoiceNumber).slice(0, 28)}-${fileFingerprint.slice(0, 10)}`;

  try {
    // Pre-transaction check: ensure this invoice number does not already exist in the `invoices` register
    const existingRegInvoices = await activeStore.queryByField("invoices", "invoiceNumber", invoiceNumber);
    const activeReg = existingRegInvoices.find((docItem) => docItem && docItem.status !== "cancelled");
    if (activeReg) {
      throw new Error(
        `DUPLICATE_IMPORT_BLOCKED: Invoice "${invoiceNumber}" already exists in the Incoming Invoices Register (Status: ${String(activeReg.status || "approved").toUpperCase()}).`
      );
    }

    const txResult = await activeStore.runTransaction(async (tx) => {
      const now = new Date().toISOString();

      // A. Read ALL locks & existing docs FIRST (Firestore requires reads before writes)
      const [existingInvSupLock, existingInvNumLock, existingFpLock, existingPublicDoc] = await Promise.all([
        tx.get(MESH_EXCEL_LOCK_COLLECTION, invSupLockId),
        tx.get(MESH_EXCEL_LOCK_COLLECTION, invNumLockId),
        tx.get(MESH_EXCEL_LOCK_COLLECTION, fpLockId),
        tx.get(MESH_EXCEL_PUBLIC_COLLECTION, invoiceId)
      ]);

      if (existingFpLock) {
        throw new Error(
          `DUPLICATE_IMPORT_BLOCKED: This Excel file was already imported under invoice "${existingFpLock.invoiceNumber || existingFpLock.invoiceId}".`
        );
      }
      if (existingInvSupLock) {
        throw new Error(
          `DUPLICATE_IMPORT_BLOCKED: Invoice "${invoiceNumber}" (Supplier: ${supplier}) was already imported.`
        );
      }
      if (existingInvNumLock) {
        throw new Error(
          `DUPLICATE_IMPORT_BLOCKED: Invoice number "${invoiceNumber}" was already imported.`
        );
      }
      if (existingPublicDoc) {
        throw new Error(
          `DUPLICATE_IMPORT_BLOCKED: Invoice record "${invoiceId}" already exists.`
        );
      }

      // B. Verify (READ-ONLY) all authoritative Mesh references exist in `references` — NEVER modify stock!
      for (const line of expectedLines) {
        const refSnap = await tx.get("references", line.reference);
        if (!refSnap) {
          throw new Error(
            `UNKNOWN_REFERENCE_BLOCKED: Reference "${line.reference}" does not exist in master catalog. Never auto-creating references.`
          );
        }
        const refData = refSnap as unknown as Reference;
        if (!isMeshOrSoftMaterialType(refData.materialType)) {
          throw new Error(
            `NON_MESH_REFERENCE_BLOCKED: Reference "${line.reference}" has materialType "${refData.materialType}" and cannot be imported as Mesh/Soft.`
          );
        }
      }

      // C. Write immutable atomic import deduplication lock documents (NO stock writes!)
      const lockPayload = {
        invoiceId,
        invoiceNumber,
        normalizedInvoiceNumber: normalizeDedupToken(invoiceNumber),
        supplier,
        normalizedSupplier: normalizeDedupToken(supplier),
        fileFingerprint,
        importedAt: now,
        importedBy: session.fullName
      };
      tx.set(MESH_EXCEL_LOCK_COLLECTION, invSupLockId, { ...lockPayload, id: invSupLockId, lockType: "invoice_supplier" });
      tx.set(MESH_EXCEL_LOCK_COLLECTION, invNumLockId, { ...lockPayload, id: invNumLockId, lockType: "invoice_number" });
      tx.set(MESH_EXCEL_LOCK_COLLECTION, fpLockId, { ...lockPayload, id: fpLockId, lockType: "file_fingerprint" });

      // D. Write Pending Operator Verification document (stockPosted = FALSE, 0 stock modified)
      const publicInvoice: MeshExcelInvoicePublic = {
        id: invoiceId,
        workflowType: "MESH_EXCEL_DOUBLE_VERIFICATION",
        invoiceNumber,
        normalizedInvoiceNumber: normalizeDedupToken(invoiceNumber),
        supplier,
        normalizedSupplier: normalizeDedupToken(supplier),
        invoiceDate,
        filenameDate: parseResult.filenameDate,
        dateDiscrepancyWarning: parseResult.dateDiscrepancyWarning,
        originalFilename: parseResult.originalFilename,
        fileFingerprint,
        status: "pending_operator",
        stockPosted: false,
        stockPostedAt: null,
        stockPostingId: buildStockApprovalLockId(invoiceId),
        stockPostingError: null,
        postedReferenceCodes: [],
        confirmedBy: session.fullName,
        confirmedById: session.id,
        createdAt: now,
        updatedAt: now,
        recountCount: 0,
        latestAttemptNumber: 0,
        latestVerification: null,
        verificationAttempts: [],
        managerDecision: null,
        decisionHistory: [],
        emailNotification: null,
        emailNotificationHistory: []
      };

      assertPublicInvoiceIsBlind(publicInvoice);
      tx.set(MESH_EXCEL_PUBLIC_COLLECTION, invoiceId, publicInvoice);

      // E. Write Manager-only PRIVATE expected document (IMMUTABLE expectedLines, stockPostingStatus = "pending")
      const expectedTotalQuantity = expectedLines.reduce((sum, l) => sum + l.quantity, 0);
      const privateInvoice: MeshExcelInvoicePrivate = {
        id: invoiceId,
        invoiceNumber,
        supplier,
        invoiceDate,
        originalFilename: parseResult.originalFilename,
        fileFingerprint,
        worksheetName: parseResult.worksheetName,
        headerRowNumber: parseResult.headerRowNumber || 0,
        expectedLines,
        expectedMeshRefCount: expectedLines.length,
        expectedTotalQuantity,
        zeroQtyMeshLines: parseResult.matchedZeroMeshLines.map((z) => ({
          rowNumber: z.rowNumber,
          reference: z.normalizedReference,
          description: z.description
        })),
        excludedNonMeshCount: parseResult.knownNonMeshRows.length,
        unknownOrAmbiguousRefs: parseResult.unknownOrAmbiguousRows.map((u) => ({
          rowNumber: u.rowNumber,
          reference: u.normalizedReference,
          description: u.description,
          quantity: u.quantity
        })),
        invalidRowCount: parseResult.invalidRows.length,
        warnings: [...parseResult.warnings],
        duplicateMeshRefNotices: [...parseResult.duplicateMeshRefNotices],
        stockPostingStatus: "pending",
        stockPostedAt: null,
        stockOperationIds: [],
        confirmedBy: session.fullName,
        confirmedById: session.id,
        createdAt: now
      };

      tx.set(MESH_EXCEL_PRIVATE_COLLECTION, invoiceId, privateInvoice);

      return {
        invoiceId,
        publicInvoice,
        privateInvoice,
        stockOperationIds: [],
        postedReferences: []
      };
    });

    return txResult;
  } catch (err: any) {
    if (isLiveStore && String(err?.message || "").includes("DUPLICATE_IMPORT_BLOCKED")) {
      await logProtectionIncident({
        eventType: "DUPLICATE_OPERATION_BLOCKED",
        attemptedOperation: "MESH_EXCEL_SAVE_PENDING_INVOICE",
        reason: err.message,
        operator: session.fullName,
        source: "MeshExcelWorkflowService"
      });
    }
    throw err;
  } finally {
    mutexKeys.forEach((k) => inFlightImportLocks.delete(k));
  }
}

export const savePendingMeshExcelInvoice = confirmAndPostMeshExcelInvoice;

/**
 * Aggregates raw operator scanned items by exact reference code.
 */
export function aggregateVerificationItems(
  items: MeshExcelVerificationItem[]
): MeshExcelAggregatedActualLine[] {
  const map = new Map<string, MeshExcelAggregatedActualLine>();
  for (const item of items) {
    const ref = item.reference.trim().toUpperCase();
    const qty = Number(item.quantity) || 0;
    const existing = map.get(ref);
    if (existing) {
      existing.quantity += qty;
      existing.boxCount += 1;
    } else {
      map.set(ref, {
        reference: ref,
        quantity: qty,
        boxCount: 1,
        description: item.description
      });
    }
  }
  return Array.from(map.values()).sort((a, b) => a.reference.localeCompare(b.reference));
}

/**
 * STEP 2 (Operator — Scan-Only Blind Verification Submission):
 * Saves the Operator's physically scanned records into `mesh_excel_invoices/{invoiceId}`,
 * locks the verification attempt in `verificationAttempts` (append-only), and sets status to `operator_submitted`.
 *
 * CRITICAL SAFETY INVARIANTS:
 * - Enforces `entryMethod === "scan"` (rejects manual entries!).
 * - NEVER reads or writes `mesh_excel_invoices_private`.
 * - NEVER modifies `references`, `transactions`, `boxes`, Stock 1, Stock 2, or Stock 3.
 * - NEVER allows repeated submissions once locked (`status !== "pending_operator" && status !== "recount_requested"`).
 */
export async function submitOperatorBlindVerification(
  params: {
    invoiceId: string;
    items: MeshExcelVerificationItem[];
    actingUser: User;
    notes?: string;
  },
  store?: MeshWorkflowStoreAdapter
): Promise<MeshExcelInvoicePublic> {
  const isLiveStore = !store;
  const activeStore = store || createLiveFirestoreAdapter();
  const session = guardSession(params.actingUser, isLiveStore);

  if (!params.invoiceId || !params.invoiceId.trim()) {
    throw new Error("Invoice ID is required.");
  }
  if (!params.items || params.items.length === 0) {
    throw new Error("At least one scanned Mesh barcode box is required to submit verification.");
  }

  const sanitizedItems: MeshExcelVerificationItem[] = params.items.map((item, idx) => {
    if (item.entryMethod !== "scan") {
      throw new Error(
        `SCAN_ONLY_VIOLATION: Item #${idx + 1} has entryMethod "${item.entryMethod || "missing"}". Manual entry is prohibited for pending invoice verification.`
      );
    }
    const cleanRef = (item.reference || "").trim().toUpperCase();
    if (!cleanRef) {
      throw new Error(`Item #${idx + 1} is missing a reference code.`);
    }
    const qtyCheck = validateQuantity(item.quantity, `Scanned quantity for ${cleanRef}`);
    if (!qtyCheck.valid) throw new Error(qtyCheck.error);
    return {
      id: item.id || `scan-${Date.now()}-${idx}`,
      reference: cleanRef,
      quantity: qtyCheck.value,
      scannedAt: item.scannedAt || new Date().toISOString(),
      description: item.description || "",
      boxBarcode: item.boxBarcode || item.rawBarcode || "",
      rawBarcode: item.rawBarcode || item.boxBarcode || "",
      boxSerial: item.boxSerial || undefined,
      entryMethod: "scan"
    };
  });

  const aggregatedByReference = aggregateVerificationItems(sanitizedItems);
  const totalQuantity = sanitizedItems.reduce((sum, item) => sum + item.quantity, 0);

  return activeStore.runTransaction(async (tx) => {
    const existingRaw = await tx.get(MESH_EXCEL_PUBLIC_COLLECTION, params.invoiceId);
    if (!existingRaw) {
      throw new Error(`Blind verification invoice "${params.invoiceId}" was not found.`);
    }

    const existing = existingRaw as unknown as MeshExcelInvoicePublic;

    if (
      existing.stockPosted === true ||
      existing.status === "approved" ||
      existing.status === "stock_posted" ||
      existing.status === "stock_posting"
    ) {
      throw new Error(
        `Invoice ${existing.invoiceNumber} is already validated/posted to Stock 1. Further operator submissions are locked.`
      );
    }

    if (existing.status !== "pending_operator" && existing.status !== "recount_requested") {
      throw new Error(
        `Invoice ${existing.invoiceNumber} is currently "${existing.status}" and is locked from repeated operator submissions.`
      );
    }

    const now = new Date().toISOString();
    const prevAttempts = Array.isArray(existing.verificationAttempts) ? existing.verificationAttempts : [];
    const nextAttemptNumber = prevAttempts.length + 1;

    const newAttempt: MeshExcelVerificationAttempt = {
      attemptNumber: nextAttemptNumber,
      operatorName: session.fullName,
      operatorId: session.id,
      submittedAt: now,
      items: sanitizedItems,
      aggregatedByReference,
      totalBoxes: sanitizedItems.length,
      totalQuantity,
      notes: params.notes?.trim() || undefined
    };

    const updatedPublic: MeshExcelInvoicePublic = {
      ...existing,
      status: "operator_submitted",
      updatedAt: now,
      latestAttemptNumber: nextAttemptNumber,
      latestVerification: newAttempt,
      verificationAttempts: [...prevAttempts, newAttempt]
    };

    assertPublicInvoiceIsBlind(updatedPublic);
    tx.set(MESH_EXCEL_PUBLIC_COLLECTION, params.invoiceId, updatedPublic);

    return updatedPublic;
  });
}

export type RecapEmailSenderFn = (payload: {
  invoiceId: string;
  invoiceNumber: string;
  supplier?: string;
  invoiceDate: string;
  operatorName: string;
  submittedAt: string;
  attemptNumber: number;
}) => Promise<MeshExcelEmailNotificationRecord>;

async function defaultHttpRecapEmailSender(payload: {
  invoiceId: string;
  invoiceNumber: string;
  supplier?: string;
  invoiceDate: string;
  operatorName: string;
  submittedAt: string;
  attemptNumber: number;
}): Promise<MeshExcelEmailNotificationRecord> {
  const attemptedAt = new Date().toISOString();
  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Requested-With": "XMLHttpRequest"
    };
    try {
      const idToken = await auth.currentUser?.getIdToken();
      if (idToken) {
        headers.Authorization = `Bearer ${idToken}`;
      }
    } catch {
      // Proceed without Authorization header if not available in isolated unit test environments
    }

    const resp = await fetch("/api/mesh-excel/notify-recap", {
      method: "POST",
      headers,
      body: JSON.stringify(payload)
    });
    const data: any = await resp.json().catch(() => ({}));
    return {
      idempotencyKey: data.idempotencyKey || `recap__${payload.invoiceId}__attempt_${payload.attemptNumber}`,
      attemptNumber: payload.attemptNumber,
      recipient: data.recipient || "soukaina@eppnatur.es",
      subject: data.subject || "PENDING INVOICE RECAP",
      status: data.sent ? "sent" : data.status === "not_configured" ? "not_configured" : "failed",
      provider: data.provider,
      messageId: data.messageId,
      attemptedAt: data.attemptedAt || attemptedAt,
      sentAt: data.sentAt,
      error: data.sent ? undefined : data.error || `HTTP ${resp.status} while sending email`,
      openInvoiceUrl: data.openInvoiceUrl
    };
  } catch (err: any) {
    return {
      idempotencyKey: `recap__${payload.invoiceId}__attempt_${payload.attemptNumber}`,
      attemptNumber: payload.attemptNumber,
      recipient: "soukaina@eppnatur.es",
      subject: "PENDING INVOICE RECAP",
      status: "failed",
      attemptedAt,
      error: err?.message || "Network error reaching server-side email service."
    };
  }
}

/**
 * STEP 3 (Automatic Server-Side Recap Email Notification + Persistent Delivery Log):
 * - Deduplicates by `invoiceId + attemptNumber`: if already confirmed `sent` in Firestore,
 *   never fires a duplicate email!
 * - Calls secure backend `/api/mesh-excel/notify-recap` (or injectable test sender).
 * - Never pretends success: records exact provider status (`sent`, `failed`, `not_configured`),
 *   timestamp, messageId, and error on `mesh_excel_invoices/{invoiceId}`.
 * - Safe to retry if delivery failed or provider was not configured yet.
 */
export async function triggerAndRecordRecapEmail(
  params: {
    invoiceId: string;
    attemptNumber?: number;
  },
  options?: {
    store?: MeshWorkflowStoreAdapter;
    emailSender?: RecapEmailSenderFn;
  }
): Promise<MeshExcelEmailNotificationRecord> {
  const activeStore = options?.store || createLiveFirestoreAdapter();
  const sender = options?.emailSender || defaultHttpRecapEmailSender;

  const currentDocRaw = await activeStore.getDoc(MESH_EXCEL_PUBLIC_COLLECTION, params.invoiceId);
  if (!currentDocRaw) {
    throw new Error(`Invoice "${params.invoiceId}" not found for recap email notification.`);
  }
  const currentDoc = currentDocRaw as unknown as MeshExcelInvoicePublic;
  const targetAttemptNumber = params.attemptNumber ?? currentDoc.latestAttemptNumber ?? 1;

  const targetAttempt =
    (currentDoc.verificationAttempts || []).find((a) => a.attemptNumber === targetAttemptNumber) ||
    currentDoc.latestVerification;

  if (!targetAttempt) {
    throw new Error(`No verification submission found for attempt #${targetAttemptNumber} on invoice ${currentDoc.invoiceNumber}.`);
  }

  // Persistent deduplication: if this attempt was ALREADY confirmed sent, return it without re-sending
  const existingSent = (currentDoc.emailNotificationHistory || []).find(
    (rec) => rec.attemptNumber === targetAttemptNumber && rec.status === "sent"
  );
  if (existingSent) {
    return existingSent;
  }

  const lockKey = `${params.invoiceId}__attempt_${targetAttemptNumber}`;
  if (inFlightEmailLocks.has(lockKey)) {
    throw new Error("Email notification dispatch is already in progress for this submission.");
  }
  inFlightEmailLocks.add(lockKey);

  try {
    const emailRecord = await sender({
      invoiceId: currentDoc.id,
      invoiceNumber: currentDoc.invoiceNumber,
      supplier: currentDoc.supplier || undefined,
      invoiceDate: currentDoc.invoiceDate,
      operatorName: targetAttempt.operatorName,
      submittedAt: targetAttempt.submittedAt,
      attemptNumber: targetAttemptNumber
    });

    // Persist exact delivery status/timestamp/errors on the blind public invoice doc
    await activeStore.runTransaction(async (tx) => {
      const freshRaw = await tx.get(MESH_EXCEL_PUBLIC_COLLECTION, params.invoiceId);
      if (!freshRaw) return;
      const fresh = freshRaw as unknown as MeshExcelInvoicePublic;
      const prevHist = Array.isArray(fresh.emailNotificationHistory) ? fresh.emailNotificationHistory : [];

      const updated: MeshExcelInvoicePublic = {
        ...fresh,
        updatedAt: new Date().toISOString(),
        emailNotification: emailRecord,
        emailNotificationHistory: [...prevHist, emailRecord]
      };
      assertPublicInvoiceIsBlind(updated);
      tx.set(MESH_EXCEL_PUBLIC_COLLECTION, params.invoiceId, updated);
    });

    return emailRecord;
  } finally {
    inFlightEmailLocks.delete(lockKey);
  }
}

/**
 * Read-only fetch of immutable expected Excel Mesh invoice lines for Double Verification.
 * Accessible to authenticated Operators, Supervisors, and Managers.
 * Operators can READ expected Mesh references and quantities to double-check deliveries,
 * but can NEVER modify original Excel lines or expected quantities.
 */
export async function fetchExpectedInvoiceForVerification(
  invoiceId: string,
  actingUser: User,
  store?: MeshWorkflowStoreAdapter
): Promise<MeshExcelInvoicePrivate | null> {
  const isLiveStore = !store;
  const activeStore = store || createLiveFirestoreAdapter();
  guardSession(actingUser, isLiveStore);

  if (!invoiceId || !invoiceId.trim()) return null;
  const raw = await activeStore.getDoc(MESH_EXCEL_PRIVATE_COLLECTION, invoiceId);
  return raw ? (raw as unknown as MeshExcelInvoicePrivate) : null;
}

/**
 * Marks a pending invoice as `operator_scanning` when an Operator opens it and begins scanning.
 * ZERO stock change. Safe no-op if already scanning or already posted.
 */
export async function markInvoiceOperatorScanning(
  invoiceId: string,
  actingUser: User,
  store?: MeshWorkflowStoreAdapter
): Promise<void> {
  const isLiveStore = !store;
  const activeStore = store || createLiveFirestoreAdapter();
  guardSession(actingUser, isLiveStore);

  if (!invoiceId || !invoiceId.trim()) return;

  await activeStore.runTransaction(async (tx) => {
    const raw = await tx.get(MESH_EXCEL_PUBLIC_COLLECTION, invoiceId);
    if (!raw) return;
    const existing = raw as unknown as MeshExcelInvoicePublic;
    if (existing.stockPosted || existing.status !== "pending_operator") {
      return;
    }
    const updated: MeshExcelInvoicePublic = {
      ...existing,
      status: "operator_scanning",
      updatedAt: new Date().toISOString()
    };
    assertPublicInvoiceIsBlind(updated);
    tx.set(MESH_EXCEL_PUBLIC_COLLECTION, invoiceId, updated);
  });
}

/**
 * Manager-only fetch for private expected invoice lines (preserved for Manager panel compatibility).
 */
export async function fetchManagerExpectedInvoice(
  invoiceId: string,
  actingUser: User,
  store?: MeshWorkflowStoreAdapter
): Promise<MeshExcelInvoicePrivate | null> {
  const isLiveStore = !store;
  const activeStore = store || createLiveFirestoreAdapter();
  const session = guardSession(actingUser, isLiveStore);
  guardManagerOrAdmin("MESH_EXCEL_READ_EXPECTED_INVOICE", session.role, session.fullName, isLiveStore);

  const raw = await activeStore.getDoc(MESH_EXCEL_PRIVATE_COLLECTION, invoiceId);
  return raw ? (raw as unknown as MeshExcelInvoicePrivate) : null;
}

/**
 * Manager-only batched fetch for private expected invoice documents.
 * Uses Firestore `where(documentId(), "in", chunk)` (30 docs/query) to eliminate N+1 reads
 * on live Firestore, with automatic fallback to individual `getDoc` calls for custom/test stores.
 */
export async function fetchManagerExpectedInvoicesBatch(
  invoiceIds: string[],
  actingUser: User,
  store?: MeshWorkflowStoreAdapter
): Promise<Record<string, MeshExcelInvoicePrivate | null>> {
  const isLiveStore = !store;
  const session = guardSession(actingUser, isLiveStore);
  guardManagerOrAdmin("MESH_EXCEL_READ_EXPECTED_INVOICE", session.role, session.fullName, isLiveStore);

  const uniqueIds = Array.from(new Set(invoiceIds.map((id) => (id || "").trim()).filter(Boolean)));
  const result: Record<string, MeshExcelInvoicePrivate | null> = {};
  if (uniqueIds.length === 0) return result;

  for (const id of uniqueIds) {
    result[id] = null;
  }

  // On live Firestore, batch up to 30 document IDs per `in` query to cut network roundtrips by up to 30x
  if (isLiveStore && uniqueIds.length > 1) {
    const CHUNK_SIZE = 30;
    const chunks: string[][] = [];
    for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
      chunks.push(uniqueIds.slice(i, i + CHUNK_SIZE));
    }

    try {
      await Promise.all(
        chunks.map(async (chunk) => {
          const q = query(
            collection(db, MESH_EXCEL_PRIVATE_COLLECTION),
            where(documentId(), "in", chunk)
          );
          const snap = await getDocs(q);
          snap.forEach((docSnap) => {
            result[docSnap.id] = {
              id: docSnap.id,
              ...docSnap.data()
            } as unknown as MeshExcelInvoicePrivate;
          });
        })
      );
      return result;
    } catch {
      // Fall back gracefully to individual reads if a transient offline error or rule mismatch occurs
    }
  }

  const activeStore = store || createLiveFirestoreAdapter();
  const entries = await Promise.all(
    uniqueIds.map(async (id) => {
      try {
        const raw = await activeStore.getDoc(MESH_EXCEL_PRIVATE_COLLECTION, id);
        return [id, raw ? (raw as unknown as MeshExcelInvoicePrivate) : null] as const;
      } catch {
        return [id, null] as const;
      }
    })
  );
  for (const [id, docItem] of entries) {
    result[id] = docItem;
  }
  return result;
}

/**
 * Pure side-by-side comparison engine:
 * Compares Original Excel Invoice (`expectedLines`) vs Operator Physical Scan (`verificationAttempt` or live `items`).
 * Identifies:
 * - `match`: expected === scanned
 * - `missing`: expected > 0 && scanned === 0 (Not Scanned)
 * - `insufficient`: 0 < scanned < expected
 * - `excess`: scanned > expected && expected > 0
 * - `unexpected`: expected === 0 && scanned > 0
 */
export function computeMeshExcelComparison(
  expectedLines: MeshExcelExpectedLine[],
  verificationOrItems: MeshExcelVerificationAttempt | MeshExcelVerificationItem[] | null | undefined,
  catalogReferences: Reference[] = []
): MeshExcelComparisonResult {
  const expectedMap = new Map<string, MeshExcelExpectedLine>();
  for (const line of expectedLines) {
    const code = line.reference.trim().toUpperCase();
    expectedMap.set(code, line);
  }

  const actualMap = new Map<string, MeshExcelAggregatedActualLine>();
  let actualAgg: MeshExcelAggregatedActualLine[] = [];

  if (Array.isArray(verificationOrItems)) {
    actualAgg = aggregateVerificationItems(verificationOrItems);
  } else if (verificationOrItems) {
    actualAgg =
      verificationOrItems.aggregatedByReference && verificationOrItems.aggregatedByReference.length > 0
        ? verificationOrItems.aggregatedByReference
        : aggregateVerificationItems(verificationOrItems.items || []);
  }

  for (const act of actualAgg) {
    const code = act.reference.trim().toUpperCase();
    actualMap.set(code, act);
  }

  const allCodes = Array.from(new Set([...expectedMap.keys(), ...actualMap.keys()])).sort((a, b) =>
    a.localeCompare(b)
  );

  const rows: MeshExcelComparisonRow[] = [];
  let matchingCount = 0;
  let insufficientCount = 0;
  let excessCount = 0;
  let missingCount = 0;
  let unexpectedCount = 0;

  // Build O(1) lookup map once instead of scanning catalogReferences linearly for every line
  const catalogByCode = new Map<string, Reference>();
  for (const ref of catalogReferences) {
    if (ref?.code) {
      catalogByCode.set(ref.code.trim().toUpperCase(), ref);
    }
  }

  for (const code of allCodes) {
    const exp = expectedMap.get(code);
    const act = actualMap.get(code);
    const expectedQty = exp ? exp.quantity : 0;
    const verifiedQty = act ? act.quantity : 0;
    const remainingQty = Math.max(0, expectedQty - verifiedQty);
    const difference = verifiedQty - expectedQty;

    const catalogMatch = catalogByCode.get(code);
    const description =
      exp?.description ||
      exp?.catalogDescription ||
      act?.description ||
      catalogMatch?.description ||
      "";

    let status: MeshExcelComparisonRow["status"];
    if (exp && verifiedQty === 0) {
      status = "missing";
      missingCount++;
    } else if (!exp && verifiedQty > 0) {
      status = "unexpected";
      unexpectedCount++;
    } else if (expectedQty === verifiedQty) {
      status = "match";
      matchingCount++;
    } else if (verifiedQty < expectedQty) {
      status = "insufficient";
      insufficientCount++;
    } else {
      status = "excess";
      excessCount++;
    }

    rows.push({
      reference: code,
      description,
      expectedQty,
      verifiedQty,
      remainingQty,
      difference,
      status,
      verifiedBoxCount: act ? act.boxCount : 0
    });
  }

  const totalExpectedQty = expectedLines.reduce((sum, l) => sum + l.quantity, 0);
  const totalVerifiedQty = actualAgg.reduce((sum, l) => sum + l.quantity, 0);
  const totalRemainingQty = rows.reduce((sum, r) => sum + r.remainingQty, 0);
  const overallDiscrepancy = totalVerifiedQty - totalExpectedQty;
  const quantityDiffCount = insufficientCount + excessCount;

  return {
    rows,
    totalExpectedQty,
    totalVerifiedQty,
    totalRemainingQty,
    overallDiscrepancy,
    matchingCount,
    insufficientCount,
    excessCount,
    quantityDiffCount,
    missingCount,
    unexpectedCount,
    isExactMatch:
      missingCount === 0 &&
      unexpectedCount === 0 &&
      insufficientCount === 0 &&
      excessCount === 0 &&
      overallDiscrepancy === 0
  };
}

export interface ApproveMeshExcelStockResult {
  invoiceId: string;
  publicInvoice: MeshExcelInvoicePublic;
  privateInvoice: MeshExcelInvoicePrivate;
  stockOperationIds: string[];
  postedReferences: { reference: string; addedQty: number; stock1Before: number; stock1After: number }[];
  approvedTotalQuantity: number;
}

/**
 * Internal helper: Executes idempotent per-reference atomic Stock 1 posting with safe partial-failure recovery.
 *
 * CRITICAL GUARANTEES:
 * 1. Every reference line acquires its own create-only lock `stock_ref__<invoiceId>__<ref>` inside the
 *    EXACT SAME transaction that increments `references/{ref}.stock1` and writes `transactions/{txId}`.
 * 2. If a reference lock ALREADY EXISTS (e.g. during retry or partial-failure recovery), that reference
 *    is skipped — mathematically preventing double-posting!
 * 3. NEVER touches Stock 2 or Stock 3.
 * 4. If any reference fails mid-way, the invoice is marked `status: "needs_review"` & `stockPostingStatus: "partial_failure"`
 *    with `stockPosted: false`, recording the exact posted vs pending references for safe recovery.
 * 5. Marks `status: "stock_posted"` and `stockPosted: true` ONLY after EVERY positive reference lock is confirmed,
 *    atomically writing the invoice-level lock `stock_post__<invoiceId>`.
 */
async function executeIdempotentPerRefStock1Posting(params: {
  invoiceId: string;
  actingUser: { id: string; fullName: string; role: string };
  isRecovery: boolean;
  store: MeshWorkflowStoreAdapter;
}): Promise<ApproveMeshExcelStockResult> {
  const { invoiceId, actingUser, isRecovery, store } = params;
  const approvalLockId = buildStockApprovalLockId(invoiceId);

  const [pubStartRaw, privStartRaw] = await Promise.all([
    store.getDoc(MESH_EXCEL_PUBLIC_COLLECTION, invoiceId),
    store.getDoc(MESH_EXCEL_PRIVATE_COLLECTION, invoiceId)
  ]);

  if (!pubStartRaw || !privStartRaw) {
    throw new Error(`Invoice "${invoiceId}" records not found for Stock 1 posting.`);
  }

  const pubStart = pubStartRaw as unknown as MeshExcelInvoicePublic;
  const privStart = privStartRaw as unknown as MeshExcelInvoicePrivate;
  const approvedLines = Array.isArray(privStart.approvedLines) ? privStart.approvedLines : [];
  const positiveLines = approvedLines.filter((l) => l.approvedQty > 0);

  if (positiveLines.length === 0) {
    throw new Error("No positive scanned Mesh quantities available to post to Stock 1.");
  }

  const postedRecordsMap = new Map<string, MeshExcelPostedRefRecord>();
  for (const prevRec of privStart.postedReferences || []) {
    postedRecordsMap.set(prevRec.reference.toUpperCase(), prevRec);
  }

  // Post each positive reference atomically with its own create-only idempotency lock
  for (const line of positiveLines) {
    const refCode = line.reference.trim().toUpperCase();
    const refLockId = buildStockRefPostLockId(invoiceId, refCode);
    const txId = `trans-mxl-op-${invoiceId}-${refCode}`
      .replace(/[^a-zA-Z0-9_\-:.]/g, "_")
      .slice(0, 120);

    try {
      const refOutcome = await store.runTransaction(async (tx) => {
        const [existingRefLock, refSnap] = await Promise.all([
          tx.get(MESH_EXCEL_LOCK_COLLECTION, refLockId),
          tx.get("references", refCode)
        ]);

        // Idempotent skip if this exact reference already posted during an earlier partial run
        if (existingRefLock) {
          return {
            reference: refCode,
            expectedQty: line.expectedQty,
            addedQty: Number(existingRefLock.addedQty ?? line.approvedQty),
            difference: Number(existingRefLock.addedQty ?? line.approvedQty) - line.expectedQty,
            stock1Before: Number(existingRefLock.stock1Before ?? 0),
            stock1After: Number(existingRefLock.stock1After ?? 0),
            transactionId: String(existingRefLock.transactionId || txId),
            postedAt: String(existingRefLock.postedAt || new Date().toISOString())
          } as MeshExcelPostedRefRecord;
        }

        if (!refSnap) {
          throw new Error(
            `UNKNOWN_REFERENCE_BLOCKED: Reference "${refCode}" does not exist in master catalog.`
          );
        }
        const refData = refSnap as unknown as Reference;
        if (!isMeshOrSoftMaterialType(refData.materialType)) {
          throw new Error(
            `NON_MESH_REFERENCE_BLOCKED: Reference "${refCode}" (${refData.materialType}) is not a Mesh/Soft reference.`
          );
        }

        const now = new Date().toISOString();
        const stock1Before = typeof refData.stock1 === "number" ? refData.stock1 : 0;
        const stock2 = typeof refData.stock2 === "number" ? refData.stock2 : 0;
        const stock3 = typeof refData.stock3 === "number" ? refData.stock3 : 0;
        const stock1After = stock1Before + line.approvedQty;
        const newTotal = stock1After + stock2 + stock3;

        // Increment ONLY Stock 1 (NEVER touch Stock 2 or Stock 3!)
        tx.set(
          "references",
          refCode,
          {
            stock1: stock1After,
            currentStock: newTotal,
            lastUpdate: now
          },
          { merge: true }
        );

        const txRecord: InventoryTransaction = {
          id: txId,
          reference: refCode,
          movementType: "STOCK 1 IN",
          stock: "Stock 1",
          quantity: line.approvedQty,
          expectedQty: line.expectedQty,
          actualQty: line.approvedQty,
          difference: line.approvedQty - line.expectedQty,
          stock1Before,
          stock1After,
          stock2Before: stock2,
          stock2After: stock2,
          stock3Before: stock3,
          stock3After: stock3,
          operatorName: privStart.approvedBy || actingUser.fullName,
          timestamp: now,
          invoiceNumber: pubStart.invoiceNumber,
          destinationStock: "Stock 1",
          operationType: "MESH_EXCEL_OPERATOR_VERIFIED_IN",
          notes: `Operator Validated Mesh Excel Invoice ${pubStart.invoiceNumber} [ID: ${invoiceId}] [Date: ${pubStart.invoiceDate}] (Expected Excel: ${line.expectedQty} PCS, Actual Scanned: ${line.approvedQty} PCS, Diff: ${line.approvedQty - line.expectedQty >= 0 ? "+" : ""}${line.approvedQty - line.expectedQty} PCS, Stock Op ID: ${txId}). Added +${line.approvedQty} PCS to Stock 1.${privStart.approvalComment ? ` Note: ${privStart.approvalComment}` : ""}`
        };

        tx.set("transactions", txId, txRecord);

        // Create-only per-reference atomic lock
        tx.set(MESH_EXCEL_LOCK_COLLECTION, refLockId, {
          id: refLockId,
          lockType: "stock_ref_post",
          invoiceId,
          invoiceNumber: pubStart.invoiceNumber,
          fileFingerprint: pubStart.fileFingerprint,
          reference: refCode,
          addedQty: line.approvedQty,
          expectedQty: line.expectedQty,
          stock1Before,
          stock1After,
          transactionId: txId,
          postedBy: actingUser.fullName,
          postedAt: now
        });

        return {
          reference: refCode,
          expectedQty: line.expectedQty,
          addedQty: line.approvedQty,
          difference: line.approvedQty - line.expectedQty,
          stock1Before,
          stock1After,
          transactionId: txId,
          postedAt: now
        } as MeshExcelPostedRefRecord;
      });

      postedRecordsMap.set(refCode, refOutcome);
    } catch (refErr: any) {
      // Partial failure occurred — NEVER mark stockPosted=true! Persist exact partial status for safe recovery.
      const errorMessage = refErr?.message || `Failed while posting reference ${refCode} to Stock 1.`;
      const postedSoFar = Array.from(postedRecordsMap.values());
      const postedCodes = postedSoFar.map((p) => p.reference);
      const postedOpIds = postedSoFar.map((p) => p.transactionId);

      try {
        await store.runTransaction(async (tx) => {
          const [freshPubRaw, freshPrivRaw] = await Promise.all([
            tx.get(MESH_EXCEL_PUBLIC_COLLECTION, invoiceId),
            tx.get(MESH_EXCEL_PRIVATE_COLLECTION, invoiceId)
          ]);
          const nowFail = new Date().toISOString();
          if (freshPubRaw) {
            const freshPub = freshPubRaw as unknown as MeshExcelInvoicePublic;
            if (!freshPub.stockPosted) {
              const updatedPubFail: MeshExcelInvoicePublic = {
                ...freshPub,
                status: "needs_review",
                stockPosted: false,
                stockPostingError: errorMessage,
                postedReferenceCodes: postedCodes,
                updatedAt: nowFail
              };
              assertPublicInvoiceIsBlind(updatedPubFail);
              tx.set(MESH_EXCEL_PUBLIC_COLLECTION, invoiceId, updatedPubFail);
            }
          }
          if (freshPrivRaw) {
            const freshPriv = freshPrivRaw as unknown as MeshExcelInvoicePrivate;
            if (freshPriv.stockPostingStatus !== "posted") {
              tx.set(MESH_EXCEL_PRIVATE_COLLECTION, invoiceId, {
                ...freshPriv,
                stockPostingStatus: "partial_failure",
                stockPostingError: errorMessage,
                stockOperationIds: postedOpIds,
                postedReferences: postedSoFar
              });
            }
          }
        });
      } catch (persistErr) {
        console.error("Failed persisting partial failure state:", persistErr);
      }

      throw new Error(
        `PARTIAL_STOCK_POST_FAILURE: Posting stopped at reference "${refCode}" (${postedCodes.length}/${positiveLines.length} references confirmed). Error: ${errorMessage}. Use safe recovery to post remaining unposted references without duplicating already-posted stock.`
      );
    }
  }

  // Phase 3: Finalization transaction — ONLY runs once ALL positive references have confirmed locks
  const finalRecords = Array.from(postedRecordsMap.values());
  const finalOpIds = finalRecords.map((r) => r.transactionId);
  const finalPostedCodes = finalRecords.map((r) => r.reference);
  const approvedTotalQuantity = positiveLines.reduce((sum, l) => sum + l.approvedQty, 0);

  return store.runTransaction(async (tx) => {
    const [freshPubRaw, freshPrivRaw, existingFinalLock] = await Promise.all([
      tx.get(MESH_EXCEL_PUBLIC_COLLECTION, invoiceId),
      tx.get(MESH_EXCEL_PRIVATE_COLLECTION, invoiceId),
      tx.get(MESH_EXCEL_LOCK_COLLECTION, approvalLockId)
    ]);

    if (!freshPubRaw || !freshPrivRaw) {
      throw new Error(`Invoice "${invoiceId}" disappeared before finalization.`);
    }

    // Verify all per-ref locks exist before marking invoice fully posted
    for (const line of positiveLines) {
      const refLock = await tx.get(
        MESH_EXCEL_LOCK_COLLECTION,
        buildStockRefPostLockId(invoiceId, line.reference)
      );
      if (!refLock) {
        throw new Error(
          `PARTIAL_STOCK_POST_FAILURE: Missing confirmed posting lock for reference "${line.reference}".`
        );
      }
    }

    const freshPub = freshPubRaw as unknown as MeshExcelInvoicePublic;
    const freshPriv = freshPrivRaw as unknown as MeshExcelInvoicePrivate;
    const nowDone = new Date().toISOString();

    // Idempotent guard: if another concurrent session already finalized this invoice, return cleanly without duplicate history entries
    if (existingFinalLock || freshPub.stockPosted === true || freshPriv.stockPostingStatus === "posted") {
      return {
        invoiceId,
        publicInvoice: freshPub,
        privateInvoice: freshPriv,
        stockOperationIds: freshPriv.stockOperationIds || finalOpIds,
        postedReferences: (freshPriv.postedReferences || finalRecords).map((r) => ({
          reference: r.reference,
          addedQty: r.addedQty,
          stock1Before: r.stock1Before,
          stock1After: r.stock1After
        })),
        approvedTotalQuantity: freshPriv.approvedTotalQuantity ?? approvedTotalQuantity
      };
    }

    tx.set(MESH_EXCEL_LOCK_COLLECTION, approvalLockId, {
      id: approvalLockId,
      lockType: "stock_approval",
      invoiceId,
      invoiceNumber: freshPub.invoiceNumber,
      fileFingerprint: freshPub.fileFingerprint,
      approvedBy: freshPriv.approvedBy || actingUser.fullName,
      approvedById: freshPriv.approvedById || actingUser.id,
      approvedAt: nowDone,
      approvedTotalQuantity,
      stockOperationIds: finalOpIds
    });

    const prevDecisions = Array.isArray(freshPub.decisionHistory) ? freshPub.decisionHistory : [];
    const recoveryDecision: MeshExcelManagerDecisionRecord | null = isRecovery
      ? {
          action: "partial_recovery",
          decidedBy: actingUser.fullName,
          decidedById: actingUser.id,
          decidedAt: nowDone,
          attemptNumber: freshPub.latestAttemptNumber,
          comment: `Recovered partial posting: ${finalPostedCodes.length} reference(s), +${approvedTotalQuantity} PCS confirmed in Stock 1.`,
          approvedTotalQuantity
        }
      : null;

    const updatedPublic: MeshExcelInvoicePublic = {
      ...freshPub,
      status: "stock_posted",
      stockPosted: true,
      stockPostedAt: nowDone,
      stockPostingId: approvalLockId,
      stockPostingError: null,
      postedReferenceCodes: finalPostedCodes,
      approvedBy: freshPriv.approvedBy || actingUser.fullName,
      approvedById: freshPriv.approvedById || actingUser.id,
      approvedAt: freshPriv.approvedAt || nowDone,
      updatedAt: nowDone,
      decisionHistory: recoveryDecision ? [...prevDecisions, recoveryDecision] : prevDecisions
    };

    assertPublicInvoiceIsBlind(updatedPublic);
    tx.set(MESH_EXCEL_PUBLIC_COLLECTION, invoiceId, updatedPublic);

    const updatedPrivate: MeshExcelInvoicePrivate = {
      ...freshPriv,
      stockPostingStatus: "posted",
      stockPostedAt: nowDone,
      stockPostingId: approvalLockId,
      stockPostingError: null,
      stockOperationIds: finalOpIds,
      postedReferences: finalRecords,
      approvedTotalQuantity
    };

    tx.set(MESH_EXCEL_PRIVATE_COLLECTION, invoiceId, updatedPrivate);

    return {
      invoiceId,
      publicInvoice: updatedPublic,
      privateInvoice: updatedPrivate,
      stockOperationIds: finalOpIds,
      postedReferences: finalRecords.map((r) => ({
        reference: r.reference,
        addedQty: r.addedQty,
        stock1Before: r.stock1Before,
        stock1After: r.stock1After
      })),
      approvedTotalQuantity
    };
  });
}

/**
 * OPERATOR FINAL VALIDATION & ATOMIC IDEMPOTENT STOCK 1 POSTING:
 *
 * CRITICAL BUSINESS RULES:
 * 1. Stock is added ONLY after the Operator completes scanning, reviews the comparison,
 *    and explicitly validates the invoice.
 * 2. Quantities added to Stock 1 come STRICTLY from the ACTUALLY SCANNED quantities —
 *    NEVER from the original Excel expected quantities!
 * 3. Adds ONLY to Stock 1 (Stock 2 & Stock 3 remain 100% unchanged).
 * 4. Invalid or non-Mesh references block posting completely.
 * 5. If differences exist vs Excel, explicit acknowledgment + note are mandatory.
 * 6. Protected against double clicks, refresh, retries, concurrent requests, and partial failures.
 */
export async function validateOperatorAndPostStock1(
  params: {
    invoiceId: string;
    items: MeshExcelVerificationItem[];
    actingUser: User;
    correctionHistory?: MeshExcelScanCorrectionRecord[];
    discrepancyAcknowledged?: boolean;
    discrepancyNote?: string;
    notes?: string;
  },
  store?: MeshWorkflowStoreAdapter
): Promise<ApproveMeshExcelStockResult> {
  const isLiveStore = !store;
  const activeStore = store || createLiveFirestoreAdapter();
  const session = guardSession(params.actingUser, isLiveStore);

  if (!params.invoiceId || !params.invoiceId.trim()) {
    throw new Error("Invoice ID is required.");
  }
  if (!Array.isArray(params.items) || params.items.length === 0) {
    throw new Error("At least one scanned Mesh box is required before validating this invoice.");
  }

  // 1. Validate scan-only items, positive quantities, and duplicate unique physical box serials
  const seenBoxSerials = new Set<string>();
  const sanitizedItems: MeshExcelVerificationItem[] = params.items.map((item, idx) => {
    if (item.entryMethod !== "scan") {
      throw new Error(
        `SCAN_ONLY_VIOLATION: Item #${idx + 1} has entryMethod "${item.entryMethod || "missing"}". Physical barcode scanning is required.`
      );
    }
    const cleanRef = (item.reference || "").trim().toUpperCase();
    if (!cleanRef) {
      throw new Error(`INVALID_REFERENCE_BLOCKED: Scanned item #${idx + 1} is missing a reference code.`);
    }
    const qtyCheck = validateQuantity(item.quantity, `Scanned quantity for ${cleanRef}`);
    if (!qtyCheck.valid) throw new Error(qtyCheck.error);

    if (item.boxSerial && item.boxSerial.trim()) {
      const normSerial = item.boxSerial.trim().toUpperCase();
      if (seenBoxSerials.has(normSerial)) {
        throw new Error(
          `DUPLICATE_BARCODE_BLOCKED: Physical box serial "${normSerial}" appears more than once in this verification.`
        );
      }
      seenBoxSerials.add(normSerial);
    }

    return {
      id: item.id || `scan-${Date.now()}-${idx}`,
      reference: cleanRef,
      quantity: qtyCheck.value,
      scannedAt: item.scannedAt || new Date().toISOString(),
      description: item.description || "",
      boxBarcode: item.boxBarcode || item.rawBarcode || "",
      rawBarcode: item.rawBarcode || item.boxBarcode || "",
      boxSerial: item.boxSerial || undefined,
      entryMethod: "scan"
    };
  });

  const aggregatedByReference = aggregateVerificationItems(sanitizedItems);
  const totalScannedQuantity = sanitizedItems.reduce((sum, it) => sum + it.quantity, 0);

  if (totalScannedQuantity <= 0) {
    throw new Error("Total scanned quantity must be greater than zero.");
  }

  // Client-side mutex against simultaneous clicks in the same session
  if (inFlightApprovalLocks.has(params.invoiceId)) {
    throw new Error(
      "DUPLICATE_APPROVAL_BLOCKED: Validation & Stock 1 posting is already in progress for this invoice."
    );
  }
  inFlightApprovalLocks.add(params.invoiceId);

  const approvalLockId = buildStockApprovalLockId(params.invoiceId);

  try {
    // Phase 1: Atomic validation, lock acquisition & immutable verification attempt save
    await activeStore.runTransaction(async (tx) => {
      const [publicRaw, privateRaw, existingApprovalLock] = await Promise.all([
        tx.get(MESH_EXCEL_PUBLIC_COLLECTION, params.invoiceId),
        tx.get(MESH_EXCEL_PRIVATE_COLLECTION, params.invoiceId),
        tx.get(MESH_EXCEL_LOCK_COLLECTION, approvalLockId)
      ]);

      if (!publicRaw) {
        throw new Error(`Pending invoice "${params.invoiceId}" not found.`);
      }
      if (!privateRaw) {
        throw new Error(`Expected Excel invoice lines for "${params.invoiceId}" not found.`);
      }

      const existingPublic = publicRaw as unknown as MeshExcelInvoicePublic;
      const existingPrivate = privateRaw as unknown as MeshExcelInvoicePrivate;

      // Hard idempotency & concurrency guards
      if (
        existingApprovalLock ||
        existingPublic.stockPosted === true ||
        existingPublic.status === "stock_posted" ||
        existingPublic.status === "approved" ||
        existingPublic.status === "stock_posting" ||
        existingPublic.status === "operator_approved" ||
        existingPrivate.stockPostingStatus === "posted" ||
        existingPrivate.stockPostingStatus === "posting"
      ) {
        throw new Error(
          `DUPLICATE_APPROVAL_BLOCKED: Invoice "${existingPublic.invoiceNumber}" is already validated, posting, or posted to Stock 1.`
        );
      }

      if (existingPublic.status === "needs_review" || existingPrivate.stockPostingStatus === "partial_failure") {
        throw new Error(
          `PARTIAL_RECOVERY_REQUIRED: Invoice "${existingPublic.invoiceNumber}" has a partial posting state. Use Safe Recovery instead of re-validating.`
        );
      }

      if (existingPublic.status === "rejected") {
        throw new Error(
          `APPROVAL_BLOCKED: Invoice "${existingPublic.invoiceNumber}" was rejected and cannot be validated.`
        );
      }

      // Validate EVERY scanned reference exists in master `references` AND is Mesh (block unknown/non-Mesh!)
      const scannedRefsCatalog: Reference[] = [];
      for (const agg of aggregatedByReference) {
        const refSnap = await tx.get("references", agg.reference);
        if (!refSnap) {
          throw new Error(
            `UNKNOWN_REFERENCE_BLOCKED: Scanned reference "${agg.reference}" does not exist in master catalog. Remove or resolve invalid references before posting.`
          );
        }
        const refData = refSnap as unknown as Reference;
        if (!isMeshOrSoftMaterialType(refData.materialType)) {
          throw new Error(
            `NON_MESH_REFERENCE_BLOCKED: Scanned reference "${agg.reference}" (${refData.materialType}) is not a Mesh/Soft reference and cannot be posted to Stock 1.`
          );
        }
        scannedRefsCatalog.push(refData);
      }

      // Compute authoritative comparison against immutable Excel expectedLines
      const comparison = computeMeshExcelComparison(
        existingPrivate.expectedLines,
        sanitizedItems,
        scannedRefsCatalog
      );

      if (!comparison.isExactMatch) {
        if (!params.discrepancyAcknowledged) {
          throw new Error(
            "DISCREPANCY_ACKNOWLEDGMENT_REQUIRED: Differences exist between Excel expected quantities and scanned quantities. Operator must explicitly review and acknowledge the differences before validating."
          );
        }
        if (!(params.discrepancyNote || params.notes || "").trim()) {
          throw new Error(
            "DISCREPANCY_NOTE_REQUIRED: Please enter a brief explanation note acknowledging the scanned differences before validating."
          );
        }
      }

      // CRITICAL BUSINESS RULE: Approved quantities MUST come strictly from ACTUALLY SCANNED quantities!
      const approvedLines: MeshExcelApprovedLine[] = comparison.rows.map((row) => ({
        reference: row.reference,
        description: row.description,
        expectedQty: row.expectedQty,
        verifiedQty: row.verifiedQty,
        approvedQty: row.verifiedQty, // STRICTLY actual scanned qty, NEVER Excel expected qty!
        resolutionSource:
          row.status === "match"
            ? "exact_match"
            : row.verifiedQty === 0
            ? "excluded"
            : "scanned",
        note: params.discrepancyNote?.trim() || undefined
      }));

      const now = new Date().toISOString();
      const prevAttempts = Array.isArray(existingPublic.verificationAttempts)
        ? existingPublic.verificationAttempts
        : [];
      const nextAttemptNumber = prevAttempts.length + 1;
      const cleanNote = (params.discrepancyNote || params.notes || "").trim() || undefined;

      const newAttempt: MeshExcelVerificationAttempt = {
        attemptNumber: nextAttemptNumber,
        operatorName: session.fullName,
        operatorId: session.id,
        submittedAt: now,
        items: sanitizedItems,
        aggregatedByReference,
        totalBoxes: sanitizedItems.length,
        totalQuantity: totalScannedQuantity,
        notes: cleanNote,
        discrepancyAcknowledged: !comparison.isExactMatch ? true : undefined,
        discrepancyNote: !comparison.isExactMatch ? cleanNote : undefined,
        correctionHistory:
          params.correctionHistory && params.correctionHistory.length > 0
            ? [...params.correctionHistory]
            : undefined,
        comparisonSnapshot: comparison
      };

      const opDecision: MeshExcelManagerDecisionRecord = {
        action: "operator_approved",
        decidedBy: session.fullName,
        decidedById: session.id,
        decidedAt: now,
        attemptNumber: nextAttemptNumber,
        comment: cleanNote || (comparison.isExactMatch ? "Exact match verified by physical barcode scan." : undefined),
        approvedTotalQuantity: totalScannedQuantity
      };

      const prevDecisions = Array.isArray(existingPublic.decisionHistory)
        ? existingPublic.decisionHistory
        : [];

      const updatedPublic: MeshExcelInvoicePublic = {
        ...existingPublic,
        status: "stock_posting",
        stockPosted: false,
        stockPostingId: approvalLockId,
        stockPostingError: null,
        approvedBy: session.fullName,
        approvedById: session.id,
        approvedAt: now,
        updatedAt: now,
        latestAttemptNumber: nextAttemptNumber,
        latestVerification: newAttempt,
        verificationAttempts: [...prevAttempts, newAttempt],
        managerDecision: opDecision,
        decisionHistory: [...prevDecisions, opDecision]
      };

      assertPublicInvoiceIsBlind(updatedPublic);
      tx.set(MESH_EXCEL_PUBLIC_COLLECTION, params.invoiceId, updatedPublic);

      // Update private doc posting progress ONLY — expectedLines & expectedTotalQuantity remain 100% IMMUTABLE!
      const updatedPrivate: MeshExcelInvoicePrivate = {
        ...existingPrivate,
        stockPostingStatus: "posting",
        stockPostingId: approvalLockId,
        stockPostingError: null,
        approvedLines,
        approvedTotalQuantity: totalScannedQuantity,
        approvedBy: session.fullName,
        approvedById: session.id,
        approvedAt: now,
        approvedAttemptNumber: nextAttemptNumber,
        approvalComment: cleanNote
      };

      tx.set(MESH_EXCEL_PRIVATE_COLLECTION, params.invoiceId, updatedPrivate);
    });

    // Phase 2 & 3: Per-reference atomic idempotent Stock 1 posting + finalization lock
    return await executeIdempotentPerRefStock1Posting({
      invoiceId: params.invoiceId,
      actingUser: session,
      isRecovery: false,
      store: activeStore
    });
  } catch (err: any) {
    if (isLiveStore && String(err?.message || "").includes("DUPLICATE_APPROVAL_BLOCKED")) {
      await logProtectionIncident({
        eventType: "DUPLICATE_OPERATION_BLOCKED",
        attemptedOperation: "MESH_EXCEL_OPERATOR_VALIDATE_POST_STOCK1",
        reason: err.message,
        operator: session.fullName,
        source: "MeshExcelWorkflowService"
      });
    }
    throw err;
  } finally {
    inFlightApprovalLocks.delete(params.invoiceId);
  }
}

/**
 * SAFE PARTIAL POSTING RECOVERY:
 * Resumes an invoice whose multi-reference Stock 1 posting was interrupted (`needs_review` / `partial_failure`).
 * Checks each reference's create-only lock (`stock_ref__<invoiceId>__<ref>`), skips any reference already posted,
 * posts ONLY the unposted remaining references, and finalizes to `stock_posted` with `stockPosted: true`.
 */
export async function recoverPartialMeshExcelStockPosting(
  params: {
    invoiceId: string;
    actingUser: User;
  },
  store?: MeshWorkflowStoreAdapter
): Promise<ApproveMeshExcelStockResult> {
  const isLiveStore = !store;
  const activeStore = store || createLiveFirestoreAdapter();
  const session = guardSession(params.actingUser, isLiveStore);

  if (!params.invoiceId || !params.invoiceId.trim()) {
    throw new Error("Invoice ID is required for recovery.");
  }

  if (inFlightApprovalLocks.has(params.invoiceId)) {
    throw new Error("Recovery is already in progress for this invoice.");
  }
  inFlightApprovalLocks.add(params.invoiceId);

  try {
    const [pubRaw, privRaw, finalLock] = await Promise.all([
      activeStore.getDoc(MESH_EXCEL_PUBLIC_COLLECTION, params.invoiceId),
      activeStore.getDoc(MESH_EXCEL_PRIVATE_COLLECTION, params.invoiceId),
      activeStore.getDoc(MESH_EXCEL_LOCK_COLLECTION, buildStockApprovalLockId(params.invoiceId))
    ]);

    if (!pubRaw || !privRaw) {
      throw new Error(`Invoice "${params.invoiceId}" not found.`);
    }

    const pub = pubRaw as unknown as MeshExcelInvoicePublic;
    const priv = privRaw as unknown as MeshExcelInvoicePrivate;

    if (finalLock || pub.stockPosted === true || pub.status === "stock_posted" || priv.stockPostingStatus === "posted") {
      throw new Error(
        `DUPLICATE_APPROVAL_BLOCKED: Invoice "${pub.invoiceNumber}" is already fully posted to Stock 1.`
      );
    }

    if (
      priv.stockPostingStatus !== "partial_failure" &&
      priv.stockPostingStatus !== "posting" &&
      pub.status !== "needs_review" &&
      pub.status !== "stock_posting"
    ) {
      throw new Error(
        `RECOVERY_NOT_APPLICABLE: Invoice "${pub.invoiceNumber}" is in status "${pub.status}" and does not require partial posting recovery.`
      );
    }

    return await executeIdempotentPerRefStock1Posting({
      invoiceId: params.invoiceId,
      actingUser: session,
      isRecovery: true,
      store: activeStore
    });
  } finally {
    inFlightApprovalLocks.delete(params.invoiceId);
  }
}

/**
 * STEP 4 (Manager — Final Approval & Atomic Single-Execution Stock 1 Posting):
 *
 * CRITICAL BUSINESS & INTEGRITY GUARANTEES:
 * - Requires Manager/Admin role.
 * - Requires `status === "operator_submitted"` and `stockPosted === false`.
 * - Requires explicit Manager-approved final quantities for every comparison line (never guesses on discrepancies!).
 * - Acquires a dedicated create-only atomic lock (`mesh_excel_post_locks/stock_post__<invoiceId>`)
 *   inside the SAME Firestore transaction as ALL Stock 1 updates and `transactions` audit records.
 * - Increments ONLY Stock 1 (`references/{ref}.stock1`) and updates `currentStock`.
 *   NEVER modifies Stock 2 or Stock 3!
 * - Prevents duplicate stock posting under repeated clicks, browser refresh, retries,
 *   concurrent Manager approvals, or reopening an approved invoice.
 * - All-or-nothing atomic commit: if any write fails, Firestore rolls back completely so partial
 *   stock movements never occur.
 */
export async function approveAndPostMeshExcelInvoice(
  params: {
    invoiceId: string;
    approvedLines?: MeshExcelApprovedLine[];
    actingUser: User;
    attemptNumber?: number;
    comment?: string;
  },
  store?: MeshWorkflowStoreAdapter
): Promise<ApproveMeshExcelStockResult> {
  const isLiveStore = !store;
  const activeStore = store || createLiveFirestoreAdapter();
  const session = guardSession(params.actingUser, isLiveStore);
  guardManagerOrAdmin("MESH_EXCEL_APPROVE_AND_POST_STOCK1", session.role, session.fullName, isLiveStore);

  if (!params.invoiceId || !params.invoiceId.trim()) {
    throw new Error("Invoice ID is required.");
  }

  const hasExplicitApprovedLines = Array.isArray(params.approvedLines) && params.approvedLines.length > 0;
  if (params.approvedLines !== undefined && !hasExplicitApprovedLines) {
    throw new Error("Explicit Manager-approved reference quantities are required before posting to Stock 1.");
  }

  const validateApprovedLines = (rawLines: MeshExcelApprovedLine[]): {
    sanitized: MeshExcelApprovedLine[];
    seenRefs: Set<string>;
  } => {
    const seenRefs = new Set<string>();
    const sanitized: MeshExcelApprovedLine[] = rawLines.map((line) => {
      const cleanRef = (line.reference || "").trim().toUpperCase();
      if (!cleanRef) throw new Error("Approved line is missing a reference code.");
      if (seenRefs.has(cleanRef)) {
        throw new Error(`Duplicate reference "${cleanRef}" in approved lines payload.`);
      }
      seenRefs.add(cleanRef);

      const qty = Number(line.approvedQty);
      if (!Number.isInteger(qty) || qty < 0 || qty > 1000000) {
        throw new Error(
          `Invalid approved quantity (${line.approvedQty}) for reference ${cleanRef}. Must be a whole number >= 0.`
        );
      }
      const hasDiff = line.expectedQty !== line.verifiedQty;
      if (hasDiff && line.resolutionSource === "exact_match") {
        throw new Error(
          `DISCREPANCY_UNRESOLVED: Reference ${cleanRef} has a discrepancy (Excel: ${line.expectedQty} vs Scanned: ${line.verifiedQty}). Manager must explicitly choose Excel, Scanned, Custom, or Excluded.`
        );
      }

      return {
        reference: cleanRef,
        description: line.description || "",
        expectedQty: Number(line.expectedQty) || 0,
        verifiedQty: Number(line.verifiedQty) || 0,
        approvedQty: qty,
        resolutionSource: line.resolutionSource,
        note: line.note?.trim() || undefined
      };
    });
    return { sanitized, seenRefs };
  };

  const preValidated = hasExplicitApprovedLines ? validateApprovedLines(params.approvedLines!) : null;

  // Client-side mutex against simultaneous clicks
  if (inFlightApprovalLocks.has(params.invoiceId)) {
    throw new Error("Approval & Stock 1 posting is already in progress for this invoice. Duplicate click blocked.");
  }
  inFlightApprovalLocks.add(params.invoiceId);

  const approvalLockId = buildStockApprovalLockId(params.invoiceId);

  try {
    const result = await activeStore.runTransaction(async (tx) => {
      const now = new Date().toISOString();

      // A. Read public doc, private doc, and atomic stock approval lock FIRST
      const [publicRaw, privateRaw, existingApprovalLock] = await Promise.all([
        tx.get(MESH_EXCEL_PUBLIC_COLLECTION, params.invoiceId),
        tx.get(MESH_EXCEL_PRIVATE_COLLECTION, params.invoiceId),
        tx.get(MESH_EXCEL_LOCK_COLLECTION, approvalLockId)
      ]);

      if (!publicRaw) {
        throw new Error(`Invoice "${params.invoiceId}" not found.`);
      }
      if (!privateRaw) {
        throw new Error(`Private expected invoice record for "${params.invoiceId}" not found.`);
      }

      const existingPublic = publicRaw as unknown as MeshExcelInvoicePublic;
      const existingPrivate = privateRaw as unknown as MeshExcelInvoicePrivate;

      // Hard idempotency & status checks
      if (
        existingApprovalLock ||
        existingPublic.stockPosted === true ||
        existingPublic.status === "approved" ||
        existingPrivate.stockPostingStatus === "posted"
      ) {
        throw new Error(
          `DUPLICATE_APPROVAL_BLOCKED: Invoice "${existingPublic.invoiceNumber}" was already approved and posted to Stock 1.`
        );
      }

      if (existingPublic.status !== "operator_submitted") {
        throw new Error(
          `APPROVAL_BLOCKED: Invoice "${existingPublic.invoiceNumber}" is currently "${existingPublic.status}". Operator physical scan submission is required before Manager approval.`
        );
      }

      const targetAttemptNumber = params.attemptNumber ?? existingPublic.latestAttemptNumber;
      const activeAttempt =
        (existingPublic.verificationAttempts || []).find((a) => a.attemptNumber === targetAttemptNumber) ||
        existingPublic.latestVerification;

      if (!activeAttempt) {
        throw new Error(
          `APPROVAL_BLOCKED: No operator scan attempt found on invoice "${existingPublic.invoiceNumber}".`
        );
      }

      // Verify that all comparison references (expected + scanned) are accounted for in approvedLines.
      // If approvedLines was omitted, derive final quantities from saved Manager pending corrections
      // (`adjustedReferenceTotals`) with fallback to Operator's scanned quantities.
      const comparison = computeMeshExcelComparison(existingPrivate.expectedLines, activeAttempt);
      let sanitizedApprovedLines: MeshExcelApprovedLine[];
      let seenRefs: Set<string>;
      if (preValidated) {
        sanitizedApprovedLines = preValidated.sanitized;
        seenRefs = preValidated.seenRefs;
      } else {
        const savedAdjusted = existingPublic.adjustedReferenceTotals || {};
        const derivedLines: MeshExcelApprovedLine[] = comparison.rows.map((compRow) => {
          const code = compRow.reference.trim().toUpperCase();
          const hasManagerEdit = typeof savedAdjusted[code] === "number";
          const approvedQty = hasManagerEdit ? savedAdjusted[code] : compRow.verifiedQty;
          const resolutionSource: MeshExcelApprovedLine["resolutionSource"] = hasManagerEdit
            ? "custom"
            : compRow.expectedQty === compRow.verifiedQty
            ? "exact_match"
            : "scanned";
          return {
            reference: code,
            description: compRow.description || "",
            expectedQty: compRow.expectedQty,
            verifiedQty: compRow.verifiedQty,
            approvedQty,
            resolutionSource
          };
        });
        const validated = validateApprovedLines(derivedLines);
        sanitizedApprovedLines = validated.sanitized;
        seenRefs = validated.seenRefs;
      }

      for (const compRow of comparison.rows) {
        if (!seenRefs.has(compRow.reference)) {
          throw new Error(
            `INCOMPLETE_RESOLUTION: Reference "${compRow.reference}" is missing from Manager's approved resolution list.`
          );
        }
      }
      const hasAnyDiscrepancy = !comparison.isExactMatch || Boolean(existingPublic.modifiedAfterScanning);
      if (hasAnyDiscrepancy && !(params.comment || "").trim()) {
        throw new Error(
          "DISCREPANCY_NOTE_REQUIRED: This invoice has differences between Excel and Operator scan. Please enter a short Manager resolution note before approving."
        );
      }

      // B. Read all authoritative Mesh references that will receive Stock 1 > 0
      const positiveLines = sanitizedApprovedLines.filter((l) => l.approvedQty > 0);
      const refSnapshots: {
        line: MeshExcelApprovedLine;
        stock1Before: number;
        stock1After: number;
        stock2: number;
        stock3: number;
      }[] = [];

      for (const line of positiveLines) {
        const refSnap = await tx.get("references", line.reference);
        if (!refSnap) {
          throw new Error(
            `UNKNOWN_REFERENCE_BLOCKED: Reference "${line.reference}" does not exist in master catalog and cannot enter Stock 1.`
          );
        }
        const refData = refSnap as unknown as Reference;
        if (!isMeshOrSoftMaterialType(refData.materialType)) {
          throw new Error(
            `NON_MESH_REFERENCE_BLOCKED: Reference "${line.reference}" (${refData.materialType}) is not a Mesh/Soft reference and cannot enter Stock 1.`
          );
        }
        const stock1Before = typeof refData.stock1 === "number" ? refData.stock1 : 0;
        const stock2 = typeof refData.stock2 === "number" ? refData.stock2 : 0;
        const stock3 = typeof refData.stock3 === "number" ? refData.stock3 : 0;
        refSnapshots.push({
          line,
          stock1Before,
          stock1After: stock1Before + line.approvedQty,
          stock2,
          stock3
        });
      }

      // C. Write Stock 1 updates ONLY + deterministic audit transactions
      const stockOperationIds: string[] = [];
      const postedReferences: {
        reference: string;
        addedQty: number;
        stock1Before: number;
        stock1After: number;
      }[] = [];

      for (const rec of refSnapshots) {
        const newTotal = rec.stock1After + rec.stock2 + rec.stock3;
        tx.set(
          "references",
          rec.line.reference,
          {
            stock1: rec.stock1After,
            currentStock: newTotal,
            lastUpdate: now
          },
          { merge: true }
        );

        const txId = `trans-mxl-appr-${params.invoiceId}-${rec.line.reference}`
          .replace(/[^a-zA-Z0-9_\-:.]/g, "_")
          .slice(0, 120);
        stockOperationIds.push(txId);

        const txRecord: InventoryTransaction = {
          id: txId,
          reference: rec.line.reference,
          movementType: "STOCK 1 IN",
          stock: "Stock 1",
          quantity: rec.line.approvedQty,
          expectedQty: rec.line.expectedQty,
          actualQty: rec.line.approvedQty,
          difference: rec.line.approvedQty - rec.line.expectedQty,
          stock1Before: rec.stock1Before,
          stock1After: rec.stock1After,
          stock2Before: rec.stock2,
          stock2After: rec.stock2,
          stock3Before: rec.stock3,
          stock3After: rec.stock3,
          operatorName: session.fullName,
          timestamp: now,
          invoiceNumber: existingPublic.invoiceNumber,
          destinationStock: "Stock 1",
          notes: `Manager Approved Mesh Excel Invoice ${existingPublic.invoiceNumber} [${existingPublic.invoiceDate}] (Scanned by ${activeAttempt.operatorName}, Attempt #${activeAttempt.attemptNumber}; Resolution: ${rec.line.resolutionSource}). Added +${rec.line.approvedQty} PCS to Stock 1.${params.comment?.trim() ? ` Note: ${params.comment.trim()}` : ""}`
        };

        tx.set("transactions", txId, txRecord);

        postedReferences.push({
          reference: rec.line.reference,
          addedQty: rec.line.approvedQty,
          stock1Before: rec.stock1Before,
          stock1After: rec.stock1After
        });
      }

      const approvedTotalQuantity = sanitizedApprovedLines.reduce((sum, l) => sum + l.approvedQty, 0);

      // D. Write create-only immutable Stock Approval Lock
      tx.set(MESH_EXCEL_LOCK_COLLECTION, approvalLockId, {
        id: approvalLockId,
        lockType: "stock_approval",
        invoiceId: params.invoiceId,
        invoiceNumber: existingPublic.invoiceNumber,
        fileFingerprint: existingPublic.fileFingerprint,
        approvedBy: session.fullName,
        approvedById: session.id,
        approvedAt: now,
        approvedTotalQuantity,
        stockOperationIds
      });

      // E. Update BLIND public invoice -> MANAGER_APPROVED & STOCK_POSTED (still ZERO expected data!)
      const decisionRecord: MeshExcelManagerDecisionRecord = {
        action: "approved",
        decidedBy: session.fullName,
        decidedById: session.id,
        decidedAt: now,
        attemptNumber: activeAttempt.attemptNumber,
        comment: params.comment?.trim() || undefined,
        approvedTotalQuantity
      };

      const prevDecisions = Array.isArray(existingPublic.decisionHistory) ? existingPublic.decisionHistory : [];
      const updatedPublic: MeshExcelInvoicePublic = {
        ...existingPublic,
        status: "approved",
        stockPosted: true,
        stockPostedAt: now,
        approvedBy: session.fullName,
        approvedById: session.id,
        approvedAt: now,
        updatedAt: now,
        managerDecision: decisionRecord,
        decisionHistory: [...prevDecisions, decisionRecord]
      };

      assertPublicInvoiceIsBlind(updatedPublic);
      tx.set(MESH_EXCEL_PUBLIC_COLLECTION, params.invoiceId, updatedPublic);

      // F. Update PRIVATE invoice posting fields ONLY (expectedLines/expectedTotalQuantity remain strictly unchanged!)
      const updatedPrivate: MeshExcelInvoicePrivate = {
        ...existingPrivate,
        stockPostingStatus: "posted",
        stockPostedAt: now,
        stockOperationIds,
        approvedLines: sanitizedApprovedLines,
        approvedTotalQuantity,
        approvedBy: session.fullName,
        approvedById: session.id,
        approvedAt: now,
        approvedAttemptNumber: activeAttempt.attemptNumber,
        approvalComment: params.comment?.trim() || undefined
      };

      tx.set(MESH_EXCEL_PRIVATE_COLLECTION, params.invoiceId, updatedPrivate);

      return {
        invoiceId: params.invoiceId,
        publicInvoice: updatedPublic,
        privateInvoice: updatedPrivate,
        stockOperationIds,
        postedReferences,
        approvedTotalQuantity
      };
    });

    return result;
  } catch (err: any) {
    if (isLiveStore && String(err?.message || "").includes("DUPLICATE_APPROVAL_BLOCKED")) {
      await logProtectionIncident({
        eventType: "DUPLICATE_OPERATION_BLOCKED",
        attemptedOperation: "MESH_EXCEL_APPROVE_AND_POST_STOCK1",
        reason: err.message,
        operator: session.fullName,
        source: "MeshExcelWorkflowService"
      });
    }
    throw err;
  } finally {
    inFlightApprovalLocks.delete(params.invoiceId);
  }
}

/**
 * STEP 4B (Manager — Return for Blind Recount OR Reject with Reason — ZERO STOCK CHANGE):
 * CRITICAL SAFETY INVARIANTS:
 * - Requires Manager/Admin role.
 * - NEVER modifies Stock 1, Stock 2, or Stock 3!
 * - NEVER writes to `references`, `transactions`, or `mesh_excel_invoices_private`!
 * - Cannot modify an invoice that has already been approved and stock-posted.
 * - Preserves all previous Operator verification attempts in immutable `verificationAttempts` history.
 */
export async function reviewMeshExcelVerification(
  params: {
    invoiceId: string;
    action: "recount_requested" | "rejected";
    actingUser: User;
    comment?: string;
    reason?: string;
  },
  store?: MeshWorkflowStoreAdapter
): Promise<MeshExcelInvoicePublic> {
  const isLiveStore = !store;
  const activeStore = store || createLiveFirestoreAdapter();
  const session = guardSession(params.actingUser, isLiveStore);
  guardManagerOrAdmin(`MESH_EXCEL_REVIEW_${params.action.toUpperCase()}`, session.role, session.fullName, isLiveStore);

  if (params.action === "rejected" && !(params.reason || params.comment || "").trim()) {
    throw new Error("A rejection reason is required when rejecting an invoice verification.");
  }
  if (params.action === "recount_requested" && !(params.reason || params.comment || "").trim()) {
    throw new Error("Please enter a short recount instruction (without revealing expected quantities) when returning for recount.");
  }

  return activeStore.runTransaction(async (tx) => {
    const existingRaw = await tx.get(MESH_EXCEL_PUBLIC_COLLECTION, params.invoiceId);
    if (!existingRaw) {
      throw new Error(`Excel verification invoice "${params.invoiceId}" was not found.`);
    }

    const existing = existingRaw as unknown as MeshExcelInvoicePublic;
    if (
      existing.stockPosted === true ||
      existing.status === "approved" ||
      existing.status === "stock_posted" ||
      existing.status === "stock_posting"
    ) {
      throw new Error(
        `ACTION_BLOCKED: Invoice "${existing.invoiceNumber}" is already validated/posted to Stock 1. It cannot be reopened or rejected.`
      );
    }

    const now = new Date().toISOString();

    const decisionRecord: MeshExcelManagerDecisionRecord = {
      action: params.action,
      decidedBy: session.fullName,
      decidedById: session.id,
      decidedAt: now,
      attemptNumber: existing.latestAttemptNumber || undefined,
      comment: params.comment?.trim() || undefined,
      reason: params.reason?.trim() || undefined
    };

    const prevDecisions = Array.isArray(existing.decisionHistory) ? existing.decisionHistory : [];

    const updatedPublic: MeshExcelInvoicePublic = {
      ...existing,
      status: params.action,
      updatedAt: now,
      recountCount:
        params.action === "recount_requested"
          ? (existing.recountCount || 0) + 1
          : existing.recountCount || 0,
      recountReason:
        params.action === "recount_requested"
          ? (params.reason || params.comment || "").trim()
          : existing.recountReason,
      managerDecision: decisionRecord,
      decisionHistory: [...prevDecisions, decisionRecord]
    };

    assertPublicInvoiceIsBlind(updatedPublic);
    tx.set(MESH_EXCEL_PUBLIC_COLLECTION, params.invoiceId, updatedPublic);

    return updatedPublic;
  });
}

export interface EditPostedMeshExcelRefResult {
  publicInvoice: MeshExcelInvoicePublic;
  adjustment: MeshExcelPostScanAdjustment;
  stock1Before: number;
  stock1After: number;
}

export interface EditPendingMeshExcelRefResult {
  publicInvoice: MeshExcelInvoicePublic;
  adjustment: MeshExcelPostScanAdjustment;
}

/**
 * MANAGER PENDING POST-SCAN INVOICE EDIT (ZERO STOCK IMPACT):
 * Allows a Manager/Supervisor to correct an Operator's scanned quantities on an invoice that is
 * still pending Manager approval (`status === "operator_submitted"`, `stockPosted === false`).
 *
 * - Preserves original operator scans (`verificationAttempts`, `latestVerification`) and immutable Excel lines.
 * - Flags the invoice as `modifiedAfterScanning: true` ("Modified After Scanning").
 * - Does NOT post any stock before Manager approval.
 * - Prevents duplicate/retried edits via deterministic `requestId` lock + in-flight mutex.
 */
export async function editPendingMeshExcelReferenceQuantity(
  params: {
    invoiceId: string;
    reference: string;
    newQuantity: number;
    reason: string;
    actingUser: User;
    requestId?: string;
  },
  store?: MeshWorkflowStoreAdapter
): Promise<EditPendingMeshExcelRefResult> {
  const isLiveStore = !store;
  const activeStore = store || createLiveFirestoreAdapter();
  const session = guardSession(params.actingUser, isLiveStore);
  guardManagerOrAdmin("MESH_EXCEL_PENDING_POST_SCAN_EDIT", session.role, session.fullName, isLiveStore);

  if (!params.invoiceId || !params.invoiceId.trim()) {
    throw new Error("Invoice ID is required.");
  }

  const refCode = (params.reference || "").trim().toUpperCase();
  if (!refCode) {
    throw new Error("Mesh reference code is required.");
  }

  if (
    typeof params.newQuantity !== "number" ||
    !Number.isInteger(params.newQuantity) ||
    params.newQuantity < 0 ||
    params.newQuantity > 1000000
  ) {
    throw new Error("New quantity must be a valid whole number (0 or greater).");
  }

  const cleanReason = (params.reason || "").trim();
  if (!cleanReason) {
    throw new Error("A reason is required to modify an invoice after operator scanning.");
  }

  const lockKey = params.invoiceId.trim();
  if (inFlightPostScanEditLocks.has(lockKey)) {
    throw new Error("CONCURRENT_EDIT_BLOCKED: Another modification is already in progress for this invoice.");
  }
  inFlightPostScanEditLocks.add(lockKey);

  const cleanRequestId = (params.requestId || "").trim();
  const editLockId = cleanRequestId ? buildPostScanEditLockId(params.invoiceId, cleanRequestId) : null;

  try {
    return await activeStore.runTransaction(async (tx) => {
      const [pubRaw, existingEditLock, refRaw] = await Promise.all([
        tx.get(MESH_EXCEL_PUBLIC_COLLECTION, params.invoiceId),
        editLockId ? tx.get(MESH_EXCEL_LOCK_COLLECTION, editLockId) : Promise.resolve(null),
        tx.get("references", refCode)
      ]);

      if (!pubRaw) {
        throw new Error(`Mesh Excel invoice "${params.invoiceId}" not found.`);
      }
      if (existingEditLock) {
        throw new Error(
          `DUPLICATE_EDIT_BLOCKED: Edit request "${cleanRequestId}" was already applied to this invoice.`
        );
      }

      const existingPublic = pubRaw as MeshExcelInvoicePublic;
      if (existingPublic.status === "rejected" || (existingPublic.status as string) === "cancelled") {
        throw new Error(
          `EDIT_BLOCKED: Cannot modify a ${String(existingPublic.status).toUpperCase()} invoice ("${existingPublic.invoiceNumber}").`
        );
      }
      if (existingPublic.stockPosted || existingPublic.status === "stock_posted" || existingPublic.status === "approved") {
        throw new Error(
          `EDIT_BLOCKED: Invoice "${existingPublic.invoiceNumber}" is already posted to Stock 1. Use posted invoice correction.`
        );
      }
      if (existingPublic.status !== "operator_submitted" || !existingPublic.latestVerification) {
        throw new Error(
          `EDIT_BLOCKED: Invoice "${existingPublic.invoiceNumber}" must be scanned and submitted by an Operator before Manager post-scan correction.`
        );
      }

      if (!refRaw) {
        throw new Error(`Reference "${refCode}" not found in master stock catalog.`);
      }
      const existingRef = refRaw as Reference;
      if (!isMeshOrSoftMaterialType(existingRef.materialType)) {
        throw new Error(
          `NON_MESH_BLOCKED: Reference "${refCode}" is not a Mesh/Soft reference and cannot be edited from Mesh invoices.`
        );
      }

      const existingAdjustedMap: Record<string, number> = {
        ...(existingPublic.adjustedReferenceTotals || {})
      };

      const aggLine = (existingPublic.latestVerification.aggregatedByReference || []).find(
        (a) => a.reference.trim().toUpperCase() === refCode
      );
      const originalScannedQty = aggLine
        ? Number(aggLine.quantity) || 0
        : (existingPublic.latestVerification.items || [])
            .filter((it) => it.reference.trim().toUpperCase() === refCode)
            .reduce((sum, it) => sum + (Number(it.quantity) || 0), 0);

      const currentEffectiveQty =
        typeof existingAdjustedMap[refCode] === "number"
          ? existingAdjustedMap[refCode]
          : originalScannedQty;

      const delta = params.newQuantity - currentEffectiveQty;
      if (delta === 0) {
        throw new Error(`No change: "${refCode}" is already set to ${currentEffectiveQty.toLocaleString()} PCS.`);
      }

      const now = new Date().toISOString();
      const adjId = cleanRequestId
        ? `adj-pending-${cleanRequestId}`.replace(/[^a-zA-Z0-9_\-:.]/g, "_").slice(0, 100)
        : `adj-pending-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

      const currentStock1 = Number(existingRef.stock1) || 0;
      const adjustmentRecord: MeshExcelPostScanAdjustment = {
        id: adjId,
        requestId: cleanRequestId || undefined,
        invoiceStatusAtEdit: "pending",
        reference: refCode,
        originalScannedQty,
        oldQty: currentEffectiveQty,
        newQty: params.newQuantity,
        delta,
        stock1Before: currentStock1,
        stock1After: currentStock1, // ZERO stock change while pending approval
        transactionId: "PENDING_APPROVAL",
        modifiedBy: session.fullName,
        modifiedById: session.id,
        modifiedAt: now,
        reason: cleanReason
      };

      const nextAdjustedMap: Record<string, number> = {
        ...existingAdjustedMap,
        [refCode]: params.newQuantity
      };

      const prevAdjustments = Array.isArray(existingPublic.postScanAdjustments)
        ? existingPublic.postScanAdjustments
        : [];
      const prevDecisions = Array.isArray(existingPublic.decisionHistory)
        ? existingPublic.decisionHistory
        : [];

      const decisionEntry: MeshExcelManagerDecisionRecord = {
        action: "manager_post_scan_edit",
        decidedBy: session.fullName,
        decidedById: session.id,
        decidedAt: now,
        reason: cleanReason,
        comment: `Modified After Scanning (Pending Approval — 0 Stock Impact): ${refCode} ${currentEffectiveQty} -> ${params.newQuantity} PCS`
      };

      const updatedPublic: MeshExcelInvoicePublic = {
        ...existingPublic,
        modifiedAfterScanning: true,
        modifiedAfterScanningAt: now,
        modifiedAfterScanningBy: session.fullName,
        adjustedReferenceTotals: nextAdjustedMap,
        postScanAdjustments: [...prevAdjustments, adjustmentRecord],
        decisionHistory: [...prevDecisions, decisionEntry],
        updatedAt: now
      };

      if (editLockId) {
        tx.set(MESH_EXCEL_LOCK_COLLECTION, editLockId, {
          id: editLockId,
          lockType: "post_scan_edit",
          invoiceId: params.invoiceId,
          reference: refCode,
          requestId: cleanRequestId,
          modifiedBy: session.fullName,
          modifiedAt: now
        });
      }

      assertPublicInvoiceIsBlind(updatedPublic);
      tx.set(MESH_EXCEL_PUBLIC_COLLECTION, params.invoiceId, updatedPublic);

      return {
        publicInvoice: updatedPublic,
        adjustment: adjustmentRecord
      };
    });
  } finally {
    inFlightPostScanEditLocks.delete(lockKey);
  }
}

/**
 * MANAGER POST-SCAN INVOICE EDIT (ATOMIC STOCK 1 RECONCILIATION):
 * Allows a Manager/Supervisor to correct an Operator's scanning mistake on an already stock-posted
 * Mesh Excel invoice. Atomically adjusts ONLY Stock 1 for the target reference by the exact delta
 * (`newQuantity - currentEffectiveQty`), blocks negative stock, enforces `requestId` idempotency,
 * writes an immutable audit entry in `transactions`, and flags the invoice as
 * `modifiedAfterScanning: true` ("Modified After Scanning").
 *
 * Original Excel lines (`mesh_excel_invoices_private`) and historical `verificationAttempts` remain
 * 100% immutable. Stock 2, Stock 3, and Bezel collections are NEVER modified.
 */
export async function editPostedMeshExcelReferenceQuantity(
  params: {
    invoiceId: string;
    reference: string;
    newQuantity: number;
    reason: string;
    actingUser: User;
    requestId?: string;
  },
  store?: MeshWorkflowStoreAdapter
): Promise<EditPostedMeshExcelRefResult> {
  const isLiveStore = !store;
  const activeStore = store || createLiveFirestoreAdapter();
  const session = guardSession(params.actingUser, isLiveStore);
  guardManagerOrAdmin("MESH_EXCEL_POST_SCAN_EDIT", session.role, session.fullName, isLiveStore);

  if (!params.invoiceId || !params.invoiceId.trim()) {
    throw new Error("Invoice ID is required.");
  }

  const refCode = (params.reference || "").trim().toUpperCase();
  if (!refCode) {
    throw new Error("Mesh reference code is required.");
  }

  if (
    typeof params.newQuantity !== "number" ||
    !Number.isInteger(params.newQuantity) ||
    params.newQuantity < 0 ||
    params.newQuantity > 1000000
  ) {
    throw new Error("New quantity must be a valid whole number (0 or greater).");
  }

  const cleanReason = (params.reason || "").trim();
  if (!cleanReason) {
    throw new Error("A reason is required to modify an invoice after operator scanning.");
  }

  const lockKey = params.invoiceId.trim();
  if (inFlightPostScanEditLocks.has(lockKey)) {
    throw new Error("CONCURRENT_EDIT_BLOCKED: Another modification is already in progress for this invoice.");
  }
  inFlightPostScanEditLocks.add(lockKey);

  const cleanRequestId = (params.requestId || "").trim();
  const editLockId = cleanRequestId ? buildPostScanEditLockId(params.invoiceId, cleanRequestId) : null;

  try {
    return await activeStore.runTransaction(async (tx) => {
      // 1. ALL READS FIRST
      const [pubRaw, privRaw, refRaw, existingEditLock] = await Promise.all([
        tx.get(MESH_EXCEL_PUBLIC_COLLECTION, params.invoiceId),
        tx.get(MESH_EXCEL_PRIVATE_COLLECTION, params.invoiceId),
        tx.get("references", refCode),
        editLockId ? tx.get(MESH_EXCEL_LOCK_COLLECTION, editLockId) : Promise.resolve(null)
      ]);

      if (!pubRaw) {
        throw new Error(`Mesh Excel invoice "${params.invoiceId}" not found.`);
      }
      if (existingEditLock) {
        throw new Error(
          `DUPLICATE_EDIT_BLOCKED: Adjustment request "${cleanRequestId}" was already applied to this invoice.`
        );
      }

      const existingPublic = pubRaw as MeshExcelInvoicePublic;

      if (existingPublic.status === "rejected" || (existingPublic.status as string) === "cancelled") {
        throw new Error(
          `EDIT_BLOCKED: Cannot modify a ${String(existingPublic.status).toUpperCase()} invoice ("${existingPublic.invoiceNumber}").`
        );
      }

      if (
        !existingPublic.stockPosted ||
        (existingPublic.status !== "stock_posted" && existingPublic.status !== "approved")
      ) {
        throw new Error(
          `EDIT_BLOCKED: Invoice "${existingPublic.invoiceNumber}" has not been posted to Stock 1 yet. Only posted invoices can be edited here.`
        );
      }

      const existingPrivate = (privRaw || null) as MeshExcelInvoicePrivate | null;

      if (!refRaw) {
        throw new Error(`Reference "${refCode}" not found in master stock catalog.`);
      }
      const existingRef = refRaw as Reference;
      if (!isMeshOrSoftMaterialType(existingRef.materialType)) {
        throw new Error(
          `NON_MESH_BLOCKED: Reference "${refCode}" is not a Mesh/Soft reference and cannot be edited from Mesh invoices.`
        );
      }

      // 2. COMPUTE ORIGINAL SCANNED & CURRENT EFFECTIVE QUANTITY POSTED FOR THIS REFERENCE
      const origAggLine = (existingPublic.latestVerification?.aggregatedByReference || []).find(
        (a) => a.reference.trim().toUpperCase() === refCode
      );
      const originalScannedQty = origAggLine
        ? Number(origAggLine.quantity) || 0
        : (existingPublic.latestVerification?.items || [])
            .filter((it) => it.reference.trim().toUpperCase() === refCode)
            .reduce((sum, it) => sum + (Number(it.quantity) || 0), 0);

      const existingAdjustedMap: Record<string, number> = {
        ...(existingPublic.adjustedReferenceTotals || {})
      };

      let currentEffectiveQty: number;
      if (typeof existingAdjustedMap[refCode] === "number") {
        currentEffectiveQty = existingAdjustedMap[refCode];
      } else {
        const postedRec = (existingPrivate?.postedReferences || []).find(
          (r) => r.reference.trim().toUpperCase() === refCode
        );
        if (postedRec) {
          currentEffectiveQty = Number(postedRec.addedQty) || 0;
        } else {
          const approvedRec = (existingPrivate?.approvedLines || []).find(
            (l) => l.reference.trim().toUpperCase() === refCode
          );
          if (approvedRec) {
            currentEffectiveQty = Number(approvedRec.approvedQty) || 0;
          } else {
            currentEffectiveQty = originalScannedQty;
          }
        }
      }

      const delta = params.newQuantity - currentEffectiveQty;
      if (delta === 0) {
        throw new Error(`No change: "${refCode}" is already set to ${currentEffectiveQty.toLocaleString()} PCS.`);
      }

      // 3. NEGATIVE STOCK PROTECTION (Stock 1 ONLY)
      const stock1Before = Number(existingRef.stock1) || 0;
      const stock2 = Number(existingRef.stock2) || 0;
      const stock3 = Number(existingRef.stock3) || 0;
      const stock1After = stock1Before + delta;

      if (stock1After < 0) {
        throw new Error(
          `NEGATIVE_STOCK_BLOCKED: Cannot reduce "${refCode}" by ${Math.abs(delta).toLocaleString()} PCS because current Stock 1 is only ${stock1Before.toLocaleString()} PCS.`
        );
      }

      const now = new Date().toISOString();
      const txId = cleanRequestId
        ? `tx-mxl-edit-${cleanRequestId}-${refCode}`.replace(/[^a-zA-Z0-9_\-:.]/g, "_").slice(0, 120)
        : `tx-mxl-edit-${Date.now()}-${refCode}-${Math.random().toString(36).slice(2, 6)}`;
      const adjId = cleanRequestId
        ? `adj-${cleanRequestId}`.replace(/[^a-zA-Z0-9_\-:.]/g, "_").slice(0, 100)
        : `adj-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

      // 4. ATOMIC WRITES
      // 4a. Update Stock 1 ONLY (Stock 2 & Stock 3 untouched)
      tx.set(
        "references",
        refCode,
        {
          stock1: stock1After,
          currentStock: stock1After + stock2 + stock3,
          lastUpdate: now
        },
        { merge: true }
      );

      // 4b. Append immutable Stock 1 adjustment transaction
      const txRecord: InventoryTransaction = {
        id: txId,
        reference: refCode,
        movementType: delta > 0 ? "STOCK 1 IN" : "STOCK 1 OUT",
        stock: "Stock 1",
        destinationStock: "Stock 1",
        quantity: Math.abs(delta),
        actualQty: Math.abs(delta),
        difference: delta,
        operatorName: session.fullName,
        timestamp: now,
        invoiceNumber: existingPublic.invoiceNumber,
        operationType: "MANAGER_POST_SCAN_EDIT",
        stock1Before,
        stock1After,
        stock2Before: stock2,
        stock2After: stock2,
        stock3Before: stock3,
        stock3After: stock3,
        status: "edited",
        notes: `Modified After Scanning (Invoice ${existingPublic.invoiceNumber}): ${refCode} adjusted from ${currentEffectiveQty} to ${params.newQuantity} PCS (${delta > 0 ? `+${delta}` : delta} PCS on Stock 1). Reason: ${cleanReason}`
      };
      tx.set("transactions", txId, txRecord);

      // 4c. Write deterministic idempotency lock when requestId is supplied
      if (editLockId) {
        tx.set(MESH_EXCEL_LOCK_COLLECTION, editLockId, {
          id: editLockId,
          lockType: "post_scan_edit",
          invoiceId: params.invoiceId,
          reference: refCode,
          requestId: cleanRequestId,
          transactionId: txId,
          modifiedBy: session.fullName,
          modifiedAt: now
        });
      }

      // 4d. Update mesh_excel_invoices public document
      const adjustmentRecord: MeshExcelPostScanAdjustment = {
        id: adjId,
        requestId: cleanRequestId || undefined,
        invoiceStatusAtEdit: existingPublic.status === "approved" ? "approved" : "stock_posted",
        reference: refCode,
        originalScannedQty,
        previousApprovedQty: currentEffectiveQty,
        oldQty: currentEffectiveQty,
        newQty: params.newQuantity,
        delta,
        stock1Before,
        stock1After,
        transactionId: txId,
        modifiedBy: session.fullName,
        modifiedById: session.id,
        modifiedAt: now,
        reason: cleanReason
      };

      const nextAdjustedMap: Record<string, number> = {
        ...existingAdjustedMap,
        [refCode]: params.newQuantity
      };

      const prevAdjustments = Array.isArray(existingPublic.postScanAdjustments)
        ? existingPublic.postScanAdjustments
        : [];
      const prevDecisions = Array.isArray(existingPublic.decisionHistory)
        ? existingPublic.decisionHistory
        : [];

      const decisionEntry: MeshExcelManagerDecisionRecord = {
        action: "manager_post_scan_edit",
        decidedBy: session.fullName,
        decidedById: session.id,
        decidedAt: now,
        reason: cleanReason,
        comment: `Modified After Scanning: ${refCode} ${currentEffectiveQty} -> ${params.newQuantity} PCS (${delta > 0 ? `+${delta}` : delta} PCS)`
      };

      const updatedPublic: MeshExcelInvoicePublic = {
        ...existingPublic,
        modifiedAfterScanning: true,
        modifiedAfterScanningAt: now,
        modifiedAfterScanningBy: session.fullName,
        adjustedReferenceTotals: nextAdjustedMap,
        postScanAdjustments: [...prevAdjustments, adjustmentRecord],
        decisionHistory: [...prevDecisions, decisionEntry],
        updatedAt: now
      };

      assertPublicInvoiceIsBlind(updatedPublic);
      tx.set(MESH_EXCEL_PUBLIC_COLLECTION, params.invoiceId, updatedPublic);

      return {
        publicInvoice: updatedPublic,
        adjustment: adjustmentRecord,
        stock1Before,
        stock1After
      };
    });
  } finally {
    inFlightPostScanEditLocks.delete(lockKey);
  }
}

export interface DeleteMeshExcelInvoiceResult {
  invoiceId: string;
  invoiceNumber: string;
  deletedLockCount: number;
}

const VALID_FIRESTORE_DOC_ID_RE = /^[a-zA-Z0-9_.:-]{1,128}$/;

/**
 * MANAGER / ADMIN ONLY — Delete a Mesh Excel Invoice WITHOUT Affecting Any Stock:
 *
 * CRITICAL GUARANTEES:
 * 1. Strictly Manager/Supervisor/Admin only (`guardManagerOrAdmin` + Firestore rules).
 * 2. ZERO STOCK IMPACT: NEVER reads or writes `references` — Stock 1, Stock 2, Stock 3, and
 *    `currentStock` remain 100% untouched (safe for removing trial invoices after physical inventory).
 * 3. Atomically removes:
 *    - `mesh_excel_invoices/{invoiceId}`
 *    - `mesh_excel_invoices_private/{invoiceId}`
 *    - All deduplication and idempotency locks owned by this invoice in `mesh_excel_post_locks`
 *      (`inv__`, `invnum__`, `fp__`, `stock_post__`, `stock_ref__`, `edit_req__`) so the same
 *      invoice number or Excel file can be cleanly re-imported later if needed.
 * 4. Historical `transactions` remain untouched to preserve immutable ledger rules.
 */
export async function deleteMeshExcelInvoiceWithoutStockImpact(
  params: {
    invoiceId: string;
    actingUser: User;
  },
  store?: MeshWorkflowStoreAdapter
): Promise<DeleteMeshExcelInvoiceResult> {
  const isLiveStore = !store;
  const activeStore = store || createLiveFirestoreAdapter();
  const session = guardSession(params.actingUser, isLiveStore);
  guardManagerOrAdmin("MESH_EXCEL_DELETE_NO_STOCK_IMPACT", session.role, session.fullName, isLiveStore);

  const cleanInvoiceId = (params.invoiceId || "").trim();
  if (!cleanInvoiceId || !VALID_FIRESTORE_DOC_ID_RE.test(cleanInvoiceId)) {
    throw new Error("A valid Mesh Excel invoice ID is required for deletion.");
  }

  if (inFlightDeleteLocks.has(cleanInvoiceId)) {
    throw new Error("Deletion is already in progress for this invoice.");
  }
  inFlightDeleteLocks.add(cleanInvoiceId);

  try {
    return await activeStore.runTransaction(async (tx) => {
      if (!tx.delete) {
        throw new Error("Transaction store adapter does not support document deletion.");
      }

      // 1. Read public & private invoice docs first (Firestore requires all reads before writes)
      const [pubRaw, privRaw] = await Promise.all([
        tx.get(MESH_EXCEL_PUBLIC_COLLECTION, cleanInvoiceId),
        tx.get(MESH_EXCEL_PRIVATE_COLLECTION, cleanInvoiceId)
      ]);

      if (!pubRaw && !privRaw) {
        throw new Error("Mesh Excel invoice record was not found or has already been deleted.");
      }

      const pub = pubRaw as unknown as MeshExcelInvoicePublic | null;
      const priv = privRaw as unknown as MeshExcelInvoicePrivate | null;

      const invoiceNumber = String(pub?.invoiceNumber || priv?.invoiceNumber || "").trim();
      const supplier = String(pub?.supplier || priv?.supplier || "").trim();
      const fileFingerprint = String(pub?.fileFingerprint || priv?.fileFingerprint || "").trim();

      // 2. Read shared import locks so we ONLY delete locks actually owned by this invoiceId
      const sharedLockIds = new Set<string>();
      if (invoiceNumber) {
        const invSupId = buildInvoiceSupplierLockId(supplier, invoiceNumber);
        const invNumId = buildInvoiceNumberOnlyLockId(invoiceNumber);
        if (VALID_FIRESTORE_DOC_ID_RE.test(invSupId)) sharedLockIds.add(invSupId);
        if (VALID_FIRESTORE_DOC_ID_RE.test(invNumId)) sharedLockIds.add(invNumId);
      }
      if (fileFingerprint) {
        const fpId = buildFileFingerprintLockId(fileFingerprint);
        if (VALID_FIRESTORE_DOC_ID_RE.test(fpId)) sharedLockIds.add(fpId);
      }

      const sharedLockList = Array.from(sharedLockIds);
      const sharedLockDocs = await Promise.all(
        sharedLockList.map((lockId) => tx.get(MESH_EXCEL_LOCK_COLLECTION, lockId))
      );

      // 3. Collect all lock IDs owned strictly by this invoice
      const lockIdsToDelete = new Set<string>();

      sharedLockList.forEach((lockId, idx) => {
        const lockDoc = sharedLockDocs[idx];
        if (lockDoc && (!lockDoc.invoiceId || lockDoc.invoiceId === cleanInvoiceId)) {
          lockIdsToDelete.add(lockId);
        }
      });

      const approvalLockId = buildStockApprovalLockId(cleanInvoiceId);
      if (VALID_FIRESTORE_DOC_ID_RE.test(approvalLockId)) {
        lockIdsToDelete.add(approvalLockId);
      }
      if (
        pub?.stockPostingId &&
        pub.stockPostingId.includes(cleanInvoiceId) &&
        VALID_FIRESTORE_DOC_ID_RE.test(pub.stockPostingId)
      ) {
        lockIdsToDelete.add(pub.stockPostingId);
      }

      // Collect every reference code mentioned on public or private doc to clear per-ref locks
      const refCodes = new Set<string>();
      const addRef = (code?: string | null) => {
        const clean = String(code || "").trim().toUpperCase();
        if (clean) refCodes.add(clean);
      };

      (pub?.postedReferenceCodes || []).forEach(addRef);
      Object.keys(pub?.adjustedReferenceTotals || {}).forEach(addRef);
      (pub?.latestVerification?.aggregatedByReference || []).forEach((a) => addRef(a.reference));
      (pub?.latestVerification?.items || []).forEach((it) => addRef(it.reference));
      (pub?.verificationAttempts || []).forEach((att) => {
        (att.aggregatedByReference || []).forEach((a) => addRef(a.reference));
        (att.items || []).forEach((it) => addRef(it.reference));
      });
      (priv?.expectedLines || []).forEach((l) => addRef(l.reference));
      (priv?.approvedLines || []).forEach((l) => addRef(l.reference));
      (priv?.postedReferences || []).forEach((p) => addRef(p.reference));

      refCodes.forEach((refCode) => {
        const refLockId = buildStockRefPostLockId(cleanInvoiceId, refCode);
        if (VALID_FIRESTORE_DOC_ID_RE.test(refLockId)) {
          lockIdsToDelete.add(refLockId);
        }
      });

      // Collect any Manager post-scan edit idempotency locks
      (pub?.postScanAdjustments || []).forEach((adj) => {
        if (adj?.requestId) {
          const editLockId = buildPostScanEditLockId(cleanInvoiceId, adj.requestId);
          if (VALID_FIRESTORE_DOC_ID_RE.test(editLockId)) {
            lockIdsToDelete.add(editLockId);
          }
        }
      });

      // 4. Atomic deletes (ZERO reads/writes to `references` — stock is 100% untouched)
      if (pubRaw) {
        tx.delete(MESH_EXCEL_PUBLIC_COLLECTION, cleanInvoiceId);
      }
      if (privRaw) {
        tx.delete(MESH_EXCEL_PRIVATE_COLLECTION, cleanInvoiceId);
      }
      lockIdsToDelete.forEach((lockId) => {
        tx.delete(MESH_EXCEL_LOCK_COLLECTION, lockId);
      });

      return {
        invoiceId: cleanInvoiceId,
        invoiceNumber: invoiceNumber || cleanInvoiceId,
        deletedLockCount: lockIdsToDelete.size
      };
    });
  } finally {
    inFlightDeleteLocks.delete(cleanInvoiceId);
  }
}

/**
 * MANAGER / ADMIN ONLY — Persists the first time a Manager opens an Excel verification report
 * so the report list visually distinguishes unread ("View") vs opened ("Checked") invoices
 * across sessions and devices without touching stock or immutable invoice fields.
 */
export async function markMeshExcelReportCheckedByManager(params: {
  invoiceId: string;
  actingUser: User;
}): Promise<{ managerCheckedAt: string; managerCheckedBy: string } | null> {
  if (!params.actingUser || (params.actingUser.role !== "admin" && params.actingUser.role !== "supervisor")) {
    return null;
  }

  const cleanInvoiceId = (params.invoiceId || "").trim();
  if (!cleanInvoiceId || !VALID_FIRESTORE_DOC_ID_RE.test(cleanInvoiceId)) {
    return null;
  }

  const now = new Date().toISOString();
  const checkedBy = (params.actingUser.fullName || params.actingUser.username || "Manager").trim();

  await updateDoc(doc(db, MESH_EXCEL_PUBLIC_COLLECTION, cleanInvoiceId), {
    managerCheckedAt: now,
    managerCheckedBy: checkedBy
  });

  return { managerCheckedAt: now, managerCheckedBy: checkedBy };
}

/**
 * Real-time subscription to Operator-safe blind metadata collection (`mesh_excel_invoices`).
 * Safe for both Operators and Managers because it NEVER touches `mesh_excel_invoices_private`.
 */
export function subscribeToMeshExcelInvoices(
  onUpdate: (invoices: MeshExcelInvoicePublic[]) => void,
  onError?: (err: any) => void
): () => void {
  return onSnapshot(
    collection(db, MESH_EXCEL_PUBLIC_COLLECTION),
    (snapshot) => {
      const list: MeshExcelInvoicePublic[] = [];
      snapshot.forEach((docSnap) => {
        list.push({
          id: docSnap.id,
          ...normalizeDocTimestamps(docSnap.data())
        } as MeshExcelInvoicePublic);
      });
      list.sort((a, b) => compareTimestampsDesc(a.createdAt, b.createdAt));
      onUpdate(list);
    },
    (err) => {
      if (onError) onError(err);
    }
  );
}
