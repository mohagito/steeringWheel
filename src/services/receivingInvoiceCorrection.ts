import {
  Reference,
  ReceivingInvoice,
  ScannedInvoiceBox,
  InventoryTransaction,
  InvoiceModificationChange,
  InvoiceModificationRecord,
  User
} from "../types";

export interface ReceivingInvoiceTx {
  get(collectionName: string, docId: string): Promise<Record<string, any> | null>;
  set(
    collectionName: string,
    docId: string,
    data: Record<string, any>,
    options?: { merge?: boolean }
  ): void;
}

export interface ReceivingInvoiceStoreAdapter {
  runTransaction<T>(fn: (tx: ReceivingInvoiceTx) => Promise<T>): Promise<T>;
}

export interface EditReceivingInvoiceParams {
  invoiceId: string;
  updatedInvoiceNumber: string;
  updatedNotes?: string;
  updatedItems: ScannedInvoiceBox[];
  reason: string;
  actingUser: Pick<User, "id" | "fullName" | "role">;
  editRequestId: string;
}

export interface EditReceivingInvoiceResult {
  invoice: ReceivingInvoice;
  modificationRecord: InvoiceModificationRecord;
  stockAdjusted: boolean;
  transactions: InventoryTransaction[];
}

export interface ApproveReceivingInvoiceResult {
  invoice: ReceivingInvoice;
  transactions: InventoryTransaction[];
  postedByRef: Record<string, { s1: number; s2: number; s3: number }>;
}

const inFlightReceivingEditLocks = new Set<string>();
const inFlightReceivingApproveLocks = new Set<string>();

function normalizeRefCode(code: string): string {
  return (code || "").trim().toUpperCase();
}

function normalizeDestStock(
  dest?: string,
  fallback?: string
): "Stock 1" | "Stock 2" | "Stock 3" {
  const val = dest || fallback || "Stock 1";
  if (val === "Stock 3") return "Stock 3";
  if (val === "Stock 2") return "Stock 2";
  return "Stock 1";
}

function assertManagerRole(user: Pick<User, "id" | "fullName" | "role">, action: string): void {
  if (!user || !user.fullName || !user.role) {
    throw new Error(`UNAUTHORIZED_ACCESS: Authenticated Manager/Supervisor session required for ${action}.`);
  }
  const role = user.role.toLowerCase();
  if (role !== "admin" && role !== "supervisor") {
    throw new Error(
      `PERMISSION_DENIED: Only Managers and Supervisors can perform "${action}".`
    );
  }
}

function cloneItems(items: ScannedInvoiceBox[]): ScannedInvoiceBox[] {
  return (items || []).map((it) => ({ ...it }));
}

function aggregateItemsByRefAndStock(
  items: ScannedInvoiceBox[],
  fallbackTarget?: "Stock 1" | "Stock 2" | "Stock 3"
): Map<string, { reference: string; destinationStock: "Stock 1" | "Stock 2" | "Stock 3"; qty: number }> {
  const map = new Map<
    string,
    { reference: string; destinationStock: "Stock 1" | "Stock 2" | "Stock 3"; qty: number }
  >();
  for (const item of items || []) {
    const reference = normalizeRefCode(item.reference);
    if (!reference) continue;
    const destinationStock = normalizeDestStock(item.destinationStock, fallbackTarget);
    const key = `${reference}::${destinationStock}`;
    const existing = map.get(key);
    const qty = Number(item.quantity) || 0;
    if (existing) {
      existing.qty += qty;
    } else {
      map.set(key, { reference, destinationStock, qty });
    }
  }
  return map;
}

/**
 * Atomic, idempotent Manager correction engine for Receiving Invoices (BOTH pending AND approved).
 *
 * - Reads the live authoritative invoice & reference stock documents INSIDE a single transaction.
 * - Preserves `originalScannedItems` immutably on first edit.
 * - Flags BOTH pending and approved edited invoices with `modifiedAfterScanning: true` ("Modified After Scanning").
 * - Pending invoices: saves corrected quantities + history with ZERO stock impact; approval later posts final quantities.
 * - Approved invoices: computes exact `(newQty - oldQty)` delta per reference/stock directly against live stored items,
 *   blocks negative stock before reductions, updates ONLY the delta atomically, and writes immutable audit transactions.
 * - Prevents duplicate / retried / concurrent edits via `inFlightReceivingEditLocks` + atomic `appliedEditRequestIds` check.
 */
export async function editReceivingInvoiceAfterScan(
  params: EditReceivingInvoiceParams,
  store: ReceivingInvoiceStoreAdapter
): Promise<EditReceivingInvoiceResult> {
  assertManagerRole(params.actingUser, "MANAGER_INVOICE_POST_SCAN_EDIT");

  const invoiceId = (params.invoiceId || "").trim();
  if (!invoiceId) {
    throw new Error("INVALID_INVOICE_ID: Invoice ID is required.");
  }

  const cleanedInvoiceNumber = (params.updatedInvoiceNumber || "").trim().toUpperCase();
  if (!cleanedInvoiceNumber) {
    throw new Error("INVALID_INVOICE_NUMBER: Invoice number is required.");
  }

  const cleanReason = (params.reason || "").trim();
  if (!cleanReason) {
    throw new Error("REASON_REQUIRED: Please enter a reason for modifying this invoice after scanning.");
  }

  const editRequestId = (params.editRequestId || "").trim();
  if (!editRequestId) {
    throw new Error("REQUEST_ID_REQUIRED: A deterministic editRequestId is required to prevent duplicate adjustments.");
  }

  if (!Array.isArray(params.updatedItems) || params.updatedItems.length === 0) {
    throw new Error("INVALID_ITEMS: Invoice must contain at least one item.");
  }

  const sanitizedItems: ScannedInvoiceBox[] = params.updatedItems.map((it, idx) => {
    const refCode = normalizeRefCode(it.reference);
    if (!refCode || !/^[A-Z0-9][A-Z0-9._\-/ ]{0,63}$/.test(refCode)) {
      throw new Error(`INVALID_REFERENCE: Box #${idx + 1} has an invalid reference code.`);
    }
    const qty = Number(it.quantity);
    if (!Number.isFinite(qty) || !Number.isInteger(qty) || qty <= 0 || qty > 1_000_000) {
      throw new Error(
        `INVALID_QUANTITY: Box #${idx + 1} (${refCode}) must have a positive whole number quantity.`
      );
    }
    const expectedQty =
      typeof it.expectedQty === "number" && Number.isFinite(it.expectedQty) && it.expectedQty >= 0
        ? Math.round(it.expectedQty)
        : qty;

    return {
      ...it,
      reference: refCode,
      quantity: qty,
      expectedQty,
      difference: qty - expectedQty,
      destinationStock: normalizeDestStock(it.destinationStock)
    };
  });

  if (inFlightReceivingEditLocks.has(invoiceId)) {
    throw new Error(
      "CONCURRENT_EDIT_BLOCKED: Another modification is already in progress for this invoice. Please wait."
    );
  }
  inFlightReceivingEditLocks.add(invoiceId);

  try {
    return await store.runTransaction(async (tx) => {
      // 1. Read LIVE authoritative invoice inside the transaction (never trust stale client snapshot)
      const existingRaw = await tx.get("invoices", invoiceId);
      if (!existingRaw) {
        throw new Error(`INVOICE_NOT_FOUND: Invoice "${invoiceId}" does not exist.`);
      }
      const existing = existingRaw as unknown as ReceivingInvoice;

      if (existing.status === "cancelled" || existing.status === "reversed") {
        throw new Error(
          `EDIT_BLOCKED: Cannot edit a ${existing.status.toUpperCase()} invoice ("${existing.invoiceNumber}").`
        );
      }

      // 2. Idempotency check: prevent duplicate submission / retry of the exact same edit request
      const appliedIds = Array.isArray(existing.appliedEditRequestIds)
        ? existing.appliedEditRequestIds
        : [];
      if (appliedIds.includes(editRequestId)) {
        throw new Error(
          `DUPLICATE_EDIT_BLOCKED: Modification request "${editRequestId}" was already applied to invoice "${existing.invoiceNumber}".`
        );
      }

      const now = new Date().toISOString();
      const newTotalQty = sanitizedItems.reduce((sum, it) => sum + it.quantity, 0);
      const previousTotalQty = (existing.items || []).reduce(
        (sum, it) => sum + (Number(it.quantity) || 0),
        0
      );

      // Freeze original operator scans immutably on first correction
      const originalScannedItems =
        existing.originalScannedItems && existing.originalScannedItems.length > 0
          ? existing.originalScannedItems
          : cloneItems(existing.items);
      const originalScannedTotalQuantity =
        typeof existing.originalScannedTotalQuantity === "number"
          ? existing.originalScannedTotalQuantity
          : previousTotalQty;

      const isApproved = existing.status === "approved";

      // Compute exact per-(reference, destinationStock) diff against LIVE stored items
      const origAgg = aggregateItemsByRefAndStock(originalScannedItems, existing.targetStock);
      const oldAgg = aggregateItemsByRefAndStock(existing.items, existing.targetStock);
      const newAgg = aggregateItemsByRefAndStock(sanitizedItems, existing.targetStock);
      const allKeys = Array.from(new Set([...oldAgg.keys(), ...newAgg.keys()])).sort();

      const changes: InvoiceModificationChange[] = [];
      const refDeltaMap = new Map<string, { d1: number; d2: number; d3: number }>();

      for (const key of allKeys) {
        const origEntry = origAgg.get(key);
        const oldEntry = oldAgg.get(key);
        const newEntry = newAgg.get(key);
        const reference = (newEntry || oldEntry)!.reference;
        const destinationStock = (newEntry || oldEntry)!.destinationStock;
        const oldQty = oldEntry?.qty ?? 0;
        const newQty = newEntry?.qty ?? 0;
        const delta = newQty - oldQty;

        if (delta !== 0) {
          changes.push({
            reference,
            destinationStock,
            originalScannedQty: origEntry?.qty ?? 0,
            ...(isApproved ? { previousApprovedQty: oldQty } : {}),
            oldQty,
            newQty,
            delta
          });
          const cur = refDeltaMap.get(reference) || { d1: 0, d2: 0, d3: 0 };
          if (destinationStock === "Stock 1") cur.d1 += delta;
          else if (destinationStock === "Stock 2") cur.d2 += delta;
          else cur.d3 += delta;
          refDeltaMap.set(reference, cur);
        }
      }

      const invoiceNumberChanged =
        (existing.invoiceNumber || "").trim().toUpperCase() !== cleanedInvoiceNumber;
      const notesChanged = (existing.notes || "").trim() !== (params.updatedNotes ?? existing.notes ?? "").trim();

      if (changes.length === 0 && !invoiceNumberChanged && !notesChanged) {
        throw new Error(
          `NO_CHANGES_DETECTED: Invoice "${existing.invoiceNumber}" already has those exact quantities and details.`
        );
      }

      const createdTransactions: InventoryTransaction[] = [];

      // 4. If ALREADY APPROVED -> Read affected references INSIDE transaction, validate non-negative stock, apply delta ONLY
      if (isApproved && refDeltaMap.size > 0) {
        const refEntries: {
          code: string;
          refDoc: Reference;
          d1: number;
          d2: number;
          d3: number;
          s1Before: number;
          s1After: number;
          s2Before: number;
          s2After: number;
          s3Before: number;
          s3After: number;
          s2NormalBefore: number;
          s2NormalAfter: number;
          s2Disassembly: number;
        }[] = [];

        // ALL READS BEFORE ANY WRITE
        for (const [code, d] of refDeltaMap.entries()) {
          const rawRef = await tx.get("references", code);
          if (!rawRef) {
            throw new Error(
              `UNKNOWN_REFERENCE_BLOCKED: Reference "${code}" does not exist in master catalog.`
            );
          }
          const refDoc = rawRef as unknown as Reference;
          const s1Before = Number(refDoc.stock1) || 0;
          const s2Before = Number(refDoc.stock2) || 0;
          const s3Before = Number(refDoc.stock3) || 0;
          const s2Disassembly = Number(refDoc.stock2Disassembly) || 0;
          const s2NormalBefore =
            typeof refDoc.stock2Normal === "number" &&
            refDoc.stock2Normal + s2Disassembly === s2Before
              ? refDoc.stock2Normal
              : s2Before - s2Disassembly;

          const s1After = s1Before + d.d1;
          const s2NormalAfter = s2NormalBefore + d.d2;
          const s2After = s2NormalAfter + s2Disassembly;
          const s3After = s3Before + d.d3;

          if (d.d1 < 0 && s1After < 0) {
            throw new Error(
              `NEGATIVE_STOCK_BLOCKED: Cannot reduce Stock 1 of "${code}" by ${Math.abs(d.d1).toLocaleString()} PCS (available Stock 1: ${s1Before.toLocaleString()} PCS).`
            );
          }
          if (d.d2 < 0 && (s2After < 0 || s2NormalAfter < 0)) {
            throw new Error(
              `NEGATIVE_STOCK_BLOCKED: Cannot reduce Stock 2 of "${code}" by ${Math.abs(d.d2).toLocaleString()} PCS (available Normal S2: ${s2NormalBefore.toLocaleString()} PCS).`
            );
          }
          if (d.d3 < 0 && s3After < 0) {
            throw new Error(
              `NEGATIVE_STOCK_BLOCKED: Cannot reduce Stock 3 of "${code}" by ${Math.abs(d.d3).toLocaleString()} PCS (available Stock 3: ${s3Before.toLocaleString()} PCS).`
            );
          }

          refEntries.push({
            code,
            refDoc,
            d1: d.d1,
            d2: d.d2,
            d3: d.d3,
            s1Before,
            s1After,
            s2Before,
            s2After,
            s3Before,
            s3After,
            s2NormalBefore,
            s2NormalAfter,
            s2Disassembly
          });
        }

        // Map before/after back into `changes` for complete audit trail
        const entryByCode = new Map(refEntries.map((e) => [e.code, e]));
        for (const ch of changes) {
          const e = entryByCode.get(ch.reference);
          if (!e) continue;
          if (ch.destinationStock === "Stock 1") {
            ch.stockBefore = e.s1Before;
            ch.stockAfter = e.s1After;
          } else if (ch.destinationStock === "Stock 2") {
            ch.stockBefore = e.s2Before;
            ch.stockAfter = e.s2After;
          } else {
            ch.stockBefore = e.s3Before;
            ch.stockAfter = e.s3After;
          }
        }

        // ATOMIC WRITES: Update references + append deterministic audit transactions
        for (const e of refEntries) {
          tx.set(
            "references",
            e.code,
            {
              stock1: e.s1After,
              stock2: e.s2After,
              stock2Normal: e.s2NormalAfter,
              stock2Disassembly: e.s2Disassembly,
              stock3: e.s3After,
              currentStock: e.s1After + e.s2After + e.s3After,
              lastUpdate: now
            },
            { merge: true }
          );

          const buckets: {
            delta: number;
            stock: "Stock 1" | "Stock 2" | "Stock 3";
            inType: string;
            outType: string;
            tag: string;
          }[] = [
            { delta: e.d1, stock: "Stock 1", inType: "STOCK 1 IN", outType: "STOCK 1 OUT", tag: "s1" },
            { delta: e.d2, stock: "Stock 2", inType: "STOCK 2 IN", outType: "STOCK 2 OUT", tag: "s2" },
            { delta: e.d3, stock: "Stock 3", inType: "STOCK 3 IN", outType: "STOCK 3 OUT", tag: "s3" }
          ];

          for (const b of buckets) {
            if (b.delta === 0) continue;
            // Deterministic transaction ID keyed by editRequestId guarantees retry safety
            const txId = `trans-invmod-${b.tag}-${editRequestId}-${e.code}`
              .replace(/[^a-zA-Z0-9_\-:.]/g, "_")
              .slice(0, 120);
            const changeInfo = changes.find(
              (c) => c.reference === e.code && c.destinationStock === b.stock
            );
            const txRec: InventoryTransaction = {
              id: txId,
              reference: e.code,
              movementType: b.delta > 0 ? b.inType : b.outType,
              stock: b.stock,
              destinationStock: b.stock,
              quantity: Math.abs(b.delta),
              actualQty: Math.abs(b.delta),
              difference: b.delta,
              operatorName: params.actingUser.fullName,
              timestamp: now,
              invoiceNumber: cleanedInvoiceNumber,
              operationType: "MANAGER_POST_SCAN_EDIT",
              stock1Before: e.s1Before,
              stock1After: e.s1After,
              stock2Before: e.s2Before,
              stock2After: e.s2After,
              stock3Before: e.s3Before,
              stock3After: e.s3After,
              status: "edited",
              notes: `Modified After Scanning (Invoice ${cleanedInvoiceNumber}): ${e.code} changed from ${changeInfo?.oldQty ?? "?"} to ${changeInfo?.newQty ?? "?"} PCS (${b.delta > 0 ? `+${b.delta}` : b.delta} PCS on ${b.stock}). Reason: ${cleanReason}`
            };
            tx.set("transactions", txId, txRec);
            createdTransactions.push(txRec);
          }
        }
      }

      // 5. Build chronological audit entry and update invoice atomically
      const modificationRecord: InvoiceModificationRecord = {
        id: `invmod-${editRequestId}`.replace(/[^a-zA-Z0-9_\-:.]/g, "_").slice(0, 100),
        requestId: editRequestId,
        modifiedAt: now,
        modifiedBy: params.actingUser.fullName,
        modifiedById: params.actingUser.id,
        reason: cleanReason,
        invoiceStatusAtEdit: isApproved ? "approved" : "pending",
        previousInvoiceNumber: existing.invoiceNumber,
        newInvoiceNumber: cleanedInvoiceNumber,
        originalScannedTotalQty: originalScannedTotalQuantity,
        ...(isApproved ? { previousApprovedTotalQty: previousTotalQty } : {}),
        previousTotalQty,
        newTotalQty,
        changes,
        transactionIds: createdTransactions.map((t) => t.id)
      };

      const prevHistory = Array.isArray(existing.modificationHistory)
        ? existing.modificationHistory
        : [];

      const updatedInvoiceDoc: ReceivingInvoice = {
        ...existing,
        invoiceNumber: cleanedInvoiceNumber,
        notes: params.updatedNotes !== undefined ? params.updatedNotes : existing.notes,
        items: sanitizedItems,
        totalBoxes: sanitizedItems.length,
        totalQuantity: newTotalQty,
        modifiedAfterScanning: true,
        modifiedAfterScanningAt: now,
        modifiedAfterScanningBy: params.actingUser.fullName,
        originalScannedItems,
        originalScannedTotalQuantity,
        previousApprovedItems: isApproved ? cloneItems(existing.items) : existing.previousApprovedItems,
        modificationHistory: [...prevHistory, modificationRecord],
        appliedEditRequestIds: [...appliedIds, editRequestId]
      };

      tx.set("invoices", invoiceId, {
        ...updatedInvoiceDoc,
        updatedAt: now,
        updatedBy: params.actingUser.fullName
      });

      return {
        invoice: updatedInvoiceDoc,
        modificationRecord,
        stockAdjusted: isApproved && createdTransactions.length > 0,
        transactions: createdTransactions
      };
    });
  } finally {
    inFlightReceivingEditLocks.delete(invoiceId);
  }
}

/**
 * Atomic approval engine for a pending Receiving Invoice.
 * Reads live `invoices/{invoiceId}` INSIDE the transaction so any prior Manager post-scan
 * corrections on the pending invoice are guaranteed to be the exact final quantities posted to stock.
 */
export async function approvePendingReceivingInvoiceAtomic(
  params: {
    invoiceId: string;
    actingUser: Pick<User, "id" | "fullName" | "role">;
  },
  store: ReceivingInvoiceStoreAdapter
): Promise<ApproveReceivingInvoiceResult> {
  assertManagerRole(params.actingUser, "INVOICE_APPROVE");

  const invoiceId = (params.invoiceId || "").trim();
  if (!invoiceId) throw new Error("Invoice ID is required.");

  if (inFlightReceivingApproveLocks.has(invoiceId)) {
    throw new Error("Approval is already in progress for this invoice.");
  }
  inFlightReceivingApproveLocks.add(invoiceId);

  try {
    return await store.runTransaction(async (tx) => {
      const existingRaw = await tx.get("invoices", invoiceId);
      if (!existingRaw) {
        throw new Error(`Receiving invoice "${invoiceId}" does not exist.`);
      }
      const existing = existingRaw as unknown as ReceivingInvoice;

      if (existing.status === "approved") {
        throw new Error(
          `DUPLICATE_APPROVAL_BLOCKED: Invoice "${existing.invoiceNumber}" has already been approved.`
        );
      }
      if (existing.status === "cancelled" || existing.status === "reversed") {
        throw new Error(
          `APPROVAL_BLOCKED: Invoice "${existing.invoiceNumber}" is ${existing.status}.`
        );
      }
      if (!existing.items || existing.items.length === 0) {
        throw new Error("Invoice contains no items to approve.");
      }

      const agg = aggregateItemsByRefAndStock(existing.items, existing.targetStock);
      const byRef = new Map<string, { s1: number; s2: number; s3: number }>();
      for (const entry of agg.values()) {
        const cur = byRef.get(entry.reference) || { s1: 0, s2: 0, s3: 0 };
        if (entry.destinationStock === "Stock 1") cur.s1 += entry.qty;
        else if (entry.destinationStock === "Stock 2") cur.s2 += entry.qty;
        else cur.s3 += entry.qty;
        byRef.set(entry.reference, cur);
      }

      // ALL READS FIRST
      const refSnapshots: {
        code: string;
        s1Before: number;
        s1After: number;
        s2Before: number;
        s2After: number;
        s2NormalAfter: number;
        s2Disassembly: number;
        s3Before: number;
        s3After: number;
        added: { s1: number; s2: number; s3: number };
      }[] = [];

      for (const [code, added] of byRef.entries()) {
        const rawRef = await tx.get("references", code);
        if (!rawRef) {
          throw new Error(`UNKNOWN_REFERENCE_BLOCKED: Reference "${code}" not found.`);
        }
        const refDoc = rawRef as unknown as Reference;
        const s1Before = Number(refDoc.stock1) || 0;
        const s2Before = Number(refDoc.stock2) || 0;
        const s3Before = Number(refDoc.stock3) || 0;
        const s2Disassembly = Number(refDoc.stock2Disassembly) || 0;
        const s2NormalBefore =
          typeof refDoc.stock2Normal === "number" &&
          refDoc.stock2Normal + s2Disassembly === s2Before
            ? refDoc.stock2Normal
            : s2Before - s2Disassembly;

        refSnapshots.push({
          code,
          s1Before,
          s1After: s1Before + added.s1,
          s2Before,
          s2After: s2Before + added.s2,
          s2NormalAfter: s2NormalBefore + added.s2,
          s2Disassembly,
          s3Before,
          s3After: s3Before + added.s3,
          added
        });
      }

      const now = new Date().toISOString();
      const createdTransactions: InventoryTransaction[] = [];
      const postedByRef: Record<string, { s1: number; s2: number; s3: number }> = {};

      for (const snap of refSnapshots) {
        postedByRef[snap.code] = snap.added;
        tx.set(
          "references",
          snap.code,
          {
            stock1: snap.s1After,
            stock2: snap.s2After,
            stock2Normal: snap.s2NormalAfter,
            stock2Disassembly: snap.s2Disassembly,
            stock3: snap.s3After,
            currentStock: snap.s1After + snap.s2After + snap.s3After,
            lastUpdate: now
          },
          { merge: true }
        );

        const buckets: { qty: number; stock: "Stock 1" | "Stock 2" | "Stock 3"; move: string; tag: string }[] = [
          { qty: snap.added.s1, stock: "Stock 1", move: "STOCK 1 IN", tag: "s1" },
          { qty: snap.added.s2, stock: "Stock 2", move: "STOCK 2 IN", tag: "s2" },
          { qty: snap.added.s3, stock: "Stock 3", move: "STOCK 3 IN", tag: "s3" }
        ];
        for (const b of buckets) {
          if (b.qty <= 0) continue;
          const txId = `trans-appr-${b.tag}-${invoiceId}-${snap.code}`
            .replace(/[^a-zA-Z0-9_\-:.]/g, "_")
            .slice(0, 120);
          const txRec: InventoryTransaction = {
            id: txId,
            reference: snap.code,
            movementType: b.move,
            stock: b.stock,
            destinationStock: b.stock,
            quantity: b.qty,
            actualQty: b.qty,
            operatorName: params.actingUser.fullName,
            timestamp: now,
            invoiceNumber: existing.invoiceNumber,
            stock1Before: snap.s1Before,
            stock1After: snap.s1After,
            stock2Before: snap.s2Before,
            stock2After: snap.s2After,
            stock3Before: snap.s3Before,
            stock3After: snap.s3After,
            notes: `Approved Invoice ${existing.invoiceNumber}${existing.modifiedAfterScanning ? " (Modified After Scanning)" : ""}: +${b.qty} PCS to ${b.stock}`
          };
          tx.set("transactions", txId, txRec);
          createdTransactions.push(txRec);
        }
      }

      const approvedInvoice: ReceivingInvoice = {
        ...existing,
        status: "approved",
        approvedAt: now,
        approvedBy: params.actingUser.fullName
      };

      tx.set("invoices", invoiceId, {
        ...approvedInvoice,
        updatedAt: now,
        updatedBy: params.actingUser.fullName
      });

      return {
        invoice: approvedInvoice,
        transactions: createdTransactions,
        postedByRef
      };
    });
  } finally {
    inFlightReceivingApproveLocks.delete(invoiceId);
  }
}
