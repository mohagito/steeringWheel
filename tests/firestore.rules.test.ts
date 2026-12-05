import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment
} from "@firebase/rules-unit-testing";
import { collection, deleteDoc, doc, getDoc, getDocs, setDoc, updateDoc } from "firebase/firestore";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const RULES_PATH = path.resolve(__dirname, "../firestore.rules");
const PROJECT_ID = "demo-epp-mission2-rules";

async function runRulesTests() {
  if (!PROJECT_ID.startsWith("demo-")) {
    throw new Error(`SAFETY GUARD: PROJECT_ID must be a demo-* project (got "${PROJECT_ID}").`);
  }

  const emulatorHost = (process.env.FIRESTORE_EMULATOR_HOST || "").trim();
  if (!emulatorHost) {
    throw new Error(
      "SAFETY GUARD: FIRESTORE_EMULATOR_HOST must be set. Run via: firebase emulators:exec --only firestore --project demo-epp-mission2-rules \"npx tsx tests/firestore.rules.test.ts\""
    );
  }

  const lastColon = emulatorHost.lastIndexOf(":");
  const rawHost = (lastColon > 0 ? emulatorHost.slice(0, lastColon) : emulatorHost).replace(/^\[|\]$/g, "");
  const port = lastColon > 0 ? Number(emulatorHost.slice(lastColon + 1)) || 8080 : 8080;

  if (!["127.0.0.1", "localhost", "::1"].includes(rawHost)) {
    throw new Error(
      `SAFETY GUARD: FIRESTORE_EMULATOR_HOST must target local loopback only (got "${emulatorHost}"). Refusing remote connection.`
    );
  }

  const testEnv: RulesTestEnvironment = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      host: rawHost,
      port,
      rules: fs.readFileSync(RULES_PATH, "utf8")
    }
  });

  let passed = 0;
  let failed = 0;

  async function scenario(name: string, fn: () => Promise<void>) {
    try {
      await fn();
      passed++;
      console.log(`  [PASS] ${name}`);
    } catch (err: any) {
      failed++;
      console.error(`  [FAIL] ${name}: ${err?.message || err}`);
    }
  }

  try {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, "auth_credentials", "user_gonzalo"), {
        uid: "user_gonzalo",
        username: "gonzalo",
        role: "admin",
        pinHash: "00".repeat(64),
        pinSalt: "11".repeat(16),
        hashAlgo: "scrypt-v1"
      });
      await setDoc(doc(db, "users", "user_shifta"), {
        id: "user_shifta",
        username: "shifta",
        fullName: "SHIFT A",
        role: "operator"
      });
      await setDoc(doc(db, "users", "user_gonzalo"), {
        id: "user_gonzalo",
        username: "gonzalo",
        fullName: "MANAGER",
        role: "admin"
      });
      await setDoc(doc(db, "references", "34340681C"), {
        id: "34340681C",
        code: "34340681C",
        description: "Test Mesh Ref",
        materialType: "Mesh",
        stock1: 100,
        stock2: 50,
        stock2Normal: 40,
        stock2Disassembly: 10,
        stock3: 25,
        currentStock: 175
      });
      await setDoc(doc(db, "transactions", "tx_existing_1"), {
        id: "tx_existing_1",
        reference: "34340681C",
        movementType: "STOCK 1 IN",
        stock: "Stock 1",
        quantity: 100,
        operatorName: "SHIFT A",
        timestamp: new Date().toISOString()
      });
      await setDoc(doc(db, "protection_logs", "log_existing_1"), {
        id: "log_existing_1",
        eventType: "NEGATIVE_STOCK_BLOCKED",
        attemptedOperation: "TRANSFER",
        reason: "Insufficient stock",
        timestamp: new Date().toISOString()
      });
      await setDoc(doc(db, "invoices", "inv_pending_1"), {
        id: "inv_pending_1",
        invoiceNumber: "REC-PEND-001",
        operator: "SHIFT A",
        status: "pending",
        totalBoxes: 1,
        totalQuantity: 100,
        items: [{ id: "b1", boxBarcode: "B1", reference: "34340681C", expectedQty: 100, quantity: 100, scannedAt: new Date().toISOString() }],
        createdAt: new Date().toISOString()
      });
      await setDoc(doc(db, "invoices", "inv_approved_1"), {
        id: "inv_approved_1",
        invoiceNumber: "REC-APPR-001",
        operator: "SHIFT A",
        status: "approved",
        totalBoxes: 1,
        totalQuantity: 100,
        items: [{ id: "b1", boxBarcode: "B1", reference: "34340681C", expectedQty: 100, quantity: 100, scannedAt: new Date().toISOString() }],
        createdAt: new Date().toISOString()
      });
      await setDoc(doc(db, "mesh_excel_invoices", "mei_posted_1"), {
        id: "mei_posted_1",
        workflowType: "MESH_EXCEL_DOUBLE_VERIFICATION",
        invoiceNumber: "INV-POSTED-1",
        supplier: "SUP",
        invoiceDate: "2026-07-09",
        originalFilename: "posted.xlsx",
        fileFingerprint: "fp_posted_1",
        confirmedBy: "MANAGER",
        stockPosted: true,
        status: "stock_posted",
        verificationAttempts: []
      });
      await setDoc(doc(db, "mesh_excel_invoices_private", "mei_posted_1"), {
        id: "mei_posted_1",
        invoiceNumber: "INV-POSTED-1",
        supplier: "SUP",
        invoiceDate: "2026-07-09",
        fileFingerprint: "fp_posted_1",
        expectedLines: [{ reference: "34340681C", quantity: 100 }],
        expectedTotalQuantity: 100,
        stockPostingStatus: "posted"
      });
    });

    const unauthDb = testEnv.unauthenticatedContext().firestore();
    const operatorDb = testEnv
      .authenticatedContext("user_shifta", { role: "operator", appUserId: "user_shifta", username: "shifta" })
      .firestore();
    const supervisorDb = testEnv
      .authenticatedContext("user_sup", { role: "supervisor", appUserId: "user_sup", username: "sup" })
      .firestore();
    const adminDb = testEnv
      .authenticatedContext("user_gonzalo", { role: "admin", appUserId: "user_gonzalo", username: "gonzalo" })
      .firestore();

    console.log("\n=== MISSION 2 FIRESTORE SECURITY RULES UNIT TESTS ===");

    await scenario("1. Unauthenticated clients cannot read or write users, references, transactions, or auth_credentials", async () => {
      await assertFails(getDoc(doc(unauthDb, "users", "user_shifta")));
      await assertFails(getDoc(doc(unauthDb, "references", "34340681C")));
      await assertFails(getDoc(doc(unauthDb, "transactions", "tx_existing_1")));
      await assertFails(getDoc(doc(unauthDb, "auth_credentials", "user_gonzalo")));
      await assertFails(setDoc(doc(unauthDb, "references", "FORGED"), { code: "FORGED", stock1: 10 }));
    });

    await scenario("2. auth_credentials is strictly denied for ALL clients (operator, supervisor, and admin)", async () => {
      await assertFails(getDoc(doc(operatorDb, "auth_credentials", "user_gonzalo")));
      await assertFails(getDoc(doc(supervisorDb, "auth_credentials", "user_gonzalo")));
      await assertFails(getDoc(doc(adminDb, "auth_credentials", "user_gonzalo")));
      await assertFails(setDoc(doc(adminDb, "auth_credentials", "user_new"), { pinHash: "abc" }));
    });

    await scenario("3. Users collection blocks ALL client writes (no self-promotion or admin direct writes)", async () => {
      await assertFails(updateDoc(doc(operatorDb, "users", "user_shifta"), { role: "admin" }));
      await assertFails(setDoc(doc(adminDb, "users", "user_client_write"), { username: "bad", role: "admin" }));
      await assertFails(deleteDoc(doc(adminDb, "users", "user_shifta")));
    });

    await scenario("4. Operator can read only own user profile and cannot list users; Admin can list users", async () => {
      await assertSucceeds(getDoc(doc(operatorDb, "users", "user_shifta")));
      await assertFails(getDoc(doc(operatorDb, "users", "user_gonzalo")));
      await assertFails(getDocs(collection(operatorDb, "users")));
      await assertSucceeds(getDocs(collection(adminDb, "users")));
    });

    await scenario("5. References enforce role-based catalog creation/deletion and non-negative stock values", async () => {
      await assertSucceeds(getDoc(doc(operatorDb, "references", "34340681C")));
      await assertFails(
        setDoc(doc(operatorDb, "references", "NEW_REF_OP"), {
          id: "NEW_REF_OP",
          code: "NEW_REF_OP",
          stock1: 0,
          stock2: 0,
          stock3: 0,
          currentStock: 0
        })
      );
      await assertFails(updateDoc(doc(operatorDb, "references", "34340681C"), { stock1: -5 }));
      await assertFails(updateDoc(doc(operatorDb, "references", "34340681C"), { stock2Disassembly: -1 }));
      await assertSucceeds(updateDoc(doc(operatorDb, "references", "34340681C"), { stock1: 110, currentStock: 185 }));
      await assertSucceeds(
        updateDoc(doc(operatorDb, "references", "34340681C"), {
          stock2: 60,
          stock2Normal: 40,
          stock2Disassembly: 20,
          stock3: 15,
          currentStock: 185
        })
      );
      await assertSucceeds(
        setDoc(doc(supervisorDb, "references", "NEW_REF_SUP"), {
          id: "NEW_REF_SUP",
          code: "NEW_REF_SUP",
          stock1: 0,
          stock2: 0,
          stock3: 0,
          currentStock: 0
        })
      );
      await assertFails(deleteDoc(doc(operatorDb, "references", "NEW_REF_SUP")));
      await assertSucceeds(deleteDoc(doc(adminDb, "references", "NEW_REF_SUP")));
    });

    await scenario("6. Transactions allow authenticated create/read but strictly forbid delete", async () => {
      await assertSucceeds(
        setDoc(doc(operatorDb, "transactions", "tx_new_op"), {
          id: "tx_new_op",
          reference: "34340681C",
          movementType: "TRANSFER S1->S2",
          stock: "Stock 1 -> Stock 2",
          quantity: 10,
          operatorName: "SHIFT A",
          timestamp: new Date().toISOString()
        })
      );
      await assertFails(deleteDoc(doc(operatorDb, "transactions", "tx_existing_1")));
      await assertFails(deleteDoc(doc(adminDb, "transactions", "tx_existing_1")));
    });

    await scenario("7. Protection logs are append-only (create by authenticated, read by supervisor/admin, no update/delete)", async () => {
      await assertSucceeds(
        setDoc(doc(operatorDb, "protection_logs", "log_op_1"), {
          id: "log_op_1",
          eventType: "INVALID_QUANTITY_BLOCKED",
          attemptedOperation: "DELIVERY",
          reason: "Zero quantity",
          timestamp: new Date().toISOString()
        })
      );
      await assertFails(getDoc(doc(operatorDb, "protection_logs", "log_existing_1")));
      await assertSucceeds(getDoc(doc(supervisorDb, "protection_logs", "log_existing_1")));
      await assertFails(updateDoc(doc(adminDb, "protection_logs", "log_existing_1"), { reason: "tampered" }));
      await assertFails(deleteDoc(doc(adminDb, "protection_logs", "log_existing_1")));
    });

    await scenario("8. Mesh Excel invoice creation requires supervisor/admin and forbids expectedLines in public doc", async () => {
      await assertFails(
        setDoc(doc(operatorDb, "mesh_excel_invoices", "mei_op_1"), {
          workflowType: "MESH_EXCEL_DOUBLE_VERIFICATION",
          invoiceNumber: "INV-1",
          supplier: "SUP",
          invoiceDate: "2026-07-09",
          originalFilename: "a.xlsx",
          fileFingerprint: "fp1",
          confirmedBy: "SHIFT A",
          stockPosted: false,
          status: "pending_operator",
          verificationAttempts: []
        })
      );
      await assertFails(
        setDoc(doc(adminDb, "mesh_excel_invoices", "mei_leak_1"), {
          workflowType: "MESH_EXCEL_DOUBLE_VERIFICATION",
          invoiceNumber: "INV-2",
          supplier: "SUP",
          invoiceDate: "2026-07-09",
          originalFilename: "a.xlsx",
          fileFingerprint: "fp2",
          confirmedBy: "MANAGER",
          stockPosted: false,
          status: "pending_operator",
          verificationAttempts: [],
          expectedLines: [{ reference: "34340681C", quantity: 10 }]
        })
      );
      await assertSucceeds(
        setDoc(doc(adminDb, "mesh_excel_invoices", "mei_ok_1"), {
          workflowType: "MESH_EXCEL_DOUBLE_VERIFICATION",
          invoiceNumber: "INV-3",
          supplier: "SUP",
          invoiceDate: "2026-07-09",
          originalFilename: "a.xlsx",
          fileFingerprint: "fp3",
          confirmedBy: "MANAGER",
          stockPosted: false,
          status: "pending_operator",
          verificationAttempts: []
        })
      );
      await assertFails(deleteDoc(doc(adminDb, "mesh_excel_invoices", "mei_ok_1")));
    });

    await scenario("9. Unknown collections are default-denied for all roles", async () => {
      await assertFails(setDoc(doc(adminDb, "arbitrary_secrets", "doc1"), { secret: "x" }));
      await assertFails(getDoc(doc(adminDb, "arbitrary_secrets", "doc1")));
    });

    await scenario("10. Document ID poisoning (>128 chars or invalid chars) is rejected", async () => {
      const longId = "a".repeat(129);
      await assertFails(
        setDoc(doc(adminDb, "references", longId), {
          id: longId,
          code: "BAD",
          stock1: 0
        })
      );
    });

    await scenario("11. Receiving invoices block Operators from editing approved invoices or setting post-scan modification fields", async () => {
      await assertFails(updateDoc(doc(operatorDb, "invoices", "inv_approved_1"), { totalQuantity: 80 }));
      await assertFails(updateDoc(doc(operatorDb, "invoices", "inv_pending_1"), { modifiedAfterScanning: true }));
      await assertFails(updateDoc(doc(operatorDb, "invoices", "inv_pending_1"), { modificationHistory: [] }));
      await assertSucceeds(updateDoc(doc(operatorDb, "invoices", "inv_pending_1"), { totalQuantity: 110 }));
      await assertSucceeds(updateDoc(doc(supervisorDb, "invoices", "inv_approved_1"), { totalQuantity: 90, modifiedAfterScanning: true }));
      await assertSucceeds(updateDoc(doc(adminDb, "invoices", "inv_approved_1"), { totalQuantity: 80, modifiedAfterScanning: true }));
      await assertFails(deleteDoc(doc(operatorDb, "invoices", "inv_approved_1")));
    });

    await scenario("12. Posted & pending Mesh Excel post-scan edits and post_scan_edit locks are strictly Manager/Supervisor only", async () => {
      await assertFails(updateDoc(doc(operatorDb, "mesh_excel_invoices", "mei_posted_1"), { modifiedAfterScanning: true }));
      await assertFails(updateDoc(doc(operatorDb, "mesh_excel_invoices", "mei_ok_1"), { modifiedAfterScanning: true }));
      await assertFails(updateDoc(doc(operatorDb, "mesh_excel_invoices", "mei_ok_1"), { status: "recount_requested" }));
      await assertSucceeds(updateDoc(doc(supervisorDb, "mesh_excel_invoices", "mei_ok_1"), { modifiedAfterScanning: true }));
      await assertSucceeds(updateDoc(doc(adminDb, "mesh_excel_invoices", "mei_posted_1"), { modifiedAfterScanning: true }));
      await assertFails(
        setDoc(doc(operatorDb, "mesh_excel_post_locks", "edit_req__mei_posted_1__op1"), {
          invoiceId: "mei_posted_1",
          lockType: "post_scan_edit",
          requestId: "op1",
          reference: "34340681C"
        })
      );
      await assertSucceeds(
        setDoc(doc(adminDb, "mesh_excel_post_locks", "edit_req__mei_posted_1__mgr1"), {
          invoiceId: "mei_posted_1",
          lockType: "post_scan_edit",
          requestId: "mgr1",
          reference: "34340681C"
        })
      );
    });

    await scenario("13. mesh_excel_invoices_private allows Manager list (batched reports) while blocking Operator list enumeration", async () => {
      await assertFails(getDocs(collection(operatorDb, "mesh_excel_invoices_private")));
      await assertSucceeds(getDoc(doc(operatorDb, "mesh_excel_invoices_private", "mei_posted_1")));
      await assertSucceeds(getDocs(collection(adminDb, "mesh_excel_invoices_private")));
    });
  } finally {
    await testEnv.cleanup();
  }

  console.log(`\nFIRESTORE RULES TEST SUMMARY: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

runRulesTests().catch((err) => {
  console.error("Fatal error running Firestore rules tests:", err);
  process.exit(1);
});
