import { jsPDF } from "jspdf";
import autoTable from "jspdf-autotable";
import {
  MeshExcelInvoicePublic,
  MeshExcelInvoicePrivate,
  MeshExcelComparisonRow
} from "../types";
import { formatSystemDateTime, getMoroccoTodayDateString } from "../utils/timeUtils";

export const EPP_NATUR_LOGO_PATH = "/assets/aistudio/EPP_NATUR_LOGO_ef7b83ec.webp";

export interface PdfReportLineRow {
  reference: string;
  description: string;
  excelQty: number;
  scannedQty: number;
  originalScannedQty?: number;
  difference: number;
  addedToStock1: number;
  stock1Before: number | null;
  stock1After: number | null;
  boxCount: number;
  status: MeshExcelComparisonRow["status"];
  modifiedAfterScanning?: boolean;
}

export interface PdfInvoiceReportData {
  pub: MeshExcelInvoicePublic;
  priv: MeshExcelInvoicePrivate | null;
  excelTotalQty: number;
  excelRefCount: number;
  scannedTotalQty: number;
  originalScannedTotalQty?: number;
  scannedBoxCount: number;
  difference: number;
  addedToStock1: number;
  isStockPosted: boolean;
  isExactMatch: boolean;
  hasDiscrepancy: boolean;
  needsRecovery: boolean;
  lines: PdfReportLineRow[];
}

export interface LoadedLogoImage {
  dataUrl: string;
  width: number;
  height: number;
}

let cachedLogoPromise: Promise<LoadedLogoImage | null> | null = null;

/**
 * Loads the EPP NATUR logo asset and converts it to a high-res PNG data URL via Canvas
 * so jsPDF embeds it crisply across all browsers without WebP compatibility issues.
 */
export function loadEppNaturLogoPng(): Promise<LoadedLogoImage | null> {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return Promise.resolve(null);
  }
  if (cachedLogoPromise) return cachedLogoPromise;

  cachedLogoPromise = new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        const w = img.naturalWidth || img.width || 400;
        const h = img.naturalHeight || img.height || 170;
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.clearRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        resolve({
          dataUrl: canvas.toDataURL("image/png"),
          width: w,
          height: h
        });
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => {
      cachedLogoPromise = null;
      resolve(null);
    };
    img.src = EPP_NATUR_LOGO_PATH;
  });

  return cachedLogoPromise;
}

function pdfSafeText(input: string | number | null | undefined): string {
  if (input === null || input === undefined) return "-";
  return String(input)
    .replace(/[\u2013\u2014\u2212]/g, "-")
    .replace(/\u2192/g, "->")
    .replace(/\u2022/g, "|")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[^\x20-\xFF]/g, "");
}

function formatNum(n: number): string {
  return Number(n || 0).toLocaleString("en-US");
}

function formatDiff(n: number): string {
  if (n > 0) return `+${formatNum(n)}`;
  return formatNum(n);
}

function getLineStatusText(status: MeshExcelComparisonRow["status"]): string {
  switch (status) {
    case "match":
      return "EXACT MATCH";
    case "insufficient":
      return "SHORTAGE";
    case "excess":
      return "EXCESS";
    case "unexpected":
      return "UNEXPECTED";
    case "missing":
    default:
      return "NOT SCANNED";
  }
}

/**
 * Generates a clean, simple, organized A4 PDF report for a single Mesh Excel invoice
 * featuring the EPP NATUR logo.
 */
export function buildMeshVerificationInvoicePdf(
  report: PdfInvoiceReportData,
  logoImage?: LoadedLogoImage | null
): jsPDF {
  const { pub, priv } = report;
  const latestAttempt = pub.latestVerification || null;
  const discrepancyNote =
    priv?.approvalComment || latestAttempt?.discrepancyNote || latestAttempt?.notes || "";

  const doc = new jsPDF({
    orientation: "portrait",
    unit: "mm",
    format: "a4",
    compress: true
  });

  const pageWidth = doc.internal.pageSize.getWidth(); // 210mm
  const pageHeight = doc.internal.pageSize.getHeight(); // 297mm
  const marginX = 14;
  const contentWidth = pageWidth - marginX * 2; // 182mm

  // Simple, clean palette
  const NAVY: [number, number, number] = [15, 23, 42];
  const ORANGE_BRAND: [number, number, number] = [234, 118, 0];
  const SLATE_700: [number, number, number] = [51, 65, 85];
  const SLATE_500: [number, number, number] = [100, 116, 139];
  const SLATE_200: [number, number, number] = [226, 232, 240];
  const SLATE_50: [number, number, number] = [248, 250, 252];
  const BLUE_800: [number, number, number] = [30, 64, 175];
  const BLUE_50: [number, number, number] = [239, 246, 255];
  const INDIGO_800: [number, number, number] = [55, 48, 163];
  const INDIGO_50: [number, number, number] = [238, 242, 255];
  const EMERALD_800: [number, number, number] = [6, 95, 70];
  const EMERALD_50: [number, number, number] = [236, 253, 245];
  const ROSE_700: [number, number, number] = [190, 18, 60];
  const ROSE_50: [number, number, number] = [255, 241, 242];
  const AMBER_800: [number, number, number] = [146, 64, 14];
  const AMBER_50: [number, number, number] = [255, 251, 235];
  const PURPLE_800: [number, number, number] = [107, 33, 168];

  // =========================================================================
  // 1. SIMPLE WHITE HEADER WITH EPP NATUR LOGO
  // =========================================================================
  // Subtle top brand accent stripe
  doc.setFillColor(...ORANGE_BRAND);
  doc.rect(0, 0, pageWidth, 2.2, "F");

  const headerTopY = 8;

  // Left: EPP NATUR Logo ONLY (no redundant report title banner text)
  if (logoImage && logoImage.dataUrl) {
    const maxLogoW = 38;
    const maxLogoH = 16;
    const ratio = logoImage.width / Math.max(1, logoImage.height);
    let drawW = maxLogoW;
    let drawH = drawW / ratio;
    if (drawH > maxLogoH) {
      drawH = maxLogoH;
      drawW = drawH * ratio;
    }
    doc.addImage(logoImage.dataUrl, "PNG", marginX, headerTopY + 0.5, drawW, drawH);
  }

  // Right: Invoice Number, Status Badge, Date/Supplier Metadata
  let badgeText = "PENDING";
  let badgeFill: [number, number, number] = [100, 116, 139];
  if (report.isStockPosted) {
    badgeText = "APPROVED";
    badgeFill = [5, 150, 105];
  } else if (report.needsRecovery) {
    badgeText = "NEEDS RECOVERY";
    badgeFill = [225, 29, 72];
  } else if (pub.status === "rejected") {
    badgeText = "REJECTED";
    badgeFill = [190, 18, 60];
  } else if (pub.status === "operator_submitted") {
    badgeText = "VERIFIED";
    badgeFill = [37, 99, 235];
  }

  const badgeW = 34;
  const badgeH = 6.2;
  const badgeX = pageWidth - marginX - badgeW;
  const badgeY = headerTopY + 1;
  doc.setFillColor(...badgeFill);
  doc.roundedRect(badgeX, badgeY, badgeW, badgeH, 1.5, 1.5, "F");
  doc.setTextColor(255, 255, 255);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(7);
  doc.text(badgeText, badgeX + badgeW / 2, badgeY + 4.2, { align: "center" });

  // "Modified After Scanning" badge right under/beside status badge if Manager edited after scanning
  if (pub.modifiedAfterScanning) {
    const modW = 38;
    const modH = 5.4;
    const modX = pageWidth - marginX - modW;
    const modY = badgeY + badgeH + 1.5;
    doc.setFillColor(...AMBER_50);
    doc.setDrawColor(217, 119, 6);
    doc.setLineWidth(0.3);
    doc.roundedRect(modX, modY, modW, modH, 1.2, 1.2, "FD");
    doc.setTextColor(...AMBER_800);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(6.2);
    doc.text("MODIFIED AFTER SCANNING", modX + modW / 2, modY + 3.7, { align: "center" });
  }

  // Invoice Title aligned right of logo (or left-aligned beside logo)
  doc.setTextColor(...NAVY);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(14.5);
  doc.text(`INVOICE ${pdfSafeText(pub.invoiceNumber)}`, marginX + 44, headerTopY + 6.2);

  // Clean supplier & date subtitle
  doc.setTextColor(...SLATE_500);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(8);
  const subMeta = [
    `Supplier: ${pdfSafeText(pub.supplier || "-")}`,
    `Date: ${pdfSafeText(pub.invoiceDate || "-")}`
  ].join("   |   ");
  doc.text(subMeta, marginX + 44, headerTopY + 11.8);

  if (pub.originalFilename) {
    doc.setFontSize(7.3);
    const fileText = `File: ${pdfSafeText(pub.originalFilename)}`;
    doc.text(doc.splitTextToSize(fileText, contentWidth - 82)[0] || fileText, marginX + 44, headerTopY + 16.2);
  }

  // Generated Timestamp (top right under badge(s))
  const nowIso = new Date().toISOString();
  doc.setTextColor(...SLATE_500);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(7);
  doc.text(
    pdfSafeText(formatSystemDateTime(nowIso)),
    pageWidth - marginX,
    pub.modifiedAfterScanning ? headerTopY + 17.5 : headerTopY + 12.2,
    { align: "right" }
  );

  // Clean separator line under header
  let y = 29;
  doc.setDrawColor(...SLATE_200);
  doc.setLineWidth(0.4);
  doc.line(marginX, y, pageWidth - marginX, y);
  y += 5;

  // =========================================================================
  // 2. SIMPLIFIED 2-COLUMN STATUS STRIP (OPERATOR & STOCK 1)
  // =========================================================================
  const metaH = 17;
  doc.setFillColor(...SLATE_50);
  doc.setDrawColor(...SLATE_200);
  doc.setLineWidth(0.3);
  doc.roundedRect(marginX, y, contentWidth, metaH, 2, 2, "FD");

  const metaCols = [
    {
      label: "OPERATOR SCANNED & VALIDATED",
      value: pdfSafeText(pub.approvedBy || latestAttempt?.operatorName || "Awaiting Operator"),
      sub: latestAttempt?.submittedAt
        ? pdfSafeText(formatSystemDateTime(latestAttempt.submittedAt))
        : "Not validated yet"
    },
    {
      label: "STOCK 1 POSTING STATUS",
      value: report.isStockPosted
        ? `CONFIRMED (+${formatNum(report.addedToStock1)} PCS)`
        : "0 PCS POSTED YET",
      sub: pub.stockPostedAt
        ? pdfSafeText(formatSystemDateTime(pub.stockPostedAt))
        : "Stock 2 & Stock 3 untouched"
    }
  ];

  const colW = contentWidth / 2;
  metaCols.forEach((col, i) => {
    const cx = marginX + i * colW;
    if (i > 0) {
      doc.setDrawColor(...SLATE_200);
      doc.line(cx, y + 3, cx, y + metaH - 3);
    }
    doc.setFont("helvetica", "bold");
    doc.setFontSize(6.5);
    doc.setTextColor(...SLATE_500);
    doc.text(col.label, cx + 4, y + 5.2);

    doc.setFont("helvetica", "bold");
    doc.setFontSize(8.8);
    doc.setTextColor(...NAVY);
    doc.text(doc.splitTextToSize(col.value, colW - 8)[0] || col.value, cx + 4, y + 10.4);

    doc.setFont("helvetica", "normal");
    doc.setFontSize(7.2);
    doc.setTextColor(...SLATE_500);
    doc.text(doc.splitTextToSize(col.sub, colW - 8)[0] || col.sub, cx + 4, y + 14.8);
  });

  y += metaH + 5;

  // =========================================================================
  // 3. FOUR SUMMARY KPI CARDS
  // =========================================================================
  const cardGap = 3.5;
  const cardW = (contentWidth - cardGap * 3) / 4;
  const cardH = 21;

  const hasScan = Boolean(latestAttempt);
  const diffIsZero = hasScan && report.difference === 0;
  const diffBg = !hasScan
    ? SLATE_50
    : diffIsZero
    ? EMERALD_50
    : report.difference < 0
    ? ROSE_50
    : AMBER_50;
  const diffBorder: [number, number, number] = !hasScan
    ? SLATE_200
    : diffIsZero
    ? [167, 243, 208]
    : report.difference < 0
    ? [254, 205, 211]
    : [253, 230, 138];
  const diffText = !hasScan
    ? SLATE_500
    : diffIsZero
    ? EMERALD_800
    : report.difference < 0
    ? ROSE_700
    : AMBER_800;

  const cards = [
    {
      title: "1. MANAGER EXCEL",
      value: `${formatNum(report.excelTotalQty)} PCS`,
      sub: `${report.excelRefCount} Mesh reference(s)`,
      bg: BLUE_50,
      border: [191, 219, 254] as [number, number, number],
      titleColor: BLUE_800,
      valColor: NAVY
    },
    {
      title: "2. OPERATOR SCANNED",
      value: hasScan ? `${formatNum(report.scannedTotalQty)} PCS` : "Pending",
      sub: !hasScan
        ? "Awaiting operator"
        : pub.modifiedAfterScanning &&
          typeof report.originalScannedTotalQty === "number" &&
          report.originalScannedTotalQty !== report.scannedTotalQty
        ? `Orig scan: ${formatNum(report.originalScannedTotalQty)} PCS`
        : `${report.scannedBoxCount} box scan(s)`,
      bg: INDIGO_50,
      border: [199, 210, 254] as [number, number, number],
      titleColor: INDIGO_800,
      valColor: hasScan ? NAVY : SLATE_500
    },
    {
      title: "3. DIFFERENCE (SCAN - EXCEL)",
      value: hasScan ? `${formatDiff(report.difference)} PCS` : "Pending",
      sub: !hasScan
        ? "Pending scan"
        : report.difference === 0
        ? "Exact match"
        : report.difference < 0
        ? "Shortage vs Excel"
        : "Excess vs Excel",
      bg: diffBg,
      border: diffBorder,
      titleColor: SLATE_700,
      valColor: diffText
    },
    {
      title: "4. ADDED TO STOCK 1",
      value: `+${formatNum(report.addedToStock1)} PCS`,
      sub: report.isStockPosted ? "Actual scanned qty" : "Pending validation",
      bg: EMERALD_50,
      border: [110, 231, 183] as [number, number, number],
      titleColor: EMERALD_800,
      valColor: EMERALD_800
    }
  ];

  cards.forEach((c, i) => {
    const x = marginX + i * (cardW + cardGap);
    doc.setFillColor(...c.bg);
    doc.setDrawColor(...c.border);
    doc.setLineWidth(0.3);
    doc.roundedRect(x, y, cardW, cardH, 2, 2, "FD");

    doc.setFont("helvetica", "bold");
    doc.setFontSize(6.2);
    doc.setTextColor(...c.titleColor);
    doc.text(c.title, x + 3.2, y + 5.5);

    doc.setFont("helvetica", "bold");
    doc.setFontSize(12);
    doc.setTextColor(...c.valColor);
    doc.text(c.value, x + 3.2, y + 13);

    doc.setFont("helvetica", "normal");
    doc.setFontSize(6.8);
    doc.setTextColor(...SLATE_500);
    doc.text(c.sub, x + 3.2, y + 18);
  });

  y += cardH + 5;

  // =========================================================================
  // 4. OPERATOR DISCREPANCY NOTE (IF PRESENT)
  // =========================================================================
  if (discrepancyNote.trim()) {
    const noteLines = doc.splitTextToSize(pdfSafeText(discrepancyNote.trim()), contentWidth - 8);
    const boxH = Math.max(12.5, 7.5 + noteLines.length * 4);
    doc.setFillColor(...AMBER_50);
    doc.setDrawColor(251, 191, 36);
    doc.setLineWidth(0.3);
    doc.roundedRect(marginX, y, contentWidth, boxH, 2, 2, "FD");

    doc.setFont("helvetica", "bold");
    doc.setFontSize(6.6);
    doc.setTextColor(...AMBER_800);
    doc.text("OPERATOR NOTE", marginX + 4, y + 4.8);

    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    doc.setTextColor(69, 26, 3);
    doc.text(noteLines, marginX + 4, y + 9.4);

    y += boxH + 5;
  }

  // =========================================================================
  // 5. REFERENCE-BY-REFERENCE RECONCILIATION TABLE
  // =========================================================================
  doc.setFont("helvetica", "bold");
  doc.setFontSize(9);
  doc.setTextColor(...NAVY);
  doc.text(`REFERENCE RECONCILIATION (${report.lines.length} LINES)`, marginX, y + 2.8);
  y += 5;

  const tableBody = report.lines.map((line, idx) => [
    String(idx + 1),
    pdfSafeText(line.reference),
    pdfSafeText(line.description || "-"),
    formatNum(line.excelQty),
    !hasScan
      ? "-"
      : line.modifiedAfterScanning && typeof line.originalScannedQty === "number"
      ? `${formatNum(line.scannedQty)}\n(Orig: ${formatNum(line.originalScannedQty)})`
      : line.boxCount > 0
      ? `${formatNum(line.scannedQty)} (${line.boxCount}b)`
      : formatNum(line.scannedQty),
    hasScan ? formatDiff(line.difference) : "Pending",
    line.addedToStock1 > 0 ? `+${formatNum(line.addedToStock1)}` : "0",
    line.stock1Before !== null && line.stock1After !== null
      ? `${formatNum(line.stock1Before)} -> ${formatNum(line.stock1After)}`
      : "-",
    !hasScan
      ? "PENDING"
      : line.modifiedAfterScanning
      ? `${getLineStatusText(line.status)}\n(Modified)`
      : getLineStatusText(line.status)
  ]);

  autoTable(doc, {
    startY: y,
    margin: { left: marginX, right: marginX, bottom: 18 },
    head: [
      [
        "#",
        "Reference",
        "Description",
        "Excel",
        "Scanned",
        "Diff",
        "Added S1",
        "Stock 1 Audit",
        "Status"
      ]
    ],
    body: tableBody,
    foot: [
      [
        "",
        `TOTAL (${report.lines.length} REFS)`,
        "",
        formatNum(report.excelTotalQty),
        hasScan ? formatNum(report.scannedTotalQty) : "-",
        hasScan ? formatDiff(report.difference) : "Pending",
        `+${formatNum(report.addedToStock1)}`,
        "",
        report.isExactMatch ? "MATCH" : report.hasDiscrepancy ? "DIFF" : "PENDING"
      ]
    ],
    theme: "grid",
    styles: {
      font: "helvetica",
      fontSize: 7.5,
      cellPadding: { top: 2.3, right: 2.2, bottom: 2.3, left: 2.2 },
      lineColor: SLATE_200,
      lineWidth: 0.2,
      textColor: NAVY,
      overflow: "linebreak"
    },
    headStyles: {
      fillColor: NAVY,
      textColor: [255, 255, 255],
      fontStyle: "bold",
      fontSize: 7.2,
      halign: "left"
    },
    footStyles: {
      fillColor: NAVY,
      textColor: [255, 255, 255],
      fontStyle: "bold",
      fontSize: 7.5
    },
    alternateRowStyles: {
      fillColor: SLATE_50
    },
    columnStyles: {
      0: { cellWidth: 7, halign: "center", textColor: SLATE_500 },
      1: { cellWidth: 24, fontStyle: "bold" },
      2: { cellWidth: 38, textColor: SLATE_700 },
      3: { cellWidth: 16, halign: "right", fontStyle: "bold", textColor: BLUE_800 },
      4: { cellWidth: 20, halign: "right", fontStyle: "bold", textColor: INDIGO_800 },
      5: { cellWidth: 16, halign: "right", fontStyle: "bold" },
      6: { cellWidth: 18, halign: "right", fontStyle: "bold", textColor: EMERALD_800 },
      7: { cellWidth: 23, halign: "right", fontSize: 7, textColor: SLATE_700 },
      8: { cellWidth: 20, halign: "center", fontStyle: "bold", fontSize: 6.7 }
    },
    didParseCell: (data) => {
      if (data.section === "head" || data.section === "foot") {
        if ([3, 4, 5, 6, 7].includes(data.column.index)) {
          data.cell.styles.halign = "right";
        } else if (data.column.index === 8) {
          data.cell.styles.halign = "center";
        }
      }
      if (data.section === "body") {
        const line = report.lines[data.row.index];
        if (!line) return;
        if (data.column.index === 5) {
          data.cell.styles.textColor =
            line.difference === 0 ? EMERALD_800 : line.difference < 0 ? ROSE_700 : AMBER_800;
        }
        if (data.column.index === 8) {
          if (line.status === "match") {
            data.cell.styles.fillColor = EMERALD_50;
            data.cell.styles.textColor = EMERALD_800;
          } else if (line.status === "insufficient") {
            data.cell.styles.fillColor = AMBER_50;
            data.cell.styles.textColor = AMBER_800;
          } else if (line.status === "excess") {
            data.cell.styles.fillColor = [250, 245, 255];
            data.cell.styles.textColor = PURPLE_800;
          } else if (line.status === "unexpected") {
            data.cell.styles.fillColor = BLUE_50;
            data.cell.styles.textColor = BLUE_800;
          } else {
            data.cell.styles.fillColor = ROSE_50;
            data.cell.styles.textColor = ROSE_700;
          }
        }
      }
    }
  });

  // =========================================================================
  // 5B. POST-SCAN CORRECTION HISTORY (IF MODIFIED AFTER SCANNING)
  // =========================================================================
  if (pub.postScanAdjustments && pub.postScanAdjustments.length > 0) {
    const lastTableY = ((doc as any).lastAutoTable?.finalY ?? y) + 7;
    const startY = lastTableY > pageHeight - 40 ? (doc.addPage(), 18) : lastTableY;

    doc.setFont("helvetica", "bold");
    doc.setFontSize(8.5);
    doc.setTextColor(...AMBER_800);
    doc.text(
      `MODIFIED AFTER SCANNING - CORRECTION HISTORY (${pub.postScanAdjustments.length})`,
      marginX,
      startY
    );

    const adjBody = pub.postScanAdjustments.map((adj) => [
      pdfSafeText(adj.reference),
      typeof adj.originalScannedQty === "number" ? formatNum(adj.originalScannedQty) : "-",
      `${formatNum(adj.oldQty)} -> ${formatNum(adj.newQty)}`,
      formatDiff(adj.delta),
      adj.transactionId === "PENDING_APPROVAL"
        ? "Pending Approval"
        : `${formatNum(adj.stock1Before)} -> ${formatNum(adj.stock1After)}`,
      `${pdfSafeText(adj.modifiedBy)}\n${pdfSafeText(formatSystemDateTime(adj.modifiedAt))}`,
      pdfSafeText(adj.reason),
      pdfSafeText(adj.transactionId || "-")
    ]);

    autoTable(doc, {
      startY: startY + 2.5,
      margin: { left: marginX, right: marginX, bottom: 18 },
      head: [
        [
          "Ref",
          "Orig Scan",
          "Old -> New",
          "Delta",
          "Stock 1 Audit",
          "Manager / Date",
          "Reason",
          "Movement Ref"
        ]
      ],
      body: adjBody,
      theme: "grid",
      styles: {
        font: "helvetica",
        fontSize: 6.8,
        cellPadding: { top: 2, right: 1.8, bottom: 2, left: 1.8 },
        lineColor: SLATE_200,
        lineWidth: 0.2,
        textColor: NAVY,
        overflow: "linebreak"
      },
      headStyles: {
        fillColor: AMBER_800,
        textColor: [255, 255, 255],
        fontStyle: "bold",
        fontSize: 6.6
      },
      columnStyles: {
        0: { cellWidth: 20, fontStyle: "bold" },
        1: { cellWidth: 14, halign: "right" },
        2: { cellWidth: 20, halign: "right", fontStyle: "bold" },
        3: { cellWidth: 13, halign: "right", fontStyle: "bold" },
        4: { cellWidth: 24, halign: "right" },
        5: { cellWidth: 28 },
        6: { cellWidth: 38 },
        7: { cellWidth: 25, fontSize: 6.2, textColor: SLATE_500 }
      }
    });
  }

  // =========================================================================
  // 6. SIMPLE PAGE FOOTERS ON EVERY PAGE
  // =========================================================================
  const totalPages = doc.getNumberOfPages();
  for (let p = 1; p <= totalPages; p++) {
    doc.setPage(p);
    doc.setDrawColor(...SLATE_200);
    doc.setLineWidth(0.25);
    doc.line(marginX, pageHeight - 12, pageWidth - marginX, pageHeight - 12);

    doc.setFont("helvetica", "normal");
    doc.setFontSize(7);
    doc.setTextColor(...SLATE_500);
    doc.text(`Invoice ${pdfSafeText(pub.invoiceNumber)}`, marginX, pageHeight - 7.8);
    doc.text(`Page ${p} of ${totalPages}`, pageWidth - marginX, pageHeight - 7.8, {
      align: "right"
    });
  }

  return doc;
}

export async function downloadMeshVerificationInvoicePdf(
  report: PdfInvoiceReportData
): Promise<string> {
  const logoImage = await loadEppNaturLogoPng();
  const doc = buildMeshVerificationInvoicePdf(report, logoImage);
  const safeInv = (report.pub.invoiceNumber || "Invoice").replace(/[^a-zA-Z0-9_-]+/g, "_");
  const filename = `EPP_NATUR_Verification_Report_${safeInv}_${getMoroccoTodayDateString()}.pdf`;
  doc.save(filename);
  return filename;
}
