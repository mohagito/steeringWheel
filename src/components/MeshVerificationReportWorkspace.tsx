import React, { useState, useEffect, useMemo, useCallback } from "react";
import {
  FileSpreadsheet,
  FileBarChart2,
  Search,
  Download,
  Printer,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Clock,
  ArrowLeft,
  ShieldCheck,
  Package,
  Calendar,
  User as UserIcon,
  Layers,
  XCircle,
  Eye,
  Lock,
  FileDown,
  Pencil
} from "lucide-react";
import Swal from "sweetalert2";
import {
  Reference,
  User,
  InventoryTransaction,
  MeshExcelInvoicePublic,
  MeshExcelInvoicePrivate,
  MeshExcelComparisonRow
} from "../types";
import {
  fetchManagerExpectedInvoice,
  computeMeshExcelComparison,
  recoverPartialMeshExcelStockPosting,
  editPostedMeshExcelReferenceQuantity
} from "../services/meshExcelWorkflowService";
import { formatSystemDateTime, getMoroccoTodayDateString } from "../utils/timeUtils";
import {
  downloadMeshVerificationInvoicePdf,
  EPP_NATUR_LOGO_PATH
} from "../services/meshVerificationPdfReport";

interface MeshVerificationReportWorkspaceProps {
  meshExcelInvoices: MeshExcelInvoicePublic[];
  references: Reference[];
  transactions: InventoryTransaction[];
  currentUser: User;
  onNavigateToInvoices?: () => void;
}

interface ReportLineRow {
  reference: string;
  description: string;
  excelQty: number;
  scannedQty: number;
  difference: number;
  addedToStock1: number;
  stock1Before: number | null;
  stock1After: number | null;
  boxCount: number;
  status: MeshExcelComparisonRow["status"];
  modifiedAfterScanning?: boolean;
  originalScannedQty?: number;
}

interface ComputedInvoiceReport {
  pub: MeshExcelInvoicePublic;
  priv: MeshExcelInvoicePrivate | null;
  excelTotalQty: number;
  excelRefCount: number;
  scannedTotalQty: number;
  scannedBoxCount: number;
  difference: number;
  addedToStock1: number;
  isStockPosted: boolean;
  isExactMatch: boolean;
  hasDiscrepancy: boolean;
  needsRecovery: boolean;
  lines: ReportLineRow[];
}

function escapeCsvCell(val: string | number | null | undefined): string {
  const str = val === null || val === undefined ? "" : String(val);
  return `"${str.replace(/"/g, '""')}"`;
}

function triggerCsvDownload(filename: string, headers: string[], rows: (string | number | null | undefined)[][]) {
  const csvLines = [
    headers.map(escapeCsvCell).join(","),
    ...rows.map((row) => row.map(escapeCsvCell).join(","))
  ];
  const blob = new Blob(["\uFEFF" + csvLines.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export default function MeshVerificationReportWorkspace({
  meshExcelInvoices,
  references,
  transactions,
  currentUser,
  onNavigateToInvoices
}: MeshVerificationReportWorkspaceProps) {
  const isManagerOrSupervisor =
    currentUser.role === "admin" || currentUser.role === "supervisor";

  const [privateMap, setPrivateMap] = useState<Record<string, MeshExcelInvoicePrivate | null>>({});
  const [loadingPrivateMap, setLoadingPrivateMap] = useState(false);
  const [selectedInvoiceId, setSelectedInvoiceId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<
    "ALL" | "POSTED" | "EXACT_MATCH" | "DISCREPANCY" | "PENDING" | "RECOVERY"
  >("ALL");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [recoveringId, setRecoveringId] = useState<string | null>(null);
  const [downloadingPdfId, setDownloadingPdfId] = useState<string | null>(null);
  const [editingRefKey, setEditingRefKey] = useState<string | null>(null);

  // Build quick transaction lookup by ID for exact Stock 1 Before -> After audit traceability
  const txById = useMemo(() => {
    const map = new Map<string, InventoryTransaction>();
    for (const tx of transactions) {
      if (tx.id) map.set(tx.id, tx);
    }
    return map;
  }, [transactions]);

  const loadAllPrivateDocs = useCallback(
    async (forceRefresh = false) => {
      if (!isManagerOrSupervisor || meshExcelInvoices.length === 0) return;
      const targets = forceRefresh
        ? meshExcelInvoices
        : meshExcelInvoices.filter((inv) => !(inv.id in privateMap));
      if (targets.length === 0) return;

      setLoadingPrivateMap(true);
      try {
        const entries = await Promise.all(
          targets.map(async (inv) => {
            try {
              const priv = await fetchManagerExpectedInvoice(inv.id, currentUser);
              return [inv.id, priv] as const;
            } catch {
              return [inv.id, null] as const;
            }
          })
        );
        setPrivateMap((prev) => {
          const next = { ...prev };
          for (const [id, doc] of entries) {
            next[id] = doc;
          }
          return next;
        });
      } finally {
        setLoadingPrivateMap(false);
      }
    },
    [isManagerOrSupervisor, meshExcelInvoices, currentUser, privateMap]
  );

  // Automatically fetch private expected/posting documents for any invoice not yet cached,
  // and refresh a selected invoice whenever its status or stockPosted flag changes.
  const invoiceSignature = useMemo(
    () =>
      meshExcelInvoices
        .map((i) => `${i.id}:${i.status}:${i.stockPosted ? 1 : 0}:${i.latestAttemptNumber || 0}`)
        .join("|"),
    [meshExcelInvoices]
  );

  useEffect(() => {
    if (!isManagerOrSupervisor || meshExcelInvoices.length === 0) return;
    let cancelled = false;
    setLoadingPrivateMap(true);
    Promise.all(
      meshExcelInvoices.map(async (inv) => {
        try {
          const priv = await fetchManagerExpectedInvoice(inv.id, currentUser);
          return [inv.id, priv] as const;
        } catch {
          return [inv.id, null] as const;
        }
      })
    )
      .then((entries) => {
        if (cancelled) return;
        const next: Record<string, MeshExcelInvoicePrivate | null> = {};
        for (const [id, doc] of entries) {
          next[id] = doc;
        }
        setPrivateMap(next);
      })
      .finally(() => {
        if (!cancelled) setLoadingPrivateMap(false);
      });
    return () => {
      cancelled = true;
    };
  }, [invoiceSignature, isManagerOrSupervisor, currentUser]);

  // Compute complete reconciliation report for every Excel invoice
  const allReports = useMemo<ComputedInvoiceReport[]>(() => {
    return meshExcelInvoices.map((pub) => {
      const priv = privateMap[pub.id] || null;
      const latestAttempt = pub.latestVerification || null;
      const isStockPosted =
        pub.stockPosted === true ||
        pub.status === "stock_posted" ||
        pub.status === "approved" ||
        priv?.stockPostingStatus === "posted";
      const needsRecovery =
        !isStockPosted &&
        (pub.status === "needs_review" ||
          pub.status === "stock_posting" ||
          priv?.stockPostingStatus === "partial_failure" ||
          priv?.stockPostingStatus === "posting");

      const expectedLines = priv?.expectedLines || [];
      const comparison = computeMeshExcelComparison(expectedLines, latestAttempt, references);

      // Map posted per-reference records (from private doc + fallback to matching transactions)
      const postedByRef = new Map<
        string,
        { addedQty: number; stock1Before: number | null; stock1After: number | null }
      >();
      for (const rec of priv?.postedReferences || []) {
        const code = rec.reference.trim().toUpperCase();
        postedByRef.set(code, {
          addedQty: Number(rec.addedQty) || 0,
          stock1Before: typeof rec.stock1Before === "number" ? rec.stock1Before : null,
          stock1After: typeof rec.stock1After === "number" ? rec.stock1After : null
        });
      }

      // Also cross-check stockOperationIds if postedReferences was empty (legacy approved docs)
      if (postedByRef.size === 0 && priv?.stockOperationIds && priv.stockOperationIds.length > 0) {
        for (const opId of priv.stockOperationIds) {
          const tx = txById.get(opId);
          if (tx && tx.reference) {
            const code = tx.reference.trim().toUpperCase();
            postedByRef.set(code, {
              addedQty: Number(tx.quantity) || 0,
              stock1Before: typeof tx.stock1Before === "number" ? tx.stock1Before : null,
              stock1After: typeof tx.stock1After === "number" ? tx.stock1After : null
            });
          }
        }
      }

      const approvedByRef = new Map<string, number>();
      for (const appLine of priv?.approvedLines || []) {
        approvedByRef.set(appLine.reference.trim().toUpperCase(), Number(appLine.approvedQty) || 0);
      }

      const adjustedMap = pub.adjustedReferenceTotals || {};
      const latestAdjByRef = new Map<string, { stock1Before: number; stock1After: number }>();
      for (const adj of pub.postScanAdjustments || []) {
        const code = adj.reference.trim().toUpperCase();
        latestAdjByRef.set(code, {
          stock1Before: adj.stock1Before,
          stock1After: adj.stock1After
        });
      }

      const lines: ReportLineRow[] = comparison.rows.map((row) => {
        const code = row.reference.trim().toUpperCase();
        const postedInfo = postedByRef.get(code);
        const hasAdjusted = typeof adjustedMap[code] === "number";
        const latestAdj = latestAdjByRef.get(code);

        let initialAdded = 0;
        if (postedInfo) {
          initialAdded = postedInfo.addedQty;
        } else if (isStockPosted) {
          initialAdded = approvedByRef.get(code) ?? row.verifiedQty;
        }

        const effectiveQty = hasAdjusted ? adjustedMap[code] : row.verifiedQty;
        const addedToStock1 = hasAdjusted ? adjustedMap[code] : initialAdded;
        const effectiveDiff = effectiveQty - row.expectedQty;

        let effectiveStatus: MeshExcelComparisonRow["status"] = row.status;
        if (hasAdjusted) {
          if (row.expectedQty === 0 && effectiveQty > 0) effectiveStatus = "unexpected";
          else if (effectiveQty === row.expectedQty) effectiveStatus = "match";
          else if (effectiveQty === 0 && row.expectedQty > 0) effectiveStatus = "missing";
          else if (effectiveQty < row.expectedQty) effectiveStatus = "insufficient";
          else effectiveStatus = "excess";
        }

        const stock1Before = postedInfo?.stock1Before ?? latestAdj?.stock1Before ?? null;
        const stock1After = latestAdj?.stock1After ?? postedInfo?.stock1After ?? null;

        return {
          reference: code,
          description: row.description,
          excelQty: row.expectedQty,
          scannedQty: effectiveQty,
          originalScannedQty: row.verifiedQty,
          difference: effectiveDiff,
          addedToStock1,
          stock1Before,
          stock1After,
          boxCount: row.verifiedBoxCount,
          status: effectiveStatus,
          modifiedAfterScanning: hasAdjusted
        };
      });

      const excelTotalQty = priv?.expectedTotalQuantity ?? comparison.totalExpectedQty;
      const scannedBoxCount = latestAttempt?.totalBoxes ?? 0;
      const hasAnyPostScanAdjustment =
        Boolean(pub.modifiedAfterScanning) && Object.keys(adjustedMap).length > 0;

      const scannedTotalQty = hasAnyPostScanAdjustment
        ? lines.reduce((sum, l) => sum + l.scannedQty, 0)
        : latestAttempt?.totalQuantity ?? comparison.totalVerifiedQty;

      const difference = latestAttempt ? scannedTotalQty - excelTotalQty : -excelTotalQty;

      let addedToStock1 = 0;
      if (hasAnyPostScanAdjustment) {
        addedToStock1 = lines.reduce((sum, l) => sum + l.addedToStock1, 0);
      } else if (postedByRef.size > 0) {
        addedToStock1 = Array.from(postedByRef.values()).reduce((sum, p) => sum + p.addedQty, 0);
      } else if (isStockPosted) {
        addedToStock1 = priv?.approvedTotalQuantity ?? scannedTotalQty;
      }

      const hasVerifiedAttempt = Boolean(latestAttempt);
      const allLinesMatch = lines.length > 0 && lines.every((l) => l.status === "match");
      const isExactMatch = hasVerifiedAttempt && (hasAnyPostScanAdjustment ? allLinesMatch : comparison.isExactMatch);
      const hasDiscrepancy = hasVerifiedAttempt && !isExactMatch;

      return {
        pub,
        priv,
        excelTotalQty,
        excelRefCount: expectedLines.length,
        scannedTotalQty,
        scannedBoxCount,
        difference,
        addedToStock1,
        isStockPosted,
        isExactMatch,
        hasDiscrepancy,
        needsRecovery,
        lines
      };
    });
  }, [meshExcelInvoices, privateMap, references, txById]);

  const filteredReports = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allReports.filter((rep) => {
      if (statusFilter === "POSTED" && !rep.isStockPosted) return false;
      if (statusFilter === "EXACT_MATCH" && !rep.isExactMatch) return false;
      if (statusFilter === "DISCREPANCY" && !rep.hasDiscrepancy) return false;
      if (
        statusFilter === "PENDING" &&
        (rep.isStockPosted || rep.needsRecovery || rep.pub.status === "rejected")
      ) {
        return false;
      }
      if (statusFilter === "RECOVERY" && !rep.needsRecovery) return false;

      if (dateFrom && (rep.pub.invoiceDate || "") < dateFrom) return false;
      if (dateTo && (rep.pub.invoiceDate || "") > dateTo) return false;

      if (q) {
        const matchesMeta =
          (rep.pub.invoiceNumber || "").toLowerCase().includes(q) ||
          (rep.pub.supplier || "").toLowerCase().includes(q) ||
          (rep.pub.confirmedBy || "").toLowerCase().includes(q) ||
          (rep.pub.approvedBy || "").toLowerCase().includes(q) ||
          (rep.pub.latestVerification?.operatorName || "").toLowerCase().includes(q) ||
          (rep.pub.originalFilename || "").toLowerCase().includes(q);
        const matchesRef = rep.lines.some(
          (l) =>
            l.reference.toLowerCase().includes(q) ||
            l.description.toLowerCase().includes(q)
        );
        if (!matchesMeta && !matchesRef) return false;
      }

      return true;
    });
  }, [allReports, searchQuery, statusFilter, dateFrom, dateTo]);

  // Global KPI totals across filtered reports
  const kpis = useMemo(() => {
    let totalExcel = 0;
    let totalScanned = 0;
    let totalAddedS1 = 0;
    let postedCount = 0;
    let discrepancyCount = 0;
    let pendingCount = 0;
    let recoveryCount = 0;

    for (const rep of filteredReports) {
      totalExcel += rep.excelTotalQty;
      totalScanned += rep.scannedTotalQty;
      totalAddedS1 += rep.addedToStock1;
      if (rep.isStockPosted) postedCount++;
      else if (rep.needsRecovery) recoveryCount++;
      else if (rep.pub.status !== "rejected") pendingCount++;
      if (rep.hasDiscrepancy) discrepancyCount++;
    }

    return {
      totalInvoices: filteredReports.length,
      totalExcel,
      totalScanned,
      netDiff: totalScanned - totalExcel,
      totalAddedS1,
      postedCount,
      discrepancyCount,
      pendingCount,
      recoveryCount
    };
  }, [filteredReports]);

  const selectedReport = useMemo(
    () => allReports.find((r) => r.pub.id === selectedInvoiceId) || null,
    [allReports, selectedInvoiceId]
  );

  const handleExportMasterCsv = () => {
    if (filteredReports.length === 0) {
      Swal.fire({
        icon: "info",
        title: "No Reports to Export",
        text: "There are no verification records matching the current filters."
      });
      return;
    }

    const headers = [
      "Invoice Number",
      "Invoice Date",
      "Supplier",
      "Excel File",
      "Manager Uploaded By",
      "Operator Validated By",
      "Invoice Status",
      "Reference",
      "Description",
      "Manager Excel Qty (PCS)",
      "Operator Scanned Qty (PCS)",
      "Difference (Scan - Excel)",
      "Added to Stock 1 (PCS)",
      "Stock 1 Before",
      "Stock 1 After",
      "Line Status",
      "Discrepancy / Verification Note"
    ];

    const rows: (string | number | null | undefined)[][] = [];
    for (const rep of filteredReports) {
      const note =
        rep.priv?.approvalComment ||
        rep.pub.latestVerification?.discrepancyNote ||
        rep.pub.latestVerification?.notes ||
        "";
      const operatorName =
        rep.pub.approvedBy || rep.pub.latestVerification?.operatorName || "Pending";
      const invStatus = rep.isStockPosted
        ? "STOCK 1 POSTED"
        : rep.needsRecovery
        ? "NEEDS RECOVERY"
        : rep.pub.status.toUpperCase();

      if (rep.lines.length > 0) {
        for (const line of rep.lines) {
          rows.push([
            rep.pub.invoiceNumber,
            rep.pub.invoiceDate,
            rep.pub.supplier,
            rep.pub.originalFilename,
            rep.pub.confirmedBy,
            operatorName,
            invStatus,
            line.reference,
            line.description,
            line.excelQty,
            line.scannedQty,
            line.difference,
            line.addedToStock1,
            line.stock1Before ?? "",
            line.stock1After ?? "",
            line.status.toUpperCase(),
            note
          ]);
        }
      } else {
        rows.push([
          rep.pub.invoiceNumber,
          rep.pub.invoiceDate,
          rep.pub.supplier,
          rep.pub.originalFilename,
          rep.pub.confirmedBy,
          operatorName,
          invStatus,
          "",
          "",
          rep.excelTotalQty,
          rep.scannedTotalQty,
          rep.difference,
          rep.addedToStock1,
          "",
          "",
          "PENDING",
          note
        ]);
      }
    }

    triggerCsvDownload(
      `EPP_NATUR_Mesh_Verification_Report_${getMoroccoTodayDateString()}.csv`,
      headers,
      rows
    );
  };

  const handleExportSingleInvoiceCsv = (rep: ComputedInvoiceReport) => {
    const headers = [
      "Invoice Number",
      "Invoice Date",
      "Supplier",
      "Reference",
      "Description",
      "Manager Excel Qty (PCS)",
      "Operator Scanned Qty (PCS)",
      "Scanned Boxes",
      "Difference (Scan - Excel)",
      "Added to Stock 1 (PCS)",
      "Stock 1 Before",
      "Stock 1 After",
      "Line Status"
    ];
    const rows = rep.lines.map((line) => [
      rep.pub.invoiceNumber,
      rep.pub.invoiceDate,
      rep.pub.supplier,
      line.reference,
      line.description,
      line.excelQty,
      line.scannedQty,
      line.boxCount,
      line.difference,
      line.addedToStock1,
      line.stock1Before ?? "",
      line.stock1After ?? "",
      line.status.toUpperCase()
    ]);
    rows.push([
      rep.pub.invoiceNumber,
      "",
      "TOTAL",
      `${rep.lines.length} REFS`,
      "",
      rep.excelTotalQty,
      rep.scannedTotalQty,
      rep.scannedBoxCount,
      rep.difference,
      rep.addedToStock1,
      "",
      "",
      rep.isExactMatch ? "EXACT MATCH" : rep.hasDiscrepancy ? "WITH DIFFERENCES" : "PENDING"
    ]);
    triggerCsvDownload(
      `Verification_Report_${rep.pub.invoiceNumber}_${getMoroccoTodayDateString()}.csv`,
      headers,
      rows
    );
  };

  const handleDownloadInvoicePdf = async (rep: ComputedInvoiceReport) => {
    setDownloadingPdfId(rep.pub.id);
    try {
      let reportToExport = rep;
      // Ensure private expected lines & posted audit records are loaded before building the PDF
      if (!rep.priv) {
        try {
          const freshPriv = await fetchManagerExpectedInvoice(rep.pub.id, currentUser);
          if (freshPriv) {
            setPrivateMap((prev) => ({ ...prev, [rep.pub.id]: freshPriv }));
            const latestAttempt = rep.pub.latestVerification || null;
            const comp = computeMeshExcelComparison(freshPriv.expectedLines || [], latestAttempt, references);
            const postedByRef = new Map<
              string,
              { addedQty: number; stock1Before: number | null; stock1After: number | null }
            >();
            for (const rec of freshPriv.postedReferences || []) {
              postedByRef.set(rec.reference.trim().toUpperCase(), {
                addedQty: Number(rec.addedQty) || 0,
                stock1Before: typeof rec.stock1Before === "number" ? rec.stock1Before : null,
                stock1After: typeof rec.stock1After === "number" ? rec.stock1After : null
              });
            }
            const approvedByRef = new Map<string, number>();
            for (const appLine of freshPriv.approvedLines || []) {
              approvedByRef.set(appLine.reference.trim().toUpperCase(), Number(appLine.approvedQty) || 0);
            }
            const isPosted =
              rep.pub.stockPosted === true ||
              rep.pub.status === "stock_posted" ||
              rep.pub.status === "approved" ||
              freshPriv.stockPostingStatus === "posted";
            const adjustedMap = rep.pub.adjustedReferenceTotals || {};
            const latestAdjByRef = new Map<string, { stock1Before: number; stock1After: number }>();
            for (const adj of rep.pub.postScanAdjustments || []) {
              const code = adj.reference.trim().toUpperCase();
              latestAdjByRef.set(code, {
                stock1Before: adj.stock1Before,
                stock1After: adj.stock1After
              });
            }
            const freshLines: ReportLineRow[] = comp.rows.map((row) => {
              const code = row.reference.trim().toUpperCase();
              const pInfo = postedByRef.get(code);
              const hasAdjusted = typeof adjustedMap[code] === "number";
              const latestAdj = latestAdjByRef.get(code);
              const initialAdded = pInfo
                ? pInfo.addedQty
                : isPosted
                ? approvedByRef.get(code) ?? row.verifiedQty
                : 0;
              const effectiveQty = hasAdjusted ? adjustedMap[code] : row.verifiedQty;
              const addedToStock1 = hasAdjusted ? adjustedMap[code] : initialAdded;
              const effectiveDiff = effectiveQty - row.expectedQty;

              let effectiveStatus: MeshExcelComparisonRow["status"] = row.status;
              if (hasAdjusted) {
                if (row.expectedQty === 0 && effectiveQty > 0) effectiveStatus = "unexpected";
                else if (effectiveQty === row.expectedQty) effectiveStatus = "match";
                else if (effectiveQty === 0 && row.expectedQty > 0) effectiveStatus = "missing";
                else if (effectiveQty < row.expectedQty) effectiveStatus = "insufficient";
                else effectiveStatus = "excess";
              }

              return {
                reference: code,
                description: row.description,
                excelQty: row.expectedQty,
                scannedQty: effectiveQty,
                originalScannedQty: row.verifiedQty,
                difference: effectiveDiff,
                addedToStock1,
                stock1Before: pInfo?.stock1Before ?? latestAdj?.stock1Before ?? null,
                stock1After: latestAdj?.stock1After ?? pInfo?.stock1After ?? null,
                boxCount: row.verifiedBoxCount,
                status: effectiveStatus,
                modifiedAfterScanning: hasAdjusted
              };
            });
            const excelTotal = freshPriv.expectedTotalQuantity ?? comp.totalExpectedQty;
            const hasAnyPostScanAdjustment =
              Boolean(rep.pub.modifiedAfterScanning) && Object.keys(adjustedMap).length > 0;
            const scannedTotal = hasAnyPostScanAdjustment
              ? freshLines.reduce((sum, l) => sum + l.scannedQty, 0)
              : latestAttempt?.totalQuantity ?? comp.totalVerifiedQty;
            const totalAdded = hasAnyPostScanAdjustment
              ? freshLines.reduce((sum, l) => sum + l.addedToStock1, 0)
              : postedByRef.size > 0
              ? Array.from(postedByRef.values()).reduce((s, p) => s + p.addedQty, 0)
              : isPosted
              ? freshPriv.approvedTotalQuantity ?? scannedTotal
              : 0;
            const allLinesMatch = freshLines.length > 0 && freshLines.every((l) => l.status === "match");
            const isExactMatch = Boolean(latestAttempt) && (hasAnyPostScanAdjustment ? allLinesMatch : comp.isExactMatch);
            reportToExport = {
              ...rep,
              priv: freshPriv,
              excelTotalQty: excelTotal,
              excelRefCount: (freshPriv.expectedLines || []).length,
              scannedTotalQty: scannedTotal,
              difference: latestAttempt ? scannedTotal - excelTotal : -excelTotal,
              addedToStock1: totalAdded,
              isStockPosted: isPosted,
              isExactMatch,
              hasDiscrepancy: Boolean(latestAttempt) && !isExactMatch,
              lines: freshLines
            };
          }
        } catch {
          // Proceed with currently available data
        }
      }

      await downloadMeshVerificationInvoicePdf(reportToExport);
    } catch (err: any) {
      Swal.fire({
        icon: "error",
        title: "PDF Generation Failed",
        text: err?.message || "Could not generate PDF report for this invoice."
      });
    } finally {
      setDownloadingPdfId(null);
    }
  };

  const handleEditLineQuantity = async (rep: ComputedInvoiceReport, line: ReportLineRow) => {
    if (!isManagerOrSupervisor || !rep.isStockPosted) return;

    const liveRef = references.find((r) => r.code.trim().toUpperCase() === line.reference);
    const currentStock1 = liveRef ? Number(liveRef.stock1) || 0 : null;

    const { value: formValues } = await Swal.fire({
      title: `Edit ${line.reference} (Invoice ${rep.pub.invoiceNumber})`,
      html: `
        <div style="text-align:left;font-size:12px;color:#334155;line-height:1.5;font-family:monospace;">
          <div style="padding:10px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;margin-bottom:12px;">
            <div><strong>Reference:</strong> ${line.reference}</div>
            <div><strong>Manager Excel Qty:</strong> ${line.excelQty.toLocaleString()} PCS</div>
            <div><strong>Current Posted Qty:</strong> <span style="color:#047857;font-weight:700;">${line.addedToStock1.toLocaleString()} PCS</span></div>
            ${currentStock1 !== null ? `<div><strong>Live Stock 1 Balance:</strong> ${currentStock1.toLocaleString()} PCS</div>` : ""}
          </div>
          <label style="display:block;font-weight:700;margin-bottom:4px;text-transform:uppercase;font-size:11px;">
            Corrected Quantity (PCS)
          </label>
          <input id="swal-edit-mesh-qty" type="number" min="0" step="1" value="${line.addedToStock1}"
            style="width:100%;padding:8px 10px;border:1px solid #cbd5e1;border-radius:8px;font-size:14px;font-weight:700;margin-bottom:10px;box-sizing:border-box;" />
          <label style="display:block;font-weight:700;margin-bottom:4px;text-transform:uppercase;font-size:11px;">
            Reason for Modification *
          </label>
          <input id="swal-edit-mesh-reason" type="text" placeholder="e.g. Operator scanned duplicate box / wrong quantity"
            style="width:100%;padding:8px 10px;border:1px solid #cbd5e1;border-radius:8px;font-size:12px;box-sizing:border-box;" />
          <div style="margin-top:10px;padding:8px 10px;background:#fffbeb;border:1px solid #fde68a;border-radius:8px;color:#92400e;font-size:11px;font-family:sans-serif;">
            <strong>Automatic Stock 1 Update:</strong> Reducing the quantity removes the difference from Stock 1; increasing adds the difference to Stock 1. This invoice will be marked <strong>"Modified After Scanning"</strong>.
          </div>
        </div>
      `,
      focusConfirm: false,
      showCancelButton: true,
      confirmButtonColor: "#d97706",
      cancelButtonColor: "#64748b",
      confirmButtonText: "Save & Update Stock 1",
      preConfirm: () => {
        const qtyInput = document.getElementById("swal-edit-mesh-qty") as HTMLInputElement | null;
        const reasonInput = document.getElementById("swal-edit-mesh-reason") as HTMLInputElement | null;
        const rawQty = qtyInput ? qtyInput.value.trim() : "";
        const parsedQty = Number(rawQty);
        const reason = reasonInput ? reasonInput.value.trim() : "";

        if (rawQty === "" || !Number.isInteger(parsedQty) || parsedQty < 0) {
          Swal.showValidationMessage("Enter a valid whole number (0 or greater).");
          return false;
        }
        if (parsedQty === line.addedToStock1) {
          Swal.showValidationMessage(`Quantity is already ${line.addedToStock1.toLocaleString()} PCS.`);
          return false;
        }
        if (!reason) {
          Swal.showValidationMessage("Please enter a reason for modifying this invoice after scanning.");
          return false;
        }
        return { newQuantity: parsedQty, reason };
      }
    });

    if (!formValues) return;

    const editKey = `${rep.pub.id}::${line.reference}`;
    setEditingRefKey(editKey);
    try {
      const res = await editPostedMeshExcelReferenceQuantity({
        invoiceId: rep.pub.id,
        reference: line.reference,
        newQuantity: formValues.newQuantity,
        reason: formValues.reason,
        actingUser: currentUser
      });
      await loadAllPrivateDocs(true);
      const deltaStr = res.adjustment.delta > 0 ? `+${res.adjustment.delta.toLocaleString()}` : res.adjustment.delta.toLocaleString();
      Swal.fire({
        icon: "success",
        title: "Invoice & Stock 1 Updated",
        text: `${line.reference} updated from ${res.adjustment.oldQty.toLocaleString()} to ${res.adjustment.newQty.toLocaleString()} PCS (${deltaStr} PCS). Stock 1: ${res.stock1Before.toLocaleString()} → ${res.stock1After.toLocaleString()} PCS. Marked as "Modified After Scanning".`,
        confirmButtonColor: "#059669"
      });
    } catch (err: any) {
      Swal.fire({
        icon: "error",
        title: "Modification Blocked",
        text: err?.message || "Could not update invoice quantity."
      });
    } finally {
      setEditingRefKey(null);
    }
  };

  const handleRecoverInvoice = async (rep: ComputedInvoiceReport) => {
    const confirm = await Swal.fire({
      icon: "warning",
      title: `Recover Stock 1 Posting for ${rep.pub.invoiceNumber}?`,
      text: "Already-posted references are protected by atomic locks and will be skipped automatically. Only remaining unposted references will be added to Stock 1.",
      showCancelButton: true,
      confirmButtonColor: "#059669",
      confirmButtonText: "Run Safe Recovery"
    });
    if (!confirm.isConfirmed) return;

    setRecoveringId(rep.pub.id);
    try {
      const res = await recoverPartialMeshExcelStockPosting({
        invoiceId: rep.pub.id,
        actingUser: currentUser
      });
      await loadAllPrivateDocs(true);
      Swal.fire({
        icon: "success",
        title: "Recovery Completed",
        text: `Invoice ${res.publicInvoice.invoiceNumber} is now fully posted (+${res.approvedTotalQuantity.toLocaleString()} PCS confirmed in Stock 1).`,
        confirmButtonColor: "#059669"
      });
    } catch (err: any) {
      Swal.fire({
        icon: "error",
        title: "Recovery Failed",
        text: err?.message || "Could not complete safe recovery."
      });
    } finally {
      setRecoveringId(null);
    }
  };

  if (!isManagerOrSupervisor) {
    return (
      <div className="p-8 bg-white border border-slate-200 rounded-xl text-center space-y-2">
        <Lock className="w-8 h-8 text-slate-400 mx-auto" />
        <div className="text-sm font-bold text-slate-800">Manager / Supervisor Access Required</div>
        <p className="text-xs text-slate-500">
          Excel Verification &amp; Stock 1 Audit Reports are restricted to Managers and Supervisors.
        </p>
      </div>
    );
  }

  // =========================================================================
  // DETAILED SINGLE-INVOICE AUDIT REPORT VIEW
  // =========================================================================
  if (selectedReport) {
    const { pub, priv } = selectedReport;
    const latestAttempt = pub.latestVerification;
    const discrepancyNote =
      priv?.approvalComment || latestAttempt?.discrepancyNote || latestAttempt?.notes || "";

    return (
      <div className="space-y-5" id="mesh-verification-detail-report">
        {/* Top Action Bar (Hidden in Print) */}
        <div className="flex flex-wrap items-center justify-between gap-3 print:hidden">
          <button
            type="button"
            onClick={() => setSelectedInvoiceId(null)}
            className="px-3.5 py-2 bg-white hover:bg-slate-100 border border-slate-300 text-slate-800 rounded-lg text-xs font-bold font-mono inline-flex items-center gap-2 cursor-pointer transition-colors"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back to All Reports</span>
          </button>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => loadAllPrivateDocs(true)}
              disabled={loadingPrivateMap}
              className="px-3 py-2 bg-white hover:bg-slate-50 border border-slate-300 text-slate-700 rounded-lg text-xs font-bold font-mono inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingPrivateMap ? "animate-spin" : ""}`} />
              <span>Refresh</span>
            </button>
            <button
              type="button"
              onClick={() => handleDownloadInvoicePdf(selectedReport)}
              disabled={downloadingPdfId === selectedReport.pub.id}
              className="px-3.5 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-bold font-mono inline-flex items-center gap-1.5 cursor-pointer shadow-xs disabled:opacity-50"
            >
              <FileDown className="w-3.5 h-3.5" />
              <span>{downloadingPdfId === selectedReport.pub.id ? "Generating PDF..." : "Download PDF Report"}</span>
            </button>
            <button
              type="button"
              onClick={() => handleExportSingleInvoiceCsv(selectedReport)}
              className="px-3.5 py-2 bg-emerald-700 hover:bg-emerald-800 text-white rounded-lg text-xs font-bold font-mono inline-flex items-center gap-1.5 cursor-pointer shadow-xs"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export CSV</span>
            </button>
            <button
              type="button"
              onClick={() => window.print()}
              className="px-3.5 py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-lg text-xs font-bold font-mono inline-flex items-center gap-1.5 cursor-pointer shadow-xs"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>Print</span>
            </button>
          </div>
        </div>

        {/* Printable Formal Report Document */}
        <div className="bg-white border border-slate-200 rounded-xl shadow-xs overflow-hidden">
          {/* Simple White Header with EPP NATUR Logo */}
          <div className="border-t-4 border-orange-500 p-6 bg-white border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex flex-col sm:flex-row sm:items-center gap-5">
              <img
                src={EPP_NATUR_LOGO_PATH}
                alt="E.P.P. Natur"
                className="h-12 w-auto object-contain shrink-0 self-start"
              />
              <div className="sm:border-l sm:border-slate-200 sm:pl-5">
                <h2 className="text-xl font-black font-mono text-slate-900 tracking-tight">
                  INVOICE {pub.invoiceNumber}
                </h2>
                <div className="text-xs text-slate-500 font-mono mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span>Supplier: {pub.supplier || "—"}</span>
                  <span>&bull;</span>
                  <span>Date: {pub.invoiceDate || "—"}</span>
                  <span>&bull;</span>
                  <span>File: {pub.originalFilename || "—"}</span>
                </div>
              </div>
            </div>

            <div className="flex flex-col sm:items-end gap-1.5 shrink-0">
              <div className="flex flex-wrap items-center justify-end gap-1.5">
                {selectedReport.isStockPosted ? (
                  <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-mono font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
                    <CheckCircle2 className="w-4 h-4" />
                    <span>STOCK 1 POSTED</span>
                  </span>
                ) : selectedReport.needsRecovery ? (
                  <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-mono font-bold bg-rose-50 text-rose-700 border border-rose-200">
                    <AlertTriangle className="w-4 h-4" />
                    <span>NEEDS SAFE RECOVERY</span>
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-mono font-bold bg-amber-50 text-amber-700 border border-amber-200">
                    <Clock className="w-4 h-4" />
                    <span>PENDING OPERATOR SCAN</span>
                  </span>
                )}
                {pub.modifiedAfterScanning && (
                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-mono font-bold bg-amber-100 text-amber-900 border border-amber-300">
                    <Pencil className="w-3 h-3" />
                    <span>Modified After Scanning</span>
                  </span>
                )}
              </div>
              <span className="text-[11px] font-mono text-slate-400">
                {formatSystemDateTime(new Date().toISOString())}
              </span>
            </div>
          </div>

          {/* Simplified 2-Column Audit Metadata Strip */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 p-5 bg-slate-50 border-b border-slate-200 text-xs font-mono">
            <div>
              <span className="text-[10px] uppercase font-bold text-slate-400 block">Operator Scanned &amp; Validated</span>
              <span className="font-bold text-slate-900">
                {pub.approvedBy || latestAttempt?.operatorName || "Awaiting Operator"}
              </span>
              <span className="block text-[10px] text-slate-500 mt-0.5">
                {latestAttempt?.submittedAt
                  ? formatSystemDateTime(latestAttempt.submittedAt)
                  : "Not validated yet"}
              </span>
            </div>
            <div>
              <span className="text-[10px] uppercase font-bold text-slate-400 block">Stock 1 Posting Status</span>
              <span className={`font-bold ${selectedReport.isStockPosted ? "text-emerald-700" : "text-slate-600"}`}>
                {selectedReport.isStockPosted
                  ? `CONFIRMED (+${selectedReport.addedToStock1.toLocaleString()} PCS)`
                  : "0 PCS POSTED YET"}
              </span>
              <span className="block text-[10px] text-slate-500 mt-0.5">
                {pub.stockPostedAt
                  ? formatSystemDateTime(pub.stockPostedAt)
                  : "Stock 2 & Stock 3 untouched"}
              </span>
            </div>
          </div>

          {/* 4-Card Numeric Comparison Summary */}
          <div className="p-5 grid grid-cols-2 lg:grid-cols-4 gap-4 border-b border-slate-200">
            <div className="p-4 rounded-xl bg-blue-50/70 border border-blue-200">
              <div className="text-[10px] font-mono font-bold uppercase text-blue-700">
                1. Manager Excel (Expected)
              </div>
              <div className="text-2xl font-black font-mono text-blue-950 mt-1">
                {selectedReport.excelTotalQty.toLocaleString()} <span className="text-xs font-normal">PCS</span>
              </div>
              <div className="text-[11px] font-mono text-blue-700 mt-0.5">
                {selectedReport.excelRefCount} Mesh reference(s) in Excel
              </div>
            </div>

            <div className="p-4 rounded-xl bg-indigo-50/70 border border-indigo-200">
              <div className="text-[10px] font-mono font-bold uppercase text-indigo-700">
                2. Operator Scanned (Actual)
              </div>
              <div className="text-2xl font-black font-mono text-indigo-950 mt-1">
                {selectedReport.scannedTotalQty.toLocaleString()} <span className="text-xs font-normal">PCS</span>
              </div>
              <div className="text-[11px] font-mono text-indigo-700 mt-0.5">
                {selectedReport.scannedBoxCount} physical box scan(s)
              </div>
            </div>

            <div
              className={`p-4 rounded-xl border ${
                selectedReport.difference === 0 && latestAttempt
                  ? "bg-emerald-50/70 border-emerald-200"
                  : selectedReport.difference < 0
                  ? "bg-rose-50/70 border-rose-200"
                  : "bg-amber-50/70 border-amber-200"
              }`}
            >
              <div className="text-[10px] font-mono font-bold uppercase text-slate-700">
                3. Difference (Scan &minus; Excel)
              </div>
              <div
                className={`text-2xl font-black font-mono mt-1 ${
                  selectedReport.difference === 0 && latestAttempt
                    ? "text-emerald-800"
                    : selectedReport.difference < 0
                    ? "text-rose-700"
                    : "text-amber-700"
                }`}
              >
                {selectedReport.difference > 0 ? "+" : ""}
                {selectedReport.difference.toLocaleString()} <span className="text-xs font-normal">PCS</span>
              </div>
              <div className="text-[11px] font-mono text-slate-600 mt-0.5">
                {!latestAttempt
                  ? "Awaiting operator scan"
                  : selectedReport.difference === 0
                  ? "Zero variance"
                  : selectedReport.difference < 0
                  ? "Shortage vs Excel invoice"
                  : "Excess vs Excel invoice"}
              </div>
            </div>

            <div className="p-4 rounded-xl bg-emerald-50/80 border border-emerald-300">
              <div className="text-[10px] font-mono font-bold uppercase text-emerald-800">
                4. Added to Stock 1
              </div>
              <div className="text-2xl font-black font-mono text-emerald-900 mt-1">
                +{selectedReport.addedToStock1.toLocaleString()} <span className="text-xs font-normal">PCS</span>
              </div>
              <div className="text-[11px] font-mono text-emerald-700 mt-0.5">
                {selectedReport.isStockPosted
                  ? "Posted from actual scanned qty"
                  : "No stock added until validated"}
              </div>
            </div>
          </div>

          {/* Safe Recovery Banner if interrupted */}
          {selectedReport.needsRecovery && (
            <div className="mx-5 mt-5 p-4 bg-rose-50 border-2 border-rose-300 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 print:hidden">
              <div className="text-xs text-rose-900 space-y-1">
                <div className="font-mono font-bold uppercase text-rose-800 flex items-center gap-1.5">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>Interrupted Stock 1 Posting Detected</span>
                </div>
                <p>
                  {pub.stockPostingError ||
                    priv?.stockPostingError ||
                    "Stock 1 posting did not finish all references. Run Safe Recovery to complete remaining references without double-counting."}
                </p>
              </div>
              <button
                type="button"
                disabled={recoveringId === pub.id}
                onClick={() => handleRecoverInvoice(selectedReport)}
                className="px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-bold font-mono inline-flex items-center gap-1.5 cursor-pointer shrink-0 disabled:opacity-50"
              >
                <ShieldCheck className="w-4 h-4" />
                <span>{recoveringId === pub.id ? "Recovering..." : "Run Safe Recovery"}</span>
              </button>
            </div>
          )}

          {/* Discrepancy / Operator Explanation Note */}
          {discrepancyNote && (
            <div className="mx-5 mt-5 p-3.5 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-950">
              <span className="font-mono font-bold uppercase text-[10px] text-amber-800 block mb-0.5">
                Operator Discrepancy / Verification Note
              </span>
              <p className="font-medium">{discrepancyNote}</p>
            </div>
          )}

          {/* Line-by-Line Reference Comparison Table */}
          <div className="p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-bold font-mono uppercase tracking-wider text-slate-800 flex items-center gap-2">
                <Layers className="w-4 h-4 text-blue-600" />
                <span>Reference-by-Reference Reconciliation ({selectedReport.lines.length} Lines)</span>
              </h3>
            </div>

            <div className="border border-slate-200 rounded-xl overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="bg-slate-100 border-b border-slate-200 text-[10px] font-mono font-bold text-slate-600 uppercase">
                    <th className="p-3">#</th>
                    <th className="p-3">Mesh Reference</th>
                    <th className="p-3">Description</th>
                    <th className="p-3 text-right">Manager Excel</th>
                    <th className="p-3 text-right">Operator Scanned</th>
                    <th className="p-3 text-right">Difference</th>
                    <th className="p-3 text-right">Added to Stock 1</th>
                    <th className="p-3 text-right">Stock 1 Before &rarr; After</th>
                    <th className="p-3 text-center">Status</th>
                    {isManagerOrSupervisor && selectedReport.isStockPosted && (
                      <th className="p-3 text-right print:hidden">Action</th>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-mono">
                  {selectedReport.lines.map((line, idx) => {
                    const statusBadge =
                      line.status === "match"
                        ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                        : line.status === "insufficient"
                        ? "bg-amber-50 text-amber-800 border-amber-200"
                        : line.status === "excess"
                        ? "bg-purple-50 text-purple-800 border-purple-200"
                        : line.status === "unexpected"
                        ? "bg-blue-50 text-blue-800 border-blue-200"
                        : "bg-rose-50 text-rose-700 border-rose-200";
                    const statusLabel =
                      line.status === "match"
                        ? "EXACT MATCH"
                        : line.status === "insufficient"
                        ? "SHORTAGE"
                        : line.status === "excess"
                        ? "EXCESS"
                        : line.status === "unexpected"
                        ? "UNEXPECTED"
                        : "NOT SCANNED";
                    const isEditingThis = editingRefKey === `${pub.id}::${line.reference}`;

                    return (
                      <tr key={line.reference} className="hover:bg-slate-50/70">
                        <td className="p-3 text-slate-400">{idx + 1}</td>
                        <td className="p-3 font-bold text-slate-900">{line.reference}</td>
                        <td className="p-3 font-sans text-slate-600 max-w-[220px] truncate" title={line.description}>
                          {line.description || "—"}
                        </td>
                        <td className="p-3 text-right font-bold text-blue-800">
                          {line.excelQty.toLocaleString()} PCS
                        </td>
                        <td className="p-3 text-right font-bold text-indigo-800">
                          {line.scannedQty.toLocaleString()} PCS
                          {line.modifiedAfterScanning && typeof line.originalScannedQty === "number" ? (
                            <span className="block text-[10px] font-normal text-amber-700">
                              Orig scan: {line.originalScannedQty.toLocaleString()} PCS
                            </span>
                          ) : line.boxCount > 0 ? (
                            <span className="block text-[10px] font-normal text-slate-400">
                              {line.boxCount} box{line.boxCount > 1 ? "es" : ""}
                            </span>
                          ) : null}
                        </td>
                        <td
                          className={`p-3 text-right font-bold ${
                            line.difference === 0
                              ? "text-emerald-700"
                              : line.difference < 0
                              ? "text-rose-700"
                              : "text-amber-700"
                          }`}
                        >
                          {line.difference > 0 ? "+" : ""}
                          {line.difference.toLocaleString()} PCS
                        </td>
                        <td className="p-3 text-right font-bold text-emerald-700">
                          {line.addedToStock1 > 0 ? `+${line.addedToStock1.toLocaleString()} PCS` : "0 PCS"}
                        </td>
                        <td className="p-3 text-right text-slate-600 whitespace-nowrap">
                          {line.stock1Before !== null && line.stock1After !== null
                            ? `${line.stock1Before.toLocaleString()} → ${line.stock1After.toLocaleString()}`
                            : "—"}
                        </td>
                        <td className="p-3 text-center whitespace-nowrap">
                          <div className="inline-flex flex-col items-center gap-1">
                            <span
                              className={`inline-block px-2 py-0.5 rounded border text-[10px] font-bold ${statusBadge}`}
                            >
                              {statusLabel}
                            </span>
                            {line.modifiedAfterScanning && (
                              <span className="inline-block px-1.5 py-0.5 rounded border text-[9px] font-bold bg-amber-50 text-amber-800 border-amber-300">
                                Modified After Scanning
                              </span>
                            )}
                          </div>
                        </td>
                        {isManagerOrSupervisor && selectedReport.isStockPosted && (
                          <td className="p-3 text-right whitespace-nowrap print:hidden">
                            <button
                              type="button"
                              disabled={isEditingThis}
                              onClick={() => handleEditLineQuantity(selectedReport, line)}
                              className="px-2.5 py-1 bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-300 rounded-lg text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer transition-colors disabled:opacity-50"
                              title={`Edit ${line.reference} posted quantity and adjust Stock 1`}
                            >
                              <Pencil className="w-3 h-3" />
                              <span>{isEditingThis ? "Saving..." : "Edit"}</span>
                            </button>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr className="bg-slate-900 text-white font-mono font-bold text-xs">
                    <td colSpan={3} className="p-3 uppercase tracking-wider">
                      INVOICE TOTAL ({selectedReport.lines.length} REFERENCES)
                    </td>
                    <td className="p-3 text-right text-blue-300">
                      {selectedReport.excelTotalQty.toLocaleString()} PCS
                    </td>
                    <td className="p-3 text-right text-indigo-300">
                      {selectedReport.scannedTotalQty.toLocaleString()} PCS
                    </td>
                    <td
                      className={`p-3 text-right ${
                        selectedReport.difference === 0
                          ? "text-emerald-300"
                          : selectedReport.difference < 0
                          ? "text-rose-300"
                          : "text-amber-300"
                      }`}
                    >
                      {selectedReport.difference > 0 ? "+" : ""}
                      {selectedReport.difference.toLocaleString()} PCS
                    </td>
                    <td className="p-3 text-right text-emerald-300">
                      +{selectedReport.addedToStock1.toLocaleString()} PCS
                    </td>
                    <td
                      colSpan={isManagerOrSupervisor && selectedReport.isStockPosted ? 3 : 2}
                      className="p-3 text-right text-[10px] text-slate-300"
                    >
                      Stock 2 &amp; Stock 3 Unchanged
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>

          {/* Manager Post-Scan Modification History (only visible if Manager edited after scanning) */}
          {pub.postScanAdjustments && pub.postScanAdjustments.length > 0 && (
            <div className="px-5 pb-5 space-y-2">
              <div className="text-[11px] font-mono font-bold uppercase tracking-wider text-amber-800 flex items-center gap-1.5">
                <Pencil className="w-3.5 h-3.5" />
                <span>Modified After Scanning &mdash; Adjustment History ({pub.postScanAdjustments.length})</span>
              </div>
              <div className="border border-amber-200 bg-amber-50/40 rounded-xl divide-y divide-amber-200/70 text-xs font-mono">
                {pub.postScanAdjustments.map((adj) => (
                  <div key={adj.id} className="p-3 flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-0.5">
                      <div>
                        <span className="font-bold text-slate-900">{adj.reference}</span>:{" "}
                        <span>{adj.oldQty.toLocaleString()}</span> &rarr;{" "}
                        <span className="font-bold text-amber-900">{adj.newQty.toLocaleString()} PCS</span>{" "}
                        <span className={adj.delta < 0 ? "text-rose-700 font-bold" : "text-emerald-700 font-bold"}>
                          ({adj.delta > 0 ? `+${adj.delta.toLocaleString()}` : adj.delta.toLocaleString()} PCS on Stock 1)
                        </span>
                      </div>
                      <div className="text-[11px] font-sans text-slate-600">
                        Reason: {adj.reason}
                      </div>
                    </div>
                    <div className="text-right text-[10px] text-slate-500">
                      <div className="font-bold text-slate-700">
                        Stock 1: {adj.stock1Before.toLocaleString()} &rarr; {adj.stock1After.toLocaleString()}
                      </div>
                      <div>
                        {adj.modifiedBy} &bull; {formatSystemDateTime(adj.modifiedAt)}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  // =========================================================================
  // MASTER VERIFICATION REPORTS DASHBOARD VIEW
  // =========================================================================
  return (
    <div className="space-y-6" id="mesh-verification-report-workspace">
      {/* 1. Executive KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-4 shadow-2xs">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-mono font-bold uppercase tracking-wider text-blue-700">
              Manager Excel Expected
            </span>
            <FileSpreadsheet className="w-4 h-4 text-blue-600" />
          </div>
          <div className="text-2xl font-black font-mono text-slate-900 mt-1.5">
            {kpis.totalExcel.toLocaleString()} <span className="text-xs font-normal text-slate-400">PCS</span>
          </div>
          <div className="text-[11px] text-slate-500 font-mono mt-1">
            Across {kpis.totalInvoices} Excel invoice{kpis.totalInvoices === 1 ? "" : "s"}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 shadow-2xs">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-mono font-bold uppercase tracking-wider text-indigo-700">
              Operator Physical Scans
            </span>
            <Package className="w-4 h-4 text-indigo-600" />
          </div>
          <div className="text-2xl font-black font-mono text-indigo-900 mt-1.5">
            {kpis.totalScanned.toLocaleString()} <span className="text-xs font-normal text-slate-400">PCS</span>
          </div>
          <div className="text-[11px] text-slate-500 font-mono mt-1">
            {kpis.postedCount} posted &bull; {kpis.pendingCount} pending
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 shadow-2xs">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-mono font-bold uppercase tracking-wider text-slate-600">
              Net Difference (Scan &minus; Excel)
            </span>
            <AlertTriangle
              className={`w-4 h-4 ${
                kpis.netDiff === 0 ? "text-emerald-600" : kpis.netDiff < 0 ? "text-rose-600" : "text-amber-600"
              }`}
            />
          </div>
          <div
            className={`text-2xl font-black font-mono mt-1.5 ${
              kpis.netDiff === 0
                ? "text-emerald-700"
                : kpis.netDiff < 0
                ? "text-rose-700"
                : "text-amber-700"
            }`}
          >
            {kpis.netDiff > 0 ? "+" : ""}
            {kpis.netDiff.toLocaleString()} <span className="text-xs font-normal text-slate-400">PCS</span>
          </div>
          <div className="text-[11px] text-slate-500 font-mono mt-1">
            {kpis.discrepancyCount} invoice{kpis.discrepancyCount === 1 ? "" : "s"} with variance
          </div>
        </div>

        <div className="bg-white border border-emerald-200 rounded-xl p-4 shadow-2xs bg-emerald-50/30">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-mono font-bold uppercase tracking-wider text-emerald-700">
              Total Added to Stock 1
            </span>
            <ShieldCheck className="w-4 h-4 text-emerald-600" />
          </div>
          <div className="text-2xl font-black font-mono text-emerald-800 mt-1.5">
            +{kpis.totalAddedS1.toLocaleString()} <span className="text-xs font-normal text-emerald-600">PCS</span>
          </div>
          <div className="text-[11px] text-emerald-700 font-mono mt-1">
            Strictly actual scanned qty posted
          </div>
        </div>
      </div>

      {/* 2. Search, Filter & Export Toolbar */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 shadow-2xs space-y-3 print:hidden">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="relative flex-1 max-w-md">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search invoice #, supplier, reference, manager, operator..."
              className="w-full pl-9 pr-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg text-slate-800 focus:outline-none focus:border-blue-600 focus:bg-white font-medium"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1.5 text-xs font-mono">
              <span className="text-[10px] font-bold text-slate-400 uppercase">From</span>
              <input
                type="date"
                value={dateFrom}
                onChange={(e) => setDateFrom(e.target.value)}
                className="px-2 py-1.5 border border-slate-200 rounded-lg text-xs text-slate-700 bg-white"
              />
              <span className="text-[10px] font-bold text-slate-400 uppercase">To</span>
              <input
                type="date"
                value={dateTo}
                onChange={(e) => setDateTo(e.target.value)}
                className="px-2 py-1.5 border border-slate-200 rounded-lg text-xs text-slate-700 bg-white"
              />
            </div>

            <button
              type="button"
              onClick={() => loadAllPrivateDocs(true)}
              disabled={loadingPrivateMap}
              className="px-3 py-1.5 bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 rounded-lg text-xs font-bold font-mono inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingPrivateMap ? "animate-spin" : ""}`} />
              <span>Refresh</span>
            </button>

            <button
              type="button"
              onClick={handleExportMasterCsv}
              className="px-3.5 py-1.5 bg-emerald-700 hover:bg-emerald-800 text-white rounded-lg text-xs font-bold font-mono inline-flex items-center gap-1.5 cursor-pointer shadow-2xs"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export Excel CSV</span>
            </button>

            <button
              type="button"
              onClick={() => window.print()}
              className="px-3.5 py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-lg text-xs font-bold font-mono inline-flex items-center gap-1.5 cursor-pointer shadow-2xs"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>Print Report</span>
            </button>
          </div>
        </div>

        {/* Status Filter Tabs */}
        <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-slate-100 text-xs font-mono">
          {(
            [
              { id: "ALL", label: `All (${allReports.length})` },
              {
                id: "POSTED",
                label: `Stock 1 Posted (${allReports.filter((r) => r.isStockPosted).length})`
              },
              {
                id: "EXACT_MATCH",
                label: `Exact Match (${allReports.filter((r) => r.isExactMatch).length})`
              },
              {
                id: "DISCREPANCY",
                label: `Discrepancies (${allReports.filter((r) => r.hasDiscrepancy).length})`
              },
              {
                id: "PENDING",
                label: `Pending Operator (${
                  allReports.filter((r) => !r.isStockPosted && !r.needsRecovery && r.pub.status !== "rejected").length
                })`
              },
              {
                id: "RECOVERY",
                label: `Needs Recovery (${allReports.filter((r) => r.needsRecovery).length})`
              }
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setStatusFilter(tab.id)}
              className={`px-3 py-1 rounded-md text-[11px] font-bold transition-colors cursor-pointer ${
                statusFilter === tab.id
                  ? "bg-slate-900 text-white"
                  : "bg-slate-100 text-slate-600 hover:bg-slate-200"
              }`}
            >
              {tab.label}
            </button>
          ))}

          {(searchQuery || statusFilter !== "ALL" || dateFrom || dateTo) && (
            <button
              type="button"
              onClick={() => {
                setSearchQuery("");
                setStatusFilter("ALL");
                setDateFrom("");
                setDateTo("");
              }}
              className="ml-auto text-blue-600 hover:underline text-xs font-semibold cursor-pointer"
            >
              Reset Filters
            </button>
          )}
        </div>
      </div>

      {/* 3. Master Invoices Verification Report Table */}
      <div className="bg-white border border-slate-200 rounded-xl shadow-xs overflow-hidden">
        <div className="p-4 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <FileBarChart2 className="w-4 h-4 text-blue-600" />
            <h2 className="text-xs sm:text-sm font-bold text-slate-900 font-mono uppercase tracking-wider">
              EXCEL INVOICE VS OPERATOR SCAN &amp; STOCK 1 AUDIT REPORT
            </h2>
          </div>
          <span className="text-xs font-mono text-slate-500">
            {loadingPrivateMap ? "Syncing invoice lines..." : `${filteredReports.length} invoice(s)`}
          </span>
        </div>

        {filteredReports.length === 0 ? (
          <div className="p-12 text-center space-y-3">
            <FileBarChart2 className="w-10 h-10 text-slate-300 mx-auto" />
            <div className="text-sm font-bold text-slate-700">No verification reports found</div>
            {onNavigateToInvoices && (
              <button
                type="button"
                onClick={onNavigateToInvoices}
                className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-bold font-mono cursor-pointer"
              >
                Go to Invoices
              </button>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="bg-slate-100/80 border-b border-slate-200 text-[10px] font-mono font-bold text-slate-600 uppercase">
                  <th className="p-3.5">Invoice &amp; Date</th>
                  <th className="p-3.5">Supplier</th>
                  <th className="p-3.5">Manager / Operator</th>
                  <th className="p-3.5 text-right">Manager Excel</th>
                  <th className="p-3.5 text-right">Operator Scanned</th>
                  <th className="p-3.5 text-right">Difference</th>
                  <th className="p-3.5 text-right">Added to Stock 1</th>
                  <th className="p-3.5 text-center">Status</th>
                  <th className="p-3.5 text-right print:hidden">Report</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-mono">
                {filteredReports.map((rep) => {
                  const operatorName =
                    rep.pub.approvedBy || rep.pub.latestVerification?.operatorName || "Pending";
                  return (
                    <tr
                      key={rep.pub.id}
                      className="hover:bg-slate-50/90 transition-colors"
                    >
                      <td className="p-3.5 whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => setSelectedInvoiceId(rep.pub.id)}
                          className="text-left group cursor-pointer"
                        >
                          <div className="font-bold text-blue-700 group-hover:underline">
                            {rep.pub.invoiceNumber}
                          </div>
                          <div className="text-[10px] text-slate-500 flex items-center gap-1 mt-0.5">
                            <Calendar className="w-3 h-3" />
                            <span>{rep.pub.invoiceDate || "—"}</span>
                          </div>
                        </button>
                      </td>

                      <td className="p-3.5 font-sans">
                        <div className="font-semibold text-slate-800 max-w-[180px] truncate" title={rep.pub.supplier}>
                          {rep.pub.supplier || "—"}
                        </div>
                        <div className="text-[10px] font-mono text-slate-400">
                          {rep.excelRefCount} Mesh ref{rep.excelRefCount === 1 ? "" : "s"}
                        </div>
                      </td>

                      <td className="p-3.5 font-sans text-xs">
                        <div className="flex items-center gap-1 text-slate-700">
                          <span className="text-[10px] font-mono text-slate-400 uppercase">MGR:</span>
                          <span className="font-semibold">{rep.pub.confirmedBy || "—"}</span>
                        </div>
                        <div className="flex items-center gap-1 text-slate-600 mt-0.5">
                          <span className="text-[10px] font-mono text-slate-400 uppercase">OPR:</span>
                          <span className={operatorName === "Pending" ? "text-amber-600 italic" : "font-semibold"}>
                            {operatorName}
                          </span>
                        </div>
                      </td>

                      <td className="p-3.5 text-right font-bold text-blue-800 whitespace-nowrap">
                        {rep.excelTotalQty.toLocaleString()} PCS
                      </td>

                      <td className="p-3.5 text-right font-bold text-indigo-800 whitespace-nowrap">
                        {rep.pub.latestVerification ? (
                          <>
                            {rep.scannedTotalQty.toLocaleString()} PCS
                            <span className="block text-[10px] font-normal text-slate-400">
                              {rep.scannedBoxCount} box{rep.scannedBoxCount === 1 ? "" : "es"}
                            </span>
                          </>
                        ) : (
                          <span className="text-slate-400 font-normal">—</span>
                        )}
                      </td>

                      <td className="p-3.5 text-right font-bold whitespace-nowrap">
                        {rep.pub.latestVerification ? (
                          <span
                            className={
                              rep.difference === 0
                                ? "text-emerald-700"
                                : rep.difference < 0
                                ? "text-rose-700"
                                : "text-amber-700"
                            }
                          >
                            {rep.difference > 0 ? "+" : ""}
                            {rep.difference.toLocaleString()} PCS
                          </span>
                        ) : (
                          <span className="text-slate-400 font-normal">Pending</span>
                        )}
                      </td>

                      <td className="p-3.5 text-right font-bold whitespace-nowrap">
                        {rep.isStockPosted || rep.addedToStock1 > 0 ? (
                          <span className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200">
                            +{rep.addedToStock1.toLocaleString()} PCS
                          </span>
                        ) : (
                          <span className="text-slate-400 font-normal">0 PCS</span>
                        )}
                      </td>

                      <td className="p-3.5 text-center whitespace-nowrap">
                        <div className="inline-flex flex-col items-center gap-1">
                          {rep.isStockPosted ? (
                            <span
                              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-bold ${
                                rep.isExactMatch
                                  ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                                  : "bg-amber-50 text-amber-800 border-amber-200"
                              }`}
                            >
                              <CheckCircle2 className="w-3 h-3" />
                              <span>{rep.isExactMatch ? "POSTED · MATCH" : "POSTED · DIFF"}</span>
                            </span>
                          ) : rep.needsRecovery ? (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-bold bg-rose-50 text-rose-700 border-rose-300">
                              <AlertTriangle className="w-3 h-3" />
                              <span>NEEDS RECOVERY</span>
                            </span>
                          ) : rep.pub.status === "rejected" ? (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-bold bg-slate-100 text-slate-600 border-slate-200">
                              <XCircle className="w-3 h-3" />
                              <span>REJECTED</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-bold bg-sky-50 text-sky-700 border-sky-200">
                              <Clock className="w-3 h-3" />
                              <span>
                                {rep.pub.status === "operator_scanning"
                                  ? "SCANNING"
                                  : rep.pub.status === "recount_requested"
                                  ? "RECOUNT"
                                  : "PENDING"}
                              </span>
                            </span>
                          )}
                          {rep.pub.modifiedAfterScanning && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[9px] font-bold bg-amber-100 text-amber-900 border-amber-300">
                              <Pencil className="w-2.5 h-2.5" />
                              <span>Modified After Scanning</span>
                            </span>
                          )}
                        </div>
                      </td>

                      <td className="p-3.5 text-right whitespace-nowrap print:hidden">
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => setSelectedInvoiceId(rep.pub.id)}
                            className="px-2.5 py-1 bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 rounded-lg text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer transition-colors"
                          >
                            <Eye className="w-3.5 h-3.5" />
                            <span>Open Report</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDownloadInvoicePdf(rep)}
                            disabled={downloadingPdfId === rep.pub.id}
                            className="px-2.5 py-1 bg-rose-50 hover:bg-rose-600 text-rose-700 hover:text-white border border-rose-200 hover:border-rose-600 rounded-lg text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer transition-colors disabled:opacity-50"
                            title={`Download organized PDF report for ${rep.pub.invoiceNumber}`}
                          >
                            <FileDown className="w-3.5 h-3.5" />
                            <span>{downloadingPdfId === rep.pub.id ? "..." : "PDF"}</span>
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr className="bg-slate-900 text-white font-mono font-bold text-xs">
                  <td colSpan={3} className="p-3.5 uppercase tracking-wider">
                    TOTAL ({filteredReports.length} INVOICES)
                  </td>
                  <td className="p-3.5 text-right text-blue-300">
                    {kpis.totalExcel.toLocaleString()} PCS
                  </td>
                  <td className="p-3.5 text-right text-indigo-300">
                    {kpis.totalScanned.toLocaleString()} PCS
                  </td>
                  <td
                    className={`p-3.5 text-right ${
                      kpis.netDiff === 0
                        ? "text-emerald-300"
                        : kpis.netDiff < 0
                        ? "text-rose-300"
                        : "text-amber-300"
                    }`}
                  >
                    {kpis.netDiff > 0 ? "+" : ""}
                    {kpis.netDiff.toLocaleString()} PCS
                  </td>
                  <td className="p-3.5 text-right text-emerald-300">
                    +{kpis.totalAddedS1.toLocaleString()} PCS
                  </td>
                  <td colSpan={2} className="p-3.5 text-right text-[10px] text-slate-400">
                    Authoritative Stock 1 Reconciliation
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
