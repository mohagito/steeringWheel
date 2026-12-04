import React, { useState, useMemo, useEffect, useCallback } from "react";
import {
  FileSpreadsheet,
  Search,
  Eye,
  CheckCircle2,
  RotateCcw,
  XCircle,
  Clock,
  AlertTriangle,
  ShieldCheck,
  X,
  History,
  Upload,
  RefreshCw,
  Check,
  Lock
} from "lucide-react";
import Swal from "sweetalert2";
import {
  Reference,
  User,
  MeshExcelInvoicePublic,
  MeshExcelInvoicePrivate,
  MeshExcelInvoiceStatus
} from "../types";
import {
  fetchManagerExpectedInvoice,
  computeMeshExcelComparison,
  reviewMeshExcelVerification,
  recoverPartialMeshExcelStockPosting
} from "../services/meshExcelWorkflowService";
import { formatSystemDate, formatSystemTime } from "../utils/timeUtils";

interface MeshExcelVerificationPanelProps {
  excelInvoices: MeshExcelInvoicePublic[];
  references: Reference[];
  currentUser: User;
  onOpenUploadModal: () => void;
  initialOpenInvoiceId?: string | null;
  onClearInitialOpenInvoice?: () => void;
}

const STATUS_META: Record<
  MeshExcelInvoiceStatus,
  { label: string; badgeClass: string }
> = {
  draft: {
    label: "DRAFT",
    badgeClass: "bg-slate-100 text-slate-700 border-slate-200"
  },
  awaiting_confirmation: {
    label: "AWAITING CONFIRMATION",
    badgeClass: "bg-slate-100 text-slate-700 border-slate-200"
  },
  pending_operator: {
    label: "PENDING OPERATOR",
    badgeClass: "bg-amber-50 text-amber-800 border-amber-200"
  },
  operator_scanning: {
    label: "OPERATOR SCANNING",
    badgeClass: "bg-sky-50 text-sky-800 border-sky-200"
  },
  operator_submitted: {
    label: "OPERATOR SUBMITTED",
    badgeClass: "bg-blue-50 text-blue-800 border-blue-200"
  },
  operator_approved: {
    label: "OPERATOR APPROVED",
    badgeClass: "bg-emerald-50 text-emerald-800 border-emerald-200"
  },
  stock_posting: {
    label: "STOCK POSTING",
    badgeClass: "bg-indigo-50 text-indigo-800 border-indigo-200"
  },
  stock_posted: {
    label: "STOCK 1 POSTED",
    badgeClass: "bg-emerald-50 text-emerald-800 border-emerald-200"
  },
  needs_review: {
    label: "PARTIAL FAILURE / RECOVERY",
    badgeClass: "bg-rose-50 text-rose-800 border-rose-300"
  },
  recount_requested: {
    label: "RECOUNT REQUESTED",
    badgeClass: "bg-orange-50 text-orange-800 border-orange-200"
  },
  approved: {
    label: "STOCK 1 POSTED",
    badgeClass: "bg-emerald-50 text-emerald-800 border-emerald-200"
  },
  rejected: {
    label: "REJECTED",
    badgeClass: "bg-rose-50 text-rose-800 border-rose-200"
  }
};

export default function MeshExcelVerificationPanel({
  excelInvoices,
  references,
  currentUser,
  onOpenUploadModal,
  initialOpenInvoiceId,
  onClearInitialOpenInvoice
}: MeshExcelVerificationPanelProps) {
  const [statusFilter, setStatusFilter] = useState<string>("ALL");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedInvoiceId, setSelectedInvoiceId] = useState<string | null>(null);
  const [privateDoc, setPrivateDoc] = useState<MeshExcelInvoicePrivate | null>(null);
  const [loadingPrivate, setLoadingPrivate] = useState(false);
  const [privateError, setPrivateError] = useState<string | null>(null);
  const [selectedAttemptNum, setSelectedAttemptNum] = useState<number | null>(null);
  const [decisionComment, setDecisionComment] = useState("");
  const [submittingDecision, setSubmittingDecision] = useState(false);
  const [recoveringPartial, setRecoveringPartial] = useState(false);

  const isManagerOrSupervisor =
    currentUser.role === "admin" || currentUser.role === "supervisor";

  const selectedInvoice = useMemo(
    () => excelInvoices.find((i) => i.id === selectedInvoiceId) || null,
    [excelInvoices, selectedInvoiceId]
  );

  const counts = useMemo(() => {
    return {
      total: excelInvoices.length,
      pending: excelInvoices.filter(
        (i) => i.status === "pending_operator" || i.status === "operator_scanning" || i.status === "recount_requested"
      ).length,
      posted: excelInvoices.filter(
        (i) => i.stockPosted || i.status === "stock_posted" || i.status === "approved"
      ).length,
      needsReview: excelInvoices.filter(
        (i) => i.status === "needs_review" || i.status === "stock_posting"
      ).length,
      rejected: excelInvoices.filter((i) => i.status === "rejected").length
    };
  }, [excelInvoices]);

  const filteredInvoices = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return excelInvoices.filter((inv) => {
      if (statusFilter === "PENDING") {
        if (
          inv.status !== "pending_operator" &&
          inv.status !== "operator_scanning" &&
          inv.status !== "recount_requested"
        ) {
          return false;
        }
      } else if (statusFilter === "POSTED") {
        if (!inv.stockPosted && inv.status !== "stock_posted" && inv.status !== "approved") {
          return false;
        }
      } else if (statusFilter === "NEEDS_REVIEW") {
        if (inv.status !== "needs_review" && inv.status !== "stock_posting") {
          return false;
        }
      } else if (statusFilter !== "ALL" && inv.status !== statusFilter) {
        return false;
      }

      if (!q) return true;
      return (
        inv.invoiceNumber.toLowerCase().includes(q) ||
        inv.supplier.toLowerCase().includes(q) ||
        inv.originalFilename.toLowerCase().includes(q) ||
        inv.invoiceDate.toLowerCase().includes(q)
      );
    });
  }, [excelInvoices, statusFilter, searchQuery]);

  const handleOpenComparison = useCallback(
    async (inv: MeshExcelInvoicePublic) => {
      setSelectedInvoiceId(inv.id);
      setPrivateDoc(null);
      setPrivateError(null);
      setDecisionComment("");
      setSelectedAttemptNum(inv.latestAttemptNumber || null);
      setLoadingPrivate(true);

      try {
        const priv = await fetchManagerExpectedInvoice(inv.id, currentUser);
        if (!priv) {
          setPrivateError("Expected Excel invoice record could not be loaded.");
        } else {
          setPrivateDoc(priv);
        }
      } catch (err: any) {
        setPrivateError(err?.message || "Failed to load expected invoice lines.");
      } finally {
        setLoadingPrivate(false);
      }
    },
    [currentUser]
  );

  useEffect(() => {
    if (!initialOpenInvoiceId || !isManagerOrSupervisor || excelInvoices.length === 0) return;
    const target = excelInvoices.find(
      (i) =>
        i.id === initialOpenInvoiceId ||
        i.invoiceNumber.trim().toUpperCase() === initialOpenInvoiceId.trim().toUpperCase()
    );
    if (target) {
      handleOpenComparison(target);
      onClearInitialOpenInvoice?.();
    }
  }, [initialOpenInvoiceId, isManagerOrSupervisor, excelInvoices, handleOpenComparison, onClearInitialOpenInvoice]);

  const activeAttempt = useMemo(() => {
    if (!selectedInvoice) return null;
    if (!selectedInvoice.verificationAttempts || selectedInvoice.verificationAttempts.length === 0) {
      return selectedInvoice.latestVerification || null;
    }
    if (selectedAttemptNum !== null) {
      return (
        selectedInvoice.verificationAttempts.find((a) => a.attemptNumber === selectedAttemptNum) ||
        selectedInvoice.latestVerification ||
        null
      );
    }
    return selectedInvoice.latestVerification || null;
  }, [selectedInvoice, selectedAttemptNum]);

  const comparison = useMemo(() => {
    if (!privateDoc) return null;
    return computeMeshExcelComparison(privateDoc.expectedLines, activeAttempt, references);
  }, [privateDoc, activeAttempt, references]);

  const handleRecoverPartial = async () => {
    if (!selectedInvoice) return;
    setRecoveringPartial(true);
    try {
      const result = await recoverPartialMeshExcelStockPosting({
        invoiceId: selectedInvoice.id,
        actingUser: currentUser
      });
      setPrivateDoc(result.privateInvoice);
      Swal.fire({
        icon: "success",
        title: "Partial Stock 1 Posting Recovered",
        text: `Remaining unposted references were posted safely. Total confirmed in Stock 1: +${result.approvedTotalQuantity.toLocaleString()} PCS (zero duplicates).`,
        confirmButtonColor: "#059669"
      });
    } catch (err: any) {
      Swal.fire({
        icon: "error",
        title: "Recovery Failed",
        text: err?.message || "Failed to recover partial posting."
      });
    } finally {
      setRecoveringPartial(false);
    }
  };

  const handleNonStockDecision = async (action: "recount_requested" | "rejected") => {
    if (!selectedInvoice) return;

    const cleanNote = decisionComment.trim();
    if (!cleanNote) {
      Swal.fire({
        icon: "warning",
        title: action === "recount_requested" ? "Note Required" : "Rejection Reason Required",
        text:
          action === "recount_requested"
            ? "Enter a short note for the Operator before returning for recount."
            : "Please enter a clear reason for rejecting this pending invoice."
      });
      return;
    }

    const actionMeta =
      action === "recount_requested"
        ? {
            title: "Return for Operator Recount?",
            btn: "Return for Recount (0 Stock Change)",
            color: "#d97706"
          }
        : {
            title: "Reject Pending Invoice?",
            btn: "Reject Invoice (0 Stock Change)",
            color: "#dc2626"
          };

    const confirmRes = await Swal.fire({
      title: actionMeta.title,
      html: `
        <div style="text-align:left;font-size:12px;color:#334155;line-height:1.6;">
          <p><strong>Invoice:</strong> <span style="font-family:monospace;color:#2563eb;">${selectedInvoice.invoiceNumber}</span></p>
          <p><strong>Note / Reason:</strong> ${cleanNote}</p>
          <div style="margin-top:10px;padding:10px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;color:#1e3a8a;font-size:11px;">
            <strong>ZERO STOCK CHANGE:</strong> Stock 1, Stock 2, and Stock 3 will remain completely unchanged.
          </div>
        </div>
      `,
      icon: "question",
      showCancelButton: true,
      confirmButtonColor: actionMeta.color,
      cancelButtonColor: "#64748b",
      confirmButtonText: actionMeta.btn
    });

    if (!confirmRes.isConfirmed) return;

    setSubmittingDecision(true);
    try {
      await reviewMeshExcelVerification({
        invoiceId: selectedInvoice.id,
        action,
        actingUser: currentUser,
        reason: cleanNote
      });

      setDecisionComment("");
      Swal.fire({
        icon: "success",
        title: action === "recount_requested" ? "Returned for Recount" : "Invoice Rejected",
        text: "Decision recorded in audit history. Stock 1, Stock 2, and Stock 3 were not modified.",
        timer: 2200,
        showConfirmButton: false
      });
    } catch (err: any) {
      Swal.fire({
        icon: "error",
        title: "Action Failed",
        text: err?.message || "Failed to record manager decision."
      });
    } finally {
      setSubmittingDecision(false);
    }
  };

  if (!isManagerOrSupervisor) return null;

  return (
    <div className="space-y-4" id="mesh-excel-verification-panel">
      {/* Top Action & KPI Strip */}
      <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="p-2.5 bg-emerald-50 text-emerald-700 rounded-xl border border-emerald-200/80">
              <FileSpreadsheet className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-slate-900">
                Excel Mesh Incoming &amp; Double Verification Queue
              </h3>
            </div>
          </div>

          <button
            type="button"
            onClick={onOpenUploadModal}
            id="open-mesh-excel-upload-btn"
            className="px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold font-mono flex items-center gap-2 shadow-xs transition-all cursor-pointer shrink-0 active:scale-95"
          >
            <Upload className="w-4 h-4" />
            <span>UPLOAD EXCEL INVOICE (.XLS / .XLSX)</span>
          </button>
        </div>

        {/* Status Summary Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 text-xs font-mono">
          {[
            { id: "ALL", label: "Total", count: counts.total },
            { id: "PENDING", label: "Pending Operator", count: counts.pending },
            { id: "POSTED", label: "Stock 1 Posted", count: counts.posted },
            { id: "NEEDS_REVIEW", label: "Recovery Needed", count: counts.needsReview },
            { id: "rejected", label: "Rejected", count: counts.rejected }
          ].map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setStatusFilter(item.id)}
              className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer ${
                statusFilter === item.id
                  ? "bg-slate-900 text-white border-slate-900 shadow-xs"
                  : "bg-slate-50 hover:bg-slate-100 text-slate-700 border-slate-200"
              }`}
            >
              <div
                className={`text-[10px] uppercase font-bold ${
                  statusFilter === item.id ? "text-slate-300" : "text-slate-500"
                }`}
              >
                {item.label}
              </div>
              <div className="text-lg font-extrabold mt-0.5">{item.count}</div>
            </button>
          ))}
        </div>

        {/* Search */}
        <div className="relative">
          <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Filter by invoice number, supplier, filename, or date..."
            className="w-full pl-9 pr-4 py-2 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 font-mono"
          />
        </div>
      </div>

      {/* Excel Invoices Table */}
      <div className="bg-white rounded-xl border border-slate-200 shadow-2xs overflow-hidden">
        {filteredInvoices.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <FileSpreadsheet className="w-9 h-9 text-slate-300 mx-auto" />
            <div className="text-sm font-bold text-slate-700">No Excel Mesh Incoming Invoices Found</div>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs font-mono">
              <thead className="bg-slate-50 border-b border-slate-200 text-[10px] text-slate-500 uppercase">
                <tr>
                  <th className="py-3 px-4">Invoice</th>
                  <th className="py-3 px-4">Supplier</th>
                  <th className="py-3 px-4">Worksheet Date</th>
                  <th className="py-3 px-4">Stock 1</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4">Operator Verification</th>
                  <th className="py-3 px-4 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredInvoices.map((inv) => {
                  const meta = STATUS_META[inv.status] || STATUS_META.pending_operator;
                  return (
                    <tr key={inv.id} className="hover:bg-slate-50/80 transition-colors">
                      <td className="py-3 px-4">
                        <div className="font-bold text-slate-900">{inv.invoiceNumber}</div>
                        <div
                          className="text-[10px] text-slate-400 truncate max-w-[200px]"
                          title={inv.originalFilename}
                        >
                          {inv.originalFilename}
                        </div>
                      </td>
                      <td className="py-3 px-4 font-sans font-semibold text-slate-700">
                        {inv.supplier}
                      </td>
                      <td className="py-3 px-4">
                        <div className="font-bold text-slate-800">{inv.invoiceDate}</div>
                        {inv.dateDiscrepancyWarning && (
                          <span className="inline-flex items-center gap-1 text-[9px] text-amber-700 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded mt-0.5">
                            <AlertTriangle className="w-2.5 h-2.5" />
                            File: {inv.filenameDate}
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-4">
                        {inv.stockPosted ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] font-bold">
                            <Check className="w-3 h-3" />
                            STOCK 1 POSTED
                          </span>
                        ) : inv.status === "needs_review" ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-rose-50 text-rose-800 border border-rose-300 text-[10px] font-bold">
                            <AlertTriangle className="w-3 h-3" />
                            PARTIAL — RECOVER
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200 text-[10px] font-bold">
                            <Clock className="w-3 h-3" />
                            PENDING (0 ADDED)
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-4 space-y-1">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded border text-[10px] font-bold ${meta.badgeClass}`}
                        >
                          {meta.label}
                        </span>
                      </td>
                      <td className="py-3 px-4">
                        {inv.latestVerification ? (
                          <div>
                            <div className="font-bold text-slate-900">
                              {inv.latestVerification.totalQuantity.toLocaleString()} PCS (
                              {inv.latestVerification.totalBoxes} scan
                              {inv.latestVerification.totalBoxes > 1 ? "s" : ""})
                            </div>
                            <div className="text-[10px] text-slate-500">
                              By {inv.latestVerification.operatorName}
                            </div>
                          </div>
                        ) : (
                          <span className="text-slate-400 italic">Awaiting operator scan</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-right">
                        <button
                          type="button"
                          onClick={() => handleOpenComparison(inv)}
                          className={`px-3 py-1.5 rounded-lg text-[11px] font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
                            inv.status === "needs_review"
                              ? "bg-rose-600 hover:bg-rose-700 text-white"
                              : "bg-slate-900 hover:bg-slate-700 text-white"
                          }`}
                        >
                          <Eye className="w-3.5 h-3.5" />
                          <span>{inv.status === "needs_review" ? "Recover" : "Inspect"}</span>
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Inspection & Audit Modal */}
      {selectedInvoice && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/65 backdrop-blur-xs flex items-center justify-center p-3 sm:p-5 overflow-y-auto"
          id="mesh-excel-comparison-modal"
        >
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-6xl max-h-[92vh] flex flex-col overflow-hidden">
            {/* Modal Header */}
            <div className="px-5 py-4 bg-slate-900 text-white flex items-center justify-between gap-3 shrink-0">
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm sm:text-base font-bold font-mono">
                    Invoice {selectedInvoice.invoiceNumber}
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded border text-[10px] font-mono font-bold ${
                      STATUS_META[selectedInvoice.status]?.badgeClass || ""
                    }`}
                  >
                    {STATUS_META[selectedInvoice.status]?.label || selectedInvoice.status}
                  </span>
                  {selectedInvoice.stockPosted ? (
                    <span className="px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/40 text-emerald-200 text-[10px] font-mono font-bold inline-flex items-center gap-1">
                      <Lock className="w-3 h-3" />
                      STOCK 1 POSTED
                    </span>
                  ) : (
                    <span className="px-2 py-0.5 rounded bg-amber-500/20 border border-amber-400/40 text-amber-200 text-[10px] font-mono font-bold">
                      STOCK 1 PENDING (0 ADDED)
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-slate-300 font-mono mt-0.5">
                  Supplier: {selectedInvoice.supplier} &bull; Worksheet Date:{" "}
                  {selectedInvoice.invoiceDate} &bull; File: {selectedInvoice.originalFilename}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedInvoiceId(null)}
                className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Modal Body */}
            <div className="p-5 overflow-y-auto flex-1 space-y-5">
              {loadingPrivate ? (
                <div className="py-12 text-center text-xs font-mono text-slate-500 flex flex-col items-center gap-2">
                  <RefreshCw className="w-6 h-6 animate-spin text-blue-600" />
                  <span>Loading expected Excel lines &amp; audit details...</span>
                </div>
              ) : privateError ? (
                <div className="p-4 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-800">
                  {privateError}
                </div>
              ) : (
                <>
                  {/* Status Banner */}
                  {selectedInvoice.stockPosted ? (
                    <div className="p-4 bg-emerald-50 border border-emerald-300 rounded-xl space-y-2 text-xs text-emerald-950">
                      <div className="flex items-center gap-2 font-mono font-bold text-emerald-800 uppercase">
                        <Lock className="w-4 h-4 shrink-0" />
                        <span>Operator Verified &amp; Posted to Stock 1 (Locked)</span>
                      </div>
                      <div className="font-mono text-[11px] grid grid-cols-1 sm:grid-cols-3 gap-2">
                        <div>
                          <span className="text-emerald-700">Validated By:</span>{" "}
                          <strong>{selectedInvoice.approvedBy || privateDoc?.approvedBy}</strong>
                        </div>
                        <div>
                          <span className="text-emerald-700">Posted At:</span>{" "}
                          <strong>
                            {selectedInvoice.stockPostedAt
                              ? `${formatSystemDate(selectedInvoice.stockPostedAt)} ${formatSystemTime(selectedInvoice.stockPostedAt)}`
                              : "—"}
                          </strong>
                        </div>
                        <div>
                          <span className="text-emerald-700">Added to Stock 1 (Actual Scanned):</span>{" "}
                          <strong>
                            +{(privateDoc?.approvedTotalQuantity ?? activeAttempt?.totalQuantity ?? 0).toLocaleString()} PCS
                          </strong>
                        </div>
                      </div>
                      {(privateDoc?.approvalComment || activeAttempt?.discrepancyNote) && (
                        <div className="text-xs text-emerald-900 bg-white/70 px-3 py-1.5 rounded-lg border border-emerald-200">
                          <strong>Discrepancy / Verification Note:</strong>{" "}
                          {privateDoc?.approvalComment || activeAttempt?.discrepancyNote}
                        </div>
                      )}
                    </div>
                  ) : selectedInvoice.status === "needs_review" ||
                    selectedInvoice.status === "stock_posting" ||
                    privateDoc?.stockPostingStatus === "partial_failure" ||
                    privateDoc?.stockPostingStatus === "posting" ? (
                    <div className="p-4 bg-rose-50 border-2 border-rose-300 rounded-xl space-y-3 text-xs text-rose-950">
                      <div className="flex items-center gap-2 font-mono font-bold text-rose-800 uppercase">
                        <AlertTriangle className="w-4 h-4 shrink-0" />
                        <span>
                          {selectedInvoice.status === "stock_posting"
                            ? "Interrupted Stock 1 Posting — Safe Recovery Available"
                            : "Partial Stock 1 Posting Failure — Safe Recovery Available"}
                        </span>
                      </div>
                      <p>
                        {selectedInvoice.stockPostingError ||
                          privateDoc?.stockPostingError ||
                          "Posting was interrupted before all references completed. Recovery skips already-locked references and safely posts remaining ones."}
                      </p>
                      {selectedInvoice.postedReferenceCodes && selectedInvoice.postedReferenceCodes.length > 0 && (
                        <div className="font-mono text-[11px] bg-white px-3 py-1.5 rounded border border-rose-200">
                          <strong>Already Confirmed in Stock 1 (Locked):</strong>{" "}
                          {selectedInvoice.postedReferenceCodes.join(", ")}
                        </div>
                      )}
                      <button
                        type="button"
                        disabled={recoveringPartial}
                        onClick={handleRecoverPartial}
                        className="px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-bold font-mono inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                      >
                        {recoveringPartial ? (
                          <RefreshCw className="w-4 h-4 animate-spin" />
                        ) : (
                          <ShieldCheck className="w-4 h-4" />
                        )}
                        <span>Recover Remaining Unposted References to Stock 1</span>
                      </button>
                    </div>
                  ) : (
                    <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl flex items-start gap-2.5 text-xs text-amber-950">
                      <ShieldCheck className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                      <div>
                        <strong>Awaiting Operator Double Verification:</strong> Zero stock was added
                        when this Excel file was uploaded. Stock 1 will update with the{" "}
                        <strong>actually scanned quantities</strong> only after the Operator scans
                        the physical delivery and validates in the Operator New Truck terminal.
                      </div>
                    </div>
                  )}

                  {/* Attempt Selector */}
                  {selectedInvoice.verificationAttempts.length > 1 && (
                    <div className="flex flex-wrap items-center gap-2 bg-slate-50 p-2.5 rounded-xl border border-slate-200 text-xs font-mono">
                      <span className="font-bold text-slate-600">Viewing Scan Attempt:</span>
                      {selectedInvoice.verificationAttempts.map((att) => (
                        <button
                          key={att.attemptNumber}
                          type="button"
                          onClick={() => setSelectedAttemptNum(att.attemptNumber)}
                          className={`px-2.5 py-1 rounded-lg border font-bold cursor-pointer ${
                            activeAttempt?.attemptNumber === att.attemptNumber
                              ? "bg-slate-900 text-white border-slate-900"
                              : "bg-white text-slate-700 border-slate-200 hover:bg-slate-100"
                          }`}
                        >
                          Attempt #{att.attemptNumber} ({att.operatorName} • {att.totalQuantity} PCS)
                        </button>
                      ))}
                    </div>
                  )}

                  {/* Side-by-Side Totals Summary */}
                  {comparison && (
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 font-mono">
                      <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl">
                        <div className="text-[10px] font-bold text-slate-500 uppercase">
                          Expected Excel
                        </div>
                        <div className="text-xl font-extrabold text-slate-900 mt-1">
                          {comparison.totalExpectedQty.toLocaleString()} PCS
                        </div>
                        <div className="text-[10px] text-slate-500">
                          {privateDoc?.expectedMeshRefCount || 0} Mesh Ref(s)
                        </div>
                      </div>
                      <div className="p-3.5 bg-blue-50 border border-blue-200 rounded-xl">
                        <div className="text-[10px] font-bold text-blue-700 uppercase">
                          Actual Scanned
                        </div>
                        <div className="text-xl font-extrabold text-blue-900 mt-1">
                          {activeAttempt ? `${comparison.totalVerifiedQty.toLocaleString()} PCS` : "PENDING"}
                        </div>
                        <div className="text-[10px] text-blue-700">
                          {activeAttempt
                            ? `${activeAttempt.totalBoxes} scan(s) • ${activeAttempt.operatorName}`
                            : "Not validated yet"}
                        </div>
                      </div>
                      <div
                        className={`p-3.5 border rounded-xl ${
                          !activeAttempt
                            ? "bg-amber-50 border-amber-200"
                            : comparison.isExactMatch
                            ? "bg-emerald-50 border-emerald-200"
                            : "bg-rose-50 border-rose-300"
                        }`}
                      >
                        <div className="text-[10px] font-bold uppercase text-slate-600">
                          Difference
                        </div>
                        <div
                          className={`text-xl font-extrabold mt-1 ${
                            !activeAttempt
                              ? "text-amber-800"
                              : comparison.overallDiscrepancy === 0
                              ? "text-emerald-700"
                              : "text-rose-700"
                          }`}
                        >
                          {activeAttempt
                            ? `${comparison.overallDiscrepancy > 0 ? "+" : ""}${comparison.overallDiscrepancy.toLocaleString()} PCS`
                            : "—"}
                        </div>
                        <div className="text-[10px] text-slate-600">
                          {activeAttempt
                            ? comparison.isExactMatch
                              ? "EXACT MATCH"
                              : "DISCREPANCY"
                            : "Awaiting operator"}
                        </div>
                      </div>
                      <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl">
                        <div className="text-[10px] font-bold text-slate-500 uppercase">
                          Line Status
                        </div>
                        <div className="text-xs font-bold mt-1 space-y-0.5">
                          <div className="text-emerald-700">Match: {comparison.matchingCount}</div>
                          <div className="text-amber-700">
                            Insuff: {comparison.insufficientCount} &bull; Excess: {comparison.excessCount}
                          </div>
                          <div className="text-rose-700">
                            Not Scanned: {comparison.missingCount} &bull; Unexp: {comparison.unexpectedCount}
                          </div>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Comparison Table */}
                  {comparison && (
                    <div className="border border-slate-200 rounded-xl overflow-hidden">
                      <div className="px-4 py-2.5 bg-slate-100 border-b border-slate-200 text-xs font-mono font-bold text-slate-800">
                        Expected Excel Invoice vs. Operator Physical Barcode Scan
                      </div>
                      <div className="overflow-x-auto">
                        <table className="w-full text-left text-xs font-mono">
                          <thead className="bg-slate-50 border-b border-slate-200 text-[10px] text-slate-500 uppercase">
                            <tr>
                              <th className="py-2.5 px-3">Mesh Reference</th>
                              <th className="py-2.5 px-3">Description</th>
                              <th className="py-2.5 px-3 text-right">Expected</th>
                              <th className="py-2.5 px-3 text-right">Scanned</th>
                              <th className="py-2.5 px-3 text-right">Diff</th>
                              <th className="py-2.5 px-3 text-center">Status</th>
                              {selectedInvoice.stockPosted && (
                                <th className="py-2.5 px-3 text-right bg-emerald-50/70">Posted to S1</th>
                              )}
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {comparison.rows.map((row) => {
                              const postedRec = privateDoc?.postedReferences?.find(
                                (p) => p.reference.toUpperCase() === row.reference.toUpperCase()
                              );
                              const savedApproved = privateDoc?.approvedLines?.find(
                                (al) => al.reference.toUpperCase() === row.reference.toUpperCase()
                              );
                              return (
                                <tr
                                  key={row.reference}
                                  className={
                                    row.status === "match"
                                      ? "bg-emerald-50/25"
                                      : row.status === "missing" || row.status === "unexpected"
                                      ? "bg-rose-50/40"
                                      : "bg-amber-50/40"
                                  }
                                >
                                  <td className="py-2.5 px-3 font-bold text-slate-900">{row.reference}</td>
                                  <td className="py-2.5 px-3 font-sans text-slate-700">{row.description}</td>
                                  <td className="py-2.5 px-3 text-right font-bold text-slate-900">
                                    {row.expectedQty.toLocaleString()} PCS
                                  </td>
                                  <td className="py-2.5 px-3 text-right font-bold text-blue-800">
                                    {activeAttempt ? `${row.verifiedQty.toLocaleString()} PCS` : "—"}
                                  </td>
                                  <td
                                    className={`py-2.5 px-3 text-right font-extrabold ${
                                      !activeAttempt
                                        ? "text-slate-400"
                                        : row.difference === 0
                                        ? "text-emerald-700"
                                        : "text-rose-700"
                                    }`}
                                  >
                                    {activeAttempt
                                      ? `${row.difference > 0 ? "+" : ""}${row.difference.toLocaleString()} PCS`
                                      : "—"}
                                  </td>
                                  <td className="py-2.5 px-3 text-center">
                                    {!activeAttempt ? (
                                      <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-600 text-[10px] font-bold">
                                        PENDING SCAN
                                      </span>
                                    ) : row.status === "match" ? (
                                      <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[10px] font-bold">
                                        MATCH
                                      </span>
                                    ) : row.status === "insufficient" ? (
                                      <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-900 text-[10px] font-bold">
                                        INSUFFICIENT
                                      </span>
                                    ) : row.status === "excess" ? (
                                      <span className="px-2 py-0.5 rounded bg-orange-100 text-orange-900 text-[10px] font-bold">
                                        EXCESS
                                      </span>
                                    ) : row.status === "missing" ? (
                                      <span className="px-2 py-0.5 rounded bg-rose-100 text-rose-800 text-[10px] font-bold">
                                        NOT SCANNED
                                      </span>
                                    ) : (
                                      <span className="px-2 py-0.5 rounded bg-purple-100 text-purple-800 text-[10px] font-bold">
                                        UNEXPECTED
                                      </span>
                                    )}
                                  </td>
                                  {selectedInvoice.stockPosted && (
                                    <td className="py-2.5 px-3 text-right font-bold text-emerald-700 bg-emerald-50/30">
                                      +{(postedRec?.addedQty ?? savedApproved?.approvedQty ?? row.verifiedQty).toLocaleString()} PCS
                                    </td>
                                  )}
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  {/* Manager Administrative Controls (ONLY for unposted pending invoices — 0 stock change) */}
                  {!selectedInvoice.stockPosted &&
                    selectedInvoice.status !== "stock_posted" &&
                    selectedInvoice.status !== "stock_posting" &&
                    selectedInvoice.status !== "approved" &&
                    selectedInvoice.status !== "rejected" &&
                    selectedInvoice.status !== "needs_review" && (
                      <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl space-y-3">
                        <div className="text-xs font-bold uppercase font-mono text-slate-800">
                          Manager Controls (Zero Stock Impact)
                        </div>
                        <textarea
                          value={decisionComment}
                          onChange={(e) => setDecisionComment(e.target.value)}
                          rows={2}
                          placeholder="Enter reason to reject this pending invoice or note for recount..."
                          className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-xs focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                        />
                        <div className="flex flex-wrap items-center gap-2.5">
                          <button
                            type="button"
                            disabled={submittingDecision}
                            onClick={() => handleNonStockDecision("recount_requested")}
                            id="mesh-excel-manager-recount-btn"
                            className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-lg text-xs font-bold font-mono flex items-center gap-1.5 cursor-pointer disabled:opacity-45"
                          >
                            <RotateCcw className="w-4 h-4" />
                            <span>Request Operator Recount</span>
                          </button>
                          <button
                            type="button"
                            disabled={submittingDecision}
                            onClick={() => handleNonStockDecision("rejected")}
                            id="mesh-excel-manager-reject-btn"
                            className="px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-bold font-mono flex items-center gap-1.5 cursor-pointer disabled:opacity-45"
                          >
                            <XCircle className="w-4 h-4" />
                            <span>Reject Pending Invoice</span>
                          </button>
                        </div>
                      </div>
                    )}

                  {/* Immutable Audit Trail */}
                  <div className="p-4 bg-white border border-slate-200 rounded-xl space-y-3 text-xs">
                    <div className="flex items-center gap-2 font-mono font-bold uppercase text-slate-700">
                      <History className="w-4 h-4 text-slate-500" />
                      <span>Immutable Audit Trail</span>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px] font-mono bg-slate-50 p-3 rounded-lg border border-slate-200">
                      <div>
                        <span className="text-slate-500">SHA-256:</span>{" "}
                        <span className="text-slate-800">
                          {selectedInvoice.fileFingerprint.slice(0, 24)}...
                        </span>
                      </div>
                      <div>
                        <span className="text-slate-500">Excel Uploaded By:</span>{" "}
                        <span className="text-slate-800">{selectedInvoice.confirmedBy}</span>
                      </div>
                      <div>
                        <span className="text-slate-500">Stock 1 Posted:</span>{" "}
                        <span className="text-slate-800">
                          {selectedInvoice.stockPosted && selectedInvoice.stockPostedAt
                            ? `${formatSystemDate(selectedInvoice.stockPostedAt)} ${formatSystemTime(selectedInvoice.stockPostedAt)}`
                            : "PENDING OPERATOR VALIDATION (0 PCS added)"}
                        </span>
                      </div>
                      <div>
                        <span className="text-slate-500">Stock Op IDs:</span>{" "}
                        <span className="text-slate-800">
                          {privateDoc?.stockOperationIds?.length || 0} transaction(s)
                        </span>
                      </div>
                    </div>

                    {activeAttempt?.correctionHistory && activeAttempt.correctionHistory.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="text-[11px] font-bold text-slate-600 uppercase font-mono">
                          Controlled Scan Removal Audit ({activeAttempt.correctionHistory.length})
                        </div>
                        {activeAttempt.correctionHistory.map((corr) => (
                          <div
                            key={corr.id}
                            className="p-2.5 bg-amber-50/60 rounded-lg border border-amber-200 font-mono text-[11px] flex flex-wrap justify-between gap-2"
                          >
                            <span>
                              Removed <strong>{corr.reference}</strong> ({corr.quantity} PCS) by{" "}
                              <strong>{corr.removedBy}</strong> &mdash; Reason: {corr.reason}
                            </span>
                            <span className="text-slate-500">
                              {formatSystemDate(corr.removedAt)} {formatSystemTime(corr.removedAt)}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}

                    {selectedInvoice.decisionHistory && selectedInvoice.decisionHistory.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="text-[11px] font-bold text-slate-600 uppercase font-mono">
                          Validation &amp; Decision Log ({selectedInvoice.decisionHistory.length})
                        </div>
                        {selectedInvoice.decisionHistory.map((dec, idx) => (
                          <div
                            key={idx}
                            className="p-2.5 bg-slate-50 rounded-lg border border-slate-200 font-mono text-[11px] space-y-0.5"
                          >
                            <div className="flex justify-between">
                              <strong>
                                {dec.action.toUpperCase()} by {dec.decidedBy}
                                {typeof dec.approvedTotalQuantity === "number"
                                  ? ` (+${dec.approvedTotalQuantity.toLocaleString()} PCS to Stock 1)`
                                  : ""}
                              </strong>
                              <span className="text-slate-500">
                                {formatSystemDate(dec.decidedAt)} {formatSystemTime(dec.decidedAt)}
                              </span>
                            </div>
                            {(dec.reason || dec.comment) && (
                              <div className="font-sans text-slate-700">{dec.reason || dec.comment}</div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
