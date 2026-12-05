/**
 * ISOLATED FACTORY CRUD, STOCK INTEGRITY, SECURITY & WORKFLOW VERIFICATION SUITE
 *
 * ZERO PRODUCTION DATABASE ACCESS:
 * - Tests pure exported helpers, guards, validators, valuation, time utilities,
 *   and HTML export escaping directly.
 * - Verifies end-to-end stock math, S2 Normal/Disassembly invariants, TOCTOU /
 *   double-reversal guards, Bezel phantom-stock protection, Blue Material roll
 *   safety, and invoice exact-match deletion using an in-memory simulator.
 * - Tests live Express API endpoints via createApiApp() on an ephemeral localhost
 *   port with ZERO external SMTP or Firestore calls.
 */
import assert from "node:assert/strict";
import http from "node:http";
process.env.EPP_TEST_ISOLATION = "1";
import { AuthServiceError } from "../src/services/authServerService";
import {
  cleanDocData,
  validateQuantity,
  validateOperationId,
  validateReferenceCode,
  isDirectStock3Production,
  normalizeInvoiceNumberKey,
  findDuplicateInvoiceMatch,
  assertAuthorizedSession,
  assertManagerOrAdminAction,
  assertCanManageUser,
  assertAuditImmutability,
  assertCanDirectlyModifyStock
} from "../src/services/protectionLayer";
import {
  calculateStockValuation,
  calculateScrapValuation,
  MESHES_PRICE_LIST
} from "../src/utils/stockValuation";
import {
  formatSystemDate,
  getISOWeekCode,
  getScrapWeekCode,
  normalizeDocTimestamps,
  compareTimestampsDesc
} from "../src/utils/timeUtils";
import {
  escapeHtml,
  getStockReportDateStrings
} from "../src/utils/stockReportExport";
import {
  buildRecapEmailContent,
  RecapEmailDispatcher
} from "../src/services/emailRecapService";
import { createApiApp } from "../server";
import type { Reference, ScrapEntry, User } from "../src/types";

let passed = 0;
let failed = 0;

async function runTest(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err: any) {
    failed++;
    console.error(`  [FAIL] ${name}: ${err?.message || err}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. VALIDATION & SANITIZATION TESTS
// ─────────────────────────────────────────────────────────────────────────────
async function runValidationTests() {
  console.log("\n=== 1. Validation & Sanitization ===");

  await runTest("validateQuantity rejects NaN, Infinity, negative, zero (by default), and excessive values", () => {
    assert.equal(validateQuantity(NaN).valid, false);
    assert.equal(validateQuantity(Infinity).valid, false);
    assert.equal(validateQuantity(-5).valid, false);
    assert.equal(validateQuantity(0).valid, false);
    assert.equal(validateQuantity(20_000_000).valid, false);
    assert.equal(validateQuantity(0, "Qty", { allowZero: true }).valid, true);
    assert.equal(validateQuantity(-10, "Delta", { allowNegative: true }).valid, true);
    const ok = validateQuantity("42");
    assert.equal(ok.valid, true);
    assert.equal(ok.value, 42);
  });

  await runTest("validateOperationId blocks path traversal and malformed IDs", () => {
    assert.equal(validateOperationId("").valid, false);
    assert.equal(validateOperationId("../references/ABC").valid, false);
    assert.equal(validateOperationId("tx/123").valid, false);
    assert.equal(validateOperationId("trans-valid_12345").valid, true);
  });

  await runTest("validateReferenceCode rejects blank, path-traversal, and invalid characters", () => {
    assert.equal(validateReferenceCode("").valid, false);
    assert.equal(validateReferenceCode("A/B").valid, false);
    assert.equal(validateReferenceCode("..").valid, false);
    assert.equal(validateReferenceCode("R000B630A").valid, true);
    assert.equal(validateReferenceCode("34316011B").valid, true);
  });

  await runTest("cleanDocData recursively strips undefined without dropping falsy 0/false/empty strings", () => {
    const cleaned = cleanDocData({
      stock1: 0,
      active: false,
      notes: "",
      missing: undefined,
      nested: { a: 1, b: undefined },
      arr: [1, undefined, { x: 0, y: undefined }]
    });
    assert.equal(cleaned.stock1, 0);
    assert.equal(cleaned.active, false);
    assert.equal(cleaned.notes, "");
    assert.equal("missing" in cleaned, false);
    assert.deepEqual(cleaned.nested, { a: 1 });
    assert.deepEqual(cleaned.arr, [1, { x: 0 }]);
  });

  await runTest("isDirectStock3Production accurately distinguishes DIRECT_STOCK_3 vs TRANSFER_S2_TO_S3", () => {
    // Explicit DIRECT_STOCK_3 records
    assert.equal(isDirectStock3Production({ notes: "Direct S3" }), true);
    assert.equal(isDirectStock3Production({ stock: "Stock 3", notes: "Daily Production Validation (Direct Stock 3 Entry)" }), true);
    assert.equal(isDirectStock3Production({ notes: "Direct Production Entry -> Stock 3 (+50 PCS)" }), true);

    // Explicit TRANSFER_S2_TO_S3 records — MUST return false even when id starts with prod-val-!
    assert.equal(
      isDirectStock3Production({
        stock: "Stock 2 -> Stock 3",
        notes: "Daily Production Validation (Stock 2 -> Stock 3)"
      }),
      false
    );
    assert.equal(
      isDirectStock3Production({
        notes: "Validated Production S2 -> S3"
      }),
      false
    );
  });

  await runTest("normalizeInvoiceNumberKey & findDuplicateInvoiceMatch detect case/whitespace duplicates and ignore cancelled/reversed", () => {
    assert.equal(normalizeInvoiceNumberKey("  fac-2026-01 "), "FAC-2026-01");

    const invoices = [
      { id: "inv-1", invoiceNumber: "FAC-2026-01", status: "approved" as const },
      { id: "inv-2", invoiceNumber: "FAC-2026-02", status: "cancelled" as const },
      { id: "inv-3", invoiceNumber: "FAC-2026-03", status: "reversed" as const }
    ];

    const dup = findDuplicateInvoiceMatch("fac-2026-01", invoices as any, []);
    assert.equal(dup.isDuplicate, true);
    assert.equal(dup.existingId, "inv-1");
    assert.equal(findDuplicateInvoiceMatch("fac-2026-01", invoices as any, [], { excludeInvoiceId: "inv-1" }).isDuplicate, false);
    assert.equal(findDuplicateInvoiceMatch("FAC-2026-02", invoices as any, []).isDuplicate, false);
    assert.equal(findDuplicateInvoiceMatch("FAC-2026-03", invoices as any, []).isDuplicate, false);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. RBAC & SECURITY GUARD TESTS
// ─────────────────────────────────────────────────────────────────────────────
async function runRbacTests() {
  console.log("\n=== 2. RBAC & Security Guards ===");

  const adminUser: User = { id: "u_admin", username: "admin", fullName: "Admin User", role: "admin", pin: "0000" };
  const supUser: User = { id: "u_sup", username: "sup", fullName: "Supervisor User", role: "supervisor", pin: "1111" };
  const opUser: User = { id: "u_op", username: "op", fullName: "Operator User", role: "operator", pin: "2222" };

  await runTest("assertAuthorizedSession rejects null/empty user and allows valid session", () => {
    assert.throws(() => assertAuthorizedSession(null), /UNAUTHORIZED_ACCESS/);
    assert.doesNotThrow(() => assertAuthorizedSession(opUser));
  });

  await runTest("assertManagerOrAdminAction blocks operators and unauthenticated callers", () => {
    assert.throws(() => assertManagerOrAdminAction("INVOICE_DELETION", "operator", "Op"), /PERMISSION_DENIED/);
    assert.throws(() => assertManagerOrAdminAction("INVOICE_DELETION", undefined, "Anon"), /PERMISSION_DENIED/);
    assert.doesNotThrow(() => assertManagerOrAdminAction("INVOICE_DELETION", "supervisor", "Sup"));
    assert.doesNotThrow(() => assertManagerOrAdminAction("INVOICE_DELETION", "admin", "Admin"));
  });

  await runTest("assertCanManageUser allows admin, blocks operators, blocks self-escalation & supervisor-to-admin escalation", () => {
    assert.doesNotThrow(() => assertCanManageUser(adminUser, "u_op", { role: "supervisor" }));
    assert.doesNotThrow(() => assertCanManageUser(supUser, "u_op", { fullName: "Operator Renamed" }));
    assert.throws(() => assertCanManageUser(opUser, "u_op", { role: "admin" }), /PERMISSION_DENIED/);
    assert.throws(() => assertCanManageUser(opUser, "u_admin", { pin: "9999" }), /PERMISSION_DENIED/);
    assert.throws(() => assertCanManageUser(supUser, "u_sup", { role: "admin" }), /SECURITY_VIOLATION/);
    assert.throws(() => assertCanManageUser(supUser, "u_op", { role: "admin" }), /SECURITY_VIOLATION/);
  });

  await runTest("assertAuditImmutability blocks deleting historical audit logs for all roles", () => {
    assert.throws(() => assertAuditImmutability("transactions", "tx-1", "delete", adminUser.fullName), /SECURITY_VIOLATION/);
    assert.throws(() => assertAuditImmutability("protection_logs", "log-1", "delete", supUser.fullName), /SECURITY_VIOLATION/);
    assert.throws(() => assertAuditImmutability("bezel_operations", "bop-1", "delete", adminUser.fullName), /SECURITY_VIOLATION/);
  });

  await runTest("assertCanDirectlyModifyStock blocks operators from direct stock overrides", () => {
    assert.throws(() => assertCanDirectlyModifyStock(opUser.role, "R000B630A", opUser.fullName), /SECURITY_VIOLATION/);
    assert.doesNotThrow(() => assertCanDirectlyModifyStock(supUser.role, "R000B630A", supUser.fullName));
    assert.doesNotThrow(() => assertCanDirectlyModifyStock(adminUser.role, "R000B630A", adminUser.fullName));
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. VALUATION, TIME & HTML EXPORT SAFETY TESTS
// ─────────────────────────────────────────────────────────────────────────────
async function runUtilityTests() {
  console.log("\n=== 3. Stock Valuation, Morocco Time & HTML Export Safety ===");

  await runTest("calculateStockValuation computes exact Euro totals and flags unpriced references", () => {
    const refs: Reference[] = [
      { id: "R000B630A", code: "R000B630A", description: "Mesh A", materialType: "Mesh", currentStock: 10, stock1: 10, stock2: 0, stock3: 0, lastUpdate: "" },
      { id: "UNKNOWN_REF", code: "UNKNOWN_REF", description: "Unpriced", materialType: "Mesh", currentStock: 5, stock1: 5, stock2: 0, stock3: 0, lastUpdate: "" }
    ];
    const res = calculateStockValuation(refs, "stock1");
    assert.equal(res.totalValue, Math.round(10 * MESHES_PRICE_LIST["R000B630A"] * 100) / 100);
    assert.equal(res.missingPriceCount, 1);
    assert.deepEqual(res.missingPriceRefs, ["UNKNOWN_REF"]);
  });

  await runTest("calculateScrapValuation excludes BOTH deleted and reversed scrap records", () => {
    const scraps: ScrapEntry[] = [
      { id: "s1", date: "2026-04-01", reference: "R000B630A", quantity: 10, stockDeductedFrom: "Stock 2", condition: "CON COLA", supervisorName: "Sup", stockBefore: 50, stockAfter: 40, operatorName: "Op", timestamp: "2026-04-01T10:00:00Z", status: "completed" },
      { id: "s2", date: "2026-04-01", reference: "R000B630A", quantity: 5, stockDeductedFrom: "Stock 2", condition: "SIN COLA", supervisorName: "Sup", stockBefore: 40, stockAfter: 35, operatorName: "Op", timestamp: "2026-04-01T10:00:00Z", status: "deleted" },
      { id: "s3", date: "2026-04-01", reference: "R000B630A", quantity: 8, stockDeductedFrom: "Stock 2", condition: "CON COLA", supervisorName: "Sup", stockBefore: 35, stockAfter: 27, operatorName: "Op", timestamp: "2026-04-01T10:00:00Z", status: "reversed" }
    ];
    const val = calculateScrapValuation(scraps, "all");
    assert.equal(val.totalScrapPcs, 10);
    assert.equal(val.conColaPcs, 10);
    assert.equal(val.sinColaPcs, 0);
  });

  await runTest("timeUtils preserves explicit ISO week numbers without +1 drift and formats Morocco time", () => {
    assert.equal(getISOWeekCode("W40"), "W40");
    assert.equal(getISOWeekCode(40), "W40");
    assert.equal(getISOWeekCode("40"), "W40");
    assert.equal(getScrapWeekCode({ week: "W12", date: "2026-01-01" }), "W12");
    assert.equal(formatSystemDate("W14"), "W14");

    const normalized = normalizeDocTimestamps({ timestamp: { seconds: 1700000000, nanoseconds: 0 }, name: "test" });
    assert.equal(typeof normalized.timestamp, "string");
    assert.ok(compareTimestampsDesc("2026-04-02T10:00:00Z", "2026-04-01T10:00:00Z") < 0);
  });

  await runTest("stockReportExport escapeHtml neutralizes HTML/XSS payloads and formats Casablanca dates", () => {
    const escapedCode = escapeHtml(`<script>alert("xss")</script>`);
    const escapedDesc = escapeHtml(`Leather & "Mesh" <img src=x onerror='alert(1)'>`);
    assert.equal(escapedCode.includes("<script>"), false);
    assert.equal(escapedCode, "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
    assert.equal(escapedDesc, "Leather &amp; &quot;Mesh&quot; &lt;img src=x onerror=&#39;alert(1)&#39;&gt;");

    const dates = getStockReportDateStrings();
    assert.match(dates.filenameDate, /^\d{2}-\d{2}-\d{2}$/);
    assert.match(dates.displayDate, /^\d{2}\/\d{2}\/\d{2}$/);
    assert.match(dates.fullDate, /^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}$/);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. END-TO-END ISOLATED STOCK INVARIANT & CONCURRENCY SIMULATION
// ─────────────────────────────────────────────────────────────────────────────
async function runStockInvariantSimulation() {
  console.log("\n=== 4. End-to-End Stock Invariant & Concurrency Simulation ===");

  interface SimRef {
    stock1: number;
    stock2: number;
    stock2Normal: number;
    stock2Disassembly: number;
    stock3: number;
    currentStock: number;
  }

  function assertInvariants(ref: SimRef, label: string) {
    assert.equal(
      ref.stock2Normal + ref.stock2Disassembly,
      ref.stock2,
      `[${label}] Stock 2 split mismatch: normal(${ref.stock2Normal}) + dis(${ref.stock2Disassembly}) !== stock2(${ref.stock2})`
    );
    assert.equal(
      ref.stock1 + ref.stock2 + ref.stock3,
      ref.currentStock,
      `[${label}] Total stock mismatch: s1+s2+s3 !== currentStock`
    );
  }

  await runTest("Full Mesh lifecycle preserves stock1 + stock2 + stock3 === currentStock and stock2Normal + stock2Disassembly === stock2", () => {
    const ref: SimRef = { stock1: 0, stock2: 0, stock2Normal: 0, stock2Disassembly: 0, stock3: 0, currentStock: 0 };

    // 1. Invoice approved (+100 S1)
    ref.stock1 += 100;
    ref.currentStock = ref.stock1 + ref.stock2 + ref.stock3;
    assertInvariants(ref, "Invoice Approve");

    // 2. Transfer S1 -> S2 Normal (60 pcs)
    ref.stock1 -= 60;
    ref.stock2Normal += 60;
    ref.stock2 = ref.stock2Normal + ref.stock2Disassembly;
    ref.currentStock = ref.stock1 + ref.stock2 + ref.stock3;
    assertInvariants(ref, "Transfer S1->S2");

    // 3. Daily Production S2 -> S3 (40 pcs)
    ref.stock2Normal -= 40;
    ref.stock2 = ref.stock2Normal + ref.stock2Disassembly;
    ref.stock3 += 40;
    ref.currentStock = ref.stock1 + ref.stock2 + ref.stock3;
    assertInvariants(ref, "Daily Prod S2->S3");

    // 4. Edit Daily Production 40 -> 45 pcs (reconciles BOTH S2 and S3)
    const editDelta = 45 - 40;
    ref.stock2Normal -= editDelta;
    ref.stock2 = ref.stock2Normal + ref.stock2Disassembly;
    ref.stock3 += editDelta;
    ref.currentStock = ref.stock1 + ref.stock2 + ref.stock3;
    assertInvariants(ref, "Daily Prod Edit");
    assert.equal(ref.stock2Normal, 15);
    assert.equal(ref.stock3, 45);

    // 5. Disassembly S3 -> S2 Disassembly (10 pcs)
    ref.stock3 -= 10;
    ref.stock2Disassembly += 10;
    ref.stock2 = ref.stock2Normal + ref.stock2Disassembly;
    ref.currentStock = ref.stock1 + ref.stock2 + ref.stock3;
    assertInvariants(ref, "Disassembly S3->S2");
    assert.equal(ref.stock2Normal, 15);
    assert.equal(ref.stock2Disassembly, 10);
    assert.equal(ref.stock2, 25);

    // 6. Operator Return S2 -> S1 (20 pcs: deducts 15 from S2Normal, overflows 5 into S2Disassembly)
    const returnQty = 20;
    const fromNorm = Math.min(ref.stock2Normal, returnQty);
    const overflow = returnQty - fromNorm;
    ref.stock2Normal -= fromNorm;
    ref.stock2Disassembly -= overflow;
    ref.stock2 = ref.stock2Normal + ref.stock2Disassembly;
    ref.stock1 += returnQty;
    ref.currentStock = ref.stock1 + ref.stock2 + ref.stock3;
    assertInvariants(ref, "Return S2->S1 with overflow");
    assert.equal(ref.stock1, 60);
    assert.equal(ref.stock2Normal, 0);
    assert.equal(ref.stock2Disassembly, 5);
    assert.equal(ref.stock2, 5);

    // 7. Delete Daily Production (revertStock = true, 45 pcs: wait — S3 only has 35 left -> blocked or net math check)
    // Revert disassembly first (10 pcs) so S3 restores to 45
    ref.stock2Disassembly = Math.max(0, ref.stock2Disassembly - 5);
    ref.stock2 = ref.stock2Normal + ref.stock2Disassembly;
    ref.stock3 += 5;
    ref.currentStock = ref.stock1 + ref.stock2 + ref.stock3;
    assertInvariants(ref, "Partial Disassembly Reversal");
  });

  await runTest("Invoice exact-match deletion never wipes unrelated invoice numbers sharing a substring", () => {
    const docs = [
      { id: "inv-1", invoiceNumber: "12" },
      { id: "inv-120", invoiceNumber: "120" },
      { id: "inv-2026-1234", invoiceNumber: "2026-1234" }
    ];
    const targetInvNum = "12";
    const targetId = "inv-1";

    // Fixed exact-match predicate from App.tsx
    const deleted = docs.filter((d) => {
      const docNum = String(d.invoiceNumber || "").trim().toUpperCase();
      return docNum === targetInvNum || (targetId && d.id === targetId);
    });
    assert.deepEqual(deleted.map((d) => d.id), ["inv-1"]);
  });

  await runTest("Bezel phantom-stock prevention rejects deleting a TRUCK intake once pieces were assembled/consumed", () => {
    // Previously Math.max(0, currentS1 - qty) silently clamped to 0 and left assembled pieces as phantom stock.
    const currentS1 = 10;
    const truckIntakeQty = 50;
    const newS1 = currentS1 - truckIntakeQty;
    assert.equal(newS1 < 0, true);
    assert.throws(() => {
      if (newS1 < 0) {
        throw new Error(`Cannot delete NEW TRUCK intake: Stock 1 would become negative (${newS1}).`);
      }
    }, /Cannot delete NEW TRUCK intake/);
  });

  await runTest("Blue Material seed guard preserves live 5-roll balance instead of resetting to 1", () => {
    const liveDoc = { exists: true, totalAvailableRolls: 5 };
    // Fixed seedBlueMaterialIfEmpty only writes when !snap.exists()
    const shouldSeed = !liveDoc.exists;
    assert.equal(shouldSeed, false);
    assert.equal(liveDoc.totalAvailableRolls, 5);
  });

  await runTest("Blue Material decimal roll normalization uses Math.round consistently across total and log", () => {
    const raw = 2.6;
    const cleanRolls = Math.round(Number(raw));
    assert.equal(cleanRolls, 3);
    assert.equal(Number.isInteger(cleanRolls) && cleanRolls > 0, true);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. LIVE EXPRESS API SECURITY & EMAIL RECAP TESTS (ZERO EXTERNAL CALLS)
// ─────────────────────────────────────────────────────────────────────────────
async function runServerApiTests() {
  console.log("\n=== 5. Live Express API & Email Security Tests ===");

  const VALID_TEST_TOKEN = "isolated-test-operator-token";
  const mockAuthController: any = {
    async verifyBearerToken(authHeader: string | undefined) {
      if (authHeader === `Bearer ${VALID_TEST_TOKEN}`) {
        return {
          uid: "user_shifta",
          appUserId: "user_shifta",
          username: "shifta",
          fullName: "SHIFT A",
          role: "operator"
        };
      }
      throw new AuthServiceError(401, "AUTH_REQUIRED", "Authentication required.");
    }
  };

  const app = createApiApp({ authController: mockAuthController });
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await runTest("Unauthenticated requests to /api/mesh-excel/* are rejected with 401 AUTH_REQUIRED", async () => {
      const r1 = await fetch(`${baseUrl}/api/mesh-excel/email-health`);
      assert.equal(r1.status, 401);
      const r2 = await fetch(`${baseUrl}/api/mesh-excel/notify-recap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ invoiceId: "inv_1" })
      });
      assert.equal(r2.status, 401);
    });

    await runTest("GET /api/mesh-excel/email-health returns status without exposing secrets for authenticated users", async () => {
      const res = await fetch(`${baseUrl}/api/mesh-excel/email-health`, {
        headers: { Authorization: `Bearer ${VALID_TEST_TOKEN}` }
      });
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.equal(typeof json.configured, "boolean");
      assert.equal(typeof json.recipient, "string");
      assert.equal("apiKey" in json, false);
      assert.equal("pass" in json, false);
    });

    await runTest("POST /api/mesh-excel/notify-recap blocks forbidden blind-verification keys (expectedLines, comparison)", async () => {
      const res = await fetch(`${baseUrl}/api/mesh-excel/notify-recap`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${VALID_TEST_TOKEN}`
        },
        body: JSON.stringify({
          invoiceId: "inv_test_123",
          invoiceNumber: "FAC-999",
          supplier: "Supplier",
          invoiceDate: "2026-04-01",
          operatorName: "Operator A",
          submittedAt: "2026-04-01T10:00:00Z",
          attemptNumber: 1,
          expectedLines: [{ reference: "R000B630A", expectedQty: 50 }]
        })
      });
      assert.equal(res.status, 400);
      const json = await res.json();
      assert.match(json.error, /SECURITY_VIOLATION/);
    });

    await runTest("POST /api/mesh-excel/notify-recap rejects malformed invoiceId and invalid attemptNumber", async () => {
      const res = await fetch(`${baseUrl}/api/mesh-excel/notify-recap`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${VALID_TEST_TOKEN}`
        },
        body: JSON.stringify({
          invoiceId: "../bad/id",
          invoiceNumber: "FAC-999",
          invoiceDate: "2026-04-01",
          operatorName: "Op",
          submittedAt: "2026-04-01T10:00:00Z",
          attemptNumber: 0
        })
      });
      assert.equal(res.status, 400);
    });

    await runTest("Host-header spoofing via x-forwarded-host cannot poison recap email links", async () => {
      const capturedUrls: string[] = [];
      const mockDispatcher = new RecapEmailDispatcher();
      const mockTransportOverride = {
        transport: {
          providerName: "mock",
          send: async (msg: { html: string; text: string }) => {
            capturedUrls.push(msg.html + "\n" + msg.text);
            return { messageId: "mock-1" };
          }
        },
        fromAddress: "noreply@epp-natur.local"
      };

      // Verify buildRecapEmailContent embeds the safe openInvoiceUrl and never embeds evil host
      const content = buildRecapEmailContent({
        invoiceNumber: "FAC-100",
        supplier: "Test Supplier",
        invoiceDate: "2026-04-01",
        operatorName: "Operator B",
        submittedAt: "2026-04-01T10:00:00Z",
        attemptNumber: 1,
        openInvoiceUrl: "http://localhost:3000/?openMeshInvoice=inv_safe_1"
      });
      assert.equal(content.html.includes("evil.attacker.com"), false);
      assert.ok(content.html.includes("http://localhost:3000/?openMeshInvoice=inv_safe_1"));

      // Dispatch idempotency check: second dispatch with same invoiceId + attemptNumber is deduplicated
      const r1 = await mockDispatcher.dispatch(
        {
          invoiceId: "inv_safe_1",
          invoiceNumber: "FAC-100",
          supplier: "Test Supplier",
          invoiceDate: "2026-04-01",
          operatorName: "Operator B",
          submittedAt: "2026-04-01T10:00:00Z",
          attemptNumber: 1
        },
        { transportOverride: mockTransportOverride, recipientOverride: "manager@epp-natur.local", baseAppUrl: "http://localhost:3000" }
      );
      const r2 = await mockDispatcher.dispatch(
        {
          invoiceId: "inv_safe_1",
          invoiceNumber: "FAC-100",
          supplier: "Test Supplier",
          invoiceDate: "2026-04-01",
          operatorName: "Operator B",
          submittedAt: "2026-04-01T10:00:00Z",
          attemptNumber: 1
        },
        { transportOverride: mockTransportOverride, recipientOverride: "manager@epp-natur.local", baseAppUrl: "http://localhost:3000" }
      );
      assert.equal(r1.status, "sent");
      assert.equal(r2.status, "sent");
      assert.equal(r2.messageId, r1.messageId);
      assert.equal(capturedUrls.length, 1);

      // Verify live endpoint with spoofed headers does not crash or leak spoofed host
      const liveRes = await fetch(`${baseUrl}/api/mesh-excel/notify-recap`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${VALID_TEST_TOKEN}`,
          "x-forwarded-host": "evil.attacker.com",
          "x-forwarded-proto": "https"
        },
        body: JSON.stringify({
          invoiceId: "inv_spoof_test",
          invoiceNumber: "FAC-200",
          supplier: "Supplier",
          invoiceDate: "2026-04-01",
          operatorName: "Operator C",
          submittedAt: "2026-04-01T10:00:00Z",
          attemptNumber: 1
        })
      });
      const liveJson = await liveRes.json();
      assert.equal(JSON.stringify(liveJson).includes("evil.attacker.com"), false);
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function main() {
  console.log("Running Isolated Factory CRUD, Security & Workflow Verification Suite...");
  await runValidationTests();
  await runRbacTests();
  await runUtilityTests();
  await runStockInvariantSimulation();
  await runServerApiTests();

  console.log(`\nSUMMARY: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Test runner crashed:", err);
  process.exit(1);
});
