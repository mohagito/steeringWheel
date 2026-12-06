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
 * Authoritative material-type predicate for the Meshes module Stock 1/2/3 catalog.
 * Includes both "Mesh" (heating mats) and "Soft" (soft-foam pads such as R001L200A,
 * R000J610A, 34340679A, 34340687B) while strictly excluding Leather, Bezels,
 * Steering Wheels, and Precosido/Plantillas.
 */
export function isMeshOrSoftMaterialType(materialType?: string | null): boolean {
  const mat = (materialType || "").trim().toLowerCase();
  return (
    mat === "mesh" ||
    mat === "soft" ||
    mat === "malla" ||
    mat === "soft-foam" ||
    mat === "soft foam"
  );
}

/**
 * Normalizes a reference code for exact comparison (uppercase, strips all whitespace
 * and invisible Unicode characters such as NBSP or zero-width spaces).
 */
export function normalizeRefCode(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/[\s\u00A0\u200B-\u200D\uFEFF]+/g, "")
    .replace(/^[*;:.,]+|[*;:.,]+$/g, "")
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

function isoToUtcDayNumber(iso: string): number | null {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(ms) ? Math.floor(ms / 86400000) : null;
}

/**
 * Formats a date value into YYYY-MM-DD, handling Date objects, Excel serial numbers,
 * DD/MM/YYYY, MM/DD/YYYY (disambiguated via hintIsoDate when both <= 12), DD-MM-YYYY,
 * DD.MM.YYYY, and YYYY-MM-DD strings without local timezone off-by-one drift.
 */
export function parseFlexibleDateToISO(
  value: unknown,
  options?: { hintIsoDate?: string; preferMdy?: boolean }
): { iso: string; rawDisplay: string } | null {
  if (value === null || value === undefined || value === "") return null;

  if (value instanceof Date && !isNaN(value.getTime())) {
    // Round to nearest second to avoid SheetJS 23:59:59.999Z rounding to previous UTC day
    const rounded = new Date(Math.round(value.getTime() / 1000) * 1000);
    const y = rounded.getUTCFullYear();
    const m = String(rounded.getUTCMonth() + 1).padStart(2, "0");
    const d = String(rounded.getUTCDate()).padStart(2, "0");
    if (y >= 2000 && y <= 2100) {
      return { iso: `${y}-${m}-${d}`, rawDisplay: `${d}/${m}/${y}` };
    }
    return null;
  }

  // Excel serial date number (e.g., 46352 for 2026-11-26) — exact calendar date, zero timezone drift
  if (typeof value === "number" && Number.isFinite(value) && value >= 36526 && value <= 73050) {
    const parsed = XLSX.SSF?.parse_date_code?.(value);
    if (parsed && parsed.y >= 2000 && parsed.y <= 2100) {
      const m = String(parsed.m).padStart(2, "0");
      const d = String(parsed.d).padStart(2, "0");
      return { iso: `${parsed.y}-${m}-${d}`, rawDisplay: `${d}/${m}/${parsed.y}` };
    }
  }

  const str = String(value).trim();
  if (!str) return null;

  // YYYY-MM-DD or YYYY/MM/DD
  const ymdMatch = str.match(/\b(20\d{2})[\/\-\.](\d{1,2})[\/\-\.](\d{1,2})\b/);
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

  // DD/MM/YYYY or MM/DD/YYYY (supports /, -, .)
  const slashMatch = str.match(/\b(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](20\d{2})\b/);
  if (slashMatch) {
    const first = parseInt(slashMatch[1], 10);
    const second = parseInt(slashMatch[2], 10);
    const year = parseInt(slashMatch[3], 10);

    const dmyValid = first >= 1 && first <= 31 && second >= 1 && second <= 12;
    const mdyValid = first >= 1 && first <= 12 && second >= 1 && second <= 31;

    if (dmyValid && !mdyValid) {
      return {
        iso: `${year}-${String(second).padStart(2, "0")}-${String(first).padStart(2, "0")}`,
        rawDisplay: slashMatch[0]
      };
    }
    if (mdyValid && !dmyValid) {
      return {
        iso: `${year}-${String(first).padStart(2, "0")}-${String(second).padStart(2, "0")}`,
        rawDisplay: slashMatch[0]
      };
    }
    if (dmyValid && mdyValid) {
      const dmyIso = `${year}-${String(second).padStart(2, "0")}-${String(first).padStart(2, "0")}`;
      const mdyIso = `${year}-${String(first).padStart(2, "0")}-${String(second).padStart(2, "0")}`;

      if (dmyIso !== mdyIso && options?.hintIsoDate) {
        const hintDay = isoToUtcDayNumber(options.hintIsoDate);
        const dmyDay = isoToUtcDayNumber(dmyIso);
        const mdyDay = isoToUtcDayNumber(mdyIso);
        if (hintDay !== null && dmyDay !== null && mdyDay !== null) {
          const dmyDiff = Math.abs(dmyDay - hintDay);
          const mdyDiff = Math.abs(mdyDay - hintDay);
          if (mdyDiff <= 14 && dmyDiff > 30) {
            return { iso: mdyIso, rawDisplay: slashMatch[0] };
          }
          if (dmyDiff <= 14 && mdyDiff > 30) {
            return { iso: dmyIso, rawDisplay: slashMatch[0] };
          }
        }
      }

      return {
        iso: options?.preferMdy ? mdyIso : dmyIso,
        rawDisplay: slashMatch[0]
      };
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
    // Snap IEEE-754 near-integers produced by Excel formulas (e.g. 304.00000000000006 -> 304)
    const rounded = Math.round(rawValue);
    if (Math.abs(rawValue - rounded) < 1e-6) {
      return { valid: true, isEmpty: false, value: rounded };
    }
    return { valid: false, isEmpty: false, value: null, error: `Non-integer quantity (${rawValue})` };
  }

  const cleaned = String(rawValue)
    .replace(/[\u00A0\u200B-\u200D\uFEFF]/g, " ")
    .replace(/\s*(?:pcs?|un(?:id(?:ades)?)?|uds?|ea)$/i, "")
    .trim();
  if (cleaned === "" || cleaned === "-") {
    return { valid: true, isEmpty: true, value: 0 };
  }

  // Handle European/International formatted integer strings like "1.100", "1,100", "1 100", "304,00", "304.00"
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

  // 1. Authoritative references collection (includes BOTH Mesh and Soft stock references)
  for (const ref of catalogReferences) {
    const code = normalizeRefCode(ref.code || ref.id);
    if (!code) continue;

    if (isMeshOrSoftMaterialType(ref.materialType)) {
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
 * Reads ALL cells from a SheetJS worksheet into a dense 2D array, recomputing the true
 * bounding box across every cell address so legacy `.xls` files with stale/truncated `!ref`
 * ranges can NEVER silently drop bottom rows.
 */
function readWorksheetRowsSafe(sheet: XLSX.WorkSheet): {
  rows: any[][];
  dateCells: Set<string>;
} {
  let maxR = -1;
  let maxC = -1;

  if (sheet["!ref"]) {
    try {
      const refRange = XLSX.utils.decode_range(sheet["!ref"]);
      maxR = Math.max(maxR, refRange.e.r);
      maxC = Math.max(maxC, refRange.e.c);
    } catch {
      // Ignore invalid !ref and rely on explicit cell keys below
    }
  }

  const cellEntries: { r: number; c: number; cell: XLSX.CellObject }[] = [];
  for (const key of Object.keys(sheet)) {
    if (key.startsWith("!")) continue;
    if (!/^[A-Z]{1,3}\d+$/i.test(key)) continue;
    const cell = sheet[key] as XLSX.CellObject | undefined;
    if (!cell) continue;
    const addr = XLSX.utils.decode_cell(key);
    if (addr.r > maxR) maxR = addr.r;
    if (addr.c > maxC) maxC = addr.c;
    cellEntries.push({ r: addr.r, c: addr.c, cell });
  }

  if (maxR < 0 || maxC < 0) {
    return { rows: [], dateCells: new Set<string>() };
  }

  const rows: any[][] = Array.from({ length: maxR + 1 }, () => new Array(maxC + 1).fill(null));
  const dateCells = new Set<string>();

  for (const { r, c, cell } of cellEntries) {
    // CRITICAL: In SheetJS, Excel formula errors (t === "e", e.g. #N/A, #REF!) store a numeric error
    // code in cell.v (e.g. 42 for #N/A). Never leak error codes as fake numeric quantities!
    const rawVal =
      cell.t === "e"
        ? cell.w ?? "#ERROR"
        : cell.v !== undefined && cell.v !== null
          ? cell.v
          : cell.w ?? null;
    rows[r][c] = rawVal;

    const isDateFmt =
      cell.t === "d" ||
      (cell.t === "n" && typeof cell.z === "string" && Boolean(XLSX.SSF?.is_date?.(cell.z))) ||
      (cell.t === "n" &&
        typeof cell.v === "number" &&
        cell.v >= 36526 &&
        cell.v <= 73050 &&
        typeof cell.w === "string" &&
        /\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4}/.test(cell.w));

    if (isDateFmt) {
      dateCells.add(`${r}:${c}`);
    }
  }

  return { rows, dateCells };
}

/**
 * Dynamically detects the table header row and exact column indices for:
 * - Reference ("Referencia" / "Referência")
 * - Description ("Denominação" / "Denominacao")
 * - Quantity ("Quantidade")
 * - Optional Row Date ("Data" / "Date" / "Fecha")
 */
function detectHeaderRowAndColumns(rows: any[][]): {
  headerRowIndex: number;
  referenceCol: number;
  descriptionCol: number;
  quantityCol: number;
  dateCol: number;
  referenceHeader: string;
  descriptionHeader: string;
  quantityHeader: string;
} | null {
  const maxScanRows = Math.min(rows.length, 100);

  const isRefHeader = (h: string) =>
    h === "referencia" ||
    h === "ref" ||
    h === "ref." ||
    h === "reference" ||
    h === "codigo" ||
    h === "cod." ||
    h === "code" ||
    h === "referencia cliente" ||
    h === "ref. cliente" ||
    h === "cod. artigo" ||
    h === "codigo artigo" ||
    h === "cod. material" ||
    h === "artigo" ||
    h === "material" ||
    h === "part number" ||
    h === "p/n";
  const isDescHeader = (h: string) =>
    h === "denominacao" ||
    h === "descricao" ||
    h === "descricao artigo" ||
    h === "description" ||
    h === "designation" ||
    h === "designacao" ||
    h === "articulo" ||
    h === "producto";
  const isQtyHeader = (h: string) =>
    h === "quantidade" ||
    h === "qtde" ||
    h === "qtd" ||
    h === "qtd." ||
    h === "qtd. enviada" ||
    h === "qtd. facturada" ||
    h === "quant" ||
    h === "quant." ||
    h === "qty" ||
    h === "quantity" ||
    h === "cantidad" ||
    h === "quantite" ||
    h === "unidades" ||
    h === "pecas" ||
    h === "pcs";
  const isDateHeader = (h: string) =>
    h === "data" || h === "date" || h === "fecha";

  for (let r = 0; r < maxScanRows; r++) {
    const row = rows[r];
    if (!Array.isArray(row) || row.length === 0) continue;

    let refCol = -1;
    let descCol = -1;
    let qtyCol = -1;
    let dateCol = -1;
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
      } else if (dateCol === -1 && isDateHeader(norm)) {
        dateCol = c;
      }
    }

    if (refCol !== -1 && descCol !== -1 && qtyCol !== -1) {
      return {
        headerRowIndex: r,
        referenceCol: refCol,
        descriptionCol: descCol,
        quantityCol: qtyCol,
        dateCol,
        referenceHeader: refHeader,
        descriptionHeader: descHeader,
        quantityHeader: qtyHeader
      };
    }
  }

  return null;
}

function isHeaderFieldLabelText(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (trimmed.endsWith(":")) return true;
  const norm = normalizeHeaderLabel(trimmed);
  return (
    /^(fatura|factura|proforma|invoice|cod\.?\s*fornecedor|codigo|fornecedor|destino|origem|expedido|data|date|fecha|nif|guia|referencia|denominacao|quantidade|preco|importe)/.test(
      norm
    )
  );
}

function isTemplateRevisionRow(row: any[]): boolean {
  const joined = row.map(normalizeHeaderLabel).filter(Boolean).join(" ");
  return /\b(rev\.?|revisao|revision|modelo|formato|versao|version|mod\.|iso\s*\d|impresso)\b/.test(joined);
}

/**
 * Extracts invoice number, authoritative worksheet invoice date, and supplier from the
 * header rows above the table (with fallback to table `Data` column if needed).
 *
 * Priorities:
 * - Date: (1) Same row as `Factura Proforma` / invoice number -> (2) Explicit `Data:` label
 *   (ignoring template revision rows) -> (3) Table `Data` column -> (4) Bottom-most header date.
 * - Supplier: Explicit `Fornecedor:` / `Transportador:` (ignoring `Cod. Fornecedor` and header
 *   labels such as `Factura Proforma:`) -> fallback `Expedido desde:`.
 */
function extractWorksheetHeaderMetadata(
  rows: any[][],
  headerRowIndex: number,
  options?: {
    hintIsoDate?: string;
    dateCol?: number;
    dateCells?: Set<string>;
  }
): {
  invoiceNumber?: string;
  invoiceDate?: string;
  invoiceDateRaw?: string;
  supplier?: string;
  dispatchOrigin?: string;
} {
  let invoiceNumber: string | undefined;
  let invoiceNumberRow = -1;
  let invoiceNumberCol = -1;
  let labeledDate: { iso: string; rawDisplay: string } | undefined;
  let supplier: string | undefined;
  let dispatchOrigin: string | undefined;

  const limit = Math.min(rows.length, headerRowIndex);
  const dateParseOpts = { hintIsoDate: options?.hintIsoDate };

  const invoiceLabelRegex = /(fatura|factura|proforma|invoice|doc\.?\s*n|n[º°o]\s*doc|numero|guia)/i;
  const dateLabelRegex = /(data|date|fecha|emissao)/i;
  const supplierLabelRegex = /(fornecedor|supplier|transportador|expedidor|transporte|cliente\s*\/\s*fornecedor)/i;
  const supplierCodeLabelRegex = /\b(cod\.?|codigo|code|nif|id)\b/i;
  const dispatchLabelRegex = /(expedido\s*desde|origem\s*expedi)/i;
  const invoiceCodeTokenRegex = /\b([A-Z]{1,3}\d{6,14}[A-Z0-9]*)\b/;

  const parseCellDate = (r: number, c: number, val: unknown) => {
    if (
      typeof val === "number" &&
      options?.dateCells &&
      options.dateCells.size > 0 &&
      !options.dateCells.has(`${r}:${c}`)
    ) {
      return null;
    }
    return parseFlexibleDateToISO(val, dateParseOpts);
  };

  const isCleanSupplierCandidate = (val: unknown): string | null => {
    if (val === null || val === undefined) return null;
    const candidate = String(val).trim();
    if (candidate.length < 2) return null;
    if (isHeaderFieldLabelText(candidate)) return null;
    if (/^\d+$/.test(candidate)) return null; // Never treat numeric supplier code (e.g. 275016) as name
    if (parseFlexibleDateToISO(val, dateParseOpts)) return null;
    return candidate;
  };

  for (let r = 0; r < limit; r++) {
    const row = rows[r];
    if (!Array.isArray(row)) continue;
    const isRevRow = isTemplateRevisionRow(row);

    for (let c = 0; c < row.length; c++) {
      const cell = row[c];
      if (cell === null || cell === undefined || cell === "") continue;
      const str = String(cell).trim();
      const norm = normalizeHeaderLabel(cell);

      // 1. Invoice number via labeled cell or inline value
      if (!invoiceNumber && invoiceLabelRegex.test(norm)) {
        const inlineCode = str.match(invoiceCodeTokenRegex);
        if (inlineCode) {
          invoiceNumber = inlineCode[1].toUpperCase();
          invoiceNumberRow = r;
          invoiceNumberCol = c;
        } else {
          for (let k = c + 1; k <= Math.min(row.length - 1, c + 4); k++) {
            const neighbor = row[k];
            if (neighbor !== null && neighbor !== undefined && String(neighbor).trim()) {
              const candidate = String(neighbor).trim();
              const tokenMatch = candidate.match(invoiceCodeTokenRegex);
              if (tokenMatch) {
                invoiceNumber = tokenMatch[1].toUpperCase();
                invoiceNumberRow = r;
                invoiceNumberCol = k;
                break;
              }
              if (
                /^[A-Z0-9\-\/]{5,24}$/i.test(candidate) &&
                /\d{4,}/.test(candidate) &&
                !parseCellDate(r, k, neighbor)
              ) {
                invoiceNumber = candidate.toUpperCase();
                invoiceNumberRow = r;
                invoiceNumberCol = k;
                break;
              }
            }
          }
        }
      }

      // 2. Date via labeled cell (skip template revision rows)
      if (!labeledDate && !isRevRow && dateLabelRegex.test(norm)) {
        const inlineDate = parseCellDate(r, c, cell);
        if (inlineDate) {
          labeledDate = inlineDate;
        } else {
          for (let k = c + 1; k <= Math.min(row.length - 1, c + 4); k++) {
            const parsed = parseCellDate(r, k, row[k]);
            if (parsed) {
              labeledDate = parsed;
              break;
            }
          }
        }
      }

      // 3. Supplier via labeled cell (ignore `Cod. Fornecedor` and never capture another field label!)
      if (!supplier && supplierLabelRegex.test(norm) && !supplierCodeLabelRegex.test(norm)) {
        const colonIdx = str.indexOf(":");
        if (colonIdx !== -1) {
          const inlineVal = isCleanSupplierCandidate(str.slice(colonIdx + 1));
          if (inlineVal) supplier = inlineVal;
        }
        if (!supplier) {
          for (let k = c + 1; k <= Math.min(row.length - 1, c + 4); k++) {
            const candidate = isCleanSupplierCandidate(row[k]);
            if (candidate) {
              supplier = candidate;
              break;
            }
            // Stop scanning right if we hit another header label (e.g. "Factura Proforma:")
            if (row[k] !== null && row[k] !== undefined && isHeaderFieldLabelText(String(row[k]))) {
              break;
            }
          }
        }
      }

      // 4. Dispatch origin (`Expedido desde: V. NOVA CERVEIRA`) as clean fallback supplier
      if (!dispatchOrigin && dispatchLabelRegex.test(norm)) {
        const colonIdx = str.indexOf(":");
        if (colonIdx !== -1) {
          const inlineVal = isCleanSupplierCandidate(str.slice(colonIdx + 1));
          if (inlineVal) dispatchOrigin = inlineVal;
        }
        if (!dispatchOrigin) {
          for (let k = c + 1; k <= Math.min(row.length - 1, c + 3); k++) {
            const candidate = isCleanSupplierCandidate(row[k]);
            if (candidate) {
              dispatchOrigin = candidate;
              break;
            }
            if (row[k] !== null && row[k] !== undefined && isHeaderFieldLabelText(String(row[k]))) {
              break;
            }
          }
        }
      }
    }
  }

  // Fallback invoice number scan in header area if unlabeled
  if (!invoiceNumber) {
    for (let r = limit - 1; r >= 0; r--) {
      const row = rows[r];
      if (!Array.isArray(row)) continue;
      for (let c = 0; c < row.length; c++) {
        const cell = row[c];
        if (typeof cell !== "string") continue;
        const m = cell.trim().match(invoiceCodeTokenRegex);
        if (m) {
          invoiceNumber = m[1].toUpperCase();
          invoiceNumberRow = r;
          invoiceNumberCol = c;
          break;
        }
      }
      if (invoiceNumber) break;
    }
  }

  // Priority 1 Date: Date sitting on the EXACT same row as `Factura Proforma` / invoiceNumber
  let sameRowDate: { iso: string; rawDisplay: string } | undefined;
  if (invoiceNumberRow >= 0 && Array.isArray(rows[invoiceNumberRow])) {
    const invRow = rows[invoiceNumberRow];
    // Scan right of invoiceNumber first, then left
    for (let c = Math.max(0, invoiceNumberCol + 1); c < invRow.length; c++) {
      const parsed = parseCellDate(invoiceNumberRow, c, invRow[c]);
      if (parsed) {
        sameRowDate = parsed;
        break;
      }
    }
    if (!sameRowDate) {
      for (let c = 0; c < Math.max(0, invoiceNumberCol); c++) {
        const parsed = parseCellDate(invoiceNumberRow, c, invRow[c]);
        if (parsed) {
          sameRowDate = parsed;
          break;
        }
      }
    }
  }

  // Priority 3 Date: Most frequent valid date in the table's `Data` column (if detected)
  let tableColDate: { iso: string; rawDisplay: string } | undefined;
  if (typeof options?.dateCol === "number" && options.dateCol >= 0) {
    const counts = new Map<string, { count: number; parsed: { iso: string; rawDisplay: string } }>();
    const maxDataScan = Math.min(rows.length, headerRowIndex + 300);
    for (let r = headerRowIndex + 1; r < maxDataScan; r++) {
      const row = rows[r];
      if (!Array.isArray(row)) continue;
      const cellVal = row[options.dateCol];
      const parsed = parseCellDate(r, options.dateCol, cellVal);
      if (parsed) {
        const existing = counts.get(parsed.iso);
        if (existing) {
          existing.count++;
        } else {
          counts.set(parsed.iso, { count: 1, parsed });
        }
      }
    }
    let bestCount = 0;
    for (const entry of counts.values()) {
      if (entry.count > bestCount) {
        bestCount = entry.count;
        tableColDate = entry.parsed;
      }
    }
  }

  // Priority 4 Date: Unlabeled date in header block, scanning BOTTOM-TO-TOP (closest to table, skipping revision rows)
  let fallbackHeaderDate: { iso: string; rawDisplay: string } | undefined;
  if (!sameRowDate && !labeledDate && !tableColDate) {
    for (let r = limit - 1; r >= 0; r--) {
      const row = rows[r];
      if (!Array.isArray(row) || isTemplateRevisionRow(row)) continue;
      for (let c = 0; c < row.length; c++) {
        const parsed = parseCellDate(r, c, row[c]);
        if (parsed) {
          fallbackHeaderDate = parsed;
          break;
        }
      }
      if (fallbackHeaderDate) break;
    }
  }

  const chosenDate = sameRowDate || labeledDate || tableColDate || fallbackHeaderDate;

  return {
    invoiceNumber,
    invoiceDate: chosenDate?.iso,
    invoiceDateRaw: chosenDate?.rawDisplay,
    supplier,
    dispatchOrigin
  };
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
  const { rows } = readWorksheetRowsSafe(sheet);

  const detected = new Set<string>();
  let inMalhasSection = false;

  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    if (!Array.isArray(row)) continue;

    const joinedNorm = row.map(normalizeHeaderLabel).filter(Boolean).join(" ");
    if (!joinedNorm) {
      if (inMalhasSection && detected.size > 0) {
        // Blank separator after Malhas/Softs section
        inMalhasSection = false;
      }
      continue;
    }

    if (inMalhasSection && joinedNorm.includes("total")) {
      inMalhasSection = false;
      continue;
    }
    if (
      joinedNorm.includes("malhas aquecimento") ||
      joinedNorm.includes("malhas de aquecimento") ||
      joinedNorm === "malhas" ||
      joinedNorm === "softs" ||
      joinedNorm.startsWith("softs ") ||
      joinedNorm.includes("soft-foam")
    ) {
      inMalhasSection = true;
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
 * Classifies unmistakably non-Mesh automotive proforma components by description
 * (ONLY invoked AFTER exact catalog `meshMap` lookup AND ONLY when the reference
 * is NOT listed in the workbook's `Softs-Malhas` sheet).
 *
 * Strictly avoids hiding any potential Mesh/Soft reference (e.g. HEATING MAT, MALLA,
 * SOFT-FOAM, FOAM PAD, HOD) — those stay in UNKNOWN_OR_AMBIGUOUS for Manager review.
 */
function classifyKnownNonMeshByDescription(description: string): string | null {
  const norm = normalizeHeaderLabel(description);
  if (!norm) return null;

  // 1. Unmistakable Steering Wheel PU Foam Cores / Injected Steering Wheels
  if (
    /\bvol\.?\s*pu\b/.test(norm) ||
    /\bvolante\b/.test(norm) ||
    /\bvol\.?\s+forrado\b/.test(norm) ||
    /\bst\.?\s*wheel\b/.test(norm) ||
    /\bsteering\s+wheel\b/.test(norm) ||
    /\bfoam\s+inject(?:ed)?\b/.test(norm) ||
    /\bfoamed\b/.test(norm) ||
    /\bversion\s+injected\b/.test(norm)
  ) {
    return "Steering Wheel PU Core";
  }

  // 2. Unmistakable Plantilla / Leather Cover Sets (never standalone Mesh/Soft)
  if (
    /\bplantillas?\b/.test(norm) ||
    /\b(?:set|cjto\.?|conj\.?)\s+plant\b/.test(norm) ||
    /\bplant\.?\s*(?:s\/prec|prec)\b/.test(norm) ||
    /\bpanel-unit\b/.test(norm) ||
    /\bprecosid[oa]\b/.test(norm)
  ) {
    return "Plantilla / Leather";
  }

  // 3. Unmistakable Bezels / Trims / Packaging (never standalone Mesh/Soft)
  const looksLikeMeshOrSoft =
    /\b(?:heating\s*mat|heat\s*mat|heating\s*element|heating-hod|malla|malha|soft-foam|foam\s*pad)\b/.test(norm);
  if (
    !looksLikeMeshOrSoft &&
    /\b(?:bezel|embellecedor|bissel|etiqueta|palete?|bolsa|hilo|thread)\b/.test(norm)
  ) {
    return "Bezel / Trim / Packaging";
  }

  return null;
}

/**
 * Checks whether an unknown reference's description resembles a Mesh or Soft item,
 * so the Manager receives a high-visibility warning if a new Mesh/Soft code is missing from catalog.
 */
function looksLikePossibleMeshOrSoftDescription(description: string): boolean {
  const norm = normalizeHeaderLabel(description);
  if (!norm) return false;
  return /\b(?:heating\s*mat|heat\s*mat|heating\s*element|heating-hod|heating\s*material|malla|malha|soft-foam|soft\s+foam|foam\s*pad|hod)\b/.test(
    norm
  );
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
    // Use cellDates: false + cellNF: true so Excel serial date numbers stay timezone-independent
    workbook = XLSX.read(fileBytes, { type: "array", cellDates: false, cellNF: true });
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
  const { rows, dateCells } = readWorksheetRowsSafe(sheet);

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

  // 3. Extract metadata from worksheet header area (above headerRowIndex) & Data column
  const sheetMeta = extractWorksheetHeaderMetadata(rows, headerInfo.headerRowIndex, {
    hintIsoDate: filenameMeta.filenameDate,
    dateCol: headerInfo.dateCol,
    dateCells
  });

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

  const supplier = (
    sheetMeta.supplier ||
    filenameMeta.filenameSupplier ||
    sheetMeta.dispatchOrigin ||
    "UNKNOWN SUPPLIER"
  ).trim();

  // 4. Build authoritative Mesh vs known Non-Mesh catalog maps
  const { meshMap, knownNonMeshMap } = buildAuthoritativeCatalogMaps(
    catalogReferences,
    options?.extraKnownNonMeshCodes
  );

  if (meshMap.size === 0) {
    blockingErrors.push("Authoritative Mesh reference catalog is empty. Cannot classify invoice lines safely.");
  }

  // Pre-scan optional `Softs-Malhas` sheet (read-only) so codes listed there are NEVER dismissed as non-Mesh
  const preSoftsMalhasCrossCheck = runOptionalSoftsMalhasCrossCheck(workbook, meshMap, new Set<string>());
  const softsMalhasCodeSet = new Set<string>(preSoftsMalhasCrossCheck.malhasCodesDetected);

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

    // Invalid quantity (negative, non-numeric, fractional, formula error)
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

    // Exact match against authoritative Mesh/Soft catalog ONLY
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

    // Known non-Mesh reference from authoritative catalog / BOM / Bezels / Leather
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

    // Unmistakable non-Mesh PU Core / Plantilla / Bezel description (ONLY if NOT listed on Softs-Malhas)
    if (!softsMalhasCodeSet.has(normalizedReference)) {
      const descNonMeshCategory = classifyKnownNonMeshByDescription(description);
      if (descNonMeshCategory) {
        knownNonMeshRows.push({
          rowNumber: excelRowNum,
          rawReference,
          normalizedReference,
          description,
          rawQuantity: rawQtyCell,
          quantity: qty,
          classification: "KNOWN_NON_MESH",
          knownNonMeshCategory: descNonMeshCategory
        });
        continue;
      }
    }

    // Completely unknown / ambiguous reference — NEVER silently import or create!
    const inSoftsMalhas = softsMalhasCodeSet.has(normalizedReference);
    const looksLikeMesh = looksLikePossibleMeshOrSoftDescription(description);
    unknownOrAmbiguousRows.push({
      rowNumber: excelRowNum,
      rawReference,
      normalizedReference,
      description,
      rawQuantity: rawQtyCell,
      quantity: qty,
      classification: "UNKNOWN_OR_AMBIGUOUS",
      reason: inSoftsMalhas
        ? `Listed in workbook "${SOFTS_MALHAS_SHEET_NAME}" sheet but missing from app catalog — add it in Manage References if this is a new Mesh/Soft item.`
        : looksLikeMesh
          ? "Description looks like a Mesh/Soft item but code is not in app catalog — verify in Manage References before importing."
          : "Reference not found in authoritative Mesh/Soft catalog or known non-Mesh lists. Requires Manager review."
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

  // 7. Finalize read-only cross-check against `Softs-Malhas` worksheet
  const matchedPositiveSet = new Set(matchedPositiveMeshLines.map((l) => l.reference));
  const softsMalhasCrossCheck: MeshExcelSoftsMalhasCrossCheck = {
    ...preSoftsMalhasCrossCheck,
    codesInPositiveImportNotInSheet:
      preSoftsMalhasCrossCheck.malhasCodesDetected.length > 0
        ? Array.from(matchedPositiveSet).filter((c) => !softsMalhasCodeSet.has(c))
        : []
  };
  if (softsMalhasCrossCheck.sheetFound && softsMalhasCrossCheck.codesInSheetNotInCatalog.length > 0) {
    warnings.push(
      `Cross-check notice ("${SOFTS_MALHAS_SHEET_NAME}"): ${softsMalhasCrossCheck.codesInSheetNotInCatalog.join(", ")} listed in workbook Softs-Malhas sheet but not in app Mesh/Soft catalog.`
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
