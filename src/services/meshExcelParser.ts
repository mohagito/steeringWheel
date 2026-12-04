import * as XLSX from "xlsx";
import {
  Reference,
  MeshExcelParseResult,
  MeshExcelParsedRow,
  MeshExcelExpectedLine,
  MeshExcelDuplicateRefNotice,
  MeshExcelSoftsMalhasCrossCheck
} from "../types";
import {
  STEERING_WHEEL_MESH_MAPPINGS,
  PRECOSIDO_MESH_MAPPINGS,
  NON_MESH_STEERING_WHEEL_REFERENCES
} from "../data/meshBOMMapping";

const TARGET_WORKSHEET_NAME = "Proforma EPP Natur";
const SOFTS_MALHAS_SHEET_NAME = "Softs-Malhas";

// Known Bezel codes (kept read-only as a known non-Mesh classification list — never modifies Bezel module)
const KNOWN_BEZEL_CODES = new Set<string>(["A015E335A", "A024H181B", "A025B907B"]);

/**
 * Strips accents/diacritics, trims, collapses whitespace, and lowercases a string for header matching.
 */
export function normalizeHeaderLabel(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Normalizes a reference code for exact comparison (uppercase, trimmed, no internal linebreaks).
 */
export function normalizeRefCode(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/[\r\n\t]+/g, "")
    .trim()
    .toUpperCase();
}

/**
 * Computes a deterministic SHA-256 hex fingerprint of an ArrayBuffer / Uint8Array.
 * Works in both modern browsers (Web Crypto API) and Node.js test environments.
 */
export async function computeFileFingerprint(data: ArrayBuffer | Uint8Array): Promise<string> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);

  if (typeof globalThis !== "undefined" && globalThis.crypto?.subtle) {
    const hashBuffer = await globalThis.crypto.subtle.digest("SHA-256", bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    return Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }

  // Pure-JS SHA-256 fallback (for non-secure contexts if Web Crypto is unavailable)
  return sha256PureJs(bytes);
}

/**
 * Standard FIPS 180-4 SHA-256 fallback implementation.
 */
function sha256PureJs(message: Uint8Array): string {
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ]);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const bitLen = message.length * 8;
  const paddedLen = Math.ceil((message.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(message);
  padded[message.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((v) => v.toString(16).padStart(8, "0"))
    .join("");
}

/**
 * Formats a date value into YYYY-MM-DD, handling Date objects, Excel serial numbers,
 * DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY, and YYYY-MM-DD strings.
 */
export function parseFlexibleDateToISO(value: unknown): { iso: string; rawDisplay: string } | null {
  if (value === null || value === undefined || value === "") return null;

  if (value instanceof Date && !isNaN(value.getTime())) {
    const y = value.getUTCFullYear();
    const m = String(value.getUTCMonth() + 1).padStart(2, "0");
    const d = String(value.getUTCDate()).padStart(2, "0");
    if (y >= 2000 && y <= 2100) {
      return { iso: `${y}-${m}-${d}`, rawDisplay: `${d}/${m}/${y}` };
    }
    return null;
  }

  // Excel serial date number (e.g., 46352 for 2026-11-26)
  if (typeof value === "number" && value >= 36526 && value <= 73050) {
    const parsed = XLSX.SSF?.parse_date_code?.(value);
    if (parsed && parsed.y >= 2000 && parsed.y <= 2100) {
      const m = String(parsed.m).padStart(2, "0");
      const d = String(parsed.d).padStart(2, "0");
      return { iso: `${parsed.y}-${m}-${d}`, rawDisplay: `${d}/${m}/${parsed.y}` };
    }
  }

  const str = String(value).trim();
  if (!str) return null;

  // DD/MM/YYYY or DD-MM-YYYY or DD.MM.YYYY
  const dmyMatch = str.match(/\b(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](20\d{2})\b/);
  if (dmyMatch) {
    const day = parseInt(dmyMatch[1], 10);
    const month = parseInt(dmyMatch[2], 10);
    const year = parseInt(dmyMatch[3], 10);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const mStr = String(month).padStart(2, "0");
      const dStr = String(day).padStart(2, "0");
      return { iso: `${year}-${mStr}-${dStr}`, rawDisplay: dmyMatch[0] };
    }
  }

  // YYYY-MM-DD or YYYY/MM/DD
  const ymdMatch = str.match(/\b(20\d{2})[\/\-](\d{1,2})[\/\-](\d{1,2})\b/);
  if (ymdMatch) {
    const year = parseInt(ymdMatch[1], 10);
    const month = parseInt(ymdMatch[2], 10);
    const day = parseInt(ymdMatch[3], 10);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const mStr = String(month).padStart(2, "0");
      const dStr = String(day).padStart(2, "0");
      return { iso: `${year}-${mStr}-${dStr}`, rawDisplay: ymdMatch[0] };
    }
  }

  return null;
}

/**
 * Extracts invoice number, date, and supplier hints from the uploaded filename,
 * e.g. "A905220652- 27-11-2026 - JOÃO PIRES.xls".
 */
export function parseFilenameMetadata(filename: string): {
  filenameInvoiceNumber?: string;
  filenameDate?: string;
  filenameDateRaw?: string;
  filenameSupplier?: string;
} {
  const baseName = filename.replace(/\.(xlsx?|xlsm|xlsb)$/i, "").trim();

  // Extract date from filename
  const dateParsed = parseFlexibleDateToISO(baseName);

  // Extract leading invoice code token (e.g. A905220652)
  const invMatch = baseName.match(/^([A-Z]{0,3}\d{6,14}[A-Z0-9]*)\b/i);
  const filenameInvoiceNumber = invMatch ? invMatch[1].trim().toUpperCase() : undefined;

  // Extract supplier after date or last dash segment
  let filenameSupplier: string | undefined;
  if (dateParsed) {
    const idx = baseName.indexOf(dateParsed.rawDisplay);
    if (idx >= 0) {
      const after = baseName
        .slice(idx + dateParsed.rawDisplay.length)
        .replace(/^[\s\-_]+/, "")
        .trim();
      if (after.length >= 2) {
        filenameSupplier = after;
      }
    }
  }
  if (!filenameSupplier) {
    const parts = baseName.split(/\s*-\s*/).map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2) {
      const last = parts[parts.length - 1];
      if (!parseFlexibleDateToISO(last) && last.toUpperCase() !== filenameInvoiceNumber) {
        filenameSupplier = last;
      }
    }
  }

  return {
    filenameInvoiceNumber,
    filenameDate: dateParsed?.iso,
    filenameDateRaw: dateParsed?.rawDisplay,
    filenameSupplier
  };
}

/**
 * Strictly parses a numeric quantity cell.
 * Accepts finite integers >= 0 (and flags negative, non-numeric, or fractional values as invalid).
 */
export function parseQuantityCell(rawValue: unknown): {
  valid: boolean;
  isEmpty: boolean;
  value: number | null;
  error?: string;
} {
  if (rawValue === null || rawValue === undefined || rawValue === "") {
    return { valid: true, isEmpty: true, value: 0 };
  }

  if (typeof rawValue === "boolean") {
    return { valid: false, isEmpty: false, value: null, error: "Boolean value in quantity column" };
  }

  if (typeof rawValue === "number") {
    if (!Number.isFinite(rawValue) || Number.isNaN(rawValue)) {
      return { valid: false, isEmpty: false, value: null, error: "Non-finite quantity" };
    }
    if (rawValue < 0) {
      return { valid: false, isEmpty: false, value: null, error: `Negative quantity (${rawValue})` };
    }
    if (!Number.isInteger(rawValue)) {
      return { valid: false, isEmpty: false, value: null, error: `Non-integer quantity (${rawValue})` };
    }
    return { valid: true, isEmpty: false, value: rawValue };
  }

  const cleaned = String(rawValue)
    .replace(/\u00A0/g, " ")
    .trim();
  if (cleaned === "" || cleaned === "-") {
    return { valid: true, isEmpty: true, value: 0 };
  }

  // Handle European/International formatted integer strings like "1.100" or "1,100" or "110" or "110,00" or "110.00"
  let normalizedNumStr = cleaned.replace(/\s+/g, "");
  if (/^\d{1,3}(\.\d{3})+(,0+)?$/.test(normalizedNumStr)) {
    normalizedNumStr = normalizedNumStr.replace(/\./g, "").replace(/,0+$/, "");
  } else if (/^\d{1,3}(,\d{3})+(\.0+)?$/.test(normalizedNumStr)) {
    normalizedNumStr = normalizedNumStr.replace(/,/g, "").replace(/\.0+$/, "");
  } else if (/^\d+[.,]0+$/.test(normalizedNumStr)) {
    normalizedNumStr = normalizedNumStr.replace(/[.,]0+$/, "");
  }

  if (!/^-?\d+(\.\d+)?$/.test(normalizedNumStr)) {
    return { valid: false, isEmpty: false, value: null, error: `Invalid quantity text "${cleaned}"` };
  }

  const parsed = Number(normalizedNumStr);
  if (!Number.isFinite(parsed) || Number.isNaN(parsed)) {
    return { valid: false, isEmpty: false, value: null, error: `Unparseable quantity "${cleaned}"` };
  }
  if (parsed < 0) {
    return { valid: false, isEmpty: false, value: null, error: `Negative quantity (${parsed})` };
  }
  if (!Number.isInteger(parsed)) {
    return { valid: false, isEmpty: false, value: null, error: `Non-integer quantity (${cleaned})` };
  }

  return { valid: true, isEmpty: false, value: parsed };
}

/**
 * Builds the authoritative Mesh lookup map and known Non-Mesh lookup map
 * strictly from the application's master data (NEVER heuristics or description keywords).
 */
export function buildAuthoritativeCatalogMaps(
  catalogReferences: Reference[],
  extraKnownNonMeshCodes?: Record<string, string>
): {
  meshMap: Map<string, Reference>;
  knownNonMeshMap: Map<string, string>;
} {
  const meshMap = new Map<string, Reference>();
  const knownNonMeshMap = new Map<string, string>();

  // 1. Authoritative references collection
  for (const ref of catalogReferences) {
    const code = normalizeRefCode(ref.code || ref.id);
    if (!code) continue;

    const matType = (ref.materialType || "").trim().toLowerCase();
    if (matType === "mesh") {
      meshMap.set(code, ref);
    } else {
      knownNonMeshMap.set(code, ref.materialType ? `Catalog (${ref.materialType})` : "Catalog (Non-Mesh)");
    }

    // Also register associatedLeather codes as known non-Mesh (unless they are themselves Mesh)
    if (ref.associatedLeather) {
      const leatherCodes = ref.associatedLeather
        .split(/[,;\/]+/)
        .map((c) => normalizeRefCode(c))
        .filter(Boolean);
      for (const lc of leatherCodes) {
        if (!knownNonMeshMap.has(lc)) {
          knownNonMeshMap.set(lc, "Associated Leather / Trim");
        }
      }
    }
  }

  // 2. Known Bezel codes
  for (const code of KNOWN_BEZEL_CODES) {
    if (!meshMap.has(code)) {
      knownNonMeshMap.set(code, "Bezel");
    }
  }

  // 3. Known Steering Wheels & Precosido from BOM mapping
  for (const sw of STEERING_WHEEL_MESH_MAPPINGS) {
    const code = normalizeRefCode(sw.steeringWheelRef);
    if (code && !meshMap.has(code)) {
      knownNonMeshMap.set(code, "Steering Wheel");
    }
  }
  for (const code of NON_MESH_STEERING_WHEEL_REFERENCES) {
    const norm = normalizeRefCode(code);
    if (norm && !meshMap.has(norm)) {
      knownNonMeshMap.set(norm, "Steering Wheel (Non-Mesh)");
    }
  }
  for (const prec of PRECOSIDO_MESH_MAPPINGS) {
    const code = normalizeRefCode(prec.plantillaRef);
    if (code && !meshMap.has(code)) {
      knownNonMeshMap.set(code, "Precosido / Plantilla");
    }
  }

  // 4. Optional additional known non-Mesh codes (e.g., live bezel_references if supplied)
  if (extraKnownNonMeshCodes) {
    for (const [rawCode, category] of Object.entries(extraKnownNonMeshCodes)) {
      const code = normalizeRefCode(rawCode);
      if (code && !meshMap.has(code)) {
        knownNonMeshMap.set(code, category);
      }
    }
  }

  // Authoritative Mesh always takes priority over non-Mesh map
  for (const meshCode of meshMap.keys()) {
    knownNonMeshMap.delete(meshCode);
  }

  return { meshMap, knownNonMeshMap };
}

/**
 * Dynamically detects the table header row and exact column indices for:
 * - Reference ("Referencia" / "Referência")
 * - Description ("Denominação" / "Denominacao")
 * - Quantity ("Quantidade")
 */
function detectHeaderRowAndColumns(rows: any[][]): {
  headerRowIndex: number;
  referenceCol: number;
  descriptionCol: number;
  quantityCol: number;
  referenceHeader: string;
  descriptionHeader: string;
  quantityHeader: string;
} | null {
  const maxScanRows = Math.min(rows.length, 60);

  const isRefHeader = (h: string) =>
    h === "referencia" || h === "ref" || h === "ref." || h === "reference" || h === "codigo" || h === "code";
  const isDescHeader = (h: string) =>
    h === "denominacao" || h === "descricao" || h === "description" || h === "designation" || h === "designacao";
  const isQtyHeader = (h: string) =>
    h === "quantidade" || h === "qtd" || h === "qtd." || h === "qty" || h === "quantity" || h === "cantidad" || h === "quantite";

  for (let r = 0; r < maxScanRows; r++) {
    const row = rows[r];
    if (!Array.isArray(row) || row.length === 0) continue;

    let refCol = -1;
    let descCol = -1;
    let qtyCol = -1;
    let refHeader = "";
    let descHeader = "";
    let qtyHeader = "";

    for (let c = 0; c < row.length; c++) {
      const norm = normalizeHeaderLabel(row[c]);
      if (!norm) continue;

      // Exact primary Portuguese/Spanish headers take precedence
      if (norm === "referencia" || (refCol === -1 && isRefHeader(norm))) {
        refCol = c;
        refHeader = String(row[c]).trim();
      } else if (norm === "denominacao" || (descCol === -1 && isDescHeader(norm))) {
        descCol = c;
        descHeader = String(row[c]).trim();
      } else if (norm === "quantidade" || (qtyCol === -1 && isQtyHeader(norm))) {
        qtyCol = c;
        qtyHeader = String(row[c]).trim();
      }
    }

    if (refCol !== -1 && descCol !== -1 && qtyCol !== -1) {
      return {
        headerRowIndex: r,
        referenceCol: refCol,
        descriptionCol: descCol,
        quantityCol: qtyCol,
        referenceHeader: refHeader,
        descriptionHeader: descHeader,
        quantityHeader: qtyHeader
      };
    }
  }

  return null;
}

/**
 * Extracts invoice number, worksheet invoice date, and supplier from the header rows above the table.
 */
function extractWorksheetHeaderMetadata(
  rows: any[][],
  headerRowIndex: number
): {
  invoiceNumber?: string;
  invoiceDate?: string;
  invoiceDateRaw?: string;
  supplier?: string;
} {
  let invoiceNumber: string | undefined;
  let invoiceDate: string | undefined;
  let invoiceDateRaw: string | undefined;
  let supplier: string | undefined;

  const limit = Math.min(rows.length, headerRowIndex);

  const invoiceLabelRegex = /(fatura|factura|proforma|invoice|doc\.?\s*n|n[º°o]\s*doc|numero|guia)/i;
  const dateLabelRegex = /(data|date|fecha|emissao|emissão)/i;
  const supplierLabelRegex = /(fornecedor|supplier|transportador|expedidor|transporte|cliente\s*\/\s*fornecedor)/i;
  const invoiceCodeTokenRegex = /\b([A-Z]{1,3}\d{6,14}[A-Z0-9]*)\b/;

  for (let r = 0; r < limit; r++) {
    const row = rows[r];
    if (!Array.isArray(row)) continue;

    for (let c = 0; c < row.length; c++) {
      const cell = row[c];
      if (cell === null || cell === undefined || cell === "") continue;
      const str = String(cell).trim();
      const norm = normalizeHeaderLabel(cell);

      // 1. Invoice number via labeled cell or inline value
      if (!invoiceNumber) {
        if (invoiceLabelRegex.test(norm)) {
          // Check inline after colon/label
          const inlineCode = str.match(invoiceCodeTokenRegex);
          if (inlineCode) {
            invoiceNumber = inlineCode[1].toUpperCase();
          } else {
            // Look right across next 4 cells on same row
            for (let k = c + 1; k <= Math.min(row.length - 1, c + 4); k++) {
              const neighbor = row[k];
              if (neighbor !== null && neighbor !== undefined && String(neighbor).trim()) {
                const candidate = String(neighbor).trim();
                const tokenMatch = candidate.match(invoiceCodeTokenRegex);
                if (tokenMatch) {
                  invoiceNumber = tokenMatch[1].toUpperCase();
                  break;
                }
                if (/^[A-Z0-9\-\/]{5,24}$/i.test(candidate) && /\d{4,}/.test(candidate) && !parseFlexibleDateToISO(candidate)) {
                  invoiceNumber = candidate.toUpperCase();
                  break;
                }
              }
            }
          }
        }
      }

      // 2. Date via labeled cell
      if (!invoiceDate && dateLabelRegex.test(norm)) {
        const inlineDate = parseFlexibleDateToISO(cell);
        if (inlineDate) {
          invoiceDate = inlineDate.iso;
          invoiceDateRaw = inlineDate.rawDisplay;
        } else {
          for (let k = c + 1; k <= Math.min(row.length - 1, c + 4); k++) {
            const parsed = parseFlexibleDateToISO(row[k]);
            if (parsed) {
              invoiceDate = parsed.iso;
              invoiceDateRaw = parsed.rawDisplay;
              break;
            }
          }
        }
      }

      // 3. Supplier via labeled cell
      if (!supplier && supplierLabelRegex.test(norm)) {
        const colonIdx = str.indexOf(":");
        if (colonIdx !== -1 && str.slice(colonIdx + 1).trim().length >= 2) {
          supplier = str.slice(colonIdx + 1).trim();
        } else {
          for (let k = c + 1; k <= Math.min(row.length - 1, c + 4); k++) {
            const neighbor = row[k];
            if (neighbor !== null && neighbor !== undefined && String(neighbor).trim().length >= 2) {
              supplier = String(neighbor).trim();
              break;
            }
          }
        }
      }
    }
  }

  // Fallback pass inside header block (above table): find first unambiguous invoice code & date cell if unlabeled
  for (let r = 0; r < limit; r++) {
    const row = rows[r];
    if (!Array.isArray(row)) continue;
    for (let c = 0; c < row.length; c++) {
      const cell = row[c];
      if (cell === null || cell === undefined || cell === "") continue;

      if (!invoiceDate) {
        const parsed = parseFlexibleDateToISO(cell);
        if (parsed) {
          invoiceDate = parsed.iso;
          invoiceDateRaw = parsed.rawDisplay;
        }
      }
      if (!invoiceNumber && typeof cell === "string") {
        const m = cell.trim().match(invoiceCodeTokenRegex);
        if (m) {
          invoiceNumber = m[1].toUpperCase();
        }
      }
    }
  }

  return { invoiceNumber, invoiceDate, invoiceDateRaw, supplier };
}

/**
 * Optional read-only diagnostic cross-check against `Softs-Malhas` sheet if present.
 * NEVER used as the permanent classification source of truth!
 */
function runOptionalSoftsMalhasCrossCheck(
  workbook: XLSX.WorkBook,
  meshMap: Map<string, Reference>,
  matchedPositiveRefs: Set<string>
): MeshExcelSoftsMalhasCrossCheck {
  const sheetKey = workbook.SheetNames.find(
    (name) => name.trim().toLowerCase() === SOFTS_MALHAS_SHEET_NAME.toLowerCase()
  );
  if (!sheetKey) {
    return {
      sheetFound: false,
      malhasCodesDetected: [],
      codesInSheetNotInCatalog: [],
      codesInPositiveImportNotInSheet: []
    };
  }

  const sheet = workbook.Sheets[sheetKey];
  const rows = XLSX.utils.sheet_to_json<any[]>(sheet, { header: 1, raw: true, defval: null });

  const detected = new Set<string>();
  let inMalhasSection = false;

  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    if (!Array.isArray(row)) continue;

    const joinedNorm = row.map(normalizeHeaderLabel).filter(Boolean).join(" ");
    if (!joinedNorm) {
      if (inMalhasSection && detected.size > 0) {
        // Blank separator after Malhas section
        inMalhasSection = false;
      }
      continue;
    }

    if (joinedNorm.includes("malhas aquecimento")) {
      inMalhasSection = true;
      continue;
    }
    if (inMalhasSection && (joinedNorm.includes("softs") || joinedNorm.includes("total"))) {
      inMalhasSection = false;
      continue;
    }

    if (inMalhasSection) {
      for (const cell of row) {
        if (typeof cell !== "string" && typeof cell !== "number") continue;
        const token = normalizeRefCode(cell);
        const digitCount = (token.match(/\d/g) || []).length;
        if (/^[A-Z0-9]{7,12}$/.test(token) && digitCount >= 4) {
          detected.add(token);
          break;
        }
      }
    }
  }

  const malhasCodesDetected = Array.from(detected);
  const codesInSheetNotInCatalog = malhasCodesDetected.filter((c) => !meshMap.has(c));
  const codesInPositiveImportNotInSheet =
    malhasCodesDetected.length > 0
      ? Array.from(matchedPositiveRefs).filter((c) => !detected.has(c))
      : [];

  return {
    sheetFound: true,
    malhasCodesDetected,
    codesInSheetNotInCatalog,
    codesInPositiveImportNotInSheet
  };
}

/**
 * Checks whether a row is a footer/summary/non-data line (e.g., TOTAL, SUBTOTAL, etc.)
 * rather than an invoice product row.
 */
function isFooterOrSummaryRow(rawRef: string, desc: string): boolean {
  const normRef = normalizeHeaderLabel(rawRef);
  const normDesc = normalizeHeaderLabel(desc);

  if (
    !normRef &&
    (normDesc.startsWith("total") ||
      normDesc.startsWith("subtotal") ||
      normDesc.startsWith("observa") ||
      normDesc.startsWith("pagina") ||
      normDesc.startsWith("transport") ||
      normDesc.startsWith("peso"))
  ) {
    return true;
  }
  if (
    normRef === "total" ||
    normRef === "totais" ||
    normRef === "subtotal" ||
    normRef.startsWith("total ")
  ) {
    return true;
  }
  return false;
}

/**
 * Main safe Excel parser for EPP NATUR Mesh incoming invoices (.xls and .xlsx).
 * - Strictly requires the `Proforma EPP Natur` worksheet.
 * - Dynamically detects the header row via column headers (`Referencia`, `Denominação`, `Quantidade`).
 * - Classifies rows strictly by exact reference match against the authoritative Mesh catalog.
 * - Never modifies stock, never creates references, never silently ignores malformed data.
 */
export async function parseMeshExcelInvoice(
  input: {
    buffer: ArrayBuffer | Uint8Array;
    filename: string;
    fileSize?: number;
  },
  catalogReferences: Reference[],
  options?: {
    extraKnownNonMeshCodes?: Record<string, string>;
  }
): Promise<MeshExcelParseResult> {
  const blockingErrors: string[] = [];
  const warnings: string[] = [];

  const fileBytes = input.buffer instanceof Uint8Array ? input.buffer : new Uint8Array(input.buffer);
  const fileSize = input.fileSize ?? fileBytes.byteLength;
  const fileFingerprint = await computeFileFingerprint(fileBytes);
  const filenameMeta = parseFilenameMetadata(input.filename);

  const emptyFailure = (errors: string[], availableSheets: string[] = []): MeshExcelParseResult => ({
    valid: false,
    blockingErrors: errors,
    warnings,
    originalFilename: input.filename,
    fileSize,
    fileFingerprint,
    worksheetName: "",
    availableSheets,
    headerRowNumber: null,
    detectedColumns: { referenceCol: null, descriptionCol: null, quantityCol: null },
    invoiceNumber: filenameMeta.filenameInvoiceNumber || "",
    filenameInvoiceNumber: filenameMeta.filenameInvoiceNumber,
    invoiceDate: "",
    filenameDate: filenameMeta.filenameDate,
    supplier: filenameMeta.filenameSupplier || "",
    totalInvoiceLinesScanned: 0,
    matchedPositiveMeshLines: [],
    matchedZeroMeshLines: [],
    knownNonMeshRows: [],
    unknownOrAmbiguousRows: [],
    invalidRows: [],
    duplicateMeshRefNotices: [],
    totalPositiveMeshRefs: 0,
    totalPositiveMeshQuantity: 0
  });

  if (fileBytes.byteLength === 0) {
    return emptyFailure(["Uploaded file is empty."]);
  }

  let workbook: XLSX.WorkBook;
  try {
    workbook = XLSX.read(fileBytes, { type: "array", cellDates: true });
  } catch (err: any) {
    return emptyFailure([
      `Failed to read Excel workbook (${input.filename}). Ensure the file is a valid .xls or .xlsx file. Details: ${err?.message || err}`
    ]);
  }

  const availableSheets = workbook.SheetNames || [];
  if (availableSheets.length === 0) {
    return emptyFailure(["Workbook contains no worksheets."]);
  }

  // 1. Locate exact target worksheet: `Proforma EPP Natur`
  let matchedSheetName: string | undefined = availableSheets.find((s) => s === TARGET_WORKSHEET_NAME);
  if (!matchedSheetName) {
    const looseMatch = availableSheets.find(
      (s) => s.trim().toLowerCase() === TARGET_WORKSHEET_NAME.toLowerCase()
    );
    if (looseMatch) {
      matchedSheetName = looseMatch;
      warnings.push(
        `Worksheet name "${looseMatch}" matched "${TARGET_WORKSHEET_NAME}" with whitespace/casing difference.`
      );
    }
  }

  if (!matchedSheetName) {
    return emptyFailure(
      [
        `Required worksheet "${TARGET_WORKSHEET_NAME}" was not found. Available worksheets: ${availableSheets.join(", ")}. Import stopped to prevent reading the wrong sheet.`
      ],
      availableSheets
    );
  }

  const sheet = workbook.Sheets[matchedSheetName];
  const rows = XLSX.utils.sheet_to_json<any[]>(sheet, { header: 1, raw: true, defval: null });

  if (!rows || rows.length === 0) {
    return emptyFailure([`Worksheet "${matchedSheetName}" is empty.`], availableSheets);
  }

  // 2. Dynamically detect header row and required columns
  const headerInfo = detectHeaderRowAndColumns(rows);
  if (!headerInfo) {
    return emptyFailure(
      [
        `Could not locate required column headers ("Referencia", "Denominação", "Quantidade") in worksheet "${matchedSheetName}". Import aborted.`
      ],
      availableSheets
    );
  }

  const headerRowNumber = headerInfo.headerRowIndex + 1; // 1-indexed Excel row

  // 3. Extract metadata from worksheet header area (above headerRowIndex)
  const sheetMeta = extractWorksheetHeaderMetadata(rows, headerInfo.headerRowIndex);

  const invoiceNumber = sheetMeta.invoiceNumber || filenameMeta.filenameInvoiceNumber || "";
  if (!sheetMeta.invoiceNumber && filenameMeta.filenameInvoiceNumber) {
    warnings.push(
      `Invoice number was not explicitly found inside "${matchedSheetName}" header cells; defaulted to filename token "${filenameMeta.filenameInvoiceNumber}". Please verify before confirming.`
    );
  } else if (!invoiceNumber) {
    blockingErrors.push("Invoice number could not be detected from the worksheet or filename.");
  }

  let invoiceNumberDiscrepancyWarning: string | undefined;
  if (
    sheetMeta.invoiceNumber &&
    filenameMeta.filenameInvoiceNumber &&
    sheetMeta.invoiceNumber !== filenameMeta.filenameInvoiceNumber
  ) {
    invoiceNumberDiscrepancyWarning = `Filename invoice number (${filenameMeta.filenameInvoiceNumber}) differs from worksheet invoice number (${sheetMeta.invoiceNumber}). Using worksheet value "${sheetMeta.invoiceNumber}".`;
    warnings.push(invoiceNumberDiscrepancyWarning);
  }

  // Authoritative date rule: MUST use worksheet date, NEVER silently pick filename date
  let invoiceDate = sheetMeta.invoiceDate || "";
  let dateDiscrepancyWarning: string | undefined;

  if (!sheetMeta.invoiceDate) {
    blockingErrors.push(
      `Invoice date could not be detected inside worksheet "${matchedSheetName}". The system will not silently substitute the filename date.`
    );
  } else if (filenameMeta.filenameDate && filenameMeta.filenameDate !== sheetMeta.invoiceDate) {
    dateDiscrepancyWarning = `Date discrepancy detected: filename shows ${filenameMeta.filenameDateRaw || filenameMeta.filenameDate} (${filenameMeta.filenameDate}), while worksheet "${matchedSheetName}" shows ${sheetMeta.invoiceDateRaw || sheetMeta.invoiceDate} (${sheetMeta.invoiceDate}). Authoritative worksheet date (${sheetMeta.invoiceDate}) is used.`;
    warnings.push(dateDiscrepancyWarning);
  }

  const supplier = (sheetMeta.supplier || filenameMeta.filenameSupplier || "UNKNOWN SUPPLIER").trim();

  // 4. Build authoritative Mesh vs known Non-Mesh catalog maps
  const { meshMap, knownNonMeshMap } = buildAuthoritativeCatalogMaps(
    catalogReferences,
    options?.extraKnownNonMeshCodes
  );

  if (meshMap.size === 0) {
    blockingErrors.push("Authoritative Mesh reference catalog is empty. Cannot classify invoice lines safely.");
  }

  // 5. Parse all data rows below detected header row
  const matchedZeroMeshLines: MeshExcelParsedRow[] = [];
  const knownNonMeshRows: MeshExcelParsedRow[] = [];
  const unknownOrAmbiguousRows: MeshExcelParsedRow[] = [];
  const invalidRows: MeshExcelParsedRow[] = [];
  const positiveMeshOccurrences = new Map<
    string,
    {
      reference: string;
      description: string;
      catalogDescription?: string;
      customer?: string;
      rows: { rowNumber: number; quantity: number }[];
    }
  >();

  let totalInvoiceLinesScanned = 0;

  for (let r = headerInfo.headerRowIndex + 1; r < rows.length; r++) {
    const row = rows[r];
    if (!Array.isArray(row)) continue;

    const rawRefCell = row[headerInfo.referenceCol];
    const rawDescCell = row[headerInfo.descriptionCol];
    const rawQtyCell = row[headerInfo.quantityCol];

    const rawReference = rawRefCell !== null && rawRefCell !== undefined ? String(rawRefCell).trim() : "";
    const description = rawDescCell !== null && rawDescCell !== undefined ? String(rawDescCell).trim() : "";
    const qtyEmpty = rawQtyCell === null || rawQtyCell === undefined || String(rawQtyCell).trim() === "";

    // Skip completely empty rows
    if (!rawReference && !description && qtyEmpty) {
      continue;
    }

    // Skip explicit footer/summary rows (e.g. TOTAL)
    if (isFooterOrSummaryRow(rawReference, description)) {
      continue;
    }

    const excelRowNum = r + 1;
    totalInvoiceLinesScanned++;

    const normalizedReference = normalizeRefCode(rawReference);
    const qtyParsed = parseQuantityCell(rawQtyCell);

    // Malformed / missing reference on a row that has description or quantity
    if (!normalizedReference || normalizedReference.length < 3) {
      invalidRows.push({
        rowNumber: excelRowNum,
        rawReference,
        normalizedReference,
        description,
        rawQuantity: rawQtyCell,
        quantity: qtyParsed.valid ? qtyParsed.value : null,
        classification: "INVALID_ROW",
        reason: !normalizedReference
          ? "Missing reference code on non-empty invoice line"
          : `Malformed reference code "${rawReference}"`
      });
      continue;
    }

    // Invalid quantity (negative, non-numeric, fractional)
    if (!qtyParsed.valid) {
      invalidRows.push({
        rowNumber: excelRowNum,
        rawReference,
        normalizedReference,
        description,
        rawQuantity: rawQtyCell,
        quantity: null,
        classification: "INVALID_ROW",
        reason: qtyParsed.error || "Invalid quantity value"
      });
      continue;
    }

    const qty = qtyParsed.value ?? 0;

    // Exact match against authoritative Mesh catalog ONLY
    const meshCatalogEntry = meshMap.get(normalizedReference);
    if (meshCatalogEntry) {
      if (qty > 0) {
        const existing = positiveMeshOccurrences.get(normalizedReference);
        if (existing) {
          existing.rows.push({ rowNumber: excelRowNum, quantity: qty });
        } else {
          positiveMeshOccurrences.set(normalizedReference, {
            reference: meshCatalogEntry.code.trim().toUpperCase(),
            description: description || meshCatalogEntry.description || "",
            catalogDescription: meshCatalogEntry.description,
            customer: meshCatalogEntry.customer,
            rows: [{ rowNumber: excelRowNum, quantity: qty }]
          });
        }
      } else {
        matchedZeroMeshLines.push({
          rowNumber: excelRowNum,
          rawReference,
          normalizedReference,
          description: description || meshCatalogEntry.description || "",
          rawQuantity: rawQtyCell,
          quantity: 0,
          classification: "MATCHED_MESH_ZERO",
          catalogDescription: meshCatalogEntry.description,
          catalogCustomer: meshCatalogEntry.customer
        });
      }
      continue;
    }

    // Known non-Mesh reference (Soft, Bezel, Steering Wheel, Precosido, Associated Leather)
    const knownNonMeshCategory = knownNonMeshMap.get(normalizedReference);
    if (knownNonMeshCategory) {
      knownNonMeshRows.push({
        rowNumber: excelRowNum,
        rawReference,
        normalizedReference,
        description,
        rawQuantity: rawQtyCell,
        quantity: qty,
        classification: "KNOWN_NON_MESH",
        knownNonMeshCategory
      });
      continue;
    }

    // Completely unknown / ambiguous reference — NEVER silently import or create!
    unknownOrAmbiguousRows.push({
      rowNumber: excelRowNum,
      rawReference,
      normalizedReference,
      description,
      rawQuantity: rawQtyCell,
      quantity: qty,
      classification: "UNKNOWN_OR_AMBIGUOUS",
      reason: "Reference not found in authoritative Mesh catalog or known non-Mesh lists. Requires Manager review."
    });
  }

  // 6. Aggregate matched positive Mesh lines and detect duplicate references within same invoice
  const matchedPositiveMeshLines: MeshExcelExpectedLine[] = [];
  const duplicateMeshRefNotices: MeshExcelDuplicateRefNotice[] = [];

  for (const entry of positiveMeshOccurrences.values()) {
    const totalQty = entry.rows.reduce((sum, item) => sum + item.quantity, 0);
    matchedPositiveMeshLines.push({
      reference: entry.reference,
      description: entry.description,
      catalogDescription: entry.catalogDescription,
      customer: entry.customer,
      quantity: totalQty,
      sourceRows: entry.rows.map((item) => item.rowNumber),
      occurrenceCount: entry.rows.length
    });

    if (entry.rows.length > 1) {
      duplicateMeshRefNotices.push({
        reference: entry.reference,
        rows: entry.rows,
        totalQuantity: totalQty
      });
      warnings.push(
        `Duplicate Mesh reference ${entry.reference} appeared ${entry.rows.length} times (rows ${entry.rows.map((x) => x.rowNumber).join(", ")}) — aggregated to ${totalQty} PCS.`
      );
    }
  }

  // Sort deterministically by reference code
  matchedPositiveMeshLines.sort((a, b) => a.reference.localeCompare(b.reference));

  const totalPositiveMeshRefs = matchedPositiveMeshLines.length;
  const totalPositiveMeshQuantity = matchedPositiveMeshLines.reduce((sum, line) => sum + line.quantity, 0);

  if (invalidRows.length > 0) {
    warnings.push(
      `${invalidRows.length} row(s) had invalid references or quantities and were excluded for Manager review.`
    );
  }
  const unknownPositiveCount = unknownOrAmbiguousRows.filter((r) => (r.quantity || 0) > 0).length;
  if (unknownPositiveCount > 0) {
    warnings.push(
      `${unknownPositiveCount} unknown/ambiguous reference(s) with positive quantity require Manager review (not imported).`
    );
  }

  // 7. Optional read-only cross-check against `Softs-Malhas` worksheet
  const softsMalhasCrossCheck = runOptionalSoftsMalhasCrossCheck(
    workbook,
    meshMap,
    new Set(matchedPositiveMeshLines.map((l) => l.reference))
  );
  if (softsMalhasCrossCheck.sheetFound && softsMalhasCrossCheck.codesInSheetNotInCatalog.length > 0) {
    warnings.push(
      `Cross-check notice ("${SOFTS_MALHAS_SHEET_NAME}"): ${softsMalhasCrossCheck.codesInSheetNotInCatalog.join(", ")} listed under Malhas Aquecimento in workbook but not in app Mesh catalog.`
    );
  }

  return {
    valid: blockingErrors.length === 0,
    blockingErrors,
    warnings,
    originalFilename: input.filename,
    fileSize,
    fileFingerprint,
    worksheetName: matchedSheetName,
    availableSheets,
    headerRowNumber,
    detectedColumns: {
      referenceCol: headerInfo.referenceCol,
      descriptionCol: headerInfo.descriptionCol,
      quantityCol: headerInfo.quantityCol,
      referenceHeader: headerInfo.referenceHeader,
      descriptionHeader: headerInfo.descriptionHeader,
      quantityHeader: headerInfo.quantityHeader
    },
    invoiceNumber,
    filenameInvoiceNumber: filenameMeta.filenameInvoiceNumber,
    invoiceDate,
    invoiceDateRaw: sheetMeta.invoiceDateRaw,
    filenameDate: filenameMeta.filenameDate,
    dateDiscrepancyWarning,
    invoiceNumberDiscrepancyWarning,
    supplier,
    totalInvoiceLinesScanned,
    matchedPositiveMeshLines,
    matchedZeroMeshLines,
    knownNonMeshRows,
    unknownOrAmbiguousRows,
    invalidRows,
    duplicateMeshRefNotices,
    totalPositiveMeshRefs,
    totalPositiveMeshQuantity,
    softsMalhasCrossCheck
  };
}
