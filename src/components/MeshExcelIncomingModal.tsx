import React, { useState, useRef, useMemo } from "react";
import {
  FileSpreadsheet,
  Upload,
  X,
  AlertTriangle,
  CheckCircle2,
  XCircle,
  RefreshCw,
  Lock
} from "lucide-react";
import Swal from "sweetalert2";
import { Reference, User, MeshExcelParseResult } from "../types";
import { parseMeshExcelInvoice } from "../services/meshExcelParser";
import {
  checkDuplicateMeshExcelInvoice,
  confirmAndPostMeshExcelInvoice,
  DuplicateCheckResult,
  ConfirmMeshExcelResult
} from "../services/meshExcelWorkflowService";

interface MeshExcelIncomingModalProps {
  isOpen: boolean;
  onClose: () => void;
  references: Reference[];
  currentUser: User;
  onSuccess?: (result: ConfirmMeshExcelResult) => void;
}

type PreviewTab = "positive" | "zero" | "non_mesh" | "unknown" | "invalid";

export default function MeshExcelIncomingModal({
  isOpen,
  onClose,
  references,
  currentUser,
  onSuccess
}: MeshExcelIncomingModalProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isParsing, setIsParsing] = useState(false);
  const [isConfirming, setIsConfirming] = useState(false);
  const [parseResult, setParseResult] = useState<MeshExcelParseResult | null>(null);
  const [duplicateCheck, setDuplicateCheck] = useState<DuplicateCheckResult | null>(null);
  const [supplierInput, setSupplierInput] = useState("");
  const [invoiceNumberInput, setInvoiceNumberInput] = useState("");
  const [ackUnknownReviewed, setAckUnknownReviewed] = useState(false);
  const [activeTab, setActiveTab] = useState<PreviewTab>("positive");
  const [isDragging, setIsDragging] = useState(false);
  const recheckSeqRef = useRef(0);

  const isManagerOrSupervisor =
    currentUser.role === "admin" || currentUser.role === "supervisor";

  const refMap = useMemo(() => {
    const map = new Map<string, Reference>();
    references.forEach((r) => map.set(r.code.trim().toUpperCase(), r));
    return map;
  }, [references]);

  const nonMeshPositiveRows = useMemo(
    () =>
      parseResult
        ? [...parseResult.knownNonMeshRows].sort((a, b) => (b.quantity || 0) - (a.quantity || 0))
        : [],
    [parseResult]
  );

  const nonMeshPositiveCount = useMemo(
    () => nonMeshPositiveRows.filter((r) => (r.quantity || 0) > 0).length,
    [nonMeshPositiveRows]
  );

  if (!isOpen || !isManagerOrSupervisor) return null;

  const resetModalState = () => {
    setParseResult(null);
    setDuplicateCheck(null);
    setSupplierInput("");
    setInvoiceNumberInput("");
    setAckUnknownReviewed(false);
    setActiveTab("positive");
    setIsParsing(false);
    setIsConfirming(false);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const handleClose = () => {
    if (isConfirming) return;
    resetModalState();
    onClose();
  };

  const processExcelFile = async (file: File) => {
    const lowerName = file.name.toLowerCase();
    if (!lowerName.endsWith(".xls") && !lowerName.endsWith(".xlsx")) {
      Swal.fire({
        icon: "error",
        title: "Unsupported File Format",
        text: "Please upload a valid Excel invoice file (.xls or .xlsx)."
      });
      return;
    }

    setIsParsing(true);
    setParseResult(null);
    setDuplicateCheck(null);
    setAckUnknownReviewed(false);
    setActiveTab("positive");

    try {
      const buffer = await file.arrayBuffer();
      const parsed = await parseMeshExcelInvoice(
        { buffer, filename: file.name, fileSize: file.size },
        references
      );
      setParseResult(parsed);
      setSupplierInput(parsed.supplier || "UNKNOWN SUPPLIER");
      setInvoiceNumberInput(parsed.invoiceNumber || "");

      // Run duplicate check immediately (read-only — NEVER touches stock)
      if (parsed.invoiceNumber || parsed.fileFingerprint) {
        const dup = await checkDuplicateMeshExcelInvoice({
          invoiceNumber: parsed.invoiceNumber,
          supplier: parsed.supplier,
          fileFingerprint: parsed.fileFingerprint
        });
        setDuplicateCheck(dup);
      }
    } catch (err: any) {
      Swal.fire({
        icon: "error",
        title: "Excel Parsing Failed",
        text: err?.message || "An unexpected error occurred while reading the Excel workbook."
      });
    } finally {
      setIsParsing(false);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      processExcelFile(file);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      processExcelFile(file);
    }
  };

  const handleRecheckDuplicate = async (nextInvNum: string, nextSupplier: string) => {
    if (!parseResult) return;
    const reqId = ++recheckSeqRef.current;
    try {
      const dup = await checkDuplicateMeshExcelInvoice({
        invoiceNumber: nextInvNum.trim().toUpperCase(),
        supplier: nextSupplier.trim(),
        fileFingerprint: parseResult.fileFingerprint
      });
      if (reqId === recheckSeqRef.current) {
        setDuplicateCheck(dup);
      }
    } catch (err) {
      console.warn("Duplicate recheck notice:", err);
    }
  };

  const unknownPositiveCount = parseResult
    ? parseResult.unknownOrAmbiguousRows.filter((r) => (r.quantity || 0) > 0).length
    : 0;

  const flaggedTotalCount = unknownPositiveCount + (parseResult?.invalidRows.length || 0);

  const requiresReviewAck = Boolean(parseResult) && flaggedTotalCount > 0;

  const canConfirm =
    Boolean(parseResult) &&
    parseResult!.valid &&
    parseResult!.blockingErrors.length === 0 &&
    parseResult!.matchedPositiveMeshLines.length > 0 &&
    parseResult!.totalPositiveMeshQuantity > 0 &&
    invoiceNumberInput.trim().length > 0 &&
    supplierInput.trim().length > 0 &&
    !duplicateCheck?.isDuplicate &&
    (!requiresReviewAck || ackUnknownReviewed) &&
    !isConfirming &&
    !isParsing;

  const handleConfirmPost = async () => {
    if (!parseResult || !canConfirm) return;

    const cleanInvNum = invoiceNumberInput.trim().toUpperCase();
    const cleanSupplier = supplierInput.trim();

    // Final duplicate pre-check right before confirmation dialog
    let latestDup: DuplicateCheckResult;
    try {
      latestDup = await checkDuplicateMeshExcelInvoice({
        invoiceNumber: cleanInvNum,
        supplier: cleanSupplier,
        fileFingerprint: parseResult.fileFingerprint
      });
    } catch (err: any) {
      Swal.fire({
        icon: "error",
        title: "Connection Issue",
        text: err?.message || "Could not verify invoice status with the database. Please try again."
      });
      return;
    }
    setDuplicateCheck(latestDup);
    if (latestDup.isDuplicate) {
      Swal.fire({
        icon: "error",
        title: "Duplicate Invoice Blocked",
        text: latestDup.reasons.join(" ")
      });
      return;
    }

    const linesSummaryHtml = parseResult.matchedPositiveMeshLines
      .map(
        (l) =>
          `<div style="display:flex;justify-content:space-between;padding:4px 0;border-bottom:1px solid #e2e8f0;">
            <span><strong>${l.reference}</strong> <span style="color:#64748b;">(${l.description})</span></span>
            <strong style="color:#059669;">+${l.quantity.toLocaleString()} PCS</strong>
          </div>`
      )
      .join("");

    const confirmRes = await Swal.fire({
      title: "Save Pending Invoice for Operator Verification?",
      html: `
        <div style="text-align:left;font-size:12px;font-family:monospace;background:#f8fafc;padding:12px;border-radius:8px;border:1px solid #e2e8f0;line-height:1.6;">
          <p><strong>Invoice Number:</strong> <span style="color:#2563eb;">${cleanInvNum}</span></p>
          <p><strong>Supplier:</strong> ${cleanSupplier}</p>
          <p><strong>Worksheet Date:</strong> ${parseResult.invoiceDate}</p>
          <p><strong>Expected Mesh Refs:</strong> ${parseResult.totalPositiveMeshRefs}</p>
          <p><strong>Expected Mesh Qty:</strong> <strong style="color:#1d4ed8;">${parseResult.totalPositiveMeshQuantity.toLocaleString()} PCS</strong></p>
          <div style="margin-top:8px;max-height:160px;overflow-y:auto;background:#fff;padding:8px;border-radius:6px;border:1px solid #e2e8f0;">
            ${linesSummaryHtml}
          </div>
        </div>
        <div style="margin-top:10px;padding:10px;background:#fffbeb;border:1px solid #fcd34d;border-radius:8px;font-size:11px;color:#92400e;text-align:left;">
          <strong>ZERO STOCK CHANGE NOW:</strong> Stock 1 will <strong>NOT</strong> be modified yet. The pending invoice will appear in the Operator New Truck terminal, and Stock 1 will update ONLY with the actually scanned quantities after Operator verification.
        </div>
      `,
      icon: "question",
      showCancelButton: true,
      confirmButtonColor: "#059669",
      cancelButtonColor: "#64748b",
      confirmButtonText: "Save Pending Invoice (0 Stock Added)",
      cancelButtonText: "Cancel"
    });

    if (!confirmRes.isConfirmed) return;

    setIsConfirming(true);
    try {
      const result = await confirmAndPostMeshExcelInvoice({
        parseResult,
        invoiceNumberOverride: cleanInvNum,
        supplierOverride: cleanSupplier,
        actingUser: currentUser
      });

      await Swal.fire({
        icon: "success",
        title: "Pending Invoice Saved — Stock Unchanged",
        html: `
          <div style="text-align:left;font-size:12px;font-family:monospace;background:#f8fafc;padding:12px;border-radius:8px;border:1px solid #e2e8f0;line-height:1.6;">
            <p><strong>Invoice:</strong> <span style="color:#2563eb;">${result.publicInvoice.invoiceNumber}</span></p>
            <p><strong>Expected Mesh Saved:</strong> <strong style="color:#1d4ed8;">${result.privateInvoice.expectedTotalQuantity.toLocaleString()} PCS</strong> (${result.privateInvoice.expectedMeshRefCount} Mesh ref(s))</p>
            <p><strong>Stock 1 / Stock 2 / Stock 3:</strong> <strong style="color:#059669;">0 PCS added (Unchanged)</strong></p>
            <p><strong>Status:</strong> <span style="color:#d97706;font-weight:bold;">PENDING OPERATOR VERIFICATION</span></p>
          </div>
        `,
        confirmButtonColor: "#059669"
      });

      if (onSuccess) onSuccess(result);
      resetModalState();
      onClose();
    } catch (err: any) {
      Swal.fire({
        icon: "error",
        title: "Confirmation Blocked / Failed",
        text: err?.message || "Failed to save pending Excel invoice."
      });
    } finally {
      setIsConfirming(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-5 overflow-y-auto"
      id="mesh-excel-incoming-modal"
    >
      <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-5xl max-h-[92vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 bg-slate-900 text-white flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="p-2 bg-emerald-500/20 border border-emerald-400/30 rounded-xl text-emerald-300 shrink-0">
              <FileSpreadsheet className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm sm:text-base font-bold tracking-tight truncate">
                Excel Mesh Incoming &amp; Double Verification
              </h2>
            </div>
          </div>

          <button
            type="button"
            onClick={handleClose}
            disabled={isConfirming}
            className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white transition-colors cursor-pointer disabled:opacity-50"
            title="Close modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto flex-1 space-y-5">
          {/* Upload Dropzone */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={handleDrop}
            className={`border-2 border-dashed rounded-xl p-5 text-center transition-all ${
              isDragging
                ? "border-blue-500 bg-blue-50/80"
                : "border-slate-300 bg-slate-50/70 hover:border-slate-400"
            }`}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept=".xls,.xlsx"
              onChange={handleFileChange}
              className="hidden"
              id="mesh-excel-file-input"
            />
            <div className="flex flex-col sm:flex-row items-center justify-between gap-4">
              <div className="flex items-center gap-3 text-left">
                <div className="w-11 h-11 rounded-xl bg-white border border-slate-200 flex items-center justify-center text-emerald-600 shadow-2xs shrink-0">
                  {isParsing ? (
                    <RefreshCw className="w-5 h-5 animate-spin" />
                  ) : (
                    <Upload className="w-5 h-5" />
                  )}
                </div>
                <div>
                  <div className="text-xs sm:text-sm font-bold text-slate-800">
                    {parseResult
                      ? `Loaded: ${parseResult.originalFilename}`
                      : "Upload Supplier Excel Invoice (.xls or .xlsx)"}
                  </div>
                  <div className="text-[11px] text-slate-500 font-mono">
                    {parseResult
                      ? `SHA-256: ${parseResult.fileFingerprint.slice(0, 16)}... • Sheet: ${parseResult.worksheetName || "Not found"}`
                      : "Reads only worksheet \"Proforma EPP Natur\" • Exact Mesh catalog matching only"}
                  </div>
                </div>
              </div>

              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={isParsing || isConfirming}
                className="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-lg text-xs font-bold font-mono flex items-center gap-2 transition-colors cursor-pointer shrink-0 disabled:opacity-50"
                id="mesh-excel-choose-file-btn"
              >
                <FileSpreadsheet className="w-4 h-4" />
                <span>{parseResult ? "Choose Different File" : "Select Excel File"}</span>
              </button>
            </div>
          </div>

          {/* Preview Results */}
          {parseResult && (
            <div className="space-y-4">
              {/* Blocking Errors */}
              {parseResult.blockingErrors.length > 0 && (
                <div className="p-4 bg-rose-50 border border-rose-300 rounded-xl space-y-1.5">
                  <div className="flex items-center gap-2 text-rose-800 font-bold text-xs uppercase font-mono">
                    <XCircle className="w-4 h-4 shrink-0" />
                    <span>Blocking Parse Errors — Cannot Import</span>
                  </div>
                  <ul className="list-disc pl-5 text-xs text-rose-700 space-y-1">
                    {parseResult.blockingErrors.map((err, idx) => (
                      <li key={idx}>{err}</li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Duplicate Protection Banner */}
              {duplicateCheck?.isDuplicate && (
                <div className="p-4 bg-rose-50 border-2 border-rose-400 rounded-xl space-y-1.5">
                  <div className="flex items-center gap-2 text-rose-900 font-bold text-xs uppercase font-mono">
                    <Lock className="w-4 h-4 shrink-0" />
                    <span>Duplicate Invoice / File Blocked — Already Imported</span>
                  </div>
                  <ul className="list-disc pl-5 text-xs text-rose-800 space-y-1">
                    {duplicateCheck.reasons.map((reason, idx) => (
                      <li key={idx}>{reason}</li>
                    ))}
                  </ul>
                  {duplicateCheck.existingStatus && (
                    <div className="text-[11px] font-mono text-rose-700 pt-1">
                      Existing Status: <strong>{duplicateCheck.existingStatus.toUpperCase()}</strong>
                    </div>
                  )}
                </div>
              )}

              {/* Date Discrepancy Warning */}
              {parseResult.dateDiscrepancyWarning && (
                <div className="px-3 py-2 bg-amber-50 border border-amber-300 rounded-lg flex items-center gap-2 text-xs text-amber-900">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                  <span>
                    Date mismatch: File <strong>{parseResult.filenameDate}</strong> vs Sheet <strong>{parseResult.invoiceDate}</strong> (using <strong>{parseResult.invoiceDate}</strong>).
                  </span>
                </div>
              )}

              {/* Invoice Metadata Form Strip */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 bg-slate-50 p-3.5 rounded-xl border border-slate-200">
                <div>
                  <label className="block text-[10px] font-bold uppercase font-mono text-slate-500 mb-1">
                    Invoice Number *
                  </label>
                  <input
                    type="text"
                    value={invoiceNumberInput}
                    onChange={(e) => {
                      const val = e.target.value.toUpperCase();
                      setInvoiceNumberInput(val);
                      handleRecheckDuplicate(val, supplierInput);
                    }}
                    className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-xs font-mono font-bold text-slate-900 uppercase"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-bold uppercase font-mono text-slate-500 mb-1">
                    Worksheet Invoice Date (Auth)
                  </label>
                  <div className="px-2.5 py-1.5 bg-slate-100 border border-slate-200 rounded-lg text-xs font-mono font-bold text-slate-800 flex items-center justify-between">
                    <span>{parseResult.invoiceDate || "MISSING"}</span>
                    {parseResult.filenameDate && parseResult.filenameDate !== parseResult.invoiceDate && (
                      <span className="text-[9px] bg-amber-200 text-amber-900 px-1.5 py-0.5 rounded font-bold">
                        FILE: {parseResult.filenameDate}
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {/* Softs-Malhas Missing Catalog Reference Alert */}
              {parseResult.softsMalhasCrossCheck?.sheetFound &&
                parseResult.softsMalhasCrossCheck.codesInSheetNotInCatalog.length > 0 && (
                  <div className="px-3.5 py-2.5 bg-amber-50 border border-amber-300 rounded-xl flex items-start gap-2.5 text-xs text-amber-950">
                    <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                    <div>
                      <span className="font-bold">Workbook Cross-Check Notice:</span>{" "}
                      The <span className="font-mono font-bold">Softs-Malhas</span> sheet lists{" "}
                      <span className="font-mono font-bold">
                        {parseResult.softsMalhasCrossCheck.codesInSheetNotInCatalog.join(", ")}
                      </span>
                      , which {parseResult.softsMalhasCrossCheck.codesInSheetNotInCatalog.length === 1 ? "is" : "are"} not in your app Mesh/Soft catalog yet. Add any new reference in <strong>Manage References</strong> first if it belongs in Stock 1.
                    </div>
                  </div>
                )}

              {/* Preview Summary KPIs */}
              <div className="grid grid-cols-2 gap-2.5">
                <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl">
                  <div className="text-[10px] font-mono font-bold text-emerald-700 uppercase">
                    Positive Mesh &amp; Soft Refs
                  </div>
                  <div className="text-xl font-extrabold font-mono text-emerald-900 mt-0.5">
                    {parseResult.totalPositiveMeshRefs}
                  </div>
                </div>
                <div className="p-3 bg-blue-50 border border-blue-200 rounded-xl">
                  <div className="text-[10px] font-mono font-bold text-blue-700 uppercase">
                    Expected Qty (Pending Operator Scan)
                  </div>
                  <div className="text-xl font-extrabold font-mono text-blue-900 mt-0.5">
                    {parseResult.totalPositiveMeshQuantity.toLocaleString()} <span className="text-[11px]">PCS</span>
                  </div>
                </div>
              </div>

              {/* Interactive Classification Inspection Table */}
              <div className="border border-slate-200 rounded-xl overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-100 p-1.5 border-b border-slate-200 text-xs font-mono font-bold">
                  <div className="flex flex-wrap items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setActiveTab("positive")}
                      className={`px-3 py-1.5 rounded-lg transition-colors cursor-pointer ${
                        activeTab === "positive"
                          ? "bg-white text-slate-900 shadow-2xs"
                          : "text-slate-600 hover:text-slate-900 hover:bg-white/60"
                      }`}
                    >
                      Matched Mesh &amp; Soft ({parseResult.matchedPositiveMeshLines.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveTab("non_mesh")}
                      className={`px-3 py-1.5 rounded-lg transition-colors cursor-pointer ${
                        activeTab === "non_mesh"
                          ? "bg-white text-slate-900 shadow-2xs"
                          : "text-slate-600 hover:text-slate-900 hover:bg-white/60"
                      }`}
                    >
                      Excluded Non-Mesh ({nonMeshPositiveCount > 0 ? `${nonMeshPositiveCount} qty+` : parseResult.knownNonMeshRows.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveTab("zero")}
                      className={`px-3 py-1.5 rounded-lg transition-colors cursor-pointer ${
                        activeTab === "zero"
                          ? "bg-white text-slate-900 shadow-2xs"
                          : "text-slate-600 hover:text-slate-900 hover:bg-white/60"
                      }`}
                    >
                      Zero Qty ({parseResult.matchedZeroMeshLines.length})
                    </button>
                    {flaggedTotalCount > 0 && (
                      <button
                        type="button"
                        onClick={() => setActiveTab("unknown")}
                        className={`px-3 py-1.5 rounded-lg transition-colors cursor-pointer ${
                          activeTab === "unknown"
                            ? "bg-amber-100 text-amber-950 shadow-2xs border border-amber-300"
                            : "text-amber-800 hover:bg-amber-100/70"
                        }`}
                      >
                        Flagged ({flaggedTotalCount})
                      </button>
                    )}
                  </div>

                  {flaggedTotalCount === 0 && (
                    <span className="px-2.5 py-1 rounded-md bg-emerald-50 border border-emerald-200 text-emerald-800 text-[10px] font-bold flex items-center gap-1.5">
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                      <span>
                        All {parseResult.totalInvoiceLinesScanned} rows verified
                        {parseResult.softsMalhasCrossCheck?.sheetFound &&
                        parseResult.softsMalhasCrossCheck.codesInSheetNotInCatalog.length === 0
                          ? " • Softs-Malhas ✓"
                          : ""}
                      </span>
                    </span>
                  )}
                </div>

                <div className="max-h-64 overflow-y-auto bg-white">
                  {activeTab === "positive" &&
                    (parseResult.matchedPositiveMeshLines.length > 0 ? (
                      <table className="w-full text-left text-xs font-mono">
                        <thead className="bg-slate-50 border-b border-slate-200 text-[10px] text-slate-500 uppercase sticky top-0">
                          <tr>
                            <th className="py-2.5 px-3">Reference</th>
                            <th className="py-2.5 px-3">Type</th>
                            <th className="py-2.5 px-3">Description</th>
                            <th className="py-2.5 px-3 text-center">Excel Row(s)</th>
                            <th className="py-2.5 px-3 text-right">Current S1</th>
                            <th className="py-2.5 px-3 text-right">Expected Qty</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {parseResult.matchedPositiveMeshLines.map((line) => {
                            const curRef = refMap.get(line.reference.toUpperCase());
                            const curS1 = curRef?.stock1 ?? 0;
                            const matLabel = curRef?.materialType || "Mesh";
                            const isSoft = matLabel.trim().toLowerCase().includes("soft");
                            return (
                              <tr key={line.reference} className="hover:bg-emerald-50/40">
                                <td className="py-2.5 px-3 font-bold text-slate-900">
                                  {line.reference}
                                  {line.occurrenceCount > 1 && (
                                    <span className="ml-1.5 px-1.5 py-0.5 text-[9px] bg-amber-100 text-amber-800 rounded">
                                      x{line.occurrenceCount} merged
                                    </span>
                                  )}
                                </td>
                                <td className="py-2.5 px-3">
                                  <span
                                    className={`px-1.5 py-0.5 rounded text-[10px] font-bold border ${
                                      isSoft
                                        ? "bg-indigo-50 text-indigo-700 border-indigo-200"
                                        : "bg-emerald-50 text-emerald-700 border-emerald-200"
                                    }`}
                                  >
                                    {matLabel}
                                  </span>
                                </td>
                                <td className="py-2.5 px-3 font-sans text-slate-700">{line.description}</td>
                                <td className="py-2.5 px-3 text-center text-slate-500">
                                  {line.sourceRows.join(", ")}
                                </td>
                                <td className="py-2.5 px-3 text-right text-slate-600">{curS1.toLocaleString()}</td>
                                <td className="py-2.5 px-3 text-right font-bold text-blue-700">
                                  {line.quantity.toLocaleString()} PCS
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    ) : (
                      <div className="p-6 text-center text-xs text-slate-500">
                        No positive Mesh or Soft lines found in this invoice.
                      </div>
                    ))}

                  {activeTab === "non_mesh" &&
                    (nonMeshPositiveRows.length > 0 ? (
                      <table className="w-full text-left text-xs font-mono">
                        <thead className="bg-slate-50 border-b border-slate-200 text-[10px] text-slate-500 uppercase sticky top-0">
                          <tr>
                            <th className="py-2.5 px-3">Reference</th>
                            <th className="py-2.5 px-3">Category</th>
                            <th className="py-2.5 px-3">Description</th>
                            <th className="py-2.5 px-3 text-center">Row</th>
                            <th className="py-2.5 px-3 text-right">Invoice Qty</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {nonMeshPositiveRows.map((row) => (
                            <tr
                              key={`nm-${row.rowNumber}-${row.normalizedReference}`}
                              className={(row.quantity || 0) > 0 ? "bg-slate-50/40" : "opacity-60"}
                            >
                              <td className="py-2 px-3 font-bold text-slate-700">{row.normalizedReference}</td>
                              <td className="py-2 px-3">
                                <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-slate-100 text-slate-600 border border-slate-200">
                                  {row.knownNonMeshCategory || "Non-Mesh"}
                                </span>
                              </td>
                              <td className="py-2 px-3 font-sans text-slate-600">{row.description}</td>
                              <td className="py-2 px-3 text-center text-slate-400">{row.rowNumber}</td>
                              <td className="py-2 px-3 text-right text-slate-500">
                                {(row.quantity || 0).toLocaleString()}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    ) : (
                      <div className="p-6 text-center text-xs text-slate-500">
                        No non-Mesh rows found in this worksheet.
                      </div>
                    ))}

                  {activeTab === "zero" &&
                    (parseResult.matchedZeroMeshLines.length > 0 ? (
                      <table className="w-full text-left text-xs font-mono">
                        <thead className="bg-slate-50 border-b border-slate-200 text-[10px] text-slate-500 uppercase sticky top-0">
                          <tr>
                            <th className="py-2.5 px-3">Reference</th>
                            <th className="py-2.5 px-3">Description</th>
                            <th className="py-2.5 px-3 text-center">Row</th>
                            <th className="py-2.5 px-3 text-right">Qty</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {parseResult.matchedZeroMeshLines.map((row) => (
                            <tr key={`z-${row.rowNumber}-${row.normalizedReference}`}>
                              <td className="py-2 px-3 font-bold text-slate-600">{row.normalizedReference}</td>
                              <td className="py-2 px-3 font-sans text-slate-500">{row.description}</td>
                              <td className="py-2 px-3 text-center text-slate-400">{row.rowNumber}</td>
                              <td className="py-2 px-3 text-right text-slate-400">0 PCS</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    ) : (
                      <div className="p-6 text-center text-xs text-slate-500">
                        No zero-quantity Mesh/Soft lines in this worksheet.
                      </div>
                    ))}

                  {activeTab === "unknown" && (
                    <table className="w-full text-left text-xs font-mono">
                      <thead className="bg-amber-50 border-b border-amber-200 text-[10px] text-amber-800 uppercase sticky top-0">
                        <tr>
                          <th className="py-2.5 px-3">Reference</th>
                          <th className="py-2.5 px-3">Description &amp; Reason</th>
                          <th className="py-2.5 px-3 text-center">Row</th>
                          <th className="py-2.5 px-3 text-right">Qty</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-amber-100">
                        {parseResult.unknownOrAmbiguousRows
                          .filter((r) => (r.quantity || 0) > 0)
                          .map((r) => (
                            <tr key={`tab-unk-${r.rowNumber}-${r.normalizedReference}`} className="bg-amber-50/30">
                              <td className="py-2 px-3 font-bold text-amber-950">{r.normalizedReference}</td>
                              <td className="py-2 px-3 font-sans text-slate-700">
                                <div>{r.description}</div>
                                <div className="text-[10px] text-amber-800 mt-0.5">{r.reason}</div>
                              </td>
                              <td className="py-2 px-3 text-center text-slate-500">{r.rowNumber}</td>
                              <td className="py-2 px-3 text-right font-bold text-amber-900">
                                {(r.quantity || 0).toLocaleString()} PCS
                              </td>
                            </tr>
                          ))}
                        {parseResult.invalidRows.map((r) => (
                          <tr key={`tab-inv-${r.rowNumber}`} className="bg-rose-50/40">
                            <td className="py-2 px-3 font-bold text-rose-900">
                              {r.normalizedReference || r.rawReference || "(empty)"}
                            </td>
                            <td className="py-2 px-3 font-sans text-rose-800">
                              <div>{r.description}</div>
                              <div className="text-[10px] font-mono mt-0.5">{r.reason}</div>
                            </td>
                            <td className="py-2 px-3 text-center text-rose-500">{r.rowNumber}</td>
                            <td className="py-2 px-3 text-right font-bold text-rose-700">
                              {String(r.rawQuantity ?? "—")}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>

              {/* Manager Acknowledgment & Flagged Items Transparency */}
              {requiresReviewAck && parseResult && (
                <div className="space-y-2.5 p-3 bg-amber-50 border border-amber-300 rounded-xl text-xs text-amber-950">
                  <div className="font-mono font-bold text-[11px] text-amber-900 uppercase">
                    Excluded / Flagged Rows ({unknownPositiveCount} unknown positive, {parseResult.invalidRows.length} invalid)
                  </div>
                  <div className="max-h-32 overflow-y-auto bg-white rounded-lg border border-amber-200 divide-y divide-amber-100 font-mono text-[11px]">
                    {parseResult.unknownOrAmbiguousRows
                      .filter((r) => (r.quantity || 0) > 0)
                      .map((r) => (
                        <div key={`unk-${r.rowNumber}-${r.normalizedReference}`} className="px-2.5 py-1.5 flex items-center justify-between gap-2">
                          <span className="truncate">
                            <strong>Row {r.rowNumber}:</strong> {r.normalizedReference || "(empty)"}{" "}
                            <span className="font-sans text-slate-500">{r.description}</span>
                          </span>
                          <span className="shrink-0 text-amber-800 font-bold">
                            {r.quantity} PCS (Unknown)
                          </span>
                        </div>
                      ))}
                    {parseResult.invalidRows.map((r) => (
                      <div key={`inv-${r.rowNumber}`} className="px-2.5 py-1.5 flex items-center justify-between gap-2 text-rose-800">
                        <span className="truncate">
                          <strong>Row {r.rowNumber}:</strong> {r.normalizedReference || r.rawReference || "(empty)"}
                        </span>
                        <span className="shrink-0 text-[10px]">{r.reason}</span>
                      </div>
                    ))}
                  </div>
                  <label className="flex items-center gap-2.5 pt-1 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={ackUnknownReviewed}
                      onChange={(e) => setAckUnknownReviewed(e.target.checked)}
                      className="rounded border-amber-400 text-amber-600 focus:ring-amber-500"
                      id="mesh-excel-ack-review-checkbox"
                    />
                    <span>
                      Confirm importing only the <strong>{parseResult.totalPositiveMeshRefs}</strong> Mesh ref(s) (<strong>+{parseResult.totalPositiveMeshQuantity.toLocaleString()} PCS</strong>) and excluding the flagged items above.
                    </span>
                  </label>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-3 shrink-0">
          <div className="text-[11px] font-mono text-slate-500">
            Manager: <strong className="text-slate-800">{currentUser.fullName}</strong>
          </div>
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={handleClose}
              disabled={isConfirming}
              className="px-4 py-2 bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 rounded-lg text-xs font-bold font-mono cursor-pointer disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleConfirmPost}
              disabled={!canConfirm}
              id="mesh-excel-confirm-post-btn"
              className="px-5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold font-mono flex items-center gap-2 shadow-xs transition-all cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
            >
              {isConfirming ? (
                <>
                  <RefreshCw className="w-4 h-4 animate-spin" />
                  <span>Saving Pending Invoice...</span>
                </>
              ) : (
                <>
                  <CheckCircle2 className="w-4 h-4" />
                  <span>
                    Save Pending Invoice ({parseResult?.totalPositiveMeshQuantity?.toLocaleString() || 0} PCS — 0 Stock Added)
                  </span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
