import assert from "node:assert/strict";
import { Reference, InventoryTransaction } from "../src/types";
import {
  executeReturnS3ToUnwrappedS2Core,
  parseReturnQrPayload,
  ReturnS3StoreAdapter,
  ReturnS3Tx,
  RETURN_S3_MOVEMENT_TYPE,
  RETURN_S3_STOCK_FLOW,
  RETURN_S3_OPERATION_TYPE
} from "../src/services/returnS3ToUnwrappedS2";

// ============================================================================
// ISOLATED IN-MEMORY TRANSACTIONAL STORE (ZERO PRODUCTION FIRESTORE ACCESS)
// ============================================================================

class IsolatedInMemoryReturnStore implements ReturnS3StoreAdapter {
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

  async runTransaction<T>(fn: (tx: ReturnS3Tx) => Promise<T>): Promise<T> {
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

      const tx: ReturnS3Tx = {
        get: async (collectionName, docId) => this.getSnapshot(collectionName, docId),
        set: (collectionName, docId, data, options) => {
          pendingWrites.push({
            collectionName,
            docId,
            data: structuredClone(data),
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

function makeRef(
  code: string,
  stock1: number,
  stock2Normal: number,
  stock2Disassembly: number,
  stock3: number
): Reference {
  const stock2 = stock2Normal + stock2Disassembly;
  return {
    id: code,
    code,
    description: `Mesh Reference ${code}`,
    materialType: "Mesh",
    stock1,
    stock2,
    stock2Normal,
    stock2Disassembly,
    stock3,
    currentStock: stock1 + stock2 + stock3,
    lastUpdate: "2026-12-04T08:00:00.000Z"
  };
}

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
  console.log("\n=== Return S3 -> Unwrapped S2 — Isolated In-Memory Verification Suite ===\n");

  await runTest("1. QR code parsing automatically identifies reference, extracts optional quantity, and preserves raw QR payload", async () => {
    const refs = [
      makeRef("R000B630A", 100, 40, 5, 25),
      makeRef("34340681C", 80, 30, 0, 15)
    ];

    const gs1 = parseReturnQrPayload("P R000B630A Q 10 S998811", refs);
    assert.ok(gs1);
    assert.equal(gs1.cleanCode, "R000B630A");
    assert.equal(gs1.extractedQuantity, 10);
    assert.equal(gs1.original, "P R000B630A Q 10 S998811");

    const delimited = parseReturnQrPayload("34340681C|1|LOT-42", refs);
    assert.ok(delimited);
    assert.equal(delimited.cleanCode, "34340681C");
    assert.equal(delimited.extractedQuantity, 1);
    assert.equal(delimited.original, "34340681C|1|LOT-42");

    const prefixed = parseReturnQrPayload("+R000B630A", refs);
    assert.ok(prefixed);
    assert.equal(prefixed.cleanCode, "R000B630A");
    assert.equal(prefixed.corrected, true);
    assert.equal(prefixed.extractedQuantity, undefined);
  });

  await runTest("2. Returning 1 PCS: S3 -1, Unwrapped S2 +1; S1 and Normal S2 remain unchanged; total invariant preserved", async () => {
    const store = new IsolatedInMemoryReturnStore();
    store.seedDoc("references", "R000B630A", makeRef("R000B630A", 100, 40, 5, 25));

    const ts = "2026-12-04T22:55:00.000Z";
    const res = await executeReturnS3ToUnwrappedS2Core(
      {
        reference: "R000B630A",
        quantity: 1,
        operatorName: "SHIFT A",
        operatorRole: "operator",
        rawQrCode: "P R000B630A Q 1 S0001",
        requestId: "ret-1pcs-001",
        timestamp: ts
      },
      store
    );

    const updated = store.getSnapshot("references", "R000B630A") as Reference;
    assert.equal(updated.stock1, 100, "S1 MUST remain unchanged");
    assert.equal(updated.stock2Normal, 40, "Normal S2 MUST remain unchanged");
    assert.equal(updated.stock2Disassembly, 6, "Unwrapped S2 MUST increase by +1 (5 -> 6)");
    assert.equal(updated.stock2, 46, "Total S2 = Normal S2 (40) + Unwrapped S2 (6) = 46");
    assert.equal(updated.stock3, 24, "S3 MUST decrease by -1 (25 -> 24)");
    assert.equal(updated.currentStock, 170, "Total stock invariant preserved (100 + 46 + 24 = 170)");

    assert.equal(res.balances.stock1Before, 100);
    assert.equal(res.balances.stock1After, 100);
    assert.equal(res.balances.stock2NormalBefore, 40);
    assert.equal(res.balances.stock2NormalAfter, 40);
    assert.equal(res.balances.stock2UnwrappedBefore, 5);
    assert.equal(res.balances.stock2UnwrappedAfter, 6);
    assert.equal(res.balances.stock3Before, 25);
    assert.equal(res.balances.stock3After, 24);
  });

  await runTest("3. Returning 10 PCS: S3 -10, Unwrapped S2 +10; S1 and Normal S2 remain unchanged; movement history accurate", async () => {
    const store = new IsolatedInMemoryReturnStore();
    store.seedDoc("references", "34340681C", makeRef("34340681C", 250, 60, 12, 30));

    const ts = "2026-12-04T22:56:00.000Z";
    const qrPayload = "P 34340681C Q 10 SN-8821";
    const res = await executeReturnS3ToUnwrappedS2Core(
      {
        reference: "34340681C",
        quantity: 10,
        operatorName: "SHIFT B",
        operatorRole: "operator",
        rawQrCode: qrPayload,
        requestId: "ret-10pcs-002",
        timestamp: ts
      },
      store
    );

    const updated = store.getSnapshot("references", "34340681C") as Reference;
    assert.equal(updated.stock1, 250, "S1 MUST remain unchanged");
    assert.equal(updated.stock2Normal, 60, "Normal S2 MUST remain unchanged");
    assert.equal(updated.stock2Disassembly, 22, "Unwrapped S2 MUST increase by +10 (12 -> 22)");
    assert.equal(updated.stock2, 82, "Total S2 = 60 + 22 = 82");
    assert.equal(updated.stock3, 20, "S3 MUST decrease by -10 (30 -> 20)");
    assert.equal(updated.currentStock, 352, "Total stock invariant preserved (250 + 82 + 20 = 352)");

    // Verify persisted movement history transaction record
    const txs = store.listCollection("transactions") as InventoryTransaction[];
    assert.equal(txs.length, 1);
    const tx = txs[0];
    assert.equal(tx.id, res.transaction.id);
    assert.equal(tx.reference, "34340681C");
    assert.equal(tx.barcode, qrPayload, "Original QR information preserved");
    assert.equal(tx.movementType, RETURN_S3_MOVEMENT_TYPE);
    assert.equal(tx.stock, RETURN_S3_STOCK_FLOW);
    assert.equal(tx.destinationStock, "Stock 2");
    assert.equal(tx.stock2Subtype, "disassembly");
    assert.equal(tx.operationType, RETURN_S3_OPERATION_TYPE);
    assert.equal(tx.quantity, 10);
    assert.equal(tx.operatorName, "SHIFT B");
    assert.equal(tx.timestamp, ts);
    assert.equal(tx.stock1Before, 250);
    assert.equal(tx.stock1After, 250);
    assert.equal(tx.stock2NormalBefore, 60);
    assert.equal(tx.stock2NormalAfter, 60);
    assert.equal(tx.stock2DisassemblyBefore, 12);
    assert.equal(tx.stock2DisassemblyAfter, 22);
    assert.equal(tx.stock3Before, 30);
    assert.equal(tx.stock3After, 20);
    assert.match(tx.notes || "", /Stock 3 to Unwrapped S2/);
    assert.match(tx.notes || "", /SN-8821/);
  });

  await runTest("4. Legacy reference without explicit stock2Normal/stock2Disassembly fields preserves existing S2 as Normal S2", async () => {
    const store = new IsolatedInMemoryReturnStore();
    store.seedDoc("references", "R000B629B", {
      id: "R000B629B",
      code: "R000B629B",
      description: "Legacy Ref",
      materialType: "Mesh",
      stock1: 75,
      stock2: 45,
      stock3: 18,
      currentStock: 138,
      lastUpdate: "2026-12-01T00:00:00.000Z"
    });

    await executeReturnS3ToUnwrappedS2Core(
      {
        reference: "R000B629B",
        quantity: 8,
        operatorName: "SHIFT A",
        operatorRole: "operator",
        requestId: "ret-legacy-003"
      },
      store
    );

    const updated = store.getSnapshot("references", "R000B629B") as Reference;
    assert.equal(updated.stock1, 75, "S1 unchanged");
    assert.equal(updated.stock2Normal, 45, "Legacy S2 preserved as Normal S2");
    assert.equal(updated.stock2Disassembly, 8, "Unwrapped S2 increased from 0 -> 8");
    assert.equal(updated.stock2, 53, "Total S2 = 45 + 8");
    assert.equal(updated.stock3, 10, "S3 decreased 18 -> 10");
    assert.equal(updated.currentStock, 138, "Total invariant preserved");
  });

  await runTest("5. Insufficient S3 stock is rejected atomically with zero balance or history mutations", async () => {
    const store = new IsolatedInMemoryReturnStore();
    store.seedDoc("references", "R000B630A", makeRef("R000B630A", 100, 40, 5, 4));

    await assert.rejects(
      () =>
        executeReturnS3ToUnwrappedS2Core(
          {
            reference: "R000B630A",
            quantity: 10,
            operatorName: "SHIFT A",
            operatorRole: "operator",
            requestId: "ret-insuff-004"
          },
          store
        ),
      /INSUFFICIENT_S3_STOCK/
    );

    const after = store.getSnapshot("references", "R000B630A") as Reference;
    assert.equal(after.stock1, 100);
    assert.equal(after.stock2Normal, 40);
    assert.equal(after.stock2Disassembly, 5);
    assert.equal(after.stock2, 45);
    assert.equal(after.stock3, 4);
    assert.equal(store.listCollection("transactions").length, 0, "Zero transaction records created on rejection");
  });

  await runTest("6. Duplicate return submissions (sequential replay & concurrent double-submit) cannot move stock twice", async () => {
    const store = new IsolatedInMemoryReturnStore();
    store.seedDoc("references", "R000B630A", makeRef("R000B630A", 100, 40, 5, 30));

    // 6a. Sequential retry with same requestId
    await executeReturnS3ToUnwrappedS2Core(
      {
        reference: "R000B630A",
        quantity: 10,
        operatorName: "SHIFT A",
        operatorRole: "operator",
        rawQrCode: "P R000B630A Q 10",
        requestId: "ret-dup-key-1"
      },
      store
    );

    await assert.rejects(
      () =>
        executeReturnS3ToUnwrappedS2Core(
          {
            reference: "R000B630A",
            quantity: 10,
            operatorName: "SHIFT A",
            operatorRole: "operator",
            rawQrCode: "P R000B630A Q 10",
            requestId: "ret-dup-key-1"
          },
          store
        ),
      /DUPLICATE_RETURN_BLOCKED/
    );

    let after = store.getSnapshot("references", "R000B630A") as Reference;
    assert.equal(after.stock3, 20, "S3 deducted ONLY once (30 -> 20)");
    assert.equal(after.stock2Disassembly, 15, "Unwrapped S2 increased ONLY once (5 -> 15)");
    assert.equal(after.stock2Normal, 40, "Normal S2 untouched");
    assert.equal(after.stock1, 100, "S1 untouched");
    assert.equal(store.listCollection("transactions").length, 1);

    // 6b. Concurrent double-click with identical requestId
    store.delayNextTransactionOnce(30);
    const [r1, r2] = await Promise.allSettled([
      executeReturnS3ToUnwrappedS2Core(
        {
          reference: "R000B630A",
          quantity: 5,
          operatorName: "SHIFT A",
          operatorRole: "operator",
          requestId: "ret-dup-key-concurrent"
        },
        store
      ),
      executeReturnS3ToUnwrappedS2Core(
        {
          reference: "R000B630A",
          quantity: 5,
          operatorName: "SHIFT A",
          operatorRole: "operator",
          requestId: "ret-dup-key-concurrent"
        },
        store
      )
    ]);

    assert.equal(r1.status, "fulfilled");
    assert.equal(r2.status, "rejected");
    assert.match(String((r2 as PromiseRejectedResult).reason?.message), /DUPLICATE_RETURN_BLOCKED/);

    after = store.getSnapshot("references", "R000B630A") as Reference;
    assert.equal(after.stock3, 15, "S3 deducted ONLY once more (20 -> 15)");
    assert.equal(after.stock2Disassembly, 20, "Unwrapped S2 increased ONLY once more (15 -> 20)");
    assert.equal(store.listCollection("transactions").length, 2);
  });

  await runTest("7. Operator, Supervisor & Manager permissions respected; invalid quantities & missing operator rejected", async () => {
    const store = new IsolatedInMemoryReturnStore();
    store.seedDoc("references", "R000B630A", makeRef("R000B630A", 100, 40, 0, 20));

    // Zero, negative, fractional quantities rejected
    for (const badQty of [0, -3, 1.5]) {
      await assert.rejects(
        () =>
          executeReturnS3ToUnwrappedS2Core(
            {
              reference: "R000B630A",
              quantity: badQty,
              operatorName: "SHIFT A",
              operatorRole: "operator",
              requestId: `ret-bad-${badQty}`
            },
            store
          ),
        /INVALID_QUANTITY/
      );
    }

    // Blank operator rejected
    await assert.rejects(
      () =>
        executeReturnS3ToUnwrappedS2Core(
          {
            reference: "R000B630A",
            quantity: 1,
            operatorName: "   ",
            operatorRole: "operator",
            requestId: "ret-no-op"
          },
          store
        ),
      /UNAUTHORIZED_OPERATOR/
    );

    // Operator, supervisor, admin all allowed
    await executeReturnS3ToUnwrappedS2Core(
      { reference: "R000B630A", quantity: 2, operatorName: "SHIFT A", operatorRole: "operator", requestId: "ret-role-op" },
      store
    );
    await executeReturnS3ToUnwrappedS2Core(
      { reference: "R000B630A", quantity: 3, operatorName: "Supervisor", operatorRole: "supervisor", requestId: "ret-role-sup" },
      store
    );
    await executeReturnS3ToUnwrappedS2Core(
      { reference: "R000B630A", quantity: 5, operatorName: "Manager", operatorRole: "admin", requestId: "ret-role-adm" },
      store
    );

    const finalRef = store.getSnapshot("references", "R000B630A") as Reference;
    assert.equal(finalRef.stock1, 100, "S1 untouched");
    assert.equal(finalRef.stock2Normal, 40, "Normal S2 untouched");
    assert.equal(finalRef.stock2Disassembly, 10, "Unwrapped S2 = 0 + 2 + 3 + 5 = 10");
    assert.equal(finalRef.stock3, 10, "S3 = 20 - 10 = 10");
    assert.equal(finalRef.currentStock, 160);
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
