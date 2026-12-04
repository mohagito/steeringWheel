import { useState, useEffect, useMemo, lazy, Suspense } from "react";
import { 
  collection, onSnapshot, doc, addDoc, updateDoc, deleteDoc, setDoc, query, orderBy, getDoc, getDocs, writeBatch, runTransaction, serverTimestamp
} from "firebase/firestore";
import { db } from "./firebase";
import { seedDatabaseIfNeeded, resetDatabaseToPristineState } from "./seeder";
import { Box, Adjustment, User, Reference, Delivery, Production, InventoryTransaction, ScrapEntry, ReceivingInvoice, ScannedInvoiceBox, DisassemblyEntry, ArchivedInvoice, MeshExcelInvoicePublic } from "./types";
import { compareTimestampsDesc, getMoroccoTodayDateString, normalizeDocTimestamps } from "./utils/timeUtils";
import RoleGate from "./components/RoleGate";
import DashboardOverview from "./components/DashboardOverview";
import OperatorWorkspace from "./components/OperatorWorkspace";
import SupervisorWorkspace from "./components/SupervisorWorkspace";
import AdminWorkspace from "./components/AdminWorkspace";
import StockWorkspace from "./components/StockWorkspace";
import DeliveriesWorkspace from "./components/DeliveriesWorkspace";
import InvoiceArchiveWorkspace from "./components/InvoiceArchiveWorkspace";
import ProductionWorkspace from "./components/ProductionWorkspace";
import ScrapWorkspace from "./components/ScrapWorkspace";
import ManageReferencesWorkspace from "./components/ManageReferencesWorkspace";
import InvoicesWorkspace from "./components/InvoicesWorkspace";
import RecordsWorkspace from "./components/RecordsWorkspace";
import PegadasWorkspace from "./components/PegadasWorkspace";
import ModuleSelection from "./components/ModuleSelection";
import BezelWorkspace from "./components/BezelWorkspace";
import DesassemblageWorkspace from "./components/DesassemblageWorkspace";
import MeshInventoryWorkspace from "./components/MeshInventoryWorkspace";
import MeshVerificationReportWorkspace from "./components/MeshVerificationReportWorkspace";

import DailyProductionWorkspace from "./components/DailyProductionWorkspace";
import { LowStockAlertModal } from "./components/LowStockAlertModal";
import Swal from "sweetalert2";
import { motion, AnimatePresence } from "motion/react";
import { 
  LayoutDashboard, Scan, ClipboardCheck, Settings, LogOut, 
  RefreshCw, CheckSquare, Shield, HelpCircle, Database, Truck, Factory, Trash2, FolderTree, FileText,
  AlertTriangle, History, Layers, ArrowLeft, FileSpreadsheet, Hammer, Archive, FileBarChart2
} from "lucide-react";
import { subscribeToArchivedInvoices } from "./services/invoiceArchiveService";
import { subscribeToMeshExcelInvoices } from "./services/meshExcelWorkflowService";
import {
  executeProtectedDeliveries,
  executeProtectedTransfer,
  executeProtectedProduction,
  executeProtectedScrap,
  executeProtectedDeleteScrap,
  executeProtectedUpdateScrap,
  executeProtectedDeleteProduction,
  executeProtectedUpdateProduction,
  executeProtectedUpdateProductionBatch,
  executeProtectedDeleteDelivery,
  executeProtectedUpdateDelivery,
  executeProtectedApproveInvoice,
  executeProtectedUpdateInvoice,
  assertInvoiceNumberNotDuplicate,
  executeProtectedAdjustment,
  executeProtectedEditOperation,
  executeProtectedDeleteOrReverseOperation,
  executeProtectedDeleteBox,
  executeProtectedUpdateBox,
  executeProtectedValidateToStock3,
  executeProtectedDeleteBatch,
  executeProtectedDeleteDailyProductionBatch,
  executeProtectedDeleteDailyProduction,
  executeProtectedUpdateDailyProduction,
  executeProtectedDisassemblyIntake,
  executeProtectedDeleteDisassemblyBatch,
  executeProtectedDeleteDisassembly,
  assertManagerOrAdminAction,
  assertCanManageUser
} from "./services/protectionLayer";

export default function App() {
  const [currentUser, setCurrentUser] = useState<User | null>(() => {
    try {
      const saved = sessionStorage.getItem("epp_current_user");
      return saved ? JSON.parse(saved) : null;
    } catch (e) {
      return null;
    }
  });
  const [boxes, setBoxes] = useState<Box[]>([]);
  const [adjustments, setAdjustments] = useState<Adjustment[]>([]);
  const [references, setReferences] = useState<Reference[]>([]);
  const [deliveries, setDeliveries] = useState<Delivery[]>([]);
  const [productions, setProductions] = useState<Production[]>([]);
  const [dailyProductions, setDailyProductions] = useState<Production[]>([]);
  const [transactions, setTransactions] = useState<InventoryTransaction[]>([]);
  const [scraps, setScraps] = useState<ScrapEntry[]>([]);
  const [invoices, setInvoices] = useState<ReceivingInvoice[]>([]);
  const [meshExcelInvoices, setMeshExcelInvoices] = useState<MeshExcelInvoicePublic[]>([]);
  const [archivedInvoices, setArchivedInvoices] = useState<ArchivedInvoice[]>([]);
  const [disassemblies, setDisassemblies] = useState<DisassemblyEntry[]>([]);
  const [users, setUsers] = useState<User[]>([]);
  const [loading, setLoading] = useState(true);
  const [stockInventoryInitialRef, setStockInventoryInitialRef] = useState<string>("");
  const [activeTab, setActiveTab] = useState<"dashboard" | "stock" | "stock-inventory" | "invoices" | "verification-report" | "invoice-archive" | "operator" | "pegadas" | "records" | "supervisor" | "admin" | "deliveries" | "production" | "daily-production-demo" | "desassemblage" | "scrap" | "manage-references">(() => {
    try {
      const savedUser = sessionStorage.getItem("epp_current_user");
      const savedTab = sessionStorage.getItem("epp_active_tab") as any;
      if (savedUser) {
        const u: User = JSON.parse(savedUser);
        if (u.role === "admin" && savedTab === "records") {
          return "dashboard";
        }
        if (savedTab && savedTab !== "blue-material") return savedTab;
        return u.role === "operator" ? "operator" : "dashboard";
      }
      if (savedTab && savedTab !== "blue-material") return savedTab;
    } catch (e) {}
    return "dashboard";
  });
  const [activeModule, setActiveModule] = useState<"meshes" | "bezel" | null>(() => {
    try {
      const savedUser = sessionStorage.getItem("epp_current_user");
      const savedModule = sessionStorage.getItem("epp_active_module");
      if (savedUser) {
        const u: User = JSON.parse(savedUser);
        if (u.role === "operator") {
          return "meshes";
        }
        if (savedModule === "meshes" || savedModule === "bezel") {
          return savedModule;
        }
        return null;
      }
    } catch (e) {}
    return null;
  });
  const [isGlobalLowStockModalOpen, setIsGlobalLowStockModalOpen] = useState(false);
  const [pendingDeepLinkMeshInvoiceId, setPendingDeepLinkMeshInvoiceId] = useState<string | null>(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const raw = params.get("openMeshInvoice");
      if (!raw) return null;
      const cleaned = raw.trim().slice(0, 128);
      return /^[a-zA-Z0-9_\-:.]+$/.test(cleaned) ? cleaned : null;
    } catch {
      return null;
    }
  });

  // Authoritative real-time low stock calculation (Stock 1 + Stock 2 < 100 PCS)
  const lowStockReferences = useMemo(() => {
    return references.filter((r) => {
      const s1PlusS2 = (r.stock1 || 0) + (r.stock2 || 0);
      return s1PlusS2 < 100;
    });
  }, [references]);

  // Unified production records synchronization between Production & Daily Production
  // Brings all records from both collections, de-duplicates by ID, and orders them chronologically
  const synchronizedProductions = useMemo(() => {
    const recordMap = new Map<string, Production>();
    // First include standard productions
    productions.forEach((p) => {
      if (p.id) recordMap.set(p.id, p);
    });
    // Then merge daily productions
    dailyProductions.forEach((dp) => {
      if (dp.id && !recordMap.has(dp.id)) {
        recordMap.set(dp.id, dp);
      }
    });

    const combined = Array.from(recordMap.values());
    combined.sort((a, b) => {
      const dateDiff = compareTimestampsDesc(a.date, b.date);
      if (dateDiff !== 0) return dateDiff;
      return compareTimestampsDesc(a.timestamp, b.timestamp);
    });
    return combined;
  }, [productions, dailyProductions]);

  useEffect(() => {
    if (currentUser) {
      sessionStorage.setItem("epp_current_user", JSON.stringify(currentUser));
      if (currentUser.role === "admin" && activeTab === "records") {
        setActiveTab("dashboard");
      }
    } else {
      sessionStorage.removeItem("epp_current_user");
    }
  }, [currentUser, activeTab]);

  useEffect(() => {
    if (activeTab) {
      sessionStorage.setItem("epp_active_tab", activeTab);
    }
  }, [activeTab]);

  useEffect(() => {
    if (activeModule) {
      sessionStorage.setItem("epp_active_module", activeModule);
    } else {
      sessionStorage.removeItem("epp_active_module");
    }
  }, [activeModule]);

  // Authenticated deep-link routing for Manager "OPEN INVOICE" email button (?openMeshInvoice=<id>)
  useEffect(() => {
    if (!pendingDeepLinkMeshInvoiceId || !currentUser) return;

    const cleanUrlQuery = () => {
      try {
        const url = new URL(window.location.href);
        url.searchParams.delete("openMeshInvoice");
        window.history.replaceState({}, document.title, url.pathname + url.search + url.hash);
      } catch {}
    };

    if (currentUser.role === "admin" || currentUser.role === "supervisor") {
      setActiveModule("meshes");
      setActiveTab("invoices");
      cleanUrlQuery();
    } else {
      cleanUrlQuery();
      setPendingDeepLinkMeshInvoiceId(null);
      Swal.fire({
        icon: "error",
        title: "Manager Authorization Required",
        text: "Only an authenticated Manager or Supervisor can open the Pending Invoice Recap comparison page."
      });
    }
  }, [pendingDeepLinkMeshInvoiceId, currentUser]);

  const handleOpenStockInventory = (refCode?: string) => {
    setStockInventoryInitialRef(refCode || "");
    setActiveTab("stock-inventory");
  };

  // Sync state with Firestore on mount
  useEffect(() => {
    let unsubBoxes: (() => void) | null = null;
    let unsubAdjustments: (() => void) | null = null;
    let unsubReferences: (() => void) | null = null;
    let unsubUsers: (() => void) | null = null;
    let unsubDeliveries: (() => void) | null = null;
    let unsubProductions: (() => void) | null = null;
    let unsubDailyProductions: (() => void) | null = null;
    let unsubTransactions: (() => void) | null = null;
    let unsubScraps: (() => void) | null = null;
    let unsubInvoices: (() => void) | null = null;
    let unsubMeshExcelInvoices: (() => void) | null = null;
    let unsubArchivedInvoices: (() => void) | null = null;
    let unsubDisassemblies: (() => void) | null = null;

    const handleSnapshotError = (colName: string) => (error: any) => {
      if (
        error?.code === "unavailable" ||
        error?.code === "resource-exhausted" ||
        error?.message?.includes("offline") ||
        error?.message?.includes("Could not reach Cloud Firestore") ||
        error?.message?.includes("Quota limit exceeded") ||
        error?.message?.includes("quota")
      ) {
        console.info(`Firestore ${colName} operating in resilient offline/cache mode.`);
      } else {
        console.warn(`Firestore subscription notice for ${colName}:`, error?.message || error);
      }
    };

    // Safety timeout: Ensure loading screen NEVER freezes or traps the application (guaranteed transition within 1s)
    const safetyTimeout = setTimeout(() => {
      setLoading(false);
    }, 1000);

    // 1. Run background seeding and rogue records audit asynchronously without blocking listeners
    (async () => {
      try {
        await seedDatabaseIfNeeded();
      } catch (err) {
        console.warn("Background seed notice:", err);
      }

      // Purge any rogue return documents mistakenly written into the deliveries collection
      try {
        const delivSnap = await getDocs(collection(db, "deliveries"));
        const batch = writeBatch(db);
        let count = 0;
        delivSnap.forEach((docSnap) => {
          const data = docSnap.data();
          const invNum = String(data.invoiceNumber || "").trim().toUpperCase();
          const delType = String(data.deliveryType || "").toUpperCase();
          const docId = docSnap.id.toLowerCase();
          const notes = String(data.notes || "").toUpperCase();

          const isRogueReturn =
            invNum === "A905220396" ||
            delType.includes("RETURN") ||
            docId.startsWith("deliv-zdf") ||
            notes.includes("RETURN ZF") ||
            notes.includes("RETURN ZDF");

          if (isRogueReturn) {
            batch.delete(docSnap.ref);
            count++;
          }
        });
        if (count > 0) {
          await batch.commit();
          console.info(`Purged ${count} rogue return records from deliveries collection.`);
        }
      } catch (err) {
        console.warn("Notice running deliveries audit:", err);
      }
    })();

    // 2. Subscribe to Users FIRST so authentication is available immediately
    try {
      unsubUsers = onSnapshot(
        collection(db, "users"), 
        (snapshot) => {
          const usersList: User[] = [];
          snapshot.forEach((doc) => {
            usersList.push({ id: doc.id, ...normalizeDocTimestamps(doc.data()) } as User);
          });
          setUsers(usersList);
          setLoading(false);
        },
        (error) => {
          console.warn("Notice subscribing to users:", error);
          setLoading(false);
        }
      );
    } catch (err) {
      console.warn("Could not initialize users subscription:", err);
      setLoading(false);
    }

    // 3. Real-time subscriptions to remaining Firestore collections
    try {
      unsubBoxes = onSnapshot(
        collection(db, "boxes"), 
        (snapshot) => {
          const boxesList: Box[] = [];
          snapshot.forEach((doc) => {
            boxesList.push({ id: doc.id, ...normalizeDocTimestamps(doc.data()) } as Box);
          });
          // Sort boxes alphabetically by barcode
          boxesList.sort((a, b) => a.barcode.localeCompare(b.barcode));
          setBoxes(boxesList);
        },
        handleSnapshotError("boxes")
      );

      // Sort adjustments by timestamp descending
      unsubAdjustments = onSnapshot(
        collection(db, "adjustments"), 
        (snapshot) => {
          const adjList: Adjustment[] = [];
          snapshot.forEach((doc) => {
            adjList.push({ id: doc.id, ...normalizeDocTimestamps(doc.data()) } as Adjustment);
          });
          adjList.sort((a, b) => compareTimestampsDesc(a.timestamp, b.timestamp));
          setAdjustments(adjList);
        },
        handleSnapshotError("adjustments")
      );

      unsubReferences = onSnapshot(
        collection(db, "references"),
        (snapshot) => {
          const refList: Reference[] = [];
          snapshot.forEach((doc) => {
            refList.push({ id: doc.id, ...normalizeDocTimestamps(doc.data()) } as Reference);
          });
          refList.sort((a, b) => a.code.localeCompare(b.code));
          setReferences(refList);
        },
        handleSnapshotError("references")
      );

      // Subscribing to Deliveries collection
      unsubDeliveries = onSnapshot(
        collection(db, "deliveries"),
        (snapshot) => {
          const delList: Delivery[] = [];
          const rogueRefs: any[] = [];
          snapshot.forEach((docSnap) => {
            const data = docSnap.data();
            const invNum = String(data.invoiceNumber || "").trim().toUpperCase();
            const delType = String(data.deliveryType || "").toUpperCase();
            const docId = docSnap.id.toLowerCase();
            const notes = String(data.notes || "").toUpperCase();

            const isRogueReturn =
              invNum === "A905220396" ||
              delType.includes("RETURN") ||
              docId.startsWith("deliv-zdf") ||
              notes.includes("RETURN ZF") ||
              notes.includes("RETURN ZDF");

            if (isRogueReturn) {
              rogueRefs.push(docSnap.ref);
              return; // Do NOT include in deliveries state!
            }

            delList.push({ id: docSnap.id, ...normalizeDocTimestamps(data) } as Delivery);
          });

          // Asynchronously purge any rogue records from Firestore
          if (rogueRefs.length > 0) {
            rogueRefs.forEach((ref) => {
              deleteDoc(ref).catch((err) => console.info("Notice purging rogue delivery doc:", err));
            });
          }

          // Sort deliveries descending by timestamp
          delList.sort((a, b) => compareTimestampsDesc(a.timestamp, b.timestamp));
          setDeliveries(delList);
        },
        handleSnapshotError("deliveries")
      );

      // Subscribing to Productions collection
      unsubProductions = onSnapshot(
        collection(db, "productions"),
        (snapshot) => {
          const prodList: Production[] = [];
          snapshot.forEach((doc) => {
            prodList.push({ id: doc.id, ...normalizeDocTimestamps(doc.data()) } as Production);
          });
          // Sort productions descending by date, then by timestamp
          prodList.sort((a, b) => {
            const dateDiff = compareTimestampsDesc(a.date, b.date);
            if (dateDiff !== 0) return dateDiff;
            return compareTimestampsDesc(a.timestamp, b.timestamp);
          });
          setProductions(prodList);
        },
        handleSnapshotError("productions")
      );

      // Subscribing to Daily Productions collection (Isolated workspace)
      unsubDailyProductions = onSnapshot(
        collection(db, "daily_productions"),
        (snapshot) => {
          const dList: Production[] = [];
          snapshot.forEach((doc) => {
            dList.push({ id: doc.id, ...normalizeDocTimestamps(doc.data()) } as Production);
          });
          dList.sort((a, b) => {
            const dateDiff = compareTimestampsDesc(a.date, b.date);
            if (dateDiff !== 0) return dateDiff;
            return compareTimestampsDesc(a.timestamp, b.timestamp);
          });
          setDailyProductions(dList);
        },
        handleSnapshotError("daily_productions")
      );

      unsubTransactions = onSnapshot(
        collection(db, "transactions"),
        (snapshot) => {
          const transList: InventoryTransaction[] = [];
          snapshot.forEach((doc) => {
            transList.push({ id: doc.id, ...normalizeDocTimestamps(doc.data()) } as InventoryTransaction);
          });
          transList.sort((a, b) => compareTimestampsDesc(a.timestamp, b.timestamp));
          setTransactions(transList);
        },
        handleSnapshotError("transactions")
      );

      unsubScraps = onSnapshot(
        collection(db, "scraps"),
        (snapshot) => {
          const scrapList: ScrapEntry[] = [];
          snapshot.forEach((doc) => {
            scrapList.push({ id: doc.id, ...normalizeDocTimestamps(doc.data()) } as ScrapEntry);
          });
          scrapList.sort((a, b) => compareTimestampsDesc(a.timestamp, b.timestamp));
          setScraps(scrapList);
        },
        handleSnapshotError("scraps")
      );

      unsubInvoices = onSnapshot(
        collection(db, "invoices"),
        (snapshot) => {
          const invList: ReceivingInvoice[] = [];
          snapshot.forEach((doc) => {
            invList.push({ id: doc.id, ...normalizeDocTimestamps(doc.data()) } as ReceivingInvoice);
          });
          invList.sort((a, b) => compareTimestampsDesc(a.createdAt, b.createdAt));
          setInvoices(invList);
        },
        handleSnapshotError("invoices")
      );

      // Subscribing to Operator-safe blind Excel Mesh Verification metadata (NEVER subscribes to private expected data)
      unsubMeshExcelInvoices = subscribeToMeshExcelInvoices(
        (list) => {
          setMeshExcelInvoices(list);
        },
        handleSnapshotError("mesh_excel_invoices")
      );

      // Subscribing to Archived Invoices repository
      unsubArchivedInvoices = subscribeToArchivedInvoices(
        (list) => {
          setArchivedInvoices(list);
        },
        handleSnapshotError("archived_invoices")
      );

      unsubDisassemblies = onSnapshot(
        collection(db, "disassemblies"),
        (snapshot) => {
          const dList: DisassemblyEntry[] = [];
          snapshot.forEach((doc) => {
            dList.push({ id: doc.id, ...normalizeDocTimestamps(doc.data()) } as DisassemblyEntry);
          });
          dList.sort((a, b) => {
            const dateDiff = compareTimestampsDesc(a.date, b.date);
            if (dateDiff !== 0) return dateDiff;
            return compareTimestampsDesc(a.timestamp, b.timestamp);
          });
          setDisassemblies(dList);
        },
        handleSnapshotError("disassemblies")
      );

    } catch (err) {
      console.warn("Notice subscribing to Firestore collections:", err);
    }

    return () => {
      clearTimeout(safetyTimeout);
      if (unsubBoxes) unsubBoxes();
      if (unsubAdjustments) unsubAdjustments();
      if (unsubReferences) unsubReferences();
      if (unsubDeliveries) unsubDeliveries();
      if (unsubProductions) unsubProductions();
      if (unsubDailyProductions) unsubDailyProductions();
      if (unsubTransactions) unsubTransactions();
      if (unsubScraps) unsubScraps();
      if (unsubInvoices) unsubInvoices();
      if (unsubMeshExcelInvoices) unsubMeshExcelInvoices();
      if (unsubArchivedInvoices) unsubArchivedInvoices();
      if (unsubDisassemblies) unsubDisassemblies();
      if (unsubUsers) unsubUsers();
    };
  }, []);

  // Helper to remove undefined values before writing to Firestore
  const cleanUndefined = <T extends Record<string, any>>(obj: T): T => {
    const clean: any = {};
    Object.keys(obj).forEach((key) => {
      if (obj[key] !== undefined) {
        clean[key] = obj[key];
      }
    });
    return clean as T;
  };

  // Action: Operator logs multiple deliveries / dispatches in a batch under one invoice (Protected)
  const handleSubmitDeliveries = async (deliveriesData: Omit<Delivery, "id" | "timestamp" | "operatorName">[]) => {
    if (!currentUser) return;
    await executeProtectedDeliveries(deliveriesData, currentUser.fullName);
  };

  // Action: Operator logs Transfer from Stock 1 (Untouched Mesh) to Stock 2 (Mallas Pegadas) (Protected)
  const handleSubmitTransfer = async (transferEntries: { reference: string; quantity: number; notes?: string }[]) => {
    if (!currentUser) return;
    await executeProtectedTransfer(transferEntries, currentUser.fullName);
  };

  // Action: Operator logs production output (Moves quantity from Stock 2 WIP to Stock 3 Finished Goods) (Protected)
  const handleSubmitProduction = async (productionEntries: { date: string; reference: string; quantity: number; notes?: string }[]) => {
    if (!currentUser) return;
    await executeProtectedProduction(productionEntries, currentUser.fullName);
  };

  // Action: Direct validation and intake of Daily Production (deducts from Stock 2 WIP and adds to Stock 3 Finished Goods) (Protected)
  const handleValidateToStock3 = async (
    entries: { date: string; reference: string; quantity: number; description?: string; notes?: string }[],
    mode: "DIRECT_STOCK_3" | "TRANSFER_S2_TO_S3" = "TRANSFER_S2_TO_S3"
  ) => {
    if (!currentUser) return;
    await executeProtectedValidateToStock3(entries, currentUser.fullName, mode);
  };

  // Action: Supervisor logs NOK / Scrap Mesh entry (Single or Batch) (Protected)
  const handleSubmitScrap = async (
    scrapInput:
      | Omit<ScrapEntry, "id" | "timestamp" | "supervisorName" | "stockBefore" | "stockAfter">
      | Omit<ScrapEntry, "id" | "timestamp" | "supervisorName" | "stockBefore" | "stockAfter">[],
    idempotencyKey?: string
  ) => {
    if (!currentUser) return;
    await executeProtectedScrap(scrapInput, currentUser.fullName, idempotencyKey);
  };

  // Action: Supervisor/Operator deletes / reverts a scrap entry (Protected)
  const handleDeleteScrap = async (scrapId: string, reason?: string) => {
    await executeProtectedDeleteScrap(scrapId, currentUser?.fullName || "System", scraps, reason);
  };

  // Action: Modify an existing scrap entry (Protected)
  const handleUpdateScrap = async (
    scrapId: string,
    updatedData: {
      reference: string;
      quantity: number;
      stockDeductedFrom?: "Stock 1" | "Stock 2" | "Stock 3";
      condition?: string;
      cola?: "CON_COLA" | "SIN_COLA";
      colaStatus?: "CON_COLA" | "SIN_COLA";
      invoiceNumber?: string;
      date?: string;
      week?: string;
    },
    reason?: string
  ) => {
    if (!currentUser) throw new Error("No authenticated user session.");
    await executeProtectedUpdateScrap(scrapId, updatedData, currentUser.fullName, reason);
  };

  // Action: Delete / Revert a production entry (moves quantity back from Stock 3 Finished Goods to Stock 2 WIP) (Protected)
  // Smart-routed: Checks whether record resides in daily_productions or productions
  const handleDeleteProduction = async (productionId: string, reason?: string) => {
    const isDaily = dailyProductions.some(dp => dp.id === productionId);
    if (isDaily) {
      await executeProtectedDeleteDailyProduction(productionId, currentUser?.fullName || "System", reason, false);
    } else {
      await executeProtectedDeleteProduction(productionId, currentUser?.fullName || "System", productions, reason);
    }
  };

  // Action: Delete / Revert an entire batch of production entries from a daily drag intake (Protected)
  const handleDeleteProductionBatch = async (batchRecords: Production[], reason?: string) => {
    if (!currentUser) throw new Error("No authenticated user session.");
    const isDaily = batchRecords.some(r => dailyProductions.some(dp => dp.id === r.id));
    if (isDaily) {
      await executeProtectedDeleteDailyProductionBatch(batchRecords, currentUser.fullName, reason, false);
    } else {
      await executeProtectedDeleteBatch(batchRecords, currentUser.fullName, reason);
    }
  };

  // Action: Modify an existing production entry (Protected)
  // Smart-routed: Checks whether record resides in daily_productions or productions
  const handleUpdateProduction = async (
    productionId: string,
    updatedData: { date: string; reference: string; quantity: number; notes?: string },
    reason?: string
  ) => {
    if (!currentUser) throw new Error("No authenticated user session.");
    const isDaily = dailyProductions.some(dp => dp.id === productionId);
    if (isDaily) {
      await executeProtectedUpdateDailyProduction(productionId, updatedData, currentUser.fullName, reason);
    } else {
      await executeProtectedUpdateProduction(productionId, updatedData, currentUser.fullName, reason);
    }
  };

  // Action: Batch modify an entire day's production entries (Protected)
  const handleUpdateProductionBatch = async (
    updates: {
      productionId: string;
      updatedData: { date: string; reference: string; quantity: number; notes?: string };
      oldData?: Production;
    }[],
    reason?: string
  ) => {
    if (!currentUser) throw new Error("No authenticated user session.");
    const dailyIds = new Set(dailyProductions.map(dp => dp.id));
    const enriched = updates.map(u => ({
      ...u,
      isDailyProduction: dailyIds.has(u.productionId)
    }));
    await executeProtectedUpdateProductionBatch(enriched, currentUser.fullName, reason);
  };

  // Dedicated Daily Production handlers (Isolated to daily_productions collection)
  const handleValidateDailyProductionToStock3 = async (
    entries: { date: string; reference: string; quantity: number; description?: string; notes?: string }[],
    mode: "DIRECT_STOCK_3" | "TRANSFER_S2_TO_S3" = "TRANSFER_S2_TO_S3"
  ) => {
    if (!currentUser) return;
    await executeProtectedValidateToStock3(entries, currentUser.fullName, mode, "daily_productions");
  };

  const handleDeleteDailyProductionBatch = async (batchRecords: Production[], reason?: string) => {
    if (!currentUser) throw new Error("No authenticated user session.");
    await executeProtectedDeleteDailyProductionBatch(batchRecords, currentUser.fullName, reason, false);
  };

  const handleDeleteDailyProduction = async (productionId: string, reason?: string) => {
    if (!currentUser) return;
    await executeProtectedDeleteDailyProduction(productionId, currentUser.fullName, reason, false);
  };

  const handleUpdateDailyProduction = async (
    productionId: string,
    updatedData: { date: string; reference: string; quantity: number; notes?: string },
    reason?: string
  ) => {
    if (!currentUser) throw new Error("No authenticated user session.");
    await executeProtectedUpdateDailyProduction(productionId, updatedData, currentUser.fullName, reason);
  };

  // Dedicated Désassemblage Handlers (S3 -> S2 Disassembly)
  const handleValidateDisassembly = async (
    entries: { date: string; reference: string; quantity: number; description?: string; notes?: string }[]
  ) => {
    if (!currentUser) return;
    await executeProtectedDisassemblyIntake(entries, currentUser.fullName);
  };

  const handleDeleteDisassembly = async (disassemblyId: string, reason?: string) => {
    if (!currentUser) return;
    await executeProtectedDeleteDisassembly(disassemblyId, currentUser.fullName, disassemblies, reason);
  };

  const handleDeleteDisassemblyBatch = async (batchRecords: DisassemblyEntry[], reason?: string) => {
    if (!currentUser) return;
    await executeProtectedDeleteDisassemblyBatch(batchRecords, currentUser.fullName, reason);
  };

  // Action: Delete / Revert a delivery entry (Protected)
  const handleDeleteDelivery = async (deliveryId: string, reason?: string) => {
    await executeProtectedDeleteDelivery(deliveryId, currentUser?.fullName || "System", deliveries, reason);
  };

  // Action: Modify an existing delivery entry (Protected)
  const handleUpdateDelivery = async (
    deliveryId: string,
    updatedData: { invoiceNumber: string; reference: string; quantity: number; deliveryType: "PRECOSIDO" | "STEERING WHEELS" },
    reason?: string
  ) => {
    if (!currentUser) throw new Error("No authenticated user session.");
    await executeProtectedUpdateDelivery(deliveryId, updatedData, currentUser.fullName, reason);
  };

  // Action: Save or update a pending receiving invoice session in Firestore
  const handleSavePendingInvoice = async (invoice: ReceivingInvoice) => {
    await assertInvoiceNumberNotDuplicate(invoice.invoiceNumber, {
      excludeInvoiceId: invoice.id,
      operatorName: currentUser?.fullName || invoice.operator,
      attemptedOperation: "INVOICE_SAVE_PENDING"
    });
    const invoiceRef = doc(db, "invoices", invoice.id);
    await setDoc(invoiceRef, cleanUndefined(invoice), { merge: true });
  };

  // Action: Atomically approve an entire receiving invoice into Stock 1 (Allowed for Operators and Managers)
  const handleApproveInvoice = async (invoiceId: string) => {
    if (!currentUser) throw new Error("No authenticated user session.");
    await executeProtectedApproveInvoice(invoiceId, currentUser.fullName);
  };

  // Action: Cancel an entire receiving invoice with ZERO stock impact
  const handleCancelInvoice = async (invoiceId: string) => {
    if (!currentUser) return;
    const now = new Date().toISOString();
    const invoiceRef = doc(db, "invoices", invoiceId);
    const invoiceSnap = await getDoc(invoiceRef);
    if (!invoiceSnap.exists()) return;
    const data = invoiceSnap.data() as ReceivingInvoice;
    if (data.status === "approved") {
      throw new Error("Cannot cancel an already approved invoice.");
    }
    await updateDoc(invoiceRef, {
      status: "cancelled",
      cancelledAt: now,
      cancelledBy: currentUser.fullName
    });
  };

  // Action: Delete a single receiving invoice or return record permanently
  // Action: Delete a single receiving invoice or return record permanently
  const handleDeleteInvoice = async (invoiceId: string, invoiceNumber?: string) => {
    const invNum = (invoiceNumber || "").trim().toUpperCase();
    const cleanId = (invoiceId || "").trim();

    // 1. Immediately & optimistically remove from App React state
    setInvoices(prev => prev.filter(i => {
      const matchId = cleanId && i.id.toUpperCase() === cleanId.toUpperCase();
      const matchNum = invNum && (i.invoiceNumber || "").trim().toUpperCase() === invNum;
      return !matchId && !matchNum;
    }));

    setDeliveries(prev => prev.filter(d => {
      const matchId = cleanId && (d.id.toUpperCase() === cleanId.toUpperCase() || cleanId.toUpperCase().includes(d.id.toUpperCase()));
      const matchNum = invNum && (d.invoiceNumber || "").trim().toUpperCase() === invNum;
      return !matchId && !matchNum;
    }));

    setBoxes(prev => prev.filter(b => {
      const matchNum = invNum && (b.invoiceNumber || "").trim().toUpperCase() === invNum;
      return !matchNum;
    }));

    // 2. Persistently record deleted keys in localStorage so synthetic or offline records never resurrect
    try {
      const stored = localStorage.getItem("epp_deleted_invoice_keys");
      const keySet = new Set<string>(stored ? JSON.parse(stored) : []);
      if (cleanId) keySet.add(cleanId.toUpperCase());
      if (invNum) keySet.add(invNum);
      localStorage.setItem("epp_deleted_invoice_keys", JSON.stringify(Array.from(keySet)));
    } catch (e) {}

    // 3. Graceful database cleanup across Firestore collections without blocking or throwing
    try {
      // Direct delete from invoices
      if (cleanId) {
        try {
          await deleteDoc(doc(db, "invoices", cleanId));
        } catch (e) {
          console.info("Notice deleting invoice doc:", e);
        }
      }

      // Direct delete from deliveries if delivery-based return
      if (cleanId.startsWith("deliv-inv-") || cleanId.startsWith("deliv-zdf-")) {
        const delivId = cleanId.replace("deliv-inv-", "").replace("deliv-zdf-", "");
        try {
          await deleteDoc(doc(db, "deliveries", delivId));
        } catch (e) {
          console.info("Notice deleting delivery doc:", e);
        }
      }

      // Cleanup matching documents by invoiceNumber across invoices, deliveries, and boxes
      if (invNum) {
        try {
          const invSnap = await getDocs(collection(db, "invoices"));
          const batchInv = writeBatch(db);
          let invCount = 0;
          invSnap.forEach((d) => {
            const data = d.data();
            const docNum = String(data.invoiceNumber || "").trim().toUpperCase();
            if (docNum === invNum || d.id.toUpperCase().includes(invNum)) {
              batchInv.delete(d.ref);
              invCount++;
            }
          });
          if (invCount > 0) {
            await batchInv.commit();
          }
        } catch (e) {
          console.info("Notice cleaning invoices batch:", e);
        }

        try {
          const delivSnap = await getDocs(collection(db, "deliveries"));
          const batchDeliv = writeBatch(db);
          let delivCount = 0;
          delivSnap.forEach((d) => {
            const data = d.data();
            const docNum = String(data.invoiceNumber || "").trim().toUpperCase();
            if (docNum === invNum || d.id.toUpperCase().includes(invNum)) {
              batchDeliv.delete(d.ref);
              delivCount++;
            }
          });
          if (delivCount > 0) {
            await batchDeliv.commit();
          }
        } catch (e) {
          console.info("Notice cleaning deliveries batch:", e);
        }

        try {
          const boxSnap = await getDocs(collection(db, "boxes"));
          const batchBox = writeBatch(db);
          let boxCount = 0;
          boxSnap.forEach((d) => {
            const bData = d.data();
            const docNum = String(bData.invoiceNumber || "").trim().toUpperCase();
            if (docNum === invNum) {
              batchBox.delete(d.ref);
              boxCount++;
            }
          });
          if (boxCount > 0) {
            await batchBox.commit();
          }
        } catch (e) {
          console.info("Notice cleaning boxes batch:", e);
        }
      }
    } catch (err) {
      console.warn("Background deletion sync notice:", err);
    }
  };

  // Action: Modify an existing invoice with automatic Stock 1 reconciliation for approved invoices (Protected)
  const handleUpdateInvoice = async (updatedInvoice: ReceivingInvoice, previousInvoice?: ReceivingInvoice) => {
    if (!currentUser) throw new Error("No authenticated user session.");
    await executeProtectedUpdateInvoice(updatedInvoice, previousInvoice, currentUser.fullName);
  };

  // Action: Clear all invoices from the register
  const handleClearAllInvoices = async () => {
    if (!currentUser) return;
    try {
      const snap = await getDocs(collection(db, "invoices"));
      const batch = writeBatch(db);
      snap.forEach(d => batch.delete(d.ref));
      await batch.commit();
    } catch (err) {
      console.error("Failed to clear invoices:", err);
      throw err;
    }
  };

  // Action: Operator submits a physical count adjustment (Protected)
  const handleSubmitAdjustment = async (adjustmentData: Omit<Adjustment, "id" | "timestamp" | "status">) => {
    await executeProtectedAdjustment(adjustmentData, currentUser?.fullName || adjustmentData.operatorName || "Operator");
  };

  // Action: Supervisor approves count adjustment
  // Crucial logic: Marks as approved and UPDATES the physical expectedQty of the carton!
  const handleApproveAdjustment = async (adjustmentId: string) => {
    if (!currentUser) return;
    assertManagerOrAdminAction("ADJUSTMENT_APPROVAL", currentUser.role, currentUser.fullName);
    const adj = adjustments.find(a => a.id === adjustmentId);
    if (!adj) return;

    // 1. Update adjustment state in Firestore
    const adjRef = doc(db, "adjustments", adjustmentId);
    await updateDoc(adjRef, {
      status: "approved",
      validatedBy: currentUser.fullName,
      validatedAt: new Date().toISOString()
    });

    // 2. Adjust expected quantity in physical carton / box
    const boxRef = doc(db, "boxes", adj.barcode);
    await updateDoc(boxRef, {
      expectedQty: adj.actualQty,
      updatedAt: new Date().toISOString()
    });
  };

  // Action: Supervisor rejects count adjustment
  const handleRejectAdjustment = async (adjustmentId: string) => {
    if (!currentUser) return;
    assertManagerOrAdminAction("ADJUSTMENT_REJECTION", currentUser.role, currentUser.fullName);
    const adjRef = doc(db, "adjustments", adjustmentId);
    await updateDoc(adjRef, {
      status: "rejected",
      validatedBy: currentUser.fullName,
      validatedAt: new Date().toISOString()
    });
  };

  // Supervisor/Manager/Operator Action: Edit operation quantity & record audit history (Protected)
  const handleEditOperation = async (opId: string, category: string, newQty: number, reason: string) => {
    if (!currentUser) return;
    if (currentUser.role === "operator") {
      const txId = opId.startsWith("tx-") ? opId.replace("tx-", "") : opId.startsWith("batch-trf-") ? opId.replace("batch-trf-", "") : opId;
      const targetTx = transactions.find(t => t.id === txId || t.id === opId);
      if (targetTx) {
        const cleanTxOp = (targetTx.operatorName || "").replace(/\s*\([^)]*\)/g, "").trim().toLowerCase();
        const cleanUser = currentUser.fullName.replace(/\s*\([^)]*\)/g, "").trim().toLowerCase();
        if (cleanTxOp && cleanUser && cleanTxOp !== cleanUser) {
          throw new Error("Unauthorized: Operators can only modify their own operations.");
        }
      }
    }
    await executeProtectedEditOperation(opId, category, newQty, reason, currentUser.fullName);
  };

  // Supervisor/Manager/Operator Action: Delete / Reverse operation and safely adjust stock (Protected)
  const handleDeleteOrReverseOperation = async (
    opId: string, 
    category: string, 
    reason: string, 
    mode: "delete" | "reverse" = "delete"
  ) => {
    if (!currentUser) return;
    if (currentUser.role !== "supervisor" && currentUser.role !== "admin" && currentUser.role !== "operator") {
      throw new Error("Unauthorized: Insufficient permissions to delete or reverse operations.");
    }
    if (!reason || reason.trim() === "") {
      throw new Error("A reason for deletion or reversal is required.");
    }
    if (currentUser.role === "operator") {
      const txId = opId.startsWith("tx-") ? opId.replace("tx-", "") : opId.startsWith("batch-trf-") ? opId.replace("batch-trf-", "") : opId;
      const targetTx = transactions.find(t => t.id === txId || t.id === opId);
      if (targetTx) {
        const cleanTxOp = (targetTx.operatorName || "").replace(/\s*\([^)]*\)/g, "").trim().toLowerCase();
        const cleanUser = currentUser.fullName.replace(/\s*\([^)]*\)/g, "").trim().toLowerCase();
        if (cleanTxOp && cleanUser && cleanTxOp !== cleanUser) {
          throw new Error("Unauthorized: Operators can only reverse their own operations.");
        }
      }
    }
    await executeProtectedDeleteOrReverseOperation(opId, category, reason, currentUser.fullName, mode);
  };

  // Action: Admin registers a box
  const handleAddBox = async (boxData: Omit<Box, "createdAt" | "updatedAt">) => {
    const newBox: Box = {
      ...boxData,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    await setDoc(doc(db, "boxes", boxData.id), newBox);
  };

  // Action: Admin or Supervisor deletes a box (Protected)
  const handleDeleteBox = async (boxId: string) => {
    await executeProtectedDeleteBox(boxId, currentUser?.fullName || "System");
  };

  // Action: Admin or Supervisor updates a box (Protected)
  const handleUpdateBox = async (boxId: string, updatedFields: Partial<Box>) => {
    await executeProtectedUpdateBox(boxId, updatedFields, currentUser?.fullName || "System");
  };

  // Action: Create a new Reference (Supervisor & Admin / Manager)
  const handleCreateReference = async (refData: {
    code: string;
    description: string;
    customer: string;
    materialType: "Mesh" | "Soft" | string;
    associatedLeather?: string;
    active?: boolean;
  }) => {
    const rawCode = refData.code.trim();
    if (!rawCode) {
      throw new Error("Reference code cannot be empty.");
    }
    assertManagerOrAdminAction("REFERENCE_CREATION", currentUser?.role, currentUser?.fullName);

    const uppercaseCode = rawCode.toUpperCase();
    const docId = uppercaseCode.replace(/[^a-zA-Z0-9_-]/g, "_");

    // Case-insensitive duplicate check across existing references
    const existingRef = references.find(
      (r) => r.code.toUpperCase() === uppercaseCode || r.id.toUpperCase() === docId.toUpperCase()
    );
    if (existingRef) {
      throw new Error(`Reference code "${uppercaseCode}" already exists in the database.`);
    }

    const timestamp = new Date().toISOString();
    const newRef: Reference = {
      id: docId,
      code: uppercaseCode,
      description: refData.description.trim(),
      customer: refData.customer.trim(),
      materialType: refData.materialType.trim(),
      associatedLeather: refData.associatedLeather ? refData.associatedLeather.trim() : "",
      active: refData.active !== undefined ? refData.active : true,
      createdAt: timestamp,
      createdBy: currentUser?.fullName || "System",
      updatedAt: timestamp,
      updatedBy: currentUser?.fullName || "System",
      stock1: 0,
      stock2: 0,
      stock3: 0,
      currentStock: 0,
      lastUpdate: timestamp
    };

    await setDoc(doc(db, "references", docId), newRef);

    // Audit log transaction
    const transId = `trans-addref-${Date.now()}`;
    await setDoc(doc(db, "transactions", transId), {
      id: transId,
      reference: uppercaseCode,
      movementType: "REFERENCE_CREATED",
      stock: "Reference Master",
      quantity: 0,
      operatorName: currentUser?.fullName || "System",
      timestamp,
      notes: `Created reference ${uppercaseCode} (Customer: ${newRef.customer}, Type: ${newRef.materialType}, Desc: ${newRef.description})`
    });
  };

  // Action: Admin / Supervisor updates a reference directly (metadata, stock, or status)
  const handleUpdateReference = async (refId: string, updatedFields: Partial<Reference>) => {
    assertManagerOrAdminAction("REFERENCE_UPDATE", currentUser?.role, currentUser?.fullName);
    const refRef = doc(db, "references", refId);
    const refSnap = await getDoc(refRef);
    if (refSnap.exists()) {
      const currentData = refSnap.data() as Reference;
      const timestamp = new Date().toISOString();

      const s1 = updatedFields.stock1 !== undefined ? updatedFields.stock1 : (currentData.stock1 || 0);
      const s2Dis = updatedFields.stock2Disassembly !== undefined 
        ? updatedFields.stock2Disassembly 
        : (currentData.stock2Disassembly || 0);
      const s2Norm = updatedFields.stock2Normal !== undefined
        ? updatedFields.stock2Normal
        : (updatedFields.stock2 !== undefined 
            ? Math.max(0, updatedFields.stock2 - s2Dis) 
            : (currentData.stock2Normal !== undefined 
                ? currentData.stock2Normal 
                : Math.max(0, (currentData.stock2 || 0) - s2Dis)));
      const s2 = updatedFields.stock2 !== undefined && updatedFields.stock2Normal === undefined && updatedFields.stock2Disassembly === undefined
        ? updatedFields.stock2
        : (s2Norm + s2Dis);
      const s3 = updatedFields.stock3 !== undefined ? updatedFields.stock3 : (currentData.stock3 || 0);
      const newTotal = s1 + s2 + s3;

      const isStockChange =
        updatedFields.stock1 !== undefined ||
        updatedFields.stock2 !== undefined ||
        updatedFields.stock2Normal !== undefined ||
        updatedFields.stock2Disassembly !== undefined ||
        updatedFields.stock3 !== undefined;

      const isStatusChange = updatedFields.active !== undefined && updatedFields.active !== currentData.active;

      let movementType = "REFERENCE_UPDATED";
      let notes = `Updated reference ${currentData.code} metadata`;

      if (isStatusChange) {
        movementType = updatedFields.active ? "REFERENCE_ACTIVATED" : "REFERENCE_DEACTIVATED";
        notes = updatedFields.active 
          ? `Activated reference ${currentData.code}` 
          : `Deactivated reference ${currentData.code} (all linked production, invoices, and audit history safely preserved)`;
      } else if (isStockChange) {
        movementType = "STOCK ADJUSTMENT";
        notes = `Direct reference stock update for ${currentData.code}: S1=${s1}, S2=${s2} (Normal=${s2Norm}, Dis=${s2Dis}), S3=${s3}`;
      }

      const updatePayload: Record<string, any> = {
        ...updatedFields,
        stock1: s1,
        stock2: s2,
        stock2Normal: s2Norm,
        stock2Disassembly: s2Dis,
        stock3: s3,
        currentStock: newTotal,
        lastUpdate: timestamp,
        updatedAt: timestamp,
        updatedBy: currentUser?.fullName || "System"
      };

      await updateDoc(refRef, updatePayload);

      const transId = `trans-updref-${Date.now()}`;
      await setDoc(doc(db, "transactions", transId), {
        id: transId,
        reference: currentData.code || refId,
        movementType,
        stock: "Reference Master",
        quantity: isStockChange ? Math.abs(newTotal - (currentData.currentStock || 0)) : 0,
        operatorName: currentUser?.fullName || "System",
        timestamp,
        notes
      });
    }
  };

  // Action: Admin or Supervisor permanently deletes an UNUSED reference (with safety verification)
  const handleDeleteReference = async (refId: string, refCode: string) => {
    assertManagerOrAdminAction("REFERENCE_DELETION", currentUser?.role, currentUser?.fullName);
    const codeUpper = refCode.toUpperCase();
    await deleteDoc(doc(db, "references", refId));

    // Audit log entry
    const timestamp = new Date().toISOString();
    const transId = `trans-delref-${Date.now()}`;
    await setDoc(doc(db, "transactions", transId), {
      id: transId,
      reference: codeUpper,
      movementType: "REFERENCE_DELETED",
      stock: "Reference Master",
      quantity: 0,
      operatorName: currentUser?.fullName || "System",
      timestamp,
      notes: `Permanently deleted unused reference catalog item ${codeUpper}`
    });
  };

  // Action: Admin adds a user profile
  const handleAddUser = async (userData: User) => {
    assertCanManageUser(currentUser, userData.id, userData);
    await setDoc(doc(db, "users", userData.id), userData);
  };

  // Action: Admin updates a user profile (Name, PIN / Password, Role, Username)
  const handleUpdateUser = async (userId: string, updatedFields: Partial<User>) => {
    assertCanManageUser(currentUser, userId, updatedFields);
    const userRef = doc(db, "users", userId);
    await updateDoc(userRef, updatedFields);
    if (currentUser && currentUser.id === userId) {
      setCurrentUser(prev => prev ? { ...prev, ...updatedFields } : null);
    }
  };

  // Action: Admin deletes a user profile
  const handleDeleteUser = async (userId: string) => {
    assertCanManageUser(currentUser, userId);
    await deleteDoc(doc(db, "users", userId));
  };

  // Action: Clean/Reset Database
  const handleCleanDatabase = async () => {
    assertManagerOrAdminAction("DATABASE_RESET", currentUser?.role, currentUser?.fullName);
    await resetDatabaseToPristineState();
  };

  // Action: Audit & Repair Database Integrity for Enterprise Readiness
  const handleAuditDatabase = async (): Promise<{ repairedRefs: number; repairedUsers: number }> => {
    assertManagerOrAdminAction("DATABASE_AUDIT", currentUser?.role, currentUser?.fullName);
    let repairedRefs = 0;
    let repairedUsers = 0;

    const refsSnap = await getDocs(collection(db, "references"));
    const usersSnap = await getDocs(collection(db, "users"));

    const batch = writeBatch(db);

    // 1. Audit & Fix References (Authoritative stock1, stock2, stock3 preserved)
    refsSnap.forEach((d) => {
      const data = d.data();
      const s1 = typeof data.stock1 === "number" ? data.stock1 : 0;
      const s2 = typeof data.stock2 === "number" ? data.stock2 : 0;
      const s3 = typeof data.stock3 === "number" ? data.stock3 : 0;

      const expectedTotal = s1 + s2 + s3;

      let needsFix = false;
      const patch: any = {};

      if (typeof data.stock1 !== "number") { patch.stock1 = s1; needsFix = true; }
      if (typeof data.stock2 !== "number") { patch.stock2 = s2; needsFix = true; }
      if (typeof data.stock3 !== "number") { patch.stock3 = s3; needsFix = true; }
      if (data.currentStock !== expectedTotal) { patch.currentStock = expectedTotal; needsFix = true; }
      if (!data.code) { patch.code = d.id; needsFix = true; }
      if (!data.description) { patch.description = `Malla Reference ${d.id}`; needsFix = true; }
      if (!data.materialType) { patch.materialType = "Mesh"; needsFix = true; }
      if (!data.lastUpdate) { patch.lastUpdate = new Date().toISOString(); needsFix = true; }

      if (needsFix) {
        batch.set(doc(db, "references", d.id), patch, { merge: true });
        repairedRefs++;
      }
    });

    // 2. Audit & Fix Users
    usersSnap.forEach((u) => {
      if (u.id === "user_soukaina" || u.data()?.username === "soukaina") {
        batch.delete(doc(db, "users", u.id));
        repairedUsers++;
        return;
      }
      const data = u.data();
      let needsFix = false;
      const patch: any = {};

      const cleanUsername = data.username ? String(data.username).trim().toLowerCase() : "";
      if (cleanUsername && data.username !== cleanUsername) { patch.username = cleanUsername; needsFix = true; }
      if (!data.role || !["operator", "supervisor", "admin"].includes(data.role)) { patch.role = "operator"; needsFix = true; }
      if (!data.pin) { patch.pin = "1234"; needsFix = true; }
      if (!data.fullName) { patch.fullName = data.username || "User Profile"; needsFix = true; }

      if (needsFix) {
        batch.set(doc(db, "users", u.id), patch, { merge: true });
        repairedUsers++;
      }
    });

    if (repairedRefs > 0 || repairedUsers > 0) {
      await batch.commit();
    }

    return { repairedRefs, repairedUsers };
  };

  // Change active profile/Logout
  const handleLogout = () => {
    setCurrentUser(null);
    setActiveTab("dashboard");
    setActiveModule(null);
    sessionStorage.removeItem("epp_current_user");
    sessionStorage.removeItem("epp_active_tab");
    sessionStorage.removeItem("epp_active_module");
  };

  if (loading) {
    return (
      <div 
        onClick={() => setLoading(false)}
        className="min-h-screen bg-[#070e18] flex flex-col items-center justify-center p-4 cursor-pointer select-none"
        title="Click to enter"
      >
        <img 
          src="/assets/aistudio/EPP_NATUR_LOGO_ef7b83ec.webp" 
          alt="Loading EPP Natur" 
          className="h-12 sm:h-14 object-contain animate-pulse filter brightness-110"
        />
      </div>
    );
  }

  // If no user is logged in, show the RoleGate PIN Authenticator!
  if (!currentUser) {
    return (
      <RoleGate 
        authNotice={
          pendingDeepLinkMeshInvoiceId
            ? "Sign in with Manager account to open Pending Invoice Recap comparison."
            : null
        }
        onLogin={(user) => {
          setCurrentUser(user);
          if (pendingDeepLinkMeshInvoiceId && (user.role === "admin" || user.role === "supervisor")) {
            setActiveModule("meshes");
            setActiveTab("invoices");
            return;
          }
          // Show the clean module selection screen [ MESHES ] / [ BEZEL ] for all users
          setActiveModule(null);
          sessionStorage.removeItem("epp_active_module");
          if (user.role === "operator") {
            setActiveTab("operator");
          } else {
            setActiveTab("dashboard");
          }
        }} 
      />
    );
  }

  // Module selection screen for ALL roles (Operator, Supervisor, Manager) when no module is active
  if (activeModule === null) {
    return (
      <ModuleSelection
        currentUser={currentUser}
        onSelectModule={(mod) => {
          setActiveModule(mod);
          if (mod === "meshes" && currentUser.role === "operator") {
            setActiveTab("operator");
          }
        }}
        onLogout={handleLogout}
      />
    );
  }

  // BEZEL module entry point
  if (activeModule === "bezel") {
    return (
      <BezelWorkspace
        currentUser={currentUser}
        onBackToModules={() => {
          setActiveModule(null);
          sessionStorage.removeItem("epp_active_module");
        }}
        onLogout={handleLogout}
      />
    );
  }

  return (
    <div className="min-h-screen bg-[#f1f5f9] flex flex-col md:flex-row text-slate-800 font-sans" id="app-root-layout">
      
      {/* Sidebar Navigation */}
      <aside className="w-full md:w-64 bg-[#0a1322] text-slate-300 flex flex-col justify-between p-5 md:p-6 shrink-0 border-b md:border-b-0 md:border-r border-[#1e293b]">
        <div className="space-y-6 md:space-y-8">
          
          {/* EPP Natur Branding */}
          <div className="select-none flex flex-col items-start gap-1 mb-2" id="sidebar-epp-natur-logo">
            <img 
              src="/assets/aistudio/EPP_NATUR_LOGO_ef7b83ec.webp" 
              alt="EPP NATUR Logo" 
              className="h-8 object-contain filter brightness-110 mb-1"
            />
            <div className="text-[8px] text-slate-500 uppercase tracking-[0.2em] font-mono font-bold ml-1">
              STEERING WHEEL STOCK
            </div>
          </div>

          {/* Module Switcher for All Portals (Operator, Supervisor, Manager) */}
          <button
            onClick={() => {
              setActiveModule(null);
              sessionStorage.removeItem("epp_active_module");
            }}
            id="sidebar-back-to-modules-btn"
            className="w-full flex items-center justify-between px-3 py-2 rounded-lg bg-[#0e1d33] hover:bg-[#142845] text-slate-300 hover:text-white text-xs font-semibold tracking-wide border border-blue-900/40 hover:border-blue-500/50 transition-all cursor-pointer shadow-xs active:scale-98"
            title="Return to module selection (MESHES / BEZEL)"
          >
            <div className="flex items-center gap-2">
              <ArrowLeft className="w-3.5 h-3.5 text-blue-400 shrink-0" />
              <span>Modules</span>
            </div>
            <span className="text-[10px] text-blue-400 font-mono uppercase bg-blue-950/60 px-1.5 py-0.5 rounded border border-blue-800/40">
              MESHES
            </span>
          </button>

          {/* Navigation Items */}
          <nav className="flex md:flex-col flex-row flex-wrap md:space-y-1 gap-1" id="primary-navigation-tabs">
            
            {/* Dashboard Tab */}
            {currentUser.role !== "operator" && (
              <button
                onClick={() => setActiveTab("dashboard")}
                id="nav-tab-dashboard"
                className={`p-2.5 rounded-sm text-xs md:text-sm font-semibold transition-all flex items-center gap-3 cursor-pointer w-full text-left select-none border-l-2 ${
                  activeTab === "dashboard"
                    ? "text-white font-bold bg-[#0f1e36] border-brand-500"
                    : "text-slate-400 hover:bg-[#0f1e36]/50 hover:text-white border-transparent"
                }`}
              >
                <div className="flex items-center gap-3">
                  <LayoutDashboard className="w-4 h-4 shrink-0" />
                  <span>Analytics</span>
                </div>
              </button>
            )}

            {/* Stock Tab */}
            <button
              onClick={() => setActiveTab("stock")}
              id="nav-tab-stock"
              className={`p-2.5 rounded-sm text-xs md:text-sm font-semibold transition-all flex items-center gap-3 cursor-pointer w-full text-left select-none border-l-2 ${
                activeTab === "stock"
                  ? "text-white font-bold bg-[#0f1e36] border-brand-500"
                  : "text-slate-400 hover:bg-[#0f1e36]/50 hover:text-white border-transparent"
              }`}
            >
              <div className="flex items-center gap-3">
                <Database className="w-4 h-4 shrink-0" />
                <span>Stock</span>
              </div>
            </button>

            {/* Stock Inventory Tab (Manager Physical Count & Reconciliation) */}
            {(currentUser.role === "supervisor" || currentUser.role === "admin") && (
              <button
                onClick={() => handleOpenStockInventory()}
                id="nav-tab-stock-inventory"
                className={`p-2.5 rounded-sm text-xs md:text-sm font-semibold transition-all flex items-center gap-3 cursor-pointer w-full text-left select-none border-l-2 ${
                  activeTab === "stock-inventory"
                    ? "text-indigo-400 font-bold bg-[#0f1e36] border-indigo-400"
                    : "text-slate-400 hover:bg-[#0f1e36]/50 hover:text-white border-transparent"
                }`}
              >
                <div className="flex items-center gap-3">
                  <ClipboardCheck className="w-4 h-4 shrink-0 text-indigo-400" />
                  <span>STOCK INVENTORY</span>
                </div>
              </button>
            )}

            {/* Invoices Tab */}
            <button
              onClick={() => setActiveTab("invoices")}
              id="nav-tab-invoices"
              className={`p-2.5 rounded-sm text-xs md:text-sm font-semibold transition-all flex items-center gap-3 cursor-pointer w-full text-left select-none border-l-2 ${
                activeTab === "invoices"
                  ? "text-white font-bold bg-[#0f1e36] border-brand-500"
                  : "text-slate-400 hover:bg-[#0f1e36]/50 hover:text-white border-transparent"
              }`}
            >
              <div className="flex items-center gap-3">
                <FileText className="w-4 h-4 shrink-0" />
                <span>Invoices</span>
              </div>
            </button>

            {/* Manager Verification & Stock 1 Audit Reports Tab */}
            {(currentUser.role === "admin" || currentUser.role === "supervisor") && (
              <button
                onClick={() => setActiveTab("verification-report")}
                id="nav-tab-verification-report"
                className={`p-2.5 rounded-sm text-xs md:text-sm font-semibold transition-all flex items-center justify-between gap-2 cursor-pointer w-full text-left select-none border-l-2 ${
                  activeTab === "verification-report"
                    ? "text-emerald-400 font-bold bg-[#0f1e36] border-emerald-400"
                    : "text-slate-400 hover:bg-[#0f1e36]/50 hover:text-white border-transparent"
                }`}
              >
                <div className="flex items-center gap-3">
                  <FileBarChart2 className="w-4 h-4 shrink-0 text-emerald-400" />
                  <span>Verification Reports</span>
                </div>
                {meshExcelInvoices.length > 0 && (
                  <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                    {meshExcelInvoices.length}
                  </span>
                )}
              </button>
            )}



            {/* Deliveries Tab */}
            <button
              onClick={() => setActiveTab("deliveries")}
              id="nav-tab-deliveries"
              className={`p-2.5 rounded-sm text-xs md:text-sm font-semibold transition-all flex items-center gap-3 cursor-pointer w-full text-left select-none border-l-2 ${
                activeTab === "deliveries"
                  ? "text-white font-bold bg-[#0f1e36] border-brand-500"
                  : "text-slate-400 hover:bg-[#0f1e36]/50 hover:text-white border-transparent"
              }`}
            >
              <div className="flex items-center gap-3">
                <Truck className="w-4 h-4 shrink-0" />
                <span>Deliveries</span>
              </div>
            </button>

            {/* Invoice Directory / Archive Tab */}
            <button
              onClick={() => setActiveTab("invoice-archive")}
              id="nav-tab-invoice-archive"
              className={`p-2.5 rounded-sm text-xs md:text-sm font-semibold transition-all flex items-center gap-3 cursor-pointer w-full text-left select-none border-l-2 ${
                activeTab === "invoice-archive"
                  ? "text-blue-400 font-bold bg-[#0f1e36] border-blue-400"
                  : "text-slate-400 hover:bg-[#0f1e36]/50 hover:text-white border-transparent"
              }`}
            >
              <div className="flex items-center gap-3">
                <Archive className="w-4 h-4 shrink-0 text-blue-400" />
                <span>INVOICE ARCHIVE</span>
              </div>
            </button>

            {/* Production Tab */}
            <button
              onClick={() => setActiveTab("production")}
              id="nav-tab-production"
              className={`p-2.5 rounded-sm text-xs md:text-sm font-semibold transition-all flex items-center gap-3 cursor-pointer w-full text-left select-none border-l-2 ${
                activeTab === "production"
                  ? "text-blue-400 font-bold bg-[#0f1e36] border-blue-400"
                  : "text-slate-400 hover:bg-[#0f1e36]/50 hover:text-white border-transparent"
              }`}
            >
              <Factory className="w-4 h-4 shrink-0" />
              <span>Production</span>
            </button>

            {/* Daily Production Tab */}
            <button
              onClick={() => setActiveTab("daily-production-demo")}
              id="nav-tab-daily-production-demo"
              className={`p-2.5 rounded-sm text-xs md:text-sm font-semibold transition-all flex items-center gap-3 cursor-pointer w-full text-left select-none border-l-2 ${
                activeTab === "daily-production-demo"
                  ? "text-emerald-400 font-bold bg-[#0f1e36] border-emerald-400"
                  : "text-slate-400 hover:bg-[#0f1e36]/50 hover:text-white border-transparent"
              }`}
            >
              <FileSpreadsheet className="w-4 h-4 shrink-0 text-emerald-400" />
              <span>Daily Production</span>
            </button>

            {/* Desassemblage Tab */}
            <button
              onClick={() => setActiveTab("desassemblage")}
              id="nav-tab-desassemblage"
              className={`p-2.5 rounded-sm text-xs md:text-sm font-semibold transition-all flex items-center gap-3 cursor-pointer w-full text-left select-none border-l-2 ${
                activeTab === "desassemblage"
                  ? "text-purple-400 font-bold bg-[#0f1e36] border-purple-400"
                  : "text-slate-400 hover:bg-[#0f1e36]/50 hover:text-white border-transparent"
              }`}
            >
              <Hammer className="w-4 h-4 shrink-0 text-purple-400" />
              <span>Désassemblage</span>
            </button>

            {/* SCRAP Tab */}
            <button
              onClick={() => setActiveTab("scrap")}
              id="nav-tab-scrap"
              className={`p-2.5 rounded-sm text-xs md:text-sm font-semibold transition-all flex items-center gap-3 cursor-pointer w-full text-left select-none border-l-2 ${
                activeTab === "scrap"
                  ? "text-rose-400 font-bold bg-[#0f1e36] border-rose-500"
                  : "text-slate-400 hover:bg-[#0f1e36]/50 hover:text-white border-transparent"
              }`}
            >
              <div className="flex items-center gap-3">
                <Trash2 className="w-4 h-4 shrink-0" />
                <span>SCRAP (NOK)</span>
              </div>
            </button>

            {/* Manage References Tab (Supervisor & Admin ONLY) */}
            {(currentUser.role === "supervisor" || currentUser.role === "admin") && (
              <button
                onClick={() => setActiveTab("manage-references")}
                id="nav-tab-manage-references"
                className={`p-2.5 rounded-sm text-xs md:text-sm font-semibold transition-all flex items-center gap-3 cursor-pointer w-full text-left select-none border-l-2 ${
                  activeTab === "manage-references"
                    ? "text-purple-400 font-bold bg-[#0f1e36] border-purple-500"
                    : "text-slate-400 hover:bg-[#0f1e36]/50 hover:text-white border-transparent"
                }`}
              >
                <div className="flex items-center gap-3">
                  <FolderTree className="w-4 h-4 shrink-0" />
                  <span>MANAGE REFERENCES</span>
                </div>
              </button>
            )}

            {/* Operator Tab */}
            {currentUser.role !== "admin" && (
              <button
                onClick={() => setActiveTab("operator")}
                id="nav-tab-operator"
                className={`p-2.5 rounded-sm text-xs md:text-sm font-semibold transition-all flex items-center gap-3 cursor-pointer w-full text-left select-none border-l-2 ${
                  activeTab === "operator"
                    ? "text-emerald-400 font-bold bg-[#0f1e36] border-emerald-500"
                    : "text-slate-400 hover:bg-[#0f1e36]/50 hover:text-white border-transparent"
                }`}
              >
                <div className="flex items-center gap-3">
                  <Scan className="w-4 h-4 shrink-0" />
                  <span>Operator count</span>
                </div>
              </button>
            )}

            {/* PEGADAS Tab (Operator / Supervisor / Admin) */}
            {currentUser.role !== "admin" && (
              <button
                onClick={() => setActiveTab("pegadas")}
                id="nav-tab-pegadas"
                className={`p-2.5 rounded-sm text-xs md:text-sm font-semibold transition-all flex items-center gap-3 cursor-pointer w-full text-left select-none border-l-2 ${
                  activeTab === "pegadas"
                    ? "text-teal-400 font-bold bg-[#0f1e36] border-teal-400"
                    : "text-slate-400 hover:bg-[#0f1e36]/50 hover:text-white border-transparent"
                }`}
              >
                <div className="flex items-center gap-3">
                  <Layers className="w-4 h-4 shrink-0 text-teal-400" />
                  <span>PEGADAS</span>
                </div>
              </button>
            )}

            {/* Records Tab (Hidden from Manager portal) */}
            {currentUser.role !== "admin" && (
              <button
                onClick={() => setActiveTab("records")}
                id="nav-tab-records"
                className={`p-2.5 rounded-sm text-xs md:text-sm font-semibold transition-all flex items-center gap-3 cursor-pointer w-full text-left select-none border-l-2 ${
                  activeTab === "records"
                    ? "text-amber-400 font-bold bg-[#0f1e36] border-amber-400"
                    : "text-slate-400 hover:bg-[#0f1e36]/50 hover:text-white border-transparent"
                }`}
              >
                <div className="flex items-center gap-3">
                  <History className="w-4 h-4 shrink-0 text-amber-400" />
                  <span>RECORDS</span>
                </div>
              </button>
            )}

            {/* Supervisor Tab */}
            {(currentUser.role === "supervisor" || currentUser.role === "admin") && (
              <button
                onClick={() => setActiveTab("supervisor")}
                id="nav-tab-supervisor"
                className={`p-2.5 rounded-sm text-xs md:text-sm font-semibold transition-all flex items-center gap-3 cursor-pointer w-full text-left select-none border-l-2 ${
                  activeTab === "supervisor"
                    ? "text-amber-400 font-bold bg-[#0f1e36] border-amber-500"
                    : "text-slate-400 hover:bg-[#0f1e36]/50 hover:text-white border-transparent"
                }`}
              >
                <div className="flex items-center gap-3">
                  <ClipboardCheck className="w-4 h-4 shrink-0" />
                  <span>Supervisor sign-offs</span>
                </div>
              </button>
            )}

            {/* Admin Tab */}
            {currentUser.role === "admin" && (
              <button
                onClick={() => setActiveTab("admin")}
                id="nav-tab-admin"
                className={`p-2.5 rounded-sm text-xs md:text-sm font-semibold transition-all flex items-center gap-3 cursor-pointer w-full text-left select-none border-l-2 ${
                  activeTab === "admin"
                    ? "text-blue-400 font-bold bg-[#0f1e36] border-blue-400"
                    : "text-slate-400 hover:bg-[#0f1e36]/50 hover:text-white border-transparent"
                }`}
              >
                <div className="flex items-center gap-3">
                  <Settings className="w-4 h-4 shrink-0" />
                  <span>Admin settings</span>
                </div>
              </button>
            )}

          </nav>
        </div>

        {/* User Session Footer at bottom of sidebar */}
        <div className="border-t border-slate-800 pt-4 mt-4 md:mt-0">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-9 h-9 bg-slate-700 text-white font-bold text-sm rounded-full flex items-center justify-center uppercase shrink-0">
                {currentUser.fullName.slice(0, 2)}
              </div>
              <div className="min-w-0">
                <div className="text-xs font-semibold text-white truncate" title={currentUser.fullName}>
                  {currentUser.fullName}
                </div>
                <div className="text-[10px] text-slate-500 uppercase tracking-widest font-mono">
                  {currentUser.role === 'admin' ? 'Manager' : currentUser.role === 'supervisor' ? 'Supervisor' : 'Operator'}
                </div>
              </div>
            </div>

            <button
              onClick={handleLogout}
              id="topbar-signout-btn"
              className="p-2 rounded-lg bg-slate-800 hover:bg-rose-950/30 text-slate-400 hover:text-rose-400 transition-all cursor-pointer"
              title="Exit Session"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0 h-screen overflow-y-auto">
        
        {/* Header Bar */}
        <header className="h-16 bg-white border-b border-slate-200 flex items-center justify-between px-6 sm:px-8 shrink-0">
          <div className="flex items-center gap-3 sm:gap-4">
            <button
              onClick={() => {
                setActiveModule(null);
                sessionStorage.removeItem("epp_active_module");
              }}
              id="header-back-to-modules-btn"
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 hover:text-slate-900 border border-slate-200 text-xs font-semibold tracking-wide transition-all cursor-pointer active:scale-95 shrink-0"
              title="Return to module selection (MESHES / BEZEL)"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Modules</span>
            </button>
            <h1 className="text-base sm:text-lg font-bold text-slate-800 font-display">
              {activeTab === "dashboard" && "Operational Dashboard"}
              {activeTab === "stock" && "Real-time Stock Inventory"}
              {activeTab === "invoices" && "Stock 1 Incoming Invoices & Verification"}
              {activeTab === "verification-report" && "Mesh Excel Verification & Stock 1 Audit Reports"}
              {activeTab === "deliveries" && "Customer Deliveries & Dispatches"}
              {activeTab === "production" && "Daily Production Consumption"}
              {activeTab === "daily-production-demo" && "Daily Production — Sheets Intake & Stock 3 Validation"}
              {activeTab === "desassemblage" && "Désassemblage — S3 → S2 Disassembly & Recovery"}
              {activeTab === "scrap" && "SCRAP & NOK Mesh Management"}
              {activeTab === "manage-references" && "Manage References Catalog"}
              {activeTab === "operator" && "Inventory Count Workspace"}
              {activeTab === "pegadas" && "MALLAS PEGADAS — Stock 1 → Stock 2 Operations"}
              {activeTab === "records" && "Operator Movement Records & History"}
              {activeTab === "supervisor" && "Supervisor Validation & Sign-offs"}
              {activeTab === "admin" && "Administrative Control Center"}
              {activeTab === "stock-inventory" && "Stock Inventory — Physical Count & Reconciliation"}
            </h1>
          </div>

          <div className="flex items-center gap-3">
            {/* Stock Inventory Quick Access for Managers */}
            {(currentUser.role === "admin" || currentUser.role === "supervisor") && activeTab !== "stock-inventory" && (
              <button
                onClick={() => handleOpenStockInventory()}
                id="header-stock-inventory-btn"
                className="flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded font-bold text-xs shadow-md shadow-indigo-200 transition-all cursor-pointer active:scale-95"
                title="Physical stock reconciliation (System Stock → Physical Count → Difference → Confirm)"
              >
                <ClipboardCheck className="w-3.5 h-3.5" />
                <span>STOCK INVENTORY</span>
              </button>
            )}

            {/* Low Stock Real-Time Alert Indicator for All Portals (Operator, Supervisor & Manager) */}
            {lowStockReferences.length > 0 && (
              <button
                onClick={() => setIsGlobalLowStockModalOpen(true)}
                id="header-low-stock-alert-btn"
                className="flex items-center gap-2 px-3 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-300 rounded-lg text-xs font-bold font-mono transition-all shadow-2xs cursor-pointer active:scale-95 animate-pulse"
                title="Click to view all references with stock below 100 PCS"
              >
                <AlertTriangle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                <span>LOW STOCK: {lowStockReferences.length} REF{lowStockReferences.length > 1 ? "S" : ""}</span>
              </button>
            )}

            {activeTab !== "operator" && currentUser.role !== "admin" && (
              <button
                onClick={() => setActiveTab("operator")}
                className="flex items-center gap-1.5 px-3.5 py-1.5 bg-blue-600 hover:bg-blue-500 text-white rounded font-bold text-xs shadow-md shadow-blue-200 transition-all cursor-pointer active:scale-95"
              >
                <Scan className="w-3.5 h-3.5" />
                <span>NEW COUNT</span>
              </button>
            )}
          </div>
        </header>

        {/* Content Container */}
        <main className="flex-1 p-4 sm:p-6 lg:p-8 overflow-y-auto">
          <AnimatePresence mode="wait">
            <motion.div
              key={activeTab}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -10 }}
              transition={{ duration: 0.2 }}
              className="max-w-7xl mx-auto"
            >
              {activeTab === "dashboard" && (
                <DashboardOverview 
                  boxes={boxes} 
                  adjustments={adjustments} 
                  references={references}
                  transactions={transactions}
                  scraps={scraps}
                  currentUser={currentUser}
                  onNavigateTab={(tab) => setActiveTab(tab)}
                  onTriggerScan={currentUser.role !== "admin" ? () => setActiveTab("operator") : undefined}
                />
              )}

              {activeTab === "stock" && (
                <StockWorkspace 
                  boxes={boxes} 
                  adjustments={adjustments} 
                  references={references}
                  transactions={transactions}
                  currentUser={currentUser}
                  onDeleteBox={handleDeleteBox}
                  onUpdateBox={handleUpdateBox}
                  onCreateReference={handleCreateReference}
                  onUpdateReference={handleUpdateReference}
                  onNavigateToStockInventory={handleOpenStockInventory}
                />
              )}

              {activeTab === "stock-inventory" && (
                <MeshInventoryWorkspace
                  references={references}
                  currentUser={currentUser}
                  initialFilterRefCode={stockInventoryInitialRef}
                  onSuccess={(msg) => {
                    Swal.fire({
                      title: "Stock Reconciled",
                      text: msg,
                      icon: "success",
                      confirmButtonColor: "#4f46e5"
                    });
                  }}
                  onError={(err) => {
                    Swal.fire({
                      title: "Reconciliation Error",
                      text: err,
                      icon: "error",
                      confirmButtonColor: "#ef4444"
                    });
                  }}
                />
              )}

              {activeTab === "invoices" && (
                <InvoicesWorkspace
                  invoices={invoices}
                  meshExcelInvoices={meshExcelInvoices}
                  transactions={transactions}
                  references={references}
                  currentUser={currentUser}
                  deliveries={deliveries}
                  onDeleteInvoice={handleDeleteInvoice}
                  onClearAllInvoices={handleClearAllInvoices}
                  onUpdateInvoice={handleUpdateInvoice}
                  onApproveInvoice={handleApproveInvoice}
                  initialOpenExcelInvoiceId={pendingDeepLinkMeshInvoiceId}
                  onClearInitialOpenExcelInvoice={() => setPendingDeepLinkMeshInvoiceId(null)}
                />
              )}

              {activeTab === "verification-report" && (currentUser.role === "admin" || currentUser.role === "supervisor") && (
                <MeshVerificationReportWorkspace
                  meshExcelInvoices={meshExcelInvoices}
                  references={references}
                  transactions={transactions}
                  currentUser={currentUser}
                  onNavigateToInvoices={() => setActiveTab("invoices")}
                />
              )}



              {activeTab === "deliveries" && (
                <DeliveriesWorkspace
                  deliveries={deliveries}
                  references={references}
                  currentUser={currentUser}
                  onSubmitDeliveries={handleSubmitDeliveries}
                  onUpdateDelivery={handleUpdateDelivery}
                  onDeleteDelivery={handleDeleteDelivery}
                />
              )}

              {activeTab === "invoice-archive" && (
                <InvoiceArchiveWorkspace
                  archivedInvoices={archivedInvoices}
                  deliveries={deliveries}
                  references={references}
                  currentUser={currentUser}
                />
              )}

              {activeTab === "production" && (
                <ProductionWorkspace
                  productions={synchronizedProductions}
                  references={references}
                  currentUser={currentUser}
                  onSubmitProduction={handleSubmitProduction}
                  onDeleteProduction={handleDeleteProduction}
                  onUpdateProduction={handleUpdateProduction}
                  onUpdateProductionBatch={handleUpdateProductionBatch}
                />
              )}

              {activeTab === "daily-production-demo" && (
                <DailyProductionWorkspace
                  references={references}
                  currentUser={currentUser}
                  productions={synchronizedProductions}
                  onNavigateToProduction={() => setActiveTab("production")}
                  onSubmitProduction={handleSubmitProduction}
                  onValidateToStock3={handleValidateDailyProductionToStock3}
                  onDeleteProduction={handleDeleteDailyProduction}
                  onUpdateProduction={handleUpdateDailyProduction}
                  onDeleteBatch={handleDeleteDailyProductionBatch}
                />
              )}

              {activeTab === "desassemblage" && (
                <DesassemblageWorkspace
                  references={references}
                  currentUser={currentUser}
                  disassemblies={disassemblies}
                  onValidateDisassembly={handleValidateDisassembly}
                  onDeleteDisassembly={handleDeleteDisassembly}
                  onDeleteBatch={handleDeleteDisassemblyBatch}
                />
              )}

              {activeTab === "scrap" && (
                <ScrapWorkspace
                  scraps={scraps}
                  references={references}
                  currentUser={currentUser}
                  onSubmitScrap={handleSubmitScrap}
                  onDeleteScrap={handleDeleteScrap}
                  onUpdateScrap={handleUpdateScrap}
                />
              )}

              {activeTab === "manage-references" && (currentUser.role === "supervisor" || currentUser.role === "admin") && (
                <ManageReferencesWorkspace
                  references={references}
                  boxes={boxes}
                  transactions={transactions}
                  deliveries={deliveries}
                  productions={productions}
                  scraps={scraps}
                  adjustments={adjustments}
                  currentUser={currentUser}
                  onCreateReference={handleCreateReference}
                  onUpdateReference={handleUpdateReference}
                  onDeleteReference={handleDeleteReference}
                />
              )}

              {activeTab === "operator" && (
                <OperatorWorkspace 
                  boxes={boxes} 
                  adjustments={adjustments} 
                  references={references}
                  invoices={invoices}
                  meshExcelInvoices={meshExcelInvoices}
                  currentUser={currentUser} 
                  onSubmitAdjustment={handleSubmitAdjustment}
                  onSavePendingInvoice={handleSavePendingInvoice}
                  onApproveInvoice={handleApproveInvoice}
                  onCancelInvoice={handleCancelInvoice}
                  onOpenLowStockModal={() => setIsGlobalLowStockModalOpen(true)}
                  onNavigateToTab={(tab) => setActiveTab(tab as any)}
                />
              )}

              {activeTab === "pegadas" && (
                <PegadasWorkspace
                  transactions={transactions}
                  references={references}
                  currentUser={currentUser}
                  onEditOperation={handleEditOperation}
                  onDeleteOperation={handleDeleteOrReverseOperation}
                  onNavigateToTab={(tab) => setActiveTab(tab as any)}
                />
              )}

              {activeTab === "records" && currentUser.role !== "admin" && (
                <RecordsWorkspace
                  transactions={transactions}
                  invoices={invoices}
                  references={references}
                  currentUser={currentUser}
                  onNavigateToTab={(tab) => setActiveTab(tab as any)}
                  onEditOperation={handleEditOperation}
                  onDeleteOperation={handleDeleteOrReverseOperation}
                />
              )}

              {activeTab === "supervisor" && (
                <SupervisorWorkspace 
                  boxes={boxes} 
                  adjustments={adjustments} 
                  deliveries={deliveries}
                  productions={productions}
                  transactions={transactions}
                  scraps={scraps}
                  references={references}
                  invoices={invoices}
                  currentUser={currentUser} 
                  onApproveAdjustment={handleApproveAdjustment}
                  onRejectAdjustment={handleRejectAdjustment}
                  onEditOperation={handleEditOperation}
                  onDeleteOperation={(opId, cat, reason) => handleDeleteOrReverseOperation(opId, cat, reason, "delete")}
                  onReverseOperation={(opId, cat, reason) => handleDeleteOrReverseOperation(opId, cat, reason, "reverse")}
                />
              )}

              {activeTab === "admin" && (
                <AdminWorkspace 
                  users={users} 
                  onAddUser={handleAddUser}
                  onUpdateUser={handleUpdateUser}
                  onDeleteUser={handleDeleteUser}
                  onCleanDatabase={handleCleanDatabase}
                  onAuditDatabase={handleAuditDatabase}
                  onClearInvoices={handleClearAllInvoices}
                />
              )}
            </motion.div>
          </AnimatePresence>
        </main>

      </div>

      {/* Global Low Stock Alert Modal for Header Button */}
      <LowStockAlertModal
        isOpen={isGlobalLowStockModalOpen}
        onClose={() => setIsGlobalLowStockModalOpen(false)}
        references={references}
      />

    </div>
  );
}
