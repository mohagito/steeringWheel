import assert from "node:assert/strict";
import {
  Reference,
  ReceivingInvoice,
  User,
  MeshExcelInvoicePublic,
  MeshExcelInvoicePrivate,
  MeshExcelVerificationAttempt
} from "../src/types";
import { cleanDocData } from "../src/services/protectionLayer";
import {
  editReceivingInvoiceAfterScan,
  approvePendingReceivingInvoiceAtomic,
  ReceivingInvoiceStoreAdapter,
  ReceivingInvoiceTx
} from "../src/services/receivingInvoiceCorrection";
import {
  MeshWorkflowStoreAdapter,
  MeshWorkflowTransaction,
  editPendingMeshExcelReferenceQuantity,
  editPostedMeshExcelReferenceQuantity,
  approveAndPostMeshExcelInvoice,
  MESH_EXCEL_PUBLIC_COLLECTION,
  MESH_EXCEL_PRIVATE_COLLECTION,
  MESH_EXCEL_LOCK_COLLECTION
} from "../src/services/meshExcelWorkflowService";
import {
  computeSingleInvoiceReport,
  computeTabCounts,
  filterInvoiceReports,
  buildMasterReportCsvContent,
  buildSingleInvoiceCsvContent
} from "../src/utils/meshVerificationReportUtils";
import { buildMeshVerificationInvoicePdf } from "../src/services/meshVerificationPdfReport";

// ============================================================================
// ISOLATED IN-MEMORY TRANSACTIONAL STORE (ZERO PRODUCTION FIRESTORE ACCESS)
// ============================================================================

class IsolatedInMemoryStore implements ReceivingInvoiceStoreAdapter, MeshWorkflowStoreAdapter {
  private collections = new Map<string, Map<string, Record<string, any>>>();
  private txChain: Promise<any> = Promise.resolve();
  private nextTxDelayMs = 0;

  seedDoc(collectionName: string, docId: string, data: Record<string, any>) {
    let col = this.collections.get(collectionName);
    if (!col) {
      col = new Map();
      this.collections.set(collectionName, col);
    }
    col.set(docId, structuredClone(data));
  }

  delayNextTransactionOnce(ms: number) {
    this.nextTxDelayMs = ms;
  }

  getSnapshot(collectionName: string, docId: string): Record<string, any> | null {
    const col = this.collections.get(collectionName);
    const val = col?.get(docId);
    return val ? structuredClone(val) : null;
  }

  listCollection(collectionName: string): Record<string, any>[] {
    const col = this.collections.get(collectionName);
    if (!col) return [];
    return Array.from(col.values()).map((v) => structuredClone(v));
  }

  async getDoc(collectionName: string, docId: string): Promise<Record<string, any> | null> {
    return this.getSnapshot(collectionName, docId);
  }

  async queryByField(collectionName: string, field: string, value: any): Promise<Record<string, any>[]> {
    return this.listCollection(collectionName).filter((d) => d[field] === value);
  }

  async runTransaction<T>(fn: (tx: ReceivingInvoiceTx & MeshWorkflowTransaction) => Promise<T>): Promise<T> {
    const delayMs = this.nextTxDelayMs;
    this.nextTxDelayMs = 0;

    const run = async () => {
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }

      const pendingWrites: {
        collectionName: string;
        docId: string;
        data: Record<string, any>;
        merge: boolean;
      }[] = [];

      const assertNoUndefinedDeep = (val: any, path: string): void => {
        if (val === undefined) {
          throw new Error(`Unsupported undefined field in transaction write at ${path}`);
        }
        if (val === null || typeof val !== "object" || val instanceof Date) return;
        if (Array.isArray(val)) {
          val.forEach((entry, idx) => assertNoUndefinedDeep(entry, `${path}[${idx}]`));
          return;
        }
        const proto = Object.getPrototypeOf(val);
        if (proto === Object.prototype || proto === null) {
          for (const [k, v] of Object.entries(val)) {
            assertNoUndefinedDeep(v, `${path}.${k}`);
          }
        }
      };

      const tx: ReceivingInvoiceTx & MeshWorkflowTransaction = {
        get: async (collectionName, docId) => this.getSnapshot(collectionName, docId),
        set: (collectionName, docId, data, options) => {
          const cleaned = cleanDocData(data);
          assertNoUndefinedDeep(cleaned, `${collectionName}/${docId}`);
          pendingWrites.push({
            collectionName,
            docId,
            data: structuredClone(cleaned),
            merge: Boolean(options?.merge)
          });
        }
      };

      const result = await fn(tx);

      // Atomic commit only if callback resolved without throwing
      for (const w of pendingWrites) {
        let col = this.collections.get(w.collectionName);
        if (!col) {
          col = new Map();
          this.collections.set(w.collectionName, col);
        }
        if (w.merge && col.has(w.docId)) {
          col.set(w.docId, { ...col.get(w.docId)!, ...w.data });
        } else {
          col.set(w.docId, w.data);
        }
      }

      return result;
    };

    const next = this.txChain.then(run, run);
    this.txChain = next.then(() => undefined, () => undefined);
    return next;
  }
}

// ============================================================================
// TEST FIXTURES
// ============================================================================

const MANAGER_USER: User = {
  id: "usr-mgr-1",
  username: "manager",
  fullName: "Soukaina Manager",
  role: "admin",
  pin: "0000"
};

const SUPERVISOR_USER: User = {
  id: "usr-sup-1",
  username: "supervisor",
  fullName: "Karim Supervisor",
  role: "supervisor",
  pin: "0000"
};

const OPERATOR_USER: User = {
  id: "usr-opr-1",
  username: "operator",
  fullName: "Shift A Operator",
  role: "operator",
  pin: "0000"
};

function makeMeshRef(code: string, stock1: number, stock2 = 50, stock3 = 20): Reference {
  return {
    id: code,
    code,
    description: `Mesh Ref ${code}`,
    materialType: "Mesh",
    stock1,
    stock2,
    stock2Normal: stock2,
    stock2Disassembly: 0,
    stock3,
    currentStock: stock1 + stock2 + stock3,
    lastUpdate: "2026-07-01T08:00:00.000Z"
  };
}

function seedPendingReceivingInvoice(store: IsolatedInMemoryStore, id = "inv-pending-1"): ReceivingInvoice {
  const inv: ReceivingInvoice = {
    id,
    invoiceNumber: "INV-2026-001",
    targetStock: "Stock 1",
    operator: OPERATOR_USER.fullName,
    createdAt: "2026-07-14T09:00:00.000Z",
    status: "pending",
    totalBoxes: 1,
    totalQuantity: 100,
    items: [
      {
        id: "box-1",
        reference: "R000B630A",
        quantity: 100,
        expectedQty: 100,
        difference: 0,
        boxBarcode: "P R000B630A Q 100",
        scannedAt: "2026-07-14T09:00:00.000Z",
        destinationStock: "Stock 1"
      }
    ]
  };
  store.seedDoc("invoices", id, inv);
  return inv;
}

function seedPendingMeshExcelInvoice(store: IsolatedInMemoryStore, id = "mxl-pending-1"): {
  pub: MeshExcelInvoicePublic;
  priv: MeshExcelInvoicePrivate;
} {
  const attempt: MeshExcelVerificationAttempt = {
    attemptNumber: 1,
    operatorName: OPERATOR_USER.fullName,
    operatorId: OPERATOR_USER.id,
    submittedAt: "2026-07-14T10:00:00.000Z",
    items: [
      {
        id: "scan-1",
        reference: "R000B630A",
        quantity: 100,
        scannedAt: "2026-07-14T10:00:00.000Z",
        description: "HOD PZ1D",
        boxBarcode: "P R000B630A Q 100",
        rawBarcode: "P R000B630A Q 100",
        entryMethod: "scan"
      }
    ],
    aggregatedByReference: [
      {
        reference: "R000B630A",
        quantity: 100,
        boxCount: 1,
        description: "HOD PZ1D"
      }
    ],
    totalBoxes: 1,
    totalQuantity: 100
  };

  const pub: MeshExcelInvoicePublic = {
    id,
    workflowType: "MESH_EXCEL_DOUBLE_VERIFICATION",
    invoiceNumber: "A905220999",
    normalizedInvoiceNumber: "A905220999",
    invoiceDate: "2026-07-14",
    supplier: "Factura Proforma",
    normalizedSupplier: "FACTURA PROFORMA",
    originalFilename: "A905220999.xlsx",
    fileFingerprint: "fp-test-999",
    status: "operator_submitted",
    confirmedBy: MANAGER_USER.fullName,
    confirmedById: MANAGER_USER.id,
    createdAt: "2026-07-14T08:00:00.000Z",
    updatedAt: "2026-07-14T10:00:00.000Z",
    stockPosted: false,
    recountCount: 0,
    latestAttemptNumber: 1,
    latestVerification: attempt,
    verificationAttempts: [attempt],
    decisionHistory: []
  };

  const priv: MeshExcelInvoicePrivate = {
    id,
    invoiceNumber: "A905220999",
    invoiceDate: "2026-07-14",
    supplier: "Factura Proforma",
    originalFilename: "A905220999.xlsx",
    fileFingerprint: "fp-test-999",
    worksheetName: "Factura",
    headerRowNumber: 1,
    expectedLines: [
      {
        reference: "R000B630A",
        description: "HOD PZ1D",
        quantity: 100,
        sourceRows: [2],
        occurrenceCount: 1
      }
    ],
    expectedMeshRefCount: 1,
    expectedTotalQuantity: 100,
    zeroQtyMeshLines: [],
    excludedNonMeshCount: 0,
    unknownOrAmbiguousRefs: [],
    invalidRowCount: 0,
    warnings: [],
    duplicateMeshRefNotices: [],
    stockOperationIds: [],
    confirmedBy: MANAGER_USER.fullName,
    confirmedById: MANAGER_USER.id,
    createdAt: "2026-07-14T08:00:00.000Z",
    stockPostingStatus: "pending"
  };

  store.seedDoc(MESH_EXCEL_PUBLIC_COLLECTION, id, pub);
  store.seedDoc(MESH_EXCEL_PRIVATE_COLLECTION, id, priv);
  return { pub, priv };
}

// ============================================================================
// TEST RUNNER
// ============================================================================

let passed = 0;
let failed = 0;

async function runTest(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err: any) {
    failed++;
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err?.stack || err?.message || err}`);
  }
}

async function main() {
  console.log("\n=== Manager Post-Scan Invoice Correction — Isolated Verification Suite ===\n");

  // --------------------------------------------------------------------------
  // SUITE A: RECEIVING INVOICES (invoices collection)
  // --------------------------------------------------------------------------

  await runTest("1. Receiving Pending Invoice: Edit 100 -> 80 posts ZERO stock, sets Modified After Scanning, preserves original scan; Approve posts ONLY 80", async () => {
    const store = new IsolatedInMemoryStore();
    store.seedDoc("references", "R000B630A", makeMeshRef("R000B630A", 200, 50, 20));
    const pending = seedPendingReceivingInvoice(store);

    const editRes = await editReceivingInvoiceAfterScan(
      {
        invoiceId: pending.id,
        updatedInvoiceNumber: pending.invoiceNumber,
        updatedItems: [{ ...pending.items[0], quantity: 80 }],
        reason: "Physical recount confirmed 80 PCS instead of 100 PCS",
        actingUser: MANAGER_USER,
        editRequestId: "req-pending-1"
      },
      store
    );

    assert.equal(editRes.stockAdjusted, false, "Pending edit MUST NOT adjust stock");
    assert.equal(editRes.transactions.length, 0, "Pending edit MUST NOT create stock transactions");
    assert.equal(editRes.invoice.status, "pending", "Invoice MUST remain pending");
    assert.equal(editRes.invoice.modifiedAfterScanning, true, "MUST flag Modified After Scanning");
    assert.equal(editRes.invoice.totalQuantity, 80);
    assert.equal(editRes.invoice.originalScannedTotalQuantity, 100, "Original scanned total preserved");
    assert.equal(editRes.invoice.originalScannedItems?.[0]?.quantity, 100, "Original scanned item preserved");
    assert.equal(editRes.invoice.modificationHistory?.length, 1);
    assert.equal(editRes.invoice.modificationHistory?.[0]?.invoiceStatusAtEdit, "pending");
    assert.equal(editRes.invoice.modificationHistory?.[0]?.modifiedBy, MANAGER_USER.fullName);
    assert.equal(editRes.invoice.modificationHistory?.[0]?.changes[0]?.oldQty, 100);
    assert.equal(editRes.invoice.modificationHistory?.[0]?.changes[0]?.newQty, 80);
    assert.equal(editRes.invoice.modificationHistory?.[0]?.changes[0]?.delta, -20);

    // Stock 1 MUST still be untouched at 200
    const refBeforeApproval = store.getSnapshot("references", "R000B630A") as Reference;
    assert.equal(refBeforeApproval.stock1, 200, "Stock 1 MUST remain 200 before approval");
    assert.equal(store.listCollection("transactions").length, 0);

    // Now Manager approves the modified pending invoice
    const approveRes = await approvePendingReceivingInvoiceAtomic(
      {
        invoiceId: pending.id,
        actingUser: MANAGER_USER
      },
      store
    );

    assert.equal(approveRes.invoice.status, "approved");
    assert.equal(approveRes.invoice.modifiedAfterScanning, true, "Modified After Scanning flag preserved after approval");
    assert.equal(approveRes.invoice.originalScannedTotalQuantity, 100, "Original scan preserved after approval");
    assert.equal(approveRes.postedByRef["R000B630A"].s1, 80, "ONLY final approved qty (80) posted to Stock 1");

    const refAfterApproval = store.getSnapshot("references", "R000B630A") as Reference;
    assert.equal(refAfterApproval.stock1, 280, "Stock 1 MUST be 200 + 80 = 280 (NOT 300)");
    assert.equal(refAfterApproval.stock2, 50, "Stock 2 untouched");
    assert.equal(refAfterApproval.stock3, 20, "Stock 3 untouched");
    assert.equal(refAfterApproval.currentStock, 350);
  });

  await runTest("2. Receiving Already Approved Invoice: Reduce 100 -> 80 removes exact -20 PCS delta from Stock 1", async () => {
    const store = new IsolatedInMemoryStore();
    store.seedDoc("references", "R000B630A", makeMeshRef("R000B630A", 200, 50, 20));
    const inv = seedPendingReceivingInvoice(store, "inv-appr-reduce");

    // Approve first -> Stock 1 becomes 300
    await approvePendingReceivingInvoiceAtomic({ invoiceId: inv.id, actingUser: MANAGER_USER }, store);
    assert.equal((store.getSnapshot("references", "R000B630A") as Reference).stock1, 300);

    // Manager edits approved invoice 100 -> 80
    const res = await editReceivingInvoiceAfterScan(
      {
        invoiceId: inv.id,
        updatedInvoiceNumber: inv.invoiceNumber,
        updatedItems: [{ ...inv.items[0], quantity: 80 }],
        reason: "20 damaged pieces removed on post-approval audit",
        actingUser: MANAGER_USER,
        editRequestId: "req-reduce-20"
      },
      store
    );

    assert.equal(res.stockAdjusted, true);
    assert.equal(res.transactions.length, 1, "Exact single delta transaction (never remove 100 + repost 80)");
    assert.equal(res.transactions[0].movementType, "STOCK 1 OUT");
    assert.equal(res.transactions[0].quantity, 20, "Delta magnitude is 20 PCS");
    assert.equal(res.transactions[0].difference, -20);
    assert.equal(res.transactions[0].stock1Before, 300);
    assert.equal(res.transactions[0].stock1After, 280);
    assert.equal(res.transactions[0].operationType, "MANAGER_POST_SCAN_EDIT");

    const refNow = store.getSnapshot("references", "R000B630A") as Reference;
    assert.equal(refNow.stock1, 280, "Stock 1 MUST be 300 - 20 = 280");
    assert.equal(refNow.stock2, 50);
    assert.equal(refNow.stock3, 20);
    assert.equal(refNow.currentStock, 350);

    assert.equal(res.invoice.modifiedAfterScanning, true);
    assert.equal(res.invoice.originalScannedTotalQuantity, 100);
    assert.equal(res.invoice.previousApprovedItems?.[0]?.quantity, 100);
    assert.equal(res.invoice.modificationHistory?.length, 1);
    assert.equal(res.invoice.modificationHistory?.[0]?.changes[0]?.stockBefore, 300);
    assert.equal(res.invoice.modificationHistory?.[0]?.changes[0]?.stockAfter, 280);
  });

  await runTest("3. Receiving Already Approved Invoice: Increase 100 -> 120 adds exact +20 PCS delta to Stock 1", async () => {
    const store = new IsolatedInMemoryStore();
    store.seedDoc("references", "R000B630A", makeMeshRef("R000B630A", 200, 50, 20));
    const inv = seedPendingReceivingInvoice(store, "inv-appr-increase");

    await approvePendingReceivingInvoiceAtomic({ invoiceId: inv.id, actingUser: MANAGER_USER }, store);
    assert.equal((store.getSnapshot("references", "R000B630A") as Reference).stock1, 300);

    const res = await editReceivingInvoiceAfterScan(
      {
        invoiceId: inv.id,
        updatedInvoiceNumber: inv.invoiceNumber,
        updatedItems: [{ ...inv.items[0], quantity: 120 }],
        reason: "Extra unlabelled box of 20 PCS verified on pallet",
        actingUser: SUPERVISOR_USER,
        editRequestId: "req-increase-20"
      },
      store
    );

    assert.equal(res.stockAdjusted, true);
    assert.equal(res.transactions.length, 1);
    assert.equal(res.transactions[0].movementType, "STOCK 1 IN");
    assert.equal(res.transactions[0].quantity, 20);
    assert.equal(res.transactions[0].difference, 20);
    assert.equal(res.transactions[0].stock1Before, 300);
    assert.equal(res.transactions[0].stock1After, 320);

    const refNow = store.getSnapshot("references", "R000B630A") as Reference;
    assert.equal(refNow.stock1, 320, "Stock 1 MUST be 300 + 20 = 320");
    assert.equal(res.invoice.modifiedAfterScanning, true);
    assert.equal(res.invoice.modifiedAfterScanningBy, SUPERVISOR_USER.fullName);
    assert.equal(res.invoice.originalScannedTotalQuantity, 100);
  });

  await runTest("4. Receiving Duplicate Submission Protection: Submitting exact same edit twice blocks second attempt with ZERO double adjustment", async () => {
    const store = new IsolatedInMemoryStore();
    store.seedDoc("references", "R000B630A", makeMeshRef("R000B630A", 200));
    const inv = seedPendingReceivingInvoice(store, "inv-dup-edit");
    await approvePendingReceivingInvoiceAtomic({ invoiceId: inv.id, actingUser: MANAGER_USER }, store);

    const editPayload = {
      invoiceId: inv.id,
      updatedInvoiceNumber: inv.invoiceNumber,
      updatedItems: [{ ...inv.items[0], quantity: 80 }],
      reason: "Duplicate retry safety check",
      actingUser: MANAGER_USER,
      editRequestId: "req-idempotent-abc"
    };

    // First submission succeeds: Stock 1 300 -> 280
    await editReceivingInvoiceAfterScan(editPayload, store);
    assert.equal((store.getSnapshot("references", "R000B630A") as Reference).stock1, 280);

    // Exact retry with same editRequestId MUST throw DUPLICATE_EDIT_BLOCKED
    await assert.rejects(
      () => editReceivingInvoiceAfterScan(editPayload, store),
      /DUPLICATE_EDIT_BLOCKED/
    );
    assert.equal((store.getSnapshot("references", "R000B630A") as Reference).stock1, 280, "Stock 1 unchanged after duplicate retry");

    // Re-submitting identical quantities with a brand new requestId MUST throw NO_CHANGES_DETECTED
    await assert.rejects(
      () =>
        editReceivingInvoiceAfterScan(
          { ...editPayload, editRequestId: "req-idempotent-def" },
          store
        ),
      /NO_CHANGES_DETECTED/
    );
    assert.equal((store.getSnapshot("references", "R000B630A") as Reference).stock1, 280, "Stock 1 still 280");
  });

  await runTest("5. Receiving Concurrent Edit Protection: Overlapping edits on same invoice block second call safely", async () => {
    const store = new IsolatedInMemoryStore();
    store.seedDoc("references", "R000B630A", makeMeshRef("R000B630A", 200));
    const inv = seedPendingReceivingInvoice(store, "inv-concurrent");
    await approvePendingReceivingInvoiceAtomic({ invoiceId: inv.id, actingUser: MANAGER_USER }, store);

    store.delayNextTransactionOnce(40);
    const p1 = editReceivingInvoiceAfterScan(
      {
        invoiceId: inv.id,
        updatedInvoiceNumber: inv.invoiceNumber,
        updatedItems: [{ ...inv.items[0], quantity: 80 }],
        reason: "First concurrent edit",
        actingUser: MANAGER_USER,
        editRequestId: "req-conc-1"
      },
      store
    );

    const p2 = editReceivingInvoiceAfterScan(
      {
        invoiceId: inv.id,
        updatedInvoiceNumber: inv.invoiceNumber,
        updatedItems: [{ ...inv.items[0], quantity: 70 }],
        reason: "Second concurrent edit",
        actingUser: SUPERVISOR_USER,
        editRequestId: "req-conc-2"
      },
      store
    );

    const [r1, r2] = await Promise.allSettled([p1, p2]);
    assert.equal(r1.status, "fulfilled");
    assert.equal(r2.status, "rejected");
    assert.match(String((r2 as PromiseRejectedResult).reason?.message), /CONCURRENT_EDIT_BLOCKED/);
    assert.equal((store.getSnapshot("references", "R000B630A") as Reference).stock1, 280);
  });

  await runTest("6. Receiving Invalid Edits & Security: Negative stock, Operator role, zero/negative/fractional qty, blank reason, cancelled invoice all blocked", async () => {
    const store = new IsolatedInMemoryStore();
    // Stock 1 currently has only 10 PCS left (90 already consumed to Stock 2)
    store.seedDoc("references", "R000B630A", makeMeshRef("R000B630A", 10, 90, 0));
    const inv: ReceivingInvoice = {
      id: "inv-invalid-checks",
      invoiceNumber: "INV-2026-ERR",
      targetStock: "Stock 1",
      operator: OPERATOR_USER.fullName,
      createdAt: "2026-07-14T09:00:00.000Z",
      status: "approved",
      approvedAt: "2026-07-14T09:10:00.000Z",
      approvedBy: MANAGER_USER.fullName,
      totalBoxes: 1,
      totalQuantity: 100,
      items: [
        {
          id: "box-1",
          reference: "R000B630A",
          quantity: 100,
          expectedQty: 100,
          difference: 0,
          boxBarcode: "P R000B630A Q 100",
          scannedAt: "2026-07-14T09:00:00.000Z",
          destinationStock: "Stock 1"
        }
      ]
    };
    store.seedDoc("invoices", inv.id, inv);

    // 6a. Negative Stock 1 reduction (100 -> 80 needs -20, only 10 available)
    await assert.rejects(
      () =>
        editReceivingInvoiceAfterScan(
          {
            invoiceId: inv.id,
            updatedInvoiceNumber: inv.invoiceNumber,
            updatedItems: [{ ...inv.items[0], quantity: 80 }],
            reason: "Try over-reduction",
            actingUser: MANAGER_USER,
            editRequestId: "req-neg-stock"
          },
          store
        ),
      /NEGATIVE_STOCK_BLOCKED/
    );
    assert.equal((store.getSnapshot("references", "R000B630A") as Reference).stock1, 10, "Stock 1 rolled back untouched");

    // 6b. Operator RBAC block
    await assert.rejects(
      () =>
        editReceivingInvoiceAfterScan(
          {
            invoiceId: inv.id,
            updatedInvoiceNumber: inv.invoiceNumber,
            updatedItems: [{ ...inv.items[0], quantity: 105 }],
            reason: "Operator unauthorized edit",
            actingUser: OPERATOR_USER,
            editRequestId: "req-opr-block"
          },
          store
        ),
      /PERMISSION_DENIED/
    );

    // 6c. Zero / negative / fractional quantities
    for (const badQty of [0, -5, 12.5]) {
      await assert.rejects(
        () =>
          editReceivingInvoiceAfterScan(
            {
              invoiceId: inv.id,
              updatedInvoiceNumber: inv.invoiceNumber,
              updatedItems: [{ ...inv.items[0], quantity: badQty }],
              reason: "Invalid qty test",
              actingUser: MANAGER_USER,
              editRequestId: `req-bad-qty-${badQty}`
            },
            store
          ),
        /INVALID_QUANTITY/
      );
    }

    // 6d. Blank reason
    await assert.rejects(
      () =>
        editReceivingInvoiceAfterScan(
          {
            invoiceId: inv.id,
            updatedInvoiceNumber: inv.invoiceNumber,
            updatedItems: [{ ...inv.items[0], quantity: 105 }],
            reason: "   ",
            actingUser: MANAGER_USER,
            editRequestId: "req-blank-reason"
          },
          store
        ),
      /REASON_REQUIRED/
    );

    // 6e. Cancelled invoice blocked
    store.seedDoc("invoices", "inv-cancelled", { ...inv, id: "inv-cancelled", status: "cancelled" });
    await assert.rejects(
      () =>
        editReceivingInvoiceAfterScan(
          {
            invoiceId: "inv-cancelled",
            updatedInvoiceNumber: inv.invoiceNumber,
            updatedItems: [{ ...inv.items[0], quantity: 105 }],
            reason: "Edit cancelled",
            actingUser: MANAGER_USER,
            editRequestId: "req-cancelled"
          },
          store
        ),
      /EDIT_BLOCKED/
    );

    assert.equal((store.getSnapshot("references", "R000B630A") as Reference).stock1, 10, "Stock 1 still completely intact");
  });

  // --------------------------------------------------------------------------
  // SUITE B: MESH EXCEL INVOICES (mesh_excel_invoices collection)
  // --------------------------------------------------------------------------

  await runTest("7. Mesh Excel Pending Invoice: Manager edit 100 -> 80 sets Modified After Scanning with ZERO stock impact; Approve posts ONLY final 80 PCS", async () => {
    const store = new IsolatedInMemoryStore();
    store.seedDoc("references", "R000B630A", makeMeshRef("R000B630A", 500, 40, 15));
    const { pub, priv } = seedPendingMeshExcelInvoice(store, "mxl-pending-flow");

    // Manager edits pending invoice BEFORE approval (100 -> 80)
    const editRes = await editPendingMeshExcelReferenceQuantity(
      {
        invoiceId: pub.id,
        reference: "R000B630A",
        newQuantity: 80,
        reason: "Corrected double-scanned carton before Manager approval",
        actingUser: MANAGER_USER,
        requestId: "mxl-pending-req-1"
      },
      store
    );

    assert.equal(editRes.publicInvoice.modifiedAfterScanning, true, "MUST flag Modified After Scanning");
    assert.equal(editRes.publicInvoice.stockPosted, false, "MUST remain unposted before approval");
    assert.equal(editRes.publicInvoice.status, "operator_submitted");
    assert.equal(editRes.publicInvoice.adjustedReferenceTotals?.["R000B630A"], 80);
    assert.equal(editRes.publicInvoice.verificationAttempts?.[0]?.totalQuantity, 100, "Original operator scan preserved immutably");
    assert.equal(editRes.adjustment.invoiceStatusAtEdit, "pending");
    assert.equal(editRes.adjustment.transactionId, "PENDING_APPROVAL");
    assert.equal(editRes.adjustment.oldQty, 100);
    assert.equal(editRes.adjustment.newQty, 80);
    assert.equal(editRes.adjustment.delta, -20);

    // Stock 1 MUST remain 500 (ZERO stock posted)
    assert.equal((store.getSnapshot("references", "R000B630A") as Reference).stock1, 500);
    assert.equal(store.listCollection("transactions").length, 0);

    // Audit report utility MUST report addedToStock1 = 0 while pending, and effective scannedTotalQty = 80
    const pendingReport = computeSingleInvoiceReport(
      editRes.publicInvoice,
      priv,
      [makeMeshRef("R000B630A", 500, 40, 15)],
      new Map()
    );
    assert.equal(pendingReport.isStockPosted, false);
    assert.equal(pendingReport.addedToStock1, 0, "Pending edited invoice MUST report 0 added to Stock 1");
    assert.equal(pendingReport.scannedTotalQty, 80, "Pending edited invoice shows corrected 80 PCS");
    assert.equal(pendingReport.pub.modifiedAfterScanning, true);
    assert.equal(pendingReport.lines[0].modifiedAfterScanning, true);
    assert.equal(pendingReport.lines[0].originalScannedQty, 100);

    // Now Manager approves — without overriding approvedLines — engine MUST honor saved pending correction (80 PCS)
    const approveRes = await approveAndPostMeshExcelInvoice(
      {
        invoiceId: pub.id,
        actingUser: MANAGER_USER,
        comment: "Approved corrected final quantity (80 PCS)"
      },
      store
    );

    assert.equal(approveRes.approvedTotalQuantity, 80, "Approved total MUST be 80 PCS (not original 100)");
    assert.equal(approveRes.postedReferences.length, 1);
    assert.equal(approveRes.postedReferences[0].addedQty, 80);
    assert.equal(approveRes.publicInvoice.stockPosted, true);
    assert.equal(approveRes.publicInvoice.modifiedAfterScanning, true, "Modified After Scanning preserved post-approval");
    assert.equal(approveRes.privateInvoice.expectedLines[0].quantity, 100, "Original Excel expected line immutable");
    assert.equal(approveRes.publicInvoice.verificationAttempts?.[0]?.totalQuantity, 100, "Original operator scan immutable");

    const refAfter = store.getSnapshot("references", "R000B630A") as Reference;
    assert.equal(refAfter.stock1, 580, "Stock 1 MUST be 500 + 80 = 580");
    assert.equal(refAfter.stock2, 40, "Stock 2 untouched");
    assert.equal(refAfter.stock3, 15, "Stock 3 untouched");
  });

  await runTest("8. Mesh Excel Posted Invoice: Reduce 100 -> 80 (-20 Stock 1) and Increase 80 -> 120 (+40 Stock 1) with immutable history", async () => {
    const store = new IsolatedInMemoryStore();
    store.seedDoc("references", "R000B630A", makeMeshRef("R000B630A", 500, 40, 15));
    const { pub } = seedPendingMeshExcelInvoice(store, "mxl-posted-flow");

    // Approve initial 100 PCS -> Stock 1 becomes 600
    await approveAndPostMeshExcelInvoice(
      {
        invoiceId: pub.id,
        actingUser: MANAGER_USER,
        comment: "Initial exact match approval"
      },
      store
    );
    assert.equal((store.getSnapshot("references", "R000B630A") as Reference).stock1, 600);

    // Step 8a: Reduce 100 -> 80 (-20 PCS from Stock 1)
    const reduceRes = await editPostedMeshExcelReferenceQuantity(
      {
        invoiceId: pub.id,
        reference: "R000B630A",
        newQuantity: 80,
        reason: "Audit found 20 missing pieces",
        actingUser: MANAGER_USER,
        requestId: "mxl-posted-reduce-1"
      },
      store
    );

    assert.equal(reduceRes.stock1Before, 600);
    assert.equal(reduceRes.stock1After, 580);
    assert.equal(reduceRes.adjustment.delta, -20);
    assert.equal(reduceRes.publicInvoice.modifiedAfterScanning, true);
    assert.equal((store.getSnapshot("references", "R000B630A") as Reference).stock1, 580);

    // Step 8b: Increase 80 -> 120 (+40 PCS to Stock 1)
    const increaseRes = await editPostedMeshExcelReferenceQuantity(
      {
        invoiceId: pub.id,
        reference: "R000B630A",
        newQuantity: 120,
        reason: "Found extra carton of 40 pieces in receiving bay",
        actingUser: SUPERVISOR_USER,
        requestId: "mxl-posted-inc-2"
      },
      store
    );

    assert.equal(increaseRes.stock1Before, 580);
    assert.equal(increaseRes.stock1After, 620);
    assert.equal(increaseRes.adjustment.delta, 40);
    assert.equal(increaseRes.publicInvoice.postScanAdjustments?.length, 2, "Chronological audit trail preserves all edits");
    assert.equal(increaseRes.publicInvoice.verificationAttempts?.[0]?.totalQuantity, 100, "Original operator scan still 100");

    const refFinal = store.getSnapshot("references", "R000B630A") as Reference;
    assert.equal(refFinal.stock1, 620, "Stock 1 MUST be 500 + 100 - 20 + 40 = 620");
    assert.equal(refFinal.stock2, 40, "Stock 2 untouched");
    assert.equal(refFinal.stock3, 15, "Stock 3 untouched");

    // Verify private Excel lines were never altered
    const privFinal = store.getSnapshot(MESH_EXCEL_PRIVATE_COLLECTION, pub.id) as MeshExcelInvoicePrivate;
    assert.equal(privFinal.expectedLines[0].quantity, 100);
  });

  await runTest("9. Mesh Excel Duplicate Retry, Concurrent Lock & Invalid Edit Safety", async () => {
    const store = new IsolatedInMemoryStore();
    store.seedDoc("references", "R000B630A", makeMeshRef("R000B630A", 15, 40, 15));
    const { pub } = seedPendingMeshExcelInvoice(store, "mxl-safety-flow");

    // Approve initial 100 PCS -> Stock 1 becomes 115, then simulate 105 moved to Stock 2 leaving only 10 in Stock 1
    await approveAndPostMeshExcelInvoice({ invoiceId: pub.id, actingUser: MANAGER_USER }, store);
    store.seedDoc("references", "R000B630A", makeMeshRef("R000B630A", 10, 145, 15));

    // 9a. Negative stock blocked (100 -> 80 requires -20, only 10 in Stock 1)
    await assert.rejects(
      () =>
        editPostedMeshExcelReferenceQuantity(
          {
            invoiceId: pub.id,
            reference: "R000B630A",
            newQuantity: 80,
            reason: "Should block negative stock",
            actingUser: MANAGER_USER,
            requestId: "mxl-neg-1"
          },
          store
        ),
      /NEGATIVE_STOCK_BLOCKED/
    );
    assert.equal((store.getSnapshot("references", "R000B630A") as Reference).stock1, 10);

    // 9b. Valid increase 100 -> 120 with requestId, then duplicate retry with SAME requestId blocked
    await editPostedMeshExcelReferenceQuantity(
      {
        invoiceId: pub.id,
        reference: "R000B630A",
        newQuantity: 120,
        reason: "Valid +20 increase",
        actingUser: MANAGER_USER,
        requestId: "mxl-retry-key"
      },
      store
    );
    assert.equal((store.getSnapshot("references", "R000B630A") as Reference).stock1, 30);

    await assert.rejects(
      () =>
        editPostedMeshExcelReferenceQuantity(
          {
            invoiceId: pub.id,
            reference: "R000B630A",
            newQuantity: 130,
            reason: "Replayed requestId",
            actingUser: MANAGER_USER,
            requestId: "mxl-retry-key"
          },
          store
        ),
      /DUPLICATE_EDIT_BLOCKED/
    );
    assert.equal((store.getSnapshot("references", "R000B630A") as Reference).stock1, 30, "Stock 1 unchanged after replay");

    // 9c. Concurrent edit lock on same invoice + reference
    store.delayNextTransactionOnce(40);
    const p1 = editPostedMeshExcelReferenceQuantity(
      {
        invoiceId: pub.id,
        reference: "R000B630A",
        newQuantity: 110,
        reason: "First concurrent posted edit",
        actingUser: MANAGER_USER,
        requestId: "mxl-conc-1"
      },
      store
    );
    const p2 = editPostedMeshExcelReferenceQuantity(
      {
        invoiceId: pub.id,
        reference: "R000B630A",
        newQuantity: 105,
        reason: "Second concurrent posted edit",
        actingUser: SUPERVISOR_USER,
        requestId: "mxl-conc-2"
      },
      store
    );
    const [r1, r2] = await Promise.allSettled([p1, p2]);
    assert.equal(r1.status, "fulfilled");
    assert.equal(r2.status, "rejected");
    assert.match(String((r2 as PromiseRejectedResult).reason?.message), /CONCURRENT_EDIT_BLOCKED/);
    assert.equal((store.getSnapshot("references", "R000B630A") as Reference).stock1, 20, "30 - 10 = 20 exact");

    // 9d. Operator role, negative/fractional qty, empty reason blocked
    await assert.rejects(
      () =>
        editPostedMeshExcelReferenceQuantity(
          {
            invoiceId: pub.id,
            reference: "R000B630A",
            newQuantity: 115,
            reason: "Operator unauthorized",
            actingUser: OPERATOR_USER,
            requestId: "mxl-opr-block"
          },
          store
        ),
      /Access denied|PERMISSION_DENIED|Manager/i
    );

    await assert.rejects(
      () =>
        editPostedMeshExcelReferenceQuantity(
          {
            invoiceId: pub.id,
            reference: "R000B630A",
            newQuantity: -5,
            reason: "Negative qty",
            actingUser: MANAGER_USER,
            requestId: "mxl-neg-qty"
          },
          store
        ),
      /whole number/i
    );

    await assert.rejects(
      () =>
        editPostedMeshExcelReferenceQuantity(
          {
            invoiceId: pub.id,
            reference: "R000B630A",
            newQuantity: 115,
            reason: "   ",
            actingUser: MANAGER_USER,
            requestId: "mxl-blank-reason"
          },
          store
        ),
      /reason is required/i
    );

    // Verify lock collection recorded the applied edit lock IDs
    const locks = store.listCollection(MESH_EXCEL_LOCK_COLLECTION);
    assert.ok(locks.some((l) => l.lockType === "post_scan_edit" && l.requestId === "mxl-retry-key"));
    assert.equal((store.getSnapshot("references", "R000B630A") as Reference).stock1, 20);
  });

  await runTest("10. Receiving Sequential Corrections (100 -> 80 -> 120): Only incremental deltas (-20, then +40), original scan stays 100, Stock 2 & 3 untouched", async () => {
    const store = new IsolatedInMemoryStore();
    store.seedDoc("references", "R000B630A", makeMeshRef("R000B630A", 200, 50, 20));
    const inv = seedPendingReceivingInvoice(store, "inv-seq-100-80-120");

    // Approve initial 100 PCS -> Stock 1 = 300
    await approvePendingReceivingInvoiceAtomic({ invoiceId: inv.id, actingUser: MANAGER_USER }, store);
    assert.equal((store.getSnapshot("references", "R000B630A") as Reference).stock1, 300);

    // Edit 1: 100 -> 80 (-20 PCS) -> Stock 1 = 280
    const edit1 = await editReceivingInvoiceAfterScan(
      {
        invoiceId: inv.id,
        updatedInvoiceNumber: inv.invoiceNumber,
        updatedItems: [{ ...inv.items[0], quantity: 80 }],
        reason: "First correction: 20 PCS shortage confirmed",
        actingUser: MANAGER_USER,
        editRequestId: "req-seq-1"
      },
      store
    );
    assert.equal(edit1.transactions.length, 1);
    assert.equal(edit1.transactions[0].difference, -20);
    assert.equal(edit1.modificationRecord.originalScannedTotalQty, 100);
    assert.equal(edit1.modificationRecord.previousApprovedTotalQty, 100);
    assert.equal(edit1.modificationRecord.changes[0].originalScannedQty, 100);
    assert.equal(edit1.modificationRecord.changes[0].previousApprovedQty, 100);
    assert.equal(edit1.modificationRecord.transactionIds.length, 1);
    assert.equal((store.getSnapshot("references", "R000B630A") as Reference).stock1, 280);

    // Edit 2: 80 -> 120 (+40 PCS incremental delta, NOT +120) -> Stock 1 = 320
    const edit2 = await editReceivingInvoiceAfterScan(
      {
        invoiceId: inv.id,
        updatedInvoiceNumber: inv.invoiceNumber,
        updatedItems: [{ ...inv.items[0], quantity: 120 }],
        reason: "Second correction: found 40 PCS in holding bay",
        actingUser: SUPERVISOR_USER,
        editRequestId: "req-seq-2"
      },
      store
    );
    assert.equal(edit2.transactions.length, 1);
    assert.equal(edit2.transactions[0].movementType, "STOCK 1 IN");
    assert.equal(edit2.transactions[0].quantity, 40, "Must apply ONLY incremental +40 delta");
    assert.equal(edit2.transactions[0].difference, 40);
    assert.equal(edit2.transactions[0].stock1Before, 280);
    assert.equal(edit2.transactions[0].stock1After, 320);
    assert.equal(edit2.modificationRecord.originalScannedTotalQty, 100, "Original scan stays 100");
    assert.equal(edit2.modificationRecord.previousApprovedTotalQty, 80, "Previous approved tracked as 80");
    assert.equal(edit2.modificationRecord.changes[0].originalScannedQty, 100);
    assert.equal(edit2.modificationRecord.changes[0].previousApprovedQty, 80);
    assert.equal(edit2.invoice.originalScannedTotalQuantity, 100);
    assert.equal(edit2.invoice.originalScannedItems?.[0]?.quantity, 100);
    assert.equal(edit2.invoice.modificationHistory?.length, 2);

    const refFinal = store.getSnapshot("references", "R000B630A") as Reference;
    assert.equal(refFinal.stock1, 320, "Stock 1 MUST be 200 + 100 - 20 + 40 = 320");
    assert.equal(refFinal.stock2, 50, "Stock 2 untouched");
    assert.equal(refFinal.stock3, 20, "Stock 3 untouched");
  });

  await runTest("11. Duplicate Approval Protection & Unmodified Invoice Indicator: Never double-posts Stock 1; unmodified invoices have no Modified After Scanning flag", async () => {
    const store = new IsolatedInMemoryStore();
    store.seedDoc("references", "R000B630A", makeMeshRef("R000B630A", 100, 30, 10));

    // 11a. Receiving invoice double-approval protection
    const recInv = seedPendingReceivingInvoice(store, "inv-no-double-approve");
    const firstAppr = await approvePendingReceivingInvoiceAtomic(
      { invoiceId: recInv.id, actingUser: MANAGER_USER },
      store
    );
    assert.equal(firstAppr.invoice.status, "approved");
    assert.ok(!firstAppr.invoice.modifiedAfterScanning, "Unmodified receiving invoice MUST NOT show Modified After Scanning");
    assert.equal((store.getSnapshot("references", "R000B630A") as Reference).stock1, 200);

    await assert.rejects(
      () => approvePendingReceivingInvoiceAtomic({ invoiceId: recInv.id, actingUser: MANAGER_USER }, store),
      /DUPLICATE_APPROVAL_BLOCKED/
    );
    assert.equal((store.getSnapshot("references", "R000B630A") as Reference).stock1, 200, "Stock 1 not duplicated");

    // 11b. Mesh Excel invoice double-approval protection
    const { pub } = seedPendingMeshExcelInvoice(store, "mxl-no-double-approve");
    const mxlFirst = await approveAndPostMeshExcelInvoice(
      { invoiceId: pub.id, actingUser: MANAGER_USER, comment: "Exact match approval" },
      store
    );
    assert.equal(mxlFirst.publicInvoice.stockPosted, true);
    assert.ok(!mxlFirst.publicInvoice.modifiedAfterScanning, "Unmodified Mesh Excel invoice MUST NOT show Modified After Scanning");
    assert.equal((store.getSnapshot("references", "R000B630A") as Reference).stock1, 300);

    await assert.rejects(
      () => approveAndPostMeshExcelInvoice({ invoiceId: pub.id, actingUser: MANAGER_USER }, store),
      /DUPLICATE_APPROVAL_BLOCKED/
    );
    assert.equal((store.getSnapshot("references", "R000B630A") as Reference).stock1, 300, "Stock 1 not duplicated");
  });

  await runTest("12. Mesh Excel Rejected Invoice Blocked & Invoice-Level Concurrent Lock across references", async () => {
    const store = new IsolatedInMemoryStore();
    store.seedDoc("references", "R000B630A", makeMeshRef("R000B630A", 500));
    store.seedDoc("references", "R000B630B", makeMeshRef("R000B630B", 500));
    const { pub } = seedPendingMeshExcelInvoice(store, "mxl-rejected-check");

    // 12a. Rejected invoice cannot be edited (neither pending nor posted path)
    store.seedDoc(MESH_EXCEL_PUBLIC_COLLECTION, pub.id, { ...pub, status: "rejected" });
    await assert.rejects(
      () =>
        editPendingMeshExcelReferenceQuantity(
          {
            invoiceId: pub.id,
            reference: "R000B630A",
            newQuantity: 80,
            reason: "Try editing rejected invoice",
            actingUser: MANAGER_USER,
            requestId: "req-rej-pending"
          },
          store
        ),
      /EDIT_BLOCKED/
    );
    await assert.rejects(
      () =>
        editPostedMeshExcelReferenceQuantity(
          {
            invoiceId: pub.id,
            reference: "R000B630A",
            newQuantity: 80,
            reason: "Try editing rejected invoice posted path",
            actingUser: MANAGER_USER,
            requestId: "req-rej-posted"
          },
          store
        ),
      /EDIT_BLOCKED/
    );

    // 12b. Simultaneous edits by two Managers on different references of the SAME invoice are serialized/blocked
    const { pub: multiPub } = seedPendingMeshExcelInvoice(store, "mxl-inv-level-lock");
    await approveAndPostMeshExcelInvoice({ invoiceId: multiPub.id, actingUser: MANAGER_USER }, store);

    store.delayNextTransactionOnce(40);
    const pA = editPostedMeshExcelReferenceQuantity(
      {
        invoiceId: multiPub.id,
        reference: "R000B630A",
        newQuantity: 90,
        reason: "Manager 1 edits ref A",
        actingUser: MANAGER_USER,
        requestId: "req-invlock-1"
      },
      store
    );
    const pB = editPostedMeshExcelReferenceQuantity(
      {
        invoiceId: multiPub.id,
        reference: "R000B630B",
        newQuantity: 10,
        reason: "Manager 2 simultaneously edits ref B on same invoice",
        actingUser: SUPERVISOR_USER,
        requestId: "req-invlock-2"
      },
      store
    );
    const [resA, resB] = await Promise.allSettled([pA, pB]);
    assert.equal(resA.status, "fulfilled");
    assert.equal(resB.status, "rejected");
    assert.match(String((resB as PromiseRejectedResult).reason?.message), /CONCURRENT_EDIT_BLOCKED/);
  });

  await runTest("13. Verification Reports, CSV & PDF show corrected quantities, preserve original scanned quantities, and expose clear statuses", async () => {
    const store = new IsolatedInMemoryStore();
    const refA = makeMeshRef("R000B630A", 500, 40, 15);
    store.seedDoc("references", "R000B630A", refA);
    const { pub: modPub } = seedPendingMeshExcelInvoice(store, "mxl-report-mod");
    const { pub: unmodPub, priv: unmodPriv } = seedPendingMeshExcelInvoice(store, "mxl-report-unmod");

    // Modified invoice: edit pending 100 -> 80, approve (posts 80), then edit posted 80 -> 120 (+40)
    await editPendingMeshExcelReferenceQuantity(
      {
        invoiceId: modPub.id,
        reference: "R000B630A",
        newQuantity: 80,
        reason: "Pre-approval correction",
        actingUser: MANAGER_USER,
        requestId: "rep-edit-1"
      },
      store
    );
    await approveAndPostMeshExcelInvoice(
      { invoiceId: modPub.id, actingUser: MANAGER_USER, comment: "Approved corrected 80 PCS" },
      store
    );
    await editPostedMeshExcelReferenceQuantity(
      {
        invoiceId: modPub.id,
        reference: "R000B630A",
        newQuantity: 120,
        reason: "Post-approval +40 box found",
        actingUser: SUPERVISOR_USER,
        requestId: "rep-edit-2"
      },
      store
    );

    const finalModPub = store.getSnapshot(MESH_EXCEL_PUBLIC_COLLECTION, modPub.id) as MeshExcelInvoicePublic;
    const finalModPriv = store.getSnapshot(MESH_EXCEL_PRIVATE_COLLECTION, modPub.id) as MeshExcelInvoicePrivate;

    const modReport = computeSingleInvoiceReport(finalModPub, finalModPriv, [refA], new Map());
    const unmodReport = computeSingleInvoiceReport(unmodPub, unmodPriv, [refA], new Map());

    // Modified report assertions
    assert.equal(modReport.isStockPosted, true);
    assert.equal(modReport.pub.modifiedAfterScanning, true);
    assert.equal(modReport.originalScannedTotalQty, 100, "Report preserves original operator scanned total (100)");
    assert.equal(modReport.scannedTotalQty, 120, "Report displays final corrected total (120)");
    assert.equal(modReport.addedToStock1, 120, "Report displays final Stock 1 posted total (120)");
    assert.equal(modReport.difference, 20, "Difference is 120 - 100 = +20");
    assert.equal(modReport.lines[0].originalScannedQty, 100);
    assert.equal(modReport.lines[0].scannedQty, 120);
    assert.equal(modReport.pub.postScanAdjustments?.length, 2);
    assert.equal(modReport.pub.postScanAdjustments?.[0]?.originalScannedQty, 100);
    assert.equal(modReport.pub.postScanAdjustments?.[1]?.originalScannedQty, 100);
    assert.equal(modReport.pub.postScanAdjustments?.[1]?.previousApprovedQty, 80);

    // Unmodified verified report assertions
    assert.equal(unmodReport.isVerified, true);
    assert.equal(unmodReport.isStockPosted, false);
    assert.ok(!unmodReport.pub.modifiedAfterScanning, "Unmodified invoice has no Modified After Scanning flag");

    // Tab counts & Verified filter
    const tabs = computeTabCounts([modReport, unmodReport]);
    assert.equal(tabs.posted, 1);
    assert.equal(tabs.verified, 1);
    assert.equal(
      filterInvoiceReports([modReport, unmodReport], { searchQuery: "", statusFilter: "VERIFIED", dateFrom: "", dateTo: "" }).length,
      1
    );

    // Master & Single CSV exports preserve both original & corrected quantities and Modified After Scanning label
    const masterCsv = buildMasterReportCsvContent([modReport, unmodReport]);
    assert.ok(masterCsv.includes('"Original Scanned Qty (PCS)"'));
    assert.ok(masterCsv.includes('"Modified After Scanning"'));
    assert.ok(masterCsv.includes('"APPROVED"'));
    assert.ok(masterCsv.includes('"VERIFIED"'));

    const singleCsv = buildSingleInvoiceCsvContent(modReport);
    assert.ok(singleCsv.includes('"100","120"'), "Single CSV must show original 100 alongside corrected 120");
    assert.ok(singleCsv.includes('"Modified After Scanning"'));

    // PDF generation with correction history succeeds cleanly
    const pdfDoc = buildMeshVerificationInvoicePdf(modReport, null);
    assert.ok(pdfDoc.output("arraybuffer").byteLength > 1500);
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed (total ${passed + failed})\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
