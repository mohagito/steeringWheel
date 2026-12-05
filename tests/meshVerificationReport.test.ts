/**
 * Isolated Test & Performance Benchmark Suite:
 * Mesh Excel Verification & Stock 1 Audit Reports
 *
 * ZERO production Firestore writes or connections.
 * Run with: EPP_TEST_ISOLATION=1 npx tsx tests/meshVerificationReport.test.ts
 */

import assert from "node:assert/strict";
import {
  Reference,
  User,
  InventoryTransaction,
  MeshExcelInvoicePublic,
  MeshExcelInvoicePrivate,
  MeshExcelExpectedLine,
  MeshExcelPostedRefRecord
} from "../src/types";
import {
  computeMeshExcelComparison,
  fetchManagerExpectedInvoicesBatch,
  MeshWorkflowStoreAdapter
} from "../src/services/meshExcelWorkflowService";
import {
  buildInvoiceCacheSignature,
  getStaleInvoiceIds,
  computeSingleInvoiceReport,
  computeAllInvoiceReports,
  computeTabCounts,
  filterInvoiceReports,
  computeReportKpis,
  paginateReports,
  buildMasterReportCsvContent,
  buildSingleInvoiceCsvContent,
  escapeHtml
} from "../src/utils/meshVerificationReportUtils";
import { buildMeshVerificationInvoicePdf } from "../src/services/meshVerificationPdfReport";

let passed = 0;
let failed = 0;

async function runTest(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err: any) {
    failed++;
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err?.stack || err?.message || err}`);
  }
}

const MANAGER: User = {
  id: "u_mgr",
  username: "manager",
  fullName: "Manager",
  role: "admin",
  pin: "0000"
};

const SUPERVISOR: User = {
  id: "u_sup",
  username: "supervisor",
  fullName: "Supervisor",
  role: "supervisor",
  pin: "0000"
};

const OPERATOR: User = {
  id: "u_opr",
  username: "shifta",
  fullName: "Shift A",
  role: "operator",
  pin: "0000"
};

function makeRef(code: string, description: string, stock1: number, stock2 = 0, stock3 = 0): Reference {
  return {
    id: code,
    code,
    description,
    stock1,
    stock2,
    stock3,
    currentStock: stock1 + stock2 + stock3,
    lastUpdate: "2026-07-14T08:00:00Z",
    materialType: "Mesh"
  };
}

function makeExpectedLine(reference: string, description: string, quantity: number, row: number): MeshExcelExpectedLine {
  return {
    reference,
    description,
    quantity,
    sourceRows: [row],
    occurrenceCount: 1
  };
}

function makePostedRef(
  reference: string,
  expectedQty: number,
  addedQty: number,
  stock1Before: number,
  stock1After: number,
  transactionId: string
): MeshExcelPostedRefRecord {
  return {
    reference,
    expectedQty,
    addedQty,
    difference: addedQty - expectedQty,
    stock1Before,
    stock1After,
    transactionId,
    postedAt: "2026-07-14T09:00:00Z"
  };
}

function makeBasePublic(overrides: Partial<MeshExcelInvoicePublic> & Pick<MeshExcelInvoicePublic, "id" | "invoiceNumber" | "invoiceDate" | "supplier">): MeshExcelInvoicePublic {
  return {
    workflowType: "MESH_EXCEL_DOUBLE_VERIFICATION",
    normalizedInvoiceNumber: overrides.invoiceNumber.trim().toUpperCase(),
    normalizedSupplier: overrides.supplier.trim().toUpperCase(),
    originalFilename: `${overrides.invoiceNumber}.xlsx`,
    fileFingerprint: `fp_${overrides.id}`,
    status: "pending_operator",
    stockPosted: false,
    confirmedBy: "Manager",
    createdAt: "2026-07-14T08:00:00Z",
    updatedAt: "2026-07-14T08:00:00Z",
    recountCount: 0,
    latestAttemptNumber: 0,
    verificationAttempts: [],
    decisionHistory: [],
    ...overrides
  };
}

function makeBasePrivate(
  overrides: Partial<MeshExcelInvoicePrivate> & Pick<MeshExcelInvoicePrivate, "id" | "invoiceNumber" | "invoiceDate" | "supplier" | "expectedLines">
): MeshExcelInvoicePrivate {
  const totalQty = overrides.expectedLines.reduce((s, l) => s + l.quantity, 0);
  return {
    originalFilename: `${overrides.invoiceNumber}.xlsx`,
    fileFingerprint: `fp_${overrides.id}`,
    worksheetName: "Proforma EPP Natur",
    headerRowNumber: 1,
    expectedMeshRefCount: overrides.expectedLines.length,
    expectedTotalQuantity: totalQty,
    zeroQtyMeshLines: [],
    excludedNonMeshCount: 0,
    unknownOrAmbiguousRefs: [],
    invalidRowCount: 0,
    warnings: [],
    duplicateMeshRefNotices: [],
    stockPostingStatus: "pending",
    stockOperationIds: [],
    confirmedBy: "Manager",
    createdAt: "2026-07-14T08:00:00Z",
    ...overrides
  };
}

const CATALOG: Reference[] = [
  makeRef("MESH-001", "Steering Wheel Mesh Alpha", 1000, 200, 100),
  makeRef("MESH-002", "Steering Wheel Mesh Beta", 500, 50, 20),
  makeRef("MESH-003", "Steering Wheel Mesh Gamma", 300, 0, 0),
  makeRef("MESH-004", "Steering Wheel Mesh Delta", 120, 0, 0)
];

function makePostedDiffInvoice(): { pub: MeshExcelInvoicePublic; priv: MeshExcelInvoicePrivate } {
  const pub = makeBasePublic({
    id: "inv_posted_diff",
    invoiceNumber: "A905220647",
    invoiceDate: "2026-07-14",
    supplier: "Factura Proforma:",
    approvedBy: "Shift A",
    approvedAt: "2026-07-14T09:00:00Z",
    stockPosted: true,
    stockPostedAt: "2026-07-14T09:00:00Z",
    status: "stock_posted",
    latestAttemptNumber: 1,
    latestVerification: {
      attemptNumber: 1,
      operatorName: "Shift A",
      submittedAt: "2026-07-14T09:00:00Z",
      totalBoxes: 1,
      totalQuantity: 550,
      items: [
        {
          id: "i1",
          reference: "MESH-001",
          quantity: 550,
          rawBarcode: "MESH-001|550",
          scannedAt: "2026-07-14T08:55:00Z",
          entryMethod: "scan"
        }
      ],
      aggregatedByReference: [{ reference: "MESH-001", quantity: 550, boxCount: 1 }],
      discrepancyNote: "2 boxes damaged in transit"
    }
  });
  const priv = makeBasePrivate({
    id: "inv_posted_diff",
    invoiceNumber: "A905220647",
    supplier: "Factura Proforma:",
    invoiceDate: "2026-07-14",
    expectedLines: [
      makeExpectedLine("MESH-001", "Steering Wheel Mesh Alpha", 550, 1),
      makeExpectedLine("MESH-002", "Steering Wheel Mesh Beta", 360, 2),
      makeExpectedLine("MESH-003", "Steering Wheel Mesh Gamma", 200, 3)
    ],
    stockPostingStatus: "posted",
    postedReferences: [makePostedRef("MESH-001", 550, 550, 450, 1000, "tx_1")],
    stockOperationIds: ["tx_1"]
  });
  return { pub, priv };
}

function makePendingScanningInvoice(): { pub: MeshExcelInvoicePublic; priv: MeshExcelInvoicePrivate } {
  const pub = makeBasePublic({
    id: "inv_pending_scan",
    invoiceNumber: "A905220644",
    invoiceDate: "2026-07-14",
    supplier: "Factura Proforma:",
    status: "operator_scanning"
  });
  const priv = makeBasePrivate({
    id: "inv_pending_scan",
    invoiceNumber: "A905220644",
    supplier: "Factura Proforma:",
    invoiceDate: "2026-07-14",
    expectedLines: [makeExpectedLine("MESH-004", "Steering Wheel Mesh Delta", 110, 1)]
  });
  return { pub, priv };
}

function makeExactMatchInvoice(): { pub: MeshExcelInvoicePublic; priv: MeshExcelInvoicePrivate } {
  const pub = makeBasePublic({
    id: "inv_exact",
    invoiceNumber: "A905220650",
    invoiceDate: "2026-07-20",
    supplier: "Autoliv Morocco",
    confirmedBy: "Supervisor",
    approvedBy: "Shift B",
    approvedAt: "2026-07-20T09:00:00Z",
    stockPosted: true,
    stockPostedAt: "2026-07-20T09:00:00Z",
    status: "stock_posted",
    latestAttemptNumber: 1,
    latestVerification: {
      attemptNumber: 1,
      operatorName: "Shift B",
      submittedAt: "2026-07-20T09:00:00Z",
      totalBoxes: 2,
      totalQuantity: 300,
      items: [
        {
          id: "e1",
          reference: "MESH-003",
          quantity: 300,
          rawBarcode: "MESH-003|300",
          scannedAt: "2026-07-20T08:50:00Z",
          entryMethod: "scan"
        }
      ],
      aggregatedByReference: [{ reference: "MESH-003", quantity: 300, boxCount: 2 }]
    }
  });
  const priv = makeBasePrivate({
    id: "inv_exact",
    invoiceNumber: "A905220650",
    supplier: "Autoliv Morocco",
    invoiceDate: "2026-07-20",
    confirmedBy: "Supervisor",
    expectedLines: [makeExpectedLine("MESH-003", "Steering Wheel Mesh Gamma", 300, 1)],
    stockPostingStatus: "posted",
    postedReferences: [makePostedRef("MESH-003", 300, 300, 0, 300, "tx_exact")],
    stockOperationIds: ["tx_exact"]
  });
  return { pub, priv };
}

function makeRecoveryInvoice(): { pub: MeshExcelInvoicePublic; priv: MeshExcelInvoicePrivate } {
  const pub = makeBasePublic({
    id: "inv_recovery",
    invoiceNumber: "A905220651",
    invoiceDate: "2026-07-21",
    supplier: "ZF Tangier",
    status: "needs_review",
    stockPostingError: "Network timeout after posting 1 of 2 references",
    latestAttemptNumber: 1,
    latestVerification: {
      attemptNumber: 1,
      operatorName: "Shift A",
      submittedAt: "2026-07-21T08:30:00Z",
      totalBoxes: 2,
      totalQuantity: 400,
      items: [],
      aggregatedByReference: [
        { reference: "MESH-001", quantity: 200, boxCount: 1 },
        { reference: "MESH-002", quantity: 200, boxCount: 1 }
      ]
    }
  });
  const priv = makeBasePrivate({
    id: "inv_recovery",
    invoiceNumber: "A905220651",
    supplier: "ZF Tangier",
    invoiceDate: "2026-07-21",
    expectedLines: [
      makeExpectedLine("MESH-001", "Steering Wheel Mesh Alpha", 200, 1),
      makeExpectedLine("MESH-002", "Steering Wheel Mesh Beta", 200, 2)
    ],
    stockPostingStatus: "partial_failure",
    postedReferences: [makePostedRef("MESH-001", 200, 200, 1000, 1200, "tx_rec_1")],
    stockOperationIds: ["tx_rec_1"]
  });
  return { pub, priv };
}

async function main() {
  console.log("\n=== Mesh Verification Report Functional & Performance Suite ===\n");

  await runTest("1. Accurate KPI math: excludes unscanned pending invoice from Verified Difference (-560, not -670)", () => {
    const inv1 = makePostedDiffInvoice();
    const inv2 = makePendingScanningInvoice();
    const reports = computeAllInvoiceReports(
      [inv1.pub, inv2.pub],
      { [inv1.pub.id]: inv1.priv, [inv2.pub.id]: inv2.priv },
      CATALOG,
      []
    );
    const kpis = computeReportKpis(reports);

    assert.equal(kpis.totalInvoices, 2);
    assert.equal(kpis.totalExcel, 1220);
    assert.equal(kpis.totalScanned, 550);
    assert.equal(kpis.verifiedCount, 1);
    assert.equal(kpis.verifiedExcel, 1110);
    assert.equal(kpis.verifiedDiff, -560, "Verified difference must strictly reflect scanned invoices (-560), not pending unscanned qty");
    assert.equal(kpis.pendingExcel, 110, "Pending expected qty must be tracked separately");
    assert.equal(kpis.totalAddedS1, 550);
    assert.equal(kpis.postedCount, 1);
    assert.equal(kpis.pendingCount, 1);
    assert.equal(kpis.discrepancyCount, 1);
  });

  await runTest("2. Status classification: Posted Match, Posted Diff, Pending, Recovery, Rejected", () => {
    const inv1 = makePostedDiffInvoice();
    const inv2 = makePendingScanningInvoice();
    const inv3 = makeExactMatchInvoice();
    const inv4 = makeRecoveryInvoice();
    const rejectedPub: MeshExcelInvoicePublic = {
      ...inv2.pub,
      id: "inv_rejected",
      invoiceNumber: "A905220699",
      status: "rejected"
    };

    const reports = computeAllInvoiceReports(
      [inv1.pub, inv2.pub, inv3.pub, inv4.pub, rejectedPub],
      {
        [inv1.pub.id]: inv1.priv,
        [inv2.pub.id]: inv2.priv,
        [inv3.pub.id]: inv3.priv,
        [inv4.pub.id]: inv4.priv,
        [rejectedPub.id]: inv2.priv
      },
      CATALOG,
      []
    );

    const tabs = computeTabCounts(reports);
    assert.equal(tabs.all, 5);
    assert.equal(tabs.posted, 2);
    assert.equal(tabs.exactMatch, 2);
    assert.equal(tabs.discrepancy, 1);
    assert.equal(tabs.pending, 1);
    assert.equal(tabs.recovery, 1);
  });

  await runTest("3. Post-scan manager edit recalculates scannedTotalQty, addedToStock1, line status & audit", () => {
    const { pub, priv } = makePostedDiffInvoice();
    const editedPub: MeshExcelInvoicePublic = {
      ...pub,
      modifiedAfterScanning: true,
      adjustedReferenceTotals: {
        "MESH-001": 550,
        "MESH-002": 360,
        "MESH-003": 200
      },
      postScanAdjustments: [
        {
          id: "adj_1",
          reference: "MESH-002",
          oldQty: 0,
          newQty: 360,
          delta: 360,
          reason: "Found missed pallet",
          modifiedBy: "Manager",
          modifiedAt: "2026-07-15T10:00:00Z",
          stock1Before: 500,
          stock1After: 860,
          transactionId: "tx_adj_1"
        }
      ]
    };

    const rep = computeSingleInvoiceReport(editedPub, priv, CATALOG, new Map());
    assert.equal(rep.scannedTotalQty, 1110);
    assert.equal(rep.addedToStock1, 1110);
    assert.equal(rep.difference, 0);
    assert.equal(rep.isExactMatch, true);
    assert.equal(rep.hasDiscrepancy, false);
    const line2 = rep.lines.find((l) => l.reference === "MESH-002")!;
    assert.equal(line2.modifiedAfterScanning, true);
    assert.equal(line2.stock1Before, 500);
    assert.equal(line2.stock1After, 860);
    assert.equal(line2.status, "match");
  });

  await runTest("4. Legacy stockOperationIds fallback indexes only relevant transactions", () => {
    const { pub, priv } = makeExactMatchInvoice();
    const legacyPriv: MeshExcelInvoicePrivate = {
      ...priv,
      postedReferences: []
    };
    const transactions: InventoryTransaction[] = [
      {
        id: "unrelated_1",
        reference: "MESH-001",
        movementType: "STOCK 1 OUT",
        stock: "Stock 1",
        quantity: 10,
        operatorName: "Shift A",
        timestamp: "2026-07-20T00:00:00Z"
      },
      {
        id: "tx_exact",
        reference: "MESH-003",
        movementType: "STOCK 1 IN",
        stock: "Stock 1",
        quantity: 300,
        operatorName: "Shift B",
        timestamp: "2026-07-20T09:00:00Z",
        stock1Before: 50,
        stock1After: 350
      }
    ];
    const reports = computeAllInvoiceReports([pub], { [pub.id]: legacyPriv }, CATALOG, transactions);
    assert.equal(reports[0].addedToStock1, 300);
    assert.equal(reports[0].lines[0].stock1Before, 50);
    assert.equal(reports[0].lines[0].stock1After, 350);
  });

  await runTest("5. Differential private-doc cache invalidation avoids 99.5% redundant Firestore reads", () => {
    const invoices: MeshExcelInvoicePublic[] = [];
    const fetchedSignatures: Record<string, string> = {};

    for (let i = 0; i < 200; i++) {
      const pub: MeshExcelInvoicePublic = {
        ...makeExactMatchInvoice().pub,
        id: `inv_${i}`,
        invoiceNumber: `INV-${1000 + i}`
      };
      invoices.push(pub);
      fetchedSignatures[pub.id] = buildInvoiceCacheSignature(pub);
    }

    assert.deepEqual(getStaleInvoiceIds(invoices, fetchedSignatures, false), []);

    invoices[42] = {
      ...invoices[42],
      modifiedAfterScanning: true,
      postScanAdjustments: [
        {
          id: "a1",
          reference: "MESH-003",
          oldQty: 300,
          newQty: 290,
          delta: -10,
          reason: "Damaged box",
          modifiedBy: "Manager",
          modifiedAt: "2026-07-21T10:00:00Z",
          stock1Before: 300,
          stock1After: 290,
          transactionId: "tx_adj_42"
        }
      ]
    };
    const stale = getStaleInvoiceIds(invoices, fetchedSignatures, false);
    assert.deepEqual(stale, ["inv_42"], "Only the single modified invoice must be re-fetched");
    assert.equal(getStaleInvoiceIds(invoices, fetchedSignatures, true).length, 200);
  });

  await runTest("6. RBAC: fetchManagerExpectedInvoicesBatch blocks Operators and allows Managers/Supervisors", async () => {
    const { priv } = makeExactMatchInvoice();
    const mockStore: MeshWorkflowStoreAdapter = {
      async getDoc(_col, docId) {
        return docId === priv.id ? (priv as unknown as Record<string, any>) : null;
      },
      async queryByField() {
        return [];
      },
      async runTransaction() {
        throw new Error("Unexpected transaction in read test");
      }
    };

    await assert.rejects(
      () => fetchManagerExpectedInvoicesBatch([priv.id], OPERATOR, mockStore),
      /PERMISSION_DENIED/
    );

    const mgrRes = await fetchManagerExpectedInvoicesBatch([priv.id, "missing_id"], MANAGER, mockStore);
    assert.equal(mgrRes[priv.id]?.expectedTotalQuantity, 300);
    assert.equal(mgrRes["missing_id"], null);

    const supRes = await fetchManagerExpectedInvoicesBatch([priv.id], SUPERVISOR, mockStore);
    assert.equal(supRes[priv.id]?.invoiceNumber, "A905220650");
  });

  await runTest("7. Search, date range, status filter, and pagination work together accurately", () => {
    const inv1 = makePostedDiffInvoice();
    const inv2 = makePendingScanningInvoice();
    const inv3 = makeExactMatchInvoice();
    const inv4 = makeRecoveryInvoice();
    const reports = computeAllInvoiceReports(
      [inv1.pub, inv2.pub, inv3.pub, inv4.pub],
      {
        [inv1.pub.id]: inv1.priv,
        [inv2.pub.id]: inv2.priv,
        [inv3.pub.id]: inv3.priv,
        [inv4.pub.id]: inv4.priv
      },
      CATALOG,
      []
    );

    const byRef = filterInvoiceReports(reports, { searchQuery: "mesh-004", statusFilter: "ALL", dateFrom: "", dateTo: "" });
    assert.equal(byRef.length, 1);
    assert.equal(byRef[0].pub.invoiceNumber, "A905220644");

    const bySup = filterInvoiceReports(reports, { searchQuery: "autoliv", statusFilter: "ALL", dateFrom: "", dateTo: "" });
    assert.equal(bySup.length, 1);
    assert.equal(bySup[0].pub.invoiceNumber, "A905220650");

    const byDate = filterInvoiceReports(reports, { searchQuery: "", statusFilter: "ALL", dateFrom: "2026-07-20", dateTo: "2026-07-20" });
    assert.equal(byDate.length, 1);
    assert.equal(byDate[0].pub.invoiceNumber, "A905220650");

    const byRec = filterInvoiceReports(reports, { searchQuery: "", statusFilter: "RECOVERY", dateFrom: "", dateTo: "" });
    assert.equal(byRec.length, 1);
    assert.equal(byRec[0].pub.invoiceNumber, "A905220651");

    const page1 = paginateReports(reports, 1, 2);
    assert.equal(page1.items.length, 2);
    assert.equal(page1.totalPages, 2);
    assert.equal(page1.startIndex, 0);
    assert.equal(page1.endIndex, 2);

    const pageOverflow = paginateReports(reports, 99, 2);
    assert.equal(pageOverflow.page, 2);
    assert.equal(pageOverflow.items.length, 2);
  });

  await runTest("8. CSV export formatting, RFC-4180 escaping, and pending difference handling", () => {
    const inv1 = makePostedDiffInvoice();
    const inv2 = makePendingScanningInvoice();
    inv1.pub.supplier = 'Supplier "Quotes", Inc.';
    const reports = computeAllInvoiceReports(
      [inv1.pub, inv2.pub],
      { [inv1.pub.id]: inv1.priv, [inv2.pub.id]: inv2.priv },
      CATALOG,
      []
    );

    const masterCsv = buildMasterReportCsvContent(reports);
    assert.ok(masterCsv.startsWith("\uFEFF"), "Must include UTF-8 BOM for Excel compatibility");
    assert.ok(masterCsv.includes('"Supplier ""Quotes"", Inc."'), "Must escape embedded double quotes");
    assert.ok(masterCsv.includes('"A905220644"'));
    assert.ok(masterCsv.includes('"PENDING"'));

    const singleCsv = buildSingleInvoiceCsvContent(reports[0]);
    assert.ok(singleCsv.includes('"TOTAL"'));
    assert.ok(singleCsv.includes('"-560"'));
  });

  await runTest("9. PDF generation succeeds for Posted Diff, Exact Match, Modified, and Pending invoices", () => {
    const inv1 = makePostedDiffInvoice();
    const inv2 = makePendingScanningInvoice();
    const inv3 = makeExactMatchInvoice();
    inv1.pub.modifiedAfterScanning = true;
    const reports = computeAllInvoiceReports(
      [inv1.pub, inv2.pub, inv3.pub],
      { [inv1.pub.id]: inv1.priv, [inv2.pub.id]: inv2.priv, [inv3.pub.id]: inv3.priv },
      CATALOG,
      []
    );

    for (const rep of reports) {
      const pdfDoc = buildMeshVerificationInvoicePdf(rep, null);
      const output = pdfDoc.output("arraybuffer");
      assert.ok(output.byteLength > 1000, `Expected non-empty PDF for ${rep.pub.invoiceNumber}`);
      assert.ok(pdfDoc.getNumberOfPages() >= 1);
    }
  });

  await runTest("10. XSS neutralization via escapeHtml for SweetAlert2 edit dialog", () => {
    const escaped = escapeHtml(`<img src=x onerror="alert('xss')">&`);
    assert.equal(escaped, "&lt;img src=x onerror=&quot;alert(&#39;xss&#39;)&quot;&gt;&amp;");
  });

  await runTest("11. Performance Benchmark: 2,000 invoices x 10 refs + 500 catalog refs (Before vs After)", () => {
    const largeCatalog: Reference[] = Array.from({ length: 500 }, (_, i) =>
      makeRef(`MESH-REF-${String(i).padStart(4, "0")}`, `Mesh Steering Wheel Reference ${i}`, 500, 100, 50)
    );

    const invList: MeshExcelInvoicePublic[] = [];
    const privMap: Record<string, MeshExcelInvoicePrivate> = {};
    for (let i = 0; i < 2000; i++) {
      const id = `bench_${i}`;
      const isPosted = i % 3 !== 0;
      const lines = Array.from({ length: 10 }, (_, j) => {
        const refIdx = (i * 7 + j) % 500;
        return makeExpectedLine(
          `MESH-REF-${String(refIdx).padStart(4, "0")}`,
          `Mesh Steering Wheel Reference ${refIdx}`,
          100,
          j + 1
        );
      });
      const invoiceNumber = `BENCH-${String(i).padStart(5, "0")}`;
      const invoiceDate = `2026-07-${String((i % 28) + 1).padStart(2, "0")}`;
      const supplier = i % 2 === 0 ? "Autoliv Morocco" : "ZF Tangier";

      invList.push(
        makeBasePublic({
          id,
          invoiceNumber,
          invoiceDate,
          supplier,
          approvedBy: isPosted ? "Shift A" : undefined,
          stockPosted: isPosted,
          status: isPosted ? "stock_posted" : "pending_operator",
          latestAttemptNumber: isPosted ? 1 : 0,
          latestVerification: isPosted
            ? {
                attemptNumber: 1,
                operatorName: "Shift A",
                submittedAt: "2026-07-01T09:00:00Z",
                totalBoxes: 10,
                totalQuantity: i % 5 === 0 ? 950 : 1000,
                items: [],
                aggregatedByReference: lines.map((l, idx) => ({
                  reference: l.reference,
                  quantity: i % 5 === 0 && idx === 0 ? 50 : 100,
                  boxCount: 1
                }))
              }
            : undefined
        })
      );
      privMap[id] = makeBasePrivate({
        id,
        invoiceNumber,
        supplier,
        invoiceDate,
        expectedLines: lines,
        stockPostingStatus: isPosted ? "posted" : "pending",
        postedReferences: isPosted
          ? lines.map((l, idx) =>
              makePostedRef(l.reference, 100, i % 5 === 0 && idx === 0 ? 50 : 100, 500, 600, `tx_${i}_${idx}`)
            )
          : []
      });
    }

    const tCompStart = performance.now();
    const computed = computeAllInvoiceReports(invList, privMap, largeCatalog, []);
    const tCompMs = performance.now() - tCompStart;

    const queries = ["autoliv", "bench-019", "mesh-ref-0499", "shift a", "zf", "nonexistent"];
    const tOldStart = performance.now();
    for (let k = 0; k < 50; k++) {
      const q = queries[k % queries.length];
      void computed.filter((r) => r.isStockPosted).length;
      void computed.filter((r) => r.isExactMatch).length;
      void computed.filter((r) => r.hasDiscrepancy).length;
      void computed.filter((r) => !r.isStockPosted && !r.needsRecovery && r.pub.status !== "rejected").length;
      void computed.filter((r) => r.needsRecovery).length;
      void computed.filter((rep) => {
        const matchesMeta =
          (rep.pub.invoiceNumber || "").toLowerCase().includes(q) ||
          (rep.pub.supplier || "").toLowerCase().includes(q) ||
          (rep.pub.confirmedBy || "").toLowerCase().includes(q) ||
          (rep.pub.approvedBy || "").toLowerCase().includes(q) ||
          (rep.pub.latestVerification?.operatorName || "").toLowerCase().includes(q) ||
          (rep.pub.originalFilename || "").toLowerCase().includes(q);
        const matchesRef = rep.lines.some(
          (l) => l.reference.toLowerCase().includes(q) || l.description.toLowerCase().includes(q)
        );
        return matchesMeta || matchesRef;
      });
    }
    const tOldMs = performance.now() - tOldStart;

    const tNewStart = performance.now();
    const tabsOnce = computeTabCounts(computed);
    for (let k = 0; k < 50; k++) {
      const q = queries[k % queries.length];
      const filtered = filterInvoiceReports(computed, {
        searchQuery: q,
        statusFilter: "ALL",
        dateFrom: "",
        dateTo: ""
      });
      void paginateReports(filtered, 1, 25);
    }
    const tNewMs = performance.now() - tNewStart;

    const tCsvStart = performance.now();
    const csv = buildMasterReportCsvContent(computed);
    const tCsvMs = performance.now() - tCsvStart;

    const tSingleStart = performance.now();
    const compRes = computeMeshExcelComparison(privMap["bench_0"].expectedLines, invList[0].latestVerification, largeCatalog);
    const tSingleMs = performance.now() - tSingleStart;

    console.log(
      `        [BENCHMARK] 2,000 invoices (20,000 lines): compute=${tCompMs.toFixed(1)}ms | 50x search+tabs: legacy=${tOldMs.toFixed(1)}ms -> optimized=${tNewMs.toFixed(1)}ms (${(tOldMs / Math.max(0.1, tNewMs)).toFixed(1)}x faster) | CSV(20k rows)=${tCsvMs.toFixed(1)}ms | singleCompare=${tSingleMs.toFixed(2)}ms`
    );

    assert.equal(tabsOnce.all, 2000);
    assert.equal(compRes.rows.length, 10);
    assert.ok(csv.length > 100_000);
    assert.ok(tNewMs < tOldMs, `Expected optimized search+tabs (${tNewMs.toFixed(1)}ms) to beat legacy (${tOldMs.toFixed(1)}ms)`);
  });

  console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
