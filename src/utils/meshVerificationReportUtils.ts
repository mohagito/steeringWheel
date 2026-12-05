import {
  Reference,
  InventoryTransaction,
  MeshExcelInvoicePublic,
  MeshExcelInvoicePrivate,
  MeshExcelComparisonRow
} from "../types";
import { computeMeshExcelComparison } from "../services/meshExcelWorkflowService";

export type ReportStatusFilter =
  | "ALL"
  | "PENDING"
  | "VERIFIED"
  | "POSTED"
  | "EXACT_MATCH"
  | "DISCREPANCY"
  | "REJECTED"
  | "RECOVERY";

export interface ReportLineRow {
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

export interface ComputedInvoiceReport {
  pub: MeshExcelInvoicePublic;
  priv: MeshExcelInvoicePrivate | null;
  excelTotalQty: number;
  excelRefCount: number;
  scannedTotalQty: number;
  originalScannedTotalQty: number;
  scannedBoxCount: number;
  hasVerifiedAttempt: boolean;
  difference: number;
  addedToStock1: number;
  isStockPosted: boolean;
  isVerified: boolean;
  isRejected: boolean;
  isExactMatch: boolean;
  hasDiscrepancy: boolean;
  needsRecovery: boolean;
  isPending: boolean;
  operatorDisplay: string;
  lines: ReportLineRow[];
  /** Precomputed lowercase search string for instant O(1)-string-check filtering */
  searchIndex: string;
}

export interface ReportTabCounts {
  all: number;
  pending: number;
  verified: number;
  posted: number;
  exactMatch: number;
  discrepancy: number;
  rejected: number;
  recovery: number;
}

export interface ReportKpis {
  totalInvoices: number;
  totalExcel: number;
  totalScanned: number;
  verifiedCount: number;
  verifiedExcel: number;
  /** Net (scanned - expected) strictly across verified/scanned invoices (excludes unscanned pending invoices) */
  verifiedDiff: number;
  /** Total expected PCS on invoices not yet scanned by an operator */
  pendingExcel: number;
  /** Raw totalScanned - totalExcel across all filtered invoices */
  netDiff: number;
  totalAddedS1: number;
  postedCount: number;
  exactMatchCount: number;
  discrepancyCount: number;
  pendingCount: number;
  recoveryCount: number;
  rejectedCount: number;
}

export interface ReportFilterOptions {
  searchQuery: string;
  statusFilter: ReportStatusFilter;
  dateFrom: string;
  dateTo: string;
}

export interface PaginatedReportsResult {
  items: ComputedInvoiceReport[];
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
  startIndex: number;
  endIndex: number;
}

/**
 * Escapes HTML special characters for safe interpolation inside SweetAlert2 HTML strings.
 */
export function escapeHtml(input: string | number | null | undefined): string {
  if (input === null || input === undefined) return "";
  return String(input)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Deterministic per-invoice cache key covering all fields that can invalidate the private
 * expected/posting document. Prevents unnecessary Firestore re-reads when unrelated invoices change.
 */
export function buildInvoiceCacheSignature(pub: MeshExcelInvoicePublic): string {
  const adjCount = pub.postScanAdjustments?.length ?? 0;
  const submittedAt = pub.latestVerification?.submittedAt ?? "";
  return [
    pub.id,
    pub.status || "",
    pub.stockPosted ? "1" : "0",
    pub.latestAttemptNumber || 0,
    pub.modifiedAfterScanning ? "1" : "0",
    adjCount,
    pub.stockPostedAt || "",
    pub.approvedAt || "",
    submittedAt,
    pub.updatedAt || ""
  ].join("|");
}

/**
 * Computes which invoice IDs actually need a private document fetch given a previously
 * fetched signature map, avoiding redundant N+1 Firestore calls on live snapshot updates.
 */
export function getStaleInvoiceIds(
  invoices: MeshExcelInvoicePublic[],
  fetchedSignatures: Record<string, string>,
  forceRefresh = false
): string[] {
  if (forceRefresh) {
    return invoices.map((inv) => inv.id);
  }
  const stale: string[] = [];
  for (const inv of invoices) {
    const nextSig = buildInvoiceCacheSignature(inv);
    if (fetchedSignatures[inv.id] !== nextSig) {
      stale.push(inv.id);
    }
  }
  return stale;
}

/**
 * Builds an O(1) lookup map of references by normalized code.
 */
export function buildCatalogMap(references: Reference[]): Map<string, Reference> {
  const map = new Map<string, Reference>();
  for (const ref of references) {
    if (ref?.code) {
      map.set(ref.code.trim().toUpperCase(), ref);
    }
  }
  return map;
}

/**
 * Builds a lean transaction lookup map containing only transactions referenced by
 * private invoice `stockOperationIds` (so unrelated production/delivery transactions
 * do not slow down report calculation).
 */
export function buildRelevantTransactionMap(
  transactions: InventoryTransaction[],
  privateMap: Record<string, MeshExcelInvoicePrivate | null>
): Map<string, InventoryTransaction> {
  const neededIds = new Set<string>();
  for (const priv of Object.values(privateMap)) {
    if (
      priv &&
      (!priv.postedReferences || priv.postedReferences.length === 0) &&
      priv.stockOperationIds &&
      priv.stockOperationIds.length > 0
    ) {
      for (const opId of priv.stockOperationIds) {
        if (opId) neededIds.add(opId);
      }
    }
  }

  const map = new Map<string, InventoryTransaction>();
  if (neededIds.size === 0) return map;

  for (const tx of transactions) {
    if (tx.id && neededIds.has(tx.id)) {
      map.set(tx.id, tx);
      if (map.size === neededIds.size) break;
    }
  }
  return map;
}

/**
 * Single source of truth for computing one invoice's reconciliation report.
 * Shared by both the workspace table/detail view and on-demand PDF generation.
 */
export function computeSingleInvoiceReport(
  pub: MeshExcelInvoicePublic,
  priv: MeshExcelInvoicePrivate | null,
  references: Reference[],
  txById: Map<string, InventoryTransaction>
): ComputedInvoiceReport {
  const latestAttempt = pub.latestVerification || null;
  const hasVerifiedAttempt = Boolean(latestAttempt);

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

  const isRejected = !isStockPosted && pub.status === "rejected";
  const isVerified = !isStockPosted && !needsRecovery && pub.status === "operator_submitted";
  const isPending = !isStockPosted && !needsRecovery && !isRejected && !isVerified;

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

  // Fallback for legacy approved docs where postedReferences was empty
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
    const addedToStock1 = isStockPosted
      ? hasAdjusted
        ? adjustedMap[code]
        : initialAdded
      : 0;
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

  const originalScannedTotalQty = latestAttempt?.totalQuantity ?? comparison.totalVerifiedQty;
  const scannedTotalQty = hasAnyPostScanAdjustment
    ? lines.reduce((sum, l) => sum + l.scannedQty, 0)
    : originalScannedTotalQty;

  const difference = hasVerifiedAttempt ? scannedTotalQty - excelTotalQty : -excelTotalQty;

  let addedToStock1 = 0;
  if (isStockPosted && hasAnyPostScanAdjustment) {
    addedToStock1 = lines.reduce((sum, l) => sum + l.addedToStock1, 0);
  } else if (postedByRef.size > 0) {
    for (const p of postedByRef.values()) {
      addedToStock1 += p.addedQty;
    }
  } else if (isStockPosted) {
    addedToStock1 = priv?.approvedTotalQuantity ?? scannedTotalQty;
  }

  const allLinesMatch = lines.length > 0 && lines.every((l) => l.status === "match");
  const isExactMatch =
    hasVerifiedAttempt && (hasAnyPostScanAdjustment ? allLinesMatch : comparison.isExactMatch);
  const hasDiscrepancy = hasVerifiedAttempt && !isExactMatch;

  const operatorDisplay =
    latestAttempt?.operatorName || pub.approvedBy || "Pending";

  // Precompute single lowercase searchable haystack for fast filtering
  const searchParts: string[] = [
    pub.invoiceNumber || "",
    pub.supplier || "",
    pub.confirmedBy || "",
    pub.approvedBy || "",
    latestAttempt?.operatorName || "",
    pub.originalFilename || ""
  ];
  for (const line of lines) {
    searchParts.push(line.reference, line.description);
  }
  const searchIndex = searchParts.join("\n").toLowerCase();

  return {
    pub,
    priv,
    excelTotalQty,
    excelRefCount: expectedLines.length,
    scannedTotalQty,
    originalScannedTotalQty,
    scannedBoxCount,
    hasVerifiedAttempt,
    difference,
    addedToStock1,
    isStockPosted,
    isVerified,
    isRejected,
    isExactMatch,
    hasDiscrepancy,
    needsRecovery,
    isPending,
    operatorDisplay,
    lines,
    searchIndex
  };
}

/**
 * Computes all invoice reports in one pass with lean transaction indexing.
 */
export function computeAllInvoiceReports(
  invoices: MeshExcelInvoicePublic[],
  privateMap: Record<string, MeshExcelInvoicePrivate | null>,
  references: Reference[],
  transactions: InventoryTransaction[]
): ComputedInvoiceReport[] {
  const txById = buildRelevantTransactionMap(transactions, privateMap);
  return invoices.map((pub) =>
    computeSingleInvoiceReport(pub, privateMap[pub.id] || null, references, txById)
  );
}

/**
 * Computes all 6 filter tab counts in a single O(N) pass (replaces 5 separate .filter() scans).
 */
export function computeTabCounts(reports: ComputedInvoiceReport[]): ReportTabCounts {
  let pending = 0;
  let verified = 0;
  let posted = 0;
  let exactMatch = 0;
  let discrepancy = 0;
  let rejected = 0;
  let recovery = 0;

  for (const rep of reports) {
    if (rep.isPending) pending++;
    if (rep.isVerified) verified++;
    if (rep.isStockPosted) posted++;
    if (rep.isExactMatch) exactMatch++;
    if (rep.hasDiscrepancy) discrepancy++;
    if (rep.isRejected) rejected++;
    if (rep.needsRecovery) recovery++;
  }

  return {
    all: reports.length,
    pending,
    verified,
    posted,
    exactMatch,
    discrepancy,
    rejected,
    recovery
  };
}

/**
 * Fast single-pass filter using precomputed `searchIndex` strings.
 */
export function filterInvoiceReports(
  reports: ComputedInvoiceReport[],
  options: ReportFilterOptions
): ComputedInvoiceReport[] {
  const q = options.searchQuery.trim().toLowerCase();
  const { statusFilter, dateFrom, dateTo } = options;

  if (!q && statusFilter === "ALL" && !dateFrom && !dateTo) {
    return reports;
  }

  const out: ComputedInvoiceReport[] = [];
  for (const rep of reports) {
    if (statusFilter === "PENDING" && !rep.isPending) continue;
    if (statusFilter === "VERIFIED" && !rep.isVerified) continue;
    if (statusFilter === "POSTED" && !rep.isStockPosted) continue;
    if (statusFilter === "EXACT_MATCH" && !rep.isExactMatch) continue;
    if (statusFilter === "DISCREPANCY" && !rep.hasDiscrepancy) continue;
    if (statusFilter === "REJECTED" && !rep.isRejected) continue;
    if (statusFilter === "RECOVERY" && !rep.needsRecovery) continue;

    if (dateFrom && (rep.pub.invoiceDate || "") < dateFrom) continue;
    if (dateTo && (rep.pub.invoiceDate || "") > dateTo) continue;

    if (q && !rep.searchIndex.includes(q)) continue;

    out.push(rep);
  }
  return out;
}

/**
 * Computes executive KPI summary in a single O(N) pass.
 * Keeps `verifiedDiff` strictly scoped to scanned/verified invoices so unscanned pending invoices
 * are NOT misreported as discrepancies, while exposing `pendingExcel` separately for full clarity.
 */
export function computeReportKpis(reports: ComputedInvoiceReport[]): ReportKpis {
  let totalExcel = 0;
  let totalScanned = 0;
  let verifiedCount = 0;
  let verifiedExcel = 0;
  let verifiedDiff = 0;
  let pendingExcel = 0;
  let totalAddedS1 = 0;
  let postedCount = 0;
  let exactMatchCount = 0;
  let discrepancyCount = 0;
  let pendingCount = 0;
  let recoveryCount = 0;
  let rejectedCount = 0;

  for (const rep of reports) {
    totalExcel += rep.excelTotalQty;
    totalScanned += rep.scannedTotalQty;
    totalAddedS1 += rep.addedToStock1;

    if (rep.hasVerifiedAttempt) {
      verifiedCount++;
      verifiedExcel += rep.excelTotalQty;
      verifiedDiff += rep.difference;
    } else if (rep.pub.status !== "rejected") {
      pendingExcel += rep.excelTotalQty;
    }

    if (rep.isStockPosted) postedCount++;
    else if (rep.needsRecovery) recoveryCount++;
    else if (rep.pub.status === "rejected") rejectedCount++;
    else pendingCount++;

    if (rep.isExactMatch) exactMatchCount++;
    if (rep.hasDiscrepancy) discrepancyCount++;
  }

  return {
    totalInvoices: reports.length,
    totalExcel,
    totalScanned,
    verifiedCount,
    verifiedExcel,
    verifiedDiff,
    pendingExcel,
    netDiff: totalScanned - totalExcel,
    totalAddedS1,
    postedCount,
    exactMatchCount,
    discrepancyCount,
    pendingCount,
    recoveryCount,
    rejectedCount
  };
}

/**
 * Slices a filtered report list for responsive pagination on large datasets.
 */
export function paginateReports(
  reports: ComputedInvoiceReport[],
  requestedPage: number,
  pageSize: number
): PaginatedReportsResult {
  const safePageSize = Math.max(1, Math.floor(pageSize));
  const totalItems = reports.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / safePageSize));
  const page = Math.min(Math.max(1, Math.floor(requestedPage)), totalPages);
  const startIndex = (page - 1) * safePageSize;
  const endIndex = Math.min(startIndex + safePageSize, totalItems);
  const items = reports.slice(startIndex, endIndex);

  return {
    items,
    page,
    pageSize: safePageSize,
    totalItems,
    totalPages,
    startIndex,
    endIndex
  };
}

export function escapeCsvCell(val: string | number | null | undefined): string {
  if (val === null || val === undefined) return '""';
  const str = String(val);
  return `"${str.replace(/"/g, '""')}"`;
}

export function buildMasterReportCsvContent(reports: ComputedInvoiceReport[]): string {
  const headers = [
    "Invoice Number",
    "Invoice Date",
    "Supplier",
    "Excel File",
    "Manager Uploaded By",
    "Operator Validated By",
    "Invoice Status",
    "Modified After Scanning",
    "Reference",
    "Description",
    "Manager Excel Qty (PCS)",
    "Original Scanned Qty (PCS)",
    "Final Scanned / Corrected Qty (PCS)",
    "Difference (Scan - Excel)",
    "Added to Stock 1 (PCS)",
    "Stock 1 Before",
    "Stock 1 After",
    "Line Status",
    "Discrepancy / Verification Note"
  ];

  const lines: string[] = [headers.map(escapeCsvCell).join(",")];

  for (const rep of reports) {
    const note =
      rep.priv?.approvalComment ||
      rep.pub.latestVerification?.discrepancyNote ||
      rep.pub.latestVerification?.notes ||
      "";
    const invStatus = rep.isStockPosted
      ? "APPROVED"
      : rep.needsRecovery
      ? "NEEDS RECOVERY"
      : rep.isRejected
      ? "REJECTED"
      : rep.isVerified
      ? "VERIFIED"
      : "PENDING";
    const modifiedFlag = rep.pub.modifiedAfterScanning ? "Modified After Scanning" : "No";

    if (rep.lines.length > 0) {
      for (const line of rep.lines) {
        lines.push(
          [
            rep.pub.invoiceNumber,
            rep.pub.invoiceDate,
            rep.pub.supplier,
            rep.pub.originalFilename,
            rep.pub.confirmedBy,
            rep.operatorDisplay,
            invStatus,
            modifiedFlag,
            line.reference,
            line.description,
            line.excelQty,
            rep.hasVerifiedAttempt ? (line.originalScannedQty ?? line.scannedQty) : "",
            rep.hasVerifiedAttempt ? line.scannedQty : "",
            rep.hasVerifiedAttempt ? line.difference : "",
            line.addedToStock1,
            line.stock1Before ?? "",
            line.stock1After ?? "",
            rep.hasVerifiedAttempt ? line.status.toUpperCase() : "PENDING",
            note
          ]
            .map(escapeCsvCell)
            .join(",")
        );
      }
    } else {
      lines.push(
        [
          rep.pub.invoiceNumber,
          rep.pub.invoiceDate,
          rep.pub.supplier,
          rep.pub.originalFilename,
          rep.pub.confirmedBy,
          rep.operatorDisplay,
          invStatus,
          modifiedFlag,
          "",
          "",
          rep.excelTotalQty,
          rep.hasVerifiedAttempt ? rep.originalScannedTotalQty : "",
          rep.hasVerifiedAttempt ? rep.scannedTotalQty : "",
          rep.hasVerifiedAttempt ? rep.difference : "",
          rep.addedToStock1,
          "",
          "",
          "PENDING",
          note
        ]
          .map(escapeCsvCell)
          .join(",")
      );
    }
  }

  return "\uFEFF" + lines.join("\n");
}

export function buildSingleInvoiceCsvContent(rep: ComputedInvoiceReport): string {
  const headers = [
    "Invoice Number",
    "Invoice Date",
    "Supplier",
    "Reference",
    "Description",
    "Manager Excel Qty (PCS)",
    "Original Scanned Qty (PCS)",
    "Final Scanned / Corrected Qty (PCS)",
    "Scanned Boxes",
    "Difference (Scan - Excel)",
    "Added to Stock 1 (PCS)",
    "Stock 1 Before",
    "Stock 1 After",
    "Line Status",
    "Modified After Scanning"
  ];

  const lines: string[] = [headers.map(escapeCsvCell).join(",")];

  for (const line of rep.lines) {
    lines.push(
      [
        rep.pub.invoiceNumber,
        rep.pub.invoiceDate,
        rep.pub.supplier,
        line.reference,
        line.description,
        line.excelQty,
        rep.hasVerifiedAttempt ? (line.originalScannedQty ?? line.scannedQty) : "",
        rep.hasVerifiedAttempt ? line.scannedQty : "",
        line.boxCount,
        rep.hasVerifiedAttempt ? line.difference : "",
        line.addedToStock1,
        line.stock1Before ?? "",
        line.stock1After ?? "",
        rep.hasVerifiedAttempt ? line.status.toUpperCase() : "PENDING",
        line.modifiedAfterScanning ? "Modified After Scanning" : "No"
      ]
        .map(escapeCsvCell)
        .join(",")
    );
  }

  lines.push(
    [
      rep.pub.invoiceNumber,
      "",
      "TOTAL",
      `${rep.lines.length} REFS`,
      "",
      rep.excelTotalQty,
      rep.hasVerifiedAttempt ? rep.originalScannedTotalQty : "",
      rep.hasVerifiedAttempt ? rep.scannedTotalQty : "",
      rep.scannedBoxCount,
      rep.hasVerifiedAttempt ? rep.difference : "",
      rep.addedToStock1,
      "",
      "",
      rep.isExactMatch ? "EXACT MATCH" : rep.hasDiscrepancy ? "WITH DIFFERENCES" : "PENDING",
      rep.pub.modifiedAfterScanning ? "Modified After Scanning" : "No"
    ]
      .map(escapeCsvCell)
      .join(",")
  );

  return "\uFEFF" + lines.join("\n");
}

export function triggerCsvFileDownload(filename: string, csvContent: string): void {
  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
