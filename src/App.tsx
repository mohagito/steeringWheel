import { useState, useEffect, useMemo, useCallback, useTransition, useRef, lazy, Suspense } from "react";
import { 
  collection, onSnapshot, doc, addDoc, updateDoc, deleteDoc, setDoc, query, orderBy, getDoc, getDocs, writeBatch, runTransaction, serverTimestamp
} from "firebase/firestore";
import { db } from "./firebase";
import { seedDatabaseIfNeeded, resetDatabaseToPristineState } from "./seeder";
import { Box, Adjustment, User, Reference, Delivery, Production, InventoryTransaction, ScrapEntry, ReceivingInvoice, ScannedInvoiceBox, DisassemblyEntry, ArchivedInvoice, MeshExcelInvoicePublic } from "./types";
import { compareTimestampsDesc, getMoroccoTodayDateString, normalizeDocTimestamps } from "./utils/timeUtils";
import RoleGate from "./components/RoleGate";
import ModuleSelection from "./components/ModuleSelection";
import { LowStockAlertModal } from "./components/LowStockAlertModal";
import Swal from "sweetalert2";
import { motion } from "motion/react";

// Lazy-loaded workspaces with on-hover prefetching so initial load is lightweight and tab switches are instant
const loadDashboardOverview = () => import("./components/DashboardOverview");
const loadOperatorWorkspace = () => import("./components/OperatorWorkspace");
const loadSupervisorWorkspace = () => import("./components/SupervisorWorkspace");
const loadAdminWorkspace = () => import("./components/AdminWorkspace");
const loadStockWorkspace = () => import("./components/StockWorkspace");
const loadDeliveriesWorkspace = () => import("./components/DeliveriesWorkspace");
const loadInvoiceArchiveWorkspace = () => import("./components/InvoiceArchiveWorkspace");
const loadProductionWorkspace = () => import("./components/ProductionWorkspace");
const loadScrapWorkspace = () => import("./components/ScrapWorkspace");
const loadManageReferencesWorkspace = () => import("./components/ManageReferencesWorkspace");
const loadInvoicesWorkspace = () => import("./components/InvoicesWorkspace");
const loadRecordsWorkspace = () => import("./components/RecordsWorkspace");
const loadPegadasWorkspace = () => import("./components/PegadasWorkspace");
const loadBezelWorkspace = () => import("./components/BezelWorkspace");
const loadDesassemblageWorkspace = () => import("./components/DesassemblageWorkspace");
const loadMeshInventoryWorkspace = () => import("./components/MeshInventoryWorkspace");
const loadMeshVerificationReportWorkspace = () => import("./components/MeshVerificationReportWorkspace");
const loadDailyProductionWorkspace = () => import("./components/DailyProductionWorkspace");

const DashboardOverview = lazy(loadDashboardOverview);
const OperatorWorkspace = lazy(loadOperatorWorkspace);
const SupervisorWorkspace = lazy(loadSupervisorWorkspace);
const AdminWorkspace = lazy(loadAdminWorkspace);
const StockWorkspace = lazy(loadStockWorkspace);
const DeliveriesWorkspace = lazy(loadDeliveriesWorkspace);
const InvoiceArchiveWorkspace = lazy(loadInvoiceArchiveWorkspace);
const ProductionWorkspace = lazy(loadProductionWorkspace);
const ScrapWorkspace = lazy(loadScrapWorkspace);
const ManageReferencesWorkspace = lazy(loadManageReferencesWorkspace);
const InvoicesWorkspace = lazy(loadInvoicesWorkspace);
const RecordsWorkspace = lazy(loadRecordsWorkspace);
const PegadasWorkspace = lazy(loadPegadasWorkspace);
const BezelWorkspace = lazy(loadBezelWorkspace);
const DesassemblageWorkspace = lazy(loadDesassemblageWorkspace);
const MeshInventoryWorkspace = lazy(loadMeshInventoryWorkspace);
const MeshVerificationReportWorkspace = lazy(loadMeshVerificationReportWorkspace);
const DailyProductionWorkspace = lazy(loadDailyProductionWorkspace);

const TAB_PREFETCHERS: Record<string, () => Promise<unknown>> = {
  dashboard: loadDashboardOverview,
  operator: loadOperatorWorkspace,
  supervisor: loadSupervisorWorkspace,
  admin: loadAdminWorkspace,
  stock: loadStockWorkspace,
  "stock-inventory": loadMeshInventoryWorkspace,
  invoices: loadInvoicesWorkspace,
  "verification-report": loadMeshVerificationReportWorkspace,
  "invoice-archive": loadInvoiceArchiveWorkspace,
  deliveries: loadDeliveriesWorkspace,
  production: loadProductionWorkspace,
  "daily-production-demo": loadDailyProductionWorkspace,
  desassemblage: loadDesassemblageWorkspace,
  scrap: loadScrapWorkspace,
  "manage-references": loadManageReferencesWorkspace,
  pegadas: loadPegadasWorkspace,
  records: loadRecordsWorkspace,
  bezel: loadBezelWorkspace
};

const prefetchedChunks = new Set<string>();
function prefetchTab(tabKey: string) {
  if (prefetchedChunks.has(tabKey)) return;
  const loader = TAB_PREFETCHERS[tabKey];
  if (!loader) return;
  prefetchedChunks.add(tabKey);
  loader().catch(() => {
    prefetchedChunks.delete(tabKey);
  });
}

function WorkspaceSkeleton() {
  return (
    <div className="max-w-7xl mx-auto py-8 space-y-4 animate-pulse">
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="h-24 rounded-xl bg-white border border-slate-200/80" />
        <div className="h-24 rounded-xl bg-white border border-slate-200/80" />
        <div className="h-24 rounded-xl bg-white border border-slate-200/80" />
        <div className="h-24 rounded-xl bg-white border border-slate-200/80" />
      </div>
      <div className="h-72 rounded-xl bg-white border border-slate-200/80" />
    </div>
  );
}
import { 
  LayoutDashboard, Scan, ClipboardCheck, Settings, LogOut, 
  RefreshCw, CheckSquare, Shield, HelpCircle, Database, Truck, Factory, Trash2, FolderTree, FileText,
  AlertTriangle, History, Layers, ArrowLeft, FileSpreadsheet, Hammer, Archive, FileBarChart2
} from "lucide-react";
import { subscribeToArchivedInvoices } from "./services/invoiceArchiveService";
import { subscribeToMeshExcelInvoices } from "./services/meshExcelWorkflowService";
import {
  subscribeToVerifiedAuthSession,
  signOutVerifiedSession,
  apiCreateUser,
  apiUpdateUser,
  apiDeleteUser
} from "./services/authClientService";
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

const REFERENCES_CACHE_KEY = "epp_snap_references_v1";

function readCachedReferences(): Reference[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(REFERENCES_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeCachedReferences(list: Reference[]): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(REFERENCES_CACHE_KEY, JSON.stringify(list));
  } catch {
    // Ignore storage quota / private mode restrictions
  }
}

function clearAllStockCaches(): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.removeItem(REFERENCES_CACHE_KEY);
    localStorage.removeItem("epp_snap_bezel_references_v1");
  } catch {
    // Ignore storage errors
  }
}

type SecondaryCollectionKey =
  | "boxes"
  | "adjustments"
  | "deliveries"
  | "productions"
  | "daily_productions"
  | "transactions"
  | "scraps"
  | "invoices"
  | "mesh_excel_invoices"
  | "archived_invoices"
  | "disassemblies"
  | "users";

const TAB_SECONDARY_COLLECTIONS: Record<string, SecondaryCollectionKey[]> = {
  dashboard: ["transactions", "scraps", "boxes", "adjustments"],
  stock: ["boxes", "adjustments", "transactions"],
  "stock-inventory": [],
  invoices: ["invoices", "mesh_excel_invoices", "transactions", "deliveries"],
  "verification-report": ["mesh_excel_invoices", "transactions"],
  "invoice-archive": ["archived_invoices", "deliveries"],
  deliveries: ["deliveries"],
  production: ["productions", "daily_productions"],
  "daily-production-demo": ["productions", "daily_productions"],
  desassemblage: ["disassemblies"],
  scrap: ["scraps"],
  "manage-references": ["boxes", "transactions", "deliveries", "productions", "scraps", "adjustments"],
  operator: ["invoices", "mesh_excel_invoices", "boxes", "adjustments"],
  pegadas: ["transactions"],
  records: ["transactions", "invoices"],
  supervisor: ["boxes", "adjustments", "deliveries", "productions", "transactions", "scraps", "invoices"],
  admin: ["users"]
};

export default function App() {
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [authInitialized, setAuthInitialized] = useState(false);
  const [boxes, setBoxes] = useState<Box[]>([]);
  const [adjustments, setAdjustments] = useState<Adjustment[]>([]);
  const [references, setReferences] = useState<Reference[]>(() => readCachedReferences());
  const [referencesSynced, setReferencesSynced] = useState(false);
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
  const secondaryUnsubsRef = useRef<Partial<Record<SecondaryCollectionKey, () => void>>>({});
  const seedCheckedRef = useRef(false);
  const [stockInventoryInitialRef, setStockInventoryInitialRef] = useState<string>("");
  const [activeTab, setActiveTab] = useState<"dashboard" | "stock" | "stock-inventory" | "invoices" | "verification-report" | "invoice-archive" | "operator" | "pegadas" | "records" | "supervisor" | "admin" | "deliveries" | "production" | "daily-production-demo" | "desassemblage" | "scrap" | "manage-references">(() => {
    try {
      const savedTab = sessionStorage.getItem("epp_active_tab") as any;
      if (savedTab && savedTab !== "blue-material") return savedTab;
    } catch (e) {}
    return "dashboard";
  });
  const [activeModule, setActiveModule] = useState<"meshes" | "bezel" | null>(() => {
    try {
      const savedModule = sessionStorage.getItem("epp_active_module");
      if (savedModule === "meshes" || savedModule === "bezel") {
        return savedModule;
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

  // Subscribe to verified Firebase Auth ID token & Custom Claims (never trusts sessionStorage)
  useEffect(() => {
    const unsubscribe = subscribeToVerifiedAuthSession((verifiedUser) => {
      setCurrentUser(verifiedUser);
      setAuthInitialized(true);
      setLoading(false);
    });
    return () => {
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (currentUser) {
      if (currentUser.role === "admin" && activeTab === "records") {
        setActiveTab("dashboard");
      }
      if (
        currentUser.role === "operator" &&
        (activeTab === "admin" ||
          activeTab === "stock" ||
          activeTab === "deliveries" ||
          activeTab === "production" ||
          activeTab === "daily-production-demo" ||
          activeTab === "desassemblage" ||
          activeTab === "scrap")
      ) {
        setActiveTab("operator");
      }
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

  const [, startTabTransition] = useTransition();

  const navigateTab = useCallback((nextTab: any) => {
    prefetchTab(nextTab);
    startTabTransition(() => {
      setActiveTab(nextTab);
    });
  }, []);

  const handleOpenStockInventory = useCallback((refCode?: string) => {
    setStockInventoryInitialRef(refCode || "");
    navigateTab("stock-inventory");
  }, [navigateTab]);

  const handleSnapshotError = useCallback((colName: string) => (error: any) => {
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
  }, []);

  // PRIORITY 1: Subscribe to `references` immediately once authenticated (even on Module Selection!)
  // Only ~18 tiny docs (<5 KB) — drives ALL stock numbers so stock loads immediately and NEVER flashes 0.
  useEffect(() => {
    if (!authInitialized) return;
    if (!currentUser) {
      setReferences([]);
      setReferencesSynced(false);
      seedCheckedRef.current = false;
      return;
    }

    // Hydrate instantly from local snapshot cache so stock is visible at 0ms while live sync runs
    const cached = readCachedReferences();
    if (cached.length > 0) {
      setReferences((prev) => (prev.length > 0 ? prev : cached));
    }

    let unsubReferences: (() => void) | null = null;
    try {
      unsubReferences = onSnapshot(
        collection(db, "references"),
        (snapshot) => {
          const refList: Reference[] = [];
          snapshot.forEach((docSnap) => {
            refList.push({ id: docSnap.id, ...normalizeDocTimestamps(docSnap.data()) } as Reference);
          });
          refList.sort((a, b) => a.code.localeCompare(b.code));
          setReferences(refList);
          setReferencesSynced(true);
          setLoading(false);
          if (refList.length > 0) {
            writeCachedReferences(refList);
          }

          // Only run seeder if live server confirms references collection is truly empty
          if (
            refList.length === 0 &&
            !snapshot.metadata.fromCache &&
            !seedCheckedRef.current &&
            (currentUser.role === "admin" || currentUser.role === "supervisor")
          ) {
            seedCheckedRef.current = true;
            seedDatabaseIfNeeded().catch((err) => console.warn("Background seed notice:", err));
          }
        },
        (err) => {
          handleSnapshotError("references")(err);
          setReferencesSynced(true);
          setLoading(false);
        }
      );
    } catch (err) {
      console.warn("Notice subscribing to references:", err);
      setReferencesSynced(true);
      setLoading(false);
    }

    return () => {
      if (unsubReferences) unsubReferences();
    };
  }, [authInitialized, currentUser?.id, currentUser?.role, handleSnapshotError]);

  // Helper: cleanly tear down all secondary Meshes listeners
  const unsubscribeAllSecondary = useCallback(() => {
    const map = secondaryUnsubsRef.current;
    (Object.keys(map) as SecondaryCollectionKey[]).forEach((key) => {
      try {
        map[key]?.();
      } catch {}
      delete map[key];
    });
  }, []);

  // Tear down secondary listeners and clear state when logging out or leaving Meshes
  useEffect(() => {
    if (!authInitialized) return;
    if (!currentUser) {
      unsubscribeAllSecondary();
      setBoxes([]);
      setAdjustments([]);
      setDeliveries([]);
      setProductions([]);
      setDailyProductions([]);
      setTransactions([]);
      setScraps([]);
      setInvoices([]);
      setMeshExcelInvoices([]);
      setArchivedInvoices([]);
      setDisassemblies([]);
      setUsers([]);
      return;
    }
    if (activeModule !== "meshes") {
      unsubscribeAllSecondary();
      setLoading(false);
    }
  }, [authInitialized, currentUser?.id, activeModule, unsubscribeAllSecondary]);

  // Ensure all secondary listeners are cleaned up on unmount
  useEffect(() => {
    return () => {
      unsubscribeAllSecondary();
    };
  }, [unsubscribeAllSecondary]);

  // PRIORITY 2: Subscribe ONLY to the secondary collections needed by the currently active Meshes tab.
  // Prevents a 13-collection simultaneous traffic jam on initial load while keeping visited tabs live & instant.
  useEffect(() => {
    if (!authInitialized || !currentUser || activeModule !== "meshes") return;

    const ensureSubscribed = (key: SecondaryCollectionKey) => {
      if (secondaryUnsubsRef.current[key]) return;

      try {
        switch (key) {
          case "users":
            if (currentUser.role !== "admin") return;
            secondaryUnsubsRef.current.users = onSnapshot(
              collection(db, "users"),
              (snapshot) => {
                const usersList: User[] = [];
                snapshot.forEach((docSnap) => {
                  const raw = normalizeDocTimestamps(docSnap.data());
                  usersList.push({
                    id: docSnap.id,
                    username: raw.username,
                    fullName: raw.fullName,
                    role: raw.role
                  } as User);
                });
                setUsers(usersList);
              },
              handleSnapshotError("users")
            );
            break;

          case "boxes":
            secondaryUnsubsRef.current.boxes = onSnapshot(
              collection(db, "boxes"),
              (snapshot) => {
                const boxesList: Box[] = [];
                snapshot.forEach((docSnap) => {
                  boxesList.push({ id: docSnap.id, ...normalizeDocTimestamps(docSnap.data()) } as Box);
                });
                boxesList.sort((a, b) => a.barcode.localeCompare(b.barcode));
                setBoxes(boxesList);
              },
              handleSnapshotError("boxes")
            );
            break;

          case "adjustments":
            secondaryUnsubsRef.current.adjustments = onSnapshot(
              collection(db, "adjustments"),
              (snapshot) => {
                const adjList: Adjustment[] = [];
                snapshot.forEach((docSnap) => {
                  adjList.push({ id: docSnap.id, ...normalizeDocTimestamps(docSnap.data()) } as Adjustment);
                });
                adjList.sort((a, b) => compareTimestampsDesc(a.timestamp, b.timestamp));
                setAdjustments(adjList);
              },
              handleSnapshotError("adjustments")
            );
            break;

          case "deliveries":
            secondaryUnsubsRef.current.deliveries = onSnapshot(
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
                    return;
                  }

                  delList.push({ id: docSnap.id, ...normalizeDocTimestamps(data) } as Delivery);
                });

                if (rogueRefs.length > 0) {
                  rogueRefs.forEach((ref) => {
                    deleteDoc(ref).catch((err) => console.info("Notice purging rogue delivery doc:", err));
                  });
                }

                delList.sort((a, b) => compareTimestampsDesc(a.timestamp, b.timestamp));
                setDeliveries(delList);
              },
              handleSnapshotError("deliveries")
            );
            break;

          case "productions":
            secondaryUnsubsRef.current.productions = onSnapshot(
              collection(db, "productions"),
              (snapshot) => {
                const prodList: Production[] = [];
                snapshot.forEach((docSnap) => {
                  prodList.push({ id: docSnap.id, ...normalizeDocTimestamps(docSnap.data()) } as Production);
                });
                prodList.sort((a, b) => {
                  const dateDiff = compareTimestampsDesc(a.date, b.date);
                  if (dateDiff !== 0) return dateDiff;
                  return compareTimestampsDesc(a.timestamp, b.timestamp);
                });
                setProductions(prodList);
              },
              handleSnapshotError("productions")
            );
            break;

          case "daily_productions":
            secondaryUnsubsRef.current.daily_productions = onSnapshot(
              collection(db, "daily_productions"),
              (snapshot) => {
                const dList: Production[] = [];
                snapshot.forEach((docSnap) => {
                  dList.push({ id: docSnap.id, ...normalizeDocTimestamps(docSnap.data()) } as Production);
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
            break;

          case "transactions":
            secondaryUnsubsRef.current.transactions = onSnapshot(
              collection(db, "transactions"),
              (snapshot) => {
                const transList: InventoryTransaction[] = [];
                snapshot.forEach((docSnap) => {
                  transList.push({ id: docSnap.id, ...normalizeDocTimestamps(docSnap.data()) } as InventoryTransaction);
                });
                transList.sort((a, b) => compareTimestampsDesc(a.timestamp, b.timestamp));
                setTransactions(transList);
              },
              handleSnapshotError("transactions")
            );
            break;

          case "scraps":
            secondaryUnsubsRef.current.scraps = onSnapshot(
              collection(db, "scraps"),
              (snapshot) => {
                const scrapList: ScrapEntry[] = [];
                snapshot.forEach((docSnap) => {
                  scrapList.push({ id: docSnap.id, ...normalizeDocTimestamps(docSnap.data()) } as ScrapEntry);
                });
                scrapList.sort((a, b) => compareTimestampsDesc(a.timestamp, b.timestamp));
                setScraps(scrapList);
              },
              handleSnapshotError("scraps")
            );
            break;

          case "invoices":
            secondaryUnsubsRef.current.invoices = onSnapshot(
              collection(db, "invoices"),
              (snapshot) => {
                const invList: ReceivingInvoice[] = [];
                snapshot.forEach((docSnap) => {
                  invList.push({ id: docSnap.id, ...normalizeDocTimestamps(docSnap.data()) } as ReceivingInvoice);
                });
                invList.sort((a, b) => compareTimestampsDesc(a.createdAt, b.createdAt));
                setInvoices(invList);
              },
              handleSnapshotError("invoices")
            );
            break;

          case "mesh_excel_invoices":
            secondaryUnsubsRef.current.mesh_excel_invoices = subscribeToMeshExcelInvoices(
              (list) => {
                setMeshExcelInvoices(list);
              },
              handleSnapshotError("mesh_excel_invoices")
            );
            break;

          case "archived_invoices":
            secondaryUnsubsRef.current.archived_invoices = subscribeToArchivedInvoices(
              (list) => {
                setArchivedInvoices(list);
              },
              handleSnapshotError("archived_invoices")
            );
            break;

          case "disassemblies":
            secondaryUnsubsRef.current.disassemblies = onSnapshot(
              collection(db, "disassemblies"),
              (snapshot) => {
                const dList: DisassemblyEntry[] = [];
                snapshot.forEach((docSnap) => {
                  dList.push({ id: docSnap.id, ...normalizeDocTimestamps(docSnap.data()) } as DisassemblyEntry);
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
            break;
        }
      } catch (err) {
        console.warn(`Notice subscribing to ${key}:`, err);
      }
    };

    const needed = TAB_SECONDARY_COLLECTIONS[activeTab] || [];
    needed.forEach(ensureSubscribed);

    // Lightly subscribe to Verification Reports badge count after initial paint for managers/supervisors
    let badgeTimer: ReturnType<typeof setTimeout> | null = null;
    if (
      (currentUser.role === "admin" || currentUser.role === "supervisor") &&
      !secondaryUnsubsRef.current.mesh_excel_invoices
    ) {
      badgeTimer = setTimeout(() => ensureSubscribed("mesh_excel_invoices"), 350);
    }

    return () => {
      if (badgeTimer) clearTimeout(badgeTimer);
    };
  }, [authInitialized, currentUser?.id, currentUser?.role, activeModule, activeTab, handleSnapshotError]);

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
      await executeProtectedDeleteDailyProduction(productionId, currentUser?.fullName || "System", reason, true);
    } else {
      await executeProtectedDeleteProduction(productionId, currentUser?.fullName || "System", productions, reason);
    }
  };

  // Action: Delete / Revert an entire batch of production entries from a daily drag intake (Protected)
  const handleDeleteProductionBatch = async (batchRecords: Production[], reason?: string) => {
    if (!currentUser) throw new Error("No authenticated user session.");
    const isDaily = batchRecords.some(r => dailyProductions.some(dp => dp.id === r.id));
    if (isDaily) {
      await executeProtectedDeleteDailyProductionBatch(batchRecords, currentUser.fullName, reason, true);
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
    await executeProtectedDeleteDailyProductionBatch(batchRecords, currentUser.fullName, reason, true);
  };

  const handleDeleteDailyProduction = async (productionId: string, reason?: string) => {
    if (!currentUser) return;
    await executeProtectedDeleteDailyProduction(productionId, currentUser.fullName, reason, true);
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

  // Action: Cancel an entire receiving invoice with ZERO stock impact (Atomic against concurrent approval)
  const handleCancelInvoice = async (invoiceId: string) => {
    if (!currentUser) throw new Error("No authenticated user session.");
    const now = new Date().toISOString();
    const invoiceRef = doc(db, "invoices", invoiceId);
    await runTransaction(db, async (transaction) => {
      const invoiceSnap = await transaction.get(invoiceRef);
      if (!invoiceSnap.exists()) return;
      const data = invoiceSnap.data() as ReceivingInvoice;
      if (data.status === "approved") {
        throw new Error("Cannot cancel an already approved invoice.");
      }
      if (data.status === "cancelled") {
        return;
      }
      transaction.update(invoiceRef, {
        status: "cancelled",
        cancelledAt: now,
        cancelledBy: currentUser.fullName
      });
    });
  };

  // Helper: commit Firestore document deletions in safe chunks (<= 400 per batch)
  const commitChunkedDeletes = async (refs: ReturnType<typeof doc>[]) => {
    const CHUNK_SIZE = 400;
    for (let i = 0; i < refs.length; i += CHUNK_SIZE) {
      const batch = writeBatch(db);
      refs.slice(i, i + CHUNK_SIZE).forEach((ref) => batch.delete(ref));
      await batch.commit();
    }
  };

  // Action: Delete a single receiving invoice or return record permanently (Exact-match only, role-protected)
  const handleDeleteInvoice = async (invoiceId: string, invoiceNumber?: string) => {
    assertManagerOrAdminAction("INVOICE_DELETION", currentUser?.role, currentUser?.fullName);
    const invNum = (invoiceNumber || "").trim().toUpperCase();
    const cleanId = (invoiceId || "").trim();
    if (!cleanId && !invNum) {
      throw new Error("A valid invoice ID or invoice number is required for deletion.");
    }

    // 1. Collect exact matching documents across Firestore collections BEFORE touching local state
    const refsToDelete = new Map<string, ReturnType<typeof doc>>();

    if (cleanId && !cleanId.startsWith("deliv-inv-") && !cleanId.startsWith("deliv-zdf-")) {
      const exactInvRef = doc(db, "invoices", cleanId);
      const exactSnap = await getDoc(exactInvRef);
      if (exactSnap.exists()) {
        refsToDelete.set(`invoices/${cleanId}`, exactInvRef);
      }
    }

    if (cleanId.startsWith("deliv-inv-") || cleanId.startsWith("deliv-zdf-")) {
      const delivId = cleanId.replace(/^deliv-(?:inv|zdf)-/, "");
      if (delivId) {
        const exactDelivRef = doc(db, "deliveries", delivId);
        const delivSnap = await getDoc(exactDelivRef);
        if (delivSnap.exists()) {
          refsToDelete.set(`deliveries/${delivId}`, exactDelivRef);
        }
      }
    }

    if (invNum) {
      const [invSnap, delivSnap, boxSnap] = await Promise.all([
        getDocs(collection(db, "invoices")),
        getDocs(collection(db, "deliveries")),
        getDocs(collection(db, "boxes"))
      ]);

      invSnap.forEach((d) => {
        const docNum = String(d.data().invoiceNumber || "").trim().toUpperCase();
        if (docNum === invNum || (cleanId && d.id === cleanId)) {
          refsToDelete.set(`invoices/${d.id}`, d.ref);
        }
      });

      delivSnap.forEach((d) => {
        const docNum = String(d.data().invoiceNumber || "").trim().toUpperCase();
        if (docNum === invNum) {
          refsToDelete.set(`deliveries/${d.id}`, d.ref);
        }
      });

      boxSnap.forEach((d) => {
        const docNum = String(d.data().invoiceNumber || "").trim().toUpperCase();
        if (docNum === invNum) {
          refsToDelete.set(`boxes/${d.id}`, d.ref);
        }
      });
    }

    // 2. Commit deletions to Firestore first (propagate any failure instead of silently faking success)
    if (refsToDelete.size > 0) {
      await commitChunkedDeletes(Array.from(refsToDelete.values()));
    }

    // 3. Only update local React state and tombstone cache AFTER Firestore deletion succeeds
    setInvoices(prev => prev.filter(i => {
      const matchId = cleanId && i.id.toUpperCase() === cleanId.toUpperCase();
      const matchNum = invNum && (i.invoiceNumber || "").trim().toUpperCase() === invNum;
      return !matchId && !matchNum;
    }));

    setDeliveries(prev => prev.filter(d => {
      const normalizedDelivId = cleanId.replace(/^deliv-(?:inv|zdf)-/, "").toUpperCase();
      const matchId = cleanId && (d.id.toUpperCase() === cleanId.toUpperCase() || d.id.toUpperCase() === normalizedDelivId);
      const matchNum = invNum && (d.invoiceNumber || "").trim().toUpperCase() === invNum;
      return !matchId && !matchNum;
    }));

    setBoxes(prev => prev.filter(b => {
      const matchNum = invNum && (b.invoiceNumber || "").trim().toUpperCase() === invNum;
      return !matchNum;
    }));

    try {
      const stored = localStorage.getItem("epp_deleted_invoice_keys");
      const keySet = new Set<string>(stored ? JSON.parse(stored) : []);
      if (cleanId) keySet.add(cleanId.toUpperCase());
      if (invNum) keySet.add(invNum);
      localStorage.setItem("epp_deleted_invoice_keys", JSON.stringify(Array.from(keySet)));
    } catch (e) {}
  };

  // Action: Modify an existing invoice with atomic Stock 1 reconciliation and idempotent audit trail (Protected)
  const handleUpdateInvoice = async (
    updatedInvoice: ReceivingInvoice,
    previousInvoice?: ReceivingInvoice,
    options?: { reason?: string; editRequestId?: string }
  ) => {
    if (!currentUser) throw new Error("No authenticated user session.");
    return await executeProtectedUpdateInvoice(
      updatedInvoice,
      previousInvoice,
      currentUser.fullName,
      {
        reason: options?.reason,
        editRequestId: options?.editRequestId,
        actingUser: currentUser
      }
    );
  };

  // Action: Clear all invoices from the register (Manager/Admin only, chunked batch)
  const handleClearAllInvoices = async () => {
    assertManagerOrAdminAction("INVOICE_CLEAR_ALL", currentUser?.role, currentUser?.fullName);
    try {
      const snap = await getDocs(collection(db, "invoices"));
      await commitChunkedDeletes(snap.docs.map(d => d.ref));
    } catch (err) {
      console.error("Failed to clear invoices:", err);
      throw err;
    }
  };

  // Action: Operator submits a physical count adjustment (Protected)
  const handleSubmitAdjustment = async (adjustmentData: Omit<Adjustment, "id" | "timestamp" | "status">) => {
    await executeProtectedAdjustment(adjustmentData, currentUser?.fullName || adjustmentData.operatorName || "Operator");
  };

  // Action: Supervisor approves count adjustment atomically
  // Crucial logic: Marks as approved and UPDATES the physical expectedQty of the carton if it exists!
  const handleApproveAdjustment = async (adjustmentId: string) => {
    if (!currentUser) throw new Error("No authenticated user session.");
    assertManagerOrAdminAction("ADJUSTMENT_APPROVAL", currentUser.role, currentUser.fullName);

    const now = new Date().toISOString();
    const adjRef = doc(db, "adjustments", adjustmentId);

    await runTransaction(db, async (transaction) => {
      const adjSnap = await transaction.get(adjRef);
      if (!adjSnap.exists()) {
        throw new Error("Adjustment record not found.");
      }
      const adjData = adjSnap.data() as Adjustment;
      if (adjData.status !== "pending") {
        throw new Error(`Adjustment is already "${adjData.status}" and cannot be approved again.`);
      }

      const boxRef = adjData.barcode ? doc(db, "boxes", adjData.barcode) : null;
      const boxSnap = boxRef ? await transaction.get(boxRef) : null;

      transaction.update(adjRef, {
        status: "approved",
        validatedBy: currentUser.fullName,
        validatedAt: now
      });

      if (boxRef && boxSnap && boxSnap.exists()) {
        transaction.update(boxRef, {
          expectedQty: adjData.actualQty,
          updatedAt: now
        });
      }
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
    assertManagerOrAdminAction("BOX_CREATION", currentUser?.role, currentUser?.fullName);
    const newBox: Box = {
      ...boxData,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    await setDoc(doc(db, "boxes", boxData.id), newBox);
  };

  // Action: Admin or Supervisor deletes a box (Protected)
  const handleDeleteBox = async (boxId: string) => {
    assertManagerOrAdminAction("BOX_DELETION", currentUser?.role, currentUser?.fullName);
    await executeProtectedDeleteBox(boxId, currentUser?.fullName || "System");
  };

  // Action: Admin or Supervisor updates a box (Protected)
  const handleUpdateBox = async (boxId: string, updatedFields: Partial<Box>) => {
    assertManagerOrAdminAction("BOX_UPDATE", currentUser?.role, currentUser?.fullName);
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

  // Action: Admin / Supervisor updates a reference directly (metadata, stock, or status) atomically
  const handleUpdateReference = async (refId: string, updatedFields: Partial<Reference>) => {
    assertManagerOrAdminAction("REFERENCE_UPDATE", currentUser?.role, currentUser?.fullName);
    const refRef = doc(db, "references", refId);

    await runTransaction(db, async (transaction) => {
      const refSnap = await transaction.get(refRef);
      if (!refSnap.exists()) {
        throw new Error(`Reference "${refId}" does not exist.`);
      }
      const currentData = refSnap.data() as Reference;
      const timestamp = new Date().toISOString();

      const s1 = updatedFields.stock1 !== undefined ? Number(updatedFields.stock1) : (currentData.stock1 || 0);
      const s2Dis = updatedFields.stock2Disassembly !== undefined
        ? Number(updatedFields.stock2Disassembly)
        : (currentData.stock2Disassembly || 0);
      const currentS2 = currentData.stock2 || 0;
      const currentS2Norm =
        typeof currentData.stock2Normal === "number" &&
        currentData.stock2Normal + (currentData.stock2Disassembly || 0) === currentS2
          ? currentData.stock2Normal
          : currentS2 - (currentData.stock2Disassembly || 0);
      const s2Norm = updatedFields.stock2Normal !== undefined
        ? Number(updatedFields.stock2Normal)
        : (updatedFields.stock2 !== undefined
            ? Number(updatedFields.stock2) - s2Dis
            : currentS2Norm);
      const s2 = updatedFields.stock2 !== undefined && updatedFields.stock2Normal === undefined && updatedFields.stock2Disassembly === undefined
        ? Number(updatedFields.stock2)
        : (s2Norm + s2Dis);
      const s3 = updatedFields.stock3 !== undefined ? Number(updatedFields.stock3) : (currentData.stock3 || 0);

      const fieldsToValidate: Array<[string, number, boolean]> = [
        ["Stock 1", s1, updatedFields.stock1 !== undefined],
        ["Normal S2", s2Norm, updatedFields.stock2Normal !== undefined || updatedFields.stock2 !== undefined],
        ["Unwrapped S2", s2Dis, updatedFields.stock2Disassembly !== undefined],
        ["Stock 2", s2, updatedFields.stock2 !== undefined || updatedFields.stock2Normal !== undefined || updatedFields.stock2Disassembly !== undefined],
        ["Stock 3", s3, updatedFields.stock3 !== undefined]
      ];
      for (const [label, val, wasModified] of fieldsToValidate) {
        if (!Number.isFinite(val) || (wasModified && val < 0)) {
          throw new Error(`${label} must be a valid non-negative number.`);
        }
      }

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
        notes = `Direct reference stock update for ${currentData.code}: S1=${s1}, S2=${s2} (Normal S2=${s2Norm}, Unwrapped S2=${s2Dis}), S3=${s3}`;
      }

      const updatePayload: Record<string, any> = cleanUndefined({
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
      });

      transaction.update(refRef, updatePayload);

      const transId = `trans-updref-${Date.now()}`;
      transaction.set(doc(db, "transactions", transId), {
        id: transId,
        reference: currentData.code || refId,
        movementType,
        stock: "Reference Master",
        quantity: isStockChange ? Math.abs(newTotal - (currentData.currentStock || 0)) : 0,
        operatorName: currentUser?.fullName || "System",
        timestamp,
        notes
      });
    });
  };

  // Action: Admin or Supervisor permanently deletes an UNUSED reference (with atomic zero-stock verification)
  const handleDeleteReference = async (refId: string, refCode: string) => {
    assertManagerOrAdminAction("REFERENCE_DELETION", currentUser?.role, currentUser?.fullName);
    const codeUpper = refCode.toUpperCase();
    const refRef = doc(db, "references", refId);

    await runTransaction(db, async (transaction) => {
      const refSnap = await transaction.get(refRef);
      if (!refSnap.exists()) {
        throw new Error(`Reference "${codeUpper}" was not found.`);
      }
      const data = refSnap.data() as Reference;
      if ((data.stock1 || 0) !== 0 || (data.stock2 || 0) !== 0 || (data.stock3 || 0) !== 0) {
        throw new Error(
          `Cannot delete reference "${codeUpper}" while stock balances are non-zero (S1=${data.stock1 || 0}, S2=${data.stock2 || 0}, S3=${data.stock3 || 0}). Deactivate it instead.`
        );
      }

      transaction.delete(refRef);

      const timestamp = new Date().toISOString();
      const transId = `trans-delref-${Date.now()}`;
      transaction.set(doc(db, "transactions", transId), {
        id: transId,
        reference: codeUpper,
        movementType: "REFERENCE_DELETED",
        stock: "Reference Master",
        quantity: 0,
        operatorName: currentUser?.fullName || "System",
        timestamp,
        notes: `Permanently deleted unused reference catalog item ${codeUpper}`
      });
    });
  };

  // Action: Admin adds a user profile via server-verified Admin SDK API (hashes PIN server-side)
  const handleAddUser = async (userData: User) => {
    assertCanManageUser(currentUser, userData.id, userData);
    if (!userData.pin) {
      throw new Error("A 4-digit PIN is required to create a user account.");
    }
    await apiCreateUser({
      id: userData.id,
      username: userData.username,
      fullName: userData.fullName,
      role: userData.role,
      pin: userData.pin
    });
  };

  // Action: Admin updates a user profile via server-verified Admin SDK API
  const handleUpdateUser = async (userId: string, updatedFields: Partial<User>) => {
    assertCanManageUser(currentUser, userId, updatedFields);
    const updatedProfile = await apiUpdateUser(userId, {
      username: updatedFields.username,
      fullName: updatedFields.fullName,
      role: updatedFields.role,
      pin: updatedFields.pin
    });
    if (currentUser && currentUser.id === userId) {
      setCurrentUser(updatedProfile);
    }
  };

  // Action: Admin deletes a user profile via server-verified Admin SDK API
  const handleDeleteUser = async (userId: string) => {
    assertCanManageUser(currentUser, userId);
    await apiDeleteUser(userId);
  };

  // Action: Clean/Reset Database
  const handleCleanDatabase = async () => {
    assertManagerOrAdminAction("DATABASE_RESET", currentUser?.role, currentUser?.fullName);
    await resetDatabaseToPristineState();
  };

  // Action: Audit & Repair Database Integrity for Enterprise Readiness (Chunked <= 400 ops per batch)
  const handleAuditDatabase = async (): Promise<{ repairedRefs: number; repairedUsers: number }> => {
    assertManagerOrAdminAction("DATABASE_AUDIT", currentUser?.role, currentUser?.fullName);
    let repairedRefs = 0;
    const repairedUsers = 0;

    const refsSnap = await getDocs(collection(db, "references"));

    const pendingOps: Array<
      | { type: "set"; ref: ReturnType<typeof doc>; data: Record<string, any> }
      | { type: "delete"; ref: ReturnType<typeof doc> }
    > = [];

    // 1. Audit & Fix References (Authoritative stock1, stock2, stock3 preserved)
    refsSnap.forEach((d) => {
      const data = d.data();
      const s1 = typeof data.stock1 === "number" ? data.stock1 : 0;
      const s2 = typeof data.stock2 === "number" ? data.stock2 : 0;
      const s3 = typeof data.stock3 === "number" ? data.stock3 : 0;
      const s2Dis = typeof data.stock2Disassembly === "number" ? data.stock2Disassembly : 0;
      const expectedS2Norm = s2 - s2Dis;
      const expectedTotal = s1 + s2 + s3;

      let needsFix = false;
      const patch: any = {};

      if (typeof data.stock1 !== "number") { patch.stock1 = s1; needsFix = true; }
      if (typeof data.stock2 !== "number") { patch.stock2 = s2; needsFix = true; }
      if (typeof data.stock3 !== "number") { patch.stock3 = s3; needsFix = true; }
      if (typeof data.stock2Disassembly !== "number") { patch.stock2Disassembly = s2Dis; needsFix = true; }
      if (typeof data.stock2Normal !== "number" || data.stock2Normal + s2Dis !== s2) {
        patch.stock2Normal = expectedS2Norm;
        needsFix = true;
      }
      if (data.currentStock !== expectedTotal) { patch.currentStock = expectedTotal; needsFix = true; }
      if (!data.code) { patch.code = d.id; needsFix = true; }
      if (!data.description) { patch.description = `Malla Reference ${d.id}`; needsFix = true; }
      if (!data.materialType) { patch.materialType = "Mesh"; needsFix = true; }
      if (!data.lastUpdate) { patch.lastUpdate = new Date().toISOString(); needsFix = true; }

      if (needsFix) {
        pendingOps.push({ type: "set", ref: doc(db, "references", d.id), data: patch });
        repairedRefs++;
      }
    });

    // 2. User profiles & PIN credentials are managed strictly server-side (zero client writes to `users`)

    const CHUNK_SIZE = 400;
    for (let i = 0; i < pendingOps.length; i += CHUNK_SIZE) {
      const batch = writeBatch(db);
      for (const op of pendingOps.slice(i, i + CHUNK_SIZE)) {
        if (op.type === "delete") {
          batch.delete(op.ref);
        } else {
          batch.set(op.ref, op.data, { merge: true });
        }
      }
      await batch.commit();
    }

    return { repairedRefs, repairedUsers };
  };

  // Change active profile/Logout (revokes Firebase refresh tokens server-side & signs out Firebase Auth)
  const handleLogout = async () => {
    unsubscribeAllSecondary();
    clearAllStockCaches();
    await signOutVerifiedSession();
    setCurrentUser(null);
    setActiveTab("dashboard");
    setActiveModule(null);
    sessionStorage.removeItem("epp_active_tab");
    sessionStorage.removeItem("epp_active_module");
    sessionStorage.removeItem("epp_op_selected_mode");
    sessionStorage.removeItem("epp_op_selected_excel_invoice");
    try {
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const key = sessionStorage.key(i);
        if (key && (key.startsWith("epp_op_pegadas_batch_") || key.startsWith("epp_op_invoice_"))) {
          sessionStorage.removeItem(key);
        }
      }
      localStorage.removeItem("op_pegadas_batch");
      localStorage.removeItem("op_invoice");
      localStorage.removeItem("op_selected_mode");
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const key = localStorage.key(i);
        if (key && key.startsWith("op_truck_draft_")) {
          localStorage.removeItem(key);
        }
      }
    } catch (e) {}
  };

  if (!authInitialized || loading) {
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
            navigateTab("operator");
          }
        }}
        onPrefetchModule={(mod) => {
          if (mod === "bezel") {
            prefetchTab("bezel");
          } else {
            prefetchTab(currentUser.role === "operator" ? "operator" : activeTab || "dashboard");
          }
        }}
        onLogout={handleLogout}
      />
    );
  }

  // BEZEL module entry point
  if (activeModule === "bezel") {
    return (
      <Suspense
        fallback={
          <div className="min-h-screen bg-[#f1f5f9] flex items-center justify-center p-6">
            <WorkspaceSkeleton />
          </div>
        }
      >
        <BezelWorkspace
          currentUser={currentUser}
          onBackToModules={() => {
            setActiveModule(null);
            sessionStorage.removeItem("epp_active_module");
          }}
          onLogout={handleLogout}
        />
      </Suspense>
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
                onClick={() => navigateTab("dashboard")}
                onMouseEnter={() => prefetchTab("dashboard")}
                onFocus={() => prefetchTab("dashboard")}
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

            {/* Stock Tab (temporarily hidden for Operators) */}
            {currentUser.role !== "operator" && (
              <button
                onClick={() => navigateTab("stock")}
                onMouseEnter={() => prefetchTab("stock")}
                onFocus={() => prefetchTab("stock")}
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
            )}

            {/* Stock Inventory Tab (Manager Physical Count & Reconciliation) */}
            {(currentUser.role === "supervisor" || currentUser.role === "admin") && (
              <button
                onClick={() => handleOpenStockInventory()}
                onMouseEnter={() => prefetchTab("stock-inventory")}
                onFocus={() => prefetchTab("stock-inventory")}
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
              onClick={() => navigateTab("invoices")}
              onMouseEnter={() => prefetchTab("invoices")}
              onFocus={() => prefetchTab("invoices")}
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
                onClick={() => navigateTab("verification-report")}
                onMouseEnter={() => prefetchTab("verification-report")}
                onFocus={() => prefetchTab("verification-report")}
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



            {/* Deliveries Tab (Hidden from Operator Portal) */}
            {currentUser.role !== "operator" && (
              <button
                onClick={() => navigateTab("deliveries")}
                onMouseEnter={() => prefetchTab("deliveries")}
                onFocus={() => prefetchTab("deliveries")}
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
            )}

            {/* Invoice Directory / Archive Tab */}
            <button
              onClick={() => navigateTab("invoice-archive")}
              onMouseEnter={() => prefetchTab("invoice-archive")}
              onFocus={() => prefetchTab("invoice-archive")}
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

            {/* Production Tab (Hidden from Operator Portal) */}
            {currentUser.role !== "operator" && (
              <button
                onClick={() => navigateTab("production")}
                onMouseEnter={() => prefetchTab("production")}
                onFocus={() => prefetchTab("production")}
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
            )}

            {/* Daily Production Tab (Hidden from Operator Portal) */}
            {currentUser.role !== "operator" && (
              <button
                onClick={() => navigateTab("daily-production-demo")}
                onMouseEnter={() => prefetchTab("daily-production-demo")}
                onFocus={() => prefetchTab("daily-production-demo")}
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
            )}

            {/* Unwrapped S2 Tab (Hidden from Operator Portal) */}
            {currentUser.role !== "operator" && (
              <button
                onClick={() => navigateTab("desassemblage")}
                onMouseEnter={() => prefetchTab("desassemblage")}
                onFocus={() => prefetchTab("desassemblage")}
                id="nav-tab-desassemblage"
                className={`p-2.5 rounded-sm text-xs md:text-sm font-semibold transition-all flex items-center gap-3 cursor-pointer w-full text-left select-none border-l-2 ${
                  activeTab === "desassemblage"
                    ? "text-purple-400 font-bold bg-[#0f1e36] border-purple-400"
                    : "text-slate-400 hover:bg-[#0f1e36]/50 hover:text-white border-transparent"
                }`}
              >
                <Hammer className="w-4 h-4 shrink-0 text-purple-400" />
                <span>Unwrapped S2</span>
              </button>
            )}

            {/* SCRAP Tab (Hidden from Operator Portal) */}
            {currentUser.role !== "operator" && (
              <button
                onClick={() => navigateTab("scrap")}
                onMouseEnter={() => prefetchTab("scrap")}
                onFocus={() => prefetchTab("scrap")}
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
            )}

            {/* Manage References Tab (Supervisor & Admin ONLY) */}
            {(currentUser.role === "supervisor" || currentUser.role === "admin") && (
              <button
                onClick={() => navigateTab("manage-references")}
                onMouseEnter={() => prefetchTab("manage-references")}
                onFocus={() => prefetchTab("manage-references")}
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
                onClick={() => navigateTab("operator")}
                onMouseEnter={() => prefetchTab("operator")}
                onFocus={() => prefetchTab("operator")}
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
                onClick={() => navigateTab("pegadas")}
                onMouseEnter={() => prefetchTab("pegadas")}
                onFocus={() => prefetchTab("pegadas")}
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
                onClick={() => navigateTab("records")}
                onMouseEnter={() => prefetchTab("records")}
                onFocus={() => prefetchTab("records")}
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
                onClick={() => navigateTab("supervisor")}
                onMouseEnter={() => prefetchTab("supervisor")}
                onFocus={() => prefetchTab("supervisor")}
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
                onClick={() => navigateTab("admin")}
                onMouseEnter={() => prefetchTab("admin")}
                onFocus={() => prefetchTab("admin")}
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
              {activeTab === "desassemblage" && "Unwrapped S2 — S3 → Unwrapped S2 Return & Recovery"}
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

            {/* Low Stock Real-Time Alert Indicator (hidden for Operators while Stock is hidden) */}
            {currentUser.role !== "operator" && lowStockReferences.length > 0 && (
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
          {references.length === 0 && !referencesSynced ? (
            <WorkspaceSkeleton />
          ) : (
            <motion.div
              key={activeTab}
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.12, ease: "easeOut" }}
              className="max-w-7xl mx-auto"
            >
              <Suspense fallback={<WorkspaceSkeleton />}>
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

              {activeTab === "stock" && currentUser.role !== "operator" && (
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



              {activeTab === "deliveries" && currentUser.role !== "operator" && (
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

              {activeTab === "production" && currentUser.role !== "operator" && (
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

              {activeTab === "daily-production-demo" && currentUser.role !== "operator" && (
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

              {activeTab === "desassemblage" && currentUser.role !== "operator" && (
                <DesassemblageWorkspace
                  references={references}
                  currentUser={currentUser}
                  disassemblies={disassemblies}
                  onValidateDisassembly={handleValidateDisassembly}
                  onDeleteDisassembly={handleDeleteDisassembly}
                  onDeleteBatch={handleDeleteDisassemblyBatch}
                />
              )}

              {activeTab === "scrap" && currentUser.role !== "operator" && (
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
                  currentUser={currentUser}
                  onAddUser={handleAddUser}
                  onUpdateUser={handleUpdateUser}
                  onDeleteUser={handleDeleteUser}
                  onCleanDatabase={handleCleanDatabase}
                  onAuditDatabase={handleAuditDatabase}
                  onClearInvoices={handleClearAllInvoices}
                />
              )}
              </Suspense>
            </motion.div>
          )}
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
