export type UserRole = "operator" | "supervisor" | "admin";

export interface PublicAuthProfile {
  id: string;
  username: string;
  fullName: string;
  role: UserRole;
}

export interface User {
  id: string;
  username: string;
  fullName: string;
  role: UserRole;
  pin?: string;
}

export interface Box {
  id: string; // Matches barcode
  barcode: string;
  reference: string;
  expectedQty: number; // Barcode label quantity
  actualQty?: number;  // Real manually counted quantity
  location: string;
  createdAt: string | any;
  updatedAt: string | any;
  materialType?: "Mesh" | "Leather" | "Soft";
  invoiceNumber?: string;
  palletQuality?: string;
  destinationStock?: "Stock 1" | "Stock 2" | "Stock 3";
}

export interface Adjustment {
  id: string;
  barcode: string;
  reference: string;
  expectedQty: number;
  actualQty: number; // Real Counted Quantity
  difference: number;
  operatorName: string;
  timestamp: string | any;
  comment?: string;
  status: "pending" | "approved" | "rejected" | "edited" | "deleted";
  validatedBy?: string;
  validatedAt?: string | any;
  materialType?: "Mesh" | "Soft" | "Leather";
  stockBefore?: number;
  stockAdded?: number;
  stockAfter?: number;
  invoiceNumber?: string;
  palletQuality?: string;
  changeHistory?: Array<{ action: string; oldQty: number; newQty: number; modifiedBy: string; timestamp: number | string | any; reason: string }>;
}

export interface Delivery {
  id: string;
  invoiceNumber: string;
  reference: string;
  quantity: number;
  operatorName: string;
  timestamp: string | any;
  customer: string;
  deliveryType?: "PRECOSIDO" | "STEERING WHEELS" | "Villanova" | "Mini Project" | "Normal Delivery";
  notes?: string;
  status?: "completed" | "edited" | "deleted";
  changeHistory?: Array<{ action: string; oldQty: number; newQty: number; modifiedBy: string; timestamp: number | string | any; reason: string }>;
}

export interface Production {
  id: string;
  batchId?: string;
  date: string; // "YYYY-MM-DD" e.g., "2026-07-09"
  reference: string;
  quantity: number;
  operatorName: string;
  timestamp: string | any;
  notes?: string;
  status?: "completed" | "edited" | "deleted";
  changeHistory?: Array<{ action: string; oldQty: number; newQty: number; modifiedBy: string; timestamp: number | string | any; reason: string }>;
}

export interface Reference {
  id: string; // Matches reference code
  code: string;
  description: string;
  materialType: "Mesh" | "Soft" | string;
  associatedLeather?: string;
  customer?: string;
  active?: boolean; // Default true if undefined
  createdAt?: string | any;
  createdBy?: string;
  updatedAt?: string | any;
  updatedBy?: string;
  currentStock: number; // Total combined across stocks
  stock1: number; // STOCK 1 - Warehouse Stock (Raw Materials)
  stock2: number; // STOCK 2 - Production Stock (WIP Total)
  stock2Normal?: number; // STOCK 2 - Normal WIP Stock
  stock2Disassembly?: number; // STOCK 2 - Disassembly Stock (recovered from S3)
  stock3: number; // STOCK 3 - Finished Goods Stock
  lastUpdate: string | any;
}

export interface DisassemblyEntry {
  id: string;
  batchId?: string;
  date: string; // YYYY-MM-DD
  reference: string;
  quantity: number;
  description?: string;
  operatorName: string;
  timestamp: string | any;
  notes?: string;
  status?: "completed" | "edited" | "deleted";
  changeHistory?: Array<{ action: string; oldQty: number; newQty: number; modifiedBy: string; timestamp: any; reason: string }>;
}

export interface ScrapEntry {
  id: string;
  operationId?: string;
  operationType?: string; // "SCRAP / NOK"
  date: string; // YYYY-MM-DD or week code e.g. "W40"
  week?: string; // Explicit week code e.g. "W40"
  reference: string;
  quantity: number;
  condition?: string; // Optional (legacy traceability e.g. "CON COLA" / "SIN COLA")
  cola?: "CON_COLA" | "SIN_COLA";
  colaStatus?: "CON_COLA" | "SIN_COLA";
  invoiceNumber?: string; // Scrap delivery invoice for traceability
  notes?: string;
  supervisorName: string;
  operator?: string;
  operatorName?: string;
  timestamp: string | any;
  serverTimestamp?: any;
  sourceStock?: "Stock 1" | "Stock 2" | "Stock 3";
  stockDeductedFrom: "Stock 1" | "Stock 2" | "Stock 3";
  stock2Subtype?: "normal" | "disassembly";
  stockBefore: number;
  stockAfter: number;
  status?: "completed" | "edited" | "deleted" | "reversed";
  changeHistory?: Array<{ action: string; oldQty: number; newQty: number; modifiedBy: string; timestamp: number | string | any; reason: string }>;
}

export interface InventoryTransaction {
  id: string;
  barcode?: string;
  reference: string;
  movementType: "STOCK 1 IN" | "STOCK 1 OUT" | "TRANSFER S1->S2" | "STOCK 2 IN" | "STOCK 2 OUT" | "STOCK 2 OUT / STOCK 3 IN" | "STOCK 3 IN" | "STOCK 3 OUT" | "TRANSFER" | "DELIVERY" | "SCRAP (CON COLA)" | "SCRAP (SIN COLA)" | "RETURN S2->S1" | "RETURN S3->S1" | "RETURN S3->UNWRAPPED S2" | "INCOMPLETA" | string;
  stock: "Stock 1" | "Stock 2" | "Stock 3" | "Stock 1 -> Stock 2" | "Stock 2 -> Stock 3" | "Stock 2 -> Stock 1" | "Stock 3 -> Unwrapped S2" | string;
  quantity: number;
  operatorName: string;
  timestamp: string | any;
  notes?: string;
  invoiceNumber?: string;
  cola?: "CON_COLA" | "SIN_COLA";
  colaStatus?: "CON_COLA" | "SIN_COLA";
  expectedQty?: number;
  actualQty?: number;
  difference?: number;
  previousQuantity?: number;
  physicalQuantity?: number;
  operationType?: string;
  serverTimestamp?: any;
  palletQuality?: string;
  deliveryType?: "PRECOSIDO" | "STEERING WHEELS" | "Villanova" | "Mini Project" | "Normal Delivery";
  stock1Before?: number;
  stock1After?: number;
  stock2Before?: number;
  stock2After?: number;
  stock2NormalBefore?: number;
  stock2NormalAfter?: number;
  stock2DisassemblyBefore?: number;
  stock2DisassemblyAfter?: number;
  stock2Subtype?: "normal" | "disassembly";
  stock3Before?: number;
  stock3After?: number;
  destinationStock?: "Stock 1" | "Stock 2" | "Stock 3";
  status?: "active" | "edited" | "REVERSED" | string;
  originalQuantity?: number;
  reversedAt?: string | any;
  reversedBy?: string;
  reversalReason?: string;
  lastModifiedAt?: string | any;
  lastModifiedBy?: string;
  changeHistory?: Array<{ action: string; oldQty: number; newQty: number; delta?: number; modifiedBy: string; timestamp: number | string | any; reason: string }>;
}

export interface ScannedInvoiceBox {
  id: string;
  boxBarcode: string;
  reference: string;
  expectedQty: number;
  quantity: number; // Real/Physical quantity
  scannedAt: string | any;
  materialType?: string;
  difference?: number;
  palletQuality?: string;
  destinationStock?: "Stock 1" | "Stock 2" | "Stock 3";
  description?: string;
  notes?: string;
}

export interface ScannedTransferItem {
  id: string;
  reference: string;
  quantity: number;
  scannedAt: string;
  materialType?: string;
  description?: string;
}

export type InvoiceSourceType = 
  | "RAW_MATERIAL"           // Stock 1 IN (MP)
  | "RETURN_ZDF_PRECOSIDO"   // Stock 2 IN (Precosido Return ZDF)
  | "RETURN_ZDF_RED_CAGE";   // Stock 3 IN (Red Cage Return ZDF)

export interface InvoiceModificationChange {
  reference: string;
  destinationStock: "Stock 1" | "Stock 2" | "Stock 3";
  originalScannedQty?: number;
  previousApprovedQty?: number;
  oldQty: number;
  newQty: number;
  delta: number;
  stockBefore?: number;
  stockAfter?: number;
}

export interface InvoiceModificationRecord {
  id: string;
  requestId: string;
  modifiedAt: string;
  modifiedBy: string;
  modifiedById?: string;
  reason: string;
  invoiceStatusAtEdit: "pending" | "approved";
  previousInvoiceNumber: string;
  newInvoiceNumber: string;
  originalScannedTotalQty?: number;
  previousApprovedTotalQty?: number;
  previousTotalQty: number;
  newTotalQty: number;
  changes: InvoiceModificationChange[];
  transactionIds: string[];
}

export interface ReceivingInvoice {
  id: string; // Unique session/invoice ID
  invoiceNumber: string;
  operator: string;
  operatorId?: string;
  createdAt: string;
  status: "pending" | "approved" | "cancelled" | "reversed";
  items: ScannedInvoiceBox[];
  totalBoxes: number;
  totalQuantity: number;
  approvedAt?: string;
  approvedBy?: string;
  cancelledAt?: string;
  cancelledBy?: string;
  notes?: string;
  sourceType?: InvoiceSourceType;
  targetStock?: "Stock 1" | "Stock 2" | "Stock 3";
  origin?: "RAW_MATERIAL" | "ZDF";
  modifiedAfterScanning?: boolean;
  modifiedAfterScanningAt?: string;
  modifiedAfterScanningBy?: string;
  originalScannedItems?: ScannedInvoiceBox[];
  originalScannedTotalQuantity?: number;
  previousApprovedItems?: ScannedInvoiceBox[];
  modificationHistory?: InvoiceModificationRecord[];
  appliedEditRequestIds?: string[];
}

export interface ReferenceSummary {
  reference: string;
  totalChecks: number;
  totalDifference: number;
  expectedQtySum: number;
  actualQtySum: number;
  accuracyRate: number; // Percentage
  boxCount: number;
}

export interface ProductAssembly {
  meshRef: string; // MAILLE CHAUFF
  gaineRef: string; // GAINE
  finalRef: string; // RÉFÉRENCE
  designation: string; // DÉSIGNATION
}

export type ProtectionEventType =
  | "NEGATIVE_STOCK_BLOCKED"
  | "INVALID_QUANTITY_BLOCKED"
  | "UNKNOWN_REFERENCE_BLOCKED"
  | "DUPLICATE_OPERATION_BLOCKED"
  | "DUPLICATE_BLOCKED"
  | "INVALID_OPERATION_TYPE_BLOCKED"
  | "UNAUTHORIZED_WRITE_BLOCKED"
  | "CONCURRENCY_CONFLICT"
  | "UNAUTHORIZED_ACTION_BLOCKED"
  | "ROLE_MODIFICATION_BLOCKED"
  | "AUDIT_MUTATION_BLOCKED"
  | "DIRECT_STOCK_MODIFICATION_BLOCKED"
  | "FORGED_OPERATION_BLOCKED";

export interface ProtectionLog {
  id: string;
  eventType: ProtectionEventType;
  reference?: string;
  attemptedOperation: string;
  reason: string;
  timestamp: string;
  operator?: string;
  source?: string;
  payloadSummary?: string;
}

// ==========================================
// BEZEL MODULE TYPES & DATA CONTRACTS
// ==========================================

export interface BezelReference {
  id: string; // Typically matches code, e.g. "A015E335A"
  code: string;
  description: string;
  client?: string; // Client, e.g. "PSA", "OPEL"
  stock1: number; // Incoming / available Bezel material
  stock2: number; // Assemblage / ready for delivery
  totalStock?: number; // stock1 + stock2
  price?: number; // Unit valuation in €
  active: boolean;
  createdAt: string | any;
  updatedAt: string | any;
  createdBy?: string;
  lastOperation?: string;
}

export type BezelOperationType =
  | "NEW_TRUCK"
  | "BEZEL_ASSEMBLAGE"
  | "BEZEL_DELIVERY"
  | "BEZEL_RETURN"
  | "BEZEL_SCRAP"
  | "PHYSICAL_INVENTORY";

export interface BezelOperation {
  id: string; // Unique stable operation ID
  operationType: BezelOperationType;
  reference: string;
  quantity: number;
  sourceStock?: "STOCK 1" | "STOCK 2";
  destinationStock?: "STOCK 1" | "STOCK 2" | "OUT" | "SCRAP";
  invoiceNumber?: string;
  reason?: string;
  operatorName: string;
  operatorId?: string;
  timestamp: string | any;
  stock1Before?: number;
  stock1After?: number;
  stock2Before?: number;
  stock2After?: number;
  previousSystemQuantity?: number;
  physicalQuantity?: number;
  difference?: number;
  status: "completed" | "reversed";
  reversalReason?: string;
  reversedAt?: string | any;
  reversedBy?: string;
  notes?: string;
  updatedAt?: string | any;
  lastEditedBy?: string;
  editReason?: string;
}

export interface BezelTruckItem {
  id: string;
  reference: string;
  quantity: number;
  destinationStock: "STOCK 1" | "STOCK 2";
}

export interface BezelInvoiceItem {
  id: string;
  reference: string;
  quantity: number;
  destinationStock: "STOCK 1" | "STOCK 2";
  description?: string;
  client?: string;
  operationId?: string;
}

export interface BezelInvoice {
  id: string; // Unique invoice ID, e.g. "INV-A905220382"
  invoiceNumber: string;
  date: string; // YYYY-MM-DD or formatted date
  timestamp: string | any;
  operator: string;
  shift?: "SHIFT A" | "SHIFT B" | "ALL" | string;
  items: BezelInvoiceItem[];
  totalQuantity: number;
  totalBoxes?: number;
  references: string[]; // array of unique reference codes
  status: "approved" | "pending";
  notes?: string;
  createdAt?: string | any;
}

export interface MeshInventoryAdjustment {
  reference: string;
  stockType: "STOCK 1" | "STOCK 2" | "STOCK 2 NORMAL" | "STOCK 2 DISASSEMBLY" | "STOCK 2 UNWRAPPED" | "STOCK 3";
  previousSystemQuantity: number;
  physicalQuantity: number;
  difference?: number;
}

export interface MeshPhysicalInventoryParams {
  adjustments: MeshInventoryAdjustment[];
  managerName: string;
  managerRole?: string;
  managerId?: string;
  notes?: string;
  idempotencyKey?: string;
}

// ==========================================
// INVOICE DIRECTORY & ARCHIVE CONTRACTS
// ==========================================

export interface ArchivedInvoiceSWItem {
  orderNumber?: string;
  invoiceRef: string; // The SW (Steering Wheel) reference
  description: string;
  customer?: string;
  quantity: number;
  unitPrice?: number;
  totalPrice?: number;
  associatedMeshRef?: string;
}

export interface ArchivedInvoiceMeshItem {
  associatedMeshRef: string;
  description?: string;
  customer?: string;
  quantity: number;
  targetStock: "Stock 2" | "Stock 3" | string;
  sourceSWRef?: string;
  applied?: boolean;
}

export interface ArchivedInvoice {
  id: string; // Unique invoice ID, e.g. "INV_09876"
  invoiceNumber: string;
  invoiceDate: string;
  deliveryType: "STEERING WHEELS" | "PRECOSIDO" | string;
  targetStock: "Stock 2" | "Stock 3" | string;
  customer: string;
  totalQuantity: number; // Total SW / Pieces
  totalMeshQuantity: number; // Total Mesh Pieces
  totalAmount?: number;
  transportVia?: string;
  uploadedAt: string;
  uploadedBy: string;
  status: "applied" | "archived";
  swItems: ArchivedInvoiceSWItem[];
  meshItems: ArchivedInvoiceMeshItem[];
  hasPdf: boolean;
  pdfFileName?: string;
  pdfFileSize?: number;
  pdfDataUrl?: string; // Stored inline if < 750KB
  notes?: string;
}

export interface BlueMaterialSettings {
  coveragePerRoll: number;
  totalAvailableRolls: number;
  updatedAt?: string | any;
  updatedBy?: string;
}

export interface BlueMaterialMovement {
  id: string;
  operationId: string;
  type: "RECEIPT" | "CONSUMPTION" | "ADJUSTMENT";
  rolls: number;
  receivedDate: string;
  operatorName: string;
  userId?: string;
  timestamp: string | any;
  createdAt?: string | any;
  notes?: string;
}

// ==========================================
// SAFE EXCEL-BASED MESH INCOMING & BLIND VERIFICATION CONTRACTS
// ==========================================

export type MeshExcelInvoiceStatus =
  | "draft"
  | "awaiting_confirmation"
  | "pending_operator"
  | "operator_scanning"
  | "operator_submitted"
  | "operator_approved"
  | "stock_posting"
  | "stock_posted"
  | "needs_review"
  | "recount_requested"
  | "approved"
  | "rejected";

export type MeshExcelRowClassification =
  | "MATCHED_MESH_POSITIVE"
  | "MATCHED_MESH_ZERO"
  | "KNOWN_NON_MESH"
  | "UNKNOWN_OR_AMBIGUOUS"
  | "INVALID_ROW";

export interface MeshExcelParsedRow {
  rowNumber: number; // 1-indexed Excel row number
  rawReference: string;
  normalizedReference: string;
  description: string;
  rawQuantity: any;
  quantity: number | null;
  classification: MeshExcelRowClassification;
  reason?: string;
  knownNonMeshCategory?: string; // e.g. "Soft", "Bezel", "Steering Wheel", "Precosido", "Associated Leather"
  catalogDescription?: string;
  catalogCustomer?: string;
}

export interface MeshExcelExpectedLine {
  reference: string;
  description: string;
  catalogDescription?: string;
  customer?: string;
  quantity: number;
  sourceRows: number[]; // All 1-indexed Excel rows contributing to this aggregated Mesh reference
  occurrenceCount: number;
}

export interface MeshExcelDuplicateRefNotice {
  reference: string;
  rows: { rowNumber: number; quantity: number }[];
  totalQuantity: number;
}

export interface MeshExcelSoftsMalhasCrossCheck {
  sheetFound: boolean;
  malhasCodesDetected: string[];
  codesInSheetNotInCatalog: string[];
  codesInPositiveImportNotInSheet: string[];
}

export interface MeshExcelParseResult {
  valid: boolean;
  blockingErrors: string[];
  warnings: string[];
  originalFilename: string;
  fileSize: number;
  fileFingerprint: string; // SHA-256 hex digest
  worksheetName: string;
  availableSheets: string[];
  headerRowNumber: number | null;
  detectedColumns: {
    referenceCol: number | null;
    descriptionCol: number | null;
    quantityCol: number | null;
    referenceHeader?: string;
    descriptionHeader?: string;
    quantityHeader?: string;
  };
  invoiceNumber: string;
  filenameInvoiceNumber?: string;
  invoiceDate: string; // Authoritative YYYY-MM-DD from worksheet
  invoiceDateRaw?: string;
  filenameDate?: string; // Normalized YYYY-MM-DD parsed from filename if present
  dateDiscrepancyWarning?: string;
  invoiceNumberDiscrepancyWarning?: string;
  supplier: string;
  totalInvoiceLinesScanned: number;
  matchedPositiveMeshLines: MeshExcelExpectedLine[]; // Aggregated by exact Mesh reference, qty > 0
  matchedZeroMeshLines: MeshExcelParsedRow[];
  knownNonMeshRows: MeshExcelParsedRow[];
  unknownOrAmbiguousRows: MeshExcelParsedRow[];
  invalidRows: MeshExcelParsedRow[];
  duplicateMeshRefNotices: MeshExcelDuplicateRefNotice[];
  totalPositiveMeshRefs: number;
  totalPositiveMeshQuantity: number;
  softsMalhasCrossCheck?: MeshExcelSoftsMalhasCrossCheck;
}

export interface MeshExcelVerificationItem {
  id: string;
  reference: string;
  quantity: number;
  scannedAt: string;
  description?: string;
  boxBarcode?: string;
  rawBarcode?: string;
  boxSerial?: string;
  entryMethod?: "scan" | "manual";
}

export interface MeshExcelScanCorrectionRecord {
  id: string;
  removedItemId: string;
  reference: string;
  quantity: number;
  rawBarcode?: string;
  boxSerial?: string;
  removedBy: string;
  removedById?: string;
  removedAt: string;
  reason: string;
}

export interface MeshExcelAggregatedActualLine {
  reference: string;
  quantity: number;
  boxCount: number;
  description?: string;
}

export interface MeshExcelVerificationAttempt {
  attemptNumber: number;
  operatorName: string;
  operatorId?: string;
  submittedAt: string;
  items: MeshExcelVerificationItem[];
  aggregatedByReference: MeshExcelAggregatedActualLine[];
  totalBoxes: number;
  totalQuantity: number;
  notes?: string;
  discrepancyAcknowledged?: boolean;
  discrepancyNote?: string;
  correctionHistory?: MeshExcelScanCorrectionRecord[];
  comparisonSnapshot?: MeshExcelComparisonResult;
}

export interface MeshExcelManagerDecisionRecord {
  action:
    | "approved"
    | "recount_requested"
    | "rejected"
    | "operator_approved"
    | "partial_recovery"
    | "manager_post_scan_edit";
  decidedBy: string;
  decidedById?: string;
  decidedAt: string;
  attemptNumber?: number;
  comment?: string;
  reason?: string;
  approvedTotalQuantity?: number;
}

export interface MeshExcelPostScanAdjustment {
  id: string;
  requestId?: string;
  invoiceStatusAtEdit?: "pending" | "approved" | "stock_posted";
  reference: string;
  originalScannedQty?: number;
  previousApprovedQty?: number;
  oldQty: number;
  newQty: number;
  delta: number; // newQty - oldQty (negative removes from Stock 1, positive adds to Stock 1)
  stock1Before: number;
  stock1After: number;
  transactionId: string;
  modifiedBy: string;
  modifiedById?: string;
  modifiedAt: string;
  reason: string;
}

export interface MeshExcelEmailNotificationRecord {
  idempotencyKey: string;
  attemptNumber: number;
  recipient: string;
  subject: string;
  status: "sent" | "failed" | "not_configured";
  provider?: string;
  messageId?: string;
  attemptedAt: string;
  sentAt?: string;
  error?: string;
  openInvoiceUrl?: string;
}

export type MeshExcelResolutionSource =
  | "exact_match"
  | "excel"
  | "scanned"
  | "custom"
  | "excluded";

export interface MeshExcelApprovedLine {
  reference: string;
  description: string;
  expectedQty: number;
  verifiedQty: number;
  approvedQty: number;
  resolutionSource: MeshExcelResolutionSource;
  note?: string;
}

export interface MeshExcelPostedRefRecord {
  reference: string;
  expectedQty: number;
  addedQty: number;
  difference: number;
  stock1Before: number;
  stock1After: number;
  transactionId: string;
  postedAt: string;
}

/**
 * Invoice verification document stored in `mesh_excel_invoices/{invoiceId}`.
 * Original invoice identity fields remain strictly immutable after Manager Excel confirmation.
 * Expected Excel lines remain strictly immutable in `mesh_excel_invoices_private/{invoiceId}`.
 */
export interface MeshExcelInvoicePublic {
  id: string;
  workflowType: "MESH_EXCEL_BLIND_VERIFICATION" | "MESH_EXCEL_DOUBLE_VERIFICATION";
  invoiceNumber: string;
  normalizedInvoiceNumber: string;
  supplier: string;
  normalizedSupplier: string;
  invoiceDate: string; // Authoritative worksheet date (YYYY-MM-DD)
  filenameDate?: string;
  dateDiscrepancyWarning?: string;
  originalFilename: string;
  fileFingerprint: string;
  status: MeshExcelInvoiceStatus;
  stockPosted: boolean;
  stockPostedAt?: string | null;
  stockPostingId?: string;
  stockPostingError?: string | null;
  postedReferenceCodes?: string[];
  confirmedBy: string;
  confirmedById?: string;
  approvedBy?: string;
  approvedById?: string;
  approvedAt?: string;
  createdAt: string;
  updatedAt: string;
  recountCount: number;
  recountReason?: string;
  latestAttemptNumber: number;
  latestVerification?: MeshExcelVerificationAttempt | null;
  verificationAttempts: MeshExcelVerificationAttempt[];
  managerDecision?: MeshExcelManagerDecisionRecord | null;
  decisionHistory: MeshExcelManagerDecisionRecord[];
  emailNotification?: MeshExcelEmailNotificationRecord | null;
  emailNotificationHistory?: MeshExcelEmailNotificationRecord[];
  modifiedAfterScanning?: boolean;
  modifiedAfterScanningAt?: string;
  modifiedAfterScanningBy?: string;
  adjustedReferenceTotals?: Record<string, number>;
  postScanAdjustments?: MeshExcelPostScanAdjustment[];
  managerCheckedAt?: string;
  managerCheckedBy?: string;
}

/**
 * Immutable expected Excel Mesh invoice record stored in `mesh_excel_invoices_private/{invoiceId}`.
 * Operators may read `expectedLines` for live double-verification against physical scans,
 * but can NEVER modify `expectedLines`, `expectedTotalQuantity`, or original Excel parse metadata.
 */
export interface MeshExcelInvoicePrivate {
  id: string;
  invoiceNumber: string;
  supplier: string;
  invoiceDate: string;
  originalFilename: string;
  fileFingerprint: string;
  worksheetName: string;
  headerRowNumber: number;
  expectedLines: MeshExcelExpectedLine[]; // IMMUTABLE after Excel confirmation
  expectedMeshRefCount: number;
  expectedTotalQuantity: number;
  zeroQtyMeshLines: { rowNumber: number; reference: string; description: string }[];
  excludedNonMeshCount: number;
  unknownOrAmbiguousRefs: { rowNumber: number; reference: string; description: string; quantity: number | null }[];
  invalidRowCount: number;
  warnings: string[];
  duplicateMeshRefNotices: MeshExcelDuplicateRefNotice[];
  stockPostingStatus: "pending" | "posting" | "partial_failure" | "posted";
  stockPostedAt?: string | null;
  stockPostingId?: string;
  stockPostingError?: string | null;
  stockOperationIds: string[];
  postedReferences?: MeshExcelPostedRefRecord[];
  approvedLines?: MeshExcelApprovedLine[];
  approvedTotalQuantity?: number;
  approvedBy?: string;
  approvedById?: string;
  approvedAt?: string;
  approvedAttemptNumber?: number;
  approvalComment?: string;
  confirmedBy: string;
  confirmedById?: string;
  createdAt: string;
}

export type MeshExcelComparisonRowStatus =
  | "match"
  | "insufficient"
  | "excess"
  | "quantity_diff"
  | "missing"
  | "unexpected";

export interface MeshExcelComparisonRow {
  reference: string;
  description: string;
  expectedQty: number;
  verifiedQty: number;
  remainingQty: number; // Math.max(0, expectedQty - verifiedQty)
  difference: number; // verifiedQty - expectedQty
  status: MeshExcelComparisonRowStatus;
  verifiedBoxCount: number;
}

export interface MeshExcelComparisonResult {
  rows: MeshExcelComparisonRow[];
  totalExpectedQty: number;
  totalVerifiedQty: number;
  totalRemainingQty: number;
  overallDiscrepancy: number; // totalVerifiedQty - totalExpectedQty
  matchingCount: number;
  insufficientCount: number;
  excessCount: number;
  quantityDiffCount: number; // insufficientCount + excessCount (backward-compatible aggregate)
  missingCount: number;
  unexpectedCount: number;
  isExactMatch: boolean;
}
