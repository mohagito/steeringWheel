import React, { useState, useMemo, useEffect } from "react";
import { ReceivingInvoice, ScannedInvoiceBox, Reference, InventoryTransaction, User, Delivery, InvoiceSourceType, MeshExcelInvoicePublic } from "../types";
import { motion, AnimatePresence } from "motion/react";
import { 
  FileText, Search, Calendar, User as UserIcon, CheckCircle2, 
  Clock, XCircle, Download, Printer, Eye, X, Layers, 
  Boxes, TrendingUp, AlertTriangle, ArrowUpDown, ChevronRight,
  Shield, ShieldCheck, RefreshCw, Hash, PackageCheck, Filter, ArrowUpRight,
  Trash2, AlertCircle, Pencil, Plus, Save, RotateCcw, CornerDownLeft, FileSpreadsheet
} from "lucide-react";
import Swal from "sweetalert2";
import MeshExcelIncomingModal from "./MeshExcelIncomingModal";
import MeshExcelVerificationPanel from "./MeshExcelVerificationPanel";
import { CustomSelect } from "./CustomSelect";
import { 
  formatSystemTime, 
  formatSystemDate, 
  parseTimestampMs, 
  getMoroccoTodayDateString, 
  getMoroccoDateString 
} from "../utils/timeUtils";
import { executeProtectedApproveInvoice } from "../services/protectionLayer";

interface InvoicesWorkspaceProps {
  invoices: ReceivingInvoice[];
  meshExcelInvoices?: MeshExcelInvoicePublic[];
  transactions: InventoryTransaction[];
  references: Reference[];
  currentUser: User;
  deliveries?: Delivery[];
  onDeleteInvoice?: (invoiceId: string, invoiceNumber?: string) => Promise<void>;
  onClearAllInvoices?: () => Promise<void>;
  onUpdateInvoice?: (
    updatedInvoice: ReceivingInvoice,
    previousInvoice?: ReceivingInvoice,
    options?: { reason?: string; editRequestId?: string }
  ) => Promise<any>;
  onApproveInvoice?: (invoiceId: string) => Promise<void>;
  initialOpenExcelInvoiceId?: string | null;
  onClearInitialOpenExcelInvoice?: () => void;
}

export default function InvoicesWorkspace({
  invoices,
  meshExcelInvoices = [],
  transactions,
  references,
  currentUser,
  deliveries = [],
  onDeleteInvoice,
  onClearAllInvoices,
  onUpdateInvoice,
  onApproveInvoice,
  initialOpenExcelInvoiceId,
  onClearInitialOpenExcelInvoice
}: InvoicesWorkspaceProps) {
  const isManagerOrSupervisor = currentUser.role === "admin" || currentUser.role === "supervisor";
  const [workflowView, setWorkflowView] = useState<"legacy" | "excel_mesh">(
    initialOpenExcelInvoiceId && isManagerOrSupervisor ? "excel_mesh" : "legacy"
  );
  const [isExcelUploadModalOpen, setIsExcelUploadModalOpen] = useState(false);

  useEffect(() => {
    if (initialOpenExcelInvoiceId && isManagerOrSupervisor) {
      setWorkflowView("excel_mesh");
    }
  }, [initialOpenExcelInvoiceId, isManagerOrSupervisor]);
  const excelPendingReviewCount = useMemo(
    () =>
      meshExcelInvoices.filter(
        (inv) =>
          inv.status === "needs_review" ||
          inv.status === "stock_posting" ||
          inv.status === "operator_submitted"
      ).length,
    [meshExcelInvoices]
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState<"ALL" | "RAW_MATERIAL" | "RETURN_ZDF_PRECOSIDO" | "RETURN_ZDF_RED_CAGE">("ALL");
  const [dateFilter, setDateFilter] = useState<"all" | "today" | "week" | "month">("all");
  const [shiftFilter, setShiftFilter] = useState<"ALL" | "SHIFT A" | "SHIFT B">("ALL");
  const [selectedInvoice, setSelectedInvoice] = useState<ReceivingInvoice | null>(null);
  const [sortField, setSortField] = useState<"date" | "invoiceNumber" | "totalQuantity" | "totalBoxes">("date");
  const [sortDirection, setSortDirection] = useState<"asc" | "desc">("desc");
  const [isClearing, setIsClearing] = useState(false);

  // Deleted invoice keys tracked in state & localStorage to immediately & permanently exclude deleted records
  const [deletedInvoiceKeys, setDeletedInvoiceKeys] = useState<Set<string>>(() => {
    try {
      const stored = localStorage.getItem("epp_deleted_invoice_keys");
      return stored ? new Set<string>(JSON.parse(stored)) : new Set<string>();
    } catch (e) {
      return new Set<string>();
    }
  });

  // Invoice Validation States
  const [isValidating, setIsValidating] = useState(false);
  const [validatingInvoiceId, setValidatingInvoiceId] = useState<string | null>(null);
  const [editReason, setEditReason] = useState("");
  const [editRequestId, setEditRequestId] = useState("");

  // Sync selectedInvoice if real-time invoices change
  useEffect(() => {
    if (selectedInvoice) {
      const live = invoices.find(i => i.id === selectedInvoice.id);
      if (
        live &&
        (live.status !== selectedInvoice.status ||
          live.totalQuantity !== selectedInvoice.totalQuantity ||
          live.totalBoxes !== selectedInvoice.totalBoxes ||
          live.modifiedAfterScanning !== selectedInvoice.modifiedAfterScanning ||
          (live.modificationHistory?.length || 0) !== (selectedInvoice.modificationHistory?.length || 0))
      ) {
        setSelectedInvoice(live);
      }
    }
  }, [invoices, selectedInvoice]);

  // Check if current user is authorized to validate a pending invoice (Both Operators and Managers)
  const canUserValidateInvoice = (inv: ReceivingInvoice | null | undefined): boolean => {
    if (!inv || inv.status !== "pending") return false;
    if (!currentUser) return false;
    return true;
  };

  // Action: Validate pending invoice and commit scanned boxes directly to stock
  const handleValidateInvoice = async (inv: ReceivingInvoice) => {
    if (!inv) return;
    if (inv.status !== "pending") {
      Swal.fire({
        icon: "info",
        title: "Already Validated",
        text: "This invoice is already approved and registered in stock."
      });
      return;
    }

    if (!inv.items || inv.items.length === 0) {
      Swal.fire({
        icon: "warning",
        title: "Empty Invoice",
        text: "This invoice contains no scanned records to validate."
      });
      return;
    }

    const confirmRes = await Swal.fire({
      title: "Validate & Commit to Stock?",
      html: `
        <div style="text-align: left; font-size: 13px; font-family: monospace; line-height: 1.6; background: #f8fafc; padding: 14px; border-radius: 8px; border: 1px solid #e2e8f0;">
          <p><strong>Invoice Number:</strong> <span style="color: #2563eb; font-weight: bold;">${inv.invoiceNumber}</span></p>
          <p><strong>Operator:</strong> <span style="color: #334155;">${inv.operator}</span></p>
          <p><strong>Total Boxes:</strong> <span style="color: #0f172a; font-weight: bold;">${inv.totalBoxes} boxes</span></p>
          <p><strong>Total Quantity:</strong> <span style="color: #059669; font-weight: bold;">+${inv.totalQuantity.toLocaleString()} PCS</span></p>
          <p><strong>Destination:</strong> <span style="color: #4f46e5; font-weight: bold;">Warehouse Inventory (Stock 1)</span></p>
        </div>
        <p style="margin-top: 12px; font-size: 12px; color: #64748b;">
          This will change invoice status from <strong style="color: #d97706;">PENDING</strong> to <strong style="color: #059669;">APPROVED</strong> and atomically add all items into the warehouse inventory.
        </p>
      `,
      icon: "question",
      showCancelButton: true,
      confirmButtonColor: "#059669",
      cancelButtonColor: "#64748b",
      confirmButtonText: "Yes, Validate & Add to Stock",
      cancelButtonText: "Cancel"
    });

    if (!confirmRes.isConfirmed) return;

    setIsValidating(true);
    setValidatingInvoiceId(inv.id);

    try {
      if (onApproveInvoice) {
        await onApproveInvoice(inv.id);
      } else {
        await executeProtectedApproveInvoice(inv.id, currentUser.fullName);
      }

      const timestamp = new Date().toISOString();
      setSelectedInvoice(prev => prev && prev.id === inv.id ? {
        ...prev,
        status: "approved",
        approvedAt: timestamp,
        approvedBy: currentUser.fullName
      } : prev);

      await Swal.fire({
        icon: "success",
        title: "INVOICE VALIDATED & COMMITTED",
        html: `
          <div style="font-family: monospace; font-size: 13px; text-align: left; padding: 12px; background: #f8fafc; border-radius: 8px; border: 1px solid #e2e8f0; line-height: 1.6;">
            <p><strong>Invoice Number:</strong> <span style="color: #2563eb;">${inv.invoiceNumber}</span></p>
            <p><strong>Total Committed:</strong> <strong style="color: #059669;">+${inv.totalQuantity.toLocaleString()} PCS</strong></p>
            <p><strong>Validated By:</strong> <strong style="color: #0f172a;">${currentUser.fullName}</strong></p>
            <p><strong>Status:</strong> <span style="color: #059669; font-weight: bold; background: #ecfdf5; padding: 2px 6px; border-radius: 4px;">APPROVED &bull; IN STOCK 1</span></p>
          </div>
          <p style="margin-top: 12px; font-size: 12px; color: #64748b;">All items have been committed into inventory with live traceability.</p>
        `,
        confirmButtonColor: "#059669",
        confirmButtonText: "OK"
      });
    } catch (err: any) {
      console.error("Error validating invoice:", err);
      Swal.fire({
        icon: "error",
        title: "Validation Failed",
        text: err?.message || "An unexpected error occurred while validating the invoice."
      });
    } finally {
      setIsValidating(false);
      setValidatingInvoiceId(null);
    }
  };

  // Edit Invoice States
  const [editingInvoice, setEditingInvoice] = useState<ReceivingInvoice | null>(null);
  const [originalInvoiceForEdit, setOriginalInvoiceForEdit] = useState<ReceivingInvoice | null>(null);
  const [isSavingEdit, setIsSavingEdit] = useState(false);

  // Map references for fast metadata lookup (Customer, Material Type, Description)
  const refMap = useMemo(() => {
    const map = new Map<string, Reference>();
    references.forEach(r => {
      map.set(r.code.toUpperCase(), r);
      map.set(r.id.toUpperCase(), r);
    });
    return map;
  }, [references]);

  // Unify incoming invoices across Raw Material (Stock 1) and Return ZDF (Red Cage -> Stock 3, Precosido -> Stock 2)
  const unifiedInvoices = useMemo(() => {
    const result: ReceivingInvoice[] = [];
    const seenIds = new Set<string>();
    const seenNumbers = new Set<string>();

    const isDeleted = (id?: string, num?: string) => {
      const cleanId = (id || "").trim().toUpperCase();
      const cleanNum = (num || "").trim().toUpperCase();
      return Boolean((cleanId && deletedInvoiceKeys.has(cleanId)) || (cleanNum && deletedInvoiceKeys.has(cleanNum)));
    };

    // 1. Invoices from primary Firestore invoices collection
    invoices.forEach(inv => {
      const cleanId = (inv.id || "").trim();
      const cleanNum = (inv.invoiceNumber || "").trim().toUpperCase();
      if (!cleanId || isDeleted(cleanId, cleanNum)) return;
      if (seenIds.has(cleanId) || (cleanNum && seenNumbers.has(cleanNum))) return;

      let sourceType: InvoiceSourceType = inv.sourceType || "RAW_MATERIAL";
      let targetStock: "Stock 1" | "Stock 2" | "Stock 3" = inv.targetStock || "Stock 1";

      const noteUp = (inv.notes || "").toUpperCase();
      const invNumUp = cleanNum;

      if (sourceType === "RAW_MATERIAL") {
        if (noteUp.includes("RED CAGE") || noteUp.includes("RETURN_ZDF_RED_CAGE") || invNumUp.includes("RED_CAGE")) {
          sourceType = "RETURN_ZDF_RED_CAGE";
          targetStock = "Stock 3";
        } else if (noteUp.includes("PRECOSIDO") || noteUp.includes("RETURN_ZDF_PRECOSIDO")) {
          sourceType = "RETURN_ZDF_PRECOSIDO";
          targetStock = "Stock 2";
        }
      }

      seenIds.add(cleanId);
      if (cleanNum) seenNumbers.add(cleanNum);

      // If this invoice originated from a synthesized transaction/delivery record (e.g., trans-inv-... or deliv-inv-...)
      // and its invoiceNumber was later modified, also mark the original synthesized key as seen so it is not re-synthesized
      if (cleanId.startsWith("trans-inv-")) {
        const origTransInvNum = cleanId.slice("trans-inv-".length).trim().toUpperCase();
        if (origTransInvNum) seenNumbers.add(origTransInvNum);
      } else if (cleanId.startsWith("deliv-inv-")) {
        const origDelivId = cleanId.slice("deliv-inv-".length).trim();
        if (origDelivId) seenIds.add(origDelivId);
      }

      result.push({
        ...inv,
        id: cleanId,
        sourceType,
        targetStock
      });
    });

    // 2. Synthesize Return ZDF records from deliveries collection for end-to-end traceability
    if (deliveries && deliveries.length > 0) {
      deliveries.forEach(deliv => {
        const cleanDelivId = (deliv.id || "").trim();
        const synthId = `deliv-inv-${cleanDelivId}`;
        const invNum = (deliv.invoiceNumber || "").trim().toUpperCase();
        if (!cleanDelivId || isDeleted(cleanDelivId, invNum) || isDeleted(synthId, invNum)) return;
        if (seenIds.has(cleanDelivId) || seenIds.has(synthId) || (invNum && seenNumbers.has(invNum))) return;

        const delivType = ((deliv as any).deliveryType || "").toUpperCase();
        const notes = (deliv.notes || "").toUpperCase();
        const isRedCage = delivType.includes("RED_CAGE") || notes.includes("RED CAGE");
        const isPrecosido = delivType.includes("PRECOSIDO") && (notes.includes("RETURN ZDF") || notes.includes("RETURN ZF") || delivType.includes("RETURN_ZDF"));

        if ((isRedCage || isPrecosido || notes.includes("RETURN ZDF") || notes.includes("RETURN ZF")) && invNum) {
          seenNumbers.add(invNum);
          seenIds.add(cleanDelivId);
          seenIds.add(synthId);

          const targetStock: "Stock 2" | "Stock 3" = isRedCage ? "Stock 3" : "Stock 2";
          const sourceType: InvoiceSourceType = isRedCage ? "RETURN_ZDF_RED_CAGE" : "RETURN_ZDF_PRECOSIDO";

          const rawItems = (deliv as any).items as any[];
          const items: ScannedInvoiceBox[] = Array.isArray(rawItems) && rawItems.length > 0
            ? rawItems.map((it, idx) => ({
                id: it.id || `box-${cleanDelivId}-${idx + 1}`,
                reference: it.reference || deliv.reference,
                expectedQty: it.quantity || deliv.quantity || 1,
                quantity: it.quantity || deliv.quantity || 1,
                difference: 0,
                scannedAt: it.timestamp || deliv.timestamp,
                boxBarcode: invNum,
                destinationStock: targetStock,
                description: it.description || (it.originalRef ? `${it.originalRef} -> ${it.reference}` : ""),
                notes: it.notes || ""
              }))
            : [{
                id: `box-${cleanDelivId}-1`,
                reference: deliv.reference || "RED_CAGE",
                expectedQty: deliv.quantity || 1,
                quantity: deliv.quantity || 1,
                difference: 0,
                scannedAt: deliv.timestamp,
                boxBarcode: invNum,
                destinationStock: targetStock,
                notes: deliv.notes || ""
              }];

          result.push({
            id: synthId,
            invoiceNumber: deliv.invoiceNumber,
            operator: deliv.operatorName || (deliv as any).registeredBy || "Manager",
            createdAt: (deliv as any).createdAt || deliv.timestamp || new Date().toISOString(),
            status: "approved",
            approvedAt: (deliv as any).createdAt || deliv.timestamp || new Date().toISOString(),
            approvedBy: deliv.operatorName || "Manager",
            totalBoxes: (deliv as any).totalBoxes || items.length,
            totalQuantity: deliv.quantity || items.reduce((s, it) => s + (it.quantity || 0), 0),
            notes: deliv.notes || `RETURN ZF [${isRedCage ? "RED CAGE" : "PRECOSIDO"}] -> ${targetStock}`,
            sourceType,
            targetStock,
            origin: "ZDF",
            items
          });
        }
      });
    }

    // 3. Transactions scan for any RETURN ZDF container movements
    if (transactions && transactions.length > 0) {
      const zdfTransMap = new Map<string, InventoryTransaction[]>();
      transactions.forEach(t => {
        const invNum = (t.invoiceNumber || "").trim().toUpperCase();
        const synthId = `trans-inv-${invNum}`;
        const notes = (t.notes || "").toUpperCase();
        const move = (t.movementType || "").toUpperCase();
        if (
          (notes.includes("RETURN ZDF") || notes.includes("RETURN ZF") || move.includes("STOCK 3 IN")) &&
          invNum &&
          !seenNumbers.has(invNum) &&
          !seenIds.has(synthId)
        ) {
          if (!zdfTransMap.has(invNum)) {
            zdfTransMap.set(invNum, []);
          }
          zdfTransMap.get(invNum)!.push(t);
        }
      });

      zdfTransMap.forEach((transList, invNum) => {
        const synthId = `trans-inv-${invNum}`;
        if (!seenNumbers.has(invNum) && !seenIds.has(synthId) && !isDeleted(synthId, invNum)) {
          seenNumbers.add(invNum);
          seenIds.add(synthId);
          const first = transList[0];
          const isRedCage = transList.some(t => (t.notes || "").toUpperCase().includes("RED CAGE") || t.stock === "Stock 3" || t.destinationStock === "Stock 3");
          const targetStock: "Stock 2" | "Stock 3" = isRedCage ? "Stock 3" : "Stock 2";
          const sourceType: InvoiceSourceType = isRedCage ? "RETURN_ZDF_RED_CAGE" : "RETURN_ZDF_PRECOSIDO";

          const items: ScannedInvoiceBox[] = transList.map((t, idx) => ({
            id: `box-trans-${t.id}-${idx}`,
            reference: t.reference,
            expectedQty: t.quantity,
            quantity: t.quantity,
            difference: 0,
            scannedAt: t.timestamp,
            boxBarcode: invNum,
            destinationStock: targetStock,
            notes: t.notes || ""
          }));

          result.push({
            id: synthId,
            invoiceNumber: invNum,
            operator: first.operatorName || "Operator",
            createdAt: first.timestamp,
            status: "approved",
            approvedAt: first.timestamp,
            approvedBy: first.operatorName || "Operator",
            totalBoxes: items.length,
            totalQuantity: items.reduce((s, it) => s + (it.quantity || 0), 0),
            notes: first.notes || `RETURN ZF [${isRedCage ? "RED CAGE" : "PRECOSIDO"}] -> ${targetStock}`,
            sourceType,
            targetStock,
            origin: "ZDF",
            items
          });
        }
      });
    }

    return result;
  }, [invoices, deliveries, transactions, currentUser, deletedInvoiceKeys]);

  // Filter and sort invoices using Morocco system time (Africa/Casablanca)
  const filteredInvoices = useMemo(() => {
    const todayStr = getMoroccoTodayDateString();
    const nowMs = Date.now();
    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;

    return unifiedInvoices
      .filter(inv => {
        // Source type filter: Stock 1 (MP Raw) vs Precosido (ZDF S2) vs Red Cage (ZDF S3)
        if (sourceFilter !== "ALL") {
          const invSource = inv.sourceType || "RAW_MATERIAL";
          if (invSource !== sourceFilter) return false;
        }

        // Date filter
        if (dateFilter === "today") {
          const invDate = getMoroccoDateString(inv.createdAt);
          if (invDate !== todayStr) return false;
        } else if (dateFilter === "week") {
          const invTime = parseTimestampMs(inv.createdAt);
          if (nowMs - invTime > sevenDaysMs) return false;
        } else if (dateFilter === "month") {
          const invTime = parseTimestampMs(inv.createdAt);
          if (nowMs - invTime > thirtyDaysMs) return false;
        }

        // Shift filter (Shift A or Shift B)
        if (shiftFilter !== "ALL") {
          const invOp = (inv.operator || "").toUpperCase();
          const filterName = shiftFilter.toUpperCase();
          const notes = (inv.notes || "").toUpperCase();
          const isShiftA = filterName === "SHIFT A";
          const isShiftB = filterName === "SHIFT B";

          const matchesShift = invOp.includes(filterName) ||
            (isShiftA && (invOp.includes("SHIFTA") || invOp.includes("SHIFT_A") || inv.operatorId === "user_shifta" || notes.includes("SHIFT A"))) ||
            (isShiftB && (invOp.includes("SHIFTB") || invOp.includes("SHIFT_B") || inv.operatorId === "user_shiftb" || notes.includes("SHIFT B")));

          if (!matchesShift) return false;
        }

        // Search query filter (Invoice #, Operator, Reference codes, notes, type)
        if (searchQuery.trim()) {
          const query = searchQuery.trim().toLowerCase();
          const matchesInv = (inv.invoiceNumber || "").toLowerCase().includes(query);
          const matchesOp = (inv.operator || "").toLowerCase().includes(query);
          const matchesNotes = (inv.notes || "").toLowerCase().includes(query);
          const matchesSource = (inv.sourceType || "").toLowerCase().includes(query) ||
            (query.includes("zf") && (inv.sourceType === "RETURN_ZDF_RED_CAGE" || inv.sourceType === "RETURN_ZDF_PRECOSIDO")) ||
            (query.includes("red cage") && inv.sourceType === "RETURN_ZDF_RED_CAGE") ||
            (query.includes("precosido") && inv.sourceType === "RETURN_ZDF_PRECOSIDO") ||
            (query.includes("stock 1") && (!inv.sourceType || inv.sourceType === "RAW_MATERIAL"));
          const matchesRef = inv.items?.some(it => 
            (it.reference || "").toLowerCase().includes(query) || 
            (it.boxBarcode && (it.boxBarcode || "").toLowerCase().includes(query)) ||
            (it.description && (it.description || "").toLowerCase().includes(query))
          );

          if (!matchesInv && !matchesOp && !matchesNotes && !matchesRef && !matchesSource) {
            return false;
          }
        }

        return true;
      })
      .sort((a, b) => {
        let comp = 0;
        if (sortField === "date") {
          comp = parseTimestampMs(a.createdAt) - parseTimestampMs(b.createdAt);
        } else if (sortField === "invoiceNumber") {
          comp = a.invoiceNumber.localeCompare(b.invoiceNumber);
        } else if (sortField === "totalQuantity") {
          comp = a.totalQuantity - b.totalQuantity;
        } else if (sortField === "totalBoxes") {
          comp = a.totalBoxes - b.totalBoxes;
        }
        return sortDirection === "desc" ? -comp : comp;
      });
  }, [unifiedInvoices, sourceFilter, dateFilter, shiftFilter, searchQuery, sortField, sortDirection]);

  // Overall Statistics across raw materials and returns
  const stats = useMemo(() => {
    const baseInvoices = shiftFilter === "ALL" 
      ? unifiedInvoices 
      : unifiedInvoices.filter(inv => {
          const invOp = (inv.operator || "").toUpperCase();
          const isShiftA = shiftFilter === "SHIFT A";
          const isShiftB = shiftFilter === "SHIFT B";
          const notes = (inv.notes || "").toUpperCase();
          return invOp.includes(shiftFilter) ||
            (isShiftA && (invOp.includes("SHIFTA") || invOp.includes("SHIFT_A") || inv.operatorId === "user_shifta" || notes.includes("SHIFT A"))) ||
            (isShiftB && (invOp.includes("SHIFTB") || invOp.includes("SHIFT_B") || inv.operatorId === "user_shiftb" || notes.includes("SHIFT B")));
        });

    const totalCount = baseInvoices.length;
    const approved = baseInvoices.filter(i => i.status === "approved");
    const pending = baseInvoices.filter(i => i.status === "pending");
    const cancelled = baseInvoices.filter(i => i.status === "cancelled");

    const totalApprovedQty = approved.reduce((sum, i) => sum + i.totalQuantity, 0);
    const totalBoxesReceived = approved.reduce((sum, i) => sum + i.totalBoxes, 0);

    // Multi-source quantities
    const stock1RawInvoices = approved.filter(i => !i.sourceType || i.sourceType === "RAW_MATERIAL");
    const redCageInvoices = approved.filter(i => i.sourceType === "RETURN_ZDF_RED_CAGE");
    const precosidoInvoices = approved.filter(i => i.sourceType === "RETURN_ZDF_PRECOSIDO");

    const stock1Qty = stock1RawInvoices.reduce((sum, i) => sum + i.totalQuantity, 0);
    const redCageQty = redCageInvoices.reduce((sum, i) => sum + i.totalQuantity, 0);
    const precosidoQty = precosidoInvoices.reduce((sum, i) => sum + i.totalQuantity, 0);
    const zdfTotalQty = redCageQty + precosidoQty;

    // Unique references received across all approved invoices
    const uniqueRefs = new Set<string>();
    approved.forEach(i => {
      i.items?.forEach(it => uniqueRefs.add(it.reference.toUpperCase()));
    });

    return {
      totalCount,
      approvedCount: approved.length,
      pendingCount: pending.length,
      cancelledCount: cancelled.length,
      totalApprovedQty,
      totalBoxesReceived,
      uniqueRefsCount: uniqueRefs.size,
      stock1Qty,
      redCageQty,
      precosidoQty,
      zdfTotalQty,
      redCageCount: redCageInvoices.length,
      precosidoCount: precosidoInvoices.length,
      rawCount: stock1RawInvoices.length
    };
  }, [unifiedInvoices, shiftFilter]);

  // Selected Invoice breakdown by Reference
  const selectedInvoiceBreakdown = useMemo(() => {
    if (!selectedInvoice || !selectedInvoice.items) return [];

    const groupMap = new Map<string, {
      reference: string;
      customer: string;
      materialType: string;
      description: string;
      boxCount: number;
      totalQuantity: number;
      expectedQuantity: number;
      difference: number;
      items: typeof selectedInvoice.items;
    }>();

    selectedInvoice.items.forEach(item => {
      const code = item.reference.toUpperCase();
      const refData = refMap.get(code);
      const existing = groupMap.get(code) || {
        reference: item.reference,
        customer: refData?.customer || "Standard",
        materialType: refData?.materialType || item.materialType || "Mesh",
        description: refData?.description || "",
        boxCount: 0,
        totalQuantity: 0,
        expectedQuantity: 0,
        difference: 0,
        items: []
      };

      existing.boxCount += 1;
      existing.totalQuantity += item.quantity;
      existing.expectedQuantity += item.expectedQty || item.quantity;
      existing.difference += (item.difference || 0);
      existing.items.push(item);

      groupMap.set(code, existing);
    });

    return Array.from(groupMap.values()).sort((a, b) => b.totalQuantity - a.totalQuantity);
  }, [selectedInvoice, refMap]);

  // Print Invoice Summary
  const handlePrintInvoice = () => {
    window.print();
  };

  // Export Selected Invoice or All Invoices to CSV
  const handleExportCSV = (inv?: ReceivingInvoice) => {
    const targetInvoices = inv ? [inv] : filteredInvoices;
    if (targetInvoices.length === 0) return;

    const headers = [
      "Invoice Number",
      "Status",
      "Created Date",
      "Approved Date",
      "Operator",
      "Reference Description",
      "Reference Code",
      "Destination Stock",
      "Customer",
      "Material Type",
      "Expected Qty",
      "Scanned Qty",
      "Difference",
      "Scan Timestamp"
    ];

    const rows: string[][] = [];

    targetInvoices.forEach(i => {
      if (i.items && i.items.length > 0) {
        i.items.forEach(it => {
          const refData = refMap.get(it.reference.toUpperCase());
          rows.push([
            `"${i.invoiceNumber}"`,
            `"${i.status.toUpperCase()}"`,
            `"${i.createdAt}"`,
            `"${i.approvedAt || ''}"`,
            `"${i.operator}"`,
            `"${refData?.description || ''}"`,
            `"${it.reference}"`,
            `"${it.destinationStock || 'Stock 1'}"`,
            `"${refData?.customer || 'Standard'}"`,
            `"${refData?.materialType || it.materialType || 'Mesh'}"`,
            `${it.expectedQty || it.quantity}`,
            `${it.quantity}`,
            `${it.difference || 0}`,
            `"${it.scannedAt || ''}"`
          ]);
        });
      } else {
        rows.push([
          `"${i.invoiceNumber}"`,
          `"${i.status.toUpperCase()}"`,
          `"${i.createdAt}"`,
          `"${i.approvedAt || ''}"`,
          `"${i.operator}"`,
          `"-"`,
          `"-"`,
          `"Stock 1"`,
          `"-"`,
          `"-"`,
          `0`,
          `${i.totalQuantity}`,
          `0`,
          `"${i.createdAt}"`
        ]);
      }
    });

    const csvContent = "data:text/csv;charset=utf-8," + [headers.join(","), ...rows.map(e => e.join(","))].join("\n");
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement("a");
    link.setAttribute("href", encodedUri);
    const fileName = inv 
      ? `Invoice_${inv.invoiceNumber}_Traceability_${getMoroccoTodayDateString()}.csv`
      : `Invoices_Master_Report_${getMoroccoTodayDateString()}.csv`;
    link.setAttribute("download", fileName);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const handleSort = (field: "date" | "invoiceNumber" | "totalQuantity" | "totalBoxes") => {
    if (sortField === field) {
      setSortDirection(prev => (prev === "asc" ? "desc" : "asc"));
    } else {
      setSortField(field);
      setSortDirection("desc");
    }
  };

  const handleClearInvoices = async () => {
    if (!onClearAllInvoices) return;
    const result = await Swal.fire({
      title: "Clear All Invoices Register?",
      text: "Are you sure you want to remove all existing records from this register?",
      icon: "warning",
      showCancelButton: true,
      confirmButtonColor: "#dc2626",
      cancelButtonColor: "#64748b",
      confirmButtonText: "Yes, Clear All Invoices",
      cancelButtonText: "Cancel"
    });

    if (result.isConfirmed) {
      try {
        setIsClearing(true);
        // Mark all current records as deleted locally
        setDeletedInvoiceKeys(prev => {
          const next = new Set(prev);
          unifiedInvoices.forEach(i => {
            if (i.id) next.add(i.id.toUpperCase());
            if (i.invoiceNumber) next.add(i.invoiceNumber.trim().toUpperCase());
          });
          try {
            localStorage.setItem("epp_deleted_invoice_keys", JSON.stringify(Array.from(next)));
          } catch (e) {}
          return next;
        });

        await onClearAllInvoices();
        setSelectedInvoice(null);
        await Swal.fire({
          title: "Invoices Cleared",
          text: "The invoice and return register has been reset.",
          icon: "success",
          timer: 1500,
          showConfirmButton: false
        });
      } catch (err: any) {
        console.error(err);
        await Swal.fire("Error", err?.message || "Failed to clear invoices.", "error");
      } finally {
        setIsClearing(false);
      }
    }
  };

  const handleDeleteSingleInvoice = async (inv: ReceivingInvoice) => {
    if (!onDeleteInvoice) return;
    const result = await Swal.fire({
      title: `Delete Record ${inv.invoiceNumber}?`,
      text: "Are you sure you want to remove this record from the register?",
      icon: "warning",
      showCancelButton: true,
      confirmButtonColor: "#dc2626",
      cancelButtonColor: "#64748b",
      confirmButtonText: "Yes, Delete",
      cancelButtonText: "Cancel"
    });

    if (result.isConfirmed) {
      const idKey = (inv.id || "").trim().toUpperCase();
      const numKey = (inv.invoiceNumber || "").trim().toUpperCase();

      try {
        // 1. Perform backend / database deletion first so failures are never masked
        await onDeleteInvoice(inv.id, inv.invoiceNumber);

        // 2. Track as deleted in local state & localStorage only after Firestore succeeds
        setDeletedInvoiceKeys(prev => {
          const next = new Set(prev);
          if (idKey) next.add(idKey);
          if (numKey) next.add(numKey);
          try {
            localStorage.setItem("epp_deleted_invoice_keys", JSON.stringify(Array.from(next)));
          } catch (e) {}
          return next;
        });

        // 3. If details modal is open for this invoice, close it
        if (selectedInvoice?.id === inv.id || selectedInvoice?.invoiceNumber === inv.invoiceNumber) {
          setSelectedInvoice(null);
        }

        await Swal.fire({
          title: "Record Deleted",
          text: `Record ${inv.invoiceNumber} was successfully removed from the register.`,
          icon: "success",
          timer: 1500,
          showConfirmButton: false
        });
      } catch (err: any) {
        console.error("Delete invoice failed:", err);
        await Swal.fire({
          title: "Deletion Failed",
          text: err?.message || `Could not delete record ${inv.invoiceNumber}. No local override was applied.`,
          icon: "error",
          confirmButtonColor: "#dc2626"
        });
      }
    }
  };

  // Grouped totals for the invoice currently being edited
  const editingInvoiceBreakdown = useMemo(() => {
    if (!editingInvoice || !editingInvoice.items) return [];
    const map = new Map<string, { reference: string; quantity: number; boxes: number }>();
    editingInvoice.items.forEach(item => {
      const ref = (item.reference || "").trim().toUpperCase();
      if (!ref) return;
      const cur = map.get(ref) || { reference: item.reference, quantity: 0, boxes: 0 };
      cur.quantity += (Number(item.quantity) || 0);
      cur.boxes += 1;
      map.set(ref, cur);
    });
    return Array.from(map.values()).sort((a, b) => b.quantity - a.quantity);
  }, [editingInvoice]);

  const handleOpenEditModal = (inv: ReceivingInvoice) => {
    if (inv.status === "cancelled" || inv.status === "reversed") {
      Swal.fire({
        icon: "warning",
        title: "Editing Blocked",
        text: `Cannot modify a ${inv.status.toUpperCase()} invoice.`
      });
      return;
    }
    setOriginalInvoiceForEdit(inv);
    const cloned: ReceivingInvoice = JSON.parse(JSON.stringify(inv));
    if (!cloned.items) cloned.items = [];
    setEditingInvoice(cloned);
    setEditReason("");
    setEditRequestId(`inv-edit-${inv.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  };

  const handleCloseEditModal = () => {
    setEditingInvoice(null);
    setOriginalInvoiceForEdit(null);
    setEditReason("");
    setEditRequestId("");
  };

  const handleEditItemChange = (index: number, field: keyof ScannedInvoiceBox, value: any) => {
    if (!editingInvoice) return;
    const updatedItems = [...editingInvoice.items];
    const item = { ...updatedItems[index] };

    if (field === "quantity" || field === "expectedQty") {
      const numVal = Math.max(0, parseInt(value, 10) || 0);
      item[field] = numVal;
      item.difference = (item.quantity || 0) - (item.expectedQty || 0);
    } else if (field === "reference") {
      const cleanRef = String(value).trim().toUpperCase();
      item.reference = cleanRef;
      const refData = refMap.get(cleanRef);
      if (refData?.materialType) {
        item.materialType = refData.materialType;
      }
    } else {
      (item as any)[field] = value;
    }

    updatedItems[index] = item;
    const totalBoxes = updatedItems.length;
    const totalQuantity = updatedItems.reduce((sum, it) => sum + (Number(it.quantity) || 0), 0);

    setEditingInvoice({
      ...editingInvoice,
      items: updatedItems,
      totalBoxes,
      totalQuantity
    });
  };

  const handleAddEditItem = () => {
    if (!editingInvoice) return;
    const defaultRef = references[0]?.code || "REF-001";
    const refData = refMap.get(defaultRef.toUpperCase());
    const newItem: ScannedInvoiceBox = {
      id: `box-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      boxBarcode: `BOX-${Date.now().toString().slice(-6)}`,
      reference: defaultRef,
      expectedQty: 100,
      quantity: 100,
      difference: 0,
      scannedAt: new Date().toISOString(),
      materialType: refData?.materialType || "Mesh",
      destinationStock: "Stock 1"
    };

    const updatedItems = [...editingInvoice.items, newItem];
    const totalBoxes = updatedItems.length;
    const totalQuantity = updatedItems.reduce((sum, it) => sum + (Number(it.quantity) || 0), 0);

    setEditingInvoice({
      ...editingInvoice,
      items: updatedItems,
      totalBoxes,
      totalQuantity
    });
  };

  const handleRemoveEditItem = (index: number) => {
    if (!editingInvoice) return;
    if (editingInvoice.items.length <= 1) {
      Swal.fire({
        icon: "warning",
        title: "Minimum 1 Box Required",
        text: "An invoice must have at least one scanned box. To remove this entire invoice, use the Delete Invoice action."
      });
      return;
    }

    const updatedItems = editingInvoice.items.filter((_, i) => i !== index);
    const totalBoxes = updatedItems.length;
    const totalQuantity = updatedItems.reduce((sum, it) => sum + (Number(it.quantity) || 0), 0);

    setEditingInvoice({
      ...editingInvoice,
      items: updatedItems,
      totalBoxes,
      totalQuantity
    });
  };

  const handleSaveEditInvoice = async () => {
    if (!editingInvoice || !onUpdateInvoice) return;

    const cleanedInvoiceNumber = editingInvoice.invoiceNumber.trim().toUpperCase();
    if (!cleanedInvoiceNumber) {
      Swal.fire({
        icon: "error",
        title: "Invoice Number Required",
        text: "Please enter a valid Invoice or Delivery Note number."
      });
      return;
    }

    if (!editingInvoice.items || editingInvoice.items.length === 0) {
      Swal.fire({
        icon: "error",
        title: "No Scanned Boxes",
        text: "The invoice must contain at least one box record."
      });
      return;
    }

    for (let i = 0; i < editingInvoice.items.length; i++) {
      const it = editingInvoice.items[i];
      if (!it.reference.trim()) {
        Swal.fire({
          icon: "error",
          title: "Missing Reference",
          text: `Box #${i + 1} has no reference code assigned.`
        });
        return;
      }
      if (it.quantity <= 0) {
        Swal.fire({
          icon: "error",
          title: "Invalid Quantity",
          text: `Box #${i + 1} (${it.reference}) must have a quantity greater than zero.`
        });
        return;
      }
    }

    const cleanReason = editReason.trim();
    if (!cleanReason) {
      Swal.fire({
        icon: "warning",
        title: "Modification Reason Required",
        text: "Please enter a clear reason for modifying this invoice after operator scanning."
      });
      return;
    }

    const isApproved = originalInvoiceForEdit?.status === "approved";
    const confirmRes = await Swal.fire({
      title: "Save Invoice Modifications?",
      html: `
        <div style="text-align: left; font-size: 13px; color: #334155; line-height: 1.5;">
          <p><strong>Invoice Number:</strong> <span style="color: #2563eb;">${cleanedInvoiceNumber}</span></p>
          <p><strong>Total Boxes:</strong> ${editingInvoice.totalBoxes} box(es)</p>
          <p><strong>Total Quantity:</strong> <strong>${editingInvoice.totalQuantity.toLocaleString()} PCS</strong></p>
          <p><strong>Status Label:</strong> <strong>Modified After Scanning</strong></p>
          ${isApproved ? `
            <div style="margin-top: 12px; padding: 10px; background-color: #fef3c7; border: 1px solid #fde68a; border-radius: 8px; color: #92400e; font-size: 12px;">
              <strong>Atomic Stock 1 Synchronization:</strong><br/>
              Because this invoice is already <strong>APPROVED</strong>, only the exact quantity difference (new &minus; previously posted) will be applied to Stock 1 inside an atomic transaction.
            </div>
          ` : `
            <div style="margin-top: 12px; padding: 10px; background-color: #eff6ff; border: 1px solid #bfdbfe; border-radius: 8px; color: #1e3a8a; font-size: 12px;">
              <strong>Pending Approval (Zero Stock Change):</strong><br/>
              Corrected quantities will be saved and original operator scans preserved. Stock 1 will only update when this invoice is approved.
            </div>
          `}
        </div>
      `,
      icon: isApproved ? "warning" : "question",
      showCancelButton: true,
      confirmButtonColor: "#2563eb",
      cancelButtonColor: "#64748b",
      confirmButtonText: "Yes, Save Modifications"
    });

    if (!confirmRes.isConfirmed) return;

    try {
      setIsSavingEdit(true);
      const reqId =
        editRequestId ||
        `inv-edit-${editingInvoice.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const res = await onUpdateInvoice(
        editingInvoice,
        originalInvoiceForEdit || undefined,
        { reason: cleanReason, editRequestId: reqId }
      );

      if (selectedInvoice && selectedInvoice.id === editingInvoice.id) {
        setSelectedInvoice(
          res?.invoice || {
            ...editingInvoice,
            invoiceNumber: cleanedInvoiceNumber,
            modifiedAfterScanning: true,
            modifiedAfterScanningBy: currentUser.fullName,
            modifiedAfterScanningAt: new Date().toISOString()
          }
        );
      }

      handleCloseEditModal();
      Swal.fire({
        icon: "success",
        title: "Invoice Updated",
        text: `Invoice ${cleanedInvoiceNumber} updated and marked "Modified After Scanning".`,
        timer: 2200,
        showConfirmButton: false
      });
    } catch (err: any) {
      Swal.fire({
        icon: "error",
        title: "Save Failed",
        text: err?.message || "Failed to update invoice."
      });
    } finally {
      setIsSavingEdit(false);
    }
  };

  return (
    <div className="space-y-6" id="invoices-workspace-container">
      {/* Manager Controlled Workflow Switcher: Legacy Incoming vs. Safe Excel Mesh Incoming */}
      {isManagerOrSupervisor && (
        <div className="bg-white p-3 rounded-xl border border-slate-200 shadow-2xs flex flex-col sm:flex-row sm:items-center justify-between gap-3" id="invoices-workflow-switcher">
          <div className="flex items-center gap-1.5 bg-slate-100 p-1 rounded-xl font-mono text-xs font-bold">
            <button
              type="button"
              onClick={() => setWorkflowView("legacy")}
              id="invoices-tab-legacy"
              className={`px-3.5 py-2 rounded-lg transition-all cursor-pointer flex items-center gap-2 ${
                workflowView === "legacy"
                  ? "bg-white text-slate-900 shadow-2xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              <FileText className="w-3.5 h-3.5 text-blue-600" />
              <span>Standard Incoming Invoices</span>
            </button>
            <button
              type="button"
              onClick={() => setWorkflowView("excel_mesh")}
              id="invoices-tab-excel-mesh"
              className={`px-3.5 py-2 rounded-lg transition-all cursor-pointer flex items-center gap-2 ${
                workflowView === "excel_mesh"
                  ? "bg-slate-900 text-white shadow-2xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              <FileSpreadsheet className={`w-3.5 h-3.5 ${workflowView === "excel_mesh" ? "text-emerald-400" : "text-emerald-600"}`} />
              <span>Excel Mesh Incoming &amp; Double Verification</span>
              <span className={`px-1.5 py-0.5 rounded text-[10px] ${
                workflowView === "excel_mesh" ? "bg-slate-700 text-emerald-300" : "bg-emerald-100 text-emerald-800"
              }`}>
                {meshExcelInvoices.length}
              </span>
              {excelPendingReviewCount > 0 && (
                <span className="px-1.5 py-0.5 rounded text-[10px] bg-blue-600 text-white animate-pulse">
                  {excelPendingReviewCount} to review
                </span>
              )}
            </button>
          </div>

          <button
            type="button"
            onClick={() => {
              setWorkflowView("excel_mesh");
              setIsExcelUploadModalOpen(true);
            }}
            id="invoices-quick-excel-upload-btn"
            className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold font-mono flex items-center gap-2 shadow-2xs transition-all cursor-pointer shrink-0 active:scale-95"
          >
            <FileSpreadsheet className="w-3.5 h-3.5" />
            <span>+ Import Excel Mesh Invoice</span>
          </button>
        </div>
      )}

      {/* Controlled Excel Mesh Incoming & Blind Verification Panel */}
      {isManagerOrSupervisor && workflowView === "excel_mesh" ? (
        <MeshExcelVerificationPanel
          excelInvoices={meshExcelInvoices}
          references={references}
          currentUser={currentUser}
          onOpenUploadModal={() => setIsExcelUploadModalOpen(true)}
          initialOpenInvoiceId={initialOpenExcelInvoiceId}
          onClearInitialOpenInvoice={onClearInitialOpenExcelInvoice}
        />
      ) : (
      <>
      {/* Top Banner & KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4" id="invoices-kpi-grid">
        
        {/* Total Invoices / Records */}
        <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs flex items-center justify-between" id="kpi-total-invoices">
          <div>
            <div className="text-[10px] font-bold text-slate-500 uppercase tracking-wider font-mono">
              TOTAL INCOMING
            </div>
            <div className="text-2xl font-extrabold text-slate-800 mt-1 font-mono">
              {stats.totalCount}
            </div>
          </div>
          <div className="w-10 h-10 bg-blue-50 text-blue-600 rounded-lg flex items-center justify-center shrink-0">
            <FileText className="w-5 h-5" />
          </div>
        </div>

        {/* Stock 1 (MP Raw Material) */}
        <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs flex items-center justify-between" id="kpi-approved-stock1">
          <div>
            <div className="text-[10px] font-bold text-blue-600 uppercase tracking-wider font-mono">
              STOCK 1 (MP RAW)
            </div>
            <div className="text-2xl font-extrabold text-blue-700 mt-1 font-mono">
              {stats.stock1Qty.toLocaleString()} <span className="text-xs font-semibold text-blue-600">PCS</span>
            </div>
          </div>
          <div className="w-10 h-10 bg-blue-50 text-blue-600 rounded-lg flex items-center justify-center shrink-0">
            <PackageCheck className="w-5 h-5" />
          </div>
        </div>

        {/* Red Cage (ZF S3) */}
        <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs flex items-center justify-between" id="kpi-red-cage-zf">
          <div>
            <div className="text-[10px] font-bold text-rose-600 uppercase tracking-wider font-mono">
              RED CAGE (ZF S3)
            </div>
            <div className="text-2xl font-extrabold text-rose-700 mt-1 font-mono">
              {stats.redCageQty.toLocaleString()} <span className="text-xs font-semibold text-rose-600">PCS</span>
            </div>
          </div>
          <div className="w-10 h-10 bg-rose-50 text-rose-600 rounded-lg flex items-center justify-center shrink-0">
            <RotateCcw className="w-5 h-5" />
          </div>
        </div>

        {/* Precosido (ZF S2) */}
        <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs flex items-center justify-between" id="kpi-precosido-zf">
          <div>
            <div className="text-[10px] font-bold text-teal-600 uppercase tracking-wider font-mono">
              PRECOSIDO (ZF S2)
            </div>
            <div className="text-2xl font-extrabold text-teal-700 mt-1 font-mono">
              {stats.precosidoQty.toLocaleString()} <span className="text-xs font-semibold text-teal-600">PCS</span>
            </div>
          </div>
          <div className="w-10 h-10 bg-teal-50 text-teal-600 rounded-lg flex items-center justify-center shrink-0">
            <Boxes className="w-5 h-5" />
          </div>
        </div>

      </div>

      {/* Control Bar: Search, Filters & Export */}
      <div className="bg-white p-4 rounded-lg border border-slate-200 shadow-sm space-y-3" id="invoices-filter-panel">
        <div className="flex flex-col md:flex-row gap-3 items-stretch md:items-center justify-between">
          
          {/* Search Bar */}
          <div className="relative flex-1 min-w-[240px]">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search invoices, reference, or container (e.g. Red Cage)..."
              className="w-full pl-9 pr-4 py-2 text-xs sm:text-sm bg-slate-50 border border-slate-200 rounded-md focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent font-medium"
              id="invoices-search-input"
            />
            {searchQuery && (
              <button
                onClick={() => setSearchQuery("")}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* Filters & Actions */}
          <div className="flex flex-wrap items-center gap-2">
            
            {/* Flow Filter Pills (Stock 1 MP Raw vs Precosido ZDF S2 vs Red Cage ZDF S3) */}
            <div className="bg-slate-100 p-1 rounded-xl flex items-center gap-1 text-xs font-mono font-bold" id="invoices-source-filter">
              <span className="text-[11px] text-slate-500 px-1.5 flex items-center gap-1">
                <Filter className="w-3 h-3 text-slate-400" />
                Flow:
              </span>
              {([
                { id: "ALL", label: "All" },
                { id: "RAW_MATERIAL", label: "Stock 1 (MP)" },
                { id: "RETURN_ZDF_PRECOSIDO", label: "Precosido (ZF S2)" },
                { id: "RETURN_ZDF_RED_CAGE", label: "Red Cage (ZF S3)" }
              ] as const).map(src => (
                <button
                  key={src.id}
                  onClick={() => setSourceFilter(src.id as any)}
                  id={`invoices-source-btn-${src.id.toLowerCase().replace(/_/g, "-")}`}
                  className={`px-2 py-1 rounded-lg transition-all cursor-pointer ${
                    sourceFilter === src.id
                      ? "bg-white text-slate-900 shadow-2xs font-extrabold"
                      : "text-slate-500 hover:text-slate-800"
                  }`}
                >
                  {src.label}
                </button>
              ))}
            </div>

            {/* Shift Filter Pills */}
            <div className="bg-slate-100 p-1 rounded-xl flex items-center gap-1 text-xs font-mono font-bold" id="invoices-shift-filter">
              <span className="text-[11px] text-slate-500 px-1.5 flex items-center gap-1">
                <Shield className="w-3 h-3 text-slate-400" />
                Shift:
              </span>
              {(["ALL", "SHIFT A", "SHIFT B"] as const).map(op => (
                <button
                  key={op}
                  onClick={() => setShiftFilter(op)}
                  id={`invoices-shift-btn-${op.toLowerCase().replace(/\s+/g, "-")}`}
                  className={`px-2 py-1 rounded-lg transition-all cursor-pointer ${
                    shiftFilter === op
                      ? "bg-white text-slate-900 shadow-2xs font-extrabold"
                      : "text-slate-500 hover:text-slate-800"
                  }`}
                >
                  {op === "ALL" ? "All" : op.replace("SHIFT ", "")}
                </button>
              ))}
            </div>

            {/* Date Filter */}
            <div className="w-36">
              <CustomSelect
                value={dateFilter}
                onChange={(val) => setDateFilter(val as any)}
                options={[
                  { value: "all", label: "All Time" },
                  { value: "today", label: "Today" },
                  { value: "week", label: "Last 7 Days" },
                  { value: "month", label: "Last 30 Days" }
                ]}
              />
            </div>

            {/* Export Master CSV */}
            <button
              onClick={() => handleExportCSV()}
              className="px-3.5 py-2 bg-emerald-700 hover:bg-emerald-800 text-white rounded-md text-xs font-bold flex items-center gap-1.5 transition-all shadow-sm cursor-pointer shrink-0 border border-emerald-800/40"
              title="Export filtered invoices to CSV"
              id="invoices-export-csv-btn"
            >
              <Download className="w-3.5 h-3.5" />
              <span>EXPORT CSV</span>
            </button>

          </div>

        </div>

        {/* Active Filter Indicators */}
        {(searchQuery || dateFilter !== "all" || shiftFilter !== "ALL" || sourceFilter !== "ALL") && (
          <div className="flex items-center gap-2 pt-2 border-t border-slate-100 text-xs text-slate-500">
            <span className="font-semibold text-slate-600">Showing:</span>
            <span>{filteredInvoices.length} of {unifiedInvoices.length} records</span>
            {sourceFilter !== "ALL" && (
              <span className="bg-purple-50 text-purple-700 px-2 py-0.5 rounded text-[11px] font-mono font-bold">
                {sourceFilter === "RAW_MATERIAL" ? "Stock 1 (MP)" : sourceFilter === "RETURN_ZDF_RED_CAGE" ? "Red Cage (ZF S3)" : "Precosido (ZF S2)"}
              </span>
            )}
            {shiftFilter !== "ALL" && (
              <span className="bg-blue-50 text-blue-700 px-2 py-0.5 rounded text-[11px] font-mono font-bold">
                {shiftFilter}
              </span>
            )}
            <button
              onClick={() => {
                setSearchQuery("");
                setSourceFilter("ALL");
                setDateFilter("all");
                setShiftFilter("ALL");
              }}
              className="text-blue-600 hover:underline font-semibold ml-2 cursor-pointer"
            >
              Reset Filters
            </button>
          </div>
        )}
      </div>

      {/* Invoices List Table */}
      <div className="bg-white rounded-lg border border-slate-200 shadow-sm overflow-hidden" id="invoices-table-card">
        
        <div className="p-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 bg-slate-50/50">
          <div className="flex items-center gap-2">
            <FileText className="w-4 h-4 text-blue-600" />
            <h2 className="text-sm font-bold text-slate-800 uppercase tracking-wider">
              {sourceFilter === "RAW_MATERIAL"
                ? "Stock 1 (MP) Raw Material Invoices Register"
                : sourceFilter === "RETURN_ZDF_RED_CAGE"
                ? "Red Cage (Return ZF → Stock 3) Register"
                : sourceFilter === "RETURN_ZDF_PRECOSIDO"
                ? "Precosido (Return ZF → Stock 2) Register"
                : "Incoming Invoices & Returns Register"}
            </h2>
          </div>
          <div className="flex items-center gap-3">
            <div className="text-xs text-slate-500 font-mono">
              {filteredInvoices.length} {filteredInvoices.length === 1 ? 'record' : 'records'}
            </div>
            {invoices.length > 0 && onClearAllInvoices && (currentUser.role === "admin" || currentUser.role === "supervisor") && (
              <button
                onClick={handleClearInvoices}
                disabled={isClearing}
                className="px-3 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 hover:border-rose-300 rounded font-bold text-xs inline-flex items-center gap-1.5 transition-all cursor-pointer shadow-2xs disabled:opacity-50"
                title="Remove all invoice entries from the register"
              >
                <Trash2 className="w-3.5 h-3.5 text-rose-600" />
                <span>{isClearing ? "Clearing..." : "Clear Register"}</span>
              </button>
            )}
          </div>
        </div>

        {filteredInvoices.length === 0 ? (
          <div className="p-12 text-center text-slate-400 space-y-3" id="invoices-empty-state">
            <div className="w-14 h-14 rounded-full bg-slate-100 flex items-center justify-center mx-auto text-slate-400">
              <FileText className="w-7 h-7 stroke-1.5" />
            </div>
            <div className="text-sm font-semibold text-slate-700">No records found matching criteria</div>
            {!(sourceFilter === "RETURN_ZDF_PRECOSIDO" || sourceFilter === "RETURN_ZDF_RED_CAGE") && (
              <p className="text-xs text-slate-500 max-w-sm mx-auto">
                {searchQuery || dateFilter !== "all" || sourceFilter !== "ALL"
                  ? "Try adjusting your search keywords, flow filter, or date filter to view existing records."
                  : "No incoming stock invoices or return records have been recorded yet."}
              </p>
            )}
            {(searchQuery || dateFilter !== "all" || sourceFilter !== "ALL") && (
              <button
                onClick={() => {
                  setSearchQuery("");
                  setSourceFilter("ALL");
                  setDateFilter("all");
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-md transition-colors cursor-pointer border border-blue-200"
              >
                Reset Filters
              </button>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs sm:text-sm border-collapse" id="invoices-master-table">
              <thead>
                <tr className="bg-slate-100/75 border-b border-slate-200 text-[11px] font-bold text-slate-600 uppercase tracking-wider font-mono">
                  
                  <th 
                    className="p-3.5 cursor-pointer hover:bg-slate-200/60 transition-colors select-none"
                    onClick={() => handleSort("invoiceNumber")}
                  >
                    <div className="flex items-center gap-1.5">
                      <span>INVOICE / CONTAINER</span>
                      <ArrowUpDown className="w-3 h-3 text-slate-400" />
                    </div>
                  </th>

                  <th className="p-3.5 select-none">
                    <span>FLOW & TARGET</span>
                  </th>

                  <th 
                    className="p-3.5 cursor-pointer hover:bg-slate-200/60 transition-colors select-none"
                    onClick={() => handleSort("date")}
                  >
                    <div className="flex items-center gap-1.5">
                      <span>DATE & TIME</span>
                      <ArrowUpDown className="w-3 h-3 text-slate-400" />
                    </div>
                  </th>

                  <th className="p-3.5">OPERATOR</th>

                  <th 
                    className="p-3.5 cursor-pointer hover:bg-slate-200/60 transition-colors select-none"
                    onClick={() => handleSort("totalBoxes")}
                  >
                    <div className="flex items-center gap-1.5">
                      <span>SCANNED ITEMS / REFS</span>
                      <ArrowUpDown className="w-3 h-3 text-slate-400" />
                    </div>
                  </th>

                  <th 
                    className="p-3.5 text-right cursor-pointer hover:bg-slate-200/60 transition-colors select-none"
                    onClick={() => handleSort("totalQuantity")}
                  >
                    <div className="flex items-center justify-end gap-1.5">
                      <span>TOTAL QUANTITY</span>
                      <ArrowUpDown className="w-3 h-3 text-slate-400" />
                    </div>
                  </th>

                  <th className="p-3.5 text-center">STATUS</th>

                  <th className="p-3.5 text-right">ACTIONS</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredInvoices.map((inv) => {
                  const itemsCount = inv.items ? inv.items.length : 0;
                  const uniqueRefs = new Set(inv.items?.map(it => it.reference.toUpperCase()) || []);
                  const uniqueRefsCount = uniqueRefs.size;
                  
                  // Reference preview pills
                  const refList = Array.from(uniqueRefs);

                  return (
                    <tr 
                      key={inv.id} 
                      onClick={() => setSelectedInvoice(inv)}
                      className="hover:bg-blue-50/40 cursor-pointer transition-colors group"
                      id={`invoice-row-${inv.invoiceNumber}`}
                    >
                      {/* Invoice Number */}
                      <td className="p-3.5 font-mono font-bold text-slate-900">
                        <div className="flex items-center gap-2">
                          <div className={`w-7 h-7 rounded flex items-center justify-center font-bold text-xs shrink-0 transition-colors ${
                            inv.sourceType === "RETURN_ZDF_RED_CAGE"
                              ? "bg-rose-100 text-rose-700 group-hover:bg-rose-600 group-hover:text-white"
                              : inv.sourceType === "RETURN_ZDF_PRECOSIDO"
                              ? "bg-teal-100 text-teal-700 group-hover:bg-teal-600 group-hover:text-white"
                              : "bg-blue-100/70 text-blue-700 group-hover:bg-blue-600 group-hover:text-white"
                          }`}>
                            {inv.sourceType === "RETURN_ZDF_RED_CAGE" ? (
                              <RotateCcw className="w-3.5 h-3.5" />
                            ) : inv.sourceType === "RETURN_ZDF_PRECOSIDO" ? (
                              <Boxes className="w-3.5 h-3.5" />
                            ) : (
                              <FileText className="w-3.5 h-3.5" />
                            )}
                          </div>
                          <div>
                            <div className="flex items-center gap-1.5">
                              <span className="text-slate-900 font-extrabold group-hover:text-blue-600 transition-colors">
                                {inv.invoiceNumber}
                              </span>
                            </div>
                            {inv.notes && (
                              <div className="text-[10px] text-slate-400 font-sans font-normal truncate max-w-[170px]">
                                {inv.notes.replace(/ZDF/g, "ZF")}
                              </div>
                            )}
                          </div>
                        </div>
                      </td>

                      {/* FLOW & TARGET STOCK */}
                      <td className="p-3.5 whitespace-nowrap">
                        {inv.sourceType === "RETURN_ZDF_RED_CAGE" ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-rose-100 text-rose-800 border border-rose-200">
                            <RotateCcw className="w-3 h-3 text-rose-600" />
                            RED CAGE &bull; S3
                          </span>
                        ) : inv.sourceType === "RETURN_ZDF_PRECOSIDO" ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-teal-100 text-teal-800 border border-teal-200">
                            <RotateCcw className="w-3 h-3 text-teal-600" />
                            PRECOSIDO &bull; S2
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-blue-50 text-blue-800 border border-blue-200">
                            <PackageCheck className="w-3 h-3 text-blue-600" />
                            RAW (MP) &bull; S1
                          </span>
                        )}
                      </td>

                      {/* Date & Time */}
                      <td className="p-3.5 text-slate-600 whitespace-nowrap">
                        <div className="flex items-center gap-1.5 text-xs">
                          <Calendar className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                          <span>{formatSystemDate(inv.createdAt)}</span>
                          <span className="text-slate-400 text-[11px] font-mono">
                            {formatSystemTime(inv.createdAt)}
                          </span>
                        </div>
                      </td>

                      {/* Operator */}
                      <td className="p-3.5 text-slate-700">
                        <div className="flex items-center gap-1.5">
                          <UserIcon className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                          <span className="font-semibold text-xs">{inv.operator}</span>
                        </div>
                      </td>

                      {/* Scanned Items & Refs */}
                      <td className="p-3.5">
                        <div className="space-y-1">
                          <div className="flex items-center gap-2 text-xs font-semibold text-slate-700">
                            <Boxes className="w-3.5 h-3.5 text-slate-400" />
                            <span>{itemsCount} {itemsCount === 1 ? 'box' : 'boxes'}</span>
                            <span className="text-slate-300">•</span>
                            <span className="text-indigo-600 font-mono text-[11px]">{uniqueRefsCount} {uniqueRefsCount === 1 ? 'reference' : 'references'}</span>
                          </div>
                          {refList.length > 0 && (
                            <div className="flex flex-wrap gap-1 max-w-xs">
                              {refList.slice(0, 3).map((refCode) => (
                                <span 
                                  key={refCode} 
                                  className="inline-block px-1.5 py-0.5 bg-slate-100 text-slate-700 rounded text-[10px] font-mono font-medium border border-slate-200"
                                >
                                  {refCode}
                                </span>
                              ))}
                              {refList.length > 3 && (
                                <span className="inline-block px-1.5 py-0.5 bg-slate-100 text-slate-500 rounded text-[10px] font-mono font-medium">
                                  +{refList.length - 3} more
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      </td>

                      {/* Total Quantity */}
                      <td className="p-3.5 text-right font-mono">
                        <span className="inline-block px-2.5 py-1 bg-slate-100 text-slate-900 group-hover:bg-blue-100 group-hover:text-blue-900 rounded font-extrabold text-xs sm:text-sm border border-slate-200 transition-colors">
                          {inv.totalQuantity.toLocaleString()} PCS
                        </span>
                      </td>

                      {/* Status */}
                      <td className="p-3.5 text-center whitespace-nowrap">
                        <div className="inline-flex flex-col items-center gap-1">
                          {inv.status === "approved" && (
                            <span className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-bold border ${
                              inv.sourceType === "RETURN_ZDF_RED_CAGE"
                                ? "bg-rose-50 text-rose-700 border-rose-200"
                                : inv.sourceType === "RETURN_ZDF_PRECOSIDO"
                                ? "bg-teal-50 text-teal-700 border-teal-200"
                                : "bg-emerald-50 text-emerald-700 border-emerald-200"
                            }`}>
                              <CheckCircle2 className="w-3 h-3" />
                              APPROVED &bull; {inv.targetStock === "Stock 3" ? "S3" : inv.targetStock === "Stock 2" ? "S2" : "S1"}
                            </span>
                          )}
                          {inv.status === "pending" && (
                            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-bold bg-amber-50 text-amber-700 border border-amber-200">
                              <Clock className="w-3 h-3 text-amber-600" />
                              PENDING
                            </span>
                          )}
                          {inv.status === "cancelled" && (
                            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-bold bg-rose-50 text-rose-700 border border-rose-200">
                              <XCircle className="w-3 h-3 text-rose-600" />
                              CANCELLED
                            </span>
                          )}
                          {inv.modifiedAfterScanning && (
                            <span
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-300"
                              title={
                                inv.modifiedAfterScanningBy
                                  ? `Modified after scanning by ${inv.modifiedAfterScanningBy}`
                                  : "Modified after scanning"
                              }
                            >
                              <Pencil className="w-2.5 h-2.5 text-amber-600" />
                              Modified After Scanning
                            </span>
                          )}
                        </div>
                      </td>

                      {/* Actions */}
                      <td className="p-3.5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            id={`invoice-btn-details-${inv.invoiceNumber}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedInvoice(inv);
                            }}
                            className="px-2.5 py-1 bg-white hover:bg-blue-50 text-blue-600 border border-blue-200 hover:border-blue-300 rounded font-bold text-xs inline-flex items-center gap-1 shadow-2xs transition-all cursor-pointer active:scale-95"
                            title="View complete scanned breakdown"
                          >
                            <Eye className="w-3.5 h-3.5" />
                            <span>Details</span>
                          </button>
                          {onUpdateInvoice &&
                            (currentUser.role === "admin" || currentUser.role === "supervisor") &&
                            inv.status !== "cancelled" &&
                            inv.status !== "reversed" && (
                            <button
                              type="button"
                              id={`invoice-btn-edit-${inv.invoiceNumber}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                handleOpenEditModal(inv);
                              }}
                              className="px-2.5 py-1 bg-white hover:bg-amber-50 text-amber-700 border border-amber-200 hover:border-amber-300 rounded font-bold text-xs inline-flex items-center gap-1 shadow-2xs transition-all cursor-pointer active:scale-95"
                              title="Modify invoice details and items"
                            >
                              <Pencil className="w-3.5 h-3.5 text-amber-600" />
                              <span>Edit</span>
                            </button>
                          )}
                          {onDeleteInvoice && (currentUser.role === "admin" || currentUser.role === "supervisor") && (
                            <button
                              type="button"
                              id={`invoice-btn-delete-${inv.invoiceNumber}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                handleDeleteSingleInvoice(inv);
                              }}
                              className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded transition-all cursor-pointer border border-transparent hover:border-rose-200 active:scale-95"
                              title="Delete record from register"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Invoice Detail Modal */}
      <AnimatePresence>
        {selectedInvoice && (
          <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-6 z-50 overflow-y-auto">
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              transition={{ duration: 0.15 }}
              className="bg-white w-full max-w-4xl rounded-xl shadow-2xl border border-slate-200 flex flex-col max-h-[90vh] overflow-hidden"
              id="invoice-details-modal"
            >
              {/* Modal Header */}
              <div className="p-5 border-b border-slate-200 bg-slate-900 text-white flex items-center justify-between shrink-0">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-lg bg-blue-600/30 border border-blue-400/40 text-blue-400 flex items-center justify-center font-bold">
                    <FileText className="w-5 h-5" />
                  </div>
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-base sm:text-lg font-bold font-mono text-white">
                        {selectedInvoice.sourceType === "RETURN_ZDF_RED_CAGE" ? "RETURN ZF:" : "INVOICE:"} {selectedInvoice.invoiceNumber}
                      </h2>
                      {selectedInvoice.status === "approved" && (
                        <span className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase border ${
                          selectedInvoice.sourceType === "RETURN_ZDF_RED_CAGE"
                            ? "bg-rose-500/20 text-rose-300 border-rose-500/40"
                            : selectedInvoice.sourceType === "RETURN_ZDF_PRECOSIDO"
                            ? "bg-teal-500/20 text-teal-300 border-teal-500/40"
                            : "bg-emerald-500/20 text-emerald-300 border-emerald-500/40"
                        }`}>
                          APPROVED &bull; {selectedInvoice.targetStock === "Stock 3" ? "IN STOCK 3 (RED CAGE)" : selectedInvoice.targetStock === "Stock 2" ? "IN STOCK 2 (PRECOSIDO)" : "IN STOCK 1"}
                        </span>
                      )}
                      {selectedInvoice.status === "pending" && (
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-amber-500/20 text-amber-300 border border-amber-500/40">
                          PENDING VALIDATION
                        </span>
                      )}
                      {selectedInvoice.status === "cancelled" && (
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-rose-500/20 text-rose-300 border border-rose-500/40">
                          CANCELLED
                        </span>
                      )}
                      {selectedInvoice.modifiedAfterScanning && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-amber-500/25 text-amber-200 border border-amber-400/50">
                          <Pencil className="w-2.5 h-2.5" />
                          Modified After Scanning
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-slate-400 flex items-center gap-3 mt-0.5">
                      <span>Operator: <strong className="text-slate-200">{selectedInvoice.operator}</strong></span>
                      <span>&bull;</span>
                      <span>Registered: {formatSystemTime(selectedInvoice.createdAt)}</span>
                      {selectedInvoice.targetStock && (
                        <>
                          <span>&bull;</span>
                          <span className="text-amber-300 font-mono font-bold">Destination: {selectedInvoice.targetStock}</span>
                        </>
                      )}
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  {selectedInvoice.status === "pending" && canUserValidateInvoice(selectedInvoice) && (
                    <button
                      type="button"
                      onClick={() => handleValidateInvoice(selectedInvoice)}
                      disabled={isValidating}
                      className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white border border-emerald-400/40 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer shadow-sm disabled:opacity-50"
                      title="Validate invoice and commit items into stock"
                      id="btn-validate-invoice-details-header"
                    >
                      {isValidating ? (
                        <>
                          <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                          <span>Validating...</span>
                        </>
                      ) : (
                        <>
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>Validate & Approve</span>
                        </>
                      )}
                    </button>
                  )}
                  {onUpdateInvoice &&
                    (currentUser.role === "admin" || currentUser.role === "supervisor") &&
                    selectedInvoice.status !== "cancelled" &&
                    selectedInvoice.status !== "reversed" && (
                    <button
                      onClick={() => handleOpenEditModal(selectedInvoice)}
                      className="px-2.5 py-1.5 bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-400/40 rounded-lg text-xs font-bold transition-colors flex items-center gap-1.5 cursor-pointer"
                      title="Modify this invoice"
                    >
                      <Pencil className="w-3.5 h-3.5 text-amber-400" />
                      <span>Edit Invoice</span>
                    </button>
                  )}
                  <button
                    onClick={() => handleExportCSV(selectedInvoice)}
                    className="p-2 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg transition-colors cursor-pointer"
                    title="Export Invoice to CSV"
                  >
                    <Download className="w-4 h-4" />
                  </button>
                  <button
                    onClick={() => setSelectedInvoice(null)}
                    className="p-2 bg-slate-800 hover:bg-rose-900/60 text-slate-400 hover:text-white rounded-lg transition-colors cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {/* Modal Body */}
              <div className="p-6 overflow-y-auto space-y-6 flex-1 bg-[#f8fafc]">
                
                {/* Summary Info Header Cards */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <div className="bg-white p-3.5 rounded-lg border border-slate-200 shadow-2xs">
                    <div className="text-[10px] font-bold text-slate-500 uppercase font-mono">TOTAL PCS</div>
                    <div className="text-xl font-extrabold text-blue-600 font-mono mt-0.5">
                      {selectedInvoice.totalQuantity.toLocaleString()}
                    </div>
                  </div>

                  <div className="bg-white p-3.5 rounded-lg border border-slate-200 shadow-2xs">
                    <div className="text-[10px] font-bold text-slate-500 uppercase font-mono">TOTAL ITEMS</div>
                    <div className="text-xl font-extrabold text-slate-800 font-mono mt-0.5">
                      {selectedInvoice.totalBoxes}
                    </div>
                  </div>

                  <div className="bg-white p-3.5 rounded-lg border border-slate-200 shadow-2xs">
                    <div className="text-[10px] font-bold text-slate-500 uppercase font-mono">FLOW & TARGET</div>
                    <div className={`text-xs font-extrabold font-mono mt-1 ${
                      selectedInvoice.sourceType === "RETURN_ZDF_RED_CAGE"
                        ? "text-rose-600"
                        : selectedInvoice.sourceType === "RETURN_ZDF_PRECOSIDO"
                        ? "text-teal-600"
                        : "text-blue-600"
                    }`}>
                      {selectedInvoice.sourceType === "RETURN_ZDF_RED_CAGE"
                        ? "RED CAGE → STOCK 3"
                        : selectedInvoice.sourceType === "RETURN_ZDF_PRECOSIDO"
                        ? "PRECOSIDO → STOCK 2"
                        : "RAW (MP) → STOCK 1"}
                    </div>
                  </div>

                  <div className="bg-white p-3.5 rounded-lg border border-slate-200 shadow-2xs">
                    <div className="text-[10px] font-bold text-slate-500 uppercase font-mono">TRACEABILITY</div>
                    <div className="text-xs font-semibold text-emerald-600 mt-1 flex items-center gap-1">
                      <ShieldCheck className="w-3.5 h-3.5" />
                      <span>Ledger Verified</span>
                    </div>
                  </div>
                </div>

                {/* Individual Scanned Records Table */}
                <div className="bg-white rounded-lg border border-slate-200 shadow-2xs overflow-hidden">
                  <div className="p-3.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Boxes className="w-4 h-4 text-blue-600" />
                      <h3 className="text-xs font-bold text-slate-800 uppercase tracking-wider font-mono">
                        All Scanned Records ({selectedInvoice.items?.length || 0} boxes)
                      </h3>
                    </div>
                  </div>

                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs border-collapse">
                      <thead>
                        <tr className="bg-slate-100/60 border-b border-slate-200 text-[10px] font-bold text-slate-500 uppercase tracking-wider font-mono">
                          <th className="p-3">#</th>
                          <th className="p-3">REFERENCE DESCRIPTION</th>
                          <th className="p-3">REFERENCE</th>
                          <th className="p-3">DESTINATION</th>
                          <th className="p-3 text-right">EXPECTED</th>
                          <th className="p-3 text-right">SCANNED (PCS)</th>
                          <th className="p-3 text-right">DIFFERENCE</th>
                          <th className="p-3">SCAN TIME</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {selectedInvoice.items?.map((item, idx) => {
                          const diff = item.difference || 0;
                          const refData = refMap.get(item.reference.toUpperCase());
                          const refDesc = refData?.description || item.description || "—";
                          return (
                            <tr key={item.id || idx} className="hover:bg-slate-50">
                              <td className="p-3 text-slate-400 font-mono">{idx + 1}</td>
                              <td className="p-3 font-sans font-medium text-slate-800">
                                {refDesc}
                              </td>
                              <td className="p-3 font-mono font-bold text-slate-900">
                                {item.reference}
                              </td>
                              <td className="p-3">
                                {item.destinationStock === "Stock 3" || selectedInvoice.targetStock === "Stock 3" ? (
                                  <span className="px-2 py-0.5 rounded text-[10px] font-bold font-mono uppercase bg-rose-50 text-rose-700 border border-rose-200">
                                    STOCK 3 (RED CAGE)
                                  </span>
                                ) : item.destinationStock === "Stock 2" || selectedInvoice.targetStock === "Stock 2" ? (
                                  <span className="px-2 py-0.5 rounded text-[10px] font-bold font-mono uppercase bg-teal-50 text-teal-700 border border-teal-200">
                                    STOCK 2 (PRECOSIDO)
                                  </span>
                                ) : (
                                  <span className="px-2 py-0.5 rounded text-[10px] font-bold font-mono uppercase bg-blue-50 text-blue-700 border border-blue-200">
                                    STOCK 1 (MP)
                                  </span>
                                )}
                              </td>
                              <td className="p-3 text-right font-mono text-slate-600">
                                {item.expectedQty || item.quantity}
                              </td>
                              <td className="p-3 text-right font-mono font-bold text-slate-900">
                                {item.quantity}
                              </td>
                              <td className="p-3 text-right font-mono">
                                {diff === 0 ? (
                                  <span className="text-slate-400">0</span>
                                ) : diff > 0 ? (
                                  <span className="text-emerald-600 font-bold">+{diff}</span>
                                ) : (
                                  <span className="text-rose-600 font-bold">{diff}</span>
                                )}
                              </td>
                              <td className="p-3 text-slate-500 font-mono text-[11px]">
                                {item.scannedAt ? formatSystemTime(item.scannedAt) : '-'}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                      <tfoot>
                        <tr className="bg-slate-100/90 border-t-2 border-slate-300 text-xs font-bold text-slate-800 font-mono">
                          <td className="p-3 text-slate-500 font-bold uppercase text-[10px]" colSpan={4}>
                            TOTAL SCANNED ({selectedInvoice.items?.length || 0} BOXES &bull; {selectedInvoiceBreakdown.length} UNIQUE REFS)
                          </td>
                          <td className="p-3 text-right font-mono text-slate-600">
                            {selectedInvoice.items?.reduce((sum, it) => sum + (it.expectedQty || it.quantity), 0).toLocaleString()}
                          </td>
                          <td className="p-3 text-right font-mono font-black text-blue-700 text-sm">
                            {selectedInvoice.totalQuantity.toLocaleString()}
                          </td>
                          <td className="p-3 text-right font-mono">
                            {(() => {
                              const totalDiff = selectedInvoice.items?.reduce((sum, it) => sum + (it.difference || 0), 0) || 0;
                              if (totalDiff === 0) return <span className="text-slate-400">0</span>;
                              if (totalDiff > 0) return <span className="text-emerald-600 font-bold">+{totalDiff}</span>;
                              return <span className="text-rose-600 font-bold">{totalDiff}</span>;
                            })()}
                          </td>
                          <td className="p-3 text-slate-400 text-[10px] font-normal">
                            Complete
                          </td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                </div>

                {/* TOTAL SUMMARY BY REFERENCE (Under the Scanned Records) */}
                <div id="invoice-totals-by-reference" className="space-y-4">
                  {/* Detailed Cards Breakdown Grid */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {selectedInvoiceBreakdown.map((breakdown) => (
                      <div 
                        key={`card-${breakdown.reference}`}
                        className="bg-white p-3.5 rounded-xl border border-slate-200 hover:border-blue-300 transition-all shadow-2xs flex flex-col justify-between gap-2"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <div className="flex items-center gap-1.5">
                              <span className="font-mono font-extrabold text-sm text-slate-900">
                                {breakdown.reference}
                              </span>
                              <span className="text-xs font-mono font-bold text-slate-400">=&gt;</span>
                              <span className="text-xs font-mono font-black text-blue-700 bg-blue-50 px-2 py-0.5 rounded border border-blue-200">
                                {breakdown.totalQuantity.toLocaleString()} pcs
                              </span>
                            </div>
                            <p className="text-xs text-slate-500 mt-1 line-clamp-1 font-medium">
                              {breakdown.description || refMap.get(breakdown.reference.toUpperCase())?.description || "—"}
                            </p>
                          </div>
                          <div className="text-right shrink-0">
                            <span className="text-[10px] font-mono uppercase font-bold text-slate-400 block">Boxes</span>
                            <span className="text-xs font-mono font-bold text-slate-700 bg-slate-100 px-2 py-0.5 rounded border border-slate-200 inline-block mt-0.5">
                              {breakdown.boxCount}
                            </span>
                          </div>
                        </div>

                        <div className="pt-2 border-t border-slate-100 flex items-center justify-between text-[11px] font-mono text-slate-500">
                          <span>Customer: <strong className="text-slate-700">{breakdown.customer}</strong></span>
                          <span>Avg/Box: <strong className="text-slate-700">{Math.round(breakdown.totalQuantity / breakdown.boxCount)} pcs</strong></span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Audit Trail & History Records */}
                <div className="bg-white rounded-lg border border-slate-200 shadow-2xs p-4 space-y-3" id="invoice-traceability-audit">
                  <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                    <div className="flex items-center gap-2">
                      <ShieldCheck className="w-4 h-4 text-emerald-600" />
                      <h4 className="text-xs font-bold text-slate-800 uppercase tracking-wider font-mono">
                        Audit Trail & History Records
                      </h4>
                    </div>
                    <span className="text-[10px] font-mono text-slate-400">ID: {selectedInvoice.id}</span>
                  </div>
                  
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                    <div className="bg-slate-50 p-2.5 rounded border border-slate-200/80">
                      <div className="text-[10px] font-mono text-slate-500 font-bold uppercase">OPERATION TYPE</div>
                      <div className="font-extrabold text-slate-800 font-mono mt-0.5">
                        {selectedInvoice.sourceType === "RETURN_ZDF_RED_CAGE"
                          ? "RED CAGE (ZDF RETURN)"
                          : selectedInvoice.sourceType === "RETURN_ZDF_PRECOSIDO"
                          ? "PRECOSIDO (ZDF RETURN)"
                          : "RAW MATERIAL (INCOMING)"}
                      </div>
                    </div>

                    <div className="bg-slate-50 p-2.5 rounded border border-slate-200/80">
                      <div className="text-[10px] font-mono text-slate-500 font-bold uppercase">TARGET INVENTORY</div>
                      <div className="font-extrabold text-slate-800 font-mono mt-0.5">
                        {selectedInvoice.targetStock || "Stock 1 (Warehouse)"}
                      </div>
                    </div>

                    <div className="bg-slate-50 p-2.5 rounded border border-slate-200/80">
                      <div className="text-[10px] font-mono text-slate-500 font-bold uppercase">REGISTERED OPERATOR</div>
                      <div className="font-extrabold text-slate-800 font-mono mt-0.5">
                        {selectedInvoice.operator} ({formatSystemDate(selectedInvoice.createdAt)} {formatSystemTime(selectedInvoice.createdAt)})
                      </div>
                    </div>
                  </div>

                  {selectedInvoice.notes && (
                    <div className="text-xs bg-slate-50 p-2.5 rounded border border-slate-200/80 font-mono text-slate-600">
                      <span className="font-bold text-slate-700">Notes / Audit Remarks:</span> {selectedInvoice.notes}
                    </div>
                  )}

                  {selectedInvoice.modifiedAfterScanning && (
                    <div className="space-y-2 pt-2 border-t border-slate-200">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="font-mono font-bold text-amber-800 uppercase">
                          Modified After Scanning &mdash; Audit History
                        </span>
                        {typeof selectedInvoice.originalScannedTotalQuantity === "number" && (
                          <span className="font-mono text-[11px] text-slate-600">
                            Original Operator Scan:{" "}
                            <strong>{selectedInvoice.originalScannedTotalQuantity.toLocaleString()} PCS</strong>
                            {" → "}Current:{" "}
                            <strong className="text-amber-900">{selectedInvoice.totalQuantity.toLocaleString()} PCS</strong>
                          </span>
                        )}
                      </div>

                      {selectedInvoice.modificationHistory && selectedInvoice.modificationHistory.length > 0 ? (
                        <div className="border border-amber-200 bg-amber-50/40 rounded-lg divide-y divide-amber-200/70 text-xs">
                          {selectedInvoice.modificationHistory.map((mod) => (
                            <div key={mod.id} className="p-2.5 space-y-1">
                              <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px]">
                                <span className="font-bold text-slate-900">
                                  {mod.modifiedBy} &bull;{" "}
                                  <span className="text-amber-800 uppercase">
                                    {mod.invoiceStatusAtEdit === "approved" ? "Post-Approval Stock Adjustment" : "Pending Approval Correction"}
                                  </span>
                                </span>
                                <span className="text-slate-500">
                                  {formatSystemDate(mod.modifiedAt)} {formatSystemTime(mod.modifiedAt)}
                                </span>
                              </div>
                              <div className="text-[11px] text-slate-700">
                                Reason: <strong>{mod.reason}</strong>
                              </div>
                              {mod.changes.length > 0 && (
                                <div className="space-y-1 pt-0.5 font-mono text-[11px]">
                                  {mod.changes.map((ch, i) => (
                                    <div key={`${mod.id}-${i}`} className="text-slate-800 flex flex-wrap items-center gap-x-2">
                                      <span>
                                        <strong>{ch.reference}</strong> ({ch.destinationStock}):
                                      </span>
                                      {typeof ch.originalScannedQty === "number" && (
                                        <span className="text-slate-500">
                                          Orig: {ch.originalScannedQty}
                                        </span>
                                      )}
                                      {typeof ch.previousApprovedQty === "number" && (
                                        <span className="text-slate-500">
                                          Prev Approved: {ch.previousApprovedQty}
                                        </span>
                                      )}
                                      <span>
                                        {ch.oldQty} &rarr; <strong>{ch.newQty} PCS</strong> (
                                        <span className={ch.delta < 0 ? "text-rose-700 font-bold" : "text-emerald-700 font-bold"}>
                                          {ch.delta > 0 ? `+${ch.delta}` : ch.delta}
                                        </span>
                                        )
                                      </span>
                                      <span className="text-slate-600">
                                        {typeof ch.stockBefore === "number" && typeof ch.stockAfter === "number"
                                          ? `Stock: ${ch.stockBefore} → ${ch.stockAfter}`
                                          : "Pending Approval (0 stock change)"}
                                      </span>
                                    </div>
                                  ))}
                                </div>
                              )}
                              {mod.transactionIds && mod.transactionIds.length > 0 && (
                                <div className="text-[10px] font-mono text-slate-500 pt-0.5">
                                  Stock Movement Ref: {mod.transactionIds.join(", ")}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="text-[11px] font-mono text-amber-800 bg-amber-50/50 border border-amber-200 rounded p-2">
                          Modified after scanning by {selectedInvoice.modifiedAfterScanningBy || "Manager"}
                          {selectedInvoice.modifiedAfterScanningAt
                            ? ` at ${formatSystemDate(selectedInvoice.modifiedAfterScanningAt)} ${formatSystemTime(selectedInvoice.modifiedAfterScanningAt)}`
                            : ""}
                          .
                        </div>
                      )}
                    </div>
                  )}
                </div>

              </div>

              {/* Modal Footer */}
              <div className="p-4 border-t border-slate-200 bg-white flex items-center justify-between shrink-0">
                <div className="text-xs text-slate-500">
                  EPP Inventory Control &bull; Stock 1 Receiving System
                </div>
                <div className="flex items-center gap-2">
                  {onUpdateInvoice &&
                    (currentUser.role === "admin" || currentUser.role === "supervisor") &&
                    selectedInvoice.status !== "cancelled" &&
                    selectedInvoice.status !== "reversed" && (
                    <button
                      onClick={() => handleOpenEditModal(selectedInvoice)}
                      className="px-3 py-1.5 bg-amber-50 hover:bg-amber-100 text-amber-800 font-bold text-xs rounded transition-colors flex items-center gap-1.5 cursor-pointer border border-amber-300 shadow-2xs"
                    >
                      <Pencil className="w-3.5 h-3.5 text-amber-600" />
                      <span>Edit Invoice</span>
                    </button>
                  )}
                  {onDeleteInvoice && (currentUser.role === "admin" || currentUser.role === "supervisor") && (
                    <button
                      type="button"
                      id="modal-delete-invoice-btn"
                      onClick={() => handleDeleteSingleInvoice(selectedInvoice)}
                      className="px-3 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-700 font-bold text-xs rounded transition-all flex items-center gap-1.5 cursor-pointer border border-rose-200 active:scale-95"
                    >
                      <Trash2 className="w-3.5 h-3.5 text-rose-600" />
                      <span>Delete Invoice</span>
                    </button>
                  )}
                  <button
                    onClick={() => handleExportCSV(selectedInvoice)}
                    className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs rounded transition-colors flex items-center gap-1.5 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Download CSV</span>
                  </button>
                  <button
                    onClick={() => setSelectedInvoice(null)}
                    className="px-4 py-1.5 bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs rounded transition-colors cursor-pointer"
                  >
                    Close
                  </button>
                </div>
              </div>

            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Edit Invoice Modal */}
      <AnimatePresence>
        {editingInvoice && (
          <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-6 z-50 overflow-y-auto">
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              transition={{ duration: 0.15 }}
              className="bg-white w-full max-w-4xl rounded-xl shadow-2xl border border-slate-200 flex flex-col max-h-[92vh] overflow-hidden"
              id="invoice-edit-modal"
            >
              {/* Modal Header */}
              <div className="p-5 border-b border-slate-200 bg-slate-900 text-white flex items-center justify-between shrink-0">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-lg bg-amber-500/20 border border-amber-400/40 text-amber-400 flex items-center justify-center font-bold">
                    <Pencil className="w-5 h-5" />
                  </div>
                  <div>
                    <div className="flex items-center gap-2">
                      <h2 className="text-base sm:text-lg font-bold font-mono text-white">
                        MODIFY INVOICE
                      </h2>
                      {editingInvoice.status === "approved" && (
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">
                          APPROVED &bull; STOCK 1 SYNC ACTIVE
                        </span>
                      )}
                      {editingInvoice.status === "pending" && (
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-amber-500/20 text-amber-300 border border-amber-500/40">
                          PENDING
                        </span>
                      )}
                      {editingInvoice.status === "cancelled" && (
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-rose-500/20 text-rose-300 border border-rose-500/40">
                          CANCELLED
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                <button
                  onClick={handleCloseEditModal}
                  className="p-2 bg-slate-800 hover:bg-rose-900/60 text-slate-400 hover:text-white rounded-lg transition-colors cursor-pointer"
                  title="Close edit modal"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {/* Modal Body */}
              <div className="p-6 overflow-y-auto space-y-6 flex-1 bg-[#f8fafc]">
                
                {/* Primary Meta Fields: Invoice # & Operator */}
                <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1.5 font-mono">
                        Invoice / Note Number *
                      </label>
                      <div className="relative">
                        <FileText className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                        <input
                          type="text"
                          value={editingInvoice.invoiceNumber}
                          onChange={(e) => setEditingInvoice({ ...editingInvoice, invoiceNumber: e.target.value.toUpperCase() })}
                          placeholder="e.g. INV-2024-001"
                          className="w-full pl-9 pr-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-mono font-bold text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:bg-white transition-all uppercase"
                        />
                      </div>
                    </div>

                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 uppercase tracking-wider mb-1.5 font-mono">
                        Operator / Receiving Agent *
                      </label>
                      <div className="relative">
                        <UserIcon className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                        <input
                          type="text"
                          value={editingInvoice.operator}
                          onChange={(e) => setEditingInvoice({ ...editingInvoice, operator: e.target.value })}
                          placeholder="Operator name"
                          className="w-full pl-9 pr-3 py-2 bg-slate-50 border border-slate-200 rounded-lg font-medium text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:bg-white transition-all"
                        />
                      </div>
                    </div>
                  </div>
                </div>

                {/* Items & Scanned Boxes Table */}
                <div className="bg-white rounded-xl border border-slate-200 shadow-2xs overflow-hidden">
                  <div className="p-4 border-b border-slate-200 bg-slate-50/70 flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Boxes className="w-4 h-4 text-blue-600" />
                      <span className="text-xs font-bold text-slate-800 uppercase tracking-wider font-mono">
                        Scanned Boxes ({editingInvoice.items.length})
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={handleAddEditItem}
                      className="px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer shadow-2xs"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Add Box</span>
                    </button>
                  </div>

                  <div className="overflow-x-auto max-h-72">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead className="bg-slate-100/70 text-slate-600 font-bold border-b border-slate-200 uppercase font-mono tracking-wider sticky top-0 z-10">
                        <tr>
                          <th className="p-2.5 w-12 text-center">#</th>
                          <th className="p-2.5 min-w-[180px]">Reference Code</th>
                          <th className="p-2.5 w-36">Destination</th>
                          <th className="p-2.5 w-24 text-right">Actual (PCS)</th>
                          <th className="p-2.5 w-24 text-right">Expected</th>
                          <th className="p-2.5 w-16 text-center">Diff</th>
                          <th className="p-2.5 w-14 text-center">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {editingInvoice.items.map((item, idx) => {
                          const diff = (item.quantity || 0) - (item.expectedQty || 0);
                          const refData = refMap.get(item.reference.toUpperCase());

                          return (
                            <tr key={item.id || idx} className="hover:bg-slate-50/80 transition-colors">
                              <td className="p-2.5 text-center font-mono text-slate-400 font-bold">
                                {idx + 1}
                              </td>

                              <td className="p-2.5">
                                <select
                                  value={item.reference}
                                  onChange={(e) => handleEditItemChange(idx, "reference", e.target.value)}
                                  className="w-full px-2 py-1.5 bg-white border border-slate-200 rounded font-mono font-bold text-xs text-slate-800 focus:outline-none focus:ring-1 focus:ring-blue-500 cursor-pointer"
                                >
                                  {references.map((r) => (
                                    <option key={r.code} value={r.code}>
                                      {r.code} - {r.description || r.customer || "Reference"}
                                    </option>
                                  ))}
                                  {!references.some((r) => r.code === item.reference) && (
                                    <option value={item.reference}>{item.reference}</option>
                                  )}
                                </select>
                                {refData?.customer && (
                                  <div className="text-[10px] text-slate-400 mt-0.5">
                                    Customer: {refData.customer} &bull; {refData.materialType || "Mesh"}
                                  </div>
                                )}
                              </td>

                              <td className="p-2.5">
                                <select
                                  value={item.destinationStock || "Stock 1"}
                                  onChange={(e) => handleEditItemChange(idx, "destinationStock", e.target.value)}
                                  className="w-full px-2 py-1.5 bg-white border border-slate-200 rounded font-mono font-bold text-xs text-slate-800 focus:outline-none focus:ring-1 focus:ring-blue-500 cursor-pointer"
                                >
                                  <option value="Stock 1">STOCK 1</option>
                                  <option value="Stock 2">STOCK 2</option>
                                  <option value="Stock 3">STOCK 3</option>
                                </select>
                              </td>

                              <td className="p-2.5 text-right">
                                <input
                                  type="number"
                                  min="1"
                                  value={item.quantity}
                                  onChange={(e) => handleEditItemChange(idx, "quantity", e.target.value)}
                                  className="w-full px-2 py-1.5 bg-white border border-slate-200 rounded font-mono font-bold text-xs text-blue-600 text-right focus:outline-none focus:ring-1 focus:ring-blue-500"
                                />
                              </td>

                              <td className="p-2.5 text-right">
                                <input
                                  type="number"
                                  min="0"
                                  value={item.expectedQty}
                                  onChange={(e) => handleEditItemChange(idx, "expectedQty", e.target.value)}
                                  className="w-full px-2 py-1.5 bg-white border border-slate-200 rounded font-mono text-xs text-slate-700 text-right focus:outline-none focus:ring-1 focus:ring-blue-500"
                                />
                              </td>

                              <td className="p-2.5 text-center font-mono">
                                {diff === 0 ? (
                                  <span className="px-1.5 py-0.5 bg-slate-100 text-slate-600 rounded text-[10px] font-bold">
                                    0
                                  </span>
                                ) : diff > 0 ? (
                                  <span className="px-1.5 py-0.5 bg-emerald-50 text-emerald-700 rounded text-[10px] font-bold border border-emerald-200">
                                    +{diff}
                                  </span>
                                ) : (
                                  <span className="px-1.5 py-0.5 bg-rose-50 text-rose-700 rounded text-[10px] font-bold border border-rose-200">
                                    {diff}
                                  </span>
                                )}
                              </td>

                              <td className="p-2.5 text-center">
                                <button
                                  type="button"
                                  onClick={() => handleRemoveEditItem(idx)}
                                  className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded transition-colors cursor-pointer border border-transparent hover:border-rose-200"
                                  title="Remove this box"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Total by Reference Summary (Live Breakdown) */}
                <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Layers className="w-4 h-4 text-blue-600" />
                      <span className="text-xs font-bold text-slate-800 uppercase tracking-wider font-mono">
                        TOTAL BY REFERENCE
                      </span>
                    </div>
                    <div className="text-xs font-mono text-slate-500">
                      Total: <strong className="text-blue-600">{editingInvoice.totalQuantity.toLocaleString()} PCS</strong> across <strong className="text-slate-700">{editingInvoice.totalBoxes} boxes</strong>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2.5">
                    {editingInvoiceBreakdown.map((item) => (
                      <div
                        key={item.reference}
                        className="bg-slate-50 p-2.5 rounded-lg border border-slate-200 flex items-center justify-between"
                      >
                        <div>
                          <div className="font-mono font-bold text-xs text-slate-800">
                            {item.reference}
                          </div>
                          <div className="text-[10px] text-slate-500">
                            {item.boxes} {item.boxes === 1 ? 'box' : 'boxes'}
                          </div>
                        </div>
                        <div className="text-right">
                          <div className="font-mono font-bold text-sm text-blue-600">
                            {item.quantity.toLocaleString()} pcs
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Required Modification Reason for Audit Trail */}
                <div className="bg-amber-50/70 p-4 rounded-xl border border-amber-200 space-y-2">
                  <label
                    htmlFor="edit-invoice-reason-input"
                    className="block text-xs font-bold text-amber-900 uppercase tracking-wider font-mono"
                  >
                    Reason for Modification After Scanning *
                  </label>
                  <input
                    id="edit-invoice-reason-input"
                    type="text"
                    value={editReason}
                    onChange={(e) => setEditReason(e.target.value)}
                    placeholder="e.g. Operator scanned duplicate box / wrong piece count"
                    className="w-full px-3 py-2 bg-white border border-amber-300 rounded-lg text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-amber-500/30"
                  />
                  <div className="text-[11px] text-amber-800">
                    Original operator scan quantities are preserved permanently. This invoice will be labeled <strong>Modified After Scanning</strong>.
                  </div>
                </div>

              </div>

              {/* Modal Footer */}
              <div className="p-4 border-t border-slate-200 bg-white flex items-center justify-between shrink-0">
                <div className="text-xs text-slate-500">
                  Ready to update invoice &bull; Stock 1 Receiving System
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleCloseEditModal}
                    className="px-4 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs rounded transition-colors cursor-pointer"
                    disabled={isSavingEdit}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={handleSaveEditInvoice}
                    disabled={isSavingEdit}
                    className="px-4 py-1.5 bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white font-bold text-xs rounded transition-colors flex items-center gap-1.5 cursor-pointer shadow-sm"
                  >
                    {isSavingEdit ? (
                      <>
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                        <span>Saving Changes...</span>
                      </>
                    ) : (
                      <>
                        <Save className="w-3.5 h-3.5" />
                        <span>Save Modifications</span>
                      </>
                    )}
                  </button>
                </div>
              </div>

            </motion.div>
          </div>
        )}
      </AnimatePresence>
      </>
      )}

      {/* Manager Excel Mesh Incoming Upload & Preview Modal */}
      {isManagerOrSupervisor && (
        <MeshExcelIncomingModal
          isOpen={isExcelUploadModalOpen}
          onClose={() => setIsExcelUploadModalOpen(false)}
          references={references}
          currentUser={currentUser}
          onSuccess={() => setWorkflowView("excel_mesh")}
        />
      )}

    </div>
  );
}
