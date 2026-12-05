import React, { useState, useEffect, useMemo, useCallback, useRef, useTransition, lazy, Suspense } from "react";
import {
  collection,
  onSnapshot
} from "firebase/firestore";
import { db } from "../firebase";
import {
  BezelReference,
  BezelOperation,
  BezelInvoice,
  User
} from "../types";
import { compareTimestampsDesc, normalizeDocTimestamps } from "../utils/timeUtils";
import {
  seedBezelReferencesIfEmpty
} from "../services/bezelService";
import { 
  ArrowLeft, 
  CheckCircle2, 
  AlertCircle, 
  AlertTriangle,
  ClipboardCheck,
  Layers, 
  History, 
  Euro
} from "lucide-react";
import BezelMetrics from "./bezel/BezelMetrics";
import BezelActionButtons, { BezelActiveModal } from "./bezel/BezelActionButtons";
import BezelStockTable from "./bezel/BezelStockTable";
import BezelSidebar from "./bezel/BezelSidebar";

const BezelHistoryTable = lazy(() => import("./bezel/BezelHistoryTable"));
const BezelEvaluationView = lazy(() => import("./bezel/BezelEvaluationView"));
const BezelOperationsModals = lazy(() => import("./bezel/BezelOperationsModals"));
const BezelInventoryWorkspace = lazy(() => import("./bezel/BezelInventoryWorkspace"));
const BezelInvoicesWorkspace = lazy(() => import("./bezel/BezelInvoicesWorkspace"));
const BezelDeliveriesWorkspace = lazy(() => import("./bezel/BezelDeliveriesWorkspace"));
const BlueMaterialWorkspace = lazy(() => import("./BlueMaterialWorkspace"));

function BezelSubLoader() {
  return (
    <div className="py-8 space-y-4 animate-pulse">
      <div className="h-20 rounded-xl bg-white border border-slate-200/80" />
      <div className="h-64 rounded-xl bg-white border border-slate-200/80" />
    </div>
  );
}

interface BezelWorkspaceProps {
  currentUser: User;
  onBackToModules: () => void;
  onLogout: () => void;
}

const BEZEL_REFS_CACHE_KEY = "epp_snap_bezel_references_v1";

function readCachedBezelReferences(): BezelReference[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(BEZEL_REFS_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeCachedBezelReferences(list: BezelReference[]): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(BEZEL_REFS_CACHE_KEY, JSON.stringify(list));
  } catch {
    // Ignore storage errors
  }
}

export default function BezelWorkspace({
  currentUser,
  onBackToModules,
  onLogout
}: BezelWorkspaceProps) {
  const [references, setReferences] = useState<BezelReference[]>(() => readCachedBezelReferences());
  const [operations, setOperations] = useState<BezelOperation[]>([]);
  const [invoices, setInvoices] = useState<BezelInvoice[]>([]);
  const [isLoading, setIsLoading] = useState(() => readCachedBezelReferences().length === 0);
  const [activeSection, setActiveSection] = useState<string>("stock");
  const [activeTab, setActiveTab] = useState<"stock" | "evaluation" | "history">("stock");
  const [activeModal, setActiveModal] = useState<BezelActiveModal>(null);
  const [selectedReferenceCode, setSelectedReferenceCode] = useState<string | undefined>(undefined);
  const [toast, setToast] = useState<{ message: string; type: "success" | "error" } | null>(null);
  const [isSeeding, setIsSeeding] = useState(false);

  const isOperator = currentUser.role === "operator";

  // Prevent operators from accessing evaluation tab
  useEffect(() => {
    if (isOperator && activeTab === "evaluation") {
      setActiveTab("stock");
    }
  }, [isOperator, activeTab]);

  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [, startSectionTransition] = useTransition();

  // Show Toast with auto-dismiss
  const showToast = useCallback((message: string, type: "success" | "error" = "success") => {
    setToast({ message, type });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      setToast((prev) => (prev?.message === message ? null : prev));
    }, 4500);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  // Real-time Firestore Subscriptions for Bezel (References prioritized first)
  useEffect(() => {
    let isMounted = true;
    let seedTriggered = false;

    // 1. Subscribe to bezel_references FIRST so stock renders immediately
    const unsubReferences = onSnapshot(
      collection(db, "bezel_references"),
      (snapshot) => {
        const refList: BezelReference[] = [];
        snapshot.forEach((docSnap) => {
          refList.push({
            id: docSnap.id,
            ...normalizeDocTimestamps(docSnap.data())
          } as BezelReference);
        });
        refList.sort((a, b) => a.code.localeCompare(b.code));
        setReferences(refList);
        setIsLoading(false);
        if (refList.length > 0) {
          writeCachedBezelReferences(refList);
        } else if (!snapshot.metadata.fromCache && !seedTriggered) {
          seedTriggered = true;
          seedBezelReferencesIfEmpty().then((seeded) => {
            if (seeded && isMounted) {
              showToast("Initial Bezel references loaded into catalog.", "success");
            }
          });
        }
      },
      (error) => {
        console.error("Error subscribing to bezel_references:", error);
        setIsLoading(false);
      }
    );

    // 2. Subscribe to bezel_operations
    const unsubOperations = onSnapshot(
      collection(db, "bezel_operations"),
      (snapshot) => {
        const opList: BezelOperation[] = [];
        snapshot.forEach((docSnap) => {
          opList.push({
            id: docSnap.id,
            ...normalizeDocTimestamps(docSnap.data())
          } as BezelOperation);
        });
        // Sort descending by timestamp using cached parser
        opList.sort((a, b) => compareTimestampsDesc(a.timestamp, b.timestamp));
        setOperations(opList);
      },
      (error) => {
        console.error("Error subscribing to bezel_operations:", error);
      }
    );

    // 3. Subscribe to bezel_invoices
    const unsubInvoices = onSnapshot(
      collection(db, "bezel_invoices"),
      (snapshot) => {
        const invList: BezelInvoice[] = [];
        snapshot.forEach((docSnap) => {
          invList.push({
            id: docSnap.id,
            ...normalizeDocTimestamps(docSnap.data())
          } as BezelInvoice);
        });
        invList.sort((a, b) => compareTimestampsDesc(a.timestamp || a.date, b.timestamp || b.date));
        setInvoices(invList);
      },
      (error) => {
        console.error("Error subscribing to bezel_invoices:", error);
      }
    );

    return () => {
      isMounted = false;
      unsubReferences();
      unsubOperations();
      unsubInvoices();
    };
  }, []);

  // Compute live aggregates (memoized so tab/modal state changes never rescan references)
  const { totalStock1, totalStock2, totalStock, lowStockRefs } = useMemo(() => {
    let s1 = 0;
    let s2 = 0;
    const low: BezelReference[] = [];
    for (let i = 0; i < references.length; i++) {
      const r = references[i];
      const r1 = r.stock1 || 0;
      const r2 = r.stock2 || 0;
      s1 += r1;
      s2 += r2;
      if (r1 < 20) low.push(r);
    }
    return { totalStock1: s1, totalStock2: s2, totalStock: s1 + s2, lowStockRefs: low };
  }, [references]);

  const handleOpenModal = useCallback((modal: BezelActiveModal, referenceCode?: string) => {
    setSelectedReferenceCode(referenceCode);
    setActiveModal(modal);
  }, []);

  const handleManualSeed = useCallback(async () => {
    setIsSeeding(true);
    try {
      await seedBezelReferencesIfEmpty();
      showToast("Bezel reference catalog initialized.", "success");
    } catch (err: any) {
      showToast(err.message || "Failed to initialize references.", "error");
    } finally {
      setIsSeeding(false);
    }
  }, [showToast]);

  const handleSelectSection = useCallback((section: string) => {
    startSectionTransition(() => {
      if (section === "records") {
        setActiveSection("stock");
        setActiveTab("history");
      } else if (section === "stock") {
        setActiveSection("stock");
        setActiveTab((prev) => (prev === "history" ? "stock" : prev));
      } else {
        setActiveSection(section);
      }
    });
  }, []);

  const getHeaderTitle = () => {
    switch (activeSection) {
      case "deliveries":
        return "Bezel Deliveries & Dispatches (SW → S2)";
      case "invoices":
        return "Stock 1 Incoming Invoices & Verification";
      case "operations":
      case "stock":
        return (!isOperator && activeTab === "evaluation")
          ? "Bezel Stock Financial Evaluation"
          : "Operations & Live Stock Management";
      case "inventory":
        return "Stock Inventory — Physical Count & Reconciliation";
      case "blue-material":
        return "Blue Material Management";
      default:
        return "Bezel Management Workspace";
    }
  };

  return (
    <div
      className="min-h-screen bg-[#f1f5f9] flex flex-col md:flex-row text-slate-800 font-sans"
      id="bezel-workspace-root"
    >
      {/* Full-Height Vertical Sidebar Matching Meshes Design */}
      <BezelSidebar
        activeSection={activeSection === "stock" && activeTab === "history" ? "records" : activeSection}
        onSelectSection={handleSelectSection}
        userRole={currentUser.role}
        currentUser={currentUser}
        onBackToModules={onBackToModules}
        onLogout={onLogout}
        referencesCount={references.length}
        operationsCount={operations.length}
        invoicesCount={invoices.length}
      />

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0 h-screen overflow-y-auto">
        {/* Top Header Bar Matching Meshes Design */}
        <header className="h-16 bg-white border-b border-slate-200 flex items-center justify-between px-6 sm:px-8 shrink-0">
          <div className="flex items-center gap-3 sm:gap-4">
            <button
              onClick={onBackToModules}
              id="bezel-header-back-to-modules-btn"
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 hover:text-slate-900 border border-slate-200 text-xs font-semibold tracking-wide transition-all cursor-pointer active:scale-95 shrink-0"
              title="Return to module selection (MESHES / BEZEL)"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Modules</span>
            </button>
            <h1 className="text-base sm:text-lg font-bold text-slate-800 font-display">
              {getHeaderTitle()}
            </h1>
          </div>

          <div className="flex items-center gap-3">
            {/* Low Stock Real-Time Alert Pill */}
            {lowStockRefs.length > 0 && (
              <div 
                id="bezel-header-low-stock-alert"
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold font-mono tracking-wide shadow-2xs"
              >
                <AlertTriangle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                <span>LOW STOCK: {lowStockRefs.length} REFS</span>
              </div>
            )}

            {/* Stock Inventory Quick Access for Managers */}
            {(currentUser.role === "admin" || currentUser.role === "supervisor") && activeSection !== "inventory" && (
              <button
                onClick={() => setActiveSection("inventory")}
                id="bezel-header-stock-inventory-btn"
                className="flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded font-bold text-xs shadow-md shadow-indigo-200 transition-all cursor-pointer active:scale-95"
                title="Physical stock reconciliation (System Stock → Physical Count → Difference → Confirm)"
              >
                <ClipboardCheck className="w-3.5 h-3.5" />
                <span>STOCK INVENTORY</span>
              </button>
            )}
          </div>
        </header>

        {/* Section Content Area */}
        <main className="flex-1 p-4 sm:p-6 lg:p-8 max-w-7xl w-full mx-auto overflow-y-auto">
          {/* Toast Notification */}
          {toast && (
            <div
              id="bezel-notification-toast"
              className={`mb-4 p-3.5 rounded-xl border flex items-center justify-between gap-3 text-xs font-semibold shadow-xs animate-in slide-in-from-top-2 duration-150 ${
                toast.type === "success"
                  ? "bg-emerald-50 text-emerald-900 border-emerald-200"
                  : "bg-rose-50 text-rose-900 border-rose-200"
              }`}
            >
              <div className="flex items-center gap-2">
                {toast.type === "success" ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                ) : (
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
                )}
                <span>{toast.message}</span>
              </div>
              <button
                onClick={() => setToast(null)}
                className="text-slate-400 hover:text-slate-700 cursor-pointer text-sm"
              >
                ✕
              </button>
            </div>
          )}

          <Suspense fallback={<BezelSubLoader />}>
            {/* Section 1: DELIVERIES (SW -> S2) */}
            {activeSection === "deliveries" ? (
              <BezelDeliveriesWorkspace
                invoices={invoices}
                operations={operations}
                references={references}
                currentUser={currentUser}
                onSuccess={(msg) => showToast(msg, "success")}
                onError={(err) => showToast(err, "error")}
              />
            ) : activeSection === "invoices" ? (
              <BezelInvoicesWorkspace
                invoices={invoices}
                references={references}
                currentUser={currentUser}
                onOpenNewTruckModal={() => handleOpenModal("new_truck")}
                onSuccess={(msg) => showToast(msg, "success")}
                onError={(err) => showToast(err, "error")}
              />
            ) : activeSection === "inventory" ? (
              <BezelInventoryWorkspace
                references={references}
                currentUser={currentUser}
                onSuccess={(msg) => showToast(msg, "success")}
                onError={(err) => showToast(err, "error")}
              />
            ) : activeSection === "blue-material" ? (
              <BlueMaterialWorkspace
                currentUser={currentUser}
              />
            ) : (
              /* Section 3: OPERATIONS & STOCK OVERVIEW */
              <div className="space-y-6">
                {/* 1. Live Aggregate Inventory Metrics */}
                <BezelMetrics
                  references={references}
                  totalStock1={totalStock1}
                  totalStock2={totalStock2}
                  totalStock={totalStock}
                  userRole={currentUser.role}
                  onViewEvaluation={!isOperator ? () => setActiveTab("evaluation") : undefined}
                />

                {/* 2. The 5 Main Operation Action Buttons */}
                <BezelActionButtons
                  onOpenModal={handleOpenModal}
                  userRole={currentUser.role}
                  isSeeding={isSeeding}
                  onSeed={handleManualSeed}
                  hasReferences={references.length > 0}
                />

                {/* 3. Sub-Navigation Tabs */}
                <div className="flex items-center gap-2 mb-4 border-b border-slate-200 pb-2">
                  <button
                    onClick={() => setActiveTab("stock")}
                    id="bezel-tab-stock"
                    className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                      activeTab === "stock"
                        ? "bg-slate-900 text-white shadow-2xs"
                        : "text-slate-600 hover:bg-slate-100"
                    }`}
                  >
                    <Layers className="w-3.5 h-3.5" />
                    <span>Live Stock Overview ({references.length})</span>
                  </button>

                  {!isOperator && (
                    <button
                      onClick={() => setActiveTab("evaluation")}
                      id="bezel-tab-evaluation"
                      className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                        activeTab === "evaluation"
                          ? "bg-blue-600 text-white shadow-2xs"
                          : "text-slate-600 hover:bg-slate-100"
                      }`}
                    >
                      <Euro className="w-3.5 h-3.5" />
                      <span>Stock Evaluation (€)</span>
                    </button>
                  )}

                  <button
                    onClick={() => setActiveTab("history")}
                    id="bezel-tab-history"
                    className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                      activeTab === "history"
                        ? "bg-slate-900 text-white shadow-2xs"
                        : "text-slate-600 hover:bg-slate-100"
                    }`}
                  >
                    <History className="w-3.5 h-3.5" />
                    <span>Operations Log ({operations.length})</span>
                  </button>
                </div>

                {/* 4. Tab Content */}
                {activeTab === "stock" || (isOperator && activeTab === "evaluation") ? (
                  <BezelStockTable
                    references={references}
                    onOpenModal={handleOpenModal}
                    userRole={currentUser.role}
                  />
                ) : activeTab === "evaluation" && !isOperator ? (
                  <BezelEvaluationView
                    references={references}
                  />
                ) : (
                  <BezelHistoryTable
                    operations={operations}
                    references={references}
                    userRole={currentUser.role}
                    operatorName={currentUser.fullName}
                    onSuccess={(msg) => showToast(msg, "success")}
                    onError={(err) => showToast(err, "error")}
                  />
                )}
              </div>
            )}
          </Suspense>
        </main>
      </div>

      {/* 5. Operation Modals (mounted on demand to avoid hidden PDF/form overhead) */}
      {activeModal !== null && (
        <Suspense fallback={null}>
          <BezelOperationsModals
            activeModal={activeModal}
            onClose={() => {
              setActiveModal(null);
              setSelectedReferenceCode(undefined);
            }}
            references={references}
            currentUser={currentUser}
            onSuccess={(msg) => showToast(msg, "success")}
            onError={(err) => showToast(err, "error")}
            selectedReferenceCode={selectedReferenceCode}
          />
        </Suspense>
      )}
    </div>
  );
}
