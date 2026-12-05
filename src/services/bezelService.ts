import {
  doc,
  getDoc,
  getDocFromServer,
  setDoc,
  deleteDoc,
  runTransaction,
  collection,
  getDocs,
  getDocsFromServer,
  serverTimestamp,
  query,
  where,
  orderBy,
  writeBatch
} from "firebase/firestore";
import { db } from "../firebase";
import {
  BezelReference,
  BezelOperation,
  BezelTruckItem,
  BezelOperationType,
  BezelInvoice
} from "../types";

// In-Memory Idempotency & In-Flight Concurrency Guard (Window: 5 seconds)
const bezelDuplicateGuard = new Map<string, number>();
const inFlightBezelOps = new Set<string>();

function acquireBezelOpLock(key: string): void {
  if (inFlightBezelOps.has(key)) {
    throw new Error("This Bezel operation is already being processed. Please wait.");
  }
  const now = Date.now();
  const lastTime = bezelDuplicateGuard.get(key);
  if (lastTime && now - lastTime < 5000) {
    throw new Error("Duplicate operation detected. Please wait a moment.");
  }
  inFlightBezelOps.add(key);
}

function releaseBezelOpLock(key: string, succeeded: boolean): void {
  inFlightBezelOps.delete(key);
  if (succeeded) {
    bezelDuplicateGuard.set(key, Date.now());
  }
}

function checkAndSetIdempotency(key: string): void {
  const now = Date.now();
  const lastTime = bezelDuplicateGuard.get(key);
  if (lastTime && now - lastTime < 5000) {
    throw new Error("Duplicate operation detected. Please wait a moment.");
  }
  bezelDuplicateGuard.set(key, now);
}

// Clean undefined values before writing to Firestore
function cleanData<T extends Record<string, any>>(obj: T): T {
  const result: any = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      result[k] = v;
    }
  }
  return result;
}

/**
 * Generates a unique, stable business operation ID for Bezel.
 */
export function generateBezelOpId(prefix = "bz-op"): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
}

/**
 * Official Unit Price List for Bezel Components
 * - A015E335A: 2.32 € (PSA)
 * - A024H181B: 2.71 € (PSA)
 * - A025B907B: 1.38 € (OPEL)
 */
export const BEZEL_PRICES: Record<string, number> = {
  "A015E335A": 2.32,
  "A024H181B": 2.71,
  "A025B907B": 1.38
};

export function getBezelPrice(refOrCode: BezelReference | string | undefined): number {
  if (!refOrCode) return 0;
  if (typeof refOrCode === "object") {
    if (typeof refOrCode.price === "number" && refOrCode.price > 0) return refOrCode.price;
    const key = (refOrCode.code || refOrCode.id || "").toUpperCase().trim();
    return BEZEL_PRICES[key] || 0;
  }
  const key = String(refOrCode).toUpperCase().trim();
  return BEZEL_PRICES[key] || 0;
}

/**
 * Official Bezel Reference Seed Data (From EPP Natur Specification)
 * 3 Official References:
 * - A015E335A: Rim Badge GT P64-P74 (support + letters) | Client: PSA | Price: 2.32 €
 * - A024H181B: BEZEL R8 STW | Client: PSA | Price: 2.71 €
 * - A025B907B: BEZEL ASSY OV64 SW 6H SPOKE | Client: OPEL | Price: 1.38 €
 */
export const INITIAL_BEZEL_SEEDS: Omit<BezelReference, "createdAt" | "updatedAt">[] = [
  {
    id: "A015E335A",
    code: "A015E335A",
    description: "Rim Badge GT P64-P74 (support + letters)",
    client: "PSA",
    price: 2.32,
    stock1: 0,
    stock2: 0,
    active: true
  },
  {
    id: "A024H181B",
    code: "A024H181B",
    description: "BEZEL R8 STW",
    client: "PSA",
    price: 2.71,
    stock1: 0,
    stock2: 0,
    active: true
  },
  {
    id: "A025B907B",
    code: "A025B907B",
    description: "BEZEL ASSY OV64 SW 6H SPOKE",
    client: "OPEL",
    price: 1.38,
    stock1: 0,
    stock2: 0,
    active: true
  }
];

/**
 * Seeds and synchronizes official Bezel references.
 * Strictly reads from the authoritative Firestore server (never trusts an empty local cache)
 * and NEVER overwrites stock1, stock2, or totalStock with zero.
 */
export async function seedBezelReferencesIfEmpty(): Promise<boolean> {
  try {
    // Must read directly from the Firestore server so an empty or offline local IndexedDB cache
    // can never trick the app into thinking bezel_references is empty.
    const snap = await getDocsFromServer(collection(db, "bezel_references"));
    const existingDocsMap = new Map(snap.docs.map((d) => [d.id, d]));
    const now = new Date().toISOString();
    let modified = false;

    for (const seed of INITIAL_BEZEL_SEEDS) {
      const existingDoc = existingDocsMap.get(seed.id);
      if (existingDoc) {
        // Document exists on server: NEVER touch stock1, stock2, or totalStock.
        // Only patch static catalog metadata if missing.
        const data = existingDoc.data();
        if (!data.client || data.description !== seed.description || data.price !== seed.price) {
          await setDoc(
            existingDoc.ref,
            cleanData({
              id: seed.id,
              code: seed.code,
              description: seed.description,
              client: seed.client,
              price: seed.price,
              active: true
            }),
            { merge: true }
          );
          modified = true;
        }
      } else {
        // Double-check bezel_operations on the server before creating a new reference doc
        // so that if operations exist, stock is recovered from the latest operation rather than 0.
        const opsQ = query(
          collection(db, "bezel_operations"),
          where("reference", "==", seed.id)
        );
        const opsSnap = await getDocsFromServer(opsQ);
        let initialS1 = 0;
        let initialS2 = 0;
        if (!opsSnap.empty) {
          const ops = opsSnap.docs
            .map((d) => d.data() as BezelOperation)
            .filter((o) => o.status !== "reversed");
          ops.sort((a: any, b: any) => {
            const sa = a.serverTimestamp?.seconds || 0;
            const sb = b.serverTimestamp?.seconds || 0;
            if (sa !== sb) return sb - sa;
            return String(b.timestamp || "").localeCompare(String(a.timestamp || ""));
          });
          if (ops.length > 0) {
            initialS1 = typeof ops[0].stock1After === "number" ? ops[0].stock1After : 0;
            initialS2 = typeof ops[0].stock2After === "number" ? ops[0].stock2After : 0;
          }
        }

        const refDoc = doc(db, "bezel_references", seed.id);
        await setDoc(
          refDoc,
          cleanData({
            id: seed.id,
            code: seed.code,
            description: seed.description,
            client: seed.client,
            price: seed.price,
            stock1: initialS1,
            stock2: initialS2,
            totalStock: initialS1 + initialS2,
            active: true,
            createdAt: now,
            updatedAt: now
          }),
          { merge: true }
        );
        modified = true;
      }
    }
    return modified;
  } catch (err) {
    // If offline or server read fails, abort silently and never overwrite any reference document
    console.warn("[BezelService] Seeding check skipped (server unreachable):", err);
    return false;
  }
}

/**
 * 1. NEW TRUCK
 * Receive Bezel material into the factory.
 * Destination choice per item: [ STOCK 1 ] OR [ STOCK 2 ]
 * S1: Stock 1 + qty
 * S2: Stock 2 + qty
 * Atomic execution across all items in the truck.
 */
export async function executeBezelNewTruck(params: {
  invoiceNumber?: string;
  items: BezelTruckItem[];
  operatorName: string;
  operatorId?: string;
  idempotencyKey?: string;
}): Promise<{ success: boolean; operations: BezelOperation[] }> {
  if (!params.items || params.items.length === 0) {
    throw new Error("Truck must contain at least one item.");
  }

  const key = params.idempotencyKey || `truck-${params.items.map((i) => `${i.reference}:${i.quantity}`).join("-")}`;
  checkAndSetIdempotency(key);

  for (const item of params.items) {
    if (!item.reference || !item.reference.trim()) {
      throw new Error("All truck items must have a valid reference.");
    }
    const qty = Number(item.quantity);
    if (isNaN(qty) || qty <= 0) {
      throw new Error(`Quantity for ${item.reference} must be greater than zero.`);
    }
    if (item.destinationStock !== "STOCK 1" && item.destinationStock !== "STOCK 2") {
      throw new Error(`Destination for ${item.reference} must be STOCK 1 or STOCK 2.`);
    }
  }

  const nowIso = new Date().toISOString();
  const operationsCreated: BezelOperation[] = [];

  await runTransaction(db, async (transaction) => {
    // 1. Group deltas by normalized uppercase reference
    const refMap = new Map<string, { delta1: number; delta2: number }>();
    for (const item of params.items) {
      const refCode = item.reference.trim().toUpperCase();
      const cur = refMap.get(refCode) || { delta1: 0, delta2: 0 };
      if (item.destinationStock === "STOCK 1") {
        cur.delta1 += Number(item.quantity);
      } else {
        cur.delta2 += Number(item.quantity);
      }
      refMap.set(refCode, cur);
    }

    // 2. Read authoritative state for all affected references
    const refDocs = new Map<string, { docRef: any; data: BezelReference }>();
    for (const refCode of refMap.keys()) {
      const docRef = doc(db, "bezel_references", refCode);
      const snap = await transaction.get(docRef);
      if (!snap.exists()) {
        // Auto-create reference if it doesn't exist yet
        const newRef: BezelReference = {
          id: refCode,
          code: refCode,
          description: `Bezel Component ${refCode}`,
          stock1: 0,
          stock2: 0,
          totalStock: 0,
          active: true,
          createdAt: nowIso,
          updatedAt: nowIso,
          createdBy: params.operatorName
        };
        refDocs.set(refCode, { docRef, data: newRef });
      } else {
        refDocs.set(refCode, { docRef, data: snap.data() as BezelReference });
      }
    }

    // 3. Compute new stock levels and record operations
    for (const item of params.items) {
      const refCode = item.reference.trim().toUpperCase();
      const entry = refDocs.get(refCode)!;
      const curRef = entry.data;

      const qty = Number(item.quantity);
      const opId = generateBezelOpId("bz-truck");

      const s1Before = curRef.stock1 || 0;
      const s2Before = curRef.stock2 || 0;

      let s1After = s1Before;
      let s2After = s2Before;

      if (item.destinationStock === "STOCK 1") {
        s1After += qty;
        curRef.stock1 = s1After;
      } else {
        s2After += qty;
        curRef.stock2 = s2After;
      }
      curRef.totalStock = (curRef.stock1 || 0) + (curRef.stock2 || 0);
      curRef.updatedAt = nowIso;
      curRef.lastOperation = "NEW_TRUCK";

      const opRecord: BezelOperation = {
        id: opId,
        operationType: "NEW_TRUCK",
        reference: refCode,
        quantity: qty,
        destinationStock: item.destinationStock,
        invoiceNumber: params.invoiceNumber || "",
        operatorName: params.operatorName,
        operatorId: params.operatorId || "",
        timestamp: nowIso,
        stock1Before: s1Before,
        stock1After: s1After,
        stock2Before: s2Before,
        stock2After: s2After,
        status: "completed"
      };

      const opDocRef = doc(db, "bezel_operations", opId);
      transaction.set(opDocRef, cleanData({
        ...opRecord,
        serverTimestamp: serverTimestamp()
      }));

      operationsCreated.push(opRecord);
    }

    // 4. Commit all reference updates
    for (const [refCode, entry] of refDocs.entries()) {
      transaction.set(entry.docRef, cleanData({
        ...entry.data,
        updatedAt: nowIso,
        serverTimestamp: serverTimestamp()
      }), { merge: true });
    }

    // 5. Authoritatively record into bezel_invoices
    const invNum = (params.invoiceNumber && params.invoiceNumber.trim()) 
      ? params.invoiceNumber.trim().toUpperCase() 
      : `TRK-${Date.now().toString().slice(-6)}`;
    
    const invoiceId = `bz-inv-${invNum.replace(/[^a-zA-Z0-9_-]/g, "_")}-${Date.now().toString().slice(-4)}`;
    const invoiceDocRef = doc(db, "bezel_invoices", invoiceId);

    const totalQty = params.items.reduce((sum, it) => sum + (Number(it.quantity) || 0), 0);
    const uniqueRefs = Array.from(new Set(params.items.map(it => it.reference.trim().toUpperCase())));

    const invoiceData: BezelInvoice = {
      id: invoiceId,
      invoiceNumber: invNum,
      date: nowIso.slice(0, 10),
      timestamp: nowIso,
      operator: params.operatorName,
      shift: (params as any).shift || "SHIFT A",
      items: params.items.map((it, idx) => ({
        id: `it-${idx + 1}-${Date.now()}`,
        reference: it.reference.trim().toUpperCase(),
        quantity: Number(it.quantity) || 0,
        destinationStock: it.destinationStock,
        operationId: operationsCreated[idx]?.id
      })),
      totalQuantity: totalQty,
      totalBoxes: params.items.length,
      references: uniqueRefs,
      status: "approved",
      createdAt: nowIso
    };

    transaction.set(invoiceDocRef, cleanData({
      ...invoiceData,
      serverTimestamp: serverTimestamp()
    }), { merge: true });
  });

  return { success: true, operations: operationsCreated };
}

/**
 * 2. ASSEMBLAGE
 * Move Bezel material from Stock 1 into Stock 2.
 * Flow: STOCK 1 → STOCK 2
 * Result: Stock 1 - qty, Stock 2 + qty
 * Prevents negative Stock 1 atomically.
 */
export async function executeBezelAssemblage(params: {
  reference: string;
  quantity: number;
  operatorName: string;
  operatorId?: string;
  notes?: string;
  idempotencyKey?: string;
}): Promise<{ success: boolean; operation: BezelOperation }> {
  const refCode = params.reference.trim().toUpperCase();
  const qty = Number(params.quantity);

  if (!refCode) throw new Error("Reference code is required.");
  if (!Number.isFinite(qty) || qty <= 0) throw new Error("Quantity must be greater than zero.");

  const key = params.idempotencyKey || `asm-${refCode}-${qty}-${(params.operatorName || "").trim().toLowerCase()}`;
  acquireBezelOpLock(key);

  const nowIso = new Date().toISOString();
  let createdOp: BezelOperation | null = null;
  let succeeded = false;

  try {
  await runTransaction(db, async (transaction) => {
    const docRef = doc(db, "bezel_references", refCode);
    const snap = await transaction.get(docRef);

    if (!snap.exists()) {
      throw new Error(`Reference ${refCode} does not exist.`);
    }

    const currentData = snap.data() as BezelReference;
    const currentStock1 = currentData.stock1 || 0;
    const currentStock2 = currentData.stock2 || 0;

    if (currentStock1 < qty) {
      throw new Error(
        `Insufficient Stock 1 for ${refCode}. Available: ${currentStock1}, Requested: ${qty}`
      );
    }

    const newStock1 = currentStock1 - qty;
    const newStock2 = currentStock2 + qty;
    const opId = generateBezelOpId("bz-asm");

    const opRecord: BezelOperation = {
      id: opId,
      operationType: "BEZEL_ASSEMBLAGE",
      reference: refCode,
      quantity: qty,
      sourceStock: "STOCK 1",
      destinationStock: "STOCK 2",
      operatorName: params.operatorName,
      operatorId: params.operatorId || "",
      timestamp: nowIso,
      stock1Before: currentStock1,
      stock1After: newStock1,
      stock2Before: currentStock2,
      stock2After: newStock2,
      status: "completed",
      notes: params.notes || ""
    };

    // Update reference
    transaction.update(docRef, cleanData({
      stock1: newStock1,
      stock2: newStock2,
      totalStock: newStock1 + newStock2,
      updatedAt: nowIso,
      lastOperation: "BEZEL_ASSEMBLAGE",
      serverTimestamp: serverTimestamp()
    }));

    // Record operation
    const opDocRef = doc(db, "bezel_operations", opId);
    transaction.set(opDocRef, cleanData({
      ...opRecord,
      serverTimestamp: serverTimestamp()
    }));

    createdOp = opRecord;
  });
  succeeded = true;
  return { success: true, operation: createdOp! };
  } finally {
    releaseBezelOpLock(key, succeeded);
  }
}

/**
 * 3. DELIVERY
 * Remove finished Bezel material from Stock 2.
 * Flow: STOCK 2 → OUT
 * Result: Stock 2 - qty
 * Prevents negative Stock 2 atomically.
 */
export async function executeBezelDelivery(params: {
  reference: string;
  quantity: number;
  invoiceNumber?: string;
  operatorName: string;
  operatorId?: string;
  notes?: string;
  idempotencyKey?: string;
}): Promise<{ success: boolean; operation: BezelOperation }> {
  const refCode = params.reference.trim().toUpperCase();
  const qty = Number(params.quantity);

  if (!refCode) throw new Error("Reference code is required.");
  if (!Number.isFinite(qty) || qty <= 0) throw new Error("Quantity must be greater than zero.");

  const key = params.idempotencyKey || `del-${refCode}-${qty}-${(params.invoiceNumber || "").trim().toUpperCase()}-${(params.operatorName || "").trim().toLowerCase()}`;
  acquireBezelOpLock(key);

  const nowIso = new Date().toISOString();
  let createdOp: BezelOperation | null = null;
  let succeeded = false;

  try {
  await runTransaction(db, async (transaction) => {
    const docRef = doc(db, "bezel_references", refCode);
    const snap = await transaction.get(docRef);

    if (!snap.exists()) {
      throw new Error(`Reference ${refCode} does not exist.`);
    }

    const currentData = snap.data() as BezelReference;
    const currentStock1 = currentData.stock1 || 0;
    const currentStock2 = currentData.stock2 || 0;

    if (currentStock2 < qty) {
      throw new Error(
        `Insufficient Stock 2 for delivery of ${refCode}. Available: ${currentStock2}, Requested: ${qty}`
      );
    }

    const newStock2 = currentStock2 - qty;
    const opId = generateBezelOpId("bz-del");

    const opRecord: BezelOperation = {
      id: opId,
      operationType: "BEZEL_DELIVERY",
      reference: refCode,
      quantity: qty,
      sourceStock: "STOCK 2",
      destinationStock: "OUT",
      invoiceNumber: params.invoiceNumber || "",
      operatorName: params.operatorName,
      operatorId: params.operatorId || "",
      timestamp: nowIso,
      stock1Before: currentStock1,
      stock1After: currentStock1,
      stock2Before: currentStock2,
      stock2After: newStock2,
      status: "completed",
      notes: params.notes || ""
    };

    // Update reference
    transaction.update(docRef, cleanData({
      stock2: newStock2,
      totalStock: currentStock1 + newStock2,
      updatedAt: nowIso,
      lastOperation: "BEZEL_DELIVERY",
      serverTimestamp: serverTimestamp()
    }));

    // Record operation
    const opDocRef = doc(db, "bezel_operations", opId);
    transaction.set(opDocRef, cleanData({
      ...opRecord,
      serverTimestamp: serverTimestamp()
    }));

    createdOp = opRecord;
  });
  succeeded = true;
  return { success: true, operation: createdOp! };
  } finally {
    releaseBezelOpLock(key, succeeded);
  }
}

export interface BezelBatchDeliveryItem {
  reference: string; // The Bezel reference to deduct from S2 (e.g. A025B907B)
  quantity: number;
  sourceSWRef?: string; // The SW reference that triggered the deduction (e.g. R001H666A)
  description?: string;
  orderNumber?: string;
}

/**
 * 3B. BATCH DELIVERY (SW -> BEZEL STOCK 2 OUT)
 * Executes batch dispatch of Bezels from Stock 2 derived from SW delivery invoice.
 * Atomically validates Stock 2 balances, decrements S2, and logs operations & invoice.
 */
export async function executeBezelBatchDelivery(params: {
  invoiceNumber: string;
  items: BezelBatchDeliveryItem[];
  operatorName: string;
  operatorId?: string;
  notes?: string;
  idempotencyKey?: string;
}): Promise<{
  success: boolean;
  totalQuantity: number;
  operations: BezelOperation[];
  invoiceId: string;
}> {
  if (!params.items || params.items.length === 0) {
    throw new Error("No bezel items provided for delivery.");
  }

  const cleanInvoice = params.invoiceNumber?.trim().toUpperCase() || `BZ-DEL-${Date.now().toString().slice(-6)}`;
  const itemsFingerprint = params.items.map(it => `${it.reference.trim().toUpperCase()}:${Number(it.quantity) || 0}`).join(",");
  const key = params.idempotencyKey || `bz-del-batch-${cleanInvoice}-${itemsFingerprint}`;
  acquireBezelOpLock(key);

  const nowIso = new Date().toISOString();
  const operationsCreated: BezelOperation[] = [];
  let succeeded = false;
  try {

  // Group total quantities requested by bezel reference
  const refTotals = new Map<string, number>();
  for (const it of params.items) {
    const code = it.reference.trim().toUpperCase();
    const q = Number(it.quantity);
    if (isNaN(q) || q <= 0) continue;
    refTotals.set(code, (refTotals.get(code) || 0) + q);
  }

  if (refTotals.size === 0) {
    throw new Error("All delivery items have zero or invalid quantities.");
  }

  let invoiceId = "";

  await runTransaction(db, async (transaction) => {
    // 1. Read all affected bezel reference docs
    const refDocs = new Map<string, { docRef: any; currentData: BezelReference }>();

    for (const [refCode, reqQty] of refTotals.entries()) {
      const docRef = doc(db, "bezel_references", refCode);
      const snap = await transaction.get(docRef);

      if (!snap.exists()) {
        throw new Error(`Bezel reference ${refCode} does not exist in catalog.`);
      }

      const currentData = snap.data() as BezelReference;
      const currentS2 = currentData.stock2 || 0;

      if (currentS2 < reqQty) {
        throw new Error(
          `Insufficient Stock 2 for ${refCode}. Available: ${currentS2}, Requested: ${reqQty}`
        );
      }

      refDocs.set(refCode, { docRef, currentData });
    }

    // 2. Perform updates and operations
    const totalQty = params.items.reduce((sum, it) => sum + (Number(it.quantity) || 0), 0);

    for (let idx = 0; idx < params.items.length; idx++) {
      const it = params.items[idx];
      const refCode = it.reference.trim().toUpperCase();
      const qty = Number(it.quantity);
      if (qty <= 0) continue;

      const entry = refDocs.get(refCode)!;
      const s1 = entry.currentData.stock1 || 0;
      const currentS2 = entry.currentData.stock2 || 0;
      const newS2 = currentS2 - qty;
      entry.currentData.stock2 = newS2; // decrement for subsequent items of same ref

      const opId = generateBezelOpId("bz-del");
      const opRecord: BezelOperation = {
        id: opId,
        operationType: "BEZEL_DELIVERY",
        reference: refCode,
        quantity: qty,
        sourceStock: "STOCK 2",
        destinationStock: "OUT",
        invoiceNumber: cleanInvoice,
        operatorName: params.operatorName,
        operatorId: params.operatorId || "",
        timestamp: nowIso,
        stock1Before: s1,
        stock1After: s1,
        stock2Before: currentS2,
        stock2After: newS2,
        status: "completed",
        notes: `SW: ${it.sourceSWRef || "Direct"} (${it.description || ""}) -> Bezel S2: ${refCode}${params.notes ? ` - ${params.notes}` : ""}`
      };

      const opDocRef = doc(db, "bezel_operations", opId);
      transaction.set(opDocRef, cleanData({
        ...opRecord,
        serverTimestamp: serverTimestamp()
      }));

      operationsCreated.push(opRecord);
    }

    // 3. Write updated references
    for (const [refCode, entry] of refDocs.entries()) {
      const s1 = entry.currentData.stock1 || 0;
      const s2 = entry.currentData.stock2 || 0;
      transaction.set(entry.docRef, cleanData({
        ...entry.currentData,
        stock1: s1,
        stock2: s2,
        totalStock: s1 + s2,
        updatedAt: nowIso,
        lastOperation: "BEZEL_DELIVERY",
        serverTimestamp: serverTimestamp()
      }), { merge: true });
    }

    // Delivery dispatches are logged authoritatively into bezel_operations.
    // They are not incoming invoices and must not appear in the incoming invoices register.
    invoiceId = cleanInvoice;
  });

  succeeded = true;
  return {
    success: true,
    totalQuantity: operationsCreated.reduce((sum, op) => sum + op.quantity, 0),
    operations: operationsCreated,
    invoiceId
  };
  } finally {
    releaseBezelOpLock(key, succeeded);
  }
}

/**
 * 4. RETURN
 * Return Bezel material from Stock 2 back to Stock 1.
 * Flow: STOCK 2 → STOCK 1
 * Result: Stock 2 - qty, Stock 1 + qty
 * Prevents negative Stock 2 atomically.
 */
export async function executeBezelReturn(params: {
  reference: string;
  quantity: number;
  operatorName: string;
  operatorId?: string;
  notes?: string;
  idempotencyKey?: string;
}): Promise<{ success: boolean; operation: BezelOperation }> {
  const refCode = params.reference.trim().toUpperCase();
  const qty = Number(params.quantity);

  if (!refCode) throw new Error("Reference code is required.");
  if (!Number.isFinite(qty) || qty <= 0) throw new Error("Quantity must be greater than zero.");

  const key = params.idempotencyKey || `ret-${refCode}-${qty}-${(params.operatorName || "").trim().toLowerCase()}`;
  acquireBezelOpLock(key);

  const nowIso = new Date().toISOString();
  let createdOp: BezelOperation | null = null;
  let succeeded = false;

  try {
  await runTransaction(db, async (transaction) => {
    const docRef = doc(db, "bezel_references", refCode);
    const snap = await transaction.get(docRef);

    if (!snap.exists()) {
      throw new Error(`Reference ${refCode} does not exist.`);
    }

    const currentData = snap.data() as BezelReference;
    const currentStock1 = currentData.stock1 || 0;
    const currentStock2 = currentData.stock2 || 0;

    if (currentStock2 < qty) {
      throw new Error(
        `Insufficient Stock 2 to return for ${refCode}. Available: ${currentStock2}, Requested: ${qty}`
      );
    }

    const newStock2 = currentStock2 - qty;
    const newStock1 = currentStock1 + qty;
    const opId = generateBezelOpId("bz-ret");

    const opRecord: BezelOperation = {
      id: opId,
      operationType: "BEZEL_RETURN",
      reference: refCode,
      quantity: qty,
      sourceStock: "STOCK 2",
      destinationStock: "STOCK 1",
      operatorName: params.operatorName,
      operatorId: params.operatorId || "",
      timestamp: nowIso,
      stock1Before: currentStock1,
      stock1After: newStock1,
      stock2Before: currentStock2,
      stock2After: newStock2,
      status: "completed",
      notes: params.notes || ""
    };

    // Update reference
    transaction.update(docRef, cleanData({
      stock1: newStock1,
      stock2: newStock2,
      totalStock: newStock1 + newStock2,
      updatedAt: nowIso,
      lastOperation: "BEZEL_RETURN",
      serverTimestamp: serverTimestamp()
    }));

    // Record operation
    const opDocRef = doc(db, "bezel_operations", opId);
    transaction.set(opDocRef, cleanData({
      ...opRecord,
      serverTimestamp: serverTimestamp()
    }));

    createdOp = opRecord;
  });
  succeeded = true;
  return { success: true, operation: createdOp! };
  } finally {
    releaseBezelOpLock(key, succeeded);
  }
}

/**
 * 5. SCRAP / NOK
 * Remove defective/NOK Bezel material from explicit source:
 * [ STOCK 1 ] OR [ STOCK 2 ]
 * S1: Stock 1 - qty
 * S2: Stock 2 - qty
 * Never remove from both automatically.
 */
export async function executeBezelScrap(params: {
  reference: string;
  quantity: number;
  sourceStock: "STOCK 1" | "STOCK 2";
  reason?: string;
  operatorName: string;
  operatorId?: string;
  notes?: string;
  idempotencyKey?: string;
}): Promise<{ success: boolean; operation: BezelOperation }> {
  const refCode = params.reference.trim().toUpperCase();
  const qty = Number(params.quantity);

  if (!refCode) throw new Error("Reference code is required.");
  if (!Number.isFinite(qty) || qty <= 0) throw new Error("Quantity must be greater than zero.");
  if (params.sourceStock !== "STOCK 1" && params.sourceStock !== "STOCK 2") {
    throw new Error("Must explicitly specify source stock as STOCK 1 or STOCK 2.");
  }

  const key = params.idempotencyKey || `scr-${refCode}-${params.sourceStock}-${qty}-${(params.operatorName || "").trim().toLowerCase()}`;
  acquireBezelOpLock(key);

  const nowIso = new Date().toISOString();
  let createdOp: BezelOperation | null = null;
  let succeeded = false;

  try {
  await runTransaction(db, async (transaction) => {
    const docRef = doc(db, "bezel_references", refCode);
    const snap = await transaction.get(docRef);

    if (!snap.exists()) {
      throw new Error(`Reference ${refCode} does not exist.`);
    }

    const currentData = snap.data() as BezelReference;
    const currentStock1 = currentData.stock1 || 0;
    const currentStock2 = currentData.stock2 || 0;

    let newStock1 = currentStock1;
    let newStock2 = currentStock2;

    if (params.sourceStock === "STOCK 1") {
      if (currentStock1 < qty) {
        throw new Error(
          `Insufficient Stock 1 for scrap of ${refCode}. Available: ${currentStock1}, Requested: ${qty}`
        );
      }
      newStock1 = currentStock1 - qty;
    } else {
      if (currentStock2 < qty) {
        throw new Error(
          `Insufficient Stock 2 for scrap of ${refCode}. Available: ${currentStock2}, Requested: ${qty}`
        );
      }
      newStock2 = currentStock2 - qty;
    }

    const opId = generateBezelOpId("bz-scr");

    const opRecord: BezelOperation = {
      id: opId,
      operationType: "BEZEL_SCRAP",
      reference: refCode,
      quantity: qty,
      sourceStock: params.sourceStock,
      destinationStock: "SCRAP",
      reason: params.reason || "NOK Defect",
      operatorName: params.operatorName,
      operatorId: params.operatorId || "",
      timestamp: nowIso,
      stock1Before: currentStock1,
      stock1After: newStock1,
      stock2Before: currentStock2,
      stock2After: newStock2,
      status: "completed",
      notes: params.notes || ""
    };

    // Update reference
    transaction.update(docRef, cleanData({
      stock1: newStock1,
      stock2: newStock2,
      totalStock: newStock1 + newStock2,
      updatedAt: nowIso,
      lastOperation: "BEZEL_SCRAP",
      serverTimestamp: serverTimestamp()
    }));

    // Record operation
    const opDocRef = doc(db, "bezel_operations", opId);
    transaction.set(opDocRef, cleanData({
      ...opRecord,
      serverTimestamp: serverTimestamp()
    }));

    createdOp = opRecord;
  });
  succeeded = true;
  return { success: true, operation: createdOp! };
  } finally {
    releaseBezelOpLock(key, succeeded);
  }
}

/**
 * Creates a new Bezel Reference in `bezel_references`
 */
export async function createBezelReference(params: {
  code: string;
  description: string;
  client?: string;
  initialStock1?: number;
  initialStock2?: number;
  operatorName: string;
}): Promise<BezelReference> {
  const code = params.code.trim().toUpperCase();
  if (!code) throw new Error("Reference code cannot be empty.");

  const s1 = Math.max(0, Number(params.initialStock1) || 0);
  const s2 = Math.max(0, Number(params.initialStock2) || 0);
  const nowIso = new Date().toISOString();

  const docRef = doc(db, "bezel_references", code);

  const newRef: BezelReference = {
    id: code,
    code,
    description: params.description.trim() || `Bezel Reference ${code}`,
    client: params.client ? params.client.trim().toUpperCase() : "",
    stock1: s1,
    stock2: s2,
    totalStock: s1 + s2,
    active: true,
    createdAt: nowIso,
    updatedAt: nowIso,
    createdBy: params.operatorName
  };

  await runTransaction(db, async (transaction) => {
    const snap = await transaction.get(docRef);
    if (snap.exists()) {
      throw new Error(`Bezel Reference "${code}" already exists.`);
    }

    transaction.set(docRef, cleanData({
      ...newRef,
      serverTimestamp: serverTimestamp()
    }));

    // If initial stocks were provided, record atomic intake operation(s) for traceability
    if (s1 > 0 || s2 > 0) {
      const opId = generateBezelOpId("bz-init");
      const opDoc = doc(db, "bezel_operations", opId);
      const opRecord: BezelOperation = {
        id: opId,
        operationType: "NEW_TRUCK",
        reference: code,
        quantity: s1 + s2,
        destinationStock: s1 > 0 && s2 > 0 ? "STOCK 1" : s1 > 0 ? "STOCK 1" : "STOCK 2",
        notes: "Initial reference setup stock",
        operatorName: params.operatorName,
        timestamp: nowIso,
        stock1Before: 0,
        stock1After: s1,
        stock2Before: 0,
        stock2After: s2,
        status: "completed"
      };
      transaction.set(opDoc, cleanData({
        ...opRecord,
        serverTimestamp: serverTimestamp()
      }));
    }
  });

  return newRef;
}

/**
 * Reverses a Bezel operation atomically (Manager supervision action)
 */
export async function reverseBezelOperation(params: {
  operationId: string;
  reason: string;
  operatorName: string;
}): Promise<void> {
  const nowIso = new Date().toISOString();

  await runTransaction(db, async (transaction) => {
    const opDocRef = doc(db, "bezel_operations", params.operationId);
    const opSnap = await transaction.get(opDocRef);

    if (!opSnap.exists()) {
      throw new Error("Operation not found.");
    }

    const opData = opSnap.data() as BezelOperation;
    if (opData.status === "reversed") {
      throw new Error("This operation has already been reversed.");
    }

    const refDocRef = doc(db, "bezel_references", opData.reference);
    const refSnap = await transaction.get(refDocRef);

    if (!refSnap.exists()) {
      throw new Error(`Associated reference ${opData.reference} not found.`);
    }

    const refData = refSnap.data() as BezelReference;
    let s1 = refData.stock1 || 0;
    let s2 = refData.stock2 || 0;
    const qty = opData.quantity;

    // Undo the stock changes according to original operation type
    switch (opData.operationType) {
      case "NEW_TRUCK":
        if (opData.destinationStock === "STOCK 1") {
          if (s1 < qty) throw new Error(`Cannot reverse: Stock 1 is now ${s1}, less than original ${qty}.`);
          s1 -= qty;
        } else {
          if (s2 < qty) throw new Error(`Cannot reverse: Stock 2 is now ${s2}, less than original ${qty}.`);
          s2 -= qty;
        }
        break;

      case "BEZEL_ASSEMBLAGE":
        // Original was S1 -> S2, so reverse is S2 -> S1
        if (s2 < qty) throw new Error(`Cannot reverse: Stock 2 is now ${s2}, less than assembled ${qty}.`);
        s2 -= qty;
        s1 += qty;
        break;

      case "BEZEL_DELIVERY":
        // Original was S2 -> OUT, so reverse is restore S2
        s2 += qty;
        break;

      case "BEZEL_RETURN":
        // Original was S2 -> S1, so reverse is S1 -> S2
        if (s1 < qty) throw new Error(`Cannot reverse: Stock 1 is now ${s1}, less than returned ${qty}.`);
        s1 -= qty;
        s2 += qty;
        break;

      case "BEZEL_SCRAP":
        // Original removed from sourceStock, so reverse adds back
        if (opData.sourceStock === "STOCK 1") {
          s1 += qty;
        } else {
          s2 += qty;
        }
        break;

      case "PHYSICAL_INVENTORY":
        // Revert back to the exact pre-inventory system stock
        if (opData.sourceStock === "STOCK 1") {
          s1 = opData.stock1Before ?? s1;
        } else {
          s2 = opData.stock2Before ?? s2;
        }
        break;

      default:
        throw new Error(`Unknown operation type: ${opData.operationType}`);
    }

    // Mark operation as reversed
    transaction.update(opDocRef, {
      status: "reversed",
      reversalReason: params.reason || "Operational correction",
      reversedAt: nowIso,
      reversedBy: params.operatorName
    });

    // Update reference stock levels
    transaction.update(refDocRef, {
      stock1: s1,
      stock2: s2,
      totalStock: s1 + s2,
      updatedAt: nowIso,
      lastOperation: `REVERSAL_${opData.operationType}`,
      serverTimestamp: serverTimestamp()
    });
  });
}

export interface BezelInventoryReconciliationEntry {
  reference: string;
  stockType: "STOCK 1" | "STOCK 2";
  previousSystemQuantity: number;
  physicalQuantity: number;
  difference: number; // physicalQuantity - previousSystemQuantity
}

export interface BezelPhysicalInventoryParams {
  adjustments: BezelInventoryReconciliationEntry[];
  managerName: string;
  managerId?: string;
  notes?: string;
  idempotencyKey?: string;
}

/**
 * 6. PHYSICAL INVENTORY / RECONCILIATION
 * Manager performs physical stock count reconciliation for Bezel references.
 * Updates the authoritative system stock to match physical count.
 * Creates immutable, traceable BezelOperation audit records for every adjusted stock.
 * Stock update + inventory record executed in ONE atomic Firestore transaction.
 */
export async function executeBezelPhysicalInventory(
  params: BezelPhysicalInventoryParams
): Promise<{ success: boolean; operations: BezelOperation[] }> {
  if ((params as any).role === "operator" || (params as any).managerRole === "operator") {
    throw new Error("PERMISSION_DENIED: Operators are not authorized to perform Bezel Physical Inventory reconciliation.");
  }
  if (!params.adjustments || params.adjustments.length === 0) {
    throw new Error("No inventory adjustments provided.");
  }

  // Idempotency guard to prevent duplicate rapid submissions
  const key =
    params.idempotencyKey ||
    `inv-${params.managerName}-${params.adjustments.map((a) => `${a.reference}:${a.stockType}:${a.physicalQuantity}`).join("-")}`;
  checkAndSetIdempotency(key);

  // Validate parameters
  for (const item of params.adjustments) {
    if (!item.reference || !item.reference.trim()) {
      throw new Error("All adjustment items must have a valid reference.");
    }
    if (item.stockType !== "STOCK 1" && item.stockType !== "STOCK 2") {
      throw new Error(`Stock type for ${item.reference} must be STOCK 1 or STOCK 2.`);
    }
    const counted = Number(item.physicalQuantity);
    if (isNaN(counted) || counted < 0) {
      throw new Error(`Physical count for ${item.reference} (${item.stockType}) must be a valid non-negative number.`);
    }
  }

  const nowIso = new Date().toISOString();
  const operationsCreated: BezelOperation[] = [];

  await runTransaction(db, async (transaction) => {
    // 1. Gather all unique reference codes
    const refCodes = Array.from(new Set(params.adjustments.map((a) => a.reference.trim())));

    // 2. Read authoritative state for all affected references inside transaction
    const refDocs = new Map<string, { docRef: any; data: BezelReference }>();
    for (const refCode of refCodes) {
      const docRef = doc(db, "bezel_references", refCode);
      const snap = await transaction.get(docRef);
      if (!snap.exists()) {
        throw new Error(`Reference "${refCode}" does not exist in the Bezel catalog.`);
      }
      refDocs.set(refCode, { docRef, data: snap.data() as BezelReference });
    }

    // 3. Process each adjustment and verify against concurrent modifications
    for (const item of params.adjustments) {
      const refCode = item.reference.trim();
      const entry = refDocs.get(refCode)!;
      const curRef = entry.data;

      const s1Before = curRef.stock1 || 0;
      const s2Before = curRef.stock2 || 0;

      const currentSystemStock = item.stockType === "STOCK 1" ? s1Before : s2Before;
      if (currentSystemStock !== item.previousSystemQuantity) {
        throw new Error(
          `Concurrent modification detected for ${refCode} (${item.stockType}). System stock changed from ${item.previousSystemQuantity} to ${currentSystemStock}. Please refresh and re-verify.`
        );
      }

      const countedQty = Number(item.physicalQuantity);
      const difference = countedQty - currentSystemStock;

      let s1After = s1Before;
      let s2After = s2Before;

      if (item.stockType === "STOCK 1") {
        s1After = countedQty;
        curRef.stock1 = s1After;
      } else {
        s2After = countedQty;
        curRef.stock2 = s2After;
      }

      curRef.totalStock = (curRef.stock1 || 0) + (curRef.stock2 || 0);
      curRef.updatedAt = nowIso;
      curRef.lastOperation = "PHYSICAL_INVENTORY";

      const opId = generateBezelOpId("bz-inv");
      const opRecord: BezelOperation = {
        id: opId,
        operationType: "PHYSICAL_INVENTORY",
        reference: refCode,
        quantity: Math.abs(difference),
        sourceStock: item.stockType,
        destinationStock: difference >= 0 ? item.stockType : "OUT",
        reason: "PHYSICAL INVENTORY",
        operatorName: params.managerName,
        operatorId: params.managerId || "",
        timestamp: nowIso,
        stock1Before: s1Before,
        stock1After: s1After,
        stock2Before: s2Before,
        stock2After: s2After,
        previousSystemQuantity: currentSystemStock,
        physicalQuantity: countedQty,
        difference: difference,
        status: "completed",
        notes:
          params.notes ||
          `PHYSICAL INVENTORY: ${item.stockType} adjusted from ${currentSystemStock} to ${countedQty} (${difference >= 0 ? `+${difference}` : difference} PCS)`
      };

      const opDocRef = doc(db, "bezel_operations", opId);
      transaction.set(
        opDocRef,
        cleanData({
          ...opRecord,
          serverTimestamp: serverTimestamp()
        })
      );

      operationsCreated.push(opRecord);
    }

    // 4. Commit authoritative stock updates for all modified references
    for (const [, entry] of refDocs.entries()) {
      transaction.set(
        entry.docRef,
        cleanData({
          ...entry.data,
          updatedAt: nowIso,
          serverTimestamp: serverTimestamp()
        }),
        { merge: true }
      );
    }
  });

  return { success: true, operations: operationsCreated };
}

/**
 * 7. BEZEL INVOICES MANAGEMENT
 */
export async function deleteBezelInvoice(invoiceId: string): Promise<void> {
  const invoiceDocRef = doc(db, "bezel_invoices", invoiceId);
  await deleteDoc(invoiceDocRef);
}

export async function clearAllBezelInvoices(): Promise<void> {
  const snap = await getDocs(collection(db, "bezel_invoices"));
  const docs = snap.docs;
  const CHUNK_SIZE = 400;
  for (let i = 0; i < docs.length; i += CHUNK_SIZE) {
    const batch = writeBatch(db);
    docs.slice(i, i + CHUNK_SIZE).forEach((d) => batch.delete(d.ref));
    await batch.commit();
  }
}

/**
 * 8. DELETE BEZEL OPERATION
 * Permanently removes a Bezel operation record and reverts its impact from reference stock.
 * - NEW_TRUCK: removes incoming material from destinationStock (Stock 1 or Stock 2).
 * - BEZEL_ASSEMBLAGE: reverses S1 -> S2 (S2 - qty, S1 + qty).
 * - BEZEL_DELIVERY: restores material to Stock 2 (S2 + qty).
 * - BEZEL_RETURN: reverses S2 -> S1 (S1 - qty, S2 + qty).
 * - BEZEL_SCRAP: restores material back to sourceStock (S1 or S2 + qty).
 * - PHYSICAL_INVENTORY: restores stock to pre-inventory system stock (stock1Before / stock2Before).
 * If the operation is already 'reversed', its stock impact was already undone, so only the document is deleted.
 * Executed in one atomic Firestore transaction.
 */
export async function deleteBezelOperation(params: {
  operationId: string;
  operatorName: string;
  reason?: string;
}): Promise<void> {
  const nowIso = new Date().toISOString();

  await runTransaction(db, async (transaction) => {
    const opDocRef = doc(db, "bezel_operations", params.operationId);
    const opSnap = await transaction.get(opDocRef);

    if (!opSnap.exists()) {
      throw new Error("Operation not found.");
    }

    const opData = opSnap.data() as BezelOperation;

    // If not already reversed, we must revert its effect from the reference stock
    if (opData.status !== "reversed") {
      const refDocRef = doc(db, "bezel_references", opData.reference);
      const refSnap = await transaction.get(refDocRef);

      if (!refSnap.exists()) {
        throw new Error(`Associated reference ${opData.reference} not found.`);
      }

      const refData = refSnap.data() as BezelReference;
      let s1 = refData.stock1 || 0;
      let s2 = refData.stock2 || 0;
      const qty = opData.quantity;

      switch (opData.operationType) {
        case "NEW_TRUCK":
          if (opData.destinationStock === "STOCK 1") {
            if (s1 < qty) {
              throw new Error(`Cannot delete intake: Stock 1 for ${opData.reference} (${s1}) is lower than ${qty}. Material was already consumed.`);
            }
            s1 -= qty;
          } else {
            if (s2 < qty) {
              throw new Error(`Cannot delete intake: Stock 2 for ${opData.reference} (${s2}) is lower than ${qty}. Material was already consumed.`);
            }
            s2 -= qty;
          }
          break;

        case "BEZEL_ASSEMBLAGE":
          if (s2 < qty) {
            throw new Error(`Cannot delete assemblage: Stock 2 for ${opData.reference} (${s2}) is lower than ${qty}. Assembled bezels were already dispatched.`);
          }
          s2 -= qty;
          s1 += qty;
          break;

        case "BEZEL_DELIVERY":
          s2 += qty;
          break;

        case "BEZEL_RETURN":
          if (s1 < qty) {
            throw new Error(`Cannot delete return: Stock 1 for ${opData.reference} (${s1}) is lower than ${qty}. Returned bezels were already consumed.`);
          }
          s1 -= qty;
          s2 += qty;
          break;

        case "BEZEL_SCRAP":
          if (opData.sourceStock === "STOCK 1") {
            s1 += qty;
          } else {
            s2 += qty;
          }
          break;

        case "PHYSICAL_INVENTORY":
          if (opData.sourceStock === "STOCK 1") {
            s1 = opData.stock1Before ?? s1;
          } else {
            s2 = opData.stock2Before ?? s2;
          }
          break;

        default:
          break;
      }

      transaction.update(refDocRef, cleanData({
        stock1: s1,
        stock2: s2,
        totalStock: s1 + s2,
        updatedAt: nowIso,
        lastOperation: `DELETED_${opData.operationType}`,
        serverTimestamp: serverTimestamp()
      }));
    }

    // Delete the operation document
    transaction.delete(opDocRef);
  });
}

export interface EditBezelOperationParams {
  operationId: string;
  operatorName: string;
  newQuantity: number;
  newReference?: string;
  newDestinationStock?: "STOCK 1" | "STOCK 2";
  newSourceStock?: "STOCK 1" | "STOCK 2";
  newInvoiceNumber?: string;
  newReason?: string;
  newNotes?: string;
}

/**
 * 9. EDIT BEZEL OPERATION
 * Atomically modifies a Bezel operation record and adjusts the reference stock accordingly.
 * Reverts the old operation's effect from stock, and applies the new parameters.
 * Validates stock availability and guarantees non-negative stock.
 */
export async function editBezelOperation(params: EditBezelOperationParams): Promise<void> {
  const newQty = Number(params.newQuantity);
  if (isNaN(newQty) || newQty <= 0) {
    throw new Error("Quantity must be a positive number.");
  }

  const nowIso = new Date().toISOString();

  await runTransaction(db, async (transaction) => {
    const opDocRef = doc(db, "bezel_operations", params.operationId);
    const opSnap = await transaction.get(opDocRef);

    if (!opSnap.exists()) {
      throw new Error("Operation not found.");
    }

    const opData = opSnap.data() as BezelOperation;
    const oldQty = opData.quantity;
    const oldRefCode = opData.reference;
    const newRefCode = params.newReference ? params.newReference.trim().toUpperCase() : oldRefCode;
    const newDestStock = params.newDestinationStock || opData.destinationStock;
    const newSrcStock = params.newSourceStock || opData.sourceStock;

    // If operation is already reversed, update metadata only (stock was already detached)
    if (opData.status === "reversed") {
      transaction.update(opDocRef, cleanData({
        invoiceNumber: params.newInvoiceNumber !== undefined ? params.newInvoiceNumber.trim() : opData.invoiceNumber,
        reason: params.newReason !== undefined ? params.newReason.trim() : opData.reason,
        notes: params.newNotes !== undefined ? params.newNotes.trim() : opData.notes,
        updatedAt: nowIso,
        lastEditedBy: params.operatorName
      }));
      return;
    }

    // If reference is unchanged:
    if (oldRefCode === newRefCode) {
      const refDocRef = doc(db, "bezel_references", oldRefCode);
      const refSnap = await transaction.get(refDocRef);

      if (!refSnap.exists()) {
        throw new Error(`Reference ${oldRefCode} not found.`);
      }

      const refData = refSnap.data() as BezelReference;
      let s1 = refData.stock1 || 0;
      let s2 = refData.stock2 || 0;

      // 1. Revert old operation effect from stock
      switch (opData.operationType) {
        case "NEW_TRUCK":
          if (opData.destinationStock === "STOCK 1") s1 -= oldQty;
          else s2 -= oldQty;
          break;
        case "BEZEL_ASSEMBLAGE":
          s2 -= oldQty;
          s1 += oldQty;
          break;
        case "BEZEL_DELIVERY":
          s2 += oldQty;
          break;
        case "BEZEL_RETURN":
          s1 -= oldQty;
          s2 += oldQty;
          break;
        case "BEZEL_SCRAP":
          if (opData.sourceStock === "STOCK 1") s1 += oldQty;
          else s2 += oldQty;
          break;
        case "PHYSICAL_INVENTORY":
          if (opData.sourceStock === "STOCK 1") s1 = opData.stock1Before ?? s1;
          else s2 = opData.stock2Before ?? s2;
          break;
      }

      // 2. Apply new operation effect to stock
      switch (opData.operationType) {
        case "NEW_TRUCK":
          if (newDestStock === "STOCK 1") s1 += newQty;
          else s2 += newQty;
          break;
        case "BEZEL_ASSEMBLAGE":
          if (s1 < newQty) throw new Error(`Insufficient Stock 1 (${s1}) for assemblage of ${newQty}.`);
          s1 -= newQty;
          s2 += newQty;
          break;
        case "BEZEL_DELIVERY":
          if (s2 < newQty) throw new Error(`Insufficient Stock 2 (${s2}) for delivery of ${newQty}.`);
          s2 -= newQty;
          break;
        case "BEZEL_RETURN":
          if (s2 < newQty) throw new Error(`Insufficient Stock 2 (${s2}) for return of ${newQty}.`);
          s2 -= newQty;
          s1 += newQty;
          break;
        case "BEZEL_SCRAP":
          if (newSrcStock === "STOCK 1") {
            if (s1 < newQty) throw new Error(`Insufficient Stock 1 (${s1}) for scrap of ${newQty}.`);
            s1 -= newQty;
          } else {
            if (s2 < newQty) throw new Error(`Insufficient Stock 2 (${s2}) for scrap of ${newQty}.`);
            s2 -= newQty;
          }
          break;
        case "PHYSICAL_INVENTORY":
          if (newSrcStock === "STOCK 1") s1 = newQty;
          else s2 = newQty;
          break;
      }

      if (s1 < 0 || s2 < 0) {
        throw new Error(
          `Cannot edit operation: resulting stock for ${oldRefCode} would be negative (Stock 1: ${s1}, Stock 2: ${s2}). Subsequent operations already consumed part of this stock.`
        );
      }

      transaction.update(refDocRef, cleanData({
        stock1: s1,
        stock2: s2,
        totalStock: s1 + s2,
        updatedAt: nowIso,
        lastOperation: `EDIT_${opData.operationType}`,
        serverTimestamp: serverTimestamp()
      }));
    } else {
      // Reference code changed:
      const oldRefDocRef = doc(db, "bezel_references", oldRefCode);
      const newRefDocRef = doc(db, "bezel_references", newRefCode);

      const [oldSnap, newSnap] = await Promise.all([
        transaction.get(oldRefDocRef),
        transaction.get(newRefDocRef)
      ]);

      if (!oldSnap.exists()) throw new Error(`Original reference ${oldRefCode} not found.`);
      if (!newSnap.exists()) throw new Error(`Target reference ${newRefCode} not found.`);

      const oldRefData = oldSnap.data() as BezelReference;
      const newRefData = newSnap.data() as BezelReference;

      let oldS1 = oldRefData.stock1 || 0;
      let oldS2 = oldRefData.stock2 || 0;
      let newS1 = newRefData.stock1 || 0;
      let newS2 = newRefData.stock2 || 0;

      // 1. Revert on old ref
      switch (opData.operationType) {
        case "NEW_TRUCK":
          if (opData.destinationStock === "STOCK 1") oldS1 -= oldQty;
          else oldS2 -= oldQty;
          break;
        case "BEZEL_ASSEMBLAGE":
          oldS2 -= oldQty;
          oldS1 += oldQty;
          break;
        case "BEZEL_DELIVERY":
          oldS2 += oldQty;
          break;
        case "BEZEL_RETURN":
          oldS1 -= oldQty;
          oldS2 += oldQty;
          break;
        case "BEZEL_SCRAP":
          if (opData.sourceStock === "STOCK 1") oldS1 += oldQty;
          else oldS2 += oldQty;
          break;
        case "PHYSICAL_INVENTORY":
          if (opData.sourceStock === "STOCK 1") oldS1 = opData.stock1Before ?? oldS1;
          else oldS2 = opData.stock2Before ?? oldS2;
          break;
      }

      // 2. Apply on new ref
      switch (opData.operationType) {
        case "NEW_TRUCK":
          if (newDestStock === "STOCK 1") newS1 += newQty;
          else newS2 += newQty;
          break;
        case "BEZEL_ASSEMBLAGE":
          if (newS1 < newQty) throw new Error(`Insufficient Stock 1 (${newS1}) on ${newRefCode} for assemblage.`);
          newS1 -= newQty;
          newS2 += newQty;
          break;
        case "BEZEL_DELIVERY":
          if (newS2 < newQty) throw new Error(`Insufficient Stock 2 (${newS2}) on ${newRefCode} for delivery.`);
          newS2 -= newQty;
          break;
        case "BEZEL_RETURN":
          if (newS2 < newQty) throw new Error(`Insufficient Stock 2 (${newS2}) on ${newRefCode} for return.`);
          newS2 -= newQty;
          newS1 += newQty;
          break;
        case "BEZEL_SCRAP":
          if (newSrcStock === "STOCK 1") {
            if (newS1 < newQty) throw new Error(`Insufficient Stock 1 (${newS1}) on ${newRefCode} for scrap.`);
            newS1 -= newQty;
          } else {
            if (newS2 < newQty) throw new Error(`Insufficient Stock 2 (${newS2}) on ${newRefCode} for scrap.`);
            newS2 -= newQty;
          }
          break;
        case "PHYSICAL_INVENTORY":
          if (newSrcStock === "STOCK 1") newS1 = newQty;
          else newS2 = newQty;
          break;
      }

      if (oldS1 < 0 || oldS2 < 0) {
        throw new Error(
          `Cannot move operation from ${oldRefCode}: reverting original quantity would make stock negative (Stock 1: ${oldS1}, Stock 2: ${oldS2}).`
        );
      }
      if (newS1 < 0 || newS2 < 0) {
        throw new Error(
          `Cannot apply operation to ${newRefCode}: resulting stock would be negative (Stock 1: ${newS1}, Stock 2: ${newS2}).`
        );
      }

      transaction.update(oldRefDocRef, cleanData({
        stock1: oldS1,
        stock2: oldS2,
        totalStock: oldS1 + oldS2,
        updatedAt: nowIso,
        lastOperation: `EDIT_MOVED_FROM_${opData.operationType}`,
        serverTimestamp: serverTimestamp()
      }));

      transaction.update(newRefDocRef, cleanData({
        stock1: newS1,
        stock2: newS2,
        totalStock: newS1 + newS2,
        updatedAt: nowIso,
        lastOperation: `EDIT_MOVED_TO_${opData.operationType}`,
        serverTimestamp: serverTimestamp()
      }));
    }

    // Update the operation document
    transaction.update(opDocRef, cleanData({
      quantity: newQty,
      reference: newRefCode,
      destinationStock: newDestStock,
      sourceStock: newSrcStock,
      invoiceNumber: params.newInvoiceNumber !== undefined ? params.newInvoiceNumber.trim() : opData.invoiceNumber,
      reason: params.newReason !== undefined ? params.newReason.trim() : opData.reason,
      notes: params.newNotes !== undefined ? params.newNotes.trim() : opData.notes,
      updatedAt: nowIso,
      lastEditedBy: params.operatorName
    }));
  });
}

/**
 * Purges any delivery (Stock 2 OUT / MPT) invoices that were mistakenly stored
 * in the bezel_invoices collection. Delivery records belong strictly in bezel_operations.
 */
export async function cleanDeliveryInvoicesFromIncomingRegister(): Promise<number> {
  try {
    const snap = await getDocs(collection(db, "bezel_invoices"));
    let removedCount = 0;
    for (const d of snap.docs) {
      const data = d.data();
      const id = d.id.toLowerCase();
      const invNum = String(data.invoiceNumber || "").toUpperCase();
      const notes = String(data.notes || "").toLowerCase();
      const hasOutItem = Array.isArray(data.items) && data.items.some((it: any) => it.destinationStock === "OUT");

      if (
        id.startsWith("bz-del-") ||
        invNum.startsWith("MPT") ||
        invNum.startsWith("MTP") ||
        notes.includes("delivery dispatch") ||
        notes.includes("sw -> bezel") ||
        notes.includes("sw -> s2") ||
        hasOutItem
      ) {
        await deleteDoc(d.ref);
        removedCount++;
      }
    }
    return removedCount;
  } catch (err) {
    console.error("cleanDeliveryInvoicesFromIncomingRegister error:", err);
    return 0;
  }
}

/**
 * Deletes all delivery operations for a given invoice number and restores
 * their stock back to Stock 2 atomically.
 */
export async function deleteBezelDeliveryInvoice(params: {
  invoiceNumber: string;
  operatorName: string;
}): Promise<number> {
  const invNumber = params.invoiceNumber.trim();
  const q = query(
    collection(db, "bezel_operations"),
    where("operationType", "==", "BEZEL_DELIVERY")
  );
  const snap = await getDocs(q);
  let count = 0;
  for (const d of snap.docs) {
    const data = d.data() as BezelOperation;
    if ((data.invoiceNumber || "").trim().toUpperCase() === invNumber.toUpperCase()) {
      await deleteBezelOperation({
        operationId: d.id,
        operatorName: params.operatorName,
        reason: `Reversed delivery invoice ${invNumber}`
      });
      count++;
    }
  }
  return count;
}

/**
 * 10. BEZEL INVOICE ITEM ATOMIC STOCK HELPERS, EDIT & DELETE
 * Pure stock calculators ensure exact non-negative stock math and allow isolated testing.
 */
export function computeBezelInvoiceItemDeleteStock(params: {
  reference: string;
  stock1: number;
  stock2: number;
  quantity: number;
  destinationStock: "STOCK 1" | "STOCK 2";
}): { stock1: number; stock2: number; totalStock: number } {
  const qty = Number(params.quantity);
  if (!Number.isFinite(qty) || qty <= 0) {
    throw new Error("Invalid invoice item quantity.");
  }

  let s1 = Number(params.stock1) || 0;
  let s2 = Number(params.stock2) || 0;

  if (params.destinationStock === "STOCK 1") {
    if (s1 < qty) {
      throw new Error(
        `Insufficient STOCK 1 on ${params.reference} (available: ${s1} PCS, item quantity: ${qty} PCS). Reverse downstream movements before deleting.`
      );
    }
    s1 -= qty;
  } else {
    if (s2 < qty) {
      throw new Error(
        `Insufficient STOCK 2 on ${params.reference} (available: ${s2} PCS, item quantity: ${qty} PCS). Reverse downstream movements before deleting.`
      );
    }
    s2 -= qty;
  }

  return { stock1: s1, stock2: s2, totalStock: s1 + s2 };
}

export function computeBezelInvoiceItemEditStockSameRef(params: {
  reference: string;
  stock1: number;
  stock2: number;
  oldQuantity: number;
  oldDestinationStock: "STOCK 1" | "STOCK 2";
  newQuantity: number;
  newDestinationStock: "STOCK 1" | "STOCK 2";
}): { stock1: number; stock2: number; totalStock: number } {
  const oldQty = Number(params.oldQuantity);
  const newQty = Number(params.newQuantity);
  if (!Number.isInteger(newQty) || newQty <= 0) {
    throw new Error("Quantity must be a positive whole number.");
  }

  let s1 = Number(params.stock1) || 0;
  let s2 = Number(params.stock2) || 0;

  // Revert old incoming item
  if (params.oldDestinationStock === "STOCK 1") s1 -= oldQty;
  else s2 -= oldQty;

  // Apply updated incoming item
  if (params.newDestinationStock === "STOCK 1") s1 += newQty;
  else s2 += newQty;

  if (s1 < 0) {
    throw new Error(
      `Cannot apply change on ${params.reference}: STOCK 1 would become negative (${s1} PCS). Current STOCK 1 is ${params.stock1} PCS.`
    );
  }
  if (s2 < 0) {
    throw new Error(
      `Cannot apply change on ${params.reference}: STOCK 2 would become negative (${s2} PCS). Current STOCK 2 is ${params.stock2} PCS.`
    );
  }

  return { stock1: s1, stock2: s2, totalStock: s1 + s2 };
}

export function computeBezelInvoiceItemEditStockCrossRef(params: {
  oldReference: string;
  oldStock1: number;
  oldStock2: number;
  oldQuantity: number;
  oldDestinationStock: "STOCK 1" | "STOCK 2";
  newReference: string;
  newStock1: number;
  newStock2: number;
  newQuantity: number;
  newDestinationStock: "STOCK 1" | "STOCK 2";
}): {
  oldRef: { stock1: number; stock2: number; totalStock: number };
  newRef: { stock1: number; stock2: number; totalStock: number };
} {
  const newQty = Number(params.newQuantity);
  if (!Number.isInteger(newQty) || newQty <= 0) {
    throw new Error("Quantity must be a positive whole number.");
  }

  const oldRefResult = computeBezelInvoiceItemDeleteStock({
    reference: params.oldReference,
    stock1: params.oldStock1,
    stock2: params.oldStock2,
    quantity: params.oldQuantity,
    destinationStock: params.oldDestinationStock
  });

  let newS1 = Number(params.newStock1) || 0;
  let newS2 = Number(params.newStock2) || 0;
  if (params.newDestinationStock === "STOCK 1") newS1 += newQty;
  else newS2 += newQty;

  return {
    oldRef: oldRefResult,
    newRef: { stock1: newS1, stock2: newS2, totalStock: newS1 + newS2 }
  };
}

const inFlightInvoiceItemOps = new Set<string>();

/**
 * Resolves the linked NEW_TRUCK bezel_operations document ID for an invoice item.
 * Uses direct `item.operationId` when present, or falls back to matching historical operations
 * by reference, quantity, destination stock, and invoice timestamp / number.
 */
async function findMatchingNewTruckOperationId(params: {
  invoice: BezelInvoice;
  item: BezelInvoice["items"][number];
}): Promise<string | null> {
  if (params.item.operationId) {
    return params.item.operationId;
  }

  try {
    const q = query(
      collection(db, "bezel_operations"),
      where("operationType", "==", "NEW_TRUCK")
    );
    const snap = await getDocs(q);
    const targetRef = params.item.reference.trim().toUpperCase();
    const targetQty = Number(params.item.quantity);
    const targetDest = params.item.destinationStock;
    const invNum = (params.invoice.invoiceNumber || "").trim().toUpperCase();
    const invTs = typeof params.invoice.timestamp === "string" ? params.invoice.timestamp : "";

    let fallbackMatchId: string | null = null;
    for (const d of snap.docs) {
      const op = d.data() as BezelOperation;
      if (op.status === "reversed") continue;
      if ((op.reference || "").trim().toUpperCase() !== targetRef) continue;
      if (Number(op.quantity) !== targetQty) continue;
      if (op.destinationStock !== targetDest) continue;

      const opTs = typeof op.timestamp === "string" ? op.timestamp : "";
      const opInv = (op.invoiceNumber || "").trim().toUpperCase();

      if (invTs && opTs === invTs) {
        return d.id;
      }
      if (!fallbackMatchId && invNum && opInv === invNum) {
        fallbackMatchId = d.id;
      }
    }
    return fallbackMatchId;
  } catch (err) {
    console.warn("Could not look up linked bezel_operations record:", err);
    return null;
  }
}

/**
 * Atomically deletes a single item row from a Bezel incoming invoice,
 * deducts its quantity from the target Bezel reference stock (STOCK 1 or STOCK 2),
 * removes the linked NEW_TRUCK operation log if present, and updates (or removes if empty) the invoice.
 */
export async function deleteBezelInvoiceItem(params: {
  invoiceId: string;
  itemId?: string;
  itemIndex: number;
  operatorName: string;
}): Promise<{ invoiceDeleted: boolean; removedReference: string; removedQuantity: number; destinationStock: "STOCK 1" | "STOCK 2" }> {
  const lockKey = `del:${params.invoiceId}:${params.itemId || params.itemIndex}`;
  if (inFlightInvoiceItemOps.has(lockKey)) {
    throw new Error("Deletion is already in progress for this invoice item.");
  }
  inFlightInvoiceItemOps.add(lockKey);

  try {
    const invoiceDocRef = doc(db, "bezel_invoices", params.invoiceId);
    const preSnap = await getDoc(invoiceDocRef);
    if (!preSnap.exists()) {
      throw new Error("Invoice record not found.");
    }
    const preInvoice = { id: preSnap.id, ...preSnap.data() } as BezelInvoice;
    const preItems = Array.isArray(preInvoice.items) ? preInvoice.items : [];
    const preIdx = params.itemId
      ? preItems.findIndex((it) => it.id === params.itemId)
      : params.itemIndex;
    const preItem = preIdx >= 0 ? preItems[preIdx] : preItems[params.itemIndex];
    if (!preItem) {
      throw new Error("Invoice item not found or already deleted.");
    }

    const candidateOpId = await findMatchingNewTruckOperationId({
      invoice: preInvoice,
      item: preItem
    });

    const nowIso = new Date().toISOString();
    let resultSummary = {
      invoiceDeleted: false,
      removedReference: preItem.reference.trim().toUpperCase(),
      removedQuantity: Number(preItem.quantity),
      destinationStock: preItem.destinationStock
    };

    await runTransaction(db, async (transaction) => {
      // 1. Authoritative transaction reads (ALL reads before writes)
      const invSnap = await transaction.get(invoiceDocRef);
      if (!invSnap.exists()) {
        throw new Error("Invoice record not found.");
      }

      const invoiceData = { id: invSnap.id, ...invSnap.data() } as BezelInvoice;
      const items = Array.isArray(invoiceData.items) ? [...invoiceData.items] : [];
      const targetIdx = params.itemId
        ? items.findIndex((it) => it.id === params.itemId)
        : params.itemIndex;

      if (targetIdx < 0 || targetIdx >= items.length) {
        throw new Error("Invoice item not found or already deleted.");
      }

      const targetItem = items[targetIdx];
      const refCode = targetItem.reference.trim();
      const refDocRef = doc(db, "bezel_references", refCode);
      const opDocRef = candidateOpId ? doc(db, "bezel_operations", candidateOpId) : null;

      const [refSnap, opSnap] = await Promise.all([
        transaction.get(refDocRef),
        opDocRef ? transaction.get(opDocRef) : Promise.resolve(null)
      ]);

      const opData = opSnap && opSnap.exists() ? (opSnap.data() as BezelOperation) : null;
      const alreadyReversed = opData?.status === "reversed";

      if (!alreadyReversed) {
        if (!refSnap.exists()) {
          throw new Error(`Associated Bezel reference ${refCode} not found.`);
        }
        const refData = refSnap.data() as BezelReference;
        const nextStock = computeBezelInvoiceItemDeleteStock({
          reference: refCode,
          stock1: refData.stock1 || 0,
          stock2: refData.stock2 || 0,
          quantity: Number(targetItem.quantity),
          destinationStock: targetItem.destinationStock
        });

        transaction.update(
          refDocRef,
          cleanData({
            stock1: nextStock.stock1,
            stock2: nextStock.stock2,
            totalStock: nextStock.totalStock,
            updatedAt: nowIso,
            lastOperation: "DELETE_INVOICE_ITEM",
            serverTimestamp: serverTimestamp()
          })
        );
      }

      // 2. Keep bezel_operations synchronized
      if (opDocRef && opSnap && opSnap.exists()) {
        transaction.delete(opDocRef);
      }

      // 3. Remove item from bezel_invoices (or delete invoice if last item removed)
      const remainingItems = items.filter((_, idx) => idx !== targetIdx);
      if (remainingItems.length === 0) {
        transaction.delete(invoiceDocRef);
        resultSummary = {
          invoiceDeleted: true,
          removedReference: refCode,
          removedQuantity: Number(targetItem.quantity),
          destinationStock: targetItem.destinationStock
        };
      } else {
        const nextTotalQty = remainingItems.reduce((sum, it) => sum + (Number(it.quantity) || 0), 0);
        const nextUniqueRefs = Array.from(new Set(remainingItems.map((it) => it.reference.trim())));
        transaction.update(
          invoiceDocRef,
          cleanData({
            items: remainingItems,
            totalQuantity: nextTotalQty,
            totalBoxes: remainingItems.length,
            references: nextUniqueRefs,
            updatedAt: nowIso,
            lastEditedBy: params.operatorName,
            serverTimestamp: serverTimestamp()
          })
        );
        resultSummary = {
          invoiceDeleted: false,
          removedReference: refCode,
          removedQuantity: Number(targetItem.quantity),
          destinationStock: targetItem.destinationStock
        };
      }
    });

    return resultSummary;
  } finally {
    inFlightInvoiceItemOps.delete(lockKey);
  }
}

/**
 * Atomically modifies a single item row inside a Bezel incoming invoice
 * (quantity, reference, and/or destination stock), adjusts the affected Bezel reference stock(s),
 * synchronizes the linked NEW_TRUCK operation log if present, and recalculates invoice totals.
 */
export async function editBezelInvoiceItem(params: {
  invoiceId: string;
  itemId?: string;
  itemIndex: number;
  newReference: string;
  newQuantity: number;
  newDestinationStock: "STOCK 1" | "STOCK 2";
  operatorName: string;
}): Promise<{
  oldReference: string;
  newReference: string;
  oldQuantity: number;
  newQuantity: number;
  oldDestinationStock: "STOCK 1" | "STOCK 2";
  newDestinationStock: "STOCK 1" | "STOCK 2";
  changed: boolean;
}> {
  const newQty = Number(params.newQuantity);
  if (!Number.isInteger(newQty) || newQty <= 0) {
    throw new Error("Quantity must be a positive whole number.");
  }
  const cleanNewRef = (params.newReference || "").trim();
  if (!cleanNewRef) {
    throw new Error("A valid Bezel reference is required.");
  }
  if (params.newDestinationStock !== "STOCK 1" && params.newDestinationStock !== "STOCK 2") {
    throw new Error("Destination stock must be STOCK 1 or STOCK 2.");
  }

  const lockKey = `edit:${params.invoiceId}:${params.itemId || params.itemIndex}`;
  if (inFlightInvoiceItemOps.has(lockKey)) {
    throw new Error("An edit is already in progress for this invoice item.");
  }
  inFlightInvoiceItemOps.add(lockKey);

  try {
    const invoiceDocRef = doc(db, "bezel_invoices", params.invoiceId);
    const preSnap = await getDoc(invoiceDocRef);
    if (!preSnap.exists()) {
      throw new Error("Invoice record not found.");
    }
    const preInvoice = { id: preSnap.id, ...preSnap.data() } as BezelInvoice;
    const preItems = Array.isArray(preInvoice.items) ? preInvoice.items : [];
    const preIdx = params.itemId
      ? preItems.findIndex((it) => it.id === params.itemId)
      : params.itemIndex;
    const preItem = preIdx >= 0 ? preItems[preIdx] : preItems[params.itemIndex];
    if (!preItem) {
      throw new Error("Invoice item not found.");
    }

    const candidateOpId = await findMatchingNewTruckOperationId({
      invoice: preInvoice,
      item: preItem
    });

    const nowIso = new Date().toISOString();
    let summary = {
      oldReference: preItem.reference.trim(),
      newReference: cleanNewRef,
      oldQuantity: Number(preItem.quantity),
      newQuantity: newQty,
      oldDestinationStock: preItem.destinationStock,
      newDestinationStock: params.newDestinationStock,
      changed: false
    };

    await runTransaction(db, async (transaction) => {
      const invSnap = await transaction.get(invoiceDocRef);
      if (!invSnap.exists()) {
        throw new Error("Invoice record not found.");
      }

      const invoiceData = { id: invSnap.id, ...invSnap.data() } as BezelInvoice;
      const items = Array.isArray(invoiceData.items) ? [...invoiceData.items] : [];
      const targetIdx = params.itemId
        ? items.findIndex((it) => it.id === params.itemId)
        : params.itemIndex;

      if (targetIdx < 0 || targetIdx >= items.length) {
        throw new Error("Invoice item not found.");
      }

      const oldItem = items[targetIdx];
      const oldRefCode = oldItem.reference.trim();
      const oldQty = Number(oldItem.quantity);
      const oldDest = oldItem.destinationStock;

      summary = {
        oldReference: oldRefCode,
        newReference: cleanNewRef,
        oldQuantity: oldQty,
        newQuantity: newQty,
        oldDestinationStock: oldDest,
        newDestinationStock: params.newDestinationStock,
        changed:
          oldRefCode !== cleanNewRef ||
          oldQty !== newQty ||
          oldDest !== params.newDestinationStock
      };

      if (!summary.changed) {
        return;
      }

      const opDocRef = candidateOpId ? doc(db, "bezel_operations", candidateOpId) : null;

      if (oldRefCode === cleanNewRef) {
        const refDocRef = doc(db, "bezel_references", oldRefCode);
        const [refSnap, opSnap] = await Promise.all([
          transaction.get(refDocRef),
          opDocRef ? transaction.get(opDocRef) : Promise.resolve(null)
        ]);

        const opData = opSnap && opSnap.exists() ? (opSnap.data() as BezelOperation) : null;
        if (opData?.status === "reversed") {
          throw new Error("This invoice item's stock operation was already reversed and cannot be edited.");
        }
        if (!refSnap.exists()) {
          throw new Error(`Bezel reference ${oldRefCode} not found.`);
        }

        const refData = refSnap.data() as BezelReference;
        const nextStock = computeBezelInvoiceItemEditStockSameRef({
          reference: oldRefCode,
          stock1: refData.stock1 || 0,
          stock2: refData.stock2 || 0,
          oldQuantity: oldQty,
          oldDestinationStock: oldDest,
          newQuantity: newQty,
          newDestinationStock: params.newDestinationStock
        });

        transaction.update(
          refDocRef,
          cleanData({
            stock1: nextStock.stock1,
            stock2: nextStock.stock2,
            totalStock: nextStock.totalStock,
            updatedAt: nowIso,
            lastOperation: "EDIT_INVOICE_ITEM",
            serverTimestamp: serverTimestamp()
          })
        );

        if (opDocRef && opSnap && opSnap.exists()) {
          transaction.update(
            opDocRef,
            cleanData({
              quantity: newQty,
              reference: cleanNewRef,
              destinationStock: params.newDestinationStock,
              updatedAt: nowIso,
              lastEditedBy: params.operatorName
            })
          );
        }
      } else {
        const oldRefDocRef = doc(db, "bezel_references", oldRefCode);
        const newRefDocRef = doc(db, "bezel_references", cleanNewRef);
        const [oldSnap, newSnap, opSnap] = await Promise.all([
          transaction.get(oldRefDocRef),
          transaction.get(newRefDocRef),
          opDocRef ? transaction.get(opDocRef) : Promise.resolve(null)
        ]);

        const opData = opSnap && opSnap.exists() ? (opSnap.data() as BezelOperation) : null;
        if (opData?.status === "reversed") {
          throw new Error("This invoice item's stock operation was already reversed and cannot be edited.");
        }
        if (!oldSnap.exists()) {
          throw new Error(`Original Bezel reference ${oldRefCode} not found.`);
        }
        if (!newSnap.exists()) {
          throw new Error(`Target Bezel reference ${cleanNewRef} not found.`);
        }

        const oldRefData = oldSnap.data() as BezelReference;
        const newRefData = newSnap.data() as BezelReference;
        const nextCross = computeBezelInvoiceItemEditStockCrossRef({
          oldReference: oldRefCode,
          oldStock1: oldRefData.stock1 || 0,
          oldStock2: oldRefData.stock2 || 0,
          oldQuantity: oldQty,
          oldDestinationStock: oldDest,
          newReference: cleanNewRef,
          newStock1: newRefData.stock1 || 0,
          newStock2: newRefData.stock2 || 0,
          newQuantity: newQty,
          newDestinationStock: params.newDestinationStock
        });

        transaction.update(
          oldRefDocRef,
          cleanData({
            stock1: nextCross.oldRef.stock1,
            stock2: nextCross.oldRef.stock2,
            totalStock: nextCross.oldRef.totalStock,
            updatedAt: nowIso,
            lastOperation: "EDIT_INVOICE_ITEM_FROM",
            serverTimestamp: serverTimestamp()
          })
        );

        transaction.update(
          newRefDocRef,
          cleanData({
            stock1: nextCross.newRef.stock1,
            stock2: nextCross.newRef.stock2,
            totalStock: nextCross.newRef.totalStock,
            updatedAt: nowIso,
            lastOperation: "EDIT_INVOICE_ITEM_TO",
            serverTimestamp: serverTimestamp()
          })
        );

        if (opDocRef && opSnap && opSnap.exists()) {
          transaction.update(
            opDocRef,
            cleanData({
              quantity: newQty,
              reference: cleanNewRef,
              destinationStock: params.newDestinationStock,
              updatedAt: nowIso,
              lastEditedBy: params.operatorName
            })
          );
        }
      }

      // Update invoice item and recalculate totals
      const updatedItems = items.map((it, idx) =>
        idx === targetIdx
          ? cleanData({
              ...it,
              reference: cleanNewRef,
              quantity: newQty,
              destinationStock: params.newDestinationStock,
              ...(candidateOpId ? { operationId: candidateOpId } : {})
            })
          : it
      );

      const nextTotalQty = updatedItems.reduce((sum, it) => sum + (Number(it.quantity) || 0), 0);
      const nextUniqueRefs = Array.from(new Set(updatedItems.map((it) => it.reference.trim())));

      transaction.update(
        invoiceDocRef,
        cleanData({
          items: updatedItems,
          totalQuantity: nextTotalQty,
          totalBoxes: updatedItems.length,
          references: nextUniqueRefs,
          updatedAt: nowIso,
          lastEditedBy: params.operatorName,
          serverTimestamp: serverTimestamp()
        })
      );
    });

    return summary;
  } finally {
    inFlightInvoiceItemOps.delete(lockKey);
  }
}


