import assert from "node:assert/strict";
import * as XLSX from "xlsx";
import { DEFAULT_REFERENCES } from "../src/seeder";
import {
  Reference,
  User,
  MeshExcelInvoicePublic,
  MeshExcelInvoicePrivate,
  MeshExcelVerificationItem,
  MeshExcelScanCorrectionRecord
} from "../src/types";
import { parseMeshExcelInvoice } from "../src/services/meshExcelParser";
import {
  cleanDocData,
  findDuplicateInvoiceMatch,
  normalizeInvoiceNumberKey
} from "../src/services/protectionLayer";
import {
  validateHardwareScanCadence,
  parseBlindScanPayload,
  parseQuantityBarcode,
  resolveCatalogReference
} from "../src/services/blindBarcodeParser";
import {
  MeshWorkflowStoreAdapter,
  MeshWorkflowTransaction,
  checkDuplicateMeshExcelInvoice,
  confirmAndPostMeshExcelInvoice,
  fetchExpectedInvoiceForVerification,
  markInvoiceOperatorScanning,
  computeMeshExcelComparison,
  validateOperatorAndPostStock1,
  recoverPartialMeshExcelStockPosting,
  reviewMeshExcelVerification,
  editPostedMeshExcelReferenceQuantity,
  deleteMeshExcelInvoiceWithoutStockImpact,
  assertPublicInvoiceIsBlind,
  buildStockApprovalLockId,
  buildStockRefPostLockId,
  MESH_EXCEL_PUBLIC_COLLECTION,
  MESH_EXCEL_PRIVATE_COLLECTION,
  MESH_EXCEL_LOCK_COLLECTION
} from "../src/services/meshExcelWorkflowService";

// ============================================================================
// ISOLATED IN-MEMORY TRANSACTIONAL FIRESTORE ADAPTER (ZERO PRODUCTION ACCESS)
// Supports deterministic one-shot failure injection to test partial-failure recovery!
// ============================================================================

class InMemoryTransactionalStore implements MeshWorkflowStoreAdapter {
  private collections = new Map<string, Map<string, Record<string, any>>>();
  private txChain: Promise<any> = Promise.resolve();
  private failOnceOnWrite: { collectionName: string; docId: string; errorMessage: string } | null = null;

  seedDoc(collectionName: string, docId: string, data: Record<string, any>) {
    let col = this.collections.get(collectionName);
    if (!col) {
      col = new Map();
      this.collections.set(collectionName, col);
    }
    col.set(docId, structuredClone(data));
  }

  injectOneShotWriteFailure(collectionName: string, docId: string, errorMessage: string) {
    this.failOnceOnWrite = { collectionName, docId, errorMessage };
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

  async runTransaction<T>(fn: (tx: MeshWorkflowTransaction) => Promise<T>): Promise<T> {
    const run = async () => {
      const pendingWrites: { collectionName: string; docId: string; data?: Record<string, any>; merge: boolean; isDelete?: boolean }[] = [];
      const assertNoUndefinedDeep = (val: any, path: string): void => {
        if (val === undefined) {
          throw new Error(`Function Transaction.set() called with invalid data. Unsupported field value: undefined (${path})`);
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

      const tx: MeshWorkflowTransaction = {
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
        },
        delete: (collectionName, docId) => {
          pendingWrites.push({
            collectionName,
            docId,
            merge: false,
            isDelete: true
          });
        }
      };

      const result = await fn(tx);

      // Check one-shot failure injection BEFORE committing any writes in this transaction (atomic rollback)
      if (this.failOnceOnWrite) {
        const hit = pendingWrites.find(
          (w) =>
            w.collectionName === this.failOnceOnWrite!.collectionName &&
            w.docId === this.failOnceOnWrite!.docId
        );
        if (hit) {
          const msg = this.failOnceOnWrite.errorMessage;
          this.failOnceOnWrite = null;
          throw new Error(msg);
        }
      }

      // Atomic commit after callback succeeds
      for (const w of pendingWrites) {
        let col = this.collections.get(w.collectionName);
        if (w.isDelete) {
          col?.delete(w.docId);
          continue;
        }
        if (!col) {
          col = new Map();
          this.collections.set(w.collectionName, col);
        }
        if (w.merge && col.has(w.docId)) {
          col.set(w.docId, { ...col.get(w.docId)!, ...w.data! });
        } else {
          col.set(w.docId, w.data!);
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
// SYNTHETIC WORKBOOK BUILDERS (REPRODUCING EXACT REAL SAMPLE STRUCTURE)
// ============================================================================

const SAMPLE_13_MESH_REFS = [
  { code: "34340681C", desc: "MALLA CALEFACTADA CUERO SINTETICO C519", qty: 0 },
  { code: "34340689D", desc: "HEATING ELEMENT ASSY B479 STLINE FOR TEP", qty: 0 },
  { code: "34316011B", desc: "HEATING ELEMENT ASSY P33B SW", qty: 0 },
  { code: "R000B629B", desc: "HEATING-HOD PZ1D", qty: 0 },
  { code: "R000B630A", desc: "HOD PZ1D", qty: 110 },
  { code: "A025M750B", desc: "OV64/OV85 HEATING MATERIAL", qty: 0 },
  { code: "A025M751B", desc: "HEATING-HOD MAT OV64", qty: 0 },
  { code: "R001W189B", desc: "HEATING MAT HES+HOD L74 SW", qty: 0 },
  { code: "R000J601B", desc: "HEATING-HOD MAT CR3 SW", qty: 0 },
  { code: "R000J600C", desc: "HEATING MAT CR3 SW", qty: 0 },
  { code: "A026K122B", desc: "Heating Mat HES K9 MCM SW OVCTF", qty: 0 },
  { code: "R002W094A", desc: "HEATING MAT HES, K9 MCM SW OVCTF", qty: 0 },
  { code: "A026L577A", desc: "Heat Mat BJA ph2 Alpine", qty: 0 }
];

function buildRealSampleWorkbookBuffer(bookType: "biff8" | "xlsx"): Uint8Array {
  const wb = XLSX.utils.book_new();
  const sheetRows: any[][] = [];

  for (let i = 0; i < 14; i++) {
    sheetRows.push(new Array(12).fill(null));
  }
  sheetRows[3][1] = "PROFORMA EPP NATUR";
  sheetRows[5][1] = "Fatura Proforma N°:";
  sheetRows[5][2] = "A905220652";
  sheetRows[6][1] = "Data:";
  sheetRows[6][2] = "26/11/2026";
  sheetRows[7][1] = "Fornecedor:";
  sheetRows[7][2] = "JOÃO PIRES";

  const headerRow = new Array(12).fill(null);
  headerRow[2] = "Referencia";
  headerRow[6] = "Denominação";
  headerRow[9] = "Quantidade";
  sheetRows.push(headerRow);

  const makeLine = (ref: string, desc: string, qty: any) => {
    const r = new Array(12).fill(null);
    r[2] = ref;
    r[6] = desc;
    r[9] = qty;
    return r;
  };

  for (const m of SAMPLE_13_MESH_REFS) {
    sheetRows.push(makeLine(m.code, m.desc, m.qty));
  }

  // Catalog Softs (also tracked in Stock 1/2/3 alongside Meshes)
  sheetRows.push(makeLine("34340679A", "SOFT PARA CUERO SINTETICO C519", 0));
  sheetRows.push(makeLine("34340687B", "FOAM PAD SOFT B479 STLINE FOR TEP", 0));
  sheetRows.push(makeLine("R000J610A", "SOFT-FOAM CR3 SW", 0));

  // Known non-Mesh: Bezel
  sheetRows.push(makeLine("A015E335A", "BEZEL PSA GLOSS", 50));
  sheetRows.push(makeLine("A024H181B", "BEZEL OPEL MATTE", 0));
  sheetRows.push(makeLine("A025B907B", "BEZEL STELLANTIS", 0));

  // Known non-Mesh: Steering Wheels & Associated Leather
  sheetRows.push(makeLine("R000B637A", "PZ1D Black EGK9 HOD", 80));
  sheetRows.push(makeLine("R001H669A", "P2QO MCM HTD", 0));
  sheetRows.push(makeLine("34340664A", "SET MATERIAL SINTETICO C519", 120));
  sheetRows.push(makeLine("R000E487A", "LEATHER TRIM PZ1D", 60));
  sheetRows.push(makeLine("A026K881A", "NON-MESH STEERING WHEEL", 35));

  for (let i = 0; i < 74; i++) {
    const code = `COMP99${String(i + 1).padStart(3, "0")}A`;
    sheetRows.push(makeLine(code, `OTHER COMPONENT ${i + 1}`, 0));
  }

  const footerRow = new Array(12).fill(null);
  footerRow[6] = "TOTAL";
  footerRow[9] = 695;
  sheetRows.push(footerRow);

  const wsMain = XLSX.utils.aoa_to_sheet(sheetRows);
  XLSX.utils.book_append_sheet(wb, wsMain, "Proforma EPP Natur");

  const smRows: any[][] = [];
  for (let i = 0; i < 7; i++) smRows.push([]);
  smRows.push(["Malhas Aquecimento"]);
  for (const m of SAMPLE_13_MESH_REFS) {
    smRows.push([m.code, m.desc, m.qty]);
  }
  const wsSM = XLSX.utils.aoa_to_sheet(smRows);
  XLSX.utils.book_append_sheet(wb, wsSM, "Softs-Malhas");

  return new Uint8Array(XLSX.write(wb, { type: "array", bookType }));
}

function buildCustomWorkbookBuffer(
  sheetName: string,
  rows: any[][],
  bookType: "biff8" | "xlsx" = "xlsx"
): Uint8Array {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(rows);
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  return new Uint8Array(XLSX.write(wb, { type: "array", bookType }));
}

// ============================================================================
// TEST FIXTURES
// ============================================================================

const MANAGER_USER: User = {
  id: "user_gonzalo",
  username: "gonzalo",
  fullName: "MANAGER",
  role: "admin",
  pin: "9472"
};

const OPERATOR_USER: User = {
  id: "user_shifta",
  username: "shifta",
  fullName: "SHIFT A",
  role: "operator",
  pin: "1111"
};

function createSeededTestStore(): { store: InMemoryTransactionalStore; catalog: Reference[] } {
  const store = new InMemoryTransactionalStore();
  const catalog: Reference[] = DEFAULT_REFERENCES.map((r) => ({
    ...r,
    stock1: r.code === "R000B630A" ? 500 : r.code === "A025M750B" ? 300 : 100,
    stock2: 40,
    stock3: 25,
    currentStock: (r.code === "R000B630A" ? 500 : r.code === "A025M750B" ? 300 : 100) + 40 + 25
  }));
  for (const ref of catalog) {
    store.seedDoc("references", ref.code, ref);
  }
  // Seed isolated Bezel references (exact verified values) to prove Bezel stock is NEVER touched
  store.seedDoc("bezel_references", "A015E335A", { code: "A015E335A", stock1: 2199, stock2: 205, totalStock: 2404 });
  store.seedDoc("bezel_references", "A024H181B", { code: "A024H181B", stock1: 1163, stock2: 235, totalStock: 1398 });
  store.seedDoc("bezel_references", "A025B907B", { code: "A025B907B", stock1: 1005, stock2: 646, totalStock: 1651 });
  store.seedDoc("bezel_operations", "bezel-op-hist-1", { id: "bezel-op-hist-1", reference: "A015E335A", quantity: 100 });
  // Seed historical transaction & legacy invoice to prove zero historical modification
  store.seedDoc("transactions", "trans-hist-001", {
    id: "trans-hist-001",
    reference: "R000B630A",
    movementType: "STOCK 1 IN",
    stock: "Stock 1",
    quantity: 500,
    operatorName: "SHIFT A",
    timestamp: "2026-10-01T08:00:00.000Z"
  });
  store.seedDoc("invoices", "inv-legacy-001", {
    id: "inv-legacy-001",
    invoiceNumber: "LEG-001",
    status: "approved",
    totalQuantity: 500
  });
  return { store, catalog };
}

function buildKeystrokeSamples(text: string, intervalMs: number, startMs = 1000) {
  return Array.from(text).map((char, idx) => ({
    char,
    timestamp: startMs + idx * intervalMs
  }));
}

function makeScannedItem(
  id: string,
  reference: string,
  quantity: number,
  boxSerial?: string
): MeshExcelVerificationItem {
  return {
    id,
    reference,
    quantity,
    scannedAt: new Date().toISOString(),
    entryMethod: "scan",
    rawBarcode: boxSerial ? `${reference}|${quantity}|${boxSerial}` : `${reference}|Q${quantity}`,
    boxBarcode: boxSerial ? `${reference}|${quantity}|${boxSerial}` : `${reference}|Q${quantity}`,
    boxSerial
  };
}

// ============================================================================
// 33-SCENARIO ISOLATED OFFLINE REGRESSION TEST SUITE
// ============================================================================

async function runAllTests() {
  const results: { name: string; passed: boolean; error?: string }[] = [];

  async function test(name: string, fn: () => Promise<void>) {
    try {
      await fn();
      results.push({ name, passed: true });
      console.log(`  [PASS] ${name}`);
    } catch (err: any) {
      results.push({ name, passed: false, error: err?.message || String(err) });
      console.error(`  [FAIL] ${name}\n         ${err?.stack || err}`);
    }
  }

  console.log("\n=== Running Isolated Mesh Incoming Excel + Operator Double Verification Suite (33 Scenarios) ===\n");

  // ================= EXCEL PARSING (1 - 8) =================

  await test("1. [EXCEL] Real sample (.xls BIFF8 & .xlsx) extracts Proforma EPP Natur, 98 lines, 13 Mesh (R000B630A=110)", async () => {
    const { catalog } = createSeededTestStore();
    for (const fmt of ["biff8", "xlsx"] as const) {
      const ext = fmt === "biff8" ? "xls" : "xlsx";
      const parsed = await parseMeshExcelInvoice(
        { buffer: buildRealSampleWorkbookBuffer(fmt), filename: `A905220652- 27-11-2026 - JOÃO PIRES.${ext}` },
        catalog
      );
      assert.equal(parsed.valid, true);
      assert.equal(parsed.worksheetName, "Proforma EPP Natur");
      assert.equal(parsed.headerRowNumber, 15);
      assert.equal(parsed.totalInvoiceLinesScanned, 98);
      assert.equal(parsed.matchedPositiveMeshLines.length, 1);
      assert.equal(parsed.matchedPositiveMeshLines[0].reference, "R000B630A");
      assert.equal(parsed.matchedPositiveMeshLines[0].quantity, 110);
      assert.equal(parsed.matchedZeroMeshLines.length, 15);
    }
  });

  await test("2. [EXCEL] Dynamic header row & shifted columns detect any catalog Mesh references cleanly", async () => {
    const { catalog } = createSeededTestStore();
    const buf = buildCustomWorkbookBuffer("Proforma EPP Natur", [
      ["Fatura:", "B999888777"],
      ["Data:", "01/12/2026"],
      [],
      ["Referência", "Denominação", "Extra", "Unit", "Quantidade"],
      ["A025M750B", "OV64/OV85 HEATING MATERIAL", "", "UN", 45],
      ["34340681C", "MALLA CALEFACTADA", "", "UN", 30]
    ]);
    const parsed = await parseMeshExcelInvoice({ buffer: buf, filename: "B999888777.xlsx" }, catalog);
    assert.equal(parsed.valid, true);
    assert.equal(parsed.headerRowNumber, 4);
    assert.equal(parsed.matchedPositiveMeshLines.length, 2);
    assert.equal(parsed.totalPositiveMeshQuantity, 75);
  });

  await test("3. [EXCEL] Missing or renamed Proforma EPP Natur worksheet fails safely", async () => {
    const { catalog } = createSeededTestStore();
    const buf = buildCustomWorkbookBuffer("Sheet1", [
      ["Referencia", "Denominação", "Quantidade"],
      ["R000B630A", "HOD PZ1D", 110]
    ]);
    const parsed = await parseMeshExcelInvoice({ buffer: buf, filename: "wrong_sheet.xlsx" }, catalog);
    assert.equal(parsed.valid, false);
    assert.ok(parsed.blockingErrors[0].includes("Proforma EPP Natur"));
  });

  await test("4. [EXCEL] Authoritative worksheet date (26/11/2026) used and filename date mismatch (27-11-2026) flagged", async () => {
    const { catalog } = createSeededTestStore();
    const parsed = await parseMeshExcelInvoice(
      { buffer: buildRealSampleWorkbookBuffer("xlsx"), filename: "A905220652- 27-11-2026 - JOÃO PIRES.xlsx" },
      catalog
    );
    assert.equal(parsed.invoiceNumber, "A905220652");
    assert.equal(parsed.invoiceDate, "2026-11-26");
    assert.equal(parsed.filenameDate, "2026-11-27");
    assert.ok(parsed.dateDiscrepancyWarning);
  });

  await test("5. [EXCEL] Known non-Mesh items (Bezels, Steering Wheels, Leather/Plantillas) excluded accurately while Softs are tracked", async () => {
    const { catalog } = createSeededTestStore();
    const parsed = await parseMeshExcelInvoice(
      { buffer: buildRealSampleWorkbookBuffer("xlsx"), filename: "A905220652- 27-11-2026 - JOÃO PIRES.xlsx" },
      catalog
    );
    assert.equal(parsed.knownNonMeshRows.length, 8);
    assert.ok(parsed.matchedPositiveMeshLines.every((l) => l.reference === "R000B630A"));
  });

  await test("6. [EXCEL] Unknown/ambiguous references with deceptive HEATING/MAT descriptions flagged & NOT imported; Bezels excluded; Softs imported", async () => {
    const { catalog } = createSeededTestStore();
    const buf = buildCustomWorkbookBuffer("Proforma EPP Natur", [
      ["Fatura:", "A100200300", "Data:", "26/11/2026"],
      ["Referencia", "Denominação", "Quantidade"],
      ["FAKE9999X", "HEATING MAT FOAM MALLA CALEFACTADA", 90],
      ["A015E335A", "BEZEL PSA GLOSS", 50],
      ["34340679A", "SOFT PARA CUERO SINTETICO C519", 50],
      ["R000B630A", "HOD PZ1D", 25]
    ]);
    const parsed = await parseMeshExcelInvoice({ buffer: buf, filename: "A100200300.xlsx" }, catalog);
    assert.equal(parsed.valid, true);
    assert.equal(parsed.matchedPositiveMeshLines.length, 2);
    assert.deepEqual(
      parsed.matchedPositiveMeshLines.map((l) => [l.reference, l.quantity]),
      [
        ["34340679A", 50],
        ["R000B630A", 25]
      ]
    );
    assert.equal(parsed.unknownOrAmbiguousRows.length, 1);
    assert.equal(parsed.knownNonMeshRows.length, 1);
  });

  await test("7. [EXCEL] Invalid quantities (negative, text, fractional) and empty codes flagged as INVALID_ROW", async () => {
    const { catalog } = createSeededTestStore();
    const buf = buildCustomWorkbookBuffer("Proforma EPP Natur", [
      ["Fatura:", "A100200301", "Data:", "26/11/2026"],
      ["Referencia", "Denominação", "Quantidade"],
      ["R000B630A", "HOD PZ1D", -10],
      ["A025M750B", "OV64", "NOT_A_NUM"],
      ["34340681C", "MALLA", 12.5],
      ["", "ORPHAN LINE", 10],
      ["R000B629B", "HEATING-HOD PZ1D", 20]
    ]);
    const parsed = await parseMeshExcelInvoice({ buffer: buf, filename: "A100200301.xlsx" }, catalog);
    assert.equal(parsed.invalidRows.length, 4);
    assert.equal(parsed.matchedPositiveMeshLines.length, 1);
    assert.equal(parsed.matchedPositiveMeshLines[0].reference, "R000B629B");
  });

  await test("8. [EXCEL] Duplicate Mesh references within the same invoice are merged transparently", async () => {
    const { catalog } = createSeededTestStore();
    const buf = buildCustomWorkbookBuffer("Proforma EPP Natur", [
      ["Fatura:", "A100200302", "Data:", "26/11/2026"],
      ["Referencia", "Denominação", "Quantidade"],
      ["R000B630A", "HOD PZ1D", 60],
      ["R000B630A", "HOD PZ1D", 50]
    ]);
    const parsed = await parseMeshExcelInvoice({ buffer: buf, filename: "A100200302.xlsx" }, catalog);
    assert.equal(parsed.matchedPositiveMeshLines.length, 1);
    assert.equal(parsed.matchedPositiveMeshLines[0].quantity, 110);
    assert.equal(parsed.duplicateMeshRefNotices.length, 1);
  });

  // ================= MANAGER UPLOAD & PENDING CREATION (9 - 11) =================

  await test("9. [MANAGER] Uploading/parsing Excel invoice causes ZERO stock changes", async () => {
    const { store, catalog } = createSeededTestStore();
    const parsed = await parseMeshExcelInvoice(
      { buffer: buildRealSampleWorkbookBuffer("biff8"), filename: "A905220652- 27-11-2026 - JOÃO PIRES.xls" },
      catalog
    );
    assert.equal(parsed.valid, true);
    assert.equal(store.getSnapshot("references", "R000B630A")?.stock1, 500);
    assert.equal(store.getSnapshot("references", "R000B630A")?.stock2, 40);
    assert.equal(store.getSnapshot("references", "R000B630A")?.stock3, 25);
    assert.equal(store.listCollection("transactions").length, 1); // only pre-existing historical tx
  });

  await test("10. [MANAGER] Confirming Excel saves Pending Invoice with ZERO stock change, blocks Operator & duplicate/concurrent imports", async () => {
    const { store, catalog } = createSeededTestStore();
    const parsed = await parseMeshExcelInvoice(
      { buffer: buildRealSampleWorkbookBuffer("biff8"), filename: "A905220652- 27-11-2026 - JOÃO PIRES.xls" },
      catalog
    );

    await assert.rejects(
      () => confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: OPERATOR_USER }, store),
      /PERMISSION_DENIED/
    );

    const outcomes = await Promise.allSettled([
      confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store),
      confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store),
      confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store)
    ]);

    const fulfilled = outcomes.filter((r) => r.status === "fulfilled") as PromiseFulfilledResult<any>[];
    assert.equal(fulfilled.length, 1);
    const res = fulfilled[0].value;
    assert.equal(res.publicInvoice.workflowType, "MESH_EXCEL_DOUBLE_VERIFICATION");
    assert.equal(res.publicInvoice.status, "pending_operator");
    assert.equal(res.publicInvoice.stockPosted, false);
    assert.equal(res.privateInvoice.stockPostingStatus, "pending");
    assert.equal(res.stockOperationIds.length, 0);
    assert.equal(store.getSnapshot("references", "R000B630A")?.stock1, 500);
    assert.equal(store.listCollection("transactions").length, 1);

    const dup = await checkDuplicateMeshExcelInvoice(
      { invoiceNumber: "A905220652", supplier: "JOÃO PIRES", fileFingerprint: parsed.fileFingerprint },
      store
    );
    assert.equal(dup.isDuplicate, true);
    await assert.rejects(
      () => confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store),
      /DUPLICATE_IMPORT_BLOCKED/
    );
  });

  await test("11. [MANAGER -> OPERATOR] Pending invoice appears for Operator with Invoice #, Supplier, Date, Status and readable expected lines", async () => {
    const { store, catalog } = createSeededTestStore();
    const parsed = await parseMeshExcelInvoice(
      { buffer: buildRealSampleWorkbookBuffer("xlsx"), filename: "A905220652- 27-11-2026 - JOÃO PIRES.xlsx" },
      catalog
    );
    const { invoiceId } = await confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store);

    const pub = store.getSnapshot(MESH_EXCEL_PUBLIC_COLLECTION, invoiceId) as MeshExcelInvoicePublic;
    assertPublicInvoiceIsBlind(pub);
    assert.equal(pub.invoiceNumber, "A905220652");
    assert.equal(pub.supplier, "JOÃO PIRES");
    assert.equal(pub.invoiceDate, "2026-11-26");
    assert.equal(pub.status, "pending_operator");

    const expected = await fetchExpectedInvoiceForVerification(invoiceId, OPERATOR_USER, store);
    assert.ok(expected);
    assert.equal(expected!.expectedLines.length, 1);
    assert.equal(expected!.expectedLines[0].reference, "R000B630A");
    assert.equal(expected!.expectedLines[0].quantity, 110);
  });

  // ================= OPERATOR SCANNING & DOUBLE VERIFICATION (12 - 21) =================

  await test("12. [OPERATOR] Opening invoice marks operator_scanning (0 stock change) while keeping expectedLines immutable", async () => {
    const { store, catalog } = createSeededTestStore();
    const parsed = await parseMeshExcelInvoice(
      { buffer: buildRealSampleWorkbookBuffer("xlsx"), filename: "A905220652- 27-11-2026 - JOÃO PIRES.xlsx" },
      catalog
    );
    const { invoiceId } = await confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store);

    await markInvoiceOperatorScanning(invoiceId, OPERATOR_USER, store);
    const pubAfter = store.getSnapshot(MESH_EXCEL_PUBLIC_COLLECTION, invoiceId) as MeshExcelInvoicePublic;
    const privAfter = store.getSnapshot(MESH_EXCEL_PRIVATE_COLLECTION, invoiceId) as MeshExcelInvoicePrivate;
    assert.equal(pubAfter.status, "operator_scanning");
    assert.equal(pubAfter.stockPosted, false);
    assert.equal(privAfter.expectedLines[0].quantity, 110);
    assert.equal(store.getSnapshot("references", "R000B630A")?.stock1, 500);
  });

  await test("13. [OPERATOR] Hardware scan cadence rejects manual typing; 2-step & composite barcodes parse cleanly", async () => {
    const { catalog } = createSeededTestStore();
    assert.equal(validateHardwareScanCadence(buildKeystrokeSamples("R000B630A", 145)).isHardwareScan, false);
    assert.equal(validateHardwareScanCadence(buildKeystrokeSamples("+R000B630A", 14)).isHardwareScan, true);
    assert.equal(resolveCatalogReference("+R000B630A", catalog)?.cleanCode, "R000B630A");
    assert.equal(parseQuantityBarcode("Q55").quantity, 55);

    const step1 = parseBlindScanPayload({
      rawPayload: "+R000B630A",
      references: catalog,
      pendingReference: null,
      existingItems: [],
      expectedReferenceCodes: ["R000B630A"],
      nowMs: 1000
    });
    assert.equal(step1.kind, "pending_reference");
    assert.equal(step1.isUnexpectedRef, false);

    const step2 = parseBlindScanPayload({
      rawPayload: "Q55",
      references: catalog,
      pendingReference: step1.reference!,
      existingItems: [],
      expectedReferenceCodes: ["R000B630A"],
      lastScanInfo: { payload: "+R000B630A", timestamp: 1000 },
      nowMs: 1800
    });
    assert.equal(step2.kind, "complete_box");
    assert.equal(step2.reference?.code, "R000B630A");
    assert.equal(step2.quantity, 55);
  });

  await test("14. [OPERATOR] Multiple distinct physical boxes of the same reference accumulate accurately", async () => {
    const { catalog } = createSeededTestStore();
    const box1 = parseBlindScanPayload({
      rawPayload: "R000B630A|60|SN-BOX-01",
      references: catalog,
      pendingReference: null,
      existingItems: [],
      expectedReferenceCodes: ["R000B630A"],
      nowMs: 1000
    });
    assert.equal(box1.kind, "complete_box");
    const items = [makeScannedItem("s1", box1.reference!.code, box1.quantity!, box1.boxSerial)];

    const box2 = parseBlindScanPayload({
      rawPayload: "R000B630A|50|SN-BOX-02",
      references: catalog,
      pendingReference: null,
      existingItems: items,
      expectedReferenceCodes: ["R000B630A"],
      nowMs: 4000
    });
    assert.equal(box2.kind, "complete_box");
    items.push(makeScannedItem("s2", box2.reference!.code, box2.quantity!, box2.boxSerial));

    const comp = computeMeshExcelComparison(
      [{ reference: "R000B630A", description: "HOD PZ1D", quantity: 110, sourceRows: [20], occurrenceCount: 1 }],
      items,
      catalog
    );
    assert.equal(comp.isExactMatch, true);
    assert.equal(comp.rows[0].verifiedQty, 110);
    assert.equal(comp.rows[0].verifiedBoxCount, 2);
    assert.equal(comp.rows[0].remainingQty, 0);
  });

  await test("15. [OPERATOR] Duplicate physical box serial & rapid double-trigger scan are blocked", async () => {
    const { catalog } = createSeededTestStore();
    const dupSerial = parseBlindScanPayload({
      rawPayload: "R000B630A|55|SN-BOX-01",
      references: catalog,
      pendingReference: null,
      existingItems: [makeScannedItem("s1", "R000B630A", 55, "SN-BOX-01")],
      nowMs: 10000
    });
    assert.equal(dupSerial.kind, "error");
    assert.equal(dupSerial.errorType, "DUPLICATE_BARCODE");

    const rapidDup = parseBlindScanPayload({
      rawPayload: "R000B630A|55",
      references: catalog,
      pendingReference: null,
      existingItems: [],
      lastScanInfo: { payload: "R000B630A|55", timestamp: 10000 },
      nowMs: 10500
    });
    assert.equal(rapidDup.kind, "error");
    assert.equal(rapidDup.errorType, "DUPLICATE_BARCODE");
  });

  await test("16. [OPERATOR] Missing (Not Scanned) and Insufficient quantities detected accurately", async () => {
    const { catalog } = createSeededTestStore();
    const expected = [
      { reference: "R000B630A", description: "HOD PZ1D", quantity: 110, sourceRows: [1], occurrenceCount: 1 },
      { reference: "A025M750B", description: "OV64", quantity: 50, sourceRows: [2], occurrenceCount: 1 }
    ];
    const comp = computeMeshExcelComparison(expected, [makeScannedItem("s1", "R000B630A", 80)], catalog);
    assert.equal(comp.isExactMatch, false);
    assert.equal(comp.insufficientCount, 1);
    assert.equal(comp.missingCount, 1);
    const r1 = comp.rows.find((r) => r.reference === "R000B630A")!;
    const r2 = comp.rows.find((r) => r.reference === "A025M750B")!;
    assert.equal(r1.status, "insufficient");
    assert.equal(r1.remainingQty, 30);
    assert.equal(r1.difference, -30);
    assert.equal(r2.status, "missing");
    assert.equal(r2.remainingQty, 50);
    assert.equal(r2.difference, -50);
  });

  await test("17. [OPERATOR] Excess scanned quantity detected accurately", async () => {
    const { catalog } = createSeededTestStore();
    const expected = [
      { reference: "R000B630A", description: "HOD PZ1D", quantity: 110, sourceRows: [1], occurrenceCount: 1 }
    ];
    const comp = computeMeshExcelComparison(expected, [makeScannedItem("s1", "R000B630A", 130)], catalog);
    assert.equal(comp.isExactMatch, false);
    assert.equal(comp.excessCount, 1);
    assert.equal(comp.rows[0].status, "excess");
    assert.equal(comp.rows[0].remainingQty, 0);
    assert.equal(comp.rows[0].difference, 20);
  });

  await test("18. [OPERATOR] Unexpected Mesh reference not on Excel invoice is highlighted & flagged", async () => {
    const { catalog } = createSeededTestStore();
    const parsedScan = parseBlindScanPayload({
      rawPayload: "34340681C|25|SN-UNEXP-1",
      references: catalog,
      pendingReference: null,
      existingItems: [],
      expectedReferenceCodes: ["R000B630A"],
      nowMs: 5000
    });
    assert.equal(parsedScan.kind, "complete_box");
    assert.equal(parsedScan.isUnexpectedRef, true);

    const comp = computeMeshExcelComparison(
      [{ reference: "R000B630A", description: "HOD PZ1D", quantity: 110, sourceRows: [1], occurrenceCount: 1 }],
      [makeScannedItem("s1", "R000B630A", 110), makeScannedItem("s2", "34340681C", 25, "SN-UNEXP-1")],
      catalog
    );
    assert.equal(comp.unexpectedCount, 1);
    assert.equal(comp.rows.find((r) => r.reference === "34340681C")?.status, "unexpected");
  });

  await test("19. [OPERATOR] Invalid barcode & non-Mesh/non-Soft (Leather) reference rejected by scanner AND blocked from Stock 1 posting", async () => {
    const { store, catalog } = createSeededTestStore();
    const leatherRef: Reference = {
      id: "LEATH999A",
      code: "LEATH999A",
      description: "LEATHER TRIM TEST",
      materialType: "Leather",
      currentStock: 0,
      stock1: 0,
      stock2: 0,
      stock3: 0,
      lastUpdate: new Date().toISOString(),
      customer: "TEST"
    };
    const extendedCatalog = [...catalog, leatherRef];
    store.seedDoc("references", leatherRef.id, leatherRef);

    const nonMesh = parseBlindScanPayload({
      rawPayload: "LEATH999A",
      references: extendedCatalog,
      pendingReference: null,
      existingItems: [],
      nowMs: 1000
    });
    assert.equal(nonMesh.kind, "error");
    assert.equal(nonMesh.errorType, "NON_MESH_REFERENCE");

    // Soft catalog items MUST be accepted by the scanner!
    const softScan = parseBlindScanPayload({
      rawPayload: "34340679A",
      references: extendedCatalog,
      pendingReference: null,
      existingItems: [],
      nowMs: 3000
    });
    assert.equal(softScan.kind, "pending_reference");
    assert.equal(softScan.reference?.code, "34340679A");

    const invalid = parseBlindScanPayload({
      rawPayload: "UNKNOWN_XYZ_999",
      references: extendedCatalog,
      pendingReference: null,
      existingItems: [],
      nowMs: 5000
    });
    assert.equal(invalid.kind, "error");
    assert.equal(invalid.errorType, "INVALID_BARCODE");

    // Even if tampered items reach service layer, unknown & non-Mesh/non-Soft refs MUST be blocked!
    const parsed = await parseMeshExcelInvoice(
      { buffer: buildRealSampleWorkbookBuffer("xlsx"), filename: "A905220652- 27-11-2026 - JOÃO PIRES.xlsx" },
      catalog
    );
    const { invoiceId } = await confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store);

    await assert.rejects(
      () =>
        validateOperatorAndPostStock1(
          {
            invoiceId,
            actingUser: OPERATOR_USER,
            discrepancyAcknowledged: true,
            discrepancyNote: "Testing invalid ref",
            items: [makeScannedItem("bad1", "UNKNOWN_XYZ_999", 10)]
          },
          store
        ),
      /UNKNOWN_REFERENCE_BLOCKED/
    );

    await assert.rejects(
      () =>
        validateOperatorAndPostStock1(
          {
            invoiceId,
            actingUser: OPERATOR_USER,
            discrepancyAcknowledged: true,
            discrepancyNote: "Testing leather ref",
            items: [makeScannedItem("bad2", "LEATH999A", 10)]
          },
          store
        ),
      /NON_MESH_REFERENCE_BLOCKED/
    );
    assert.equal(store.getSnapshot("references", "R000B630A")?.stock1, 500);
  });

  await test("20. [OPERATOR] Live comparison totals computed accurately without ever auto-adjusting scanned qty to Excel", async () => {
    const { catalog } = createSeededTestStore();
    const expected = [
      { reference: "R000B630A", description: "HOD PZ1D", quantity: 200, sourceRows: [1], occurrenceCount: 1 },
      { reference: "A025M750B", description: "OV64", quantity: 100, sourceRows: [2], occurrenceCount: 1 }
    ];
    const items = [makeScannedItem("s1", "R000B630A", 180), makeScannedItem("s2", "A025M750B", 110)];
    const comp = computeMeshExcelComparison(expected, items, catalog);
    assert.equal(comp.totalExpectedQty, 300);
    assert.equal(comp.totalVerifiedQty, 290);
    assert.equal(comp.totalRemainingQty, 20);
    assert.equal(comp.overallDiscrepancy, -10);
    assert.equal(comp.rows.find((r) => r.reference === "R000B630A")?.verifiedQty, 180);
  });

  await test("21. [OPERATOR] Validation blocks manual entries, enforces discrepancy ack+note, and preserves scan removal correctionHistory", async () => {
    const { store, catalog } = createSeededTestStore();
    const parsed = await parseMeshExcelInvoice(
      { buffer: buildRealSampleWorkbookBuffer("xlsx"), filename: "A905220652- 27-11-2026 - JOÃO PIRES.xlsx" },
      catalog
    );
    const { invoiceId } = await confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store);

    // Block manual entryMethod
    await assert.rejects(
      () =>
        validateOperatorAndPostStock1(
          {
            invoiceId,
            actingUser: OPERATOR_USER,
            items: [{ id: "m1", reference: "R000B630A", quantity: 110, scannedAt: new Date().toISOString(), entryMethod: "manual" }]
          },
          store
        ),
      /SCAN_ONLY_VIOLATION/
    );

    // Block discrepancy without explicit acknowledgment
    await assert.rejects(
      () =>
        validateOperatorAndPostStock1(
          {
            invoiceId,
            actingUser: OPERATOR_USER,
            items: [makeScannedItem("s1", "R000B630A", 95)]
          },
          store
        ),
      /DISCREPANCY_ACKNOWLEDGMENT_REQUIRED/
    );

    // Block discrepancy without note
    await assert.rejects(
      () =>
        validateOperatorAndPostStock1(
          {
            invoiceId,
            actingUser: OPERATOR_USER,
            discrepancyAcknowledged: true,
            items: [makeScannedItem("s1", "R000B630A", 95)]
          },
          store
        ),
      /DISCREPANCY_NOTE_REQUIRED/
    );

    // Succeed with explicit ack + note + correctionHistory audit record
    const correction: MeshExcelScanCorrectionRecord = {
      id: "corr-1",
      removedItemId: "wrong-scan-1",
      reference: "34340681C",
      quantity: 20,
      removedBy: OPERATOR_USER.fullName,
      removedById: OPERATOR_USER.id,
      removedAt: new Date().toISOString(),
      reason: "Accidental scan of adjacent pallet"
    };
    const res = await validateOperatorAndPostStock1(
      {
        invoiceId,
        actingUser: OPERATOR_USER,
        items: [makeScannedItem("s1", "R000B630A", 95, "SN-95")],
        correctionHistory: [correction],
        discrepancyAcknowledged: true,
        discrepancyNote: "Supplier delivered 95 instead of 110"
      },
      store
    );
    assert.equal(res.publicInvoice.latestVerification?.correctionHistory?.length, 1);
    assert.equal(res.publicInvoice.latestVerification?.correctionHistory?.[0].reason, "Accidental scan of adjacent pallet");
    assert.equal(res.publicInvoice.latestVerification?.discrepancyAcknowledged, true);
  });

  // ================= STOCK 1 POSTING, IDEMPOTENCY & PARTIAL RECOVERY (22 - 29) =================

  await test("22. [STOCK] ZERO stock is modified before Operator final validation", async () => {
    const { store, catalog } = createSeededTestStore();
    const parsed = await parseMeshExcelInvoice(
      { buffer: buildRealSampleWorkbookBuffer("xlsx"), filename: "A905220652- 27-11-2026 - JOÃO PIRES.xlsx" },
      catalog
    );
    const { invoiceId } = await confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store);
    await markInvoiceOperatorScanning(invoiceId, OPERATOR_USER, store);
    assert.equal(store.getSnapshot("references", "R000B630A")?.stock1, 500);
    assert.equal(store.listCollection("transactions").length, 1);
  });

  await test("23. [STOCK] Exact match Operator validation adds scanned qty to Stock 1 with complete audit trail", async () => {
    const { store, catalog } = createSeededTestStore();
    const parsed = await parseMeshExcelInvoice(
      { buffer: buildRealSampleWorkbookBuffer("xlsx"), filename: "A905220652- 27-11-2026 - JOÃO PIRES.xlsx" },
      catalog
    );
    const { invoiceId } = await confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store);

    const res = await validateOperatorAndPostStock1(
      {
        invoiceId,
        actingUser: OPERATOR_USER,
        items: [makeScannedItem("b1", "R000B630A", 60, "SN-A1"), makeScannedItem("b2", "R000B630A", 50, "SN-A2")]
      },
      store
    );

    assert.equal(res.publicInvoice.status, "stock_posted");
    assert.equal(res.publicInvoice.stockPosted, true);
    assert.equal(res.privateInvoice.stockPostingStatus, "posted");
    assert.equal(res.approvedTotalQuantity, 110);
    assert.equal(store.getSnapshot("references", "R000B630A")?.stock1, 610);
    assert.equal(store.getSnapshot("references", "R000B630A")?.currentStock, 675);

    const tx = store.getSnapshot("transactions", res.stockOperationIds[0])!;
    assert.equal(tx.reference, "R000B630A");
    assert.equal(tx.invoiceNumber, "A905220652");
    assert.equal(tx.destinationStock, "Stock 1");
    assert.equal(tx.expectedQty, 110);
    assert.equal(tx.actualQty, 110);
    assert.equal(tx.difference, 0);
    assert.equal(tx.operatorName, "SHIFT A");
    assert.equal(tx.stock1Before, 500);
    assert.equal(tx.stock1After, 610);
  });

  await test("24. [STOCK] Discrepancy posts ACTUALLY SCANNED qty (+180), NEVER Excel expected qty (+200)", async () => {
    const { store, catalog } = createSeededTestStore();
    const buf = buildCustomWorkbookBuffer("Proforma EPP Natur", [
      ["Fatura:", "A777000111", "Data:", "28/11/2026"],
      ["Referencia", "Denominação", "Quantidade"],
      ["R000B630A", "HOD PZ1D", 200]
    ]);
    const parsed = await parseMeshExcelInvoice({ buffer: buf, filename: "A777000111.xlsx" }, catalog);
    const { invoiceId } = await confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store);

    const res = await validateOperatorAndPostStock1(
      {
        invoiceId,
        actingUser: OPERATOR_USER,
        items: [makeScannedItem("s1", "R000B630A", 100, "SN-1"), makeScannedItem("s2", "R000B630A", 80, "SN-2")],
        discrepancyAcknowledged: true,
        discrepancyNote: "20 PCS short on truck"
      },
      store
    );

    assert.equal(res.approvedTotalQuantity, 180);
    assert.equal(store.getSnapshot("references", "R000B630A")?.stock1, 680, "500 + 180 = 680 (NOT 700!)");
    const tx = store.getSnapshot("transactions", res.stockOperationIds[0])!;
    assert.equal(tx.expectedQty, 200);
    assert.equal(tx.actualQty, 180);
    assert.equal(tx.difference, -20);
  });

  await test("25. [STOCK] Stock 2 remains 100% UNCHANGED during and after Stock 1 posting", async () => {
    const { store, catalog } = createSeededTestStore();
    const parsed = await parseMeshExcelInvoice(
      { buffer: buildRealSampleWorkbookBuffer("xlsx"), filename: "A905220652- 27-11-2026 - JOÃO PIRES.xlsx" },
      catalog
    );
    const { invoiceId } = await confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store);
    await validateOperatorAndPostStock1(
      { invoiceId, actingUser: OPERATOR_USER, items: [makeScannedItem("b1", "R000B630A", 110)] },
      store
    );
    assert.equal(store.getSnapshot("references", "R000B630A")?.stock2, 40);
  });

  await test("26. [STOCK] Stock 3 remains 100% UNCHANGED during and after Stock 1 posting", async () => {
    const { store, catalog } = createSeededTestStore();
    const parsed = await parseMeshExcelInvoice(
      { buffer: buildRealSampleWorkbookBuffer("xlsx"), filename: "A905220652- 27-11-2026 - JOÃO PIRES.xlsx" },
      catalog
    );
    const { invoiceId } = await confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store);
    await validateOperatorAndPostStock1(
      { invoiceId, actingUser: OPERATOR_USER, items: [makeScannedItem("b1", "R000B630A", 110)] },
      store
    );
    assert.equal(store.getSnapshot("references", "R000B630A")?.stock3, 25);
  });

  await test("27. [IDEMPOTENCY] Concurrent / rapid double-click validations execute Stock 1 increment EXACTLY ONCE", async () => {
    const { store, catalog } = createSeededTestStore();
    const parsed = await parseMeshExcelInvoice(
      { buffer: buildRealSampleWorkbookBuffer("xlsx"), filename: "A905220652- 27-11-2026 - JOÃO PIRES.xlsx" },
      catalog
    );
    const { invoiceId } = await confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store);

    const outcomes = await Promise.allSettled([
      validateOperatorAndPostStock1({ invoiceId, actingUser: OPERATOR_USER, items: [makeScannedItem("c1", "R000B630A", 110)] }, store),
      validateOperatorAndPostStock1({ invoiceId, actingUser: OPERATOR_USER, items: [makeScannedItem("c2", "R000B630A", 110)] }, store),
      validateOperatorAndPostStock1({ invoiceId, actingUser: OPERATOR_USER, items: [makeScannedItem("c3", "R000B630A", 110)] }, store)
    ]);

    assert.equal(outcomes.filter((o) => o.status === "fulfilled").length, 1);
    assert.equal(outcomes.filter((o) => o.status === "rejected").length, 2);
    assert.equal(store.getSnapshot("references", "R000B630A")?.stock1, 610, "Must increment ONLY ONCE (500 + 110 = 610)");
  });

  await test("28. [IDEMPOTENCY] Refresh / retry / reopening already stock_posted invoice NEVER duplicates stock", async () => {
    const { store, catalog } = createSeededTestStore();
    const parsed = await parseMeshExcelInvoice(
      { buffer: buildRealSampleWorkbookBuffer("xlsx"), filename: "A905220652- 27-11-2026 - JOÃO PIRES.xlsx" },
      catalog
    );
    const { invoiceId } = await confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store);
    await validateOperatorAndPostStock1(
      { invoiceId, actingUser: OPERATOR_USER, items: [makeScannedItem("b1", "R000B630A", 110)] },
      store
    );

    assert.ok(store.getSnapshot(MESH_EXCEL_LOCK_COLLECTION, buildStockApprovalLockId(invoiceId)));

    await assert.rejects(
      () =>
        validateOperatorAndPostStock1(
          { invoiceId, actingUser: OPERATOR_USER, items: [makeScannedItem("b2", "R000B630A", 110)] },
          store
        ),
      /DUPLICATE_APPROVAL_BLOCKED/
    );

    await assert.rejects(
      () =>
        reviewMeshExcelVerification(
          { invoiceId, action: "rejected", actingUser: MANAGER_USER, reason: "Trying to reject posted invoice" },
          store
        ),
      /ACTION_BLOCKED/
    );

    assert.equal(store.getSnapshot("references", "R000B630A")?.stock1, 610);
  });

  await test("29. [PARTIAL FAILURE RECOVERY] Failure mid multi-ref posting marks needs_review (stockPosted=false); recovery skips Ref #1 via lock and posts Ref #2 cleanly", async () => {
    const { store, catalog } = createSeededTestStore();
    const buf = buildCustomWorkbookBuffer("Proforma EPP Natur", [
      ["Fatura:", "A999000029", "Data:", "30/11/2026"],
      ["Referencia", "Denominação", "Quantidade"],
      ["A025M750B", "OV64/OV85 HEATING MATERIAL", 40],
      ["R000B630A", "HOD PZ1D", 110]
    ]);
    const parsed = await parseMeshExcelInvoice({ buffer: buf, filename: "A999000029.xlsx" }, catalog);
    const { invoiceId } = await confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store);

    // Note: rows are sorted alphabetically -> A025M750B posts first, R000B630A posts second.
    // Inject a one-shot simulated transient failure on Ref #2 (R000B630A)!
    store.injectOneShotWriteFailure("references", "R000B630A", "SIMULATED_NETWORK_TIMEOUT_ON_REF_2");

    await assert.rejects(
      () =>
        validateOperatorAndPostStock1(
          {
            invoiceId,
            actingUser: OPERATOR_USER,
            items: [
              makeScannedItem("p1", "A025M750B", 40, "SN-P1"),
              makeScannedItem("p2", "R000B630A", 110, "SN-P2")
            ]
          },
          store
        ),
      /PARTIAL_STOCK_POST_FAILURE/
    );

    // Verify exact partial state: Ref #1 posted (300 -> 340), Ref #2 NOT posted (still 500), stockPosted MUST be FALSE!
    const pubMid = store.getSnapshot(MESH_EXCEL_PUBLIC_COLLECTION, invoiceId) as MeshExcelInvoicePublic;
    const privMid = store.getSnapshot(MESH_EXCEL_PRIVATE_COLLECTION, invoiceId) as MeshExcelInvoicePrivate;
    assert.equal(pubMid.status, "needs_review");
    assert.equal(pubMid.stockPosted, false);
    assert.deepEqual(pubMid.postedReferenceCodes, ["A025M750B"]);
    assert.equal(privMid.stockPostingStatus, "partial_failure");
    assert.ok(store.getSnapshot(MESH_EXCEL_LOCK_COLLECTION, buildStockRefPostLockId(invoiceId, "A025M750B")));
    assert.equal(store.getSnapshot(MESH_EXCEL_LOCK_COLLECTION, buildStockRefPostLockId(invoiceId, "R000B630A")), null);
    assert.equal(store.getSnapshot("references", "A025M750B")?.stock1, 340);
    assert.equal(store.getSnapshot("references", "R000B630A")?.stock1, 500);

    // Now run Safe Recovery -> Ref #1 MUST NOT double-increment (stays 340!), Ref #2 posts once (500 -> 610!)
    const recovered = await recoverPartialMeshExcelStockPosting({ invoiceId, actingUser: OPERATOR_USER }, store);
    assert.equal(recovered.publicInvoice.status, "stock_posted");
    assert.equal(recovered.publicInvoice.stockPosted, true);
    assert.equal(recovered.privateInvoice.stockPostingStatus, "posted");
    assert.equal(store.getSnapshot("references", "A025M750B")?.stock1, 340, "Already-posted Ref #1 MUST NOT duplicate!");
    assert.equal(store.getSnapshot("references", "R000B630A")?.stock1, 610, "Remaining Ref #2 posted cleanly!");
    assert.ok(store.getSnapshot(MESH_EXCEL_LOCK_COLLECTION, buildStockApprovalLockId(invoiceId)));

    // Calling recovery again MUST be blocked
    await assert.rejects(
      () => recoverPartialMeshExcelStockPosting({ invoiceId, actingUser: OPERATOR_USER }, store),
      /DUPLICATE_APPROVAL_BLOCKED/
    );
  });

  // ================= REGRESSION & DATA PROTECTION (30 - 33) =================

  await test("30. [REGRESSION] Uninvolved Mesh references retain exact original Stock 1, Stock 2, Stock 3 (never zeroed/overwritten)", async () => {
    const { store, catalog } = createSeededTestStore();
    const parsed = await parseMeshExcelInvoice(
      { buffer: buildRealSampleWorkbookBuffer("xlsx"), filename: "A905220652- 27-11-2026 - JOÃO PIRES.xlsx" },
      catalog
    );
    const { invoiceId } = await confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store);
    await validateOperatorAndPostStock1(
      { invoiceId, actingUser: OPERATOR_USER, items: [makeScannedItem("b1", "R000B630A", 110)] },
      store
    );

    const otherMesh = store.getSnapshot("references", "34340681C")!;
    assert.equal(otherMesh.stock1, 100);
    assert.equal(otherMesh.stock2, 40);
    assert.equal(otherMesh.stock3, 25);
    assert.equal(otherMesh.currentStock, 165);
  });

  await test("31. [REGRESSION] Bezel references (A015E335A, A024H181B, A025B907B) & bezel_operations remain 100% untouched", async () => {
    const { store, catalog } = createSeededTestStore();
    const parsed = await parseMeshExcelInvoice(
      { buffer: buildRealSampleWorkbookBuffer("xlsx"), filename: "A905220652- 27-11-2026 - JOÃO PIRES.xlsx" },
      catalog
    );
    const { invoiceId } = await confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store);
    await validateOperatorAndPostStock1(
      { invoiceId, actingUser: OPERATOR_USER, items: [makeScannedItem("b1", "R000B630A", 110)] },
      store
    );

    assert.deepEqual(store.getSnapshot("bezel_references", "A015E335A"), { code: "A015E335A", stock1: 2199, stock2: 205, totalStock: 2404 });
    assert.deepEqual(store.getSnapshot("bezel_references", "A024H181B"), { code: "A024H181B", stock1: 1163, stock2: 235, totalStock: 1398 });
    assert.deepEqual(store.getSnapshot("bezel_references", "A025B907B"), { code: "A025B907B", stock1: 1005, stock2: 646, totalStock: 1651 });
    assert.equal(store.listCollection("bezel_operations").length, 1);
  });

  await test("32. [REGRESSION] Historical transactions & legacy receiving invoices remain 100% untouched", async () => {
    const { store, catalog } = createSeededTestStore();
    const parsed = await parseMeshExcelInvoice(
      { buffer: buildRealSampleWorkbookBuffer("xlsx"), filename: "A905220652- 27-11-2026 - JOÃO PIRES.xlsx" },
      catalog
    );
    const { invoiceId } = await confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store);
    await validateOperatorAndPostStock1(
      { invoiceId, actingUser: OPERATOR_USER, items: [makeScannedItem("b1", "R000B630A", 110)] },
      store
    );

    assert.equal(store.getSnapshot("transactions", "trans-hist-001")?.quantity, 500);
    assert.equal(store.getSnapshot("invoices", "inv-legacy-001")?.totalQuantity, 500);
  });

  await test("33. [REGRESSION] Manager Reject & Recount on unposted pending invoices add 0 stock and preserve audit log", async () => {
    const { store, catalog } = createSeededTestStore();
    const parsed = await parseMeshExcelInvoice(
      { buffer: buildRealSampleWorkbookBuffer("xlsx"), filename: "A905220652- 27-11-2026 - JOÃO PIRES.xlsx" },
      catalog
    );
    const { invoiceId } = await confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store);

    const recounted = await reviewMeshExcelVerification(
      { invoiceId, action: "recount_requested", actingUser: MANAGER_USER, reason: "Recheck pallet labels" },
      store
    );
    assert.equal(recounted.status, "recount_requested");
    assert.equal(recounted.recountCount, 1);

    const rejected = await reviewMeshExcelVerification(
      { invoiceId, action: "rejected", actingUser: MANAGER_USER, reason: "Truck cancelled by supplier" },
      store
    );
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.stockPosted, false);
    assert.equal(store.getSnapshot("references", "R000B630A")?.stock1, 500);
    assert.equal(store.listCollection("transactions").length, 1);
  });

  await test("34. [FIRESTORE INTEGRITY] Deep undefined sanitization prevents Transaction.set() crash on optional nested fields", async () => {
    class MockSentinel { _methodName = "serverTimestamp"; }
    const sentinel = new MockSentinel();
    const dt = new Date("2026-12-01T00:00:00Z");
    const cleaned = cleanDocData({
      topUndef: undefined,
      keepNull: null,
      keepDate: dt,
      keepSentinel: sentinel,
      nested: { a: 1, b: undefined, arr: [{ x: 1, y: undefined }, undefined, { z: null }] }
    });
    assert.equal("topUndef" in cleaned, false);
    assert.equal(cleaned.keepNull, null);
    assert.equal(cleaned.keepDate, dt);
    assert.equal(cleaned.keepSentinel, sentinel);
    assert.equal(cleaned.nested.arr.length, 2);
    assert.equal("y" in cleaned.nested.arr[0], false);

    // Exact screenshot scenario: excess scanned item with undefined boxSerial & undefined correctionHistory
    const { store, catalog } = createSeededTestStore();
    const parsed = await parseMeshExcelInvoice(
      { buffer: buildRealSampleWorkbookBuffer("xlsx"), filename: "A905220647- 27-11-2026 - JOÃO PIRES.xlsx" },
      catalog
    );
    const { invoiceId } = await confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store);
    const itemWithUndefs: MeshExcelVerificationItem = {
      ...makeScannedItem("b-excess", "R000B630A", 550),
      boxSerial: undefined,
      rawBarcode: undefined,
    };
    const res = await validateOperatorAndPostStock1(
      {
        invoiceId,
        actingUser: OPERATOR_USER,
        items: [itemWithUndefs],
        correctionHistory: undefined,
        discrepancyAcknowledged: true,
        discrepancyNote: "Received 550 pcs; remaining references not on truck"
      },
      store
    );
    assert.equal(res.publicInvoice.status, "stock_posted");
    assert.equal(res.publicInvoice.stockPosted, true);
    assert.equal(res.privateInvoice.approvedLines.reduce((s, l) => s + l.approvedQty, 0), 550);
    assert.equal(store.getSnapshot("references", "R000B630A")?.stock1, 1050);
  });

  await test("35. [SECURITY] Strict scan-only guard rejects items with missing/undefined entryMethod", async () => {
    const { store, catalog } = createSeededTestStore();
    const parsed = await parseMeshExcelInvoice(
      { buffer: buildRealSampleWorkbookBuffer("xlsx"), filename: "A905220652- 27-11-2026 - JOÃO PIRES.xlsx" },
      catalog
    );
    const { invoiceId } = await confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store);
    const tamperedItem: any = {
      ...makeScannedItem("b-tamper", "R000B630A", 110),
      entryMethod: undefined
    };
    await assert.rejects(
      () =>
        validateOperatorAndPostStock1(
          {
            invoiceId,
            actingUser: OPERATOR_USER,
            items: [tamperedItem],
            discrepancyAcknowledged: true,
            discrepancyNote: "bypass attempt"
          },
          store
        ),
      /SCAN_ONLY_VIOLATION/
    );
    assert.equal(store.getSnapshot("references", "R000B630A")?.stock1, 500);
  });

  await test("36. [RECOVERY IDEMPOTENCY] Repeat partial-failure recovery never duplicates partial_recovery audit records", async () => {
    const { store, catalog } = createSeededTestStore();
    const buf = buildCustomWorkbookBuffer("Proforma EPP Natur", [
      ["Fatura:", "A999000036", "Data:", "30/11/2026"],
      ["Referencia", "Denominação", "Quantidade"],
      ["A025M750B", "OV64/OV85 HEATING MATERIAL", 40],
      ["R000B630A", "HOD PZ1D", 110]
    ]);
    const parsed = await parseMeshExcelInvoice({ buffer: buf, filename: "A999000036.xlsx" }, catalog);
    const { invoiceId } = await confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store);

    store.injectOneShotWriteFailure("references", "R000B630A", "Simulated crash on ref #2");
    await assert.rejects(() =>
      validateOperatorAndPostStock1(
        {
          invoiceId,
          actingUser: OPERATOR_USER,
          items: [
            makeScannedItem("r1", "A025M750B", 40, "SN-36-1"),
            makeScannedItem("r2", "R000B630A", 110, "SN-36-2")
          ]
        },
        store
      )
    );

    const rec1 = await recoverPartialMeshExcelStockPosting({ invoiceId, actingUser: MANAGER_USER }, store);
    assert.equal(rec1.publicInvoice.status, "stock_posted");
    assert.equal(rec1.publicInvoice.stockPosted, true);

    await assert.rejects(
      () => recoverPartialMeshExcelStockPosting({ invoiceId, actingUser: MANAGER_USER }, store),
      /already/i
    );

    const pub = store.getSnapshot(MESH_EXCEL_PUBLIC_COLLECTION, invoiceId) as MeshExcelInvoicePublic;
    const recoveryLogs = (pub.decisionHistory || []).filter((h) => h.action === "partial_recovery");
    assert.equal(recoveryLogs.length, 1);
    assert.equal(store.getSnapshot("references", "A025M750B")?.stock1, 340);
    assert.equal(store.getSnapshot("references", "R000B630A")?.stock1, 610);
  });

  await test("37. [MANAGER POST-SCAN EDIT] Adjusts Stock 1 delta atomically, preserves Stock 2/3, flags Modified After Scanning & logs audit tx", async () => {
    const { store, catalog } = createSeededTestStore();
    const parsed = await parseMeshExcelInvoice(
      { buffer: buildRealSampleWorkbookBuffer("xlsx"), filename: "A905220652- 27-11-2026 - JOÃO PIRES.xlsx" },
      catalog
    );
    const { invoiceId } = await confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store);

    // Operator scans 550 PCS by mistake (Excel had 110 PCS); Stock 1 starts at 500 -> becomes 1050
    await validateOperatorAndPostStock1(
      {
        invoiceId,
        actingUser: OPERATOR_USER,
        items: [makeScannedItem("err-box-1", "R000B630A", 550, "SN-ERR-1")],
        discrepancyAcknowledged: true,
        discrepancyNote: "Operator scanned wrong box count"
      },
      store
    );
    assert.equal(store.getSnapshot("references", "R000B630A")?.stock1, 1050);
    const s2Before = store.getSnapshot("references", "R000B630A")?.stock2;
    const s3Before = store.getSnapshot("references", "R000B630A")?.stock3;

    // Manager reduces posted quantity from 550 -> 300 (-250 PCS removed from Stock 1)
    const editDown = await editPostedMeshExcelReferenceQuantity(
      {
        invoiceId,
        reference: "R000B630A",
        newQuantity: 300,
        reason: "Operator scanned duplicate label",
        actingUser: MANAGER_USER
      },
      store
    );
    assert.equal(editDown.adjustment.oldQty, 550);
    assert.equal(editDown.adjustment.newQty, 300);
    assert.equal(editDown.adjustment.delta, -250);
    assert.equal(editDown.adjustment.stock1Before, 1050);
    assert.equal(editDown.adjustment.stock1After, 800);
    assert.equal(store.getSnapshot("references", "R000B630A")?.stock1, 800);
    assert.equal(store.getSnapshot("references", "R000B630A")?.stock2, s2Before);
    assert.equal(store.getSnapshot("references", "R000B630A")?.stock3, s3Before);
    assert.equal(editDown.publicInvoice.modifiedAfterScanning, true);
    assert.equal(editDown.publicInvoice.adjustedReferenceTotals?.["R000B630A"], 300);
    assert.equal(editDown.publicInvoice.postScanAdjustments?.length, 1);
    const txOut = store.getSnapshot("transactions", editDown.adjustment.transactionId);
    assert.ok(txOut);
    assert.equal(txOut.movementType, "STOCK 1 OUT");
    assert.equal(txOut.quantity, 250);
    assert.match(txOut.notes || "", /Modified After Scanning/);

    // Manager adjusts back up from 300 -> 320 (+20 PCS added to Stock 1)
    const editUp = await editPostedMeshExcelReferenceQuantity(
      {
        invoiceId,
        reference: "R000B630A",
        newQuantity: 320,
        reason: "Found 20 extra pieces in box",
        actingUser: MANAGER_USER
      },
      store
    );
    assert.equal(editUp.adjustment.delta, 20);
    assert.equal(store.getSnapshot("references", "R000B630A")?.stock1, 820);
    assert.equal(editUp.publicInvoice.adjustedReferenceTotals?.["R000B630A"], 320);
    assert.equal(editUp.publicInvoice.postScanAdjustments?.length, 2);
    const txIn = store.getSnapshot("transactions", editUp.adjustment.transactionId);
    assert.ok(txIn);
    assert.equal(txIn.movementType, "STOCK 1 IN");
    assert.equal(txIn.quantity, 20);
  });

  await test("38. [POST-SCAN EDIT SECURITY] Blocks Operators and rejects reductions that would make Stock 1 negative", async () => {
    const { store, catalog } = createSeededTestStore();
    const parsed = await parseMeshExcelInvoice(
      { buffer: buildRealSampleWorkbookBuffer("xlsx"), filename: "A905220652- 27-11-2026 - JOÃO PIRES.xlsx" },
      catalog
    );
    const { invoiceId } = await confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store);

    await validateOperatorAndPostStock1(
      {
        invoiceId,
        actingUser: OPERATOR_USER,
        items: [makeScannedItem("b-sec-1", "R000B630A", 110, "SN-SEC-1")]
      },
      store
    );

    // Operator cannot perform post-scan edit
    await assert.rejects(
      () =>
        editPostedMeshExcelReferenceQuantity(
          {
            invoiceId,
            reference: "R000B630A",
            newQuantity: 90,
            reason: "Unauthorized edit",
            actingUser: OPERATOR_USER
          },
          store
        ),
      /PERMISSION_DENIED/
    );

    // Simulate Stock 1 consumed down to 50 PCS so removing 110 PCS would go negative
    const refSnap = store.getSnapshot("references", "R000B630A")!;
    store.seedDoc("references", "R000B630A", { ...refSnap, stock1: 50, currentStock: 50 + (refSnap.stock2 || 0) + (refSnap.stock3 || 0) });

    await assert.rejects(
      () =>
        editPostedMeshExcelReferenceQuantity(
          {
            invoiceId,
            reference: "R000B630A",
            newQuantity: 0,
            reason: "Attempt negative stock",
            actingUser: MANAGER_USER
          },
          store
        ),
      /NEGATIVE_STOCK_BLOCKED/
    );
    assert.equal(store.getSnapshot("references", "R000B630A")?.stock1, 50);
  });

  await test("39. [DUPLICATE INVOICE GUARD] Blocks duplicate invoice numbers across invoices & mesh_excel_invoices (case/space insensitive)", async () => {
    assert.equal(normalizeInvoiceNumberKey("  a905 220652 "), "A905220652");

    const existingReceiving = [
      { id: "inv-1", invoiceNumber: "A905220652", status: "approved" as const, operator: "Shift A" },
      { id: "inv-2", invoiceNumber: "A905220699", status: "pending" as const, operator: "Shift B" },
      { id: "inv-3", invoiceNumber: "A905220600", status: "cancelled" as const, operator: "Shift A" }
    ];
    const existingMeshExcel = [
      { id: "mxl-1", invoiceNumber: "A905220647", status: "stock_posted" as const, stockPosted: true, confirmedBy: "Manager" },
      { id: "mxl-2", invoiceNumber: "A905220644", status: "pending_operator" as const, stockPosted: false, confirmedBy: "Manager" },
      { id: "mxl-3", invoiceNumber: "A905220601", status: "rejected" as const, stockPosted: false, confirmedBy: "Manager" }
    ];

    // 1. Approved invoice blocked even with lowercase / spaces
    const dupApproved = findDuplicateInvoiceMatch(" a905 220652 ", existingReceiving, existingMeshExcel);
    assert.equal(dupApproved.isDuplicate, true);
    assert.equal(dupApproved.source, "invoices");

    // 2. Posted Mesh Excel invoice blocked from manual Intake re-entry
    const dupPostedExcel = findDuplicateInvoiceMatch("a905220647", existingReceiving, existingMeshExcel);
    assert.equal(dupPostedExcel.isDuplicate, true);
    assert.equal(dupPostedExcel.source, "mesh_excel_invoices");
    assert.equal(dupPostedExcel.isPendingExcelVerification, false);

    // 3. Pending Mesh Excel invoice blocked from manual Intake & flagged for Pending Verification redirect
    const dupPendingExcel = findDuplicateInvoiceMatch("A905220644", existingReceiving, existingMeshExcel);
    assert.equal(dupPendingExcel.isDuplicate, true);
    assert.equal(dupPendingExcel.isPendingExcelVerification, true);
    assert.equal(dupPendingExcel.existingId, "mxl-2");

    // 4. Same active pending invoice allowed when continuing scans on itself, blocked when creating a 2nd record
    const selfContinue = findDuplicateInvoiceMatch("A905220699", existingReceiving, existingMeshExcel, {
      excludeInvoiceId: "inv-2",
      allowSamePendingInvoiceNumber: true
    });
    assert.equal(selfContinue.isDuplicate, false);
    const secondPending = findDuplicateInvoiceMatch("A905220699", existingReceiving, existingMeshExcel, {
      excludeInvoiceId: "inv-new-duplicate"
    });
    assert.equal(secondPending.isDuplicate, true);

    // 5. Cancelled/Rejected invoices do not block legitimate re-entry
    assert.equal(findDuplicateInvoiceMatch("A905220600", existingReceiving, existingMeshExcel).isDuplicate, false);
    assert.equal(findDuplicateInvoiceMatch("A905220601", existingReceiving, existingMeshExcel).isDuplicate, false);
  });

  await test("40. [CROSS-COLLECTION DUPLICATE] Blocks Excel import if invoice number already exists in invoices register", async () => {
    const { store, catalog } = createSeededTestStore();
    // Seed an already-approved receiving invoice with number A905220652
    store.seedDoc("invoices", "inv-existing-652", {
      id: "inv-existing-652",
      invoiceNumber: "A905220652",
      status: "approved",
      operator: "Shift A"
    });

    const parsed = await parseMeshExcelInvoice(
      { buffer: buildRealSampleWorkbookBuffer("xlsx"), filename: "A905220652- 27-11-2026 - JOÃO PIRES.xlsx" },
      catalog
    );

    const dupCheck = await checkDuplicateMeshExcelInvoice(
      {
        invoiceNumber: parsed.invoiceNumber,
        supplier: parsed.supplier,
        fileFingerprint: parsed.fileFingerprint
      },
      store
    );
    assert.equal(dupCheck.isDuplicate, true);
    assert.ok(dupCheck.reasons.some((r) => r.includes("Incoming Invoices Register")));

    await assert.rejects(
      () => confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store),
      /DUPLICATE_IMPORT_BLOCKED/
    );
  });

  await test("41. [REAL PROFORMA A905220672] Extracts BOTH R002W094A (980 Mesh) & R001L200A (304 Soft), fixes 12/2/2026 date & avoids 'Factura Proforma:' supplier", async () => {
    const { store, catalog } = createSeededTestStore();
    // Simulate live DB where R001L200A is classified as materialType: "Soft"
    const liveCatalog = catalog.map((r) =>
      r.code === "R001L200A"
        ? { ...r, materialType: "Soft" as const, description: "SOFT-FOAM K9 MCM OVCTF" }
        : r
    );
    store.seedDoc("references", "R001L200A", {
      ...store.getSnapshot("references", "R001L200A")!,
      materialType: "Soft",
      description: "SOFT-FOAM K9 MCM OVCTF",
      stock1: 100,
      stock2: 0,
      stock3: 0,
      currentStock: 100
    });

    const proformaRows: any[][] = [
      ["Template Rev.", "14/07/2026", null, null, null, null, null, null, null, null],
      [null, "NIF: 8211067", null, null, null, null, null, null, null, null],
      ["275016", "Cod. Fornecedor", "Factura Proforma:", "A905220672", null, "12/2/2026", "Expedido desde:", "V. NOVA CERVEIRA", "Destino", "EPP"],
      [],
      ["Referencia", null, "G REMESSA", "Data", "Denominação", null, "Quantidade", "Preço", "Importe", "Origem"],
      ["34290430C", null, 2493441145, "12/2/2026", "VOL PU NO REBARBADO V316 MOM HEAT STEP2", null, 108, 25.99, 2806.56, "Portugal"],
      ["A029M156A", null, 2493441145, "12/2/2026", "K9 MCM PEUGEOT LTH HTD PADD FOAM INJECT", null, 312, 27.15, 8471.17, "Portugal"],
      ["R002W102A", null, 2493441145, "12/2/2026", "FOAM INJECTED TEP HEATED K9 MCM OVCTF", null, 528, 9.52, 5025.50, "Portugal"],
      ["R002W180A", null, 2493441145, "12/2/2026", "FOAM INJECTED TEP HEAT PADD K9 MCM OVCTF", null, 264, 9.49, 2505.91, "Portugal"],
      ["R004A549A", null, 2493441145, "12/2/2026", "SW K9 MCM PEUGEOT TEP VERSION INJECTED", null, 234, 9.61, 2248.41, "Portugal"],
      ["R000G200B", null, 2493441145, "12/2/2026", "SW P2QO MCA FOAMED (INJECTED)", null, 70, 11.13, 779.35, "Portugal"],
      ["34323368B", null, 2493441145, "12/2/2026", "VOL PU NO REBARBADO BJA RSA Leather +PAD", null, 156, 14.44, 2251.98, "Portugal"],
      ["R003A499A", null, 2493441145, "12/2/2026", "SET PLANTILLAS S/PRECOSER K9 MCM PEUGEOT", null, 800, 2.61, 2088.00, "Itália"],
      ["R003A180A", null, 2493441145, "12/2/2026", "SET PLANTILLA S/PREC CAL K9 MCM OVCTF", null, 450, 3.20, 1438.38, "Itália"],
      ["R003W395A", null, 2493441145, "12/2/2026", "CJTO PLANT S/PREC TEP SOFT K9 MCM OVCTF", null, 800, 3.01, 2405.60, "Itália"],
      ["A026F720A", null, 2493441145, "12/2/2026", "SET PLANT S/PREC MainstTEP1 PADD HJB PH2", null, 270, 3.08, 831.01, "Itália"],
      ["R002W094A", null, 2493441145, "12/2/2026", "HEATING MAT HES, K9 MCM SW OVCTF", null, 980, 13.93, 13651.40, "Alemanha"],
      [" R001L200A\u00A0", null, 2493441145, "12/2/2026", "SOFT-FOAM K9 MCM OVCTF", null, 304.00000000000006, 1.98, 601.92, "França"]
    ];

    const buf = buildCustomWorkbookBuffer("Proforma EPP Natur", proformaRows);
    const parsed = await parseMeshExcelInvoice(
      { buffer: buf, filename: "A905220672 03-12-2026 - TRANSREN.xlsx" },
      liveCatalog
    );

    assert.equal(parsed.valid, true);
    assert.equal(parsed.invoiceNumber, "A905220672");
    assert.equal(parsed.invoiceDate, "2026-12-02");
    assert.equal(parsed.supplier, "TRANSREN");
    assert.notEqual(parsed.supplier, "Factura Proforma:");
    assert.equal(parsed.matchedPositiveMeshLines.length, 2);
    assert.deepEqual(
      parsed.matchedPositiveMeshLines.map((l) => [l.reference, l.quantity]),
      [
        ["R001L200A", 304],
        ["R002W094A", 980]
      ]
    );
    assert.equal(parsed.totalPositiveMeshQuantity, 1284);
    // All 11 PU cores & Plantillas must be cleanly classified as known non-Mesh with 0 false-alarm unknowns
    assert.equal(parsed.knownNonMeshRows.length, 11);
    assert.equal(parsed.unknownOrAmbiguousRows.length, 0);
    assert.equal(parsed.invalidRows.length, 0);

    // Confirm pending + operator scans BOTH R002W094A and R001L200A (Soft) + posts Stock 1 cleanly
    const saved = await confirmAndPostMeshExcelInvoice({ parseResult: parsed, actingUser: MANAGER_USER }, store);
    const posted = await validateOperatorAndPostStock1(
      {
        invoiceId: saved.invoiceId,
        actingUser: OPERATOR_USER,
        items: [
          makeScannedItem("box-m1", "R002W094A", 980, "SN-M1"),
          makeScannedItem("box-s1", "R001L200A", 152, "SN-S1"),
          makeScannedItem("box-s2", "R001L200A", 152, "SN-S2")
        ]
      },
      store
    );
    assert.equal(posted.approvedTotalQuantity, 1284);
    assert.equal(store.getSnapshot("references", "R001L200A")?.stock1, 404);

    // Zero-stock-impact delete removes invoice & locks WITHOUT touching Stock 1!
    const stock1BeforeDelete = store.getSnapshot("references", "R001L200A")?.stock1;
    const delRes = await deleteMeshExcelInvoiceWithoutStockImpact(
      { invoiceId: saved.invoiceId, actingUser: MANAGER_USER },
      store
    );
    assert.equal(delRes.invoiceNumber, "A905220672");
    assert.equal(store.getSnapshot("references", "R001L200A")?.stock1, stock1BeforeDelete);
    assert.equal(store.getSnapshot(MESH_EXCEL_PUBLIC_COLLECTION, saved.invoiceId), null);
    assert.equal(store.getSnapshot(MESH_EXCEL_PRIVATE_COLLECTION, saved.invoiceId), null);

    // After deletion, re-checking duplicates allows re-uploading the same invoice cleanly
    const dupAfterDel = await checkDuplicateMeshExcelInvoice(
      { invoiceNumber: parsed.invoiceNumber, supplier: parsed.supplier, fileFingerprint: parsed.fileFingerprint },
      store
    );
    assert.equal(dupAfterDel.isDuplicate, false);
  });

  await test("42. [100% EXTRACTION HARDENING] All 18 Mesh+Soft refs, stale !ref, formula errors (#N/A != 42), and Softs-Malhas missing-catalog alert", async () => {
    const { catalog } = createSeededTestStore();
    const wb = XLSX.utils.book_new();

    const rows: any[][] = [
      ["Factura Proforma:", "A905220999", "06/12/2026", "Expedido desde:", "V. NOVA CERVEIRA"],
      ["Referencia", "Denominação", "Quantidade"]
    ];

    // Add ALL 18 catalog references (14 Mesh + 4 Soft) with varied real-world Excel formatting
    let expectedSum = 0;
    catalog.forEach((ref, idx) => {
      const qty = (idx + 1) * 100;
      expectedSum += qty;
      const codeCell =
        idx === 0
          ? ` ${ref.code}* `
          : idx === 1
            ? `${ref.code}\u00A0`
            : ref.code;
      const qtyCell =
        idx === 0
          ? `${qty} PCS`
          : idx === 11
            ? "1.200" // European thousands format for 1200
            : qty;
      rows.push([codeCell, ref.description, qtyCell]);
    });

    // Add a formula-error row (#N/A has cell.v === 42 in SheetJS!) — MUST be flagged invalid, NEVER 42 PCS!
    const errRowIdx = rows.length;
    rows.push(["R002W094A", "HEATING MAT FORMULA ERROR", null]);

    // Add a brand-new uncataloged code that appears on Softs-Malhas sheet — MUST be flagged for Manager review!
    rows.push(["R999NEW01A", "VOL PU TRICKY NEW CODE ON SOFTS-MALHAS", 250]);

    const ws = XLSX.utils.aoa_to_sheet(rows);
    // Inject real SheetJS formula error cell on errRowIdx, col 2 (C)
    const errCellAddr = XLSX.utils.encode_cell({ r: errRowIdx, c: 2 });
    ws[errCellAddr] = { t: "e", v: 42, w: "#N/A" };
    XLSX.utils.book_append_sheet(wb, ws, "Proforma EPP Natur");

    // Add Softs-Malhas sheet listing R999NEW01A so cross-check catches it
    const smSheet = XLSX.utils.aoa_to_sheet([
      ["Malhas Aquecimento"],
      ["R002W094A", "HEATING MAT"],
      ["R999NEW01A", "NEW HEATING MAT"],
      ["Total"],
      ["Softs"],
      ["R001L200A", "SOFT-FOAM"]
    ]);
    XLSX.utils.book_append_sheet(wb, smSheet, "Softs-Malhas");

    const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
    const parsed = await parseMeshExcelInvoice(
      { buffer: buf, filename: "A905220999 06-12-2026 - TRANSREN.xlsx" },
      catalog
    );

    assert.equal(parsed.valid, true);
    assert.equal(parsed.matchedPositiveMeshLines.length, catalog.length);
    assert.equal(parsed.totalPositiveMeshQuantity, expectedSum);
    // Formula error #N/A must be caught as INVALID_ROW and NEVER turned into +42 PCS!
    assert.equal(parsed.invalidRows.length, 1);
    assert.ok(String(parsed.invalidRows[0].rawQuantity).includes("#N/A"));
    // R999NEW01A listed on Softs-Malhas must stay in unknownOrAmbiguousRows AND softsMalhasCrossCheck
    assert.equal(parsed.unknownOrAmbiguousRows.length, 1);
    assert.equal(parsed.unknownOrAmbiguousRows[0].normalizedReference, "R999NEW01A");
    assert.ok(parsed.softsMalhasCrossCheck?.codesInSheetNotInCatalog.includes("R999NEW01A"));
  });

  const passedCount = results.filter((r) => r.passed).length;
  const failedCount = results.length - passedCount;
  console.log(`\n=== Test Summary: ${passedCount}/${results.length} PASSED, ${failedCount} FAILED ===\n`);
  if (failedCount > 0) {
    process.exit(1);
  }
}

runAllTests().catch((err) => {
  console.error("Fatal test runner error:", err);
  process.exit(1);
});
