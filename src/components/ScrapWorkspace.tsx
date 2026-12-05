import React, { useState, useMemo, useRef } from "react";
import { ScrapEntry, Reference, User } from "../types";
import { 
  getMoroccoTodayDateString, 
  formatSystemDate, 
  formatSystemTime,
  compareTimestampsDesc,
  getISOWeekCode,
  getScrapWeekCode,
  parseTimestampMs
} from "../utils/timeUtils";
import { 
  Trash2, Calendar, Hash, AlertTriangle, CheckCircle2, 
  Search, ShieldAlert, FileText, RefreshCw, Plus,
  Edit2, X, ChevronDown, Upload
} from "lucide-react";
import Swal from "sweetalert2";
import { CustomReferenceSelect } from "./CustomReferenceSelect";
import ScrapConColaCostDiagram from "./ScrapConColaCostDiagram";
import ScrapPdfModal from "./ScrapPdfModal";
import { parseScrapPDF, ParsedScrapDocument, ParsedScrapRowItem } from "../services/scrapPdfParser";

interface ScrapRow {
  referenceCode: string;
  stock: "Stock 1" | "Stock 2" | "Stock 3";
  stock2Subtype?: "normal" | "disassembly";
  quantity: string;
  cola: "CON_COLA" | "SIN_COLA" | "";
}

interface ScrapWorkspaceProps {
  scraps: ScrapEntry[];
  references: Reference[];
  currentUser: User;
  onSubmitScrap: (
    scrapData:
      | Omit<ScrapEntry, "id" | "timestamp" | "supervisorName" | "stockBefore" | "stockAfter">
      | Omit<ScrapEntry, "id" | "timestamp" | "supervisorName" | "stockBefore" | "stockAfter">[],
    idempotencyKey?: string
  ) => Promise<void>;
  onDeleteScrap?: (scrapId: string, reason?: string) => Promise<void>;
  onUpdateScrap?: (
    scrapId: string,
    updatedData: {
      reference: string;
      quantity: number;
      stockDeductedFrom?: "Stock 1" | "Stock 2" | "Stock 3";
      condition?: string;
      cola?: "CON_COLA" | "SIN_COLA";
      colaStatus?: "CON_COLA" | "SIN_COLA";
      invoiceNumber?: string;
      date?: string;
      week?: string;
    },
    reason?: string
  ) => Promise<void>;
}

export default function ScrapWorkspace({
  scraps = [],
  references = [],
  currentUser,
  onSubmitScrap,
  onDeleteScrap,
  onUpdateScrap
}: ScrapWorkspaceProps) {
  // Get today's date in YYYY-MM-DD (Morocco - Africa/Casablanca)
  const todayStr = getMoroccoTodayDateString();
  const currentWeekCode = useMemo(() => getISOWeekCode(), []);
  const WEEK_OPTIONS = useMemo(() => Array.from({ length: 53 }, (_, i) => `W${i + 1}`), []);

  // Form State: Week instead of date (e.g. W39, W40)
  const [week, setWeek] = useState(currentWeekCode);
  const [invoiceNumber, setInvoiceNumber] = useState("");
  
  // Multi-reference rows
  const [rows, setRows] = useState<ScrapRow[]>([
    { referenceCode: "", stock: "Stock 2", stock2Subtype: "normal", quantity: "", cola: "" }
  ]);

  // PDF Scrap Import States
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [parsedPdfDoc, setParsedPdfDoc] = useState<ParsedScrapDocument | null>(null);
  const [isPdfModalOpen, setIsPdfModalOpen] = useState(false);
  const [isParsingPdf, setIsParsingPdf] = useState(false);
  const [isDraggingPdf, setIsDraggingPdf] = useState(false);

  const handleProcessPdfFile = async (file: File) => {
    if (!file.name.toLowerCase().endsWith(".pdf")) {
      Swal.fire({
        icon: "warning",
        title: "PDF Format Required",
        text: "Please select a valid PDF scrap return invoice."
      });
      return;
    }

    setIsParsingPdf(true);
    try {
      const doc = await parseScrapPDF(file, references);
      if (doc.items.length === 0 && doc.allExtractedRows.length === 0) {
        Swal.fire({
          icon: "warning",
          title: "No Line Items Found",
          text: "Could not find valid references or quantities in this PDF. Please check the document format."
        });
        return;
      }
      setParsedPdfDoc(doc);
      setIsPdfModalOpen(true);
    } catch (err: any) {
      console.error("Scrap PDF Parsing failed:", err);
      Swal.fire({
        icon: "error",
        title: "PDF Read Error",
        text: err?.message || "Failed to read scrap PDF."
      });
    } finally {
      setIsParsingPdf(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) handleProcessPdfFile(file);
  };

  const handleLoadIntoForm = (
    items: ParsedScrapRowItem[],
    invNum: string,
    wk: string
  ) => {
    setInvoiceNumber(invNum);
    setWeek(getISOWeekCode(wk));
    if (items.length > 0) {
      setRows(
        items.map((it) => ({
          referenceCode: it.reference,
          stock: it.stock,
          stock2Subtype: it.stock2Subtype || "normal",
          quantity: it.quantity.toString(),
          cola: it.cola
        }))
      );
    }
  };

  // UX Feedback States
  const [submitting, setSubmitting] = useState(false);
  const [successMsg, setSuccessMsg] = useState("");
  const [errorMsg, setErrorMsg] = useState("");

  // Search State for Scrap Table
  const [searchTerm, setSearchTerm] = useState("");

  // Edit Scrap Modal State
  const [editingScrap, setEditingScrap] = useState<ScrapEntry | null>(null);
  const [editReference, setEditReference] = useState("");
  const [editStock, setEditStock] = useState<"Stock 1" | "Stock 2" | "Stock 3">("Stock 2");
  const [editQuantity, setEditQuantity] = useState("");
  const [editInvoiceNumber, setEditInvoiceNumber] = useState("");
  const [editCola, setEditCola] = useState<"CON_COLA" | "SIN_COLA">("CON_COLA");
  const [editDate, setEditDate] = useState("");
  const [editReason, setEditReason] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState("");

  const handleOpenEdit = (s: ScrapEntry) => {
    setEditingScrap(s);
    setEditReference(s.reference);
    setEditStock(s.stockDeductedFrom || "Stock 2");
    setEditQuantity(s.quantity.toString());
    setEditInvoiceNumber(s.invoiceNumber || "");
    const isCon = s.cola === "CON_COLA" || s.colaStatus === "CON_COLA" || s.condition === "CON COLA";
    setEditCola(isCon ? "CON_COLA" : "SIN_COLA");
    const initialWeek = getScrapWeekCode(s);
    setEditDate(initialWeek);
    setEditReason("");
    setEditError("");
  };

  const handleCloseEdit = () => {
    setEditingScrap(null);
    setSavingEdit(false);
    setEditError("");
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingScrap || !onUpdateScrap) return;
    setEditError("");

    const newQty = parseInt(editQuantity, 10);
    if (isNaN(newQty) || newQty <= 0) {
      setEditError("Please enter a valid quantity greater than 0.");
      return;
    }

    const cleanInvoice = editInvoiceNumber.trim().toUpperCase();
    if (!cleanInvoice) {
      setEditError("Invoice Number is required.");
      return;
    }

    const refObj = references.find((r) => r.code === editReference);
    if (!refObj) {
      setEditError("Please select a valid reference.");
      return;
    }

    try {
      setSavingEdit(true);
      const cleanWeek = getISOWeekCode(editDate);
      await onUpdateScrap(
        editingScrap.id,
        {
          reference: editReference,
          quantity: newQty,
          stockDeductedFrom: editStock,
          condition: editCola === "CON_COLA" ? "CON COLA" : "SIN COLA",
          cola: editCola,
          colaStatus: editCola,
          invoiceNumber: cleanInvoice,
          date: cleanWeek,
          week: cleanWeek
        },
        editReason.trim() || "Scrap record updated"
      );

      await Swal.fire({
        title: "Record Updated",
        text: "Scrap record updated successfully.",
        icon: "success",
        timer: 1600,
        showConfirmButton: false
      });

      handleCloseEdit();
    } catch (err: any) {
      console.error(err);
      setEditError(err?.message || "Failed to update scrap record.");
    } finally {
      setSavingEdit(false);
    }
  };

  const handleAddRow = () => {
    setRows([
      ...rows,
      { referenceCode: "", stock: "Stock 2", stock2Subtype: "normal", quantity: "", cola: "" }
    ]);
  };

  const handleRemoveRow = (index: number) => {
    if (rows.length === 1) return;
    setRows(rows.filter((_, i) => i !== index));
  };

  const handleRowChange = (index: number, field: keyof ScrapRow, value: any) => {
    const updatedRows = [...rows];
    let finalVal = value;
    if (field === "referenceCode" && value) {
      const upper = value.trim().toUpperCase();
      const directRef = references.find((r) => r.code.toUpperCase() === upper);
      if (directRef) {
        finalVal = directRef.code;
      } else if (upper.length > 1) {
        const stripped = upper.slice(1);
        const strippedRef = references.find((r) => r.code.toUpperCase() === stripped);
        if (strippedRef) {
          finalVal = strippedRef.code;
        }
      }
    }
    updatedRows[index] = {
      ...updatedRows[index],
      [field]: finalVal
    };
    setRows(updatedRows);
  };

  // Handle Form Submit
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    setSuccessMsg("");

    if (!week) {
      setErrorMsg("Please select a week (W).");
      return;
    }

    if (rows.length === 0) {
      setErrorMsg("Please add at least one reference to scrap.");
      return;
    }

    const cleanedInvoice = invoiceNumber.trim().toUpperCase();
    if (!cleanedInvoice) {
      setErrorMsg("Invoice Number is required. Please enter the associated invoice number.");
      return;
    }

    const normalizedWeek = getISOWeekCode(week);
    const submissions: Omit<ScrapEntry, "id" | "timestamp" | "supervisorName" | "stockBefore" | "stockAfter">[] = [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const cleanRef = row.referenceCode.trim().toUpperCase();

      if (!cleanRef) {
        setErrorMsg(`Item #${i + 1}: Please select a reference code.`);
        return;
      }

      const qtyVal = parseInt(row.quantity, 10);
      if (isNaN(qtyVal) || qtyVal <= 0) {
        setErrorMsg(`Item #${i + 1} (${cleanRef}): Please enter a valid quantity greater than 0.`);
        return;
      }

      const refObj = references.find((r) => r.code.toUpperCase() === cleanRef);
      if (!refObj) {
        setErrorMsg(`Item #${i + 1}: Reference "${cleanRef}" not found in inventory.`);
        return;
      }

      const s2Subtype = row.stock2Subtype || "normal";

      if (!row.cola || (row.cola !== "CON_COLA" && row.cola !== "SIN_COLA")) {
        setErrorMsg(`Item #${i + 1} (${cleanRef}): COLA selection is required. Please select [ CON COLA ] or [ SIN COLA ].`);
        return;
      }

      submissions.push({
        date: normalizedWeek,
        week: normalizedWeek,
        reference: cleanRef,
        quantity: qtyVal,
        sourceStock: row.stock,
        stockDeductedFrom: row.stock,
        stock2Subtype: row.stock === "Stock 2" ? s2Subtype : undefined,
        invoiceNumber: cleanedInvoice,
        cola: row.cola,
        colaStatus: row.cola,
        condition: row.cola === "CON_COLA" ? "CON COLA" : "SIN COLA",
        notes: ""
      } as any);
    }

    try {
      setSubmitting(true);
      const fp = submissions
        .map((s) => `${s.reference}:${s.stockDeductedFrom}:${s.stock2Subtype || ""}:${s.quantity}:${s.colaStatus || s.condition}`)
        .sort()
        .join("|");
      const idempotencyKey = `scrap-sub-${cleanedInvoice}-${week}-${fp}`;
      await onSubmitScrap(submissions, idempotencyKey);

      const msg = `Recorded ${submissions.length} scrap operation(s) for Invoice ${cleanedInvoice} in ${week}.`;
      setSuccessMsg(msg);
      
      // Reset entry inputs (keep date)
      setInvoiceNumber("");
      setRows([{ referenceCode: "", stock: "Stock 2", quantity: "", cola: "" }]);

      Swal.fire({
        title: "Scrap Recorded",
        text: msg,
        icon: "success",
        confirmButtonText: "OK",
        confirmButtonColor: "#e11d48"
      });
      
      setTimeout(() => setSuccessMsg(""), 5000);
    } catch (err: any) {
      console.error(err);
      setErrorMsg(err.message || "Failed to record scrap entries.");
    } finally {
      setSubmitting(false);
    }
  };

  // KPI Calculations
  const totalScrappedPcs = useMemo(() => scraps.reduce((acc, s) => acc + s.quantity, 0), [scraps]);
  const uniqueRefsCount = useMemo(() => new Set(scraps.map(s => s.reference)).size, [scraps]);

  // Filtered Scraps List
  const filteredScraps = useMemo(() => {
    const q = (searchTerm || "").toLowerCase().trim();
    return scraps
      .filter((s) => {
        if (!q) return true;
        const matchesSearch = 
          (s.reference || "").toLowerCase().includes(q) ||
          (s.supervisorName || "").toLowerCase().includes(q) ||
          (s.operatorName || "").toLowerCase().includes(q) ||
          (s.invoiceNumber || "").toLowerCase().includes(q) ||
          (s.notes || "").toLowerCase().includes(q) ||
          (s.date || "").toLowerCase().includes(q) ||
          getScrapWeekCode(s).toLowerCase().includes(q);
        
        return matchesSearch;
      })
      .sort((a, b) => compareTimestampsDesc(a.timestamp, b.timestamp));
  }, [scraps, searchTerm]);

  // Week Grouping & Filter for Scrap History
  const [selectedWeekFilter, setSelectedWeekFilter] = useState<string>("ALL");
  const [expandedWeeks, setExpandedWeeks] = useState<Record<string, boolean>>({});

  const availableWeeks = useMemo(() => {
    const set = new Set<string>();
    scraps.forEach((s) => {
      set.add(getScrapWeekCode(s));
    });
    return Array.from(set).sort((a, b) => {
      const numA = parseInt(a.replace(/\D/g, ""), 10) || 0;
      const numB = parseInt(b.replace(/\D/g, ""), 10) || 0;
      return numB - numA;
    });
  }, [scraps]);

  const groupedScrapWeeks = useMemo(() => {
    const map = new Map<string, ScrapEntry[]>();

    filteredScraps.forEach((s) => {
      const wk = getScrapWeekCode(s);
      if (selectedWeekFilter !== "ALL" && wk !== selectedWeekFilter) {
        return;
      }
      if (!map.has(wk)) {
        map.set(wk, []);
      }
      map.get(wk)!.push(s);
    });

    const groups: {
      weekCode: string;
      totalQuantity: number;
      items: ScrapEntry[];
      uniqueReferences: string[];
      latestTimestamp: number;
    }[] = [];

    map.forEach((items, weekCode) => {
      const totalQuantity = items.reduce((sum, it) => sum + (it.quantity || 0), 0);
      const uniqueReferences = Array.from(new Set(items.map((it) => it.reference)));
      const latestTimestamp = items.reduce((max, it) => {
        const ms = parseTimestampMs(it.timestamp) || 0;
        return ms > max ? ms : max;
      }, 0);

      groups.push({
        weekCode,
        totalQuantity,
        items,
        uniqueReferences,
        latestTimestamp
      });
    });

    groups.sort((a, b) => {
      const numA = parseInt(a.weekCode.replace(/\D/g, ""), 10) || 0;
      const numB = parseInt(b.weekCode.replace(/\D/g, ""), 10) || 0;
      if (numB !== numA) return numB - numA;
      return (b.latestTimestamp || 0) - (a.latestTimestamp || 0);
    });

    return groups;
  }, [filteredScraps, selectedWeekFilter]);

  const toggleWeek = (weekCode: string) => {
    setExpandedWeeks((prev) => ({
      ...prev,
      [weekCode]: !prev[weekCode]
    }));
  };

  const toggleAllWeeks = () => {
    const allExpanded =
      groupedScrapWeeks.length > 0 &&
      groupedScrapWeeks.every((g) => !!expandedWeeks[g.weekCode]);
    const next: Record<string, boolean> = {};
    groupedScrapWeeks.forEach((g) => {
      next[g.weekCode] = !allExpanded;
    });
    setExpandedWeeks(next);
  };

  return (
    <div className="space-y-6">
      
      {/* Header Banner */}
      <div className="bg-slate-900 rounded-3xl p-6 text-white shadow-xl relative overflow-hidden">
        <div className="relative z-10 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
          <div>
            <span className="text-[10px] font-mono font-bold text-rose-400 block tracking-widest uppercase">DEFECTS & REJECTS</span>
            <h2 className="text-xl font-extrabold font-mono tracking-tight text-white mt-0.5">
              Scrap Register
            </h2>
          </div>

          <div className="bg-white/10 backdrop-blur-md rounded-2xl p-3 px-4 border border-white/10 flex items-center gap-3 shrink-0">
            <Trash2 className="w-5 h-5 text-rose-400" />
            <div>
              <div className="text-lg font-mono font-black text-rose-300">{totalScrappedPcs} PCS</div>
              <div className="text-[10px] text-slate-300 uppercase font-mono">Total Scrapped</div>
            </div>
          </div>
        </div>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm flex items-center justify-between">
          <div>
            <div className="text-[10px] font-bold font-mono text-slate-400 uppercase tracking-wider">Total Scrapped</div>
            <div className="text-xl font-black font-mono text-rose-600 mt-0.5">{totalScrappedPcs} PCS</div>
          </div>
          <div className="w-10 h-10 bg-rose-50 rounded-xl flex items-center justify-center text-rose-600">
            <Trash2 className="w-5 h-5" />
          </div>
        </div>

        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm flex items-center justify-between">
          <div>
            <div className="text-[10px] font-bold font-mono text-slate-400 uppercase tracking-wider">References</div>
            <div className="text-xl font-black font-mono text-slate-800 mt-0.5">
              {uniqueRefsCount}
            </div>
          </div>
          <div className="w-10 h-10 bg-slate-100 rounded-xl flex items-center justify-center text-slate-600">
            <Hash className="w-5 h-5" />
          </div>
        </div>

        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm flex items-center justify-between">
          <div>
            <div className="text-[10px] font-bold font-mono text-slate-400 uppercase tracking-wider">Records</div>
            <div className="text-xl font-black font-mono text-blue-600 mt-0.5">
              {scraps.length}
            </div>
          </div>
          <div className="w-10 h-10 bg-blue-50 rounded-xl flex items-center justify-center text-blue-600">
            <FileText className="w-5 h-5" />
          </div>
        </div>
      </div>

      {/* Main Grid: Form on Left/Top, History Table on Right/Bottom */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        
        {/* NEW SCRAP ENTRY FORM */}
        <div className="lg:col-span-5 bg-white p-6 sm:p-7 rounded-3xl border border-slate-200 shadow-sm space-y-4">
          <div className="border-b border-slate-100 pb-3 flex items-center justify-between">
            <h3 className="text-sm font-bold font-mono uppercase text-slate-900 flex items-center gap-2">
              <Trash2 className="w-4 h-4 text-rose-600" />
              <span>Log Scrap</span>
            </h3>

            {/* PDF Upload Button */}
            <div className="flex items-center gap-2">
              <input
                type="file"
                ref={fileInputRef}
                accept=".pdf"
                onChange={handleFileChange}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={isParsingPdf}
                className="px-3 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-mono font-bold text-xs flex items-center gap-1.5 transition-all cursor-pointer shadow-2xs active:scale-95 disabled:opacity-50"
                title="Upload Scrap Return PDF (MPT...-Dev) to auto-extract mesh quantities"
              >
                {isParsingPdf ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>Reading...</span>
                  </>
                ) : (
                  <>
                    <Upload className="w-3.5 h-3.5" />
                    <span>Upload PDF</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {/* Drag & Drop PDF Bar */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDraggingPdf(true);
            }}
            onDragLeave={() => setIsDraggingPdf(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDraggingPdf(false);
              const file = e.dataTransfer.files?.[0];
              if (file) handleProcessPdfFile(file);
            }}
            onClick={() => fileInputRef.current?.click()}
            className={`p-2.5 rounded-xl border border-dashed transition-all cursor-pointer text-center flex items-center justify-center gap-2 text-xs font-mono select-none ${
              isDraggingPdf
                ? "bg-rose-50 border-rose-400 text-rose-800 scale-[1.01]"
                : "bg-slate-50/70 hover:bg-slate-100/80 border-slate-200 text-slate-500 hover:text-slate-800"
            }`}
          >
            <FileText className="w-3.5 h-3.5 text-rose-500" />
            <span>Drop Scrap PDF here or click to upload</span>
          </div>

          {errorMsg && (
            <div className="p-3.5 bg-rose-50 border border-rose-200 rounded-2xl text-xs text-rose-700 font-medium flex items-center gap-2.5">
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {successMsg && (
            <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-2xl text-xs text-emerald-800 font-semibold flex items-center gap-2.5">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              <span>{successMsg}</span>
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            
            {/* Header controls: Date & Scrap Invoice */}
            <div className="grid grid-cols-2 gap-2.5 sm:gap-3">
              {/* W (WEEK) */}
              <div className="min-w-0">
                <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1 flex items-center gap-1">
                  <Calendar className="w-3 h-3 text-slate-400" />
                  <span>W</span>
                </label>
                <div className="relative">
                  <input
                    type="text"
                    required
                    list="scrap-week-options"
                    value={week}
                    onChange={(e) => setWeek(e.target.value.toUpperCase())}
                    onBlur={() => {
                      if (week.trim()) setWeek(getISOWeekCode(week));
                    }}
                    placeholder="e.g. W40"
                    className="w-full px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-500 focus:bg-white transition-all text-slate-800 font-mono font-bold pr-7"
                    id="scrap-week-input"
                  />
                  <datalist id="scrap-week-options">
                    {WEEK_OPTIONS.map((w) => (
                      <option key={w} value={w} />
                    ))}
                  </datalist>
                  <ChevronDown className="w-3.5 h-3.5 text-slate-400 absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                </div>
              </div>

              {/* SCRAP INVOICE NUMBER */}
              <div className="min-w-0">
                <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1 flex items-center justify-between">
                  <span>Invoice #</span>
                  <span className="text-rose-600 font-bold text-[9px] uppercase tracking-wide">Required</span>
                </label>
                <div className="relative">
                  <FileText className="absolute left-2.5 top-2 w-3.5 h-3.5 text-slate-400" />
                  <input
                    type="text"
                    required
                    placeholder="e.g. INV-2026-045"
                    value={invoiceNumber}
                    onChange={(e) => setInvoiceNumber(e.target.value)}
                    className="w-full pl-8 pr-2 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-500 focus:bg-white transition-all text-slate-800 font-mono font-bold uppercase placeholder:normal-case placeholder:font-normal"
                  />
                </div>
              </div>
            </div>

            {/* DYNAMIC SCRAP REFERENCES LIST */}
            <div className="space-y-3">
              <div className="flex items-center justify-between border-b border-slate-100 pb-1.5">
                <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest">
                  Scrap Details
                </span>
                <span className="text-[10px] font-mono text-slate-400">
                  {rows.length} {rows.length > 1 ? "items" : "item"}
                </span>
              </div>

              <div className="space-y-3.5 overflow-visible">
                {rows.map((row, index) => {
                  const selectedRefObj = references.find((r) => (r.code || "").toUpperCase() === (row.referenceCode || "").trim().toUpperCase());

                  return (
                    <div key={index} className="p-3.5 bg-slate-50/80 border border-slate-200/80 rounded-2xl relative space-y-3 overflow-visible shadow-2xs">
                      <div className="flex items-center justify-between">
                        <span className="text-[10px] font-mono font-bold bg-rose-100 text-rose-800 px-2.5 py-0.5 rounded-md">
                          Item #{index + 1}
                        </span>
                        {rows.length > 1 && (
                          <button
                            type="button"
                            onClick={() => handleRemoveRow(index)}
                            className="p-1 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-colors cursor-pointer"
                            title="Remove item"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        )}
                      </div>

                      <div className="space-y-3 overflow-visible">
                        {/* 1. REFERENCE */}
                        <div className="w-full overflow-visible">
                          <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">
                            REFERENCE <span className="text-rose-600">*</span>
                          </label>
                          <CustomReferenceSelect
                            references={references}
                            value={row.referenceCode}
                            onChange={(val) => handleRowChange(index, "referenceCode", val)}
                            placeholder="Select reference code..."
                            showStockBadges={false}
                            required
                            size="sm"
                          />
                        </div>

                        {/* 2. QUANTITY */}
                        <div className="w-full">
                          <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">
                            QUANTITY (PCS) <span className="text-rose-600">*</span>
                          </label>
                          <input
                            type="number"
                            min="1"
                            placeholder="Enter quantity to scrap..."
                            value={row.quantity}
                            onChange={(e) => handleRowChange(index, "quantity", e.target.value)}
                            className="w-full min-h-[38px] px-3 py-2 text-xs sm:text-sm bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-rose-500 font-mono text-slate-900 font-bold shadow-2xs"
                            required
                          />
                        </div>

                        {/* 3. STOCK SELECTION */}
                        <div>
                          <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">
                            STOCK SOURCE <span className="text-rose-600">*</span>
                          </label>
                          <div className="grid grid-cols-3 gap-2">
                            <button
                              type="button"
                              onClick={() => handleRowChange(index, "stock", "Stock 1")}
                              className={`py-2.5 px-2 rounded-xl border text-xs font-mono font-bold transition-all flex items-center justify-center cursor-pointer ${
                                row.stock === "Stock 1"
                                  ? "bg-rose-50 border-rose-400 text-rose-800 ring-2 ring-rose-400/30"
                                  : "bg-white border-slate-200 text-slate-600 hover:bg-slate-50"
                              }`}
                            >
                              <span>STOCK 1</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRowChange(index, "stock", "Stock 2")}
                              className={`py-2.5 px-2 rounded-xl border text-xs font-mono font-bold transition-all flex items-center justify-center cursor-pointer ${
                                row.stock === "Stock 2"
                                  ? "bg-rose-50 border-rose-400 text-rose-800 ring-2 ring-rose-400/30"
                                  : "bg-white border-slate-200 text-slate-600 hover:bg-slate-50"
                              }`}
                            >
                              <span>STOCK 2</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRowChange(index, "stock", "Stock 3")}
                              className={`py-2.5 px-2 rounded-xl border text-xs font-mono font-bold transition-all flex items-center justify-center cursor-pointer ${
                                row.stock === "Stock 3"
                                  ? "bg-rose-50 border-rose-400 text-rose-800 ring-2 ring-rose-400/30"
                                  : "bg-white border-slate-200 text-slate-600 hover:bg-slate-50"
                              }`}
                            >
                              <span>STOCK 3</span>
                            </button>
                          </div>

                          {/* Stock 2 Subtype Selection (Normal S2 vs Unwrapped S2) */}
                          {row.stock === "Stock 2" && (
                            <div className="mt-2 p-2 bg-amber-50/60 border border-amber-200/80 rounded-xl">
                              <div className="flex items-center justify-between mb-1.5">
                                <span className="text-[10px] font-bold text-slate-700 uppercase font-mono">Deduct from:</span>
                                <span className={`text-[9px] font-mono font-bold ${(row.stock2Subtype || "normal") === "normal" ? "text-amber-800" : "text-purple-700"}`}>
                                  {(row.stock2Subtype || "normal") === "normal" ? "Normal S2" : "Unwrapped S2"}
                                </span>
                              </div>
                              <div className="grid grid-cols-2 gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => handleRowChange(index, "stock2Subtype", "normal")}
                                  className={`py-1.5 px-2 rounded-lg border text-xs font-mono font-bold transition-all text-center cursor-pointer ${
                                    (row.stock2Subtype || "normal") === "normal"
                                      ? "bg-amber-100 border-amber-500 text-amber-900 ring-2 ring-amber-500/20 font-black shadow-xs"
                                      : "bg-white border-slate-200 text-slate-600 hover:bg-slate-50"
                                  }`}
                                >
                                  NORMAL S2
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleRowChange(index, "stock2Subtype", "disassembly")}
                                  className={`py-1.5 px-2 rounded-lg border text-xs font-mono font-bold transition-all text-center cursor-pointer ${
                                    row.stock2Subtype === "disassembly"
                                      ? "bg-purple-600 border-purple-700 text-white ring-2 ring-purple-500/20 font-black shadow-xs"
                                      : "bg-white border-slate-200 text-purple-700 hover:bg-purple-50"
                                  }`}
                                >
                                  UNWRAPPED S2
                                </button>
                              </div>
                            </div>
                          )}
                        </div>

                        {/* 4. COLA STATUS (REQUIRED) */}
                        <div>
                          <div className="flex items-center justify-between mb-1">
                            <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider">
                              COLA <span className="text-rose-600">*</span>
                            </label>
                            <span className="text-[9px] font-bold text-slate-400">
                              {row.cola ? (row.cola === "CON_COLA" ? "CON COLA SELECTED" : "SIN COLA SELECTED") : "CHOOSE ONE"}
                            </span>
                          </div>
                          <div className="grid grid-cols-2 gap-2">
                            <button
                              type="button"
                              onClick={() => handleRowChange(index, "cola", "CON_COLA")}
                              className={`py-2.5 px-3 rounded-xl border text-xs font-mono font-extrabold uppercase transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
                                row.cola === "CON_COLA"
                                  ? "bg-amber-500 border-amber-600 text-white shadow-md shadow-amber-500/20 ring-2 ring-amber-400/40"
                                  : "bg-white border-slate-200 text-slate-700 hover:bg-amber-50/50 hover:border-amber-300"
                              }`}
                            >
                              {row.cola === "CON_COLA" && <CheckCircle2 className="w-3.5 h-3.5 text-white" />}
                              <span>CON COLA</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRowChange(index, "cola", "SIN_COLA")}
                              className={`py-2.5 px-3 rounded-xl border text-xs font-mono font-extrabold uppercase transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
                                row.cola === "SIN_COLA"
                                  ? "bg-slate-700 border-slate-800 text-white shadow-md shadow-slate-700/20 ring-2 ring-slate-400/40"
                                  : "bg-white border-slate-200 text-slate-700 hover:bg-slate-100/70"
                              }`}
                            >
                              {row.cola === "SIN_COLA" && <CheckCircle2 className="w-3.5 h-3.5 text-white" />}
                              <span>SIN COLA</span>
                            </button>
                          </div>
                        </div>

                      </div>

                      {selectedRefObj && (
                        <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10px] font-mono px-0.5 pt-2 border-t border-slate-200/60">
                          <span className="text-slate-400 truncate max-w-[150px] sm:max-w-[200px]" title={selectedRefObj.description}>
                            {selectedRefObj.description || selectedRefObj.code}
                          </span>
                          <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                            <span className="text-slate-400 text-[10px]">Stock:</span>
                            <span className={`px-1.5 py-0.5 rounded font-bold transition-colors ${row.stock === "Stock 1" ? "text-rose-800 bg-rose-100 ring-1 ring-rose-300" : "text-slate-600 bg-slate-100"}`}>
                              S1: {selectedRefObj.stock1 || 0}
                            </span>
                            <span className={`px-1.5 py-0.5 rounded font-bold transition-colors ${row.stock === "Stock 2" && (row.stock2Subtype || "normal") === "normal" ? "text-amber-900 bg-amber-100 ring-1 ring-amber-300" : "text-slate-600 bg-slate-100"}`}>
                              Normal S2: {Math.max(0, selectedRefObj.stock2Normal !== undefined ? selectedRefObj.stock2Normal : (selectedRefObj.stock2 || 0) - (selectedRefObj.stock2Disassembly || 0))}
                            </span>
                            <span className={`px-1.5 py-0.5 rounded font-bold transition-colors ${row.stock === "Stock 2" && row.stock2Subtype === "disassembly" ? "text-purple-900 bg-purple-100 ring-1 ring-purple-300 font-black" : "text-purple-700 bg-purple-50"}`}>
                              Unwrapped S2: {selectedRefObj.stock2Disassembly || 0}
                            </span>
                            <span className={`px-1.5 py-0.5 rounded font-bold transition-colors ${row.stock === "Stock 3" ? "text-rose-800 bg-rose-100 ring-1 ring-rose-300" : "text-slate-600 bg-slate-100"}`}>
                              S3: {selectedRefObj.stock3 || 0}
                            </span>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}

                <button
                  type="button"
                  onClick={handleAddRow}
                  className="w-full py-2 bg-slate-50 hover:bg-slate-100 border border-dashed border-slate-200 hover:border-slate-300 rounded-xl text-xs font-bold text-slate-600 hover:text-slate-700 flex items-center justify-center gap-1.5 transition-all cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add Item</span>
                </button>
              </div>
            </div>

            {/* SUBMIT BUTTON */}
            <div className="pt-2">
              <button
                type="submit"
                disabled={submitting}
                className="w-full py-3.5 bg-rose-600 hover:bg-rose-500 text-white font-extrabold text-xs uppercase tracking-wider rounded-2xl shadow-lg shadow-rose-200 transition-all cursor-pointer flex items-center justify-center gap-2 active:scale-98 disabled:opacity-50"
              >
                {submitting ? (
                  <>
                    <RefreshCw className="w-4 h-4 animate-spin" />
                    <span>Recording Scrap...</span>
                  </>
                ) : (
                  <>
                    <Trash2 className="w-4 h-4" />
                    <span>SCRAP ({rows.length})</span>
                  </>
                )}
              </button>
            </div>

          </form>
        </div>

        {/* SCRAP HISTORY (COLLECTED BY WEEKS) */}
        <div className="lg:col-span-7 bg-white p-5 sm:p-7 rounded-3xl border border-slate-200 shadow-sm flex flex-col space-y-4">
          
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 pb-3">
            <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
              <FileText className="w-4.5 h-4.5 text-slate-700" />
              <span>Scrap History</span>
            </h3>

            <div className="flex items-center gap-2">
              <div className="text-xs font-mono font-bold px-2.5 py-1 bg-slate-100 text-slate-700 rounded-lg">
                {filteredScraps.length} entries • {groupedScrapWeeks.length} {groupedScrapWeeks.length === 1 ? "week" : "weeks"}
              </div>

              {groupedScrapWeeks.length > 0 && (
                <button
                  type="button"
                  onClick={toggleAllWeeks}
                  className="text-xs font-semibold text-slate-600 hover:text-slate-900 px-2.5 py-1 rounded-lg border border-slate-200 hover:bg-slate-50 transition-colors cursor-pointer"
                >
                  {groupedScrapWeeks.length > 0 && groupedScrapWeeks.every((g) => !!expandedWeeks[g.weekCode])
                    ? "Collapse all"
                    : "Expand all"}
                </button>
              )}
            </div>
          </div>

          {/* Search Toolbar & Week Selector */}
          <div className="flex flex-col sm:flex-row gap-2 items-center">
            <div className="relative flex-1 w-full">
              <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                placeholder="Search reference, invoice, operator..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="w-full pl-9 pr-3 py-1.5 bg-slate-50 focus:bg-white border border-slate-200 focus:border-rose-500 focus:ring-2 focus:ring-rose-500/10 rounded-xl text-xs focus:outline-none transition-all"
              />
            </div>

            {availableWeeks.length > 0 && (
              <div className="w-full sm:w-auto flex items-center shrink-0">
                <select
                  value={selectedWeekFilter}
                  onChange={(e) => setSelectedWeekFilter(e.target.value)}
                  className="w-full sm:w-auto px-3 py-1.5 text-xs font-mono font-bold rounded-xl border border-slate-200 bg-slate-50 focus:bg-white text-slate-700 focus:outline-none focus:ring-2 focus:ring-rose-500"
                >
                  <option value="ALL">All Weeks ({availableWeeks.length})</option>
                  {availableWeeks.map((wk) => (
                    <option key={wk} value={wk}>
                      {wk}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          {/* Week Grouped History List */}
          <div className="flex-1 space-y-2.5 overflow-y-auto max-h-[620px] pr-0.5">
            {groupedScrapWeeks.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center p-12 text-center text-slate-400 space-y-2">
                <Trash2 className="w-8 h-8 text-slate-300" />
                <div className="text-xs font-semibold text-slate-600">No scrap records</div>
              </div>
            ) : (
              groupedScrapWeeks.map((group) => {
                const isExpanded = !!expandedWeeks[group.weekCode];

                return (
                  <div
                    key={group.weekCode}
                    className="border border-slate-200 rounded-xl overflow-hidden bg-white shadow-2xs transition-all"
                  >
                    {/* Week Header Bar */}
                    <button
                      type="button"
                      onClick={() => toggleWeek(group.weekCode)}
                      className="w-full px-3.5 py-2.5 bg-slate-50 hover:bg-slate-100/80 transition-colors flex items-center justify-between gap-3 text-left cursor-pointer border-b border-slate-100"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <ChevronDown
                          className={`w-3.5 h-3.5 text-slate-400 transition-transform duration-150 shrink-0 ${
                            isExpanded ? "" : "-rotate-90"
                          }`}
                        />
                        <span className="px-2 py-0.5 rounded bg-rose-600 text-white font-mono font-bold text-xs tracking-wide">
                          {group.weekCode}
                        </span>
                        <span className="text-xs font-mono text-slate-500">
                          {group.items.length} {group.items.length === 1 ? "entry" : "entries"} • {group.uniqueReferences.length} refs
                        </span>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <span className="text-xs font-mono font-black text-rose-600">
                          -{group.totalQuantity.toLocaleString()} PCS
                        </span>
                      </div>
                    </button>

                    {/* Week Records Table */}
                    {isExpanded && (
                      <div className="overflow-x-auto">
                        <table className="w-full text-left border-collapse text-xs">
                          <thead>
                            <tr className="bg-slate-50/50 border-b border-slate-200 text-[11px] font-bold text-slate-500 uppercase tracking-wider">
                              <th className="py-2.5 px-3">Date / Time</th>
                              <th className="py-2.5 px-3">Reference</th>
                              <th className="py-2.5 px-3 text-right">Qty</th>
                              <th className="py-2.5 px-3">Invoice #</th>
                              <th className="py-2.5 px-3">Stock</th>
                              <th className="py-2.5 px-3">Cola</th>
                              <th className="py-2.5 px-3">Operator</th>
                              {(onDeleteScrap || onUpdateScrap) && (
                                <th className="py-2.5 px-3 text-right">Actions</th>
                              )}
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100 text-xs">
                            {group.items.map((s) => (
                              <tr key={s.id} className="hover:bg-slate-50/80 transition-colors">
                                <td className="py-2.5 px-3 font-mono text-slate-500 whitespace-nowrap text-[11px]">
                                  {s.timestamp ? formatSystemTime(s.timestamp, { format: "datetime" }) : s.date || "—"}
                                </td>
                                <td className="py-2.5 px-3 font-mono font-bold text-slate-900 whitespace-nowrap">
                                  {s.reference}
                                </td>
                                <td className="py-2.5 px-3 font-mono font-black text-rose-600 text-right whitespace-nowrap">
                                  -{s.quantity} PCS
                                </td>
                                <td className="py-2.5 px-3 font-mono text-xs whitespace-nowrap">
                                  {s.invoiceNumber ? (
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-slate-100 text-slate-800 rounded-md font-bold text-[11px] border border-slate-200">
                                      <FileText className="w-3 h-3 text-rose-600 shrink-0" />
                                      {s.invoiceNumber}
                                    </span>
                                  ) : (
                                    <span className="text-slate-400 text-[11px] italic">—</span>
                                  )}
                                </td>
                                <td className="py-2.5 px-3 font-mono text-[11px] whitespace-nowrap text-slate-600">
                                  <span className="font-bold text-slate-800">{s.stockDeductedFrom}</span>
                                  {s.stockBefore !== undefined && s.stockAfter !== undefined && (
                                    <span className="text-slate-400 ml-1 text-[10px]">
                                      ({s.stockBefore}➔{s.stockAfter})
                                    </span>
                                  )}
                                </td>
                                <td className="py-2.5 px-3 whitespace-nowrap">
                                  {s.cola === "CON_COLA" || s.colaStatus === "CON_COLA" || s.condition === "CON COLA" ? (
                                    <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-extrabold bg-amber-100 text-amber-900 border border-amber-300">
                                      CON COLA
                                    </span>
                                  ) : (
                                    <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-extrabold bg-slate-100 text-slate-700 border border-slate-300">
                                      SIN COLA
                                    </span>
                                  )}
                                </td>
                                <td className="py-2.5 px-3 text-slate-700 font-medium whitespace-nowrap">
                                  {s.supervisorName || s.operatorName || "—"}
                                </td>
                                {(onDeleteScrap || onUpdateScrap) && (
                                  <td className="py-2.5 px-3 text-right whitespace-nowrap">
                                    <div className="flex items-center justify-end gap-1">
                                      {onUpdateScrap && (
                                        <button
                                          onClick={() => handleOpenEdit(s)}
                                          title="Modify scrap entry"
                                          className="p-1 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded-md transition-all cursor-pointer"
                                        >
                                          <Edit2 className="w-3.5 h-3.5" />
                                        </button>
                                      )}
                                      {onDeleteScrap && (
                                        <button
                                          onClick={async () => {
                                            const result = await Swal.fire({
                                              title: "Revert Scrap Entry?",
                                              text: `Revert scrap entry for ${s.reference} (-${s.quantity} PCS)? This will restore ${s.quantity} PCS back to ${s.stockDeductedFrom}.`,
                                              icon: "warning",
                                              showCancelButton: true,
                                              confirmButtonColor: "#dc2626",
                                              cancelButtonColor: "#64748b",
                                              confirmButtonText: "Yes, Revert & Restore Stock",
                                              cancelButtonText: "Cancel"
                                            });

                                            if (result.isConfirmed) {
                                              try {
                                                await onDeleteScrap(s.id, "Reverted by operator");
                                                await Swal.fire({
                                                  title: "Scrap Entry Reverted",
                                                  text: `Successfully restored ${s.quantity} PCS to ${s.stockDeductedFrom} for ${s.reference}.`,
                                                  icon: "success",
                                                  timer: 1800,
                                                  showConfirmButton: false
                                                });
                                              } catch (err: any) {
                                                console.error(err);
                                                await Swal.fire("Error", err?.message || "Failed to revert scrap entry.", "error");
                                              }
                                            }
                                          }}
                                          title="Delete and restore stock"
                                          className="p-1 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-md transition-all cursor-pointer"
                                        >
                                          <Trash2 className="w-3.5 h-3.5" />
                                        </button>
                                      )}
                                    </div>
                                  </td>
                                )}
                              </tr>
                            ))}
                          </tbody>
                          <tfoot>
                            <tr className="bg-slate-50 font-bold border-t border-slate-200 text-slate-800 text-[11px] font-mono">
                              <td className="py-2 px-3 uppercase text-slate-500">Subtotal {group.weekCode}</td>
                              <td className="py-2 px-3 text-slate-500 font-normal">{group.uniqueReferences.length} refs</td>
                              <td className="py-2 px-3 text-right font-black text-rose-600">-{group.totalQuantity.toLocaleString()} PCS</td>
                              <td colSpan={(onDeleteScrap || onUpdateScrap) ? 5 : 4} className="py-2 px-3"></td>
                            </tr>
                          </tfoot>
                        </table>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>

      </div>

      {/* DIAGRAM: Cost Scrap Con Cola per Weeks */}
      <ScrapConColaCostDiagram scraps={scraps} references={references} />

      {/* Edit Scrap Modal */}
      {editingScrap && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 shadow-2xl rounded-2xl w-full max-w-md overflow-hidden animate-in fade-in zoom-in-95 duration-150">
            <div className="p-4 bg-slate-900 text-white flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Trash2 className="w-4 h-4 text-rose-400" />
                <h3 className="font-mono font-bold text-sm">Edit Scrap</h3>
              </div>
              <button
                onClick={handleCloseEdit}
                className="p-1 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveEdit} className="p-5 space-y-4">
              {editError && (
                <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 text-xs rounded-xl flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 text-rose-600" />
                  <span>{editError}</span>
                </div>
              )}

              <div>
                <label className="block text-[11px] font-bold text-slate-600 uppercase font-mono mb-1">
                  REFERENCE
                </label>
                <CustomReferenceSelect
                  value={editReference}
                  onChange={(val) => setEditReference(val)}
                  references={references}
                  placeholder="Select Reference"
                  showStockBadges={false}
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 uppercase font-mono mb-1">
                    STOCK
                  </label>
                  <select
                    value={editStock}
                    onChange={(e) => setEditStock(e.target.value as "Stock 1" | "Stock 2" | "Stock 3")}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-mono font-bold text-slate-900 focus:outline-none focus:border-rose-500 focus:bg-white transition-all cursor-pointer"
                  >
                    <option value="Stock 1">Stock 1</option>
                    <option value="Stock 2">Stock 2</option>
                    <option value="Stock 3">Stock 3</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 uppercase font-mono mb-1">
                    QUANTITY
                  </label>
                  <input
                    type="number"
                    min="1"
                    required
                    value={editQuantity}
                    onChange={(e) => setEditQuantity(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-mono font-bold text-slate-900 focus:outline-none focus:border-rose-500 focus:bg-white transition-all"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 uppercase font-mono mb-1">
                    INVOICE # <span className="text-rose-600">*</span>
                  </label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. INV-2026-045"
                    value={editInvoiceNumber}
                    onChange={(e) => setEditInvoiceNumber(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-mono font-bold text-slate-900 focus:outline-none focus:border-rose-500 focus:bg-white transition-all uppercase"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-slate-600 uppercase font-mono mb-1">
                    W
                  </label>
                  <input
                    type="text"
                    list="scrap-edit-week-options"
                    value={editDate}
                    onChange={(e) => setEditDate(e.target.value.toUpperCase())}
                    onBlur={() => {
                      if (editDate.trim()) setEditDate(getISOWeekCode(editDate));
                    }}
                    placeholder="e.g. W40"
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-mono font-bold text-slate-900 focus:outline-none focus:border-rose-500 focus:bg-white transition-all"
                  />
                  <datalist id="scrap-edit-week-options">
                    {WEEK_OPTIONS.map((w) => (
                      <option key={w} value={w} />
                    ))}
                  </datalist>
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-bold text-slate-600 uppercase font-mono mb-1">
                  COLA STATUS <span className="text-rose-600">*</span>
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setEditCola("CON_COLA")}
                    className={`py-2 px-3 rounded-xl border text-xs font-mono font-extrabold uppercase transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
                      editCola === "CON_COLA"
                        ? "bg-amber-500 border-amber-600 text-white ring-2 ring-amber-400"
                        : "bg-white border-slate-200 text-slate-700 hover:bg-slate-50"
                    }`}
                  >
                    CON COLA
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditCola("SIN_COLA")}
                    className={`py-2 px-3 rounded-xl border text-xs font-mono font-extrabold uppercase transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
                      editCola === "SIN_COLA"
                        ? "bg-slate-700 border-slate-800 text-white ring-2 ring-slate-400"
                        : "bg-white border-slate-200 text-slate-700 hover:bg-slate-50"
                    }`}
                  >
                    SIN COLA
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-bold text-slate-600 uppercase font-mono mb-1">
                  REASON
                </label>
                <input
                  type="text"
                  placeholder="Reason..."
                  value={editReason}
                  onChange={(e) => setEditReason(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-800 focus:outline-none focus:border-rose-500 focus:bg-white transition-all"
                />
              </div>

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={handleCloseEdit}
                  className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-bold font-mono transition-colors cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingEdit}
                  className="px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-xl text-xs font-bold font-mono transition-colors shadow-xs cursor-pointer flex items-center gap-1.5"
                >
                  {savingEdit ? "Saving..." : "Save"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* PDF Scrap Import & Inspection Modal */}
      <ScrapPdfModal
        isOpen={isPdfModalOpen}
        onClose={() => setIsPdfModalOpen(false)}
        parsedDoc={parsedPdfDoc}
        references={references}
        onApplyScrap={async (scrapData) => {
          await onSubmitScrap(scrapData);
        }}
        onLoadIntoForm={handleLoadIntoForm}
      />

    </div>
  );
}
