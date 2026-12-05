import React, { useState, useEffect, useRef, useMemo } from "react";
import {
  Box,
  Adjustment,
  User,
  Reference,
  ReceivingInvoice,
  ScannedInvoiceBox,
  ScannedTransferItem,
  MeshExcelInvoicePublic,
  MeshExcelInvoicePrivate,
  MeshExcelVerificationItem,
  MeshExcelScanCorrectionRecord
} from "../types";
import { doc, getDoc, writeBatch, serverTimestamp } from "firebase/firestore";
import { db } from "../firebase";
import { 
  Scan, Check, AlertCircle, RefreshCw, FileText, User as UserIcon, Sparkles, ArrowRight, Layers, Box as BoxIcon, RotateCcw, Eraser, Trash2, CheckCircle2, XCircle, Edit3, Save, X, PlusCircle, Search, Barcode, AlertTriangle, Clock, Truck, FileSpreadsheet, ShieldCheck, Camera
} from "lucide-react";
import { Html5Qrcode } from "html5-qrcode";
import { CustomReferenceSelect } from "./CustomReferenceSelect";
import IncomingReceiptModal from "./IncomingReceiptModal";
import Swal from "sweetalert2";
import { formatSystemTime } from "../utils/timeUtils";
import {
  executeProtectedStockOperation,
  executeProtectedTransfer,
  executeProtectedReturnS3toUnwrappedS2,
  findDuplicateInvoiceMatch,
  checkDuplicateInvoiceAcrossSystem,
  normalizeInvoiceNumberKey
} from "../services/protectionLayer";
import { parseReturnQrPayload } from "../services/returnS3ToUnwrappedS2";
import {
  fetchExpectedInvoiceForVerification,
  markInvoiceOperatorScanning,
  computeMeshExcelComparison,
  validateOperatorAndPostStock1,
  recoverPartialMeshExcelStockPosting,
  aggregateVerificationItems
} from "../services/meshExcelWorkflowService";
import {
  validateHardwareScanCadence,
  parseBlindScanPayload,
  KeystrokeSample
} from "../services/blindBarcodeParser";
import {
  getMaxBoxScanQty,
  validateOperatorBoxScanQuantity
} from "../utils/boxScanLimits";

interface OperatorWorkspaceProps {
  boxes: Box[];
  adjustments: Adjustment[];
  references: Reference[];
  invoices?: ReceivingInvoice[];
  meshExcelInvoices?: MeshExcelInvoicePublic[];
  currentUser: User;
  onSubmitAdjustment: (adjustmentData: Omit<Adjustment, "id" | "timestamp" | "status">) => Promise<void>;
  onSavePendingInvoice?: (invoice: ReceivingInvoice) => Promise<void>;
  onApproveInvoice?: (invoiceId: string) => Promise<void>;
  onCancelInvoice?: (invoiceId: string) => Promise<void>;
  onOpenLowStockModal?: () => void;
  onNavigateToTab?: (tab: string) => void;
}

export default function OperatorWorkspace({ 
  boxes = [], 
  adjustments = [], 
  references = [], 
  invoices = [],
  meshExcelInvoices = [],
  currentUser, 
  onSubmitAdjustment,
  onSavePendingInvoice,
  onApproveInvoice,
  onCancelInvoice,
  onOpenLowStockModal,
  onNavigateToTab
}: OperatorWorkspaceProps) {
  
  // Persisted Invoice Input (Used only for INTAKE mode)
  const [invoiceNumber, setInvoiceNumber] = useState<string>(() => {
    try {
      const saved = localStorage.getItem("op_invoice");
      if (saved && !saved.startsWith("INV-20") && !saved.startsWith("INV-")) {
        return saved.trim().toUpperCase();
      }
    } catch (e) {}
    return "";
  });
  
  // Operation Mode: INTAKE (New Truck) vs TRANSFER (Pegadas) vs RETURN (S2=>S1) vs RETURN_S3 (S3=>Unwrapped S2) vs INCOMPLETA
  const [opMode, setOpMode] = useState<"INTAKE" | "TRANSFER" | "RETURN" | "RETURN_S3" | "INCOMPLETA">(() => {
    try {
      const saved = localStorage.getItem("op_selected_mode");
      if (saved === "INTAKE" || saved === "TRANSFER" || saved === "RETURN" || saved === "RETURN_S3" || saved === "INCOMPLETA") {
        return saved;
      }
    } catch (e) {}
    return "INTAKE";
  });

  // Modal for quick multi-reference Incoming Receipt (Stock IN)
  const [isIncomingModalOpen, setIsIncomingModalOpen] = useState(false);

  useEffect(() => {
    try {
      localStorage.setItem("op_selected_mode", opMode);
    } catch (e) {}
  }, [opMode]);

  // Local optimistic pending invoice for instant (0ms) UI updates during rapid scanning (INTAKE mode)
  const [localPendingInvoice, setLocalPendingInvoice] = useState<ReceivingInvoice | null>(null);

  // Pegadas Batch State (Staged items for Pegadas Transfer S1 -> S2 without invoice)
  const [pegadasBatch, setPegadasBatch] = useState<ScannedTransferItem[]>(() => {
    try {
      const saved = localStorage.getItem("op_pegadas_batch");
      return saved ? JSON.parse(saved) : [];
    } catch (e) {
      return [];
    }
  });

  // Sync Pegadas Batch to localStorage
  useEffect(() => {
    try {
      localStorage.setItem("op_pegadas_batch", JSON.stringify(pegadasBatch));
    } catch (e) {
      console.error(e);
    }
  }, [pegadasBatch]);

  // Scan Inputs (Cleared after every successful box)
  const [referenceCode, setReferenceCode] = useState("");
  const [scannedQrCode, setScannedQrCode] = useState("");
  const [quantity, setQuantity] = useState(""); // Label / Barcode Quantity (Expected)
  const [actualQuantity, setActualQuantity] = useState(""); // Real Manually Counted Quantity (Physical)
  const returnSubmittingRef = useRef(false);
  const returnRequestIdRef = useRef<string>(`ret-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);

  // UX Feedback States
  const [submitting, setSubmitting] = useState(false);
  const [approvingInvoice, setApprovingInvoice] = useState(false);
  const [cancellingInvoice, setCancellingInvoice] = useState(false);
  const [approvingPegadas, setApprovingPegadas] = useState(false);
  const [cancellingPegadas, setCancellingPegadas] = useState(false);
  const [successMsg, setSuccessMsg] = useState("");
  const [errorMsg, setErrorMsg] = useState("");
  const [autoCorrectNotice, setAutoCorrectNotice] = useState("");

  // Edit Scanned Record States (INTAKE mode)
  const [isEditMode, setIsEditMode] = useState(false);
  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [editQty, setEditQty] = useState("");
  const [editRef, setEditRef] = useState("");
  const [editDestinationStock, setEditDestinationStock] = useState<"Stock 1" | "Stock 2" | "Stock 3">("Stock 1");

  // Destination Stock Selection for New Truck Intake: "Stock 1" (Raw / Mallas Not Touched), "Stock 2" (Production / WIP), or "Stock 3" (Steering Wheels)
  const [destinationStock, setDestinationStock] = useState<"Stock 1" | "Stock 2" | "Stock 3">("Stock 1");

  // Edit Scanned Record States (PEGADAS mode)
  const [isPegadasEditMode, setIsPegadasEditMode] = useState(false);
  const [editingPegadasItemId, setEditingPegadasItemId] = useState<string | null>(null);
  const [editPegadasQty, setEditPegadasQty] = useState("");
  const [editPegadasRef, setEditPegadasRef] = useState("");

  // Excel-Based Mesh Incoming Double Verification States (Visible Expected Lines + Physical Barcode Scanning -> Stock 1 on Operator Validation)
  const [selectedBlindInvoiceId, setSelectedBlindInvoiceId] = useState<string | null>(() => {
    try {
      return sessionStorage.getItem("epp_op_selected_excel_invoice") || null;
    } catch {
      return null;
    }
  });
  const [selectedExpectedInvoice, setSelectedExpectedInvoice] = useState<MeshExcelInvoicePrivate | null>(null);
  const [loadingExpectedInvoice, setLoadingExpectedInvoice] = useState(false);
  const [expectedLoadError, setExpectedLoadError] = useState<string | null>(null);
  const [blindScannedItems, setBlindScannedItems] = useState<MeshExcelVerificationItem[]>([]);
  const [scanCorrectionHistory, setScanCorrectionHistory] = useState<MeshExcelScanCorrectionRecord[]>([]);
  const [flaggedScanNotices, setFlaggedScanNotices] = useState<{ id: string; raw: string; message: string; at: string }[]>([]);
  const [pendingBlindRef, setPendingBlindRef] = useState<Reference | null>(null);
  const [blindScannerFocused, setBlindScannerFocused] = useState(false);
  const [blindQtyFocused, setBlindQtyFocused] = useState(false);
  const [isBlindCameraOpen, setIsBlindCameraOpen] = useState(false);
  const [blindCameraError, setBlindCameraError] = useState("");
  const [submittingBlind, setSubmittingBlind] = useState(false);
  const [recoveringPartial, setRecoveringPartial] = useState(false);

  // Final Review Recap Modal state (Operator Double-Verification Confirmation)
  const [isRecapModalOpen, setIsRecapModalOpen] = useState(false);
  const [recapConfirmedChecked, setRecapConfirmedChecked] = useState(false);
  const [recapDiscrepancyNote, setRecapDiscrepancyNote] = useState("");

  const blindScannerRef = useRef<HTMLInputElement>(null);
  const blindQtyInputRef = useRef<HTMLInputElement>(null);
  const lastAutoJumpToQtyAtRef = useRef<number>(0);
  const blindKeystrokeBufferRef = useRef<KeystrokeSample[]>([]);
  const loadedBlindInvoiceKeyRef = useRef<string | null>(null);
  const submittingBlindRef = useRef(false);
  const blindLastScanRef = useRef<{ payload: string; timestamp: number } | null>(null);
  const blindCameraInstanceRef = useRef<Html5Qrcode | null>(null);

  // Pending Mesh Excel invoices awaiting Operator scanning, recount, or partial posting recovery
  const pendingBlindExcelInvoices = useMemo(
    () =>
      meshExcelInvoices.filter(
        (inv) =>
          !inv.stockPosted &&
          (inv.status === "pending_operator" ||
            inv.status === "operator_scanning" ||
            inv.status === "recount_requested" ||
            inv.status === "needs_review")
      ),
    [meshExcelInvoices]
  );

  const selectedBlindInvoice = useMemo(
    () => pendingBlindExcelInvoices.find((inv) => inv.id === selectedBlindInvoiceId) || null,
    [pendingBlindExcelInvoices, selectedBlindInvoiceId]
  );

  // Scoped storage key includes attempt/recount version so Manager recounts always start with a clean scan draft
  const activeDraftStorageKey = useMemo(() => {
    if (!selectedBlindInvoiceId) return null;
    const inv = meshExcelInvoices.find((i) => i.id === selectedBlindInvoiceId);
    const ver = inv ? `r${inv.recountCount || 0}_a${inv.latestAttemptNumber || 0}` : "r0_a0";
    return `${selectedBlindInvoiceId}__${ver}`;
  }, [selectedBlindInvoiceId, meshExcelInvoices]);

  useEffect(() => {
    try {
      if (selectedBlindInvoiceId) {
        sessionStorage.setItem("epp_op_selected_excel_invoice", selectedBlindInvoiceId);
      } else {
        sessionStorage.removeItem("epp_op_selected_excel_invoice");
      }
    } catch {}
  }, [selectedBlindInvoiceId]);

  // Load immutable expected Excel lines + local draft scans when an Operator selects a pending invoice
  useEffect(() => {
    loadedBlindInvoiceKeyRef.current = null;
    setPendingBlindRef(null);
    blindKeystrokeBufferRef.current = [];
    setIsBlindCameraOpen(false);
    setBlindCameraError("");
    setFlaggedScanNotices([]);
    setIsRecapModalOpen(false);
    setRecapConfirmedChecked(false);
    setRecapDiscrepancyNote("");

    if (!selectedBlindInvoiceId || !activeDraftStorageKey) {
      setBlindScannedItems([]);
      setScanCorrectionHistory([]);
      setSelectedExpectedInvoice(null);
      setExpectedLoadError(null);
      setLoadingExpectedInvoice(false);
      return;
    }

    const selectedInvObj = meshExcelInvoices.find((i) => i.id === selectedBlindInvoiceId);
    const allowLegacyDraftFallback =
      (selectedInvObj?.recountCount || 0) === 0 && (selectedInvObj?.latestAttemptNumber || 0) === 0;

    try {
      const saved =
        localStorage.getItem(`op_blind_verify_${activeDraftStorageKey}`) ??
        (allowLegacyDraftFallback ? localStorage.getItem(`op_blind_verify_${selectedBlindInvoiceId}`) : null);
      const parsed: MeshExcelVerificationItem[] = saved ? JSON.parse(saved) : [];
      setBlindScannedItems(
        Array.isArray(parsed) ? parsed.filter((it) => it.entryMethod === "scan") : []
      );
    } catch (e) {
      setBlindScannedItems([]);
    }

    try {
      const savedCorr =
        localStorage.getItem(`op_scan_corrections_${activeDraftStorageKey}`) ??
        (allowLegacyDraftFallback ? localStorage.getItem(`op_scan_corrections_${selectedBlindInvoiceId}`) : null);
      const parsedCorr: MeshExcelScanCorrectionRecord[] = savedCorr ? JSON.parse(savedCorr) : [];
      setScanCorrectionHistory(Array.isArray(parsedCorr) ? parsedCorr : []);
    } catch (e) {
      setScanCorrectionHistory([]);
    }

    loadedBlindInvoiceKeyRef.current = activeDraftStorageKey;

    let cancelled = false;
    setLoadingExpectedInvoice(true);
    setExpectedLoadError(null);

    fetchExpectedInvoiceForVerification(selectedBlindInvoiceId, currentUser)
      .then((priv) => {
        if (cancelled) return;
        if (!priv) {
          setExpectedLoadError("Expected Excel Mesh lines could not be loaded for this invoice.");
          setSelectedExpectedInvoice(null);
        } else {
          setSelectedExpectedInvoice(priv);
        }
      })
      .catch((err: any) => {
        if (cancelled) return;
        setExpectedLoadError(err?.message || "Failed to load expected Excel invoice lines.");
        setSelectedExpectedInvoice(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingExpectedInvoice(false);
      });

    // Mark invoice as operator_scanning if currently pending_operator (0 stock impact)
    const activeInv = meshExcelInvoices.find((i) => i.id === selectedBlindInvoiceId);
    if (activeInv && activeInv.status === "pending_operator") {
      markInvoiceOperatorScanning(selectedBlindInvoiceId, currentUser).catch(() => {});
    }

    setTimeout(() => blindScannerRef.current?.focus(), 80);
    return () => {
      cancelled = true;
    };
  }, [selectedBlindInvoiceId, activeDraftStorageKey, currentUser]);

  useEffect(() => {
    if (!activeDraftStorageKey || loadedBlindInvoiceKeyRef.current !== activeDraftStorageKey) return;
    try {
      localStorage.setItem(`op_blind_verify_${activeDraftStorageKey}`, JSON.stringify(blindScannedItems));
    } catch (e) {}
  }, [activeDraftStorageKey, blindScannedItems]);

  useEffect(() => {
    if (!activeDraftStorageKey || loadedBlindInvoiceKeyRef.current !== activeDraftStorageKey) return;
    try {
      localStorage.setItem(`op_scan_corrections_${activeDraftStorageKey}`, JSON.stringify(scanCorrectionHistory));
    } catch (e) {}
  }, [activeDraftStorageKey, scanCorrectionHistory]);

  const expectedRefCodes = useMemo(
    () => (selectedExpectedInvoice?.expectedLines || []).map((l) => l.reference.trim().toUpperCase()),
    [selectedExpectedInvoice]
  );

  const liveComparison = useMemo(() => {
    if (!selectedExpectedInvoice) return null;
    return computeMeshExcelComparison(selectedExpectedInvoice.expectedLines, blindScannedItems, references);
  }, [selectedExpectedInvoice, blindScannedItems, references]);

  const blindTotalQuantity = useMemo(
    () => blindScannedItems.reduce((sum, item) => sum + item.quantity, 0),
    [blindScannedItems]
  );

  const blindRefBreakdown = useMemo(
    () => aggregateVerificationItems(blindScannedItems),
    [blindScannedItems]
  );

  // Input Refs for hands-free barcode wedge flow
  const invoiceRef = useRef<HTMLInputElement>(null);
  const referenceRef = useRef<HTMLInputElement>(null);
  const quantityRef = useRef<HTMLInputElement>(null);

  // Authoritative Low Stock references calculation (< 100 PCS across Stock 1 + Stock 2)
  const lowStockReferences = useMemo(() => {
    return references.filter((r) => {
      const s1PlusS2 = (r.stock1 || 0) + (r.stock2 || 0);
      return s1PlusS2 < 100;
    });
  }, [references]);
  const lowStockCount = lowStockReferences.length;

  // Sync Invoice to localStorage (preserve session across refreshes)
  useEffect(() => {
    const clean = invoiceNumber.trim().toUpperCase();
    if (clean) {
      localStorage.setItem("op_invoice", clean);
    }
  }, [invoiceNumber]);

  // Audio Feedbacks for blind shopfloor scanning
  const playBeep = (frequency: number, duration: number, type: OscillatorType = "sine") => {
    try {
      const context = new (window.AudioContext || (window as any).webkitAudioContext)();
      const osc = context.createOscillator();
      const gain = context.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(frequency, context.currentTime);
      gain.gain.setValueAtTime(0.05, context.currentTime);
      osc.connect(gain);
      gain.connect(context.destination);
      osc.start();
      osc.stop(context.currentTime + duration);
    } catch (e) {
      console.warn("Audio feedback blocked by browser policies.");
    }
  };

  const playScanBeep = () => playBeep(650, 0.08);
  const playSuccessBeep = () => {
    playBeep(880, 0.1, "sine");
    setTimeout(() => playBeep(1100, 0.12, "sine"), 100);
  };
  const playErrorBeep = () => playBeep(220, 0.3, "sawtooth");

  // Default focus on mount & mode switches
  useEffect(() => {
    const focusTimer = setTimeout(() => {
      if (selectedBlindInvoice) {
        if (pendingBlindRef) {
          blindQtyInputRef.current?.focus();
        } else {
          blindScannerRef.current?.focus();
        }
      } else if (opMode === "INTAKE" && !invoiceNumber.trim()) {
        invoiceRef.current?.focus();
      } else {
        referenceRef.current?.focus();
      }
    }, 120);
    return () => clearTimeout(focusTimer);
  }, [opMode, selectedBlindInvoice?.id]);

  // Automatic cursor handoff in Double Verification:
  // No pending ref -> cursor in Reference input; Reference scanned -> cursor automatically jumps to Quantity input
  useEffect(() => {
    if (!selectedBlindInvoice || isRecapModalOpen || loadingExpectedInvoice) return;
    const t = setTimeout(() => {
      if (pendingBlindRef) {
        blindQtyInputRef.current?.focus();
      } else {
        blindScannerRef.current?.focus();
      }
    }, 30);
    return () => clearTimeout(t);
  }, [selectedBlindInvoice?.id, pendingBlindRef, isRecapModalOpen, loadingExpectedInvoice]);

  // Hands-free global scanner rescue: if focus drifts outside an input while scanning an invoice,
  // pulling the barcode scanner trigger immediately routes focus + first char to the active scanner input.
  useEffect(() => {
    if (!selectedBlindInvoice || isRecapModalOpen) return;
    const handleWindowKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (document.querySelector(".swal2-container")) return;
      const active = document.activeElement as HTMLElement | null;
      const tag = active?.tagName?.toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || active?.isContentEditable) {
        return;
      }
      if (e.key.length === 1) {
        e.preventDefault();
        const target = pendingBlindRef ? blindQtyInputRef.current : blindScannerRef.current;
        target?.focus();
        const now = performance.now();
        const buf = blindKeystrokeBufferRef.current;
        if (buf.length > 0 && now - buf[buf.length - 1].timestamp > 250) {
          blindKeystrokeBufferRef.current = [{ char: e.key, timestamp: now }];
        } else {
          buf.push({ char: e.key, timestamp: now });
        }
      }
    };
    window.addEventListener("keydown", handleWindowKeyDown);
    return () => window.removeEventListener("keydown", handleWindowKeyDown);
  }, [selectedBlindInvoice?.id, pendingBlindRef, isRecapModalOpen]);

  // SMART REFERENCE MATCHING LOGIC
  // Solves scanner hardware issues where scanners prepend extra characters (e.g. "+123456", "%REF", etc.)
  const resolveReference = (rawInput: string) => {
    const trimmed = rawInput.trim();
    if (!trimmed) return null;

    const upper = trimmed.toUpperCase();

    // 1. Direct exact match
    const direct = references.find(r => r.code.toUpperCase() === upper);
    if (direct) {
      return { match: direct, corrected: false, original: rawInput };
    }

    // 2. Extra 1st character removal (e.g. "+123456" -> "123456" or "%REF123" -> "REF123")
    if (trimmed.length > 1) {
      const strippedFirst = trimmed.slice(1).trim().toUpperCase();
      const matchFirst = references.find(r => r.code.toUpperCase() === strippedFirst);
      if (matchFirst) {
        return { match: matchFirst, corrected: true, original: rawInput, cleanCode: matchFirst.code };
      }
    }

    // 3. Remove non-alphanumeric leading symbols (e.g. "+", "%", "#", "]", ";", ":")
    const strippedSymbols = trimmed.replace(/^[^a-zA-Z0-9]+/, '').toUpperCase();
    if (strippedSymbols && strippedSymbols !== upper) {
      const matchSym = references.find(r => r.code.toUpperCase() === strippedSymbols);
      if (matchSym) {
        return { match: matchSym, corrected: true, original: rawInput, cleanCode: matchSym.code };
      }
    }

    // 4. Substring / contains check: if scanner sends prefix/suffix like "]C1REF001"
    for (const ref of references) {
      const codeUp = ref.code.toUpperCase();
      if (upper.includes(codeUp) && codeUp.length >= 3) {
        return { match: ref, corrected: upper !== codeUp, original: rawInput, cleanCode: ref.code };
      }
    }

    return null;
  };

  // Live lookup of Master Reference data for instant visual feedback
  const matchedResult = useMemo(() => {
    return resolveReference(referenceCode);
  }, [referenceCode, references]);

  const matchedReference = matchedResult?.match || null;
  const activeMaxBoxQty = useMemo(
    () => getMaxBoxScanQty(matchedReference?.code || referenceCode),
    [matchedReference?.code, referenceCode]
  );

  // Active Pending Invoice Session from props (for INTAKE mode)
  const remotePendingInvoice = useMemo(() => {
    const cleanKey = normalizeInvoiceNumberKey(invoiceNumber);
    if (!cleanKey || !invoices) return null;
    return invoices.find(inv => normalizeInvoiceNumberKey(inv.invoiceNumber) === cleanKey && inv.status === "pending") || null;
  }, [invoices, invoiceNumber]);

  // Merge remote and optimistic local state
  const activePendingInvoice = useMemo(() => {
    const cleanKey = normalizeInvoiceNumberKey(invoiceNumber);
    if (!cleanKey) return null;

    if (localPendingInvoice && normalizeInvoiceNumberKey(localPendingInvoice.invoiceNumber) === cleanKey && localPendingInvoice.status === "pending") {
      if (remotePendingInvoice && remotePendingInvoice.items && localPendingInvoice.items && remotePendingInvoice.items.length >= localPendingInvoice.items.length) {
        return remotePendingInvoice;
      }
      return localPendingInvoice;
    }
    return remotePendingInvoice;
  }, [localPendingInvoice, remotePendingInvoice, invoiceNumber]);

  // Real-time Duplicate Invoice Number Detector (blocks already-approved invoices & Mesh Excel invoices)
  const duplicateInvoiceConflict = useMemo(() => {
    if (opMode !== "INTAKE") return { isDuplicate: false as const };
    const cleanKey = normalizeInvoiceNumberKey(invoiceNumber);
    if (!cleanKey) return { isDuplicate: false as const };
    return findDuplicateInvoiceMatch(invoiceNumber, invoices || [], meshExcelInvoices || [], {
      excludeInvoiceId: activePendingInvoice?.id,
      allowSamePendingInvoiceNumber: true
    });
  }, [opMode, invoiceNumber, invoices, meshExcelInvoices, activePendingInvoice?.id]);

  // Active Invoice Totals grouped by reference
  const activeInvoiceRefBreakdown = useMemo(() => {
    if (!activePendingInvoice || !activePendingInvoice.items) return [];
    const map = new Map<string, { reference: string; quantity: number; boxes: number; s1Qty: number; s2Qty: number; s3Qty: number }>();
    activePendingInvoice.items.forEach(item => {
      const ref = item.reference.toUpperCase();
      const cur = map.get(ref) || { reference: item.reference, quantity: 0, boxes: 0, s1Qty: 0, s2Qty: 0, s3Qty: 0 };
      cur.quantity += item.quantity;
      cur.boxes += 1;
      if (item.destinationStock === "Stock 3") {
        cur.s3Qty += item.quantity;
      } else if (item.destinationStock === "Stock 2") {
        cur.s2Qty += item.quantity;
      } else {
        cur.s1Qty += item.quantity;
      }
      map.set(ref, cur);
    });
    return Array.from(map.values()).sort((a, b) => b.quantity - a.quantity);
  }, [activePendingInvoice]);

  // Other pending truck invoices from previous scans awaiting validation
  const otherPendingTruckInvoices = useMemo(() => {
    if (!invoices) return [];
    const currentInv = invoiceNumber.trim().toUpperCase();
    return invoices.filter(
      (inv) => inv.status === "pending" && inv.items && inv.items.length > 0 && inv.invoiceNumber.toUpperCase() !== currentInv
    );
  }, [invoices, invoiceNumber]);

  // Sync localPendingInvoice when remote invoice arrives or changes - NEVER wipe local boxes
  useEffect(() => {
    if (remotePendingInvoice) {
      setLocalPendingInvoice((prevLocal) => {
        if (!prevLocal) return remotePendingInvoice;
        const currentClean = invoiceNumber.trim().toUpperCase();
        if (prevLocal.invoiceNumber.toUpperCase() !== currentClean) {
          return remotePendingInvoice;
        }
        // Protect local scanned boxes: if local has more items than remote, preserve local
        if (prevLocal.items && remotePendingInvoice.items && prevLocal.items.length > remotePendingInvoice.items.length) {
          return prevLocal;
        }
        return remotePendingInvoice;
      });
    }
  }, [remotePendingInvoice, invoiceNumber]);

  // Total Pegadas PCS
  const totalPegadasQty = useMemo(() => {
    return pegadasBatch.reduce((sum, item) => sum + item.quantity, 0);
  }, [pegadasBatch]);

  // Handle Enter key on Invoice Input -> block duplicates, otherwise jump to Reference
  const handleInvoiceKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (opMode === "INTAKE" && duplicateInvoiceConflict.isDuplicate) {
        setErrorMsg(duplicateInvoiceConflict.reason || `Invoice "${invoiceNumber.trim().toUpperCase()}" already exists. Duplicate entry is blocked.`);
        playErrorBeep();
        return;
      }
      if (invoiceNumber.trim() || opMode === "INCOMPLETA") {
        playScanBeep();
        referenceRef.current?.focus();
      }
    }
  };

  // Handle Enter key on Reference Input -> smart auto-correction & jump to Quantity
  const handleReferenceKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      const raw = referenceCode.trim();
      if (!raw) {
        setErrorMsg("Reference code cannot be empty.");
        playErrorBeep();
        return;
      }

      if (opMode === "RETURN_S3") {
        const qrParsed = parseReturnQrPayload(raw, references);
        if (qrParsed) {
          setScannedQrCode(qrParsed.original);
          setReferenceCode(qrParsed.cleanCode);
          returnRequestIdRef.current = `ret-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          if (qrParsed.extractedQuantity) {
            setQuantity(String(qrParsed.extractedQuantity));
          }
          if (qrParsed.corrected) {
            setAutoCorrectNotice(`QR decoded: "${raw}" ➔ "${qrParsed.cleanCode}"${qrParsed.extractedQuantity ? ` (Qty: ${qrParsed.extractedQuantity})` : ""}`);
          } else {
            setAutoCorrectNotice("");
          }
          setErrorMsg("");
          playScanBeep();
          quantityRef.current?.focus();
          return;
        }
      }

      const res = resolveReference(raw);
      if (res) {
        if (opMode === "RETURN_S3") {
          setScannedQrCode(raw);
          returnRequestIdRef.current = `ret-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        }
        setReferenceCode(res.match.code);
        if (res.corrected) {
          setAutoCorrectNotice(`Scanner prefix corrected: "${raw}" ➔ "${res.match.code}"`);
        } else {
          setAutoCorrectNotice("");
        }
        setErrorMsg("");
        playScanBeep();
        quantityRef.current?.focus();
      } else if (raw.length > 1) {
        const stripped = raw.slice(1).toUpperCase();
        const resStripped = resolveReference(stripped);
        if (resStripped) {
          if (opMode === "RETURN_S3") {
            setScannedQrCode(raw);
            returnRequestIdRef.current = `ret-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          }
          setReferenceCode(resStripped.match.code);
          setAutoCorrectNotice(`Scanner prefix '${raw[0]}' auto-removed ➔ "${resStripped.match.code}"`);
          setErrorMsg("");
          playScanBeep();
          quantityRef.current?.focus();
        } else {
          setReferenceCode(stripped);
          setErrorMsg(`Reference "${stripped}" (or "${raw}") not found in master catalog.`);
          playErrorBeep();
        }
      } else {
        setErrorMsg(`Reference "${raw}" not found in master catalog.`);
        playErrorBeep();
      }
    }
  };

  // Handle Reference Input Change with Smart Instant Auto-Resolve
  const handleReferenceChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    setErrorMsg("");

    if (!val) {
      setReferenceCode("");
      setScannedQrCode("");
      setAutoCorrectNotice("");
      return;
    }

    if (opMode === "RETURN_S3") {
      setScannedQrCode(val.trim());
      returnRequestIdRef.current = `ret-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const qrParsed = parseReturnQrPayload(val, references);
      if (qrParsed && qrParsed.extractedQuantity) {
        setReferenceCode(qrParsed.cleanCode);
        setQuantity(String(qrParsed.extractedQuantity));
        setAutoCorrectNotice(`QR decoded: "${val.trim()}" ➔ "${qrParsed.cleanCode}" (Qty: ${qrParsed.extractedQuantity})`);
        lastAutoJumpToQtyAtRef.current = Date.now();
        playScanBeep();
        setTimeout(() => quantityRef.current?.focus(), 20);
        return;
      }
    }

    const upper = val.trim().toUpperCase();

    // 1. Direct exact match -> auto-jump cursor to Quantity input if unambiguous
    const directMatch = references.find(r => r.code.toUpperCase() === upper);
    if (directMatch) {
      setReferenceCode(directMatch.code);
      setAutoCorrectNotice("");
      const hasLongerPrefix = references.some(
        (r) => r.code.toUpperCase() !== upper && r.code.toUpperCase().startsWith(upper)
      );
      if (!hasLongerPrefix) {
        lastAutoJumpToQtyAtRef.current = Date.now();
        playScanBeep();
        setTimeout(() => quantityRef.current?.focus(), 20);
      }
      return;
    }

    // 2. Extra 1st character removal auto-correction -> auto-jump cursor to Quantity input
    if (upper.length > 1) {
      const strippedFirst = upper.slice(1);
      const matchFirst = references.find(r => r.code.toUpperCase() === strippedFirst);
      if (matchFirst) {
        setReferenceCode(matchFirst.code);
        setAutoCorrectNotice(`Scanner prefix '${upper[0]}' auto-removed ➔ "${matchFirst.code}"`);
        playScanBeep();
        lastAutoJumpToQtyAtRef.current = Date.now();
        setTimeout(() => quantityRef.current?.focus(), 20);
        return;
      }
    }

    setReferenceCode(val);

    const res = resolveReference(val);
    if (res && res.corrected) {
      setAutoCorrectNotice(`Smart match detected: "${val}" ➔ "${res.match.code}"`);
    } else {
      setAutoCorrectNotice("");
    }
  };

  // Handle Selection directly from CustomReferenceSelect dropdown
  const handleSelectReference = (selectedCode: string) => {
    setErrorMsg("");
    setAutoCorrectNotice("");
    setReferenceCode(selectedCode);
    setScannedQrCode(selectedCode);
    returnRequestIdRef.current = `ret-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    if (selectedCode) {
      playScanBeep();
      setTimeout(() => {
        quantityRef.current?.focus();
      }, 60);
    }
  };

  // Handle Quantity Input
  const handleQuantityChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setQuantity(e.target.value);
    if (opMode === "RETURN_S3") {
      returnRequestIdRef.current = `ret-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    }
  };

  // Handle Enter key on Quantity Input -> Submit automatically
  const handleQuantityKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      // Ignore trailing Enter sent by barcode scanner immediately after auto-jumping from Reference input
      if (!quantity.trim() && Date.now() - lastAutoJumpToQtyAtRef.current < 300) {
        return;
      }
      const qtyVal = parseInt(quantity);
      if (isNaN(qtyVal) || qtyVal <= 0) {
        setErrorMsg("Please scan or enter a valid Quantity.");
        playErrorBeep();
        return;
      }
      submitTransaction();
    }
  };

  // Form Submit Execution
  const submitTransaction = async () => {
    setErrorMsg("");
    setSuccessMsg("");
    setAutoCorrectNotice("");

    let cleanInvoice = invoiceNumber.trim().toUpperCase();
    const isBlindVerificationActive = opMode === "INTAKE" && Boolean(selectedBlindInvoice);

    if (isBlindVerificationActive) {
      setErrorMsg("Manual entry is disabled for Pending Invoice Verification. Please scan physical barcodes only.");
      playErrorBeep();
      return;
    }

    if (opMode === "INTAKE" && !cleanInvoice) {
      setErrorMsg("Please type or scan the Invoice / Delivery Note Number first.");
      invoiceRef.current?.focus();
      playErrorBeep();
      return;
    }

    if (opMode === "INTAKE" && duplicateInvoiceConflict.isDuplicate) {
      const msg =
        duplicateInvoiceConflict.reason ||
        `Invoice "${cleanInvoice}" already exists. You cannot add the same invoice twice.`;
      setErrorMsg(msg);
      invoiceRef.current?.focus();
      playErrorBeep();
      await Swal.fire({
        icon: "error",
        title: "Duplicate Invoice Blocked",
        text: msg,
        confirmButtonColor: "#e11d48"
      });
      return;
    }

    if (opMode === "INTAKE" && !isBlindVerificationActive && !destinationStock) {
      setErrorMsg("Please select the destination stock (Stock 1 or Stock 3).");
      playErrorBeep();
      return;
    }

    const rawRef = referenceCode.trim();
    const expectedQtyVal = parseInt(quantity);
    const actualQtyVal = (opMode === "TRANSFER" || opMode === "RETURN" || opMode === "RETURN_S3" || opMode === "INCOMPLETA")
      ? expectedQtyVal
      : (actualQuantity.trim() !== "" ? parseInt(actualQuantity) : expectedQtyVal);

    if (!rawRef) {
      setErrorMsg("Please scan or enter the Reference Number.");
      referenceRef.current?.focus();
      playErrorBeep();
      return;
    }

    // Smart resolve reference
    const res = resolveReference(rawRef);
    if (!res) {
      setErrorMsg(`Reference "${rawRef}" does not exist in master catalog.`);
      referenceRef.current?.focus();
      playErrorBeep();
      return;
    }

    const refData = res.match;
    const finalCode = refData.code;

    if (isNaN(expectedQtyVal) || expectedQtyVal <= 0) {
      setErrorMsg("Please enter a valid PCS Quantity.");
      quantityRef.current?.focus();
      playErrorBeep();
      return;
    }

    // Enforce single-box scan maximum per reference for operators (must scan box by box)
    const maxQtyToCheck = Math.max(
      expectedQtyVal,
      !isNaN(actualQtyVal) && actualQtyVal > 0 ? actualQtyVal : 0
    );
    const boxLimitCheck = validateOperatorBoxScanQuantity(
      finalCode,
      maxQtyToCheck,
      currentUser.role
    );
    if (!boxLimitCheck.allowed) {
      const limitMsg =
        boxLimitCheck.error ||
        `Maximum scan limit per box for ${finalCode} is ${boxLimitCheck.maxQty} PCS. Please scan box by box.`;
      setErrorMsg(limitMsg);
      quantityRef.current?.focus();
      quantityRef.current?.select();
      playErrorBeep();
      await Swal.fire({
        icon: "warning",
        title: "Box Scan Limit Exceeded",
        html: `
          <div style="text-align:left;font-size:13px;line-height:1.6;">
            <p style="margin-bottom:8px;">Reference <strong style="font-family:monospace;">${finalCode}</strong> has a maximum of <strong>${boxLimitCheck.maxQty} PCS per box</strong>.</p>
            <p style="margin-bottom:8px;color:#b91c1c;font-weight:700;">Attempted single scan: ${maxQtyToCheck} PCS</p>
            <p style="color:#475569;">Please scan <strong>box by box</strong> (one box per scan).</p>
          </div>
        `,
        confirmButtonText: "OK — Scan Box by Box",
        confirmButtonColor: "#e11d48"
      });
      return;
    }

    setSubmitting(true);
    try {
      const timestamp = new Date().toISOString();

      if (opMode === "TRANSFER") {
        // PEGADAS MODE: Add scanned item to local Pegadas transfer batch queue (No invoice required!)
        const newPegadasItem: ScannedTransferItem = {
          id: `peg-${finalCode}-${Date.now().toString().slice(-6)}`,
          reference: finalCode,
          quantity: expectedQtyVal,
          scannedAt: timestamp,
          materialType: refData.materialType || "Mesh",
          description: refData.description || ""
        };

        const updatedBatch = [newPegadasItem, ...pegadasBatch];
        setPegadasBatch(updatedBatch);
        playScanBeep();
        setSuccessMsg(`SCANNED: Added ${finalCode} (${expectedQtyVal} PCS) to Pegadas transfer batch. Total: ${updatedBatch.length} item(s) (${updatedBatch.reduce((sum, item) => sum + item.quantity, 0)} PCS).`);
      
      } else if (opMode === "RETURN") {
        // RETURN MODE: Return from Stock 2 to Stock 1 via Protection Layer
        const returnQty = actualQtyVal;
        await executeProtectedStockOperation({
          operationType: "RETURN_S2_S1",
          referenceCode: refData.code,
          operatorName: currentUser.fullName,
          reason: `Return from Stock 2 to Stock 1 (Not Touched). Qty: ${returnQty}`,
          execute: async (currentData, transaction) => {
            const currentStock1 = currentData.stock1 || 0;
            const currentStock2 = currentData.stock2 || 0;
            const currentStock3 = currentData.stock3 || 0;
            const currentS2Dis = typeof currentData.stock2Disassembly === "number" ? currentData.stock2Disassembly : 0;
            const currentS2Normal =
              typeof currentData.stock2Normal === "number" &&
              currentData.stock2Normal + currentS2Dis === currentStock2
                ? currentData.stock2Normal
                : currentStock2 - currentS2Dis;

            if (returnQty > currentS2Normal) {
              throw new Error(`Insufficient Normal Stock 2. Available: ${currentS2Normal} pcs, requested return: ${returnQty} pcs.`);
            }

            const newStock1 = currentStock1 + returnQty;
            const newStock2Normal = currentS2Normal - returnQty;
            const newStock2 = newStock2Normal + currentS2Dis;
            const newTotal = newStock1 + newStock2 + currentStock3;

            const transId = `trans-ret-${Date.now()}`;
            const now = new Date().toISOString();
            const transDocRef = doc(db, "transactions", transId);
            transaction.set(transDocRef, {
              id: transId,
              reference: refData.code,
              movementType: "RETURN S2->S1",
              stock: "Stock 2 -> Stock 1",
              quantity: returnQty,
              expectedQty: returnQty,
              actualQty: returnQty,
              difference: 0,
              operatorName: currentUser.fullName,
              timestamp: now,
              stock1Before: currentStock1,
              stock1After: newStock1,
              stock2Before: currentStock2,
              stock2After: newStock2,
              stock3Before: currentStock3,
              stock3After: currentStock3,
              notes: `Return from Stock 2 to Stock 1 (Not Touched). Qty: ${returnQty}`
            });

            return {
              stockChanges: [{
                referenceCode: refData.code,
                newStock1,
                newStock2,
                newStock2Normal,
                newStock2Disassembly: currentS2Dis,
                newStock3: currentStock3,
                newTotal
              }]
            };
          }
        });

        playSuccessBeep();
        setSuccessMsg(`SUCCESS: Returned ${returnQty} pcs of ${refData.code} from Stock 2 back to Stock 1 (Not Touched).`);
      } else if (opMode === "RETURN_S3") {
        // RETURN S3 => UNWRAPPED S2 MODE: Atomically return from Stock 3 to Unwrapped S2 via Protection Layer
        if (returnSubmittingRef.current) {
          return;
        }
        returnSubmittingRef.current = true;
        try {
          const returnQty = actualQtyVal;
          await executeProtectedReturnS3toUnwrappedS2({
            reference: refData.code,
            quantity: returnQty,
            operatorName: currentUser.fullName,
            operatorRole: currentUser.role,
            rawQrCode: scannedQrCode || rawRef,
            requestId: returnRequestIdRef.current
          });

          returnRequestIdRef.current = `ret-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          setScannedQrCode("");
          playSuccessBeep();
          setSuccessMsg(`SUCCESS: Returned ${returnQty} pcs of ${refData.code} from Stock 3 to Unwrapped S2.`);
        } finally {
          returnSubmittingRef.current = false;
        }
      } else if (opMode === "INCOMPLETA") {
        // INCOMPLETA MODE: Remove directly from Stock 1 via Protection Layer
        const incompletQty = expectedQtyVal;
        const optInvoice = cleanInvoice || "";

        await executeProtectedStockOperation({
          operationType: "INCOMPLETA_STOCK1_OUT",
          referenceCode: refData.code,
          operatorName: currentUser.fullName,
          reason: `Incompleta: removed from Stock 1. Qty: ${incompletQty}${optInvoice ? ` (Invoice: ${optInvoice})` : ""}`,
          execute: async (currentData, transaction) => {
            const currentStock1 = currentData.stock1 || 0;
            const currentStock2 = currentData.stock2 || 0;
            const currentStock3 = currentData.stock3 || 0;

            if (incompletQty > currentStock1) {
              throw new Error(`Insufficient stock in Stock 1. Available: ${currentStock1} pcs, requested to remove: ${incompletQty} pcs.`);
            }

            const newStock1 = currentStock1 - incompletQty;
            const newTotal = newStock1 + currentStock2 + currentStock3;

            const transId = `trans-inc-${Date.now()}`;
            const now = new Date().toISOString();
            const transDocRef = doc(db, "transactions", transId);
            
            const transData: any = {
              id: transId,
              reference: refData.code,
              movementType: "INCOMPLETA",
              stock: "Stock 1",
              quantity: incompletQty,
              expectedQty: incompletQty,
              actualQty: incompletQty,
              difference: -incompletQty,
              operatorName: currentUser.fullName,
              timestamp: now,
              stock1Before: currentStock1,
              stock1After: newStock1,
              stock2Before: currentStock2,
              stock2After: currentStock2,
              stock3Before: currentStock3,
              stock3After: currentStock3,
              notes: `Incompleta: removed ${incompletQty} pcs from Stock 1${optInvoice ? ` (Invoice: ${optInvoice})` : ""}`
            };

            if (optInvoice) {
              transData.invoiceNumber = optInvoice;
            }

            transaction.set(transDocRef, transData);

            return {
              stockChanges: [{
                referenceCode: refData.code,
                newStock1,
                newStock2: currentStock2,
                newStock3: currentStock3,
                newTotal
              }]
            };
          }
        });

        playSuccessBeep();
        setSuccessMsg(`SUCCESS [INCOMPLETA]: Removed ${incompletQty} pcs of ${refData.code} from Stock 1${optInvoice ? ` (Invoice: ${optInvoice})` : ""}.`);
      } else {
        // INTAKE MODE: INVOICE-BASED RECEIVING
        // Authoritative live Firestore duplicate check before adding/saving any box
        const serverDupCheck = await checkDuplicateInvoiceAcrossSystem(cleanInvoice, {
          excludeInvoiceId: activePendingInvoice?.id,
          allowSamePendingInvoiceNumber: true
        });
        if (serverDupCheck.isDuplicate) {
          const dupMsg =
            serverDupCheck.reason ||
            `Invoice "${cleanInvoice}" already exists in the system. Duplicate entry is blocked.`;
          setErrorMsg(dupMsg);
          playErrorBeep();
          await Swal.fire({
            icon: "error",
            title: "Duplicate Invoice Blocked",
            text: dupMsg,
            confirmButtonColor: "#e11d48"
          });
          setSubmitting(false);
          return;
        }

        const diff = actualQtyVal - expectedQtyVal;
        const safeInvoiceSlug = cleanInvoice.replace(/[\/\\]/g, "-").replace(/\s+/g, "_");
        const boxBarcode = `BOX-${finalCode}-${safeInvoiceSlug}-${Date.now().toString().slice(-4)}`;
        const chosenDest: "Stock 1" | "Stock 2" | "Stock 3" = destinationStock;

        const newBoxItem: ScannedInvoiceBox = {
          id: `box-${finalCode}-${safeInvoiceSlug}-${Date.now().toString().slice(-6)}`,
          boxBarcode,
          reference: finalCode,
          expectedQty: expectedQtyVal,
          quantity: actualQtyVal,
          scannedAt: timestamp,
          materialType: refData.materialType || (chosenDest === "Stock 3" ? "Steering Wheel" : chosenDest === "Stock 2" ? "Precosido / WIP" : "Mesh"),
          difference: diff,
          destinationStock: chosenDest
        };

        const baseItems = (localPendingInvoice?.items && localPendingInvoice.invoiceNumber.toUpperCase() === cleanInvoice && localPendingInvoice.items.length >= (activePendingInvoice?.items?.length || 0))
          ? localPendingInvoice.items
          : (activePendingInvoice?.items || []);
        const updatedItems = [newBoxItem, ...baseItems];
        const totalBoxes = updatedItems.length;
        const totalQuantity = updatedItems.reduce((sum, item) => sum + item.quantity, 0);

        const updatedInvoice: ReceivingInvoice = {
          id: activePendingInvoice ? activePendingInvoice.id : (localPendingInvoice?.id || `inv-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`),
          invoiceNumber: cleanInvoice,
          operator: currentUser.fullName,
          operatorId: currentUser.id,
          createdAt: activePendingInvoice ? activePendingInvoice.createdAt : (localPendingInvoice?.createdAt || timestamp),
          status: "pending",
          items: updatedItems,
          totalBoxes,
          totalQuantity
        };

        setLocalPendingInvoice(updatedInvoice);
        try {
          localStorage.setItem(`op_truck_draft_${cleanInvoice}`, JSON.stringify(updatedInvoice));
        } catch (e) {}

        if (onSavePendingInvoice) {
          await onSavePendingInvoice(updatedInvoice);
        }

        playScanBeep();
        const diffText = diff !== 0 ? ` (Diff: ${diff > 0 ? '+' : ''}${diff} PCS)` : "";
        const destLabel = chosenDest === "Stock 3" 
          ? "STOCK 3 [Steering Wheels]" 
          : chosenDest === "Stock 2"
          ? "STOCK 2 [Production WIP / Precosido]"
          : "STOCK 1 [Mallas Not Touched]";
        setSuccessMsg(`SCANNED: Added ${finalCode} (${actualQtyVal} PCS ➔ ${destLabel}${diffText}) to Invoice ${cleanInvoice}. Total: ${totalBoxes} boxes.`);
      }
      
      // Clear scanned item fields
      setReferenceCode("");
      setScannedQrCode("");
      setQuantity("");
      setActualQuantity("");
      setAutoCorrectNotice("");
      
      // Automatic Focus back to Reference input for continuous hands-free scanning
      setTimeout(() => {
        referenceRef.current?.focus();
      }, 50);

    } catch (err: any) {
      console.error(err);
      setErrorMsg(`Error recording scan: ${err.message || err}`);
      playErrorBeep();
    } finally {
      setSubmitting(false);
    }
  };

  // ----------------------------------------------------
  // INVOICE ACTIONS (INTAKE MODE)
  // ----------------------------------------------------
  const handleRemoveScannedItem = async (itemId: string) => {
    if (!activePendingInvoice) return;
    try {
      const updatedItems = activePendingInvoice.items.filter(item => item.id !== itemId);
      const totalBoxes = updatedItems.length;
      const totalQuantity = updatedItems.reduce((sum, item) => sum + item.quantity, 0);

      const updatedInvoice: ReceivingInvoice = {
        ...activePendingInvoice,
        items: updatedItems,
        totalBoxes,
        totalQuantity
      };

      setLocalPendingInvoice(updatedInvoice);

      if (onSavePendingInvoice) {
        await onSavePendingInvoice(updatedInvoice);
      }
      playScanBeep();
      setSuccessMsg("Scanned box removed from current invoice.");
    } catch (err: any) {
      console.error(err);
      setErrorMsg(`Failed to remove item: ${err.message || err}`);
      playErrorBeep();
    }
  };

  const handleStartEditItem = (item: ScannedInvoiceBox) => {
    setEditingItemId(item.id);
    setEditQty(item.quantity.toString());
    setEditRef(item.reference);
    setEditDestinationStock(item.destinationStock === "Stock 3" ? "Stock 3" : item.destinationStock === "Stock 2" ? "Stock 2" : "Stock 1");
  };

  const handleSaveItemEdit = async (itemId: string) => {
    if (!activePendingInvoice) return;
    const newQty = parseInt(editQty);
    if (isNaN(newQty) || newQty <= 0) {
      setErrorMsg("Please enter a valid positive quantity.");
      playErrorBeep();
      return;
    }

    const cleanRef = editRef.trim().toUpperCase();
    const res = resolveReference(cleanRef);
    if (!res) {
      setErrorMsg(`Reference "${cleanRef}" not found in master catalog.`);
      playErrorBeep();
      return;
    }

    const editLimitCheck = validateOperatorBoxScanQuantity(
      res.match.code,
      newQty,
      currentUser.role
    );
    if (!editLimitCheck.allowed) {
      setErrorMsg(
        editLimitCheck.error ||
          `Maximum box quantity for ${res.match.code} is ${editLimitCheck.maxQty} PCS per box.`
      );
      playErrorBeep();
      return;
    }

    try {
      const updatedItems = activePendingInvoice.items.map(item => {
        if (item.id === itemId) {
          const diff = newQty - item.expectedQty;
          return {
            ...item,
            reference: res.match.code,
            quantity: newQty,
            difference: diff,
            materialType: res.match.materialType || item.materialType,
            destinationStock: editDestinationStock
          };
        }
        return item;
      });

      const totalBoxes = updatedItems.length;
      const totalQuantity = updatedItems.reduce((sum, item) => sum + item.quantity, 0);

      const updatedInvoice: ReceivingInvoice = {
        ...activePendingInvoice,
        items: updatedItems,
        totalBoxes,
        totalQuantity
      };

      setLocalPendingInvoice(updatedInvoice);

      if (onSavePendingInvoice) {
        await onSavePendingInvoice(updatedInvoice);
      }
      setEditingItemId(null);
      playScanBeep();
      const destLabel = editDestinationStock === "Stock 3" 
        ? "Stock 3 (Steering Wheels)" 
        : editDestinationStock === "Stock 2"
        ? "Stock 2 (Production WIP)"
        : "Stock 1 (Mallas Not Touched)";
      setSuccessMsg(`Updated scanned box: ${res.match.code} (${newQty} PCS ➔ ${destLabel}).`);
    } catch (err: any) {
      console.error(err);
      setErrorMsg(`Failed to update item: ${err.message || err}`);
      playErrorBeep();
    }
  };

  const handleApproveCurrentInvoice = async () => {
    if (!activePendingInvoice || activePendingInvoice.items.length === 0) {
      setErrorMsg("Invoice contains no scanned records to validate.");
      playErrorBeep();
      return;
    }

    setApprovingInvoice(true);
    setErrorMsg("");
    setSuccessMsg("");

    try {
      const dupCheck = await checkDuplicateInvoiceAcrossSystem(activePendingInvoice.invoiceNumber, {
        excludeInvoiceId: activePendingInvoice.id
      });
      if (dupCheck.isDuplicate) {
        const dupMsg =
          dupCheck.reason ||
          `Invoice "${activePendingInvoice.invoiceNumber}" already exists in the system. Duplicate approval blocked.`;
        setErrorMsg(dupMsg);
        playErrorBeep();
        await Swal.fire({
          icon: "error",
          title: "Duplicate Invoice Blocked",
          text: dupMsg,
          confirmButtonColor: "#e11d48"
        });
        setApprovingInvoice(false);
        return;
      }

      if (onApproveInvoice) {
        await onApproveInvoice(activePendingInvoice.id);
      }
      playSuccessBeep();

      const s1Items = activePendingInvoice.items.filter(it => it.destinationStock === "Stock 1" || !it.destinationStock);
      const s2Items = activePendingInvoice.items.filter(it => it.destinationStock === "Stock 2");
      const s3Items = activePendingInvoice.items.filter(it => it.destinationStock === "Stock 3");
      const s1Qty = s1Items.reduce((acc, it) => acc + it.quantity, 0);
      const s2Qty = s2Items.reduce((acc, it) => acc + it.quantity, 0);
      const s3Qty = s3Items.reduce((acc, it) => acc + it.quantity, 0);

      await Swal.fire({
        icon: "success",
        title: "INVOICE VALIDATED & COMMITTED",
        html: `
          <div style="font-family: monospace; font-size: 13px; text-align: left; padding: 12px; background: #f8fafc; border-radius: 8px; border: 1px solid #e2e8f0; line-height: 1.6;">
            <p><strong>Invoice Number:</strong> <span style="color: #2563eb;">${activePendingInvoice.invoiceNumber}</span></p>
            <p><strong>Total Boxes:</strong> ${activePendingInvoice.totalBoxes} boxes</p>
            ${s1Qty > 0 ? `<p><strong>Stock 1 (Mallas Not Touched):</strong> <strong style="color: #059669;">+${s1Qty.toLocaleString()} PCS</strong></p>` : ''}
            ${s2Qty > 0 ? `<p><strong>Stock 2 (Production WIP):</strong> <strong style="color: #4f46e5;">+${s2Qty.toLocaleString()} PCS</strong></p>` : ''}
            ${s3Qty > 0 ? `<p><strong>Stock 3 (Steering Wheels):</strong> <strong style="color: #d97706;">+${s3Qty.toLocaleString()} PCS</strong></p>` : ''}
            <p><strong>Total Added:</strong> <strong style="color: #0f172a;">${activePendingInvoice.totalQuantity.toLocaleString()} PCS</strong></p>
            <p><strong>Status:</strong> <span style="color: #059669; font-weight: bold; background: #ecfdf5; padding: 2px 6px; border-radius: 4px;">APPROVED &bull; COMMITTED</span></p>
          </div>
          <p style="margin-top: 12px; font-size: 12px; color: #64748b;">All scanned records have been committed to their respective stocks in real-time.</p>
        `,
        confirmButtonColor: "#059669",
        confirmButtonText: "Done &bull; Next Invoice"
      });

      setInvoiceNumber("");
      localStorage.removeItem("op_invoice");
      setLocalPendingInvoice(null);
      setReferenceCode("");
      setQuantity("");
      setActualQuantity("");
      setIsEditMode(false);
      setEditingItemId(null);
      const breakdownParts: string[] = [];
      if (s1Qty > 0) breakdownParts.push(`${s1Qty} PCS ➔ Stock 1`);
      if (s2Qty > 0) breakdownParts.push(`${s2Qty} PCS ➔ Stock 2`);
      if (s3Qty > 0) breakdownParts.push(`${s3Qty} PCS ➔ Stock 3`);
      const breakdownStr = breakdownParts.length > 0 ? breakdownParts.join(", ") : `${activePendingInvoice.totalQuantity} PCS`;
      setSuccessMsg(`Invoice ${activePendingInvoice.invoiceNumber} validated (${breakdownStr}). Ready for next invoice.`);
      setTimeout(() => invoiceRef.current?.focus(), 50);

    } catch (err: any) {
      console.error(err);
      setErrorMsg(`Validation failed: ${err.message || err}`);
      playErrorBeep();
    } finally {
      setApprovingInvoice(false);
    }
  };

  const handleCancelCurrentInvoice = async () => {
    if (!activePendingInvoice) return;

    const result = await Swal.fire({
      title: "CANCEL INVOICE?",
      html: `
        <p style="font-size: 13px; color: #475569;">Are you sure you want to cancel Invoice <strong>${activePendingInvoice.invoiceNumber}</strong>?</p>
        <p style="font-size: 12px; color: #dc2626; margin-top: 8px; font-weight: 600;">ZERO stock impact: No quantities will be added to Stock 1.</p>
      `,
      icon: "warning",
      showCancelButton: true,
      confirmButtonColor: "#e11d48",
      cancelButtonColor: "#64748b",
      confirmButtonText: "Yes, Cancel Invoice",
      cancelButtonText: "Keep Scanning"
    });

    if (!result.isConfirmed) return;

    setCancellingInvoice(true);
    try {
      if (onCancelInvoice) {
        await onCancelInvoice(activePendingInvoice.id);
      }
      playScanBeep();
      setLocalPendingInvoice(null);
      setInvoiceNumber("");
      localStorage.removeItem("op_invoice");
      setReferenceCode("");
      setQuantity("");
      setActualQuantity("");
      setIsEditMode(false);
      setEditingItemId(null);
      setSuccessMsg(`Invoice ${activePendingInvoice.invoiceNumber} cancelled. Zero stock was modified.`);
      setTimeout(() => invoiceRef.current?.focus(), 50);
    } catch (err: any) {
      console.error(err);
      setErrorMsg(`Cancellation failed: ${err.message || err}`);
      playErrorBeep();
    } finally {
      setCancellingInvoice(false);
    }
  };

  // ----------------------------------------------------
  // DOUBLE VERIFICATION ACTIONS (EXCEL MESH INCOMING — PHYSICAL BARCODE SCANNING)
  // Expected lines visible (read-only); Stock 1 updates ONLY upon Operator final validation
  // ----------------------------------------------------
  const processBlindBarcodePayload = (rawPayload: string) => {
    if (!selectedBlindInvoice) return;
    if (selectedBlindInvoice.status === "needs_review") {
      setErrorMsg("This invoice has a partial Stock 1 posting. Use the Safe Recovery button below.");
      playErrorBeep();
      return;
    }
    setErrorMsg("");
    setSuccessMsg("");
    setAutoCorrectNotice("");

    const parsed = parseBlindScanPayload({
      rawPayload,
      references,
      pendingReference: pendingBlindRef,
      existingItems: blindScannedItems,
      lastScanInfo: blindLastScanRef.current,
      expectedReferenceCodes: expectedRefCodes
    });

    blindLastScanRef.current = {
      payload: rawPayload.trim().toUpperCase(),
      timestamp: Date.now()
    };

    if (parsed.kind === "error") {
      const errText = parsed.error || "Invalid barcode scan.";
      setErrorMsg(errText);
      setFlaggedScanNotices((prev) => [
        {
          id: `flg-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          raw: rawPayload.trim(),
          message: errText,
          at: new Date().toISOString()
        },
        ...prev.slice(0, 4)
      ]);
      playErrorBeep();
      return;
    }

    if (parsed.correctedNotice) {
      setAutoCorrectNotice(parsed.correctedNotice);
    }

    if (parsed.kind === "pending_reference" && parsed.reference) {
      setPendingBlindRef(parsed.reference);
      playScanBeep();
      setSuccessMsg(
        parsed.isUnexpectedRef
          ? `UNEXPECTED MESH REF SCANNED: ${parsed.reference.code} (not on Excel invoice) — Scan QUANTITY barcode now.`
          : `REFERENCE SCANNED: ${parsed.reference.code} — Cursor moved to Quantity. Scan QUANTITY barcode now.`
      );
      setTimeout(() => blindQtyInputRef.current?.focus(), 20);
      return;
    }

    if (parsed.kind === "complete_box" && parsed.reference && parsed.quantity) {
      // Enforce single-box scan maximum per reference for operators (box-by-box verification)
      const blindBoxLimitCheck = validateOperatorBoxScanQuantity(
        parsed.reference.code,
        parsed.quantity,
        currentUser.role
      );
      if (!blindBoxLimitCheck.allowed) {
        const errText =
          blindBoxLimitCheck.error ||
          `Box scan limit exceeded for ${parsed.reference.code}: max ${blindBoxLimitCheck.maxQty} PCS per box. Scan box by box.`;
        setErrorMsg(errText);
        setFlaggedScanNotices((prev) => [
          {
            id: `flg-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
            raw: parsed.rawBarcode || rawPayload.trim(),
            message: errText,
            at: new Date().toISOString()
          },
          ...prev.slice(0, 4)
        ]);
        setPendingBlindRef(null);
        playErrorBeep();
        setTimeout(() => blindScannerRef.current?.focus(), 20);
        return;
      }

      const safeInvSlug = selectedBlindInvoice.invoiceNumber
        .replace(/[\/\\]/g, "-")
        .replace(/\s+/g, "_");
      const nowIso = new Date().toISOString();
      const newBlindItem: MeshExcelVerificationItem = {
        id: `bscan-${parsed.reference.code}-${Date.now().toString().slice(-6)}-${Math.random().toString(36).slice(2, 5)}`,
        reference: parsed.reference.code,
        quantity: parsed.quantity,
        scannedAt: nowIso,
        description: parsed.reference.description || "",
        boxBarcode:
          parsed.boxSerial ||
          `SCAN-${parsed.reference.code}-${safeInvSlug}-${Date.now().toString().slice(-4)}`,
        rawBarcode: parsed.rawBarcode,
        boxSerial: parsed.boxSerial,
        entryMethod: "scan"
      };

      setBlindScannedItems((prev) => {
        const next = [newBlindItem, ...prev];
        const nextTotal = next.reduce((s, i) => s + i.quantity, 0);
        setSuccessMsg(
          parsed.isUnexpectedRef
            ? `UNEXPECTED MESH BOX SCANNED: ${parsed.reference!.code} (${parsed.quantity} PCS) — Not listed on Excel invoice! Highlighted in live comparison (Total: ${nextTotal.toLocaleString()} PCS).`
            : `BOX SCANNED: ${parsed.reference!.code} (${parsed.quantity} PCS) recorded for Invoice ${selectedBlindInvoice.invoiceNumber}. Total scanned: ${next.length} scan(s) / ${nextTotal.toLocaleString()} PCS.`
        );
        return next;
      });
      setPendingBlindRef(null);
      playSuccessBeep();
      setTimeout(() => blindScannerRef.current?.focus(), 20);
    }
  };

  // Dedicated HID Hardware Barcode Scanner keystroke-cadence listener (blocks manual typing & paste)
  const handleBlindScannerKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!selectedBlindInvoice) return;

    if (e.key === "Escape") {
      e.preventDefault();
      blindKeystrokeBufferRef.current = [];
      setPendingBlindRef(null);
      setErrorMsg("");
      setTimeout(() => blindScannerRef.current?.focus(), 20);
      return;
    }

    if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      const samples = blindKeystrokeBufferRef.current;
      blindKeystrokeBufferRef.current = [];

      const cadence = validateHardwareScanCadence(samples);
      if (!cadence.isHardwareScan) {
        setErrorMsg(
          cadence.reason ||
            "Manual keyboard entry is disabled for Pending Invoice Verification. Use the physical barcode scanner."
        );
        playErrorBeep();
        return;
      }

      const rawPayload = samples.map((s) => s.char).join("").trim();
      processBlindBarcodePayload(rawPayload);
      return;
    }

    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      const now = performance.now();
      const buf = blindKeystrokeBufferRef.current;
      if (buf.length > 0 && now - buf[buf.length - 1].timestamp > 250) {
        // Stale keystroke from slow human typing: start fresh burst
        blindKeystrokeBufferRef.current = [{ char: e.key, timestamp: now }];
      } else {
        buf.push({ char: e.key, timestamp: now });
      }
      return;
    }

    if (e.key === "Backspace" || e.key === "Delete") {
      e.preventDefault();
      blindKeystrokeBufferRef.current = [];
    }
  };

  // Optional Camera Barcode Scanner lifecycle for Blind Verification Mode
  const blindPayloadHandlerRef = useRef(processBlindBarcodePayload);
  blindPayloadHandlerRef.current = processBlindBarcodePayload;

  useEffect(() => {
    if (!isBlindCameraOpen || !selectedBlindInvoice) return;

    let cancelled = false;
    const readerId = "op-blind-camera-reader";
    setBlindCameraError("");

    const startCamera = async () => {
      try {
        const scanner = new Html5Qrcode(readerId);
        blindCameraInstanceRef.current = scanner;
        await scanner.start(
          { facingMode: "environment" },
          { fps: 10, qrbox: { width: 240, height: 140 } },
          (decodedText) => {
            if (!cancelled && decodedText) {
              blindPayloadHandlerRef.current(decodedText);
            }
          },
          () => {}
        );
      } catch (err: any) {
        if (!cancelled) {
          setBlindCameraError(
            err?.message || "Camera scanner could not start. Use your USB/Bluetooth barcode scanner."
          );
          setIsBlindCameraOpen(false);
        }
      }
    };

    startCamera();

    return () => {
      cancelled = true;
      const inst = blindCameraInstanceRef.current;
      blindCameraInstanceRef.current = null;
      if (inst) {
        inst
          .stop()
          .catch(() => {})
          .finally(() => {
            try {
              inst.clear();
            } catch {}
          });
      }
    };
  }, [isBlindCameraOpen, selectedBlindInvoice?.id]);

  // Controlled removal of an erroneous scan with mandatory reason & immutable audit trail (NO manual edit!)
  const handleRemoveBlindItem = async (item: MeshExcelVerificationItem) => {
    const res = await Swal.fire({
      title: "Remove Scanned Box?",
      html: `
        <div style="text-align:left;font-size:12px;font-family:monospace;background:#f8fafc;padding:10px;border-radius:8px;border:1px solid #e2e8f0;margin-bottom:8px;">
          <p><strong>Reference:</strong> ${item.reference}</p>
          <p><strong>Quantity:</strong> ${item.quantity} PCS</p>
          ${item.boxSerial ? `<p><strong>Box Serial:</strong> ${item.boxSerial}</p>` : ""}
        </div>
        <p style="font-size:11px;color:#475569;text-align:left;">This removal will be recorded in the verification correction audit trail. Rescan the physical barcode if needed.</p>
      `,
      input: "text",
      inputLabel: "Reason for removing this scan (required)",
      inputPlaceholder: "e.g., Wrong box scanned / Damaged box / Accidental scan",
      inputValidator: (value) => {
        if (!value || !value.trim()) {
          return "Please enter a brief reason for the audit log.";
        }
        return null;
      },
      icon: "warning",
      showCancelButton: true,
      confirmButtonColor: "#e11d48",
      cancelButtonColor: "#64748b",
      confirmButtonText: "Remove & Log Correction"
    });

    if (!res.isConfirmed || !res.value) return;

    const correctionRecord: MeshExcelScanCorrectionRecord = {
      id: `corr-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      removedItemId: item.id,
      reference: item.reference,
      quantity: item.quantity,
      boxSerial: item.boxSerial,
      rawBarcode: item.rawBarcode,
      removedBy: currentUser.fullName,
      removedById: currentUser.id,
      removedAt: new Date().toISOString(),
      reason: String(res.value).trim()
    };

    setBlindScannedItems((prev) => prev.filter((it) => it.id !== item.id));
    setScanCorrectionHistory((prev) => [correctionRecord, ...prev]);
    playScanBeep();
    setSuccessMsg(`Removed scan ${item.reference} (${item.quantity} PCS) and logged correction in audit trail.`);
    setTimeout(() => blindScannerRef.current?.focus(), 40);
  };

  // Opens Final Review & Validation Recap Modal (NO stock modified until Operator confirms inside modal)
  const handleOpenRecapModal = () => {
    if (!selectedBlindInvoice || !selectedExpectedInvoice || !liveComparison) {
      setErrorMsg("Expected invoice details are still loading. Please wait a moment.");
      playErrorBeep();
      return;
    }
    if (blindScannedItems.length === 0) {
      setErrorMsg("Please scan at least one physical Mesh box barcode before validating.");
      playErrorBeep();
      return;
    }
    setErrorMsg("");
    setRecapConfirmedChecked(false);
    setRecapDiscrepancyNote("");
    setIsBlindCameraOpen(false);
    setIsRecapModalOpen(true);
  };

  // Operator Explicit Final Validation -> Atomically Posts ACTUALLY SCANNED Quantities to Stock 1 ONLY
  const handleConfirmOperatorValidationAndPostStock1 = async () => {
    if (!selectedBlindInvoice || !liveComparison || submittingBlindRef.current) return;

    if (!recapConfirmedChecked) {
      setErrorMsg("Please check the explicit verification confirmation checkbox before validating.");
      playErrorBeep();
      return;
    }

    const cleanNote = recapDiscrepancyNote.trim();
    if (!liveComparison.isExactMatch && !cleanNote) {
      setErrorMsg("Differences exist vs the Excel invoice. Please enter a brief discrepancy note before validating.");
      playErrorBeep();
      return;
    }

    submittingBlindRef.current = true;
    setSubmittingBlind(true);
    setErrorMsg("");
    setSuccessMsg("");

    try {
      const result = await validateOperatorAndPostStock1({
        invoiceId: selectedBlindInvoice.id,
        items: blindScannedItems,
        actingUser: currentUser,
        correctionHistory: scanCorrectionHistory,
        discrepancyAcknowledged: !liveComparison.isExactMatch ? true : undefined,
        discrepancyNote: cleanNote || undefined
      });

      try {
        if (activeDraftStorageKey) {
          localStorage.removeItem(`op_blind_verify_${activeDraftStorageKey}`);
          localStorage.removeItem(`op_scan_corrections_${activeDraftStorageKey}`);
        }
        localStorage.removeItem(`op_blind_verify_${selectedBlindInvoice.id}`);
        localStorage.removeItem(`op_scan_corrections_${selectedBlindInvoice.id}`);
      } catch (e) {}

      setIsRecapModalOpen(false);
      playSuccessBeep();

      const postedSummaryHtml = result.postedReferences
        .map(
          (r) =>
            `<div style="display:flex;justify-content:space-between;padding:3px 0;border-bottom:1px solid #e2e8f0;">
              <strong>${r.reference}</strong>
              <span style="color:#059669;font-weight:bold;">+${r.addedQty.toLocaleString()} PCS (S1: ${r.stock1Before} &rarr; ${r.stock1After})</span>
            </div>`
        )
        .join("");

      await Swal.fire({
        icon: "success",
        title: "VERIFIED & POSTED TO STOCK 1",
        html: `
          <div style="text-align:left;font-size:12px;font-family:monospace;background:#f8fafc;padding:12px;border-radius:8px;border:1px solid #e2e8f0;line-height:1.6;">
            <p><strong>Invoice:</strong> <span style="color:#2563eb;">${result.publicInvoice.invoiceNumber}</span></p>
            <p><strong>Validated By:</strong> ${currentUser.fullName}</p>
            <p><strong>Added to Stock 1 (Actual Scanned):</strong> <strong style="color:#059669;">+${result.approvedTotalQuantity.toLocaleString()} PCS</strong></p>
            <p><strong>Stock 2 / Stock 3:</strong> Unchanged</p>
            <p><strong>Stock Operations Logged:</strong> ${result.stockOperationIds.length}</p>
            <div style="margin-top:8px;max-height:150px;overflow-y:auto;background:#fff;padding:8px;border-radius:6px;border:1px solid #e2e8f0;">
              ${postedSummaryHtml}
            </div>
          </div>
        `,
        confirmButtonColor: "#059669"
      });

      setSelectedBlindInvoiceId(null);
      setSelectedExpectedInvoice(null);
      setBlindScannedItems([]);
      setScanCorrectionHistory([]);
      setPendingBlindRef(null);
      setSuccessMsg(
        `Invoice ${result.publicInvoice.invoiceNumber} validated & posted: +${result.approvedTotalQuantity.toLocaleString()} PCS (actual scanned) added to Stock 1.`
      );
    } catch (err: any) {
      setIsRecapModalOpen(false);
      const errMsg = err?.message || String(err);
      setErrorMsg(`Validation / Stock 1 posting failed: ${errMsg}`);
      playErrorBeep();
      Swal.fire({
        icon: "error",
        title: errMsg.includes("PARTIAL_STOCK_POST_FAILURE")
          ? "Partial Stock 1 Posting — Recovery Available"
          : "Validation Blocked / Failed",
        text: errMsg
      });
    } finally {
      submittingBlindRef.current = false;
      setSubmittingBlind(false);
    }
  };

  // Safe Recovery for Partial Posting Failure (skips already-posted refs via create-only lock!)
  const handleRecoverPartialPosting = async () => {
    if (!selectedBlindInvoice) return;
    setRecoveringPartial(true);
    setErrorMsg("");
    setSuccessMsg("");
    try {
      const result = await recoverPartialMeshExcelStockPosting({
        invoiceId: selectedBlindInvoice.id,
        actingUser: currentUser
      });
      playSuccessBeep();
      await Swal.fire({
        icon: "success",
        title: "PARTIAL POSTING RECOVERED",
        html: `
          <div style="text-align:left;font-size:12px;font-family:monospace;background:#f8fafc;padding:12px;border-radius:8px;border:1px solid #e2e8f0;line-height:1.6;">
            <p><strong>Invoice:</strong> <span style="color:#2563eb;">${result.publicInvoice.invoiceNumber}</span></p>
            <p><strong>Total Confirmed in Stock 1:</strong> <strong style="color:#059669;">+${result.approvedTotalQuantity.toLocaleString()} PCS</strong></p>
            <p><strong>Status:</strong> <span style="color:#059669;font-weight:bold;">STOCK POSTED (COMPLETE)</span></p>
          </div>
          <p style="margin-top:8px;font-size:11px;color:#64748b;">Already-posted references were skipped safely via atomic locks; zero quantities were duplicated.</p>
        `,
        confirmButtonColor: "#059669"
      });
      setSelectedBlindInvoiceId(null);
      setSelectedExpectedInvoice(null);
      setSuccessMsg(
        `Recovered partial posting for Invoice ${result.publicInvoice.invoiceNumber}. Stock 1 is now complete.`
      );
    } catch (err: any) {
      setErrorMsg(`Recovery failed: ${err?.message || err}`);
      playErrorBeep();
    } finally {
      setRecoveringPartial(false);
    }
  };

  // ----------------------------------------------------
  // PEGADAS BATCH ACTIONS (TRANSFER S1 -> S2 WITHOUT INVOICE)
  // ----------------------------------------------------
  const handleRemovePegadasItem = (itemId: string) => {
    const updated = pegadasBatch.filter(item => item.id !== itemId);
    setPegadasBatch(updated);
    playScanBeep();
    setSuccessMsg("Scanned record removed from Pegadas batch.");
  };

  const handleStartEditPegadasItem = (item: ScannedTransferItem) => {
    setEditingPegadasItemId(item.id);
    setEditPegadasRef(item.reference);
    setEditPegadasQty(item.quantity.toString());
  };

  const handleSavePegadasItemEdit = (itemId: string) => {
    const newQty = parseInt(editPegadasQty);
    if (isNaN(newQty) || newQty <= 0) {
      setErrorMsg("Please enter a valid positive quantity.");
      playErrorBeep();
      return;
    }

    const cleanRef = editPegadasRef.trim().toUpperCase();
    const res = resolveReference(cleanRef);
    if (!res) {
      setErrorMsg(`Reference "${cleanRef}" not found in master catalog.`);
      playErrorBeep();
      return;
    }

    const pegadasEditLimitCheck = validateOperatorBoxScanQuantity(
      res.match.code,
      newQty,
      currentUser.role
    );
    if (!pegadasEditLimitCheck.allowed) {
      setErrorMsg(
        pegadasEditLimitCheck.error ||
          `Maximum box quantity for ${res.match.code} is ${pegadasEditLimitCheck.maxQty} PCS per box.`
      );
      playErrorBeep();
      return;
    }

    const updated = pegadasBatch.map(item => {
      if (item.id === itemId) {
        return {
          ...item,
          reference: res.match.code,
          quantity: newQty,
          materialType: res.match.materialType || item.materialType,
          description: res.match.description || item.description
        };
      }
      return item;
    });

    setPegadasBatch(updated);
    setEditingPegadasItemId(null);
    playScanBeep();
    setSuccessMsg(`Updated Pegadas record: ${res.match.code} (${newQty} PCS).`);
  };

  // Action: Cancel Pegadas Batch
  const handleCancelPegadasBatch = async () => {
    if (pegadasBatch.length === 0) return;

    const result = await Swal.fire({
      title: "CANCEL PEGADAS BATCH?",
      html: `
        <p style="font-size: 13px; color: #475569;">Are you sure you want to cancel the current Pegadas batch (${pegadasBatch.length} items)?</p>
        <p style="font-size: 12px; color: #dc2626; margin-top: 8px; font-weight: 600;">ZERO stock impact: No quantities will be moved.</p>
      `,
      icon: "warning",
      showCancelButton: true,
      confirmButtonColor: "#e11d48",
      cancelButtonColor: "#64748b",
      confirmButtonText: "Yes, Cancel Batch",
      cancelButtonText: "Keep Scanning"
    });

    if (!result.isConfirmed) return;

    setCancellingPegadas(true);
    try {
      setPegadasBatch([]);
      localStorage.removeItem("op_pegadas_batch");
      setReferenceCode("");
      setQuantity("");
      setIsPegadasEditMode(false);
      setEditingPegadasItemId(null);
      playScanBeep();
      setSuccessMsg("Pegadas batch cancelled. Zero stock was modified.");
      setTimeout(() => referenceRef.current?.focus(), 50);
    } finally {
      setCancellingPegadas(false);
    }
  };

  // Action: Atomically Commit & Validate Pegadas Batch (Stock 1 -> Stock 2)
  const handleApprovePegadasBatch = async () => {
    if (pegadasBatch.length === 0) {
      setErrorMsg("Pegadas batch contains no scanned records to validate.");
      playErrorBeep();
      return;
    }

    setApprovingPegadas(true);
    setErrorMsg("");
    setSuccessMsg("");

    try {
      // Execute transfers through backend protection layer
      const transferEntries = pegadasBatch.map(item => ({
        reference: item.reference,
        quantity: item.quantity,
        notes: `Mallas Pegadas (Sent to Gluing/Processing - Stock 1 -> Stock 2)`
      }));

      await executeProtectedTransfer(transferEntries, currentUser.fullName);
      playSuccessBeep();

      const totalPcs = pegadasBatch.reduce((sum, item) => sum + item.quantity, 0);
      const totalRecords = pegadasBatch.length;

      await Swal.fire({
        icon: "success",
        title: "PEGADAS TRANSFER VALIDATED & COMMITTED",
        html: `
          <div style="font-family: monospace; font-size: 13px; text-align: left; padding: 12px; background: #f8fafc; border-radius: 8px; border: 1px solid #e2e8f0; line-height: 1.6;">
            <p><strong>Operation:</strong> <span style="color: #2563eb; font-weight: bold;">Send Mesh to Pegadas (Stock 1 ➔ Stock 2)</span></p>
            <p><strong>Total Scanned Records:</strong> ${totalRecords} items</p>
            <p><strong>Total Quantity Moved:</strong> <strong style="color: #059669;">${totalPcs} PCS</strong></p>
            <p><strong>Status:</strong> <span style="color: #059669; font-weight: bold; background: #ecfdf5; padding: 2px 6px; border-radius: 4px;">COMMITTED &bull; TRANSFERRED TO STOCK 2</span></p>
          </div>
          <p style="margin-top: 12px; font-size: 12px; color: #64748b;">Inventory stocks have been updated in real-time across the system.</p>
        `,
        confirmButtonColor: "#059669",
        confirmButtonText: "Done &bull; Continue Scanning"
      });

      setPegadasBatch([]);
      localStorage.removeItem("op_pegadas_batch");
      setReferenceCode("");
      setQuantity("");
      setActualQuantity("");
      setIsPegadasEditMode(false);
      setEditingPegadasItemId(null);
      setSuccessMsg(`Pegadas Transfer Validated: ${totalPcs} PCS successfully moved from Stock 1 to Stock 2.`);
      setTimeout(() => referenceRef.current?.focus(), 50);

    } catch (err: any) {
      console.error(err);
      setErrorMsg(`Transfer validation failed: ${err.message || err}`);
      playErrorBeep();
    } finally {
      setApprovingPegadas(false);
    }
  };

  // Form Submit Wrapper
  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    submitTransaction();
  };

  // Quick Action to Clear scan inputs (Start scan from zero)
  const handleClearInputs = () => {
    setReferenceCode("");
    setScannedQrCode("");
    setQuantity("");
    setActualQuantity("");
    returnRequestIdRef.current = `ret-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setErrorMsg("");
    setSuccessMsg("");
    setAutoCorrectNotice("");
    setIsEditMode(false);
    setEditingItemId(null);
    setIsPegadasEditMode(false);
    setEditingPegadasItemId(null);
    playScanBeep();
    referenceRef.current?.focus();
  };

  // Reset Everything
  const handleResetAll = () => {
    setReferenceCode("");
    setScannedQrCode("");
    setQuantity("");
    setActualQuantity("");
    returnRequestIdRef.current = `ret-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    if (opMode === "INTAKE" || opMode === "INCOMPLETA") {
      setInvoiceNumber("");
      localStorage.removeItem("op_invoice");
      setLocalPendingInvoice(null);
    }
    setErrorMsg("");
    setSuccessMsg("");
    setAutoCorrectNotice("");
    setIsEditMode(false);
    setEditingItemId(null);
    setIsPegadasEditMode(false);
    setEditingPegadasItemId(null);
    playScanBeep();
    referenceRef.current?.focus();
  };

  // ESC key shortcut to quickly reset scan fields
  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        handleClearInputs();
      }
    };
    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, []);

  return (
    <div className="max-w-2xl mx-auto space-y-6" id="operator-workspace-handsfree-station">
      
      {/* Modern Operator Station Banner */}
      <div className="glass-panel p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-center gap-3.5">
          <div className="w-10 h-10 rounded-xl bg-slate-900 text-white flex items-center justify-center font-mono font-bold text-sm shrink-0 shadow-xs">
            OP
          </div>
          <div>
            <div className="flex items-center gap-2">
              <span className="text-[10px] font-mono font-bold uppercase tracking-widest text-slate-400 block">
                OPERATOR TERMINAL
              </span>
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[9px] font-mono font-bold bg-emerald-50 text-emerald-700 border border-emerald-200/80">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                ACTIVE
              </span>
            </div>
            <h2 className="text-sm font-bold text-slate-900 tracking-tight mt-0.5">
              {currentUser.fullName}
            </h2>
          </div>
        </div>
        
        <div className="flex items-center gap-2 self-start sm:self-auto font-mono text-xs">
          <button
            type="button"
            onClick={() => setIsIncomingModalOpen(true)}
            id="operator-banner-new-truck-btn"
            className="flex items-center gap-1.5 px-3 py-1.5 bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 rounded-lg text-xs font-bold font-mono transition-all cursor-pointer shadow-2xs active:scale-95"
            title="Open Incoming Receipt (Stock IN) Modal"
          >
            <Truck className="w-3.5 h-3.5 text-blue-600 shrink-0" />
            <span>+ New Truck</span>
          </button>

          {lowStockCount > 0 && (
            <button
              type="button"
              onClick={onOpenLowStockModal}
              id="operator-banner-low-stock-btn"
              className="flex items-center gap-1.5 px-3 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-300 rounded-lg text-xs font-bold font-mono transition-all cursor-pointer shadow-2xs animate-pulse active:scale-95"
              title="View low stock references"
            >
              <AlertTriangle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
              <span>LOW STOCK: {lowStockCount}</span>
            </button>
          )}
          <span className="px-3 py-1 bg-slate-100 rounded-lg font-bold text-slate-700 border border-slate-200/80">
            @{currentUser.username}
          </span>
        </div>
      </div>

      {/* Main Interactive Scan Panel */}
      <div className="glass-panel p-6 sm:p-8 space-y-6" id="operator-scanning-panel">
        
        <div className="flex items-center justify-between border-b border-slate-100 pb-4">
          <div className="flex items-center gap-3">
            <div className="p-2.5 bg-blue-50 text-blue-600 rounded-xl">
              <Layers className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-slate-900 tracking-tight">
                {opMode === "INTAKE" 
                  ? "New Truck Intake (Stock IN)" 
                  : opMode === "TRANSFER" 
                  ? "Transfer to Pegadas (Stock 1 → Stock 2)" 
                  : opMode === "RETURN"
                  ? "Return to Stock 1 (S2 => S1)"
                  : opMode === "RETURN_S3"
                  ? "Return to Unwrapped S2 (S3 => Unwrapped S2)"
                  : "Incompleta (Remove from Stock 1)"}
              </h3>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {opMode === "INTAKE" && (
              <button
                type="button"
                onClick={() => setIsIncomingModalOpen(true)}
                title="Open Incoming Receipt (Stock IN) Modal"
                className="flex items-center gap-1.5 px-3 py-1.5 bg-blue-50 hover:bg-blue-100 text-blue-700 font-bold text-xs rounded-xl transition-all cursor-pointer border border-blue-200"
                id="op-quick-open-receipt-modal-btn"
              >
                <Truck className="w-3.5 h-3.5 text-blue-600" />
                <span>Receipt Form</span>
              </button>
            )}
            <button
              type="button"
              onClick={handleClearInputs}
              title="Reset fields (ESC)"
              className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-100 hover:bg-slate-200/80 text-slate-700 font-bold text-xs rounded-xl transition-all cursor-pointer border border-slate-200/80"
            >
              <RotateCcw className="w-3.5 h-3.5 text-slate-500" />
              <span>Reset</span>
              <span className="text-[10px] font-mono text-slate-400 bg-slate-200/80 px-1.5 py-0.2 rounded">ESC</span>
            </button>
          </div>
        </div>

        {/* Operation Mode Selector Tabs */}
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-1.5 sm:gap-2 bg-slate-100/80 p-1 rounded-xl border border-slate-200/60 font-mono">
          <button
            type="button"
            onClick={() => {
              setOpMode("INTAKE");
              setErrorMsg("");
              setSuccessMsg("");
              setAutoCorrectNotice("");
              setTimeout(() => invoiceRef.current?.focus() || referenceRef.current?.focus(), 50);
            }}
            className={`py-2 px-1.5 text-[11px] font-bold rounded-lg transition-all flex items-center justify-center gap-1.5 cursor-pointer truncate ${
              opMode === "INTAKE"
                ? "bg-slate-900 text-white shadow-xs"
                : "text-slate-600 hover:text-slate-900 hover:bg-white/60"
            }`}
            id="op-tab-intake"
          >
            <span>🚛</span>
            <span className="truncate">New Truck</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setOpMode("TRANSFER");
              setErrorMsg("");
              setSuccessMsg("");
              setAutoCorrectNotice("");
              setTimeout(() => referenceRef.current?.focus(), 50);
            }}
            className={`py-2 px-1.5 text-[11px] font-bold rounded-lg transition-all flex items-center justify-center gap-1.5 cursor-pointer truncate ${
              opMode === "TRANSFER"
                ? "bg-slate-900 text-white shadow-xs"
                : "text-slate-600 hover:text-slate-900 hover:bg-white/60"
            }`}
            id="op-tab-pegadas"
          >
            <span>🔵</span>
            <span className="truncate">Pegadas</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setOpMode("RETURN");
              setErrorMsg("");
              setSuccessMsg("");
              setAutoCorrectNotice("");
              setTimeout(() => referenceRef.current?.focus(), 50);
            }}
            className={`py-2 px-1.5 text-[11px] font-bold rounded-lg transition-all flex items-center justify-center gap-1 cursor-pointer truncate ${
              opMode === "RETURN"
                ? "bg-slate-900 text-white shadow-xs"
                : "text-slate-600 hover:text-slate-900 hover:bg-white/60"
            }`}
            id="op-tab-return"
          >
            <span>↩️</span>
            <span className="truncate">Return S2 =&gt; S1</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setOpMode("RETURN_S3");
              setErrorMsg("");
              setSuccessMsg("");
              setAutoCorrectNotice("");
              setTimeout(() => referenceRef.current?.focus(), 50);
            }}
            className={`py-2 px-1.5 text-[11px] font-bold rounded-lg transition-all flex items-center justify-center gap-1 cursor-pointer truncate ${
              opMode === "RETURN_S3"
                ? "bg-slate-900 text-white shadow-xs"
                : "text-slate-600 hover:text-slate-900 hover:bg-white/60"
            }`}
            id="op-tab-return-s3"
          >
            <span>↩️</span>
            <span className="truncate">Return S3 =&gt; Unwrapped S2</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setOpMode("INCOMPLETA");
              setErrorMsg("");
              setSuccessMsg("");
              setAutoCorrectNotice("");
              setTimeout(() => referenceRef.current?.focus(), 50);
            }}
            className={`py-2 px-1.5 text-[11px] font-bold rounded-lg transition-all flex items-center justify-center gap-1.5 cursor-pointer truncate ${
              opMode === "INCOMPLETA"
                ? "bg-rose-900 text-white shadow-xs"
                : "text-rose-700 hover:text-rose-900 hover:bg-white/60"
            }`}
            id="op-tab-incompleta"
          >
            <span>⚠️</span>
            <span className="truncate">INCOMPLETA</span>
          </button>
        </div>

        {/* Pending Excel Mesh Invoices for Operator Double Verification */}
        {opMode === "INTAKE" && pendingBlindExcelInvoices.length > 0 && (
          <div
            className="p-3.5 bg-indigo-50/90 border border-indigo-200 rounded-xl space-y-2.5 text-xs font-mono"
            id="operator-pending-blind-excel-section"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-indigo-950 font-bold">
                <FileSpreadsheet className="w-4 h-4 text-indigo-600 shrink-0" />
                <span>
                  Pending Mesh Excel Invoices ({pendingBlindExcelInvoices.length})
                </span>
              </div>
              <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded bg-indigo-100 text-indigo-800 border border-indigo-200">
                DOUBLE VERIFICATION
              </span>
            </div>
            <div className="flex flex-wrap gap-2">
              {pendingBlindExcelInvoices.map((inv) => {
                const isSelected = selectedBlindInvoice?.id === inv.id;
                const badgeLabel =
                  inv.status === "needs_review"
                    ? "RECOVERY NEEDED"
                    : inv.status === "recount_requested"
                    ? `RECOUNT #${inv.recountCount || 1}`
                    : inv.status === "operator_scanning"
                    ? "SCANNING"
                    : "PENDING";
                const badgeStyle =
                  inv.status === "needs_review"
                    ? isSelected
                      ? "bg-rose-400 text-slate-950"
                      : "bg-rose-100 text-rose-800"
                    : inv.status === "recount_requested"
                    ? isSelected
                      ? "bg-amber-400 text-slate-950"
                      : "bg-orange-100 text-orange-800"
                    : inv.status === "operator_scanning"
                    ? isSelected
                      ? "bg-sky-300 text-slate-950"
                      : "bg-sky-100 text-sky-800"
                    : isSelected
                    ? "bg-indigo-500 text-white"
                    : "bg-amber-100 text-amber-800";

                return (
                  <button
                    key={inv.id}
                    type="button"
                    onClick={() => {
                      setSelectedBlindInvoiceId(isSelected ? null : inv.id);
                      setErrorMsg("");
                      setSuccessMsg("");
                      setTimeout(() => blindScannerRef.current?.focus(), 60);
                    }}
                    className={`px-3 py-2 rounded-xl border text-left transition-all cursor-pointer flex flex-col gap-0.5 ${
                      isSelected
                        ? "bg-indigo-700 text-white border-indigo-800 shadow-sm"
                        : "bg-white hover:bg-indigo-100/70 text-slate-900 border-indigo-200"
                    }`}
                  >
                    <div className="flex items-center gap-1.5 font-bold text-xs">
                      <span>{inv.invoiceNumber}</span>
                      <span className={`px-1.5 py-0.2 rounded text-[9px] font-bold uppercase ${badgeStyle}`}>
                        {badgeLabel}
                      </span>
                    </div>
                    <div className={`text-[10px] ${isSelected ? "text-indigo-100" : "text-slate-500"}`}>
                      {inv.supplier} &bull; {inv.invoiceDate}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}



        {/* Other Unvalidated Truck Invoices Quick Selector */}
        {opMode === "INTAKE" && !selectedBlindInvoice && otherPendingTruckInvoices.length > 0 && (
          <div className="p-2.5 bg-amber-50/90 border border-amber-200/90 rounded-xl flex flex-wrap items-center justify-between gap-2 text-xs font-mono">
            <div className="flex items-center gap-1.5 text-amber-900 font-bold">
              <Clock className="w-3.5 h-3.5 text-amber-600 shrink-0" />
              <span>Pending Trucks ({otherPendingTruckInvoices.length}):</span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {otherPendingTruckInvoices.map((inv) => (
                <button
                  key={inv.id}
                  type="button"
                  onClick={() => {
                    setInvoiceNumber(inv.invoiceNumber);
                    setTimeout(() => referenceRef.current?.focus(), 50);
                  }}
                  className="px-2 py-0.5 bg-white hover:bg-amber-100 border border-amber-300 rounded text-[11px] font-bold text-amber-900 transition-colors cursor-pointer flex items-center gap-1"
                  title={`Load ${inv.invoiceNumber} (${inv.totalQuantity} PCS) to validate`}
                >
                  <Truck className="w-3 h-3 text-amber-600" />
                  <span>{inv.invoiceNumber}</span>
                  <span className="text-amber-700">({inv.totalQuantity} PCS)</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Quick shortcut to PEGADAS section */}
        {opMode === "TRANSFER" && onNavigateToTab && (
          <div className="flex items-center justify-between p-2.5 bg-teal-50 border border-teal-200/80 rounded-xl text-xs">
            <span className="text-teal-900 font-medium">Looking for your validated Stock 1 → Stock 2 history?</span>
            <button
              type="button"
              onClick={() => onNavigateToTab("pegadas")}
              className="text-xs font-bold text-teal-700 hover:text-teal-900 underline flex items-center gap-1 cursor-pointer"
            >
              <span>View PEGADAS Records</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Notifications */}
        {successMsg && (
          <div className="p-4 bg-emerald-50/90 border border-emerald-200/80 text-emerald-900 text-xs rounded-xl flex items-start gap-3 shadow-2xs">
            <Check className="w-4 h-4 mt-0.5 text-emerald-600 shrink-0" />
            <div className="font-medium">{successMsg}</div>
          </div>
        )}

        {errorMsg && (
          <div className="p-4 bg-rose-50/90 border border-rose-200/80 text-rose-900 text-xs rounded-xl flex items-start gap-3 shadow-2xs">
            <AlertCircle className="w-4 h-4 mt-0.5 text-rose-600 shrink-0" />
            <div className="font-medium">{errorMsg}</div>
          </div>
        )}

        {autoCorrectNotice && (
          <div className="p-3 bg-blue-50 border border-blue-200/80 text-blue-900 text-xs rounded-xl flex items-center gap-2.5 font-mono">
            <Sparkles className="w-4 h-4 text-blue-600 shrink-0" />
            <span className="font-semibold">{autoCorrectNotice}</span>
          </div>
        )}

        {opMode === "INTAKE" && selectedBlindInvoice ? (
          selectedBlindInvoice.status === "needs_review" ? (
            /* SAFE PARTIAL POSTING RECOVERY PANEL */
            <div className="p-5 bg-rose-50 border-2 border-rose-300 rounded-2xl space-y-4 font-mono" id="op-partial-recovery-panel">
              <div className="flex items-start gap-3">
                <AlertTriangle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
                <div className="space-y-1 text-xs text-rose-950">
                  <div className="font-bold uppercase text-rose-800">
                    Partial Stock 1 Posting Interrupted — Safe Recovery Required
                  </div>
                  <p className="font-sans text-rose-900">
                    {selectedBlindInvoice.stockPostingError ||
                      "Stock 1 posting stopped partway through. Already-posted references are protected by atomic locks and will NOT be duplicated."}
                  </p>
                  {selectedBlindInvoice.postedReferenceCodes && selectedBlindInvoice.postedReferenceCodes.length > 0 && (
                    <div className="text-[11px] text-emerald-800 bg-emerald-50 border border-emerald-200 px-2.5 py-1.5 rounded-lg">
                      <strong>Already Posted to Stock 1:</strong>{" "}
                      {selectedBlindInvoice.postedReferenceCodes.join(", ")}
                    </div>
                  )}
                </div>
              </div>
              <button
                type="button"
                disabled={recoveringPartial}
                onClick={handleRecoverPartialPosting}
                id="op-recover-partial-stock1-btn"
                className="w-full py-3 px-5 bg-rose-600 hover:bg-rose-700 text-white rounded-xl text-xs font-bold uppercase tracking-wider flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
              >
                {recoveringPartial ? (
                  <>
                    <RefreshCw className="w-4 h-4 animate-spin" />
                    <span>RECOVERING REMAINING STOCK 1 POSTING...</span>
                  </>
                ) : (
                  <>
                    <ShieldCheck className="w-4 h-4" />
                    <span>RECOVER REMAINING STOCK 1 POSTING (NO DUPLICATES)</span>
                  </>
                )}
              </button>
            </div>
          ) : (
          <div className="space-y-4" id="op-double-verification-workspace">
            {/* LIVE EXPECTED VS SCANNED COMPARISON TABLE (READ-ONLY EXCEL LINES) */}
            <div className="border border-slate-200 rounded-2xl overflow-hidden bg-white shadow-2xs" id="op-expected-vs-scanned-panel">
              <div className="px-4 py-2.5 bg-slate-900 text-white flex flex-wrap items-center justify-between gap-2 text-xs font-mono">
                <span className="font-bold">Expected Mesh Invoice vs Physical Scan</span>
                {liveComparison && (
                  <span
                    className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                      liveComparison.isExactMatch
                        ? "bg-emerald-500/20 text-emerald-300 border border-emerald-400/40"
                        : "bg-amber-500/20 text-amber-200 border border-amber-400/40"
                    }`}
                  >
                    {liveComparison.isExactMatch ? "EXACT MATCH" : `DIFF: ${liveComparison.overallDiscrepancy > 0 ? "+" : ""}${liveComparison.overallDiscrepancy} PCS`}
                  </span>
                )}
              </div>

              {loadingExpectedInvoice ? (
                <div className="p-6 text-center text-xs font-mono text-slate-500 flex items-center justify-center gap-2">
                  <RefreshCw className="w-4 h-4 animate-spin text-indigo-600" />
                  <span>Loading expected Mesh references...</span>
                </div>
              ) : expectedLoadError ? (
                <div className="p-4 bg-rose-50 text-rose-800 text-xs font-mono">
                  {expectedLoadError}
                </div>
              ) : liveComparison ? (
                <>
                  {/* Live Totals Strip */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 p-3 bg-slate-50 border-b border-slate-200 font-mono text-xs">
                    <div className="bg-white p-2 rounded-lg border border-slate-200">
                      <div className="text-[9px] uppercase text-slate-500 font-bold">Total Expected</div>
                      <div className="text-sm font-extrabold text-slate-900">
                        {liveComparison.totalExpectedQty.toLocaleString()} PCS
                      </div>
                    </div>
                    <div className="bg-white p-2 rounded-lg border border-indigo-200">
                      <div className="text-[9px] uppercase text-indigo-600 font-bold">Total Scanned</div>
                      <div className="text-sm font-extrabold text-indigo-800">
                        {liveComparison.totalVerifiedQty.toLocaleString()} PCS
                      </div>
                    </div>
                    <div className="bg-white p-2 rounded-lg border border-slate-200">
                      <div className="text-[9px] uppercase text-slate-500 font-bold">Remaining</div>
                      <div className="text-sm font-extrabold text-amber-700">
                        {liveComparison.totalRemainingQty.toLocaleString()} PCS
                      </div>
                    </div>
                    <div className="bg-white p-2 rounded-lg border border-slate-200">
                      <div className="text-[9px] uppercase text-slate-500 font-bold">Difference</div>
                      <div
                        className={`text-sm font-extrabold ${
                          liveComparison.overallDiscrepancy === 0
                            ? "text-emerald-700"
                            : "text-rose-700"
                        }`}
                      >
                        {liveComparison.overallDiscrepancy > 0 ? "+" : ""}
                        {liveComparison.overallDiscrepancy.toLocaleString()} PCS
                      </div>
                    </div>
                  </div>

                  {/* Per-Reference Live Table */}
                  <div className="overflow-x-auto max-h-64 overflow-y-auto">
                    <table className="w-full text-left text-xs font-mono">
                      <thead className="bg-slate-50 border-b border-slate-200 text-[10px] text-slate-500 uppercase sticky top-0">
                        <tr>
                          <th className="py-2 px-3">Reference</th>
                          <th className="py-2 px-2 text-right">Expected</th>
                          <th className="py-2 px-2 text-right">Scanned</th>
                          <th className="py-2 px-2 text-right">Rem.</th>
                          <th className="py-2 px-2 text-right">Diff</th>
                          <th className="py-2 px-3 text-center">Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {liveComparison.rows.map((row) => (
                          <tr
                            key={row.reference}
                            className={
                              row.status === "match"
                                ? "bg-emerald-50/40"
                                : row.status === "unexpected"
                                ? "bg-purple-50/50"
                                : row.status === "excess"
                                ? "bg-orange-50/40"
                                : row.status === "insufficient"
                                ? "bg-amber-50/40"
                                : "bg-white"
                            }
                          >
                            <td className="py-2 px-3">
                              <div className="font-bold text-slate-900">{row.reference}</div>
                              {row.description && (
                                <div className="text-[10px] text-slate-500 font-sans truncate max-w-[180px]" title={row.description}>
                                  {row.description}
                                </div>
                              )}
                            </td>
                            <td className="py-2 px-2 text-right font-bold text-slate-800">
                              {row.expectedQty.toLocaleString()}
                            </td>
                            <td className="py-2 px-2 text-right font-bold text-indigo-700">
                              {row.verifiedQty.toLocaleString()}
                            </td>
                            <td className="py-2 px-2 text-right text-slate-600">
                              {row.remainingQty.toLocaleString()}
                            </td>
                            <td
                              className={`py-2 px-2 text-right font-extrabold ${
                                row.difference === 0 ? "text-emerald-700" : "text-rose-700"
                              }`}
                            >
                              {row.difference > 0 ? "+" : ""}
                              {row.difference.toLocaleString()}
                            </td>
                            <td className="py-2 px-3 text-center">
                              {row.status === "match" ? (
                                <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[9px] font-bold">
                                  MATCH
                                </span>
                              ) : row.status === "missing" ? (
                                <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[9px] font-bold">
                                  NOT SCANNED
                                </span>
                              ) : row.status === "insufficient" ? (
                                <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 text-[9px] font-bold">
                                  INSUFFICIENT
                                </span>
                              ) : row.status === "excess" ? (
                                <span className="px-1.5 py-0.5 rounded bg-orange-100 text-orange-900 text-[9px] font-bold">
                                  EXCESS
                                </span>
                              ) : (
                                <span className="px-1.5 py-0.5 rounded bg-purple-100 text-purple-800 text-[9px] font-bold">
                                  UNEXPECTED
                                </span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              ) : null}
            </div>

            {/* DEDICATED PHYSICAL BARCODE CAPTURE PANEL (2-Step Auto-Focus: Reference -> Quantity) */}
            <div
              className="p-5 bg-slate-50 border-2 border-indigo-200 rounded-2xl space-y-4"
              id="op-blind-scan-only-panel"
              onClick={(e) => {
                const target = e.target as HTMLElement;
                if (target.closest("button") || target.closest("input")) return;
                if (pendingBlindRef) {
                  blindQtyInputRef.current?.focus();
                } else {
                  blindScannerRef.current?.focus();
                }
              }}
            >
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                <div className="flex items-center gap-2.5">
                  <div className="p-2.5 bg-indigo-600 text-white rounded-xl shadow-xs">
                    <Barcode className="w-5 h-5" />
                  </div>
                  <div>
                    <div className="text-xs font-bold uppercase tracking-wider text-slate-900 font-mono">
                      Physical Barcode Scanner
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  {pendingBlindRef && (
                    <button
                      type="button"
                      onClick={() => {
                        setPendingBlindRef(null);
                        blindKeystrokeBufferRef.current = [];
                        setErrorMsg("");
                        setTimeout(() => blindScannerRef.current?.focus(), 20);
                      }}
                      className="px-3 py-2 bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 rounded-xl text-xs font-bold font-mono cursor-pointer shrink-0"
                    >
                      Reset Ref
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setIsBlindCameraOpen((v) => !v)}
                    id="op-blind-camera-toggle-btn"
                    className={`px-3.5 py-2 rounded-xl text-xs font-bold font-mono flex items-center gap-1.5 border transition-all cursor-pointer shrink-0 ${
                      isBlindCameraOpen
                        ? "bg-rose-600 hover:bg-rose-700 text-white border-rose-700"
                        : "bg-white hover:bg-indigo-50 text-indigo-700 border-indigo-200"
                    }`}
                  >
                    <Camera className="w-4 h-4" />
                    <span>{isBlindCameraOpen ? "Stop Camera" : "Camera Scanner"}</span>
                  </button>
                </div>
              </div>

              {/* 2-Field Hands-Free Auto-Focus Scanner Bar: Reference -> Quantity */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {/* INPUT 1: REFERENCE BARCODE */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor="op-blind-scan-only-input"
                      className="text-[11px] font-bold uppercase tracking-wider font-mono text-slate-700 flex items-center gap-1.5"
                    >
                      <span
                        className={`inline-flex items-center justify-center w-4 h-4 rounded-full text-[10px] font-extrabold ${
                          pendingBlindRef
                            ? "bg-emerald-600 text-white"
                            : "bg-indigo-600 text-white"
                        }`}
                      >
                        1
                      </span>
                      <span>Reference Barcode</span>
                    </label>
                    <span
                      className={`text-[10px] font-mono font-bold uppercase px-2 py-0.5 rounded ${
                        pendingBlindRef
                          ? "bg-emerald-100 text-emerald-800"
                          : blindScannerFocused
                          ? "bg-indigo-100 text-indigo-800"
                          : "bg-slate-200 text-slate-600"
                      }`}
                    >
                      {pendingBlindRef ? "SCANNED ✓" : blindScannerFocused ? "SCAN REF NOW" : "CLICK TO SCAN"}
                    </span>
                  </div>

                  <div className="relative">
                    <Barcode
                      className={`w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 ${
                        pendingBlindRef ? "text-emerald-600" : "text-indigo-500"
                      }`}
                    />
                    <input
                      ref={blindScannerRef}
                      type="text"
                      value={pendingBlindRef ? pendingBlindRef.code : ""}
                      onChange={() => {}}
                      onKeyDown={handleBlindScannerKeyDown}
                      onPaste={(e) => {
                        e.preventDefault();
                        setErrorMsg("Clipboard paste is disabled. Please use the physical barcode scanner.");
                        playErrorBeep();
                      }}
                      onDrop={(e) => e.preventDefault()}
                      onFocus={() => {
                        setBlindScannerFocused(true);
                        blindKeystrokeBufferRef.current = [];
                      }}
                      onBlur={() => setBlindScannerFocused(false)}
                      placeholder="Scan Reference barcode..."
                      id="op-blind-scan-only-input"
                      autoComplete="off"
                      inputMode="none"
                      className={`w-full pl-10 pr-9 py-3.5 rounded-xl text-sm font-mono font-extrabold tracking-wide transition-all focus:outline-none cursor-text ${
                        pendingBlindRef
                          ? "bg-emerald-50 border-2 border-emerald-500 text-emerald-950"
                          : blindScannerFocused
                          ? "bg-white border-2 border-indigo-600 ring-4 ring-indigo-500/15 text-slate-900"
                          : "bg-white border-2 border-dashed border-indigo-300 text-slate-700"
                      }`}
                    />
                    {pendingBlindRef && (
                      <button
                        type="button"
                        onClick={() => {
                          setPendingBlindRef(null);
                          blindKeystrokeBufferRef.current = [];
                          setErrorMsg("");
                          setTimeout(() => blindScannerRef.current?.focus(), 20);
                        }}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-emerald-700 hover:text-rose-600 hover:bg-white rounded-md cursor-pointer"
                        title="Clear scanned reference"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                  {pendingBlindRef && (
                    <div className="text-[11px] font-sans text-emerald-800 truncate px-1">
                      {pendingBlindRef.description}
                    </div>
                  )}
                </div>

                {/* INPUT 2: QUANTITY BARCODE (Auto-focused immediately after Reference scan) */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor="op-blind-qty-input"
                      className="text-[11px] font-bold uppercase tracking-wider font-mono text-slate-700 flex items-center gap-1.5"
                    >
                      <span
                        className={`inline-flex items-center justify-center w-4 h-4 rounded-full text-[10px] font-extrabold ${
                          pendingBlindRef
                            ? "bg-blue-600 text-white"
                            : "bg-slate-300 text-slate-600"
                        }`}
                      >
                        2
                      </span>
                      <span>Quantity Barcode</span>
                    </label>
                    <span
                      className={`text-[10px] font-mono font-bold uppercase px-2 py-0.5 rounded ${
                        pendingBlindRef && blindQtyFocused
                          ? "bg-blue-600 text-white animate-pulse"
                          : pendingBlindRef
                          ? "bg-blue-100 text-blue-800"
                          : "bg-slate-200 text-slate-500"
                      }`}
                    >
                      {pendingBlindRef
                        ? blindQtyFocused
                          ? "SCAN QTY NOW"
                          : "READY FOR QTY"
                        : "AUTO-NEXT"}
                    </span>
                  </div>

                  <div className="relative">
                    <Scan
                      className={`w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 ${
                        pendingBlindRef ? "text-blue-600" : "text-slate-400"
                      }`}
                    />
                    <input
                      ref={blindQtyInputRef}
                      type="text"
                      value=""
                      onChange={() => {}}
                      onKeyDown={handleBlindScannerKeyDown}
                      onPaste={(e) => {
                        e.preventDefault();
                        setErrorMsg("Clipboard paste is disabled. Please use the physical barcode scanner.");
                        playErrorBeep();
                      }}
                      onDrop={(e) => e.preventDefault()}
                      onFocus={() => {
                        setBlindQtyFocused(true);
                        blindKeystrokeBufferRef.current = [];
                      }}
                      onBlur={() => setBlindQtyFocused(false)}
                      placeholder={
                        pendingBlindRef
                          ? `Scan Quantity barcode for ${pendingBlindRef.code}...`
                          : "Waiting for Reference scan..."
                      }
                      id="op-blind-qty-input"
                      autoComplete="off"
                      inputMode="none"
                      className={`w-full pl-10 pr-4 py-3.5 rounded-xl text-sm font-mono font-extrabold tracking-wide transition-all focus:outline-none cursor-text ${
                        pendingBlindRef && blindQtyFocused
                          ? "bg-blue-50/40 border-2 border-blue-600 ring-4 ring-blue-500/20 text-slate-900"
                          : pendingBlindRef
                          ? "bg-white border-2 border-blue-400 text-slate-900"
                          : "bg-slate-100/80 border-2 border-dashed border-slate-300 text-slate-500"
                      }`}
                    />
                  </div>
                </div>
              </div>

              {/* Optional Camera Barcode Scanner Viewport */}
              {isBlindCameraOpen && (
                <div className="p-3 bg-slate-900 rounded-xl border border-slate-700 space-y-2">
                  <div className="text-[11px] font-mono text-slate-300 flex items-center justify-between">
                    <span>Camera Barcode Scanner Active</span>
                    <span className="text-emerald-400">Point at box label</span>
                  </div>
                  <div id="op-blind-camera-reader" className="w-full max-w-md mx-auto overflow-hidden rounded-lg" />
                </div>
              )}

              {blindCameraError && (
                <div className="p-2.5 bg-rose-50 border border-rose-200 rounded-lg text-xs text-rose-800 font-mono">
                  {blindCameraError}
                </div>
              )}

              {/* Recent Flagged / Blocked Scans */}
              {flaggedScanNotices.length > 0 && (
                <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl space-y-1 text-[11px] font-mono text-rose-900">
                  <div className="flex items-center justify-between font-bold text-rose-800 uppercase text-[10px]">
                    <span>Blocked / Flagged Scans ({flaggedScanNotices.length})</span>
                    <button
                      type="button"
                      onClick={() => setFlaggedScanNotices([])}
                      className="text-rose-600 hover:underline cursor-pointer"
                    >
                      Clear
                    </button>
                  </div>
                  {flaggedScanNotices.map((flg) => (
                    <div key={flg.id} className="text-[10px]">
                      <strong>[{flg.raw}]</strong> {flg.message}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
          )
        ) : (
        <form onSubmit={handleFormSubmit} className="space-y-5">
          
          {/* INVOICE NUMBER: Required for Legacy INTAKE, Optional for INCOMPLETA */}
          {(opMode === "INTAKE" || opMode === "INCOMPLETA") && (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider flex items-center gap-1.5">
                  <span>Invoice Number</span>
                  {opMode === "INCOMPLETA" ? (
                    <span className="text-[10px] font-normal text-slate-500 lowercase font-sans">(optional)</span>
                  ) : (
                    <span className="text-[10px] font-bold text-rose-500">*</span>
                  )}
                </label>
                {opMode === "INTAKE" && activePendingInvoice && (
                  <span className="text-[10px] font-mono font-bold text-amber-700 bg-amber-50 px-2 py-0.5 rounded border border-amber-200 flex items-center gap-1">
                    <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse"></span>
                    ACTIVE ({activePendingInvoice.totalBoxes} boxes / {activePendingInvoice.totalQuantity} PCS)
                  </span>
                )}
              </div>
              <div className="relative">
                <FileText className={`w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 ${
                  opMode === "INTAKE" && duplicateInvoiceConflict.isDuplicate ? "text-rose-500" : "text-slate-400"
                }`} />
                <input
                  ref={invoiceRef}
                  type="text"
                  required={opMode === "INTAKE"}
                  placeholder={opMode === "INCOMPLETA" ? "Invoice number (optional)..." : "Invoice number..."}
                  value={invoiceNumber}
                  onChange={(e) => {
                    setInvoiceNumber(e.target.value);
                    setErrorMsg("");
                  }}
                  onKeyDown={handleInvoiceKeyDown}
                  className={`w-full pl-10 pr-4 py-2.5 rounded-xl text-xs font-mono uppercase focus:outline-none transition-all font-bold ${
                    opMode === "INTAKE" && duplicateInvoiceConflict.isDuplicate
                      ? "bg-rose-50 border-2 border-rose-400 text-rose-900 focus:border-rose-500 focus:ring-2 focus:ring-rose-500/20"
                      : "bg-slate-50 focus:bg-white border border-slate-200 focus:border-blue-600 focus:ring-2 focus:ring-blue-500/10 text-slate-900"
                  }`}
                  id="op-invoice-field"
                  autoComplete="off"
                />
              </div>

              {/* DUPLICATE INVOICE BLOCK BANNER */}
              {opMode === "INTAKE" && duplicateInvoiceConflict.isDuplicate && (
                <div
                  id="op-duplicate-invoice-warning"
                  className="p-3 bg-rose-50 border border-rose-300 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-xs"
                >
                  <div className="flex items-start gap-2 text-rose-800">
                    <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                    <div>
                      <div className="font-extrabold uppercase tracking-wider text-[11px] text-rose-700 font-mono">
                        Duplicate Invoice Blocked
                      </div>
                      <p className="text-[11px] text-rose-800 mt-0.5 leading-snug">
                        {duplicateInvoiceConflict.reason}
                      </p>
                    </div>
                  </div>
                  {duplicateInvoiceConflict.isPendingExcelVerification && duplicateInvoiceConflict.existingId && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedBlindInvoiceId(duplicateInvoiceConflict.existingId || null);
                        setErrorMsg("");
                      }}
                      className="px-3 py-1.5 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-[11px] font-bold uppercase tracking-wider shrink-0 cursor-pointer transition-colors"
                    >
                      Open Pending Verification
                    </button>
                  )}
                </div>
              )}

              {/* OPERATOR VALIDATE TRUCK INVOICE BUTTON */}
              {opMode === "INTAKE" && activePendingInvoice && activePendingInvoice.items.length > 0 && (
                <div className="p-3 bg-emerald-50/90 border border-emerald-200 rounded-xl flex items-center justify-between gap-3 shadow-2xs">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-slate-900 font-mono truncate">
                        Truck {activePendingInvoice.invoiceNumber}
                      </div>
                      <div className="text-[11px] text-slate-500 font-mono truncate">
                        {activePendingInvoice.totalBoxes} boxes • <strong className="text-slate-800">{activePendingInvoice.totalQuantity.toLocaleString()} PCS</strong>
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={handleApproveCurrentInvoice}
                    disabled={approvingInvoice || cancellingInvoice}
                    className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 active:scale-95 text-white font-bold text-xs uppercase tracking-wider rounded-xl shadow-xs transition-all cursor-pointer flex items-center gap-1.5 shrink-0 disabled:opacity-50 font-mono"
                    id="op-quick-validate-truck-btn"
                  >
                    {approvingInvoice ? (
                      <>
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                        <span>Validating...</span>
                      </>
                    ) : (
                      <>
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>Validate Truck ({activePendingInvoice.totalQuantity.toLocaleString()} PCS)</span>
                      </>
                    )}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* 2. CHOOSE DESTINATION STOCK (LEGACY INTAKE MODE ONLY) */}
          {opMode === "INTAKE" && (
            <div className="space-y-1.5">
              <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider font-mono">
                Destination Stock
              </label>

              <div className="grid grid-cols-3 gap-2 sm:gap-3">
                <button
                  type="button"
                  onClick={() => {
                    setDestinationStock("Stock 1");
                    setErrorMsg("");
                  }}
                  className={`py-2.5 px-3 rounded-xl border text-center font-mono font-bold text-xs tracking-wider transition-all cursor-pointer ${
                    destinationStock === "Stock 1"
                      ? "bg-blue-50 text-blue-600 border-blue-300 ring-2 ring-blue-500/20 shadow-xs"
                      : "bg-white hover:bg-slate-50 text-slate-600 border-slate-200"
                  }`}
                  id="op-destination-stock-1"
                >
                  STOCK 1
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setDestinationStock("Stock 2");
                    setErrorMsg("");
                  }}
                  className={`py-2.5 px-3 rounded-xl border text-center font-mono font-bold text-xs tracking-wider transition-all cursor-pointer ${
                    destinationStock === "Stock 2"
                      ? "bg-indigo-50 text-indigo-600 border-indigo-300 ring-2 ring-indigo-500/20 shadow-xs"
                      : "bg-white hover:bg-slate-50 text-slate-600 border-slate-200"
                  }`}
                  id="op-destination-stock-2"
                >
                  STOCK 2
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setDestinationStock("Stock 3");
                    setErrorMsg("");
                  }}
                  className={`py-2.5 px-3 rounded-xl border text-center font-mono font-bold text-xs tracking-wider transition-all cursor-pointer ${
                    destinationStock === "Stock 3"
                      ? "bg-emerald-50 text-emerald-600 border-emerald-300 ring-2 ring-emerald-500/20 shadow-xs"
                      : "bg-white hover:bg-slate-50 text-slate-600 border-slate-200"
                  }`}
                  id="op-destination-stock-3"
                >
                  STOCK 3
                </button>
              </div>
            </div>
          )}

          {/* REFERENCE SELECTION & BARCODE SCANNING */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider flex items-center gap-1.5 font-mono">
                <Barcode className="w-3.5 h-3.5 text-blue-600" />
                <span>Reference</span>
              </label>
            </div>

            {/* Searchable Reference Select Dropdown */}
            <div className="space-y-1">
              <CustomReferenceSelect
                references={references}
                value={referenceCode}
                onChange={handleSelectReference}
                placeholder="Search reference..."
                showStockBadges={true}
                size="md"
              />
            </div>

            {/* Direct Barcode Scanner Input */}
            <div className="relative pt-1">
              <Barcode className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 mt-0.5" />
              <input
                ref={referenceRef}
                type="text"
                placeholder={opMode === "RETURN_S3" ? "Scan QR code / barcode or enter code..." : "Scan barcode or enter code..."}
                value={referenceCode}
                onChange={handleReferenceChange}
                onKeyDown={handleReferenceKeyDown}
                className="w-full pl-10 pr-4 py-2.5 bg-slate-50 focus:bg-white border border-slate-200 focus:border-blue-600 focus:ring-2 focus:ring-blue-500/10 rounded-xl text-xs font-mono font-bold uppercase tracking-wider focus:outline-none transition-all text-slate-900 shadow-2xs"
                id="op-reference-field"
                autoComplete="off"
              />
            </div>
            
            {/* Live Master Data visual confirmation feedback */}
            {matchedReference ? (
              <div className="p-3 bg-emerald-50/90 border border-emerald-200/80 rounded-xl text-xs font-mono text-emerald-900 flex justify-between items-center shadow-2xs">
                <div className="flex items-center gap-2">
                  <Check className="w-3.5 h-3.5 text-emerald-600" />
                  <span className="font-bold">{matchedReference.code}</span>
                  <span className="text-slate-500 font-sans truncate max-w-[180px]">({matchedReference.description})</span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {((matchedReference.stock1 || 0) + (matchedReference.stock2 || 0)) < 100 && (
                    <span className="px-2 py-0.5 bg-rose-100 border border-rose-300 text-rose-700 rounded-md text-[9px] font-bold uppercase tracking-wider flex items-center gap-1">
                      <AlertTriangle className="w-2.5 h-2.5 shrink-0" />
                      LOW ({(matchedReference.stock1 || 0) + (matchedReference.stock2 || 0)} PCS)
                    </span>
                  )}
                  <span className="px-2 py-0.5 bg-slate-200/80 rounded-md text-[9px] font-bold uppercase tracking-wider text-slate-800">
                    S1: {matchedReference.stock1 || 0} pcs
                  </span>
                  {opMode === "RETURN" && (
                    <span className="px-2 py-0.5 bg-amber-100 border border-amber-300 rounded-md text-[9px] font-bold uppercase tracking-wider text-amber-900">
                      S2: {matchedReference.stock2 || 0} pcs
                    </span>
                  )}
                  {opMode === "RETURN_S3" && (
                    <>
                      <span className="px-2 py-0.5 bg-indigo-100 border border-indigo-300 rounded-md text-[9px] font-bold uppercase tracking-wider text-indigo-900">
                        S3: {matchedReference.stock3 || 0} pcs
                      </span>
                      <span className="px-2 py-0.5 bg-purple-100 border border-purple-300 rounded-md text-[9px] font-bold uppercase tracking-wider text-purple-900">
                        Unwrapped S2: {matchedReference.stock2Disassembly || 0} pcs
                      </span>
                    </>
                  )}
                  <span className="px-2 py-0.5 bg-emerald-200/60 rounded-md text-[9px] font-bold uppercase tracking-wider text-emerald-900">
                    {matchedReference.materialType}
                  </span>
                </div>
              </div>
            ) : referenceCode ? (
              <div className="p-2.5 bg-amber-50 border border-amber-200/80 rounded-xl text-xs font-mono text-amber-900 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 truncate">
                  <AlertCircle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                  <span className="truncate">Scanned: <strong className="font-bold">{referenceCode}</strong></span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {referenceCode.length > 1 && (
                    <button
                      type="button"
                      onClick={() => {
                        const stripped = referenceCode.slice(1).toUpperCase();
                        setReferenceCode(stripped);
                        setErrorMsg("");
                        playScanBeep();
                      }}
                      className="px-2.5 py-1 bg-amber-200/90 hover:bg-amber-300 border border-amber-300 text-amber-950 rounded-lg text-[10px] font-bold uppercase transition-colors flex items-center gap-1 cursor-pointer select-none"
                      title="Remove prefix"
                    >
                      <Eraser className="w-3 h-3" />
                      <span>Remove ({referenceCode.slice(0, 1)})</span>
                    </button>
                  )}
                </div>
              </div>
            ) : null}
          </div>

          {/* QUANTITY FIELDS */}
          {opMode === "TRANSFER" ? (
            <div className="space-y-1.5">
              <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider flex items-center justify-between gap-2">
                <span>Quantity (PCS)</span>
                <span className="flex items-center gap-1.5">
                  {activeMaxBoxQty !== null && (
                    <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 text-[10px] font-mono font-bold">
                      MAX {activeMaxBoxQty} PCS / BOX
                    </span>
                  )}
                  <span className="text-[10px] text-amber-600 font-semibold font-mono">Stock 1 ➔ Stock 2</span>
                </span>
              </label>
              <input
                ref={quantityRef}
                type="number"
                required
                min="1"
                max={currentUser.role === "operator" && activeMaxBoxQty !== null ? activeMaxBoxQty : undefined}
                placeholder={activeMaxBoxQty !== null ? `Quantity (max ${activeMaxBoxQty} PCS/box)...` : "Quantity..."}
                value={quantity}
                onChange={handleQuantityChange}
                onKeyDown={handleQuantityKeyDown}
                className="w-full px-4 py-2.5 bg-amber-50/40 focus:bg-white border border-amber-200 focus:border-amber-500 focus:ring-2 focus:ring-amber-500/10 rounded-xl text-xs font-mono font-bold text-slate-900 focus:outline-none transition-all"
                id="op-quantity-field"
                autoComplete="off"
              />
            </div>
          ) : opMode === "RETURN" ? (
            <div className="space-y-1.5">
              <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider flex items-center justify-between gap-2">
                <span>Quantity (PCS)</span>
                <span className="flex items-center gap-1.5">
                  {activeMaxBoxQty !== null && (
                    <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 text-[10px] font-mono font-bold">
                      MAX {activeMaxBoxQty} PCS / BOX
                    </span>
                  )}
                  <span className="text-[10px] text-amber-600 font-semibold font-mono">Stock 2 ➔ Stock 1</span>
                </span>
              </label>
              <input
                ref={quantityRef}
                type="number"
                required
                min="1"
                max={currentUser.role === "operator" && activeMaxBoxQty !== null ? activeMaxBoxQty : undefined}
                placeholder={activeMaxBoxQty !== null ? `Quantity (max ${activeMaxBoxQty} PCS/box)...` : "Quantity..."}
                value={quantity}
                onChange={handleQuantityChange}
                onKeyDown={handleQuantityKeyDown}
                className="w-full px-4 py-2.5 bg-amber-50/40 focus:bg-white border border-amber-200 focus:border-amber-500 focus:ring-2 focus:ring-amber-500/10 rounded-xl text-xs font-mono font-bold text-slate-900 focus:outline-none transition-all"
                id="op-quantity-field"
                autoComplete="off"
              />
            </div>
          ) : opMode === "RETURN_S3" ? (
            <div className="space-y-1.5">
              <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider flex items-center justify-between gap-2">
                <span>Quantity (PCS)</span>
                <span className="flex items-center gap-1.5">
                  {activeMaxBoxQty !== null && (
                    <span className="px-2 py-0.5 rounded bg-indigo-100 text-indigo-800 border border-indigo-300 text-[10px] font-mono font-bold">
                      MAX {activeMaxBoxQty} PCS / BOX
                    </span>
                  )}
                  <span className="text-[10px] text-indigo-600 font-semibold font-mono">Stock 3 ➔ Unwrapped S2</span>
                </span>
              </label>
              <input
                ref={quantityRef}
                type="number"
                required
                min="1"
                max={currentUser.role === "operator" && activeMaxBoxQty !== null ? activeMaxBoxQty : undefined}
                placeholder={activeMaxBoxQty !== null ? `Quantity (max ${activeMaxBoxQty} PCS/box)...` : "Quantity..."}
                value={quantity}
                onChange={handleQuantityChange}
                onKeyDown={handleQuantityKeyDown}
                className="w-full px-4 py-2.5 bg-indigo-50/40 focus:bg-white border border-indigo-200 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/10 rounded-xl text-xs font-mono font-bold text-slate-900 focus:outline-none transition-all"
                id="op-quantity-field"
                autoComplete="off"
              />
            </div>
          ) : opMode === "INCOMPLETA" ? (
            <div className="space-y-1.5">
              <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider flex items-center justify-between gap-2">
                <span>Quantity (PCS)</span>
                <span className="flex items-center gap-1.5">
                  {activeMaxBoxQty !== null && (
                    <span className="px-2 py-0.5 rounded bg-rose-100 text-rose-800 border border-rose-300 text-[10px] font-mono font-bold">
                      MAX {activeMaxBoxQty} PCS / BOX
                    </span>
                  )}
                  <span className="text-[10px] text-rose-600 font-bold font-mono">Deduct from Stock 1</span>
                </span>
              </label>
              <input
                ref={quantityRef}
                type="number"
                required
                min="1"
                max={currentUser.role === "operator" && activeMaxBoxQty !== null ? activeMaxBoxQty : undefined}
                placeholder={activeMaxBoxQty !== null ? `Quantity to remove (max ${activeMaxBoxQty})...` : "Quantity to remove..."}
                value={quantity}
                onChange={handleQuantityChange}
                onKeyDown={handleQuantityKeyDown}
                className="w-full px-4 py-2.5 bg-rose-50/40 focus:bg-white border border-rose-200 focus:border-rose-500 focus:ring-2 focus:ring-rose-500/10 rounded-xl text-xs font-mono font-bold text-slate-900 focus:outline-none transition-all"
                id="op-quantity-field"
                autoComplete="off"
              />
            </div>
          ) : (
            <div className="space-y-1.5">
              <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider flex items-center justify-between gap-2">
                <span>Quantity (PCS)</span>
                {activeMaxBoxQty !== null && (
                  <span className="px-2 py-0.5 rounded bg-blue-100 text-blue-800 border border-blue-300 text-[10px] font-mono font-bold">
                    MAX {activeMaxBoxQty} PCS / BOX
                  </span>
                )}
              </label>
              <input
                ref={quantityRef}
                type="number"
                required
                min="1"
                max={currentUser.role === "operator" && activeMaxBoxQty !== null ? activeMaxBoxQty : undefined}
                placeholder={activeMaxBoxQty !== null ? `Quantity (max ${activeMaxBoxQty} PCS/box)...` : "Quantity..."}
                value={quantity}
                onChange={handleQuantityChange}
                onKeyDown={handleQuantityKeyDown}
                className="w-full px-4 py-2.5 bg-slate-50 focus:bg-white border border-slate-200 focus:border-blue-600 focus:ring-2 focus:ring-blue-500/10 rounded-xl text-xs font-mono font-bold text-slate-900 focus:outline-none transition-all"
                id="op-quantity-field"
                autoComplete="off"
              />
            </div>
          )}

          {/* Form Actions */}
          <div className="pt-2 flex flex-wrap sm:flex-nowrap gap-3">
            <button
              type="button"
              onClick={handleClearInputs}
              title="Reset fields (ESC)"
              className="px-4 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs uppercase tracking-wider rounded-xl transition-all cursor-pointer flex items-center justify-center gap-1.5 border border-slate-200/80"
            >
              <RotateCcw className="w-4 h-4 text-slate-500" />
              <span>Reset</span>
            </button>
            <button
              type="button"
              onClick={handleResetAll}
              title="Clear all"
              className="px-3.5 py-2.5 bg-slate-100 hover:bg-rose-50 hover:text-rose-700 text-slate-600 font-bold text-xs uppercase tracking-wider rounded-xl transition-all cursor-pointer flex items-center justify-center gap-1.5 border border-slate-200/80"
            >
              <Eraser className="w-4 h-4 text-slate-400 group-hover:text-rose-600" />
              <span>Clear</span>
            </button>
            <button
              type="submit"
              disabled={submitting || (opMode === "INTAKE" && duplicateInvoiceConflict.isDuplicate)}
              className={`flex-1 py-2.5 px-6 font-bold text-xs uppercase tracking-wider rounded-xl shadow-xs transition-all cursor-pointer flex items-center justify-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed text-white ${
                opMode === "TRANSFER"
                  ? "bg-blue-600 hover:bg-blue-700"
                  : opMode === "RETURN"
                  ? "bg-amber-600 hover:bg-amber-700"
                  : opMode === "RETURN_S3"
                  ? "bg-indigo-600 hover:bg-indigo-700"
                  : opMode === "INCOMPLETA"
                  ? "bg-rose-600 hover:bg-rose-700"
                  : "bg-blue-600 hover:bg-blue-700"
              }`}
              id="op-submit-trigger"
            >
              {submitting ? (
                <>
                  <RefreshCw className="w-4 h-4 animate-spin" />
                  PROCESSING...
                </>
              ) : (
                <>
                  <Check className="w-4 h-4" />
                  {opMode === "INTAKE" 
                    ? "ADD BOX" 
                    : opMode === "TRANSFER" 
                    ? "ADD TO BATCH" 
                    : opMode === "RETURN" 
                    ? "CONFIRM RETURN (S2 => S1)" 
                    : opMode === "RETURN_S3"
                    ? "CONFIRM RETURN (S3 => UNWRAPPED S2)"
                    : "CONFIRM"}
                </>
              )}
            </button>
          </div>
        </form>
        )}

        {/* ---------------------------------------------------- */}
        {/* SCANNED RECORDS SECTION FOR PEGADAS (TRANSFER S1 -> S2, NO INVOICE) */}
        {/* ---------------------------------------------------- */}
        {opMode === "TRANSFER" && (
          <div className="pt-6 border-t border-slate-200/80 space-y-4" id="operator-pegadas-records-section">
            
            {/* Header with Summary & Edit Toggle */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 bg-slate-50/80 p-3.5 rounded-xl border border-slate-200/80">
              <div className="flex items-center gap-2.5">
                <div className="p-2 bg-blue-100 text-blue-700 rounded-lg shrink-0">
                  <BoxIcon className="w-4 h-4" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h4 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                      SCANNED RECORDS:
                    </h4>
                  </div>
                  <p className="text-[11px] text-slate-500 font-mono mt-0.5">
                    {pegadasBatch.length > 0 
                      ? `${pegadasBatch.length} Items • ${totalPegadasQty} PCS` 
                      : "0 Records"}
                  </p>
                </div>
              </div>

              {pegadasBatch.length > 0 && (
                <div className="flex items-center gap-2 self-start sm:self-auto">
                  <button
                    type="button"
                    onClick={() => setIsPegadasEditMode(!isPegadasEditMode)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold font-mono flex items-center gap-1.5 transition-colors cursor-pointer border ${
                      isPegadasEditMode
                        ? "bg-blue-600 text-white border-blue-600 shadow-xs"
                        : "bg-white text-slate-700 hover:bg-slate-100 border-slate-200"
                    }`}
                  >
                    <Edit3 className="w-3.5 h-3.5" />
                    <span>{isPegadasEditMode ? "DONE" : "EDIT"}</span>
                  </button>
                </div>
              )}
            </div>

            {/* Scanned Records List / Table */}
            {pegadasBatch.length > 0 ? (
              <div className="divide-y divide-slate-100 text-xs font-mono max-h-72 overflow-y-auto bg-white rounded-xl border border-slate-200/80 p-2 shadow-2xs">
                {pegadasBatch.map((item, idx) => {
                  const isEditingThis = editingPegadasItemId === item.id;
                  const currentRefData = references.find(r => r.code === item.reference);

                  return (
                    <div key={item.id} className="py-2.5 px-3 hover:bg-slate-50 rounded-lg transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      
                      {/* Record Reference & Info */}
                      <div className="flex items-center gap-3 min-w-0 flex-1">
                        <span className="w-6 h-6 rounded-md bg-slate-100 text-[10px] flex items-center justify-center text-slate-700 font-bold shrink-0">
                          #{idx + 1}
                        </span>

                        {isEditingThis ? (
                          <div className="flex items-center gap-2 flex-1">
                            <input
                              type="text"
                              value={editPegadasRef}
                              onChange={(e) => setEditPegadasRef(e.target.value.toUpperCase())}
                              placeholder="REF CODE"
                              className="px-2.5 py-1 bg-white border border-blue-400 rounded-md text-xs font-bold text-slate-900 uppercase w-32 focus:outline-none"
                            />
                            <input
                              type="number"
                              value={editPegadasQty}
                              onChange={(e) => setEditPegadasQty(e.target.value)}
                              placeholder="QTY"
                              min="1"
                              className="px-2.5 py-1 bg-white border border-blue-400 rounded-md text-xs font-bold text-slate-900 w-24 focus:outline-none"
                            />
                            <button
                              type="button"
                              onClick={() => handleSavePegadasItemEdit(item.id)}
                              className="p-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-md text-xs font-bold flex items-center gap-1 cursor-pointer"
                              title="Save record changes"
                            >
                              <Save className="w-3.5 h-3.5" />
                              <span>Save</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingPegadasItemId(null)}
                              className="p-1.5 bg-slate-200 hover:bg-slate-300 text-slate-700 rounded-md text-xs font-bold flex items-center gap-1 cursor-pointer"
                              title="Cancel editing"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        ) : (
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="font-bold text-slate-900 text-xs truncate">{item.reference}</span>
                              <span className="text-[10px] text-slate-500 font-sans truncate">
                                ({currentRefData?.description || item.description || item.materialType || "Mesh"})
                              </span>
                            </div>
                            <div className="flex items-center gap-2 text-[10px] text-slate-400 font-mono mt-0.5">
                              <span>Scanned: {item.scannedAt ? formatSystemTime(item.scannedAt) : "Just now"}</span>
                              <span>&bull;</span>
                              <span className="text-slate-600 font-semibold">Available S1: {currentRefData?.stock1 ?? "—"} pcs</span>
                            </div>
                          </div>
                        )}
                      </div>

                      {/* Record Quantity & Action Controls */}
                      {!isEditingThis && (
                        <div className="flex items-center gap-3 shrink-0 self-end sm:self-auto">
                          <div className="text-right">
                            <span className="font-bold text-blue-700 bg-blue-50 px-3 py-1 rounded-md border border-blue-200 text-xs inline-block">
                              {item.quantity} PCS
                            </span>
                          </div>

                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => handleStartEditPegadasItem(item)}
                              title="Edit this scanned quantity or reference"
                              className="p-1.5 text-slate-500 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors cursor-pointer border border-slate-200/60"
                            >
                              <Edit3 className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRemovePegadasItem(item.id)}
                              title="Remove this item from Pegadas batch"
                              className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-colors cursor-pointer border border-slate-200/60"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      )}

                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="p-6 bg-slate-50/60 rounded-xl border border-dashed border-slate-200 text-center space-y-1">
                <BoxIcon className="w-8 h-8 text-slate-300 mx-auto" />
                <p className="text-xs font-semibold text-slate-600">
                  No scanned records yet for Pegadas transfer
                </p>
               
              </div>
            )}

            {/* ACTION BUTTONS DIRECTLY UNDER THE RECORDS: VALID / EDIT / CANCEL */}
            {pegadasBatch.length > 0 && (
              <div className="pt-2 grid grid-cols-1 sm:grid-cols-2 gap-3" id="operator-pegadas-action-buttons">
                
                {/* EDIT BUTTON / CANCEL BUTTON */}
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setIsPegadasEditMode(!isPegadasEditMode)}
                    className={`flex-1 py-3 px-4 rounded-xl text-xs font-bold uppercase tracking-wider font-mono transition-all flex items-center justify-center gap-2 cursor-pointer border ${
                      isPegadasEditMode
                        ? "bg-slate-800 hover:bg-slate-900 text-white border-slate-800 shadow-xs"
                        : "bg-slate-100 hover:bg-slate-200 text-slate-700 border-slate-300"
                    }`}
                    id="op-toggle-pegadas-edit-mode-btn"
                  >
                    <Edit3 className="w-4 h-4" />
                    <span>{isPegadasEditMode ? "DONE EDITING" : "EDIT RECORDS"}</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleCancelPegadasBatch}
                    disabled={cancellingPegadas || approvingPegadas}
                    className="p-3 bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-700 font-bold rounded-xl transition-all cursor-pointer flex items-center justify-center shrink-0 disabled:opacity-50"
                    title="Cancel Pegadas batch (zero stock impact)"
                  >
                    <XCircle className="w-4 h-4" />
                  </button>
                </div>

                {/* VALID (VALIDATE PEGADAS TRANSFER) BUTTON */}
                <button
                  type="button"
                  onClick={handleApprovePegadasBatch}
                  disabled={approvingPegadas || cancellingPegadas}
                  className="py-3 px-6 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs uppercase tracking-wider rounded-xl shadow-xs transition-all cursor-pointer flex items-center justify-center gap-2 disabled:opacity-50"
                  id="op-validate-pegadas-btn"
                >
                  {approvingPegadas ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      MOVING TO STOCK 2...
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="w-4 h-4" />
                      VALID ({totalPegadasQty} PCS)
                    </>
                  )}
                </button>

              </div>
            )}

          </div>
        )}

        {/* ---------------------------------------------------- */}
        {/* DOUBLE VERIFICATION SCANNED BOXES & FINAL VALIDATION (EXCEL MESH INCOMING) */}
        {/* ---------------------------------------------------- */}
        {opMode === "INTAKE" && selectedBlindInvoice && selectedBlindInvoice.status !== "needs_review" && (
          <div className="pt-6 border-t border-indigo-200/80 space-y-4" id="operator-blind-verification-records">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 bg-indigo-50/80 p-3.5 rounded-xl border border-indigo-200">
              <div className="flex items-center gap-2.5">
                <div className="p-2 bg-indigo-600 text-white rounded-lg shrink-0">
                  <BoxIcon className="w-4 h-4" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h4 className="text-xs font-bold text-indigo-950 uppercase tracking-wider">
                      SCANNED BOXES:
                    </h4>
                    <span className="font-mono font-bold text-indigo-800 bg-white px-2 py-0.5 rounded border border-indigo-200 text-xs">
                      {selectedBlindInvoice.invoiceNumber}
                    </span>
                  </div>
                  <p className="text-[11px] text-indigo-700 font-mono mt-0.5">
                    {blindScannedItems.length > 0
                      ? `${blindScannedItems.length} Scan(s) • ${blindTotalQuantity.toLocaleString()} PCS`
                      : "0 Scanned Boxes"}
                    {scanCorrectionHistory.length > 0 && ` • ${scanCorrectionHistory.length} removed (logged)`}
                  </p>
                </div>
              </div>

              {blindScannedItems.length > 0 && (
                <button
                  type="button"
                  onClick={handleOpenRecapModal}
                  disabled={submittingBlind || !liveComparison}
                  id="op-submit-blind-verification-header-btn"
                  className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs uppercase tracking-wider rounded-lg shadow-xs transition-all cursor-pointer flex items-center gap-1.5 shrink-0 disabled:opacity-50 font-mono"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>REVIEW &amp; VALIDATE ({blindTotalQuantity.toLocaleString()} PCS)</span>
                </button>
              )}
            </div>

            {blindScannedItems.length > 0 ? (
              <div className="divide-y divide-slate-100 text-xs font-mono max-h-72 overflow-y-auto bg-white rounded-xl border border-slate-200 p-2 shadow-2xs">
                {blindScannedItems.map((item, idx) => {
                  const isUnexpected =
                    expectedRefCodes.length > 0 && !expectedRefCodes.includes(item.reference.toUpperCase());
                  return (
                    <div
                      key={item.id}
                      className={`py-2.5 px-3 hover:bg-slate-50 rounded-lg flex flex-col sm:flex-row sm:items-center justify-between gap-2 ${
                        isUnexpected ? "bg-purple-50/40" : ""
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0 flex-1">
                        <span className="w-6 h-6 rounded-md bg-indigo-50 text-[10px] flex items-center justify-center text-indigo-700 font-bold shrink-0">
                          #{idx + 1}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-bold text-slate-900">{item.reference}</span>
                            {isUnexpected && (
                              <span className="px-1.5 py-0.5 rounded bg-purple-100 text-purple-800 text-[9px] font-bold">
                                UNEXPECTED
                              </span>
                            )}
                            <span className="text-[10px] text-slate-500 font-sans truncate">
                              ({item.description || "Mesh"})
                            </span>
                          </div>
                          <span className="text-[10px] text-slate-400 block">
                            Scanned: {item.scannedAt ? formatSystemTime(item.scannedAt) : "Just now"}
                            {item.boxSerial ? ` • SN: ${item.boxSerial}` : ""}
                          </span>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <span className="font-bold text-indigo-700 bg-indigo-50 px-3 py-1 rounded-md border border-indigo-200 text-xs">
                          {item.quantity} PCS
                        </span>
                        <button
                          type="button"
                          onClick={() => handleRemoveBlindItem(item)}
                          className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg border border-slate-200/60 cursor-pointer"
                          title="Controlled removal (requires reason for audit log)"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="p-6 bg-indigo-50/40 rounded-xl border border-dashed border-indigo-200 text-center space-y-1">
                <BoxIcon className="w-8 h-8 text-indigo-300 mx-auto" />
                <p className="text-xs font-semibold text-indigo-900">
                  Scan physical Mesh box barcodes for Invoice {selectedBlindInvoice.invoiceNumber}
                </p>
              </div>
            )}

            {blindScannedItems.length > 0 && (
              <button
                type="button"
                onClick={handleOpenRecapModal}
                disabled={submittingBlind || !liveComparison}
                id="op-submit-blind-verification-btn"
                className="w-full py-3 px-6 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs uppercase tracking-wider rounded-xl shadow-xs transition-all cursor-pointer flex items-center justify-center gap-2 disabled:opacity-50 font-mono"
              >
                <CheckCircle2 className="w-4 h-4" />
                <span>
                  REVIEW &amp; VALIDATE TO STOCK 1 (+{blindTotalQuantity.toLocaleString()} PCS SCANNED)
                </span>
              </button>
            )}
          </div>
        )}

        {/* ---------------------------------------------------- */}
        {/* SCANNED RECORDS SECTION FOR INTAKE (INVOICE-AFFILIATED) */}
        {/* ---------------------------------------------------- */}
        {opMode === "INTAKE" && !selectedBlindInvoice && (
          <div className="pt-6 border-t border-slate-200/80 space-y-4" id="operator-scanned-records-section">
            
            {/* Header with Invoice Number Affiliation & Summary */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 bg-slate-50/80 p-3.5 rounded-xl border border-slate-200/80">
              <div className="flex items-center gap-2.5">
                <div className="p-2 bg-blue-100 text-blue-700 rounded-lg shrink-0">
                  <BoxIcon className="w-4 h-4" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h4 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                      SCANNED RECORDS:
                    </h4>
                    <span className="font-mono font-bold text-blue-700 bg-blue-50 px-2 py-0.5 rounded border border-blue-200 text-xs">
                      {invoiceNumber.trim() ? invoiceNumber.trim().toUpperCase() : "NO INVOICE"}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-500 font-mono mt-0.5">
                    {activePendingInvoice && activePendingInvoice.items.length > 0 
                      ? `${activePendingInvoice.totalBoxes} Boxes • ${activePendingInvoice.totalQuantity} PCS` 
                      : "0 Boxes"}
                  </p>
                </div>
              </div>

              {activePendingInvoice && activePendingInvoice.items.length > 0 && (
                <div className="flex items-center gap-2 self-start sm:self-auto">
                  <button
                    type="button"
                    onClick={() => setIsEditMode(!isEditMode)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold font-mono flex items-center gap-1.5 transition-colors cursor-pointer border ${
                      isEditMode
                        ? "bg-blue-600 text-white border-blue-600 shadow-xs"
                        : "bg-white text-slate-700 hover:bg-slate-100 border-slate-200"
                    }`}
                  >
                    <Edit3 className="w-3.5 h-3.5" />
                    <span>{isEditMode ? "DONE" : "EDIT"}</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleApproveCurrentInvoice}
                    disabled={approvingInvoice || cancellingInvoice}
                    className="px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 active:scale-95 text-white font-bold text-xs uppercase tracking-wider rounded-lg shadow-xs transition-all cursor-pointer flex items-center gap-1.5 shrink-0 disabled:opacity-50 font-mono"
                    id="op-header-validate-invoice-btn"
                  >
                    {approvingInvoice ? (
                      <>
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                        <span>VALIDATING...</span>
                      </>
                    ) : (
                      <>
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>VALIDATE ({activePendingInvoice.totalQuantity} PCS)</span>
                      </>
                    )}
                  </button>
                </div>
              )}
            </div>

            {/* Scanned Records List / Table */}
            {activePendingInvoice && activePendingInvoice.items.length > 0 ? (
              <div className="divide-y divide-slate-100 text-xs font-mono max-h-72 overflow-y-auto bg-white rounded-xl border border-slate-200/80 p-2 shadow-2xs">
                {activePendingInvoice.items.map((item, idx) => {
                  const isEditingThis = editingItemId === item.id;

                  return (
                    <div key={item.id} className="py-2.5 px-3 hover:bg-slate-50 rounded-lg transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      
                      {/* Record Reference & Barcode */}
                      <div className="flex items-center gap-3 min-w-0 flex-1">
                        <span className="w-6 h-6 rounded-md bg-slate-100 text-[10px] flex items-center justify-center text-slate-700 font-bold shrink-0">
                          #{idx + 1}
                        </span>

                        {isEditingThis ? (
                          <div className="flex items-center gap-2 flex-1 flex-wrap">
                            <input
                              type="text"
                              value={editRef}
                              onChange={(e) => setEditRef(e.target.value.toUpperCase())}
                              placeholder="REF CODE"
                              className="px-2.5 py-1 bg-white border border-blue-400 rounded-md text-xs font-bold text-slate-900 uppercase w-28 focus:outline-none"
                            />
                            <input
                              type="number"
                              value={editQty}
                              onChange={(e) => setEditQty(e.target.value)}
                              placeholder="QTY"
                              min="1"
                              className="px-2.5 py-1 bg-white border border-blue-400 rounded-md text-xs font-bold text-slate-900 w-20 focus:outline-none"
                            />
                            <select
                              value={editDestinationStock}
                              onChange={(e) => setEditDestinationStock(e.target.value as "Stock 1" | "Stock 2" | "Stock 3")}
                              className="px-2 py-1 bg-white border border-blue-400 rounded-md text-[11px] font-bold text-slate-900 font-mono focus:outline-none"
                            >
                              <option value="Stock 1">STOCK 1</option>
                              <option value="Stock 2">STOCK 2</option>
                              <option value="Stock 3">STOCK 3</option>
                            </select>
                            <button
                              type="button"
                              onClick={() => handleSaveItemEdit(item.id)}
                              className="p-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-md text-xs font-bold flex items-center gap-1 cursor-pointer"
                              title="Save record changes"
                            >
                              <Save className="w-3.5 h-3.5" />
                              <span>Save</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingItemId(null)}
                              className="p-1.5 bg-slate-200 hover:bg-slate-300 text-slate-700 rounded-md text-xs font-bold flex items-center gap-1 cursor-pointer"
                              title="Cancel editing"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        ) : (
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="font-bold text-slate-900 text-xs truncate">{item.reference}</span>
                              <span className="text-[10px] text-slate-500 font-sans truncate">
                                ({references.find(r => r.code === item.reference)?.description || item.materialType || "Mesh"})
                              </span>
                              {item.destinationStock === "Stock 3" ? (
                                <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-emerald-50 text-emerald-600 border border-emerald-200 font-mono">
                                  STOCK 3
                                </span>
                              ) : item.destinationStock === "Stock 2" ? (
                                <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-indigo-50 text-indigo-600 border border-indigo-200 font-mono">
                                  STOCK 2
                                </span>
                              ) : (
                                <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-blue-50 text-blue-600 border border-blue-200 font-mono">
                                  STOCK 1
                                </span>
                              )}
                            </div>
                            <span className="text-[10px] text-slate-400 block truncate font-mono mt-0.5">
                              Barcode: {item.boxBarcode} &bull; Scanned: {item.scannedAt ? formatSystemTime(item.scannedAt) : "Just now"}
                            </span>
                          </div>
                        )}
                      </div>

                      {/* Record Quantity & Action Controls */}
                      {!isEditingThis && (
                        <div className="flex items-center gap-3 shrink-0 self-end sm:self-auto">
                          <div className="text-right">
                            <span className="font-bold text-blue-700 bg-blue-50 px-3 py-1 rounded-md border border-blue-200 text-xs inline-block">
                              {item.quantity} PCS
                            </span>
                            {item.difference !== undefined && item.difference !== 0 && (
                              <span className="text-[10px] text-amber-700 block mt-0.5 font-bold">
                                Diff: {item.difference > 0 ? '+' : ''}${item.difference}
                              </span>
                            )}
                          </div>

                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => handleStartEditItem(item)}
                              title="Edit this scanned box quantity or reference"
                              className="p-1.5 text-slate-500 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors cursor-pointer border border-slate-200/60"
                            >
                              <Edit3 className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRemoveScannedItem(item.id)}
                              title="Remove this box from invoice"
                              className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-colors cursor-pointer border border-slate-200/60"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      )}

                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="p-6 bg-slate-50/60 rounded-xl border border-dashed border-slate-200 text-center space-y-1">
                <BoxIcon className="w-8 h-8 text-slate-300 mx-auto" />
                <p className="text-xs font-semibold text-slate-600">
                  {invoiceNumber.trim() 
                    ? `No scanned boxes yet for Invoice ${invoiceNumber.trim().toUpperCase()}` 
                    : "No invoice entered yet"}
                </p>
               
              </div>
            )}

            {/* TOTAL BY REFERENCE UNDER SCANNED RECORDS */}
            {activePendingInvoice && activePendingInvoice.items.length > 0 && activeInvoiceRefBreakdown.length > 0 && (
              <div className="p-3.5 bg-slate-900 text-slate-100 rounded-xl font-mono text-xs border border-slate-800 space-y-2 shadow-2xs">
                <div className="flex items-center justify-between pb-2 border-b border-slate-800 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                  <span className="flex items-center gap-1.5 text-blue-400">
                    <span className="w-1.5 h-1.5 rounded-full bg-blue-400 animate-pulse"></span>
                    TOTAL BY REFERENCE ({activeInvoiceRefBreakdown.length} {activeInvoiceRefBreakdown.length === 1 ? 'REF' : 'REFS'})
                  </span>
                  <span className="text-emerald-400 font-bold">
                    TOTAL: {activePendingInvoice.totalQuantity} PCS ({activePendingInvoice.totalBoxes} BOXES)
                  </span>
                </div>

                <div className="space-y-1.5">
                  {activeInvoiceRefBreakdown.map((item) => (
                    <div 
                      key={`op-ref-${item.reference}`} 
                      className="flex items-center justify-between py-1.5 px-2.5 rounded-lg bg-slate-800/90 border border-slate-700/60"
                    >
                      <div className="flex items-center gap-2">
                        <span className="font-bold text-white text-xs tracking-wider">
                          {item.reference}
                        </span>
                        {item.s1Qty > 0 && (
                          <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-emerald-950/80 text-emerald-300 border border-emerald-800/80">
                            S1: {item.s1Qty} pcs
                          </span>
                        )}
                        {item.s2Qty > 0 && (
                          <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-indigo-950/80 text-indigo-300 border border-indigo-800/80">
                            S2: {item.s2Qty} pcs
                          </span>
                        )}
                        {item.s3Qty > 0 && (
                          <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-amber-950/80 text-amber-300 border border-amber-800/80">
                            S3: {item.s3Qty} pcs
                          </span>
                        )}
                      </div>
                      <span className="font-bold text-amber-300">
                        {item.quantity.toLocaleString()} pcs
                        <span className="text-slate-400 text-[10px] ml-2 font-normal">({item.boxes} {item.boxes === 1 ? 'box' : 'boxes'})</span>
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* ACTION BUTTONS DIRECTLY UNDER THE RECORDS: VALID / EDIT / CANCEL */}
            {activePendingInvoice && activePendingInvoice.items.length > 0 && (
              <div className="pt-2 grid grid-cols-1 sm:grid-cols-2 gap-3" id="operator-invoice-action-buttons">
                
                {/* EDIT BUTTON / CANCEL BUTTON */}
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setIsEditMode(!isEditMode)}
                    className={`flex-1 py-3 px-4 rounded-xl text-xs font-bold uppercase tracking-wider font-mono transition-all flex items-center justify-center gap-2 cursor-pointer border ${
                      isEditMode
                        ? "bg-slate-800 hover:bg-slate-900 text-white border-slate-800 shadow-xs"
                        : "bg-slate-100 hover:bg-slate-200 text-slate-700 border-slate-300"
                    }`}
                    id="op-toggle-edit-mode-btn"
                  >
                    <Edit3 className="w-4 h-4" />
                    <span>{isEditMode ? "DONE" : "EDIT"}</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleCancelCurrentInvoice}
                    disabled={cancellingInvoice || approvingInvoice}
                    className="p-3 bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-700 font-bold rounded-xl transition-all cursor-pointer flex items-center justify-center shrink-0 disabled:opacity-50"
                    title="Cancel invoice"
                  >
                    <XCircle className="w-4 h-4" />
                  </button>
                </div>

                {/* VALID (VALIDATE INVOICE) BUTTON */}
                <button
                  type="button"
                  onClick={handleApproveCurrentInvoice}
                  disabled={approvingInvoice || cancellingInvoice}
                  className="py-3 px-6 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs uppercase tracking-wider rounded-xl shadow-xs transition-all cursor-pointer flex items-center justify-center gap-2 disabled:opacity-50"
                  id="op-validate-invoice-btn"
                >
                  {approvingInvoice ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      VALIDATING...
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="w-4 h-4" />
                      VALID ({activePendingInvoice.totalQuantity} PCS)
                    </>
                  )}
                </button>

              </div>
            )}

          </div>
        )}

      </div>

      {/* Final Review & Explicit Validation Recap Modal */}
      {isRecapModalOpen && selectedBlindInvoice && liveComparison && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/70 backdrop-blur-xs flex items-center justify-center p-3 sm:p-5 overflow-y-auto"
          id="op-double-verification-recap-modal"
        >
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-3xl max-h-[92vh] flex flex-col overflow-hidden">
            <div className="px-5 py-4 bg-slate-900 text-white flex items-center justify-between gap-3 shrink-0">
              <div>
                <h3 className="text-sm sm:text-base font-bold font-mono">
                  Final Verification Recap &mdash; {selectedBlindInvoice.invoiceNumber}
                </h3>
                <p className="text-[11px] font-mono text-slate-300">
                  {selectedBlindInvoice.supplier} &bull; Date: {selectedBlindInvoice.invoiceDate} &bull; Operator: {currentUser.fullName}
                </p>
              </div>
              <button
                type="button"
                disabled={submittingBlind}
                onClick={() => setIsRecapModalOpen(false)}
                className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white cursor-pointer disabled:opacity-50"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto flex-1 space-y-4">
              {/* Totals Recap */}
              <div className="grid grid-cols-3 gap-2.5 font-mono text-xs">
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl">
                  <div className="text-[10px] font-bold text-slate-500 uppercase">Excel Expected</div>
                  <div className="text-lg font-extrabold text-slate-900 mt-0.5">
                    {liveComparison.totalExpectedQty.toLocaleString()} PCS
                  </div>
                </div>
                <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl">
                  <div className="text-[10px] font-bold text-emerald-700 uppercase">Actual Scanned &rarr; S1</div>
                  <div className="text-lg font-extrabold text-emerald-800 mt-0.5">
                    +{liveComparison.totalVerifiedQty.toLocaleString()} PCS
                  </div>
                </div>
                <div
                  className={`p-3 border rounded-xl ${
                    liveComparison.isExactMatch
                      ? "bg-emerald-50 border-emerald-200"
                      : "bg-rose-50 border-rose-300"
                  }`}
                >
                  <div className="text-[10px] font-bold text-slate-600 uppercase">Difference</div>
                  <div
                    className={`text-lg font-extrabold mt-0.5 ${
                      liveComparison.overallDiscrepancy === 0 ? "text-emerald-700" : "text-rose-700"
                    }`}
                  >
                    {liveComparison.overallDiscrepancy > 0 ? "+" : ""}
                    {liveComparison.overallDiscrepancy.toLocaleString()} PCS
                  </div>
                </div>
              </div>

              {/* Recap Comparison Table */}
              <div className="border border-slate-200 rounded-xl overflow-hidden">
                <table className="w-full text-left text-xs font-mono">
                  <thead className="bg-slate-50 border-b border-slate-200 text-[10px] text-slate-500 uppercase">
                    <tr>
                      <th className="py-2 px-3">Reference</th>
                      <th className="py-2 px-2 text-right">Expected</th>
                      <th className="py-2 px-2 text-right">Scanned</th>
                      <th className="py-2 px-2 text-right">Diff</th>
                      <th className="py-2 px-2 text-center">Status</th>
                      <th className="py-2 px-3 text-right bg-emerald-50/70">Add to S1</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {liveComparison.rows.map((row) => (
                      <tr
                        key={row.reference}
                        className={row.status === "match" ? "bg-emerald-50/20" : "bg-amber-50/40"}
                      >
                        <td className="py-2 px-3 font-bold text-slate-900">{row.reference}</td>
                        <td className="py-2 px-2 text-right">{row.expectedQty.toLocaleString()}</td>
                        <td className="py-2 px-2 text-right font-bold text-indigo-700">
                          {row.verifiedQty.toLocaleString()}
                        </td>
                        <td
                          className={`py-2 px-2 text-right font-bold ${
                            row.difference === 0 ? "text-emerald-700" : "text-rose-700"
                          }`}
                        >
                          {row.difference > 0 ? "+" : ""}
                          {row.difference.toLocaleString()}
                        </td>
                        <td className="py-2 px-2 text-center text-[10px] font-bold uppercase">
                          {row.status === "missing" ? "NOT SCANNED" : row.status}
                        </td>
                        <td className="py-2 px-3 text-right font-extrabold text-emerald-700 bg-emerald-50/40">
                          +{row.verifiedQty.toLocaleString()} PCS
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Stock 1 Actual Scanned Guarantee Notice */}
              <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl text-xs text-emerald-950">
                <strong>Stock 1 Posting Rule:</strong> Only the{" "}
                <strong>ACTUALLY SCANNED</strong> quantities (<strong>+{liveComparison.totalVerifiedQty.toLocaleString()} PCS</strong>)
                will be added to <strong>Stock 1</strong>. Stock 2 and Stock 3 will not be modified.
              </div>

              {/* Discrepancy Warning + Mandatory Note */}
              {!liveComparison.isExactMatch && (
                <div className="p-3.5 bg-amber-50 border-2 border-amber-300 rounded-xl space-y-2.5 text-xs">
                  <div className="flex items-center gap-2 font-mono font-bold text-amber-900 uppercase">
                    <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                    <span>Discrepancies Detected — Explicit Acknowledgment Required</span>
                  </div>
                  <textarea
                    value={recapDiscrepancyNote}
                    onChange={(e) => setRecapDiscrepancyNote(e.target.value)}
                    rows={2}
                    placeholder="Explain the difference vs Excel invoice (mandatory, e.g., Supplier delivered 1 box short / Extra box received)..."
                    className="w-full px-3 py-2 bg-white border border-amber-300 rounded-lg text-xs focus:outline-none focus:ring-2 focus:ring-amber-500/30"
                    id="op-recap-discrepancy-note"
                  />
                </div>
              )}

              {scanCorrectionHistory.length > 0 && (
                <div className="text-[11px] font-mono text-slate-600 bg-slate-50 px-3 py-2 rounded-lg border border-slate-200">
                  Correction Audit: <strong>{scanCorrectionHistory.length}</strong> removed scan(s) will be preserved in audit history.
                </div>
              )}

              {/* Explicit Confirmation Checkbox */}
              <label className="flex items-start gap-2.5 p-3 bg-slate-50 border border-slate-300 rounded-xl text-xs text-slate-900 cursor-pointer">
                <input
                  type="checkbox"
                  checked={recapConfirmedChecked}
                  onChange={(e) => setRecapConfirmedChecked(e.target.checked)}
                  className="mt-0.5 rounded border-slate-400 text-emerald-600 focus:ring-emerald-500"
                  id="op-recap-confirm-checkbox"
                />
                <span>
                  {liveComparison.isExactMatch
                    ? `I confirm physical barcode scanning is complete and authorize adding +${liveComparison.totalVerifiedQty.toLocaleString()} PCS to Stock 1.`
                    : `I have reviewed all differences between the Excel invoice and physical scan, and confirm adding the ACTUALLY SCANNED quantity (+${liveComparison.totalVerifiedQty.toLocaleString()} PCS) to Stock 1.`}
                </span>
              </label>
            </div>

            <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-end gap-2.5 shrink-0">
              <button
                type="button"
                disabled={submittingBlind}
                onClick={() => setIsRecapModalOpen(false)}
                className="px-4 py-2 bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 rounded-lg text-xs font-bold font-mono cursor-pointer disabled:opacity-50"
              >
                Back to Scanning
              </button>
              <button
                type="button"
                disabled={
                  submittingBlind ||
                  !recapConfirmedChecked ||
                  (!liveComparison.isExactMatch && !recapDiscrepancyNote.trim())
                }
                onClick={handleConfirmOperatorValidationAndPostStock1}
                id="op-recap-final-validate-btn"
                className="px-5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold font-mono flex items-center gap-2 shadow-xs cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              >
                {submittingBlind ? (
                  <>
                    <RefreshCw className="w-4 h-4 animate-spin" />
                    <span>POSTING TO STOCK 1...</span>
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="w-4 h-4" />
                    <span>VALIDATE &amp; ADD +{liveComparison.totalVerifiedQty.toLocaleString()} PCS TO STOCK 1</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Incoming Receipt (Stock IN) Modal */}
      <IncomingReceiptModal
        isOpen={isIncomingModalOpen}
        onClose={() => setIsIncomingModalOpen(false)}
        references={references}
        currentUser={currentUser}
        onSuccess={(msg) => {
          setSuccessMsg(msg);
          playSuccessBeep();
        }}
      />

    </div>
  );
}
