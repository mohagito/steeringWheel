import React, {
  useState,
  useEffect,
  useMemo,
  useCallback,
  useRef,
  useDeferredValue,
  memo
} from "react";
import {
  Search,
  Download,
  Printer,
  RefreshCw,
  AlertTriangle,
  ArrowLeft,
  ShieldCheck,
  Lock,
  FileDown,
  Pencil,
  X,
  ChevronLeft,
  ChevronRight,
  CheckCircle2,
  Trash2,
  Eye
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
  fetchManagerExpectedInvoicesBatch,
  recoverPartialMeshExcelStockPosting,
  editPendingMeshExcelReferenceQuantity,
  editPostedMeshExcelReferenceQuantity,
  approveAndPostMeshExcelInvoice,
  deleteMeshExcelInvoiceWithoutStockImpact,
  markMeshExcelReportCheckedByManager
} from "../services/meshExcelWorkflowService";
import { formatSystemDateTime, getMoroccoTodayDateString } from "../utils/timeUtils";
import {
  downloadMeshVerificationInvoicePdf,
  EPP_NATUR_LOGO_PATH
} from "../services/meshVerificationPdfReport";
import {
  ReportLineRow,
  ComputedInvoiceReport,
  ReportStatusFilter,
  buildInvoiceCacheSignature,
  getStaleInvoiceIds,
  buildRelevantTransactionMap,
  computeSingleInvoiceReport,
  computeTabCounts,
  filterInvoiceReports,
  computeReportKpis,
  paginateReports,
  buildMasterReportCsvContent,
  buildSingleInvoiceCsvContent,
  triggerCsvFileDownload,
  escapeHtml
} from "../utils/meshVerificationReportUtils";

interface MeshVerificationReportWorkspaceProps {
  meshExcelInvoices: MeshExcelInvoicePublic[];
  references: Reference[];
  transactions: InventoryTransaction[];
  currentUser: User;
  onNavigateToInvoices?: () => void;
}

const DEFAULT_PAGE_SIZE = 25;
const PAGE_SIZE_OPTIONS = [25, 50, 100] as const;

function getInvoiceStatusDisplay(rep: ComputedInvoiceReport): {
  label: string;
  tone: string;
  dot: string;
} {
  if (rep.isStockPosted) {
    return {
      label: "Approved",
      tone: "text-emerald-700",
      dot: "bg-emerald-500"
    };
  }
  if (rep.needsRecovery) {
    return {
      label: "Needs Recovery",
      tone: "text-rose-700",
      dot: "bg-rose-500"
    };
  }
  if (rep.isRejected) {
    return {
      label: "Rejected",
      tone: "text-rose-700",
      dot: "bg-rose-500"
    };
  }
  if (rep.isVerified) {
    return {
      label: "Verified",
      tone: "text-blue-700",
      dot: "bg-blue-500"
    };
  }
  return {
    label: "Pending",
    tone: "text-slate-600",
    dot: "bg-slate-400"
  };
}

function getLineStatusDisplay(
  status: MeshExcelComparisonRow["status"],
  hasVerifiedAttempt: boolean
): { label: string; tone: string } {
  if (!hasVerifiedAttempt) {
    return { label: "Pending", tone: "text-slate-500" };
  }
  switch (status) {
    case "match":
      return { label: "Match", tone: "text-emerald-700" };
    case "insufficient":
      return { label: "Shortage", tone: "text-amber-700" };
    case "excess":
      return { label: "Excess", tone: "text-purple-700" };
    case "unexpected":
      return { label: "Unexpected", tone: "text-blue-700" };
    case "missing":
    default:
      return { label: "Not Scanned", tone: "text-rose-700" };
  }
}

interface InvoiceReportRowProps {
  rep: ComputedInvoiceReport;
  isChecked: boolean;
  isDownloadingPdf: boolean;
  isDeleting: boolean;
  onOpenReport: (invoiceId: string) => void;
  onDownloadPdf: (rep: ComputedInvoiceReport) => void;
  onDelete: (rep: ComputedInvoiceReport) => void;
}

const InvoiceReportRow = memo(function InvoiceReportRow({
  rep,
  isChecked,
  isDownloadingPdf,
  isDeleting,
  onOpenReport,
  onDownloadPdf,
  onDelete
}: InvoiceReportRowProps) {
  const status = getInvoiceStatusDisplay(rep);
  const diffColor = !rep.hasVerifiedAttempt
    ? "text-slate-400"
    : rep.difference === 0
    ? "text-emerald-700"
    : rep.difference < 0
    ? "text-rose-700"
    : "text-amber-700";

  const rowAccent = rep.hasDiscrepancy
    ? "border-l-2 border-l-amber-400"
    : rep.needsRecovery
    ? "border-l-2 border-l-rose-500"
    : "border-l-2 border-l-transparent";

  return (
    <tr
      onClick={() => onOpenReport(rep.pub.id)}
      className={`hover:bg-slate-50/90 transition-colors cursor-pointer group ${rowAccent}`}
    >
      <td className="px-4 py-3 whitespace-nowrap">
        <div className="font-mono font-semibold text-slate-900 group-hover:text-blue-700 transition-colors">
          {rep.pub.invoiceNumber}
        </div>
        <div className="text-[11px] font-mono tabular-nums text-slate-500 mt-0.5">
          {rep.pub.invoiceDate || "—"}
        </div>
      </td>

      <td className="px-4 py-3">
        <div
          className="text-xs font-medium text-slate-800 max-w-[200px] truncate"
          title={rep.pub.supplier}
        >
          {rep.pub.supplier || "—"}
        </div>
        <div className="text-[11px] font-mono tabular-nums text-slate-400 mt-0.5">
          {rep.excelRefCount} ref{rep.excelRefCount === 1 ? "" : "s"}
        </div>
      </td>

      <td className="px-4 py-3 whitespace-nowrap">
        <div
          className={`text-xs font-medium ${
            rep.operatorDisplay === "Pending"
              ? "text-slate-400"
              : "text-slate-800"
          }`}
        >
          {rep.operatorDisplay}
        </div>
      </td>

      <td className="px-4 py-3 text-right font-mono tabular-nums font-semibold text-slate-900 whitespace-nowrap">
        {rep.excelTotalQty.toLocaleString()}
      </td>

      <td className="px-4 py-3 text-right font-mono tabular-nums whitespace-nowrap">
        {rep.hasVerifiedAttempt ? (
          <>
            <div className="font-semibold text-slate-900">
              {rep.scannedTotalQty.toLocaleString()}
            </div>
            {rep.pub.modifiedAfterScanning &&
            rep.originalScannedTotalQty !== rep.scannedTotalQty ? (
              <div className="text-[11px] text-amber-700">
                Orig: {rep.originalScannedTotalQty.toLocaleString()}
              </div>
            ) : rep.scannedBoxCount > 0 ? (
              <div className="text-[11px] text-slate-400">
                {rep.scannedBoxCount} box{rep.scannedBoxCount === 1 ? "" : "es"}
              </div>
            ) : null}
          </>
        ) : (
          <span className="text-slate-400">—</span>
        )}
      </td>

      <td
        className={`px-4 py-3 text-right font-mono tabular-nums font-semibold whitespace-nowrap ${diffColor}`}
      >
        {rep.hasVerifiedAttempt ? (
          <>
            {rep.difference > 0 ? "+" : ""}
            {rep.difference.toLocaleString()}
          </>
        ) : (
          <span className="font-normal text-slate-400">—</span>
        )}
      </td>

      <td className="px-4 py-3 text-right font-mono tabular-nums whitespace-nowrap">
        {rep.isStockPosted || rep.addedToStock1 > 0 ? (
          <span className="font-semibold text-emerald-700">
            +{rep.addedToStock1.toLocaleString()}
          </span>
        ) : (
          <span className="text-slate-400">0</span>
        )}
      </td>

      <td className="px-4 py-3 whitespace-nowrap">
        <div className={`inline-flex items-center gap-1.5 text-xs font-semibold ${status.tone}`}>
          <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${status.dot}`} />
          <span>{status.label}</span>
        </div>
        {rep.pub.modifiedAfterScanning && (
          <div className="text-[11px] font-semibold text-amber-700 mt-0.5">
            Modified After Scanning
          </div>
        )}
      </td>

      <td
        className="px-4 py-3 text-right whitespace-nowrap print:hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="inline-flex items-center justify-end gap-1.5">
          <button
            type="button"
            onClick={() => onOpenReport(rep.pub.id)}
            title={
              isChecked
                ? `Checked${rep.pub.managerCheckedBy ? ` by ${rep.pub.managerCheckedBy}` : ""}${
                    rep.pub.managerCheckedAt
                      ? ` on ${formatSystemDateTime(rep.pub.managerCheckedAt)}`
                      : ""
                  } — Click to open report`
                : `Not yet opened by Manager — Click to view report ${rep.pub.invoiceNumber}`
            }
            className={
              isChecked
                ? "px-2.5 py-1 text-xs font-semibold text-emerald-800 bg-emerald-100 hover:bg-emerald-200/80 border border-emerald-300 rounded-md inline-flex items-center gap-1 shadow-2xs transition-colors cursor-pointer"
                : "px-2.5 py-1 text-xs font-semibold text-amber-900 bg-amber-100 hover:bg-amber-200/90 border border-amber-300 rounded-md inline-flex items-center gap-1 shadow-2xs transition-colors cursor-pointer"
            }
          >
            {isChecked ? (
              <>
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
                <span>Checked</span>
              </>
            ) : (
              <>
                <Eye className="w-3.5 h-3.5 text-amber-800 shrink-0" />
                <span>View</span>
              </>
            )}
          </button>
          <button
            type="button"
            onClick={() => onDownloadPdf(rep)}
            disabled={isDownloadingPdf}
            className="px-2.5 py-1 text-xs font-medium text-slate-700 hover:text-rose-700 border border-slate-200 hover:border-rose-200 hover:bg-rose-50/60 rounded-md inline-flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-50"
            title={`Download PDF report for ${rep.pub.invoiceNumber}`}
          >
            <FileDown className="w-3.5 h-3.5" />
            <span>{isDownloadingPdf ? "…" : "PDF"}</span>
          </button>
          <button
            type="button"
            onClick={() => onDelete(rep)}
            disabled={isDeleting}
            className="px-2 py-1 text-xs font-medium text-rose-600 hover:text-rose-700 border border-rose-200 hover:border-rose-300 hover:bg-rose-50 rounded-md inline-flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-50"
            title={`Delete invoice ${rep.pub.invoiceNumber} without affecting stock`}
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </td>
    </tr>
  );
});

interface DetailLineRowProps {
  index: number;
  line: ReportLineRow;
  hasVerifiedAttempt: boolean;
  canEdit: boolean;
  isEditing: boolean;
  onEdit: (line: ReportLineRow) => void;
}

const DetailLineRow = memo(function DetailLineRow({
  index,
  line,
  hasVerifiedAttempt,
  canEdit,
  isEditing,
  onEdit
}: DetailLineRowProps) {
  const status = getLineStatusDisplay(line.status, hasVerifiedAttempt);
  const diffTone = !hasVerifiedAttempt
    ? "text-slate-400"
    : line.difference === 0
    ? "text-emerald-700"
    : line.difference < 0
    ? "text-rose-700"
    : "text-amber-700";

  const rowDiscrepancyAccent =
    !hasVerifiedAttempt || line.difference === 0
      ? "border-l-2 border-l-transparent"
      : line.difference < 0
      ? "border-l-2 border-l-rose-400 bg-rose-50/25"
      : "border-l-2 border-l-amber-400 bg-amber-50/25";

  return (
    <tr className={`hover:bg-slate-50/80 transition-colors ${rowDiscrepancyAccent}`}>
      <td className="px-3.5 py-2.5 font-mono tabular-nums text-slate-400">
        {index + 1}
      </td>
      <td className="px-3.5 py-2.5 font-mono font-semibold text-slate-900 whitespace-nowrap">
        {line.reference}
      </td>
      <td
        className="px-3.5 py-2.5 text-slate-600 max-w-[240px] truncate"
        title={line.description}
      >
        {line.description || "—"}
      </td>
      <td className="px-3.5 py-2.5 text-right font-mono tabular-nums font-semibold text-slate-900 whitespace-nowrap">
        {line.excelQty.toLocaleString()}
      </td>
      <td className="px-3.5 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
        {hasVerifiedAttempt ? (
          <>
            <div className="font-semibold text-slate-900">
              {line.scannedQty.toLocaleString()}
            </div>
            {line.modifiedAfterScanning &&
            typeof line.originalScannedQty === "number" ? (
              <div className="text-[11px] text-amber-700">
                Orig: {line.originalScannedQty.toLocaleString()}
              </div>
            ) : line.boxCount > 0 ? (
              <div className="text-[11px] text-slate-400">
                {line.boxCount} box{line.boxCount > 1 ? "es" : ""}
              </div>
            ) : null}
          </>
        ) : (
          <span className="text-slate-400">—</span>
        )}
      </td>
      <td
        className={`px-3.5 py-2.5 text-right font-mono tabular-nums font-semibold whitespace-nowrap ${diffTone}`}
      >
        {hasVerifiedAttempt ? (
          <>
            {line.difference > 0 ? "+" : ""}
            {line.difference.toLocaleString()}
          </>
        ) : (
          <span className="font-normal">Pending</span>
        )}
      </td>
      <td className="px-3.5 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
        {line.addedToStock1 > 0 ? (
          <span className="font-semibold text-emerald-700">
            +{line.addedToStock1.toLocaleString()}
          </span>
        ) : (
          <span className="text-slate-400">0</span>
        )}
      </td>
      <td className="px-3.5 py-2.5 text-right font-mono tabular-nums text-slate-600 whitespace-nowrap">
        {line.stock1Before !== null && line.stock1After !== null
          ? `${line.stock1Before.toLocaleString()} → ${line.stock1After.toLocaleString()}`
          : "—"}
      </td>
      <td className="px-3.5 py-2.5 whitespace-nowrap">
        <div className={`text-xs font-semibold ${status.tone}`}>{status.label}</div>
        {line.modifiedAfterScanning && (
          <div className="text-[11px] text-amber-700">Modified After Scanning</div>
        )}
      </td>
      {canEdit && (
        <td className="px-3.5 py-2.5 text-right whitespace-nowrap print:hidden">
          <button
            type="button"
            disabled={isEditing}
            onClick={() => onEdit(line)}
            className="px-2.5 py-1 text-xs font-medium text-amber-800 hover:bg-amber-50 border border-amber-200 rounded-md inline-flex items-center gap-1 cursor-pointer transition-colors disabled:opacity-50"
            title={`Edit ${line.reference} posted quantity and adjust Stock 1`}
          >
            <Pencil className="w-3 h-3" />
            <span>{isEditing ? "Saving…" : "Edit"}</span>
          </button>
        </td>
      )}
    </tr>
  );
});

export default function MeshVerificationReportWorkspace({
  meshExcelInvoices,
  references,
  transactions,
  currentUser,
  onNavigateToInvoices
}: MeshVerificationReportWorkspaceProps) {
  const isManagerOrSupervisor =
    currentUser.role === "admin" || currentUser.role === "supervisor";

  const [privateMap, setPrivateMap] = useState<
    Record<string, MeshExcelInvoicePrivate | null>
  >({});
  const [loadingPrivateMap, setLoadingPrivateMap] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [selectedInvoiceId, setSelectedInvoiceId] = useState<string | null>(null);
  const [localCheckedIds, setLocalCheckedIds] = useState<Set<string>>(() => new Set());
  const [searchQuery, setSearchQuery] = useState("");
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const [statusFilter, setStatusFilter] = useState<ReportStatusFilter>("ALL");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE);
  const [recoveringId, setRecoveringId] = useState<string | null>(null);
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [downloadingPdfId, setDownloadingPdfId] = useState<string | null>(null);
  const [editingRefKey, setEditingRefKey] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Differential cache & in-flight deduplication refs to eliminate redundant N+1 Firestore reads
  const fetchedSignaturesRef = useRef<Record<string, string>>({});
  const inFlightIdsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Build per-invoice signature snapshot so we only fetch newly added or changed invoices
  const invoiceSignatures = useMemo(() => {
    const map: Record<string, string> = {};
    for (const inv of meshExcelInvoices) {
      map[inv.id] = buildInvoiceCacheSignature(inv);
    }
    return map;
  }, [meshExcelInvoices]);

  const fetchPrivateInvoices = useCallback(
    async (idsToFetch: string[], force = false) => {
      if (!isManagerOrSupervisor || idsToFetch.length === 0) return;

      const deduped = force
        ? Array.from(new Set(idsToFetch))
        : idsToFetch.filter((id) => !inFlightIdsRef.current.has(id));
      if (deduped.length === 0) return;

      for (const id of deduped) {
        inFlightIdsRef.current.add(id);
      }
      setLoadingPrivateMap(true);
      setSyncError(null);

      try {
        const fetched = await fetchManagerExpectedInvoicesBatch(deduped, currentUser);
        if (!mountedRef.current) return;

        setPrivateMap((prev) => ({ ...prev, ...fetched }));
        for (const id of deduped) {
          if (invoiceSignatures[id]) {
            fetchedSignaturesRef.current[id] = invoiceSignatures[id];
          }
        }
      } catch (err: any) {
        if (!mountedRef.current) return;
        setSyncError(
          err?.message || "Could not load expected Excel line details. Click Refresh to retry."
        );
      } finally {
        for (const id of deduped) {
          inFlightIdsRef.current.delete(id);
        }
        if (mountedRef.current && inFlightIdsRef.current.size === 0) {
          setLoadingPrivateMap(false);
        }
      }
    },
    [isManagerOrSupervisor, currentUser, invoiceSignatures]
  );

  // Automatically fetch ONLY missing or signature-changed private documents
  useEffect(() => {
    if (!isManagerOrSupervisor) return;
    if (meshExcelInvoices.length === 0) {
      setPrivateMap({});
      fetchedSignaturesRef.current = {};
      return;
    }

    const staleIds = getStaleInvoiceIds(
      meshExcelInvoices,
      fetchedSignaturesRef.current,
      false
    );
    if (staleIds.length > 0) {
      void fetchPrivateInvoices(staleIds, false);
    }
  }, [meshExcelInvoices, isManagerOrSupervisor, fetchPrivateInvoices]);

  const handleRefreshAll = useCallback(() => {
    const allIds = meshExcelInvoices.map((inv) => inv.id);
    if (selectedInvoiceId) {
      void fetchPrivateInvoices([selectedInvoiceId], true);
      return;
    }
    void fetchPrivateInvoices(allIds, true);
  }, [meshExcelInvoices, selectedInvoiceId, fetchPrivateInvoices]);

  // Index only transactions actually referenced by legacy private stockOperationIds
  const relevantTxMap = useMemo(
    () => buildRelevantTransactionMap(transactions, privateMap),
    [transactions, privateMap]
  );

  // Compute all invoice reconciliation reports (single source of truth)
  const allReports = useMemo<ComputedInvoiceReport[]>(() => {
    return meshExcelInvoices.map((pub) =>
      computeSingleInvoiceReport(pub, privateMap[pub.id] || null, references, relevantTxMap)
    );
  }, [meshExcelInvoices, privateMap, references, relevantTxMap]);

  // Single-pass tab counts (replaces 5 separate .filter() calls per render)
  const tabCounts = useMemo(() => computeTabCounts(allReports), [allReports]);

  // Fast filtered reports using deferred search query & precomputed search index
  const filteredReports = useMemo(
    () =>
      filterInvoiceReports(allReports, {
        searchQuery: deferredSearchQuery,
        statusFilter,
        dateFrom,
        dateTo
      }),
    [allReports, deferredSearchQuery, statusFilter, dateFrom, dateTo]
  );

  // Reset to page 1 whenever active filters change
  useEffect(() => {
    setPage(1);
  }, [deferredSearchQuery, statusFilter, dateFrom, dateTo, pageSize]);

  // Paginated slice for fast DOM rendering on large datasets (KPIs & footer still reflect ALL matching invoices)
  const paginated = useMemo(
    () => paginateReports(filteredReports, page, pageSize),
    [filteredReports, page, pageSize]
  );

  // Executive KPIs across all matching filtered reports
  const kpis = useMemo(() => computeReportKpis(filteredReports), [filteredReports]);

  const selectedReport = useMemo(
    () =>
      selectedInvoiceId
        ? allReports.find((r) => r.pub.id === selectedInvoiceId) || null
        : null,
    [allReports, selectedInvoiceId]
  );

  const hasActiveFilters = Boolean(
    searchQuery || statusFilter !== "ALL" || dateFrom || dateTo
  );

  const handleResetFilters = useCallback(() => {
    setSearchQuery("");
    setStatusFilter("ALL");
    setDateFrom("");
    setDateTo("");
    setPage(1);
  }, []);

  const handleOpenReport = useCallback(
    (invoiceId: string) => {
      setSelectedInvoiceId(invoiceId);
      const target = allReports.find((r) => r.pub.id === invoiceId);
      const alreadyChecked = Boolean(
        target?.pub.managerCheckedAt || localCheckedIds.has(invoiceId)
      );
      if (!alreadyChecked && isManagerOrSupervisor) {
        setLocalCheckedIds((prev) => {
          const next = new Set(prev);
          next.add(invoiceId);
          return next;
        });
        void markMeshExcelReportCheckedByManager({
          invoiceId,
          actingUser: currentUser
        }).catch((err) => {
          console.warn("Could not persist manager checked status:", err);
        });
      }
    },
    [allReports, localCheckedIds, isManagerOrSupervisor, currentUser]
  );

  const handleExportMasterCsv = useCallback(() => {
    if (filteredReports.length === 0) {
      Swal.fire({
        icon: "info",
        title: "No Reports to Export",
        text: "There are no verification records matching the current filters."
      });
      return;
    }
    const csv = buildMasterReportCsvContent(filteredReports);
    triggerCsvFileDownload(
      `EPP_NATUR_Mesh_Verification_Report_${getMoroccoTodayDateString()}.csv`,
      csv
    );
  }, [filteredReports]);

  const handleExportSingleInvoiceCsv = useCallback((rep: ComputedInvoiceReport) => {
    const csv = buildSingleInvoiceCsvContent(rep);
    triggerCsvFileDownload(
      `Verification_Report_${rep.pub.invoiceNumber}_${getMoroccoTodayDateString()}.csv`,
      csv
    );
  }, []);

  const handleDownloadInvoicePdf = useCallback(
    async (rep: ComputedInvoiceReport) => {
      setDownloadingPdfId(rep.pub.id);
      try {
        let reportToExport = rep;
        if (!rep.priv) {
          try {
            const freshPriv = await fetchManagerExpectedInvoice(rep.pub.id, currentUser);
            if (freshPriv) {
              setPrivateMap((prev) => ({ ...prev, [rep.pub.id]: freshPriv }));
              if (invoiceSignatures[rep.pub.id]) {
                fetchedSignaturesRef.current[rep.pub.id] = invoiceSignatures[rep.pub.id];
              }
              reportToExport = computeSingleInvoiceReport(
                rep.pub,
                freshPriv,
                references,
                relevantTxMap
              );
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
    },
    [currentUser, invoiceSignatures, references, relevantTxMap]
  );

  const handleEditLineQuantity = useCallback(
    async (rep: ComputedInvoiceReport, line: ReportLineRow) => {
      const isPendingEditable =
        !rep.isStockPosted &&
        rep.pub.status === "operator_submitted" &&
        rep.hasVerifiedAttempt;
      if (!isManagerOrSupervisor || rep.isRejected || (!rep.isStockPosted && !isPendingEditable)) return;

      const liveRef = references.find(
        (r) => r.code.trim().toUpperCase() === line.reference
      );
      const currentStock1 = liveRef ? Number(liveRef.stock1) || 0 : null;
      const safeRef = escapeHtml(line.reference);
      const safeInvNum = escapeHtml(rep.pub.invoiceNumber);
      const currentQty = rep.isStockPosted ? line.addedToStock1 : line.scannedQty;
      const origScanQty = typeof line.originalScannedQty === "number" ? line.originalScannedQty : line.scannedQty;

      const { value: formValues } = await Swal.fire({
        title: `Edit ${safeRef} (${safeInvNum})`,
        html: `
          <div style="text-align:left;font-size:12px;color:#334155;line-height:1.5;font-family:monospace;">
            <div style="padding:10px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;margin-bottom:12px;">
              <div><strong>Reference:</strong> ${safeRef}</div>
              <div><strong>Excel Expected:</strong> ${line.excelQty.toLocaleString()} PCS</div>
              <div><strong>Original Operator Scan:</strong> ${origScanQty.toLocaleString()} PCS</div>
              <div><strong>${rep.isStockPosted ? "Current Approved Qty" : "Current Qty"}:</strong> <span style="color:#047857;font-weight:700;">${currentQty.toLocaleString()} PCS</span></div>
              ${
                currentStock1 !== null
                  ? `<div><strong>Live Stock 1:</strong> ${currentStock1.toLocaleString()} PCS</div>`
                  : ""
              }
            </div>
            <label style="display:block;font-weight:700;margin-bottom:4px;font-size:11px;">
              Corrected Quantity (PCS)
            </label>
            <input id="swal-edit-mesh-qty" type="number" min="0" step="1" value="${currentQty}"
              style="width:100%;padding:8px 10px;border:1px solid #cbd5e1;border-radius:8px;font-size:14px;font-weight:700;margin-bottom:10px;box-sizing:border-box;" />
            <label style="display:block;font-weight:700;margin-bottom:4px;font-size:11px;">
              Reason for Modification *
            </label>
            <input id="swal-edit-mesh-reason" type="text" placeholder="e.g. Operator scanned duplicate box / wrong quantity"
              style="width:100%;padding:8px 10px;border:1px solid #cbd5e1;border-radius:8px;font-size:12px;box-sizing:border-box;" />
            <div style="margin-top:10px;padding:8px 10px;background:#fffbeb;border:1px solid #fde68a;border-radius:8px;color:#92400e;font-size:11px;font-family:sans-serif;">
              ${
                rep.isStockPosted
                  ? "<strong>Automatic Stock 1 Update:</strong> Reducing removes the difference from Stock 1; increasing adds the difference. Marked as <strong>Modified After Scanning</strong>."
                  : "<strong>Pending Manager Approval (0 Stock Change):</strong> Saves corrected quantity while preserving original operator scan. Stock 1 updates only on final approval. Marked as <strong>Modified After Scanning</strong>."
              }
            </div>
          </div>
        `,
        focusConfirm: false,
        showCancelButton: true,
        confirmButtonColor: "#d97706",
        cancelButtonColor: "#64748b",
        confirmButtonText: rep.isStockPosted ? "Save & Update Stock 1" : "Save Correction",
        preConfirm: () => {
          const qtyInput = document.getElementById(
            "swal-edit-mesh-qty"
          ) as HTMLInputElement | null;
          const reasonInput = document.getElementById(
            "swal-edit-mesh-reason"
          ) as HTMLInputElement | null;
          const rawQty = qtyInput ? qtyInput.value.trim() : "";
          const parsedQty = Number(rawQty);
          const reason = reasonInput ? reasonInput.value.trim() : "";

          if (rawQty === "" || !Number.isInteger(parsedQty) || parsedQty < 0) {
            Swal.showValidationMessage("Enter a valid whole number (0 or greater).");
            return false;
          }
          if (parsedQty === currentQty) {
            Swal.showValidationMessage(
              `Quantity is already ${currentQty.toLocaleString()} PCS.`
            );
            return false;
          }
          if (!reason) {
            Swal.showValidationMessage(
              "Please enter a reason for modifying this invoice after scanning."
            );
            return false;
          }
          return { newQuantity: parsedQty, reason };
        }
      });

      if (!formValues) return;

      const editKey = `${rep.pub.id}::${line.reference}`;
      const requestId = `mxl-edit-${rep.pub.id}-${line.reference}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setEditingRefKey(editKey);
      try {
        if (rep.isStockPosted) {
          const res = await editPostedMeshExcelReferenceQuantity({
            invoiceId: rep.pub.id,
            reference: line.reference,
            newQuantity: formValues.newQuantity,
            reason: formValues.reason,
            actingUser: currentUser,
            requestId
          });
          await fetchPrivateInvoices([rep.pub.id], true);
          const deltaStr =
            res.adjustment.delta > 0
              ? `+${res.adjustment.delta.toLocaleString()}`
              : res.adjustment.delta.toLocaleString();
          Swal.fire({
            icon: "success",
            title: "Invoice & Stock 1 Updated",
            text: `${line.reference} updated from ${res.adjustment.oldQty.toLocaleString()} to ${res.adjustment.newQty.toLocaleString()} PCS (${deltaStr} PCS). Stock 1: ${res.stock1Before.toLocaleString()} → ${res.stock1After.toLocaleString()} PCS. Marked "Modified After Scanning".`,
            confirmButtonColor: "#059669"
          });
        } else {
          const res = await editPendingMeshExcelReferenceQuantity({
            invoiceId: rep.pub.id,
            reference: line.reference,
            newQuantity: formValues.newQuantity,
            reason: formValues.reason,
            actingUser: currentUser,
            requestId
          });
          await fetchPrivateInvoices([rep.pub.id], true);
          Swal.fire({
            icon: "success",
            title: "Pending Invoice Corrected",
            text: `${line.reference} updated from ${res.adjustment.oldQty.toLocaleString()} to ${res.adjustment.newQty.toLocaleString()} PCS (0 stock posted until Manager approval). Marked "Modified After Scanning".`,
            confirmButtonColor: "#059669"
          });
        }
      } catch (err: any) {
        Swal.fire({
          icon: "error",
          title: "Modification Blocked",
          text: err?.message || "Could not update invoice quantity."
        });
      } finally {
        setEditingRefKey(null);
      }
    },
    [isManagerOrSupervisor, references, currentUser, fetchPrivateInvoices]
  );

  const handleRecoverInvoice = useCallback(
    async (rep: ComputedInvoiceReport) => {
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
        // Refresh ONLY the recovered invoice's private doc
        await fetchPrivateInvoices([rep.pub.id], true);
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
    },
    [currentUser, fetchPrivateInvoices]
  );

  const handleApproveVerifiedInvoice = useCallback(
    async (rep: ComputedInvoiceReport) => {
      if (!isManagerOrSupervisor || !rep.isVerified || rep.isStockPosted) return;
      const safeInv = escapeHtml(rep.pub.invoiceNumber);
      const confirm = await Swal.fire({
        icon: "question",
        title: `Approve & Post Invoice ${safeInv}?`,
        html: `
          <div style="text-align:left;font-size:12px;color:#334155;line-height:1.6;font-family:monospace;">
            <div><strong>Expected Excel Total:</strong> ${rep.excelTotalQty.toLocaleString()} PCS</div>
            <div><strong>Final Quantity to Post to Stock 1:</strong> <span style="color:#047857;font-weight:700;">+${rep.scannedTotalQty.toLocaleString()} PCS</span></div>
            ${
              rep.pub.modifiedAfterScanning
                ? `<div style="margin-top:6px;padding:6px 8px;background:#fffbeb;border:1px solid #fde68a;border-radius:6px;color:#92400e;"><strong>Modified After Scanning</strong> (Original scan: ${rep.originalScannedTotalQty.toLocaleString()} PCS) — only the final corrected quantities will be added to Stock 1.</div>`
                : ""
            }
          </div>
        `,
        showCancelButton: true,
        confirmButtonColor: "#059669",
        cancelButtonColor: "#64748b",
        confirmButtonText: "Approve & Post to Stock 1"
      });
      if (!confirm.isConfirmed) return;

      setApprovingId(rep.pub.id);
      try {
        const res = await approveAndPostMeshExcelInvoice({
          invoiceId: rep.pub.id,
          actingUser: currentUser,
          comment: "Approved from Verification Reports"
        });
        await fetchPrivateInvoices([rep.pub.id], true);
        Swal.fire({
          icon: "success",
          title: "Invoice Approved & Posted",
          text: `Invoice ${res.publicInvoice.invoiceNumber} approved. Added +${res.approvedTotalQuantity.toLocaleString()} PCS to Stock 1.`,
          confirmButtonColor: "#059669"
        });
      } catch (err: any) {
        Swal.fire({
          icon: "error",
          title: "Approval Blocked",
          text: err?.message || "Could not approve and post this invoice."
        });
      } finally {
        setApprovingId(null);
      }
    },
    [isManagerOrSupervisor, currentUser, fetchPrivateInvoices]
  );

  const handleDetailEdit = useCallback(
    (line: ReportLineRow) => {
      if (selectedReport) {
        void handleEditLineQuantity(selectedReport, line);
      }
    },
    [selectedReport, handleEditLineQuantity]
  );

  const handleDeleteReportInvoice = useCallback(
    async (rep: ComputedInvoiceReport) => {
      if (!isManagerOrSupervisor || deletingId) return;

      const safeInvNum = escapeHtml(rep.pub.invoiceNumber);
      const safeSupplier = escapeHtml(rep.pub.supplier || "—");
      const safeDate = escapeHtml(rep.pub.invoiceDate || "—");

      const confirmRes = await Swal.fire({
        icon: "warning",
        title: `Delete Invoice ${safeInvNum}?`,
        html: `
          <div style="text-align:left;font-size:12px;color:#334155;line-height:1.6;">
            <div style="padding:10px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;font-family:monospace;">
              <div><strong>Invoice:</strong> ${safeInvNum}</div>
              <div><strong>Supplier:</strong> ${safeSupplier}</div>
              <div><strong>Worksheet Date:</strong> ${safeDate}</div>
            </div>
          </div>
        `,
        showCancelButton: true,
        confirmButtonColor: "#dc2626",
        cancelButtonColor: "#64748b",
        confirmButtonText: "Delete Invoice (Keep Stock Unchanged)",
        cancelButtonText: "Cancel"
      });

      if (!confirmRes.isConfirmed) return;

      setDeletingId(rep.pub.id);
      try {
        await deleteMeshExcelInvoiceWithoutStockImpact({
          invoiceId: rep.pub.id,
          actingUser: currentUser
        });
        if (selectedInvoiceId === rep.pub.id) {
          setSelectedInvoiceId(null);
        }
        delete fetchedSignaturesRef.current[rep.pub.id];
        setPrivateMap((prev) => {
          const next = { ...prev };
          delete next[rep.pub.id];
          return next;
        });
        Swal.fire({
          icon: "success",
          title: "Invoice Deleted",
          text: `Invoice ${rep.pub.invoiceNumber} was deleted. Stock 1, Stock 2, and Stock 3 were NOT affected.`,
          confirmButtonColor: "#059669"
        });
      } catch (err: any) {
        Swal.fire({
          icon: "error",
          title: "Delete Failed",
          text: err?.message || "Could not delete this Mesh Excel invoice."
        });
      } finally {
        setDeletingId(null);
      }
    },
    [isManagerOrSupervisor, deletingId, currentUser, selectedInvoiceId]
  );

  if (!isManagerOrSupervisor) {
    return (
      <div className="p-8 bg-white border border-slate-200 rounded-lg text-center space-y-2">
        <Lock className="w-7 h-7 text-slate-400 mx-auto" />
        <div className="text-sm font-semibold text-slate-800">
          Manager or Supervisor Access Required
        </div>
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
    const detailStatus = getInvoiceStatusDisplay(selectedReport);
    const discrepancyNote =
      priv?.approvalComment ||
      latestAttempt?.discrepancyNote ||
      latestAttempt?.notes ||
      "";
    const canEditLines =
      isManagerOrSupervisor &&
      !selectedReport.isRejected &&
      (selectedReport.isStockPosted ||
        (selectedReport.isVerified && selectedReport.hasVerifiedAttempt));
    const diffTone = !selectedReport.hasVerifiedAttempt
      ? "text-slate-400"
      : selectedReport.difference === 0
      ? "text-emerald-700"
      : selectedReport.difference < 0
      ? "text-rose-700"
      : "text-amber-700";

    return (
      <div className="space-y-4" id="mesh-verification-detail-report">
        {/* Top Action Bar (Hidden in Print) */}
        <div className="flex flex-wrap items-center justify-between gap-2 print:hidden">
          <button
            type="button"
            onClick={() => setSelectedInvoiceId(null)}
            className="px-3 py-1.5 bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>All Reports</span>
          </button>

          <div className="flex flex-wrap items-center gap-2">
            {selectedReport.isVerified && !selectedReport.isStockPosted && (
              <button
                type="button"
                onClick={() => handleApproveVerifiedInvoice(selectedReport)}
                disabled={approvingId === pub.id}
                className="px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>
                  {approvingId === pub.id ? "Approving…" : "Approve & Post to Stock 1"}
                </span>
              </button>
            )}
            <button
              type="button"
              onClick={handleRefreshAll}
              disabled={loadingPrivateMap}
              className="px-3 py-1.5 bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${loadingPrivateMap ? "animate-spin" : ""}`}
              />
              <span>Refresh</span>
            </button>
            <button
              type="button"
              onClick={() => handleDownloadInvoicePdf(selectedReport)}
              disabled={downloadingPdfId === pub.id}
              className="px-3 py-1.5 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <FileDown className="w-3.5 h-3.5" />
              <span>
                {downloadingPdfId === pub.id ? "Generating…" : "PDF"}
              </span>
            </button>
            <button
              type="button"
              onClick={() => handleExportSingleInvoiceCsv(selectedReport)}
              className="px-3 py-1.5 bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>CSV</span>
            </button>
            <button
              type="button"
              onClick={() => window.print()}
              className="px-3 py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-lg text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>Print</span>
            </button>
            <button
              type="button"
              onClick={() => handleDeleteReportInvoice(selectedReport)}
              disabled={deletingId === pub.id}
              title={`Delete invoice ${pub.invoiceNumber} without affecting stock`}
              className="px-3 py-1.5 bg-white hover:bg-rose-50 border border-rose-200 hover:border-rose-300 text-rose-600 hover:text-rose-700 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>{deletingId === pub.id ? "Deleting…" : "Delete"}</span>
            </button>
          </div>
        </div>

        {/* Printable Formal Report Document */}
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          {/* Clean Header with EPP NATUR Logo */}
          <div className="px-5 py-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex flex-col sm:flex-row sm:items-center gap-4">
              <img
                src={EPP_NATUR_LOGO_PATH}
                alt="E.P.P. Natur"
                className="h-9 w-auto object-contain shrink-0 self-start"
              />
              <div className="sm:border-l sm:border-slate-200 sm:pl-4">
                <h2 className="text-lg font-bold font-mono text-slate-900 tracking-tight">
                  Invoice {pub.invoiceNumber}
                </h2>
                <div className="text-xs text-slate-500 mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                  <span>{pub.supplier || "—"}</span>
                  <span className="text-slate-300">/</span>
                  <span className="font-mono tabular-nums">{pub.invoiceDate || "—"}</span>
                  {pub.originalFilename && (
                    <>
                      <span className="text-slate-300">/</span>
                      <span className="truncate max-w-[260px]" title={pub.originalFilename}>
                        {pub.originalFilename}
                      </span>
                    </>
                  )}
                </div>
              </div>
            </div>

            <div className="sm:text-right shrink-0 space-y-1">
              <div className={`inline-flex items-center gap-1.5 text-xs font-semibold ${detailStatus.tone}`}>
                <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${detailStatus.dot}`} />
                <span>{detailStatus.label}</span>
              </div>
              {pub.modifiedAfterScanning && (
                <div className="text-[11px] font-semibold text-amber-700">
                  Modified After Scanning
                </div>
              )}
              <div className="text-[11px] font-mono tabular-nums text-slate-400">
                {formatSystemDateTime(new Date().toISOString())}
              </div>
            </div>
          </div>

          {/* Unified 4-Column Metric Strip */}
          <div className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 border-b border-slate-200">
            <div className="px-5 py-3.5">
              <div className="text-xs text-slate-500">Expected (Excel)</div>
              <div className="text-xl font-bold font-mono tabular-nums text-slate-900 mt-1">
                {selectedReport.excelTotalQty.toLocaleString()}{" "}
                <span className="text-xs font-normal text-slate-400">PCS</span>
              </div>
              <div className="text-[11px] text-slate-500 mt-0.5">
                {selectedReport.excelRefCount} reference
                {selectedReport.excelRefCount === 1 ? "" : "s"}
              </div>
            </div>

            <div className="px-5 py-3.5">
              <div className="text-xs text-slate-500">
                {pub.modifiedAfterScanning ? "Final Scanned (Corrected)" : "Operator Scanned"}
              </div>
              <div className="text-xl font-bold font-mono tabular-nums text-slate-900 mt-1">
                {selectedReport.hasVerifiedAttempt ? (
                  <>
                    {selectedReport.scannedTotalQty.toLocaleString()}{" "}
                    <span className="text-xs font-normal text-slate-400">PCS</span>
                  </>
                ) : (
                  <span className="text-slate-400 font-normal">Pending</span>
                )}
              </div>
              <div className="text-[11px] mt-0.5">
                {!selectedReport.hasVerifiedAttempt ? (
                  <span className="text-slate-500">Awaiting operator</span>
                ) : pub.modifiedAfterScanning &&
                  selectedReport.originalScannedTotalQty !== selectedReport.scannedTotalQty ? (
                  <span className="text-amber-700 font-medium font-mono tabular-nums">
                    Orig scan: {selectedReport.originalScannedTotalQty.toLocaleString()} PCS
                  </span>
                ) : (
                  <span className="text-slate-500">
                    {selectedReport.scannedBoxCount} box scan{selectedReport.scannedBoxCount === 1 ? "" : "s"}
                  </span>
                )}
              </div>
            </div>

            <div className="px-5 py-3.5">
              <div className="text-xs text-slate-500">Difference</div>
              <div className={`text-xl font-bold font-mono tabular-nums mt-1 ${diffTone}`}>
                {selectedReport.hasVerifiedAttempt ? (
                  <>
                    {selectedReport.difference > 0 ? "+" : ""}
                    {selectedReport.difference.toLocaleString()}{" "}
                    <span className="text-xs font-normal text-slate-400">PCS</span>
                  </>
                ) : (
                  <span className="font-normal">—</span>
                )}
              </div>
              <div className="text-[11px] text-slate-500 mt-0.5">
                {!selectedReport.hasVerifiedAttempt
                  ? "Pending scan"
                  : selectedReport.difference === 0
                  ? "Exact match"
                  : selectedReport.difference < 0
                  ? "Shortage vs Excel"
                  : "Excess vs Excel"}
              </div>
            </div>

            <div className="px-5 py-3.5">
              <div className="text-xs text-slate-500">Stock 1 Posted</div>
              <div className="text-xl font-bold font-mono tabular-nums text-emerald-700 mt-1">
                +{selectedReport.addedToStock1.toLocaleString()}{" "}
                <span className="text-xs font-normal text-emerald-600/80">PCS</span>
              </div>
              <div className="text-[11px] text-slate-500 mt-0.5">
                {selectedReport.isStockPosted
                  ? "Confirmed in Stock 1"
                  : "Not posted yet"}
              </div>
            </div>
          </div>

          {/* Concise Audit Metadata Bar (Zero Duplicate Metrics) */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 px-5 py-2.5 bg-slate-50/70 border-b border-slate-200 text-xs">
            <div>
              <span className="text-slate-500">Uploaded by </span>
              <span className="font-medium text-slate-900">
                {pub.confirmedBy || "—"}
              </span>
            </div>
            <div>
              <span className="text-slate-500">Scanned by </span>
              <span className="font-medium text-slate-900">
                {selectedReport.operatorDisplay}
              </span>
              {latestAttempt?.submittedAt && (
                <span className="text-slate-400 font-mono text-[11px] ml-1.5">
                  {formatSystemDateTime(latestAttempt.submittedAt)}
                </span>
              )}
            </div>
            <div>
              <span className="text-slate-500">Approved </span>
              <span className="font-medium text-slate-900">
                {selectedReport.isStockPosted
                  ? pub.approvedBy || "Confirmed"
                  : "Not yet"}
              </span>
              {pub.stockPostedAt && (
                <span className="text-slate-400 font-mono text-[11px] ml-1.5">
                  {formatSystemDateTime(pub.stockPostedAt)}
                </span>
              )}
            </div>
          </div>

          {/* Safe Recovery Banner if interrupted */}
          {selectedReport.needsRecovery && (
            <div className="mx-5 mt-4 p-3.5 bg-rose-50 border border-rose-200 rounded-lg flex flex-col sm:flex-row sm:items-center justify-between gap-3 print:hidden">
              <div className="text-xs text-rose-900 space-y-0.5">
                <div className="font-semibold text-rose-800 flex items-center gap-1.5">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>Interrupted Stock 1 Posting Detected</span>
                </div>
                <p className="text-rose-800/90">
                  {pub.stockPostingError ||
                    priv?.stockPostingError ||
                    "Stock 1 posting did not finish all references. Run Safe Recovery to complete remaining references without double-counting."}
                </p>
              </div>
              <button
                type="button"
                disabled={recoveringId === pub.id}
                onClick={() => handleRecoverInvoice(selectedReport)}
                className="px-3.5 py-1.5 bg-rose-600 hover:bg-rose-700 text-white rounded-md text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer shrink-0 disabled:opacity-50"
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>
                  {recoveringId === pub.id ? "Recovering…" : "Run Safe Recovery"}
                </span>
              </button>
            </div>
          )}

          {/* Discrepancy / Operator Note */}
          {discrepancyNote && (
            <div className="mx-5 mt-4 px-3.5 py-2.5 bg-amber-50/70 border border-amber-200 rounded-lg text-xs text-amber-950">
              <span className="font-semibold text-amber-800 mr-1.5">
                Operator Note:
              </span>
              <span>{discrepancyNote}</span>
            </div>
          )}

          {/* Line-by-Line Reference Comparison Table */}
          <div className="p-5">
            <div className="flex items-center justify-between mb-2.5">
              <h3 className="text-xs font-semibold text-slate-700">
                Reference Reconciliation ({selectedReport.lines.length} line
                {selectedReport.lines.length === 1 ? "" : "s"})
              </h3>
              <span className="text-[11px] text-slate-400">
                Quantities in PCS · Stock 2 &amp; Stock 3 unchanged
              </span>
            </div>

            <div className="border border-slate-200 rounded-lg overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-medium text-slate-500">
                    <th className="px-3.5 py-2.5 w-10">#</th>
                    <th className="px-3.5 py-2.5">Reference</th>
                    <th className="px-3.5 py-2.5">Description</th>
                    <th className="px-3.5 py-2.5 text-right">Excel</th>
                    <th className="px-3.5 py-2.5 text-right">Scanned</th>
                    <th className="px-3.5 py-2.5 text-right">Difference</th>
                    <th className="px-3.5 py-2.5 text-right">Stock 1 Added</th>
                    <th className="px-3.5 py-2.5 text-right">Stock 1 Audit</th>
                    <th className="px-3.5 py-2.5">Status</th>
                    {canEditLines && (
                      <th className="px-3.5 py-2.5 text-right print:hidden">Edit</th>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {selectedReport.lines.map((line, idx) => (
                    <DetailLineRow
                      key={line.reference}
                      index={idx}
                      line={line}
                      hasVerifiedAttempt={selectedReport.hasVerifiedAttempt}
                      canEdit={canEditLines}
                      isEditing={editingRefKey === `${pub.id}::${line.reference}`}
                      onEdit={handleDetailEdit}
                    />
                  ))}
                </tbody>
                <tfoot>
                  <tr className="bg-slate-50 border-t-2 border-slate-200 font-mono tabular-nums font-semibold text-xs text-slate-900">
                    <td colSpan={3} className="px-3.5 py-2.5 font-sans">
                      Total ({selectedReport.lines.length} references)
                    </td>
                    <td className="px-3.5 py-2.5 text-right">
                      {selectedReport.excelTotalQty.toLocaleString()}
                    </td>
                    <td className="px-3.5 py-2.5 text-right">
                      {selectedReport.hasVerifiedAttempt
                        ? selectedReport.scannedTotalQty.toLocaleString()
                        : "—"}
                    </td>
                    <td className={`px-3.5 py-2.5 text-right ${diffTone}`}>
                      {selectedReport.hasVerifiedAttempt ? (
                        <>
                          {selectedReport.difference > 0 ? "+" : ""}
                          {selectedReport.difference.toLocaleString()}
                        </>
                      ) : (
                        <span className="font-normal">Pending</span>
                      )}
                    </td>
                    <td className="px-3.5 py-2.5 text-right text-emerald-700">
                      +{selectedReport.addedToStock1.toLocaleString()}
                    </td>
                    <td
                      colSpan={canEditLines ? 3 : 2}
                      className="px-3.5 py-2.5 text-right font-sans font-normal text-[11px] text-slate-400"
                    >
                      All figures in PCS
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>

          {/* Manager Post-Scan Correction History (Structured Audit Table) */}
          {pub.postScanAdjustments && pub.postScanAdjustments.length > 0 && (
            <div className="px-5 pb-5 space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-amber-800">
                  Modified After Scanning — Correction History ({pub.postScanAdjustments.length})
                </h3>
                <span className="text-[11px] text-slate-400">
                  Original operator scan preserved
                </span>
              </div>
              <div className="border border-amber-200 rounded-lg overflow-x-auto">
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="bg-amber-50/70 border-b border-amber-200 text-[11px] font-medium text-amber-900">
                      <th className="px-3 py-2">Reference</th>
                      <th className="px-3 py-2 text-right">Orig Scan</th>
                      <th className="px-3 py-2 text-right">Previous &rarr; Corrected</th>
                      <th className="px-3 py-2 text-right">Diff</th>
                      <th className="px-3 py-2 text-right">Stock 1 Impact</th>
                      <th className="px-3 py-2">Manager &amp; Time</th>
                      <th className="px-3 py-2">Reason</th>
                      <th className="px-3 py-2">Movement Ref</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-amber-100 bg-white">
                    {pub.postScanAdjustments.map((adj) => (
                      <tr key={adj.id} className="hover:bg-amber-50/30">
                        <td className="px-3 py-2 font-mono font-semibold text-slate-900 whitespace-nowrap">
                          {adj.reference}
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-600 whitespace-nowrap">
                          {typeof adj.originalScannedQty === "number"
                            ? adj.originalScannedQty.toLocaleString()
                            : "—"}
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                          <span className="text-slate-500">{adj.oldQty.toLocaleString()}</span>
                          {" \u2192 "}
                          <span className="font-semibold text-amber-900">
                            {adj.newQty.toLocaleString()}
                          </span>
                        </td>
                        <td
                          className={`px-3 py-2 text-right font-mono tabular-nums font-semibold whitespace-nowrap ${
                            adj.delta < 0 ? "text-rose-700" : "text-emerald-700"
                          }`}
                        >
                          {adj.delta > 0 ? `+${adj.delta.toLocaleString()}` : adj.delta.toLocaleString()}
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap text-slate-700">
                          {adj.transactionId === "PENDING_APPROVAL" ? (
                            <span className="text-slate-500 font-sans">Pending Approval</span>
                          ) : (
                            `${adj.stock1Before.toLocaleString()} \u2192 ${adj.stock1After.toLocaleString()}`
                          )}
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          <div className="font-medium text-slate-800">{adj.modifiedBy}</div>
                          <div className="text-[11px] font-mono tabular-nums text-slate-400">
                            {formatSystemDateTime(adj.modifiedAt)}
                          </div>
                        </td>
                        <td className="px-3 py-2 text-slate-700 max-w-[220px]">
                          {adj.reason}
                        </td>
                        <td className="px-3 py-2 font-mono text-[11px] text-slate-500 whitespace-nowrap">
                          {adj.transactionId === "PENDING_APPROVAL" ? "—" : adj.transactionId}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  // =========================================================================
  // MASTER VERIFICATION REPORTS WORKSPACE VIEW
  // =========================================================================
  const verifiedDiffColor =
    kpis.verifiedCount === 0
      ? "text-slate-400"
      : kpis.verifiedDiff === 0
      ? "text-emerald-700"
      : kpis.verifiedDiff < 0
      ? "text-rose-700"
      : "text-amber-700";

  const showInitialSkeleton =
    loadingPrivateMap &&
    meshExcelInvoices.length > 0 &&
    Object.keys(privateMap).length === 0;

  const filterTabs: {
    id: ReportStatusFilter;
    label: string;
    count: number;
    alert?: boolean;
  }[] = [
    { id: "ALL", label: "All", count: tabCounts.all },
    { id: "PENDING", label: "Pending", count: tabCounts.pending },
    { id: "VERIFIED", label: "Verified", count: tabCounts.verified },
    { id: "POSTED", label: "Approved", count: tabCounts.posted },
    { id: "DISCREPANCY", label: "Discrepancies", count: tabCounts.discrepancy },
    { id: "REJECTED", label: "Rejected", count: tabCounts.rejected },
    ...(tabCounts.recovery > 0 || statusFilter === "RECOVERY"
      ? [
          {
            id: "RECOVERY" as ReportStatusFilter,
            label: "Needs Recovery",
            count: tabCounts.recovery,
            alert: tabCounts.recovery > 0
          }
        ]
      : [])
  ];

  return (
    <div className="space-y-4" id="mesh-verification-report-workspace">
      {/* 1. Unified Executive KPI Strip (Single Surface, Zero Card Clutter) */}
      <div className="bg-white border border-slate-200 rounded-lg grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
        <div className="px-5 py-3.5">
          <div className="text-xs text-slate-500">Excel Expected</div>
          <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 mt-1">
            {kpis.totalExcel.toLocaleString()}{" "}
            <span className="text-xs font-normal text-slate-400">PCS</span>
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
            {kpis.totalInvoices} invoice{kpis.totalInvoices === 1 ? "" : "s"}
          </div>
        </div>

        <div className="px-5 py-3.5">
          <div className="text-xs text-slate-500">Operator Scanned</div>
          <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 mt-1">
            {kpis.totalScanned.toLocaleString()}{" "}
            <span className="text-xs font-normal text-slate-400">PCS</span>
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
            {kpis.postedCount} posted · {kpis.pendingCount} pending
          </div>
        </div>

        <div className="px-5 py-3.5">
          <div className="text-xs text-slate-500">Verified Difference</div>
          <div
            className={`text-2xl font-bold font-mono tabular-nums mt-1 ${verifiedDiffColor}`}
          >
            {kpis.verifiedCount > 0 ? (
              <>
                {kpis.verifiedDiff > 0 ? "+" : ""}
                {kpis.verifiedDiff.toLocaleString()}{" "}
                <span className="text-xs font-normal text-slate-400">PCS</span>
              </>
            ) : (
              <span className="font-normal">—</span>
            )}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
            {kpis.discrepancyCount} with variance
            {kpis.pendingExcel > 0
              ? ` · ${kpis.pendingExcel.toLocaleString()} PCS pending`
              : ""}
          </div>
        </div>

        <div className="px-5 py-3.5">
          <div className="text-xs text-slate-500">Added to Stock 1</div>
          <div className="text-2xl font-bold font-mono tabular-nums text-emerald-700 mt-1">
            +{kpis.totalAddedS1.toLocaleString()}{" "}
            <span className="text-xs font-normal text-emerald-600/80">PCS</span>
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">
            Actual scanned qty posted
          </div>
        </div>
      </div>

      {/* Sync Error Notice (Explicit Retry, Never Silent Failure) */}
      {syncError && (
        <div className="px-4 py-2.5 bg-rose-50 border border-rose-200 rounded-lg flex items-center justify-between gap-3 text-xs text-rose-800 print:hidden">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 text-rose-600" />
            <span>{syncError}</span>
          </div>
          <button
            type="button"
            onClick={handleRefreshAll}
            className="px-2.5 py-1 bg-white border border-rose-300 hover:bg-rose-100 text-rose-800 rounded-md font-medium cursor-pointer shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {/* 2. Unified Controls + Audit Table Surface */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        {/* Compact Search, Date & Actions Toolbar */}
        <div className="px-4 py-3 border-b border-slate-200 space-y-3 print:hidden">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
            <div className="relative flex-1 max-w-md">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search invoice, supplier, reference, operator..."
                aria-label="Search verification reports"
                className="w-full pl-8 pr-8 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-md text-slate-800 placeholder:text-slate-400 focus:outline-none focus:border-blue-600 focus:bg-white transition-colors"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  aria-label="Clear search"
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex items-center gap-1.5 text-xs text-slate-500">
                <input
                  type="date"
                  value={dateFrom}
                  onChange={(e) => setDateFrom(e.target.value)}
                  aria-label="From date"
                  title="From invoice date"
                  className="px-2 py-1.5 border border-slate-200 rounded-md text-xs font-mono text-slate-700 bg-white focus:outline-none focus:border-blue-600"
                />
                <span className="text-slate-400">&ndash;</span>
                <input
                  type="date"
                  value={dateTo}
                  onChange={(e) => setDateTo(e.target.value)}
                  aria-label="To date"
                  title="To invoice date"
                  className="px-2 py-1.5 border border-slate-200 rounded-md text-xs font-mono text-slate-700 bg-white focus:outline-none focus:border-blue-600"
                />
              </div>

              <div className="h-4 w-px bg-slate-200 hidden sm:block" />

              <button
                type="button"
                onClick={handleRefreshAll}
                disabled={loadingPrivateMap}
                className="px-2.5 py-1.5 bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 rounded-md text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${loadingPrivateMap ? "animate-spin" : ""}`}
                />
                <span>Refresh</span>
              </button>

              <button
                type="button"
                onClick={handleExportMasterCsv}
                className="px-3 py-1.5 bg-emerald-700 hover:bg-emerald-800 text-white rounded-md text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export CSV</span>
              </button>

              <button
                type="button"
                onClick={() => window.print()}
                className="px-3 py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-md text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>Print</span>
              </button>
            </div>
          </div>

          {/* Clean Segmented Status Filter Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div
              role="tablist"
              aria-label="Filter invoices by status"
              className="inline-flex flex-wrap items-center gap-1 bg-slate-100/80 p-0.5 rounded-lg"
            >
              {filterTabs.map((tab) => {
                const isActive = statusFilter === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    onClick={() => setStatusFilter(tab.id)}
                    className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                      isActive
                        ? "bg-white text-slate-900 shadow-2xs"
                        : tab.alert
                        ? "text-rose-700 hover:text-rose-800"
                        : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    <span>{tab.label}</span>
                    <span
                      className={`ml-1.5 font-mono tabular-nums text-[11px] ${
                        isActive
                          ? "text-slate-500"
                          : tab.alert
                          ? "text-rose-600 font-semibold"
                          : "text-slate-400"
                      }`}
                    >
                      {tab.count}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-3 text-xs text-slate-500">
              {loadingPrivateMap && (
                <span className="text-slate-400">Syncing…</span>
              )}
              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={handleResetFilters}
                  className="text-blue-600 hover:text-blue-700 hover:underline font-medium cursor-pointer"
                >
                  Reset filters
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Table Content */}
        {showInitialSkeleton ? (
          <div className="divide-y divide-slate-100 p-4 space-y-3" aria-busy="true">
            {Array.from({ length: Math.min(5, meshExcelInvoices.length) }).map((_, i) => (
              <div key={i} className="flex items-center justify-between gap-4 pt-2 animate-pulse">
                <div className="h-4 w-32 bg-slate-200 rounded" />
                <div className="h-4 w-40 bg-slate-100 rounded" />
                <div className="h-4 w-24 bg-slate-100 rounded" />
                <div className="h-4 w-16 bg-slate-200 rounded" />
                <div className="h-4 w-20 bg-slate-100 rounded" />
              </div>
            ))}
          </div>
        ) : filteredReports.length === 0 ? (
          <div className="px-6 py-12 text-center space-y-2.5">
            <div className="text-sm font-semibold text-slate-700">
              No verification reports match your filters
            </div>
            <p className="text-xs text-slate-500">
              {hasActiveFilters
                ? "Try clearing the search query, date range, or status filter."
                : "Upload a Mesh Excel invoice in Invoices to start verification."}
            </p>
            <div className="pt-1 flex items-center justify-center gap-2">
              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={handleResetFilters}
                  className="px-3.5 py-1.5 bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 rounded-md text-xs font-medium cursor-pointer"
                >
                  Reset Filters
                </button>
              )}
              {onNavigateToInvoices && !hasActiveFilters && (
                <button
                  type="button"
                  onClick={onNavigateToInvoices}
                  className="px-3.5 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-md text-xs font-medium cursor-pointer"
                >
                  Go to Invoices
                </button>
              )}
            </div>
          </div>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="bg-slate-50/90 border-b border-slate-200 text-[11px] font-medium text-slate-500">
                    <th className="px-4 py-2.5">Invoice</th>
                    <th className="px-4 py-2.5">Supplier</th>
                    <th className="px-4 py-2.5">Operator</th>
                    <th className="px-4 py-2.5 text-right">Expected</th>
                    <th className="px-4 py-2.5 text-right">Scanned</th>
                    <th className="px-4 py-2.5 text-right">Difference</th>
                    <th className="px-4 py-2.5 text-right">Stock 1</th>
                    <th className="px-4 py-2.5">Status</th>
                    <th className="px-4 py-2.5 text-right print:hidden">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {paginated.items.map((rep) => (
                    <InvoiceReportRow
                      key={rep.pub.id}
                      rep={rep}
                      isChecked={Boolean(
                        rep.pub.managerCheckedAt || localCheckedIds.has(rep.pub.id)
                      )}
                      isDownloadingPdf={downloadingPdfId === rep.pub.id}
                      isDeleting={deletingId === rep.pub.id}
                      onOpenReport={handleOpenReport}
                      onDownloadPdf={handleDownloadInvoicePdf}
                      onDelete={handleDeleteReportInvoice}
                    />
                  ))}
                </tbody>
                <tfoot>
                  <tr className="bg-slate-50 border-t-2 border-slate-200 font-mono tabular-nums font-semibold text-xs text-slate-900">
                    <td colSpan={3} className="px-4 py-3 font-sans">
                      Total ({filteredReports.length} invoice
                      {filteredReports.length === 1 ? "" : "s"})
                    </td>
                    <td className="px-4 py-3 text-right">
                      {kpis.totalExcel.toLocaleString()}
                    </td>
                    <td className="px-4 py-3 text-right">
                      {kpis.totalScanned.toLocaleString()}
                    </td>
                    <td className={`px-4 py-3 text-right ${verifiedDiffColor}`}>
                      {kpis.verifiedCount > 0 ? (
                        <>
                          {kpis.verifiedDiff > 0 ? "+" : ""}
                          {kpis.verifiedDiff.toLocaleString()}
                        </>
                      ) : (
                        <span className="font-normal">Pending</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right text-emerald-700">
                      +{kpis.totalAddedS1.toLocaleString()}
                    </td>
                    <td
                      colSpan={2}
                      className="px-4 py-3 text-right font-sans font-normal text-[11px] text-slate-400"
                    >
                      {kpis.pendingExcel > 0
                        ? `${kpis.pendingExcel.toLocaleString()} PCS awaiting scan`
                        : "All figures in PCS"}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>

            {/* Responsive Pagination Controls (Automatically visible for large datasets) */}
            {filteredReports.length > DEFAULT_PAGE_SIZE && (
              <div className="px-4 py-2.5 border-t border-slate-200 bg-white flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600 print:hidden">
                <div className="font-mono tabular-nums text-[11px] text-slate-500">
                  Showing {paginated.startIndex + 1}&ndash;{paginated.endIndex} of{" "}
                  {paginated.totalItems}
                </div>

                <div className="flex items-center gap-3">
                  <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-500">
                    <span>Rows</span>
                    <select
                      value={pageSize}
                      onChange={(e) => setPageSize(Number(e.target.value))}
                      className="px-1.5 py-1 border border-slate-200 rounded bg-white text-slate-700 font-mono text-xs focus:outline-none focus:border-blue-600"
                    >
                      {PAGE_SIZE_OPTIONS.map((size) => (
                        <option key={size} value={size}>
                          {size}
                        </option>
                      ))}
                    </select>
                  </label>

                  <div className="inline-flex items-center gap-1">
                    <button
                      type="button"
                      disabled={paginated.page <= 1}
                      onClick={() => setPage((p) => Math.max(1, p - 1))}
                      aria-label="Previous page"
                      className="p-1 border border-slate-200 rounded hover:bg-slate-50 disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                    >
                      <ChevronLeft className="w-3.5 h-3.5" />
                    </button>
                    <span className="px-2 font-mono tabular-nums text-[11px] text-slate-700">
                      {paginated.page} / {paginated.totalPages}
                    </span>
                    <button
                      type="button"
                      disabled={paginated.page >= paginated.totalPages}
                      onClick={() =>
                        setPage((p) => Math.min(paginated.totalPages, p + 1))
                      }
                      aria-label="Next page"
                      className="p-1 border border-slate-200 rounded hover:bg-slate-50 disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                    >
                      <ChevronRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
