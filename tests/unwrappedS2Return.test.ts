/**
 * Isolated Business Logic Verification Suite — Operator RETURN (S3 -> Unwrapped S2)
 * & Normal S2 vs Unwrapped S2 Consistency
 *
 * ZERO production Firestore writes. Runs strictly in memory with EPP_TEST_ISOLATION=1.
 * Exercises actual exported functions from `src/services/protectionLayer.ts`.
 */

import assert from "node:assert/strict";
import {
  applyStockDeltasToReferenceState,
  buildReturnS3ToUnwrappedS2Spec,
  computeTransactionEditDeltas,
  computeTransactionReversalDeltas,
  isReturnS3ToUnwrappedS2Transaction,
  acquireProtectedOperationGuard,
  completeProtectedOperationGuard,
  clearProtectedOperationGuardsForTest
} from "../src/services/protectionLayer";
import type { Reference, InventoryTransaction } from "../src/types";

let passed = 0;
let failed = 0;

async function runTest(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (err: any) {
    failed++;
    console.error(`  ❌ ${name}`);
    console.error(`     ${err?.stack || err?.message || err}`);
  }
}

/**
 * In-memory atomic ledger simulating Firestore transactions using the EXACT
 * exported logic from `src/services/protectionLayer.ts`.
 */
class InMemoryFactoryLedger {
  references = new Map<string, Reference>();
  transactions = new Map<string, InventoryTransaction>();

  seedReference(ref: Reference) {
    this.references.set(ref.code.toUpperCase(), { ...ref });
  }

  getRef(code: string): Reference {
    const r = this.references.get(code.toUpperCase());
    if (!r) throw new Error(`Reference ${code} not found`);
    return r;
  }

  assertInvariants(code: string) {
    const r = this.getRef(code);
    const norm = r.stock2Normal ?? 0;
    const unwrapped = r.stock2Disassembly ?? 0;
    assert.equal(r.stock2, norm + unwrapped, `Invariant violated: stock2 (${r.stock2}) !== Normal S2 (${norm}) + Unwrapped S2 (${unwrapped})`);
    assert.equal(
      r.currentStock,
      r.stock1 + r.stock2 + r.stock3,
      `Invariant violated: currentStock (${r.currentStock}) !== S1 (${r.stock1}) + S2 (${r.stock2}) + S3 (${r.stock3})`
    );
    assert.ok(r.stock1 >= 0 && r.stock2 >= 0 && norm >= 0 && unwrapped >= 0 && r.stock3 >= 0, "Stock balances must never go negative");
  }

  async executeReturnS3ToUnwrappedS2(
    refCode: string,
    qty: number,
    operatorName: string,
    notes?: string,
    idempotencyKey?: string,
    simulatedDelayMs = 0
  ): Promise<{ deduplicated: boolean; tx?: InventoryTransaction }> {
    const spec = buildReturnS3ToUnwrappedS2Spec(refCode, qty, operatorName, notes, idempotencyKey);
    const guard = acquireProtectedOperationGuard(spec.idempotencyKey);
    if (guard.status === "duplicate") {
      return { deduplicated: true, tx: guard.cachedResult };
    }

    let succeeded = false;
    let committedTx: InventoryTransaction | undefined;
    try {
      if (simulatedDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, simulatedDelayMs));
      }
      const code = spec.deltas[0].reference;
      const cur = this.getRef(code);
      const next = applyStockDeltasToReferenceState(cur, spec.deltas, {
        refCode: code,
        operationType: spec.operationType,
        allowNegativeStock: false,
        clampToZeroOnNegative: false
      });

      this.references.set(code, {
        ...cur,
        stock1: next.s1After,
        stock2: next.s2After,
        stock2Normal: next.s2NormalAfter,
        stock2Disassembly: next.s2DisassemblyAfter,
        stock3: next.s3After,
        currentStock: next.totalAfter
      });

      const baseTx = spec.transactions[0];
      committedTx = {
        ...baseTx,
        stock1Before: next.s1Before,
        stock1After: next.s1After,
        stock2Before: next.s2Before,
        stock2After: next.s2After,
        stock3Before: next.s3Before,
        stock3After: next.s3After
      };
      this.transactions.set(committedTx.id, committedTx);
      succeeded = true;
      return { deduplicated: false, tx: committedTx };
    } finally {
      completeProtectedOperationGuard(spec.idempotencyKey, committedTx, succeeded);
    }
  }

  editTransaction(txId: string, newQty: number, operatorName: string, reason: string) {
    const tx = this.transactions.get(txId);
    if (!tx) throw new Error("Transaction not found");
    if (String(tx.status || "").toUpperCase() === "REVERSED") {
      throw new Error("Cannot modify an operation that has been reversed.");
    }
    const { deltas, strictNonNegative } = computeTransactionEditDeltas(tx, newQty);
    const code = deltas[0].reference;
    const cur = this.getRef(code);
    const next = applyStockDeltasToReferenceState(cur, deltas, {
      refCode: code,
      operationType: "OPERATION_EDIT",
      clampToZeroOnNegative: !strictNonNegative
    });
    this.references.set(code, {
      ...cur,
      stock1: next.s1After,
      stock2: next.s2After,
      stock2Normal: next.s2NormalAfter,
      stock2Disassembly: next.s2DisassemblyAfter,
      stock3: next.s3After,
      currentStock: next.totalAfter
    });
    this.transactions.set(txId, {
      ...tx,
      quantity: newQty,
      status: "edited",
      lastModifiedBy: operatorName,
      notes: `${tx.notes || ""} | Edited to ${newQty}: ${reason}`
    });
  }

  reverseTransaction(txId: string, operatorName: string, reason: string) {
    const tx = this.transactions.get(txId);
    if (!tx) throw new Error("Transaction not found");
    if (String(tx.status || "").toUpperCase() === "REVERSED") {
      throw new Error("This operation has already been reversed.");
    }
    const { deltas, strictNonNegative } = computeTransactionReversalDeltas(tx);
    const code = deltas[0].reference;
    const cur = this.getRef(code);
    const next = applyStockDeltasToReferenceState(cur, deltas, {
      refCode: code,
      operationType: "OPERATION_REVERSE",
      clampToZeroOnNegative: !strictNonNegative
    });
    this.references.set(code, {
      ...cur,
      stock1: next.s1After,
      stock2: next.s2After,
      stock2Normal: next.s2NormalAfter,
      stock2Disassembly: next.s2DisassemblyAfter,
      stock3: next.s3After,
      currentStock: next.totalAfter
    });
    this.transactions.set(txId, {
      ...tx,
      status: "REVERSED",
      reversedBy: operatorName,
      reversalReason: reason
    });
  }
}

async function main() {
  assert.equal(process.env.EPP_TEST_ISOLATION, "1", "EPP_TEST_ISOLATION=1 must be set");
  console.log("\n🧪 Running Unwrapped S2 & Operator Return (S3 → Unwrapped S2) Integrity Suite...\n");

  // 1. Complete S3 -> Unwrapped S2 workflow
  await runTest("1. Operator RETURN S3 moves quantity from S3 to Unwrapped S2 (never S1, never Normal S2) & preserves total invariant", async () => {
    clearProtectedOperationGuardsForTest();
    const ledger = new InMemoryFactoryLedger();
    ledger.seedReference({
      id: "MESH-100",
      code: "MESH-100",
      description: "Test Steering Wheel Mesh",
      materialType: "Mesh",
      stock1: 200,
      stock2Normal: 120,
      stock2Disassembly: 30,
      stock2: 150,
      stock3: 80,
      currentStock: 430,
      lastUpdate: new Date().toISOString()
    });

    const res = await ledger.executeReturnS3ToUnwrappedS2("MESH-100", 25, "SHIFT A", "Unwrapped steering wheel");
    assert.equal(res.deduplicated, false);
    assert.ok(res.tx);

    const ref = ledger.getRef("MESH-100");
    assert.equal(ref.stock1, 200, "Stock 1 MUST remain completely untouched");
    assert.equal(ref.stock2Normal, 120, "Normal S2 MUST remain completely untouched");
    assert.equal(ref.stock2Disassembly, 55, "Unwrapped S2 MUST increase by +25 (30 -> 55)");
    assert.equal(ref.stock2, 175, "Total Stock 2 MUST equal Normal S2 (120) + Unwrapped S2 (55)");
    assert.equal(ref.stock3, 55, "Stock 3 MUST decrease by -25 (80 -> 55)");
    assert.equal(ref.currentStock, 430, "Total Stock invariant MUST be preserved (430 === 430)");
    ledger.assertInvariants("MESH-100");

    // Verify transaction movement history metadata
    assert.equal(res.tx.movementType, "RETURN S3->S2 (UNWRAPPED)");
    assert.equal(res.tx.stock, "Stock 3 -> Unwrapped S2");
    assert.equal(res.tx.operationType, "RETURN_S3_TO_UNWRAPPED_S2");
    assert.equal(res.tx.stock2Subtype, "disassembly");
    assert.equal(res.tx.stock1Before, 200);
    assert.equal(res.tx.stock1After, 200);
    assert.equal(res.tx.stock2Before, 150);
    assert.equal(res.tx.stock2After, 175);
    assert.equal(res.tx.stock3Before, 80);
    assert.equal(res.tx.stock3After, 55);
    assert.equal(isReturnS3ToUnwrappedS2Transaction(res.tx), true);
  });

  // 2. Insufficient Stock 3 rejection
  await runTest("2. Insufficient Stock 3 is strictly rejected with zero mutation to S1, Normal S2, Unwrapped S2, or S3", async () => {
    clearProtectedOperationGuardsForTest();
    const ledger = new InMemoryFactoryLedger();
    ledger.seedReference({
      id: "MESH-200",
      code: "MESH-200",
      description: "Low S3 Mesh",
      materialType: "Mesh",
      stock1: 50,
      stock2Normal: 40,
      stock2Disassembly: 10,
      stock2: 50,
      stock3: 15,
      currentStock: 115,
      lastUpdate: new Date().toISOString()
    });

    await assert.rejects(
      async () => ledger.executeReturnS3ToUnwrappedS2("MESH-200", 16, "SHIFT A"),
      /Insufficient stock for Reference "MESH-200".*Stock 3 would be -1 \(available: 15\)/
    );

    const ref = ledger.getRef("MESH-200");
    assert.equal(ref.stock1, 50);
    assert.equal(ref.stock2Normal, 40);
    assert.equal(ref.stock2Disassembly, 10);
    assert.equal(ref.stock2, 50);
    assert.equal(ref.stock3, 15);
    assert.equal(ref.currentStock, 115);
    assert.equal(ledger.transactions.size, 0, "No history record may be written on rejected return");
    ledger.assertInvariants("MESH-200");
  });

  // 3. Invalid quantities rejected
  await runTest("3. Zero, negative, and NaN return quantities are rejected before touching stock", async () => {
    for (const badQty of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => buildReturnS3ToUnwrappedS2Spec("MESH-200", badQty, "SHIFT A"));
    }
  });

  // 4. Duplicate rapid submission prevention
  await runTest("4. Duplicate rapid submissions within guard window are suppressed without double-moving stock", async () => {
    clearProtectedOperationGuardsForTest();
    const ledger = new InMemoryFactoryLedger();
    ledger.seedReference({
      id: "MESH-300",
      code: "MESH-300",
      description: "Dedup Mesh",
      materialType: "Mesh",
      stock1: 10,
      stock2Normal: 20,
      stock2Disassembly: 0,
      stock2: 20,
      stock3: 100,
      currentStock: 130,
      lastUpdate: new Date().toISOString()
    });

    const first = await ledger.executeReturnS3ToUnwrappedS2("MESH-300", 30, "SHIFT B");
    const second = await ledger.executeReturnS3ToUnwrappedS2("MESH-300", 30, "SHIFT B");

    assert.equal(first.deduplicated, false);
    assert.equal(second.deduplicated, true, "Second identical rapid submission must be deduplicated");
    assert.equal(second.tx?.id, first.tx?.id);

    const ref = ledger.getRef("MESH-300");
    assert.equal(ref.stock3, 70, "S3 must only be deducted ONCE (100 -> 70)");
    assert.equal(ref.stock2Disassembly, 30, "Unwrapped S2 must only be credited ONCE (0 -> 30)");
    assert.equal(ref.stock2Normal, 20, "Normal S2 must remain untouched");
    assert.equal(ledger.transactions.size, 1);
    ledger.assertInvariants("MESH-300");
  });

  // 5. Concurrent in-flight double-click blocking
  await runTest("5. Concurrent simultaneous double-clicks are blocked by in-flight lock without double-deduction", async () => {
    clearProtectedOperationGuardsForTest();
    const ledger = new InMemoryFactoryLedger();
    ledger.seedReference({
      id: "MESH-400",
      code: "MESH-400",
      description: "Concurrency Mesh",
      materialType: "Mesh",
      stock1: 0,
      stock2Normal: 50,
      stock2Disassembly: 5,
      stock2: 55,
      stock3: 40,
      currentStock: 95,
      lastUpdate: new Date().toISOString()
    });

    const [r1, r2] = await Promise.allSettled([
      ledger.executeReturnS3ToUnwrappedS2("MESH-400", 25, "SHIFT A", "Click 1", undefined, 30),
      ledger.executeReturnS3ToUnwrappedS2("MESH-400", 25, "SHIFT A", "Click 2", undefined, 30)
    ]);

    assert.equal(r1.status, "fulfilled");
    assert.equal(r2.status, "rejected");
    if (r2.status === "rejected") {
      assert.match(String(r2.reason?.message || r2.reason), /already in progress/i);
    }

    const ref = ledger.getRef("MESH-400");
    assert.equal(ref.stock3, 15, "S3 deducted once (40 -> 15)");
    assert.equal(ref.stock2Disassembly, 30, "Unwrapped S2 credited once (5 -> 30)");
    assert.equal(ref.stock2Normal, 50, "Normal S2 untouched");
    ledger.assertInvariants("MESH-400");
  });

  // 6. Reversal of S3 -> Unwrapped S2 restores S3, deducts Unwrapped S2, preserves Normal S2 & blocks double-reversal
  await runTest("6. Reversing S3 -> Unwrapped S2 restores S3, deducts Unwrapped S2, preserves Normal S2, and blocks double-reversal", async () => {
    clearProtectedOperationGuardsForTest();
    const ledger = new InMemoryFactoryLedger();
    ledger.seedReference({
      id: "MESH-500",
      code: "MESH-500",
      description: "Reversal Mesh",
      materialType: "Mesh",
      stock1: 100,
      stock2Normal: 60,
      stock2Disassembly: 10,
      stock2: 70,
      stock3: 90,
      currentStock: 260,
      lastUpdate: new Date().toISOString()
    });

    const { tx } = await ledger.executeReturnS3ToUnwrappedS2("MESH-500", 40, "SHIFT A");
    assert.ok(tx);
    assert.equal(ledger.getRef("MESH-500").stock3, 50);
    assert.equal(ledger.getRef("MESH-500").stock2Disassembly, 50);
    assert.equal(ledger.getRef("MESH-500").stock2Normal, 60);

    // Reverse the return
    ledger.reverseTransaction(tx.id, "MANAGER", "Wrong quantity scanned");
    const afterRev = ledger.getRef("MESH-500");
    assert.equal(afterRev.stock1, 100);
    assert.equal(afterRev.stock2Normal, 60, "Normal S2 must stay 60 after reversal");
    assert.equal(afterRev.stock2Disassembly, 10, "Unwrapped S2 must return to 10");
    assert.equal(afterRev.stock2, 70);
    assert.equal(afterRev.stock3, 90, "Stock 3 must return to 90");
    assert.equal(afterRev.currentStock, 260);
    ledger.assertInvariants("MESH-500");

    // Double reversal must be blocked
    assert.throws(
      () => ledger.reverseTransaction(tx.id, "MANAGER", "Duplicate reversal attempt"),
      /already been reversed/i
    );
  });

  // 7. Reversal blocked if Unwrapped S2 was already consumed (prevents phantom stock)
  await runTest("7. Reversing S3 -> Unwrapped S2 is rejected when Unwrapped S2 was already consumed (prevents phantom stock)", async () => {
    clearProtectedOperationGuardsForTest();
    const ledger = new InMemoryFactoryLedger();
    ledger.seedReference({
      id: "MESH-600",
      code: "MESH-600",
      description: "Consumed Unwrapped Mesh",
      materialType: "Mesh",
      stock1: 10,
      stock2Normal: 80,
      stock2Disassembly: 0,
      stock2: 80,
      stock3: 50,
      currentStock: 140,
      lastUpdate: new Date().toISOString()
    });

    const { tx } = await ledger.executeReturnS3ToUnwrappedS2("MESH-600", 50, "SHIFT A");
    assert.ok(tx);

    // Simulate consuming 30 pcs of Unwrapped S2 into Production (S2 Unwrapped -> S3)
    const cur = ledger.getRef("MESH-600");
    const afterProd = applyStockDeltasToReferenceState(
      cur,
      [{ reference: "MESH-600", delta2: -30, delta2Subtype: "disassembly", delta3: 30 }],
      { refCode: "MESH-600", operationType: "PRODUCTION_OUT" }
    );
    ledger.references.set("MESH-600", {
      ...cur,
      stock2: afterProd.s2After,
      stock2Normal: afterProd.s2NormalAfter,
      stock2Disassembly: afterProd.s2DisassemblyAfter,
      stock3: afterProd.s3After,
      currentStock: afterProd.totalAfter
    });
    assert.equal(ledger.getRef("MESH-600").stock2Disassembly, 20);
    assert.equal(ledger.getRef("MESH-600").stock2Normal, 80);

    // Attempting to reverse the 50-pc return when only 20 remain in Unwrapped S2 MUST fail cleanly
    assert.throws(
      () => ledger.reverseTransaction(tx.id, "MANAGER", "Late reversal after consumption"),
      /Insufficient Unwrapped S2/i
    );
    // Balances and total invariant must remain intact (no phantom stock created!)
    assert.equal(ledger.getRef("MESH-600").stock2Disassembly, 20);
    assert.equal(ledger.getRef("MESH-600").stock2Normal, 80);
    assert.equal(ledger.getRef("MESH-600").stock3, 30);
    assert.equal(ledger.getRef("MESH-600").currentStock, 140);
    ledger.assertInvariants("MESH-600");
  });

  // 8. Editing S3 -> Unwrapped S2 transaction adjusts S3 and Unwrapped S2 without touching Normal S2
  await runTest("8. Editing S3 -> Unwrapped S2 quantity adjusts S3 & Unwrapped S2 accurately and never touches Normal S2", async () => {
    clearProtectedOperationGuardsForTest();
    const ledger = new InMemoryFactoryLedger();
    ledger.seedReference({
      id: "MESH-700",
      code: "MESH-700",
      description: "Edit Return Mesh",
      materialType: "Mesh",
      stock1: 40,
      stock2Normal: 100,
      stock2Disassembly: 5,
      stock2: 105,
      stock3: 60,
      currentStock: 205,
      lastUpdate: new Date().toISOString()
    });

    const { tx } = await ledger.executeReturnS3ToUnwrappedS2("MESH-700", 20, "SHIFT A");
    assert.ok(tx);
    // Edit 20 -> 35 (+15 more moved from S3 to Unwrapped S2)
    ledger.editTransaction(tx.id, 35, "MANAGER", "Recounted 35 pcs");
    let ref = ledger.getRef("MESH-700");
    assert.equal(ref.stock1, 40);
    assert.equal(ref.stock2Normal, 100, "Normal S2 untouched on upward edit");
    assert.equal(ref.stock2Disassembly, 40, "Unwrapped S2 = 5 + 35 = 40");
    assert.equal(ref.stock3, 25, "Stock 3 = 60 - 35 = 25");
    assert.equal(ref.currentStock, 205);
    ledger.assertInvariants("MESH-700");

    // Edit 35 -> 10 (-25 returned back to S3 from Unwrapped S2)
    ledger.editTransaction(tx.id, 10, "MANAGER", "Corrected down to 10 pcs");
    ref = ledger.getRef("MESH-700");
    assert.equal(ref.stock1, 40);
    assert.equal(ref.stock2Normal, 100, "Normal S2 untouched on downward edit");
    assert.equal(ref.stock2Disassembly, 15, "Unwrapped S2 = 5 + 10 = 15");
    assert.equal(ref.stock3, 50, "Stock 3 = 60 - 10 = 50");
    assert.equal(ref.currentStock, 205);
    ledger.assertInvariants("MESH-700");
  });

  // 9. Historical legacy RETURN S3->S1 preservation
  await runTest("9. Legacy historical RETURN S3->S1 records still classify & reverse safely without breaking historical data", async () => {
    const legacyTx: InventoryTransaction = {
      id: "trans-legacy-s3-s1",
      reference: "MESH-LEGACY",
      movementType: "RETURN S3->S1",
      stock: "Stock 3 -> Stock 1",
      quantity: 12,
      operatorName: "SHIFT A",
      timestamp: "2026-01-15T10:00:00.000Z",
      notes: "Historical record prior to S3->Unwrapped S2 change"
    };
    assert.equal(isReturnS3ToUnwrappedS2Transaction(legacyTx), false);

    const rev = computeTransactionReversalDeltas(legacyTx);
    assert.deepEqual(rev.deltas, [{ reference: "MESH-LEGACY", delta1: -12, delta3: 12 }]);

    const edit = computeTransactionEditDeltas(legacyTx, 10);
    assert.deepEqual(edit.deltas, [{ reference: "MESH-LEGACY", delta1: -2, delta3: 2 }]);
  });

  // 10. Normal S2 vs Unwrapped S2 full factory lifecycle consistency
  await runTest("10. Normal S2 and Unwrapped S2 remain strictly separated across Transfer, Return, Production, and Scrap", async () => {
    clearProtectedOperationGuardsForTest();
    let state: Pick<Reference, "stock1" | "stock2" | "stock2Normal" | "stock2Disassembly" | "stock3"> = {
      stock1: 500,
      stock2Normal: 100,
      stock2Disassembly: 20,
      stock2: 120,
      stock3: 200
    };

    const apply = (deltas: any[], opType: string) => {
      const next = applyStockDeltasToReferenceState(state, deltas, { refCode: "MESH-LIFE", operationType: opType });
      state = {
        stock1: next.s1After,
        stock2: next.s2After,
        stock2Normal: next.s2NormalAfter,
        stock2Disassembly: next.s2DisassemblyAfter,
        stock3: next.s3After
      };
      assert.equal(state.stock2, (state.stock2Normal ?? 0) + (state.stock2Disassembly ?? 0));
      return next;
    };

    // Step A: Pegadas transfer S1 -> Normal S2 (+150)
    apply([{ reference: "MESH-LIFE", delta1: -150, delta2: 150, delta2Subtype: "normal" }], "TRANSFER_S1_S2");
    assert.equal(state.stock1, 350);
    assert.equal(state.stock2Normal, 250);
    assert.equal(state.stock2Disassembly, 20);
    assert.equal(state.stock2, 270);

    // Step B: Production Normal S2 -> S3 (-80)
    apply([{ reference: "MESH-LIFE", delta2: -80, delta2Subtype: "normal", delta3: 80 }], "PRODUCTION");
    assert.equal(state.stock2Normal, 170);
    assert.equal(state.stock2Disassembly, 20);
    assert.equal(state.stock3, 280);

    // Step C: Operator Return S3 -> Unwrapped S2 (+45)
    const retSpec = buildReturnS3ToUnwrappedS2Spec("MESH-LIFE", 45, "SHIFT B");
    apply(retSpec.deltas, retSpec.operationType);
    assert.equal(state.stock2Normal, 170, "Normal S2 unaffected by S3 -> Unwrapped S2 return");
    assert.equal(state.stock2Disassembly, 65, "Unwrapped S2 = 20 + 45 = 65");
    assert.equal(state.stock2, 235);
    assert.equal(state.stock3, 235);
    assert.equal(state.stock1 + state.stock2 + state.stock3, 820, "Total invariant preserved (820)");

    // Step D: Scrap 15 from Unwrapped S2 (-15)
    apply([{ reference: "MESH-LIFE", delta2: -15, delta2Subtype: "disassembly" }], "SCRAP");
    assert.equal(state.stock2Normal, 170, "Normal S2 unaffected by Unwrapped S2 scrap");
    assert.equal(state.stock2Disassembly, 50);
    assert.equal(state.stock2, 220);
    assert.equal(state.stock1 + state.stock2 + state.stock3, 805);

    // Step E: Scrap reversal restores ONLY Unwrapped S2 (+15)
    apply([{ reference: "MESH-LIFE", delta2: 15, delta2Subtype: "disassembly" }], "OPERATION_REVERSE");
    assert.equal(state.stock2Normal, 170);
    assert.equal(state.stock2Disassembly, 65);
    assert.equal(state.stock2, 235);
    assert.equal(state.stock1 + state.stock2 + state.stock3, 820);
  });

  // 11. Insufficient Normal S2 vs Unwrapped S2 error messages use updated terminology
  await runTest("11. Negative balance guards report 'Insufficient Unwrapped S2' and 'Insufficient Normal S2' accurately", async () => {
    const base = { stock1: 0, stock2Normal: 10, stock2Disassembly: 5, stock2: 15, stock3: 0 };
    assert.throws(
      () => applyStockDeltasToReferenceState(base, [{ reference: "REF-ERR", delta2: -6, delta2Subtype: "disassembly" }], { refCode: "REF-ERR", operationType: "PRODUCTION" }),
      /Insufficient Unwrapped S2 for Reference "REF-ERR"/
    );
    assert.throws(
      () => applyStockDeltasToReferenceState(base, [{ reference: "REF-ERR", delta2: -11, delta2Subtype: "normal" }], { refCode: "REF-ERR", operationType: "PRODUCTION" }),
      /Insufficient Normal S2 for Reference "REF-ERR"/
    );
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
