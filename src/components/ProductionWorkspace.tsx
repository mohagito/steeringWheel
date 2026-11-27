import React, { useState, useMemo, useEffect } from "react";
import { Production, Reference, User } from "../types";
import { motion, AnimatePresence } from "motion/react";
import { 
  Factory, Search, Package, AlertCircle, Plus, Calendar, FileText, 
  BarChart2, User as UserIcon, CheckCircle, TrendingDown, ArrowUpRight, HelpCircle, 
  Trash2, Edit2, X, RotateCcw, AlertTriangle, Layers, Clock,
  ChevronDown, ChevronRight, ChevronsUpDown
} from "lucide-react";
import Swal from "sweetalert2";
import { CustomReferenceSelect } from "./CustomReferenceSelect";
import { CustomSelect } from "./CustomSelect";
import { 
  getMoroccoTodayDateString, 
  getMoroccoYesterdayDateString, 
  formatSystemTime, 
  compareTimestampsDesc 
} from "../utils/timeUtils";

interface ProductionWorkspaceProps {
  productions: Production[];
  references: Reference[];
  currentUser: User;
  onSubmitProduction: (productionEntries: { date: string; reference: string; quantity: number; notes?: string; stock2Subtype?: "normal" | "disassembly" }[]) => Promise<void>;
  onDeleteProduction?: (productionId: string, reason?: string) => Promise<void>;
  onUpdateProduction?: (
    productionId: string, 
    updatedData: { date: string; reference: string; quantity: number; notes?: string }, 
    reason?: string
  ) => Promise<void>;
  onUpdateProductionBatch?: (
    updates: {
      productionId: string;
      updatedData: { date: string; reference: string; quantity: number; notes?: string };
      oldData?: Production;
    }[],
    reason?: string
  ) => Promise<void>;
}

interface DayEditEntry {
  id: string;
  original: Production;
  reference: string;
  quantity: string;
  notes: string;
}

interface ProductionRow {
  referenceCode: string;
  quantity: string;
  stock2Subtype?: "normal" | "disassembly";
}

export default function ProductionWorkspace({
  productions,
  references,
  currentUser,
  onSubmitProduction,
  onDeleteProduction,
  onUpdateProduction,
  onUpdateProductionBatch
}: ProductionWorkspaceProps) {
  // Default to today's date in Morocco (Africa/Casablanca)
  const getTodayString = () => {
    return getMoroccoTodayDateString();
  };

  // Default to yesterday's date in Morocco (Africa/Casablanca)
  const getYesterdayString = () => {
    return getMoroccoYesterdayDateString();
  };

  const [productionDate, setProductionDate] = useState(getTodayString());
  const [notes, setNotes] = useState("");
  const [rows, setRows] = useState<ProductionRow[]>([{ referenceCode: "", quantity: "", stock2Subtype: "normal" }]);

  const [submitting, setSubmitting] = useState(false);
  const [successMsg, setSuccessMsg] = useState("");
  const [errorMsg, setErrorMsg] = useState("");

  // Search and filter for history logs
  const [searchQuery, setSearchQuery] = useState("");
  const [dateFilter, setDateFilter] = useState(""); // empty means no filter

  // Edit record state (single entry)
  const [editingProduction, setEditingProduction] = useState<Production | null>(null);
  const [editDate, setEditDate] = useState("");
  const [editReference, setEditReference] = useState("");
  const [editQuantity, setEditQuantity] = useState("");
  const [editNotes, setEditNotes] = useState("");
  const [editReason, setEditReason] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState("");

  // General Edit state (entire day selection)
  const [editingDayOriginalDate, setEditingDayOriginalDate] = useState<string | null>(null);
  const [editingDayDate, setEditingDayDate] = useState("");
  const [editingDayEntries, setEditingDayEntries] = useState<DayEditEntry[]>([]);
  const [editingDayReason, setEditingDayReason] = useState("");
  const [savingDayEdit, setSavingDayEdit] = useState(false);
  const [dayEditError, setDayEditError] = useState("");

  const handleOpenDayEdit = (date: string, items: Production[]) => {
    setEditingDayOriginalDate(date);
    setEditingDayDate(date);
    setEditingDayEntries(
      items.map((p) => ({
        id: p.id,
        original: p,
        reference: p.reference,
        quantity: p.quantity.toString(),
        notes: p.notes || ""
      }))
    );
    setEditingDayReason("");
    setDayEditError("");
  };

  const handleCloseDayEdit = () => {
    setEditingDayOriginalDate(null);
    setEditingDayDate("");
    setEditingDayEntries([]);
    setEditingDayReason("");
    setSavingDayEdit(false);
    setDayEditError("");
  };

  const handleDayEntryChange = (id: string, field: "reference" | "quantity" | "notes", value: string) => {
    setEditingDayEntries((prev) =>
      prev.map((entry) => (entry.id === id ? { ...entry, [field]: value } : entry))
    );
  };

  const handleSaveDayEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingDayOriginalDate || (!onUpdateProductionBatch && !onUpdateProduction)) return;
    setDayEditError("");

    if (!editingDayDate) {
      setDayEditError("Please specify a valid production date.");
      return;
    }

    const updatesToApply: {
      productionId: string;
      updatedData: { date: string; reference: string; quantity: number; notes?: string };
      oldData: Production;
    }[] = [];

    for (let i = 0; i < editingDayEntries.length; i++) {
      const entry = editingDayEntries[i];
      const cleanRef = (entry.reference || "").trim().toUpperCase();
      if (!cleanRef) {
        setDayEditError(`Entry #${i + 1}: Please select a valid reference.`);
        return;
      }

      const qty = parseInt(entry.quantity, 10);
      if (isNaN(qty) || qty <= 0) {
        setDayEditError(`Entry #${i + 1} (${cleanRef}): Please enter a valid quantity greater than 0.`);
        return;
      }

      const cleanNotes = entry.notes.trim();
      const origRef = (entry.original.reference || "").trim().toUpperCase();
      const origNotes = (entry.original.notes || "").trim();

      const hasChanged =
        editingDayDate !== entry.original.date ||
        cleanRef !== origRef ||
        qty !== entry.original.quantity ||
        cleanNotes !== origNotes;

      if (hasChanged) {
        updatesToApply.push({
          productionId: entry.id,
          updatedData: {
            date: editingDayDate,
            reference: cleanRef,
            quantity: qty,
            notes: cleanNotes || undefined
          },
          oldData: entry.original
        });
      }
    }

    if (updatesToApply.length === 0) {
      handleCloseDayEdit();
      return;
    }

    const defaultReason =
      editingDayDate !== editingDayOriginalDate
        ? `General day edit: moved date ${editingDayOriginalDate} -> ${editingDayDate}`
        : `General day edit for ${editingDayOriginalDate}`;
    const finalReason = editingDayReason.trim() || defaultReason;

    setSavingDayEdit(true);
    try {
      if (onUpdateProductionBatch) {
        await onUpdateProductionBatch(updatesToApply, finalReason);
      } else if (onUpdateProduction) {
        for (const u of updatesToApply) {
          await onUpdateProduction(u.productionId, u.updatedData, finalReason);
        }
      }

      // Ensure the destination date group is expanded so the user immediately sees the updated records
      if (editingDayDate !== editingDayOriginalDate) {
        setExpandedDates((prev) => {
          const next = new Set(prev);
          next.add(editingDayDate);
          return next;
        });
      }

      Swal.fire({
        title: "Day Records Updated",
        text: `Updated ${updatesToApply.length} ${updatesToApply.length === 1 ? "record" : "records"} for ${editingDayDate}.`,
        icon: "success",
        timer: 1800,
        showConfirmButton: false
      });

      handleCloseDayEdit();
    } catch (err: any) {
      console.error("Failed to batch update day productions:", err);
      setDayEditError(err?.message || "Failed to update day records.");
    } finally {
      setSavingDayEdit(false);
    }
  };

  const handleOpenEdit = (p: Production) => {
    setEditingProduction(p);
    setEditDate(p.date);
    setEditReference(p.reference);
    setEditQuantity(p.quantity.toString());
    setEditNotes(p.notes || "");
    setEditReason("");
    setEditError("");
  };

  const handleCloseEdit = () => {
    setEditingProduction(null);
    setSavingEdit(false);
    setEditError("");
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingProduction || !onUpdateProduction) return;
    setEditError("");

    const qty = parseInt(editQuantity, 10);
    if (isNaN(qty) || qty <= 0) {
      setEditError("Please enter a valid quantity greater than 0.");
      return;
    }

    if (!editReference) {
      setEditError("Please select a valid reference.");
      return;
    }

    if (!editDate) {
      setEditError("Please specify a production date.");
      return;
    }

    setSavingEdit(true);
    try {
      await onUpdateProduction(
        editingProduction.id,
        {
          date: editDate,
          reference: editReference,
          quantity: qty,
          notes: editNotes.trim() || undefined
        },
        editReason.trim() || "Modified production record"
      );

      Swal.fire({
        title: "Record Updated",
        text: `Production record for ${editReference} (${qty} PCS) successfully updated.`,
        icon: "success",
        timer: 1800,
        showConfirmButton: false
      });

      handleCloseEdit();
    } catch (err: any) {
      console.error("Failed to update production:", err);
      setEditError(err?.message || "Failed to update record.");
    } finally {
      setSavingEdit(false);
    }
  };

  const handleDeleteRecord = async (p: Production) => {
    if (!onDeleteProduction) return;

    const result = await Swal.fire({
      title: "Revert Production Record?",
      html: `
        <div class="text-left text-xs font-mono space-y-2 bg-rose-50 p-3.5 border border-rose-200 text-rose-950 rounded-xl mb-3">
          <p><strong>Reference:</strong> ${p.reference}</p>
          <p><strong>Quantity:</strong> ${p.quantity.toLocaleString()} PCS</p>
          <p><strong>Date:</strong> ${p.date}</p>
          <p><strong>Logged by:</strong> ${p.operatorName}</p>
        </div>
        <p class="text-sm font-sans text-slate-700">
          Reverting will restore <strong>${p.quantity.toLocaleString()} PCS</strong> back to <strong>Stock 2 (WIP)</strong> and deduct <strong>${p.quantity.toLocaleString()} PCS</strong> from <strong>Stock 3 (Finished Goods)</strong>.
        </p>
      `,
      icon: "warning",
      showCancelButton: true,
      confirmButtonColor: "#dc2626",
      cancelButtonColor: "#64748b",
      confirmButtonText: "Yes, Revert & Restore Stock",
      cancelButtonText: "Cancel"
    });

    if (result.isConfirmed) {
      try {
        await onDeleteProduction(p.id, "User deleted production entry");
        Swal.fire({
          title: "Production Record Deleted",
          text: `Successfully reverted ${p.quantity} PCS for ${p.reference} between Stock 2 and Stock 3.`,
          icon: "success",
          timer: 1800,
          showConfirmButton: false
        });
      } catch (err: any) {
        console.error("Failed to delete production:", err);
        Swal.fire("Error", err?.message || "Failed to delete production record.", "error");
      }
    }
  };

  const handleAddRow = () => {
    setRows([...rows, { referenceCode: "", quantity: "", stock2Subtype: "normal" }]);
  };

  const handleRemoveRow = (index: number) => {
    if (rows.length === 1) return;
    const updatedRows = [...rows];
    updatedRows.splice(index, 1);
    setRows(updatedRows);
  };

  const handleRowChange = (index: number, field: keyof ProductionRow, value: any) => {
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

  // Pre-fill presets for easy data entry
  const setDateToToday = () => setProductionDate(getTodayString());
  const setDateToYesterday = () => setProductionDate(getYesterdayString());

  // Handle Submission
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    setSuccessMsg("");

    if (!productionDate) {
      setErrorMsg("A production date is required.");
      return;
    }

    // Validate rows
    if (rows.length === 0) {
      setErrorMsg("Please add at least one reference log.");
      return;
    }

    const submissions: { date: string; reference: string; quantity: number; notes?: string; stock2Subtype?: "normal" | "disassembly" }[] = [];
    const warnings: string[] = [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row.referenceCode) {
        setErrorMsg(`Row ${i + 1}: Please select a Reference.`);
        return;
      }

      const consumeQty = parseInt(row.quantity, 10);
      if (isNaN(consumeQty) || consumeQty <= 0) {
        setErrorMsg(`Row ${i + 1} (${row.referenceCode}): Please enter a valid quantity greater than 0.`);
        return;
      }

      const subType = row.stock2Subtype || "normal";
      // Check stock warning against Stock 2 Subtype (WIP)
      const refObj = references.find((r) => r.code === row.referenceCode);
      const disStock = refObj?.stock2Disassembly || 0;
      const normStock = refObj ? (refObj.stock2Normal !== undefined ? refObj.stock2Normal : Math.max(0, (refObj.stock2 || 0) - disStock)) : 0;
      const targetStockVal = subType === "disassembly" ? disStock : normStock;

      if (consumeQty > targetStockVal) {
        warnings.push(`Part ${row.referenceCode}: Production output quantity (${consumeQty} pcs) exceeds current ${subType.toUpperCase()} Stock 2 WIP (${targetStockVal} pcs)`);
      }

      submissions.push({
        date: productionDate,
        reference: row.referenceCode,
        quantity: consumeQty,
        stock2Subtype: subType,
        notes: notes.trim() || undefined
      });
    }

    if (warnings.length > 0) {
      const result = await Swal.fire({
        title: "Production Warning",
        html: `
          <div class="text-left text-xs font-mono space-y-1 bg-amber-50 p-3 border border-amber-200 text-amber-900 rounded-none mb-3">
            ${warnings.map(w => `<p>⚠️ ${w}</p>`).join("")}
          </div>
          <p class="text-sm font-sans font-bold text-slate-800">Do you still want to proceed with logging this production output? It will move parts from Stock 2 WIP to Stock 3 Finished Goods.</p>
        `,
        icon: "warning",
        showCancelButton: true,
        confirmButtonColor: "#2563eb",
        cancelButtonColor: "#64748b",
        confirmButtonText: "Yes, Log Production",
        cancelButtonText: "Cancel"
      });
      if (!result.isConfirmed) return;
    }

    setSubmitting(true);
    try {
      await onSubmitProduction(submissions);

      const msg = `Successfully registered production output for ${productionDate} with ${submissions.length} reference record(s)! Stock levels updated.`;
      setSuccessMsg(msg);
      
      // Clear inputs
      setNotes("");
      setRows([{ referenceCode: "", quantity: "" }]);

      Swal.fire({
        title: "Good job!",
        text: msg,
        icon: "success",
        confirmButtonText: "OK",
        confirmButtonColor: "#2563eb"
      });

      // Fade success message
      setTimeout(() => {
        setSuccessMsg("");
      }, 6000);
    } catch (err: any) {
      console.error("Production log error:", err);
      setErrorMsg(err?.message || "Failed to log production. Please check connection.");
    } finally {
      setSubmitting(false);
    }
  };

  // Production statistics
  const stats = useMemo(() => {
    const totalQtyConsumed = productions.reduce((sum, p) => sum + p.quantity, 0);
    const uniqueDays = new Set(productions.map((p) => p.date)).size;
    
    // Group by reference code for ranking
    const refMap: Record<string, number> = {};
    productions.forEach((p) => {
      refMap[p.reference] = (refMap[p.reference] || 0) + p.quantity;
    });

    const topConsumedReferences = Object.entries(refMap)
      .map(([code, val]) => ({ code, val }))
      .sort((a, b) => b.val - a.val)
      .slice(0, 5);

    return {
      totalQtyConsumed,
      uniqueDays,
      topConsumedReferences
    };
  }, [productions]);

  // Pre-filtered productions list sorted by system timestamp descending
  const filteredProductions = useMemo(() => {
    return productions.filter((p) => {
      const q = (searchQuery || "").toLowerCase().trim();
      const matchesSearch = !q ? true : (
        (p.reference || "").toLowerCase().includes(q) ||
        (p.operatorName || "").toLowerCase().includes(q) ||
        (p.date || "").toLowerCase().includes(q) ||
        (p.notes || "").toLowerCase().includes(q)
      );
      const matchesDate = !dateFilter ? true : p.date === dateFilter;
      return matchesSearch && matchesDate;
    }).sort((a, b) => compareTimestampsDesc(a.timestamp, b.timestamp));
  }, [productions, searchQuery, dateFilter]);

  // Unique list of dates in production logs for filter dropdown
  const uniqueDates = useMemo(() => {
    const dates = new Set(productions.map((p) => p.date));
    return Array.from(dates).sort((a, b) => b.localeCompare(a));
  }, [productions]);

  // Group filtered production records by date (each day in one line with dropdown)
  const groupedProductions = useMemo(() => {
    interface GroupedDayProduction {
      date: string;
      items: Production[];
      totalQuantity: number;
      uniqueReferences: string[];
      operatorNames: string[];
      latestTimestamp: any;
      formattedDate: string;
    }

    const map = new Map<string, GroupedDayProduction>();

    filteredProductions.forEach((p) => {
      const dKey = p.date || "Unknown";
      let group = map.get(dKey);
      if (!group) {
        group = {
          date: dKey,
          items: [],
          totalQuantity: 0,
          uniqueReferences: [],
          operatorNames: [],
          latestTimestamp: p.timestamp,
          formattedDate: formatSystemTime(p.timestamp)
        };
        map.set(dKey, group);
      }

      group.items.push(p);
      group.totalQuantity += p.quantity || 0;

      const refCode = (p.reference || "").trim().toUpperCase();
      if (refCode && !group.uniqueReferences.includes(refCode)) {
        group.uniqueReferences.push(refCode);
      }

      const op = p.operatorName || "Operator";
      if (op && !group.operatorNames.includes(op)) {
        group.operatorNames.push(op);
      }

      if (compareTimestampsDesc(p.timestamp, group.latestTimestamp) < 0) {
        group.latestTimestamp = p.timestamp;
        group.formattedDate = formatSystemTime(p.timestamp);
      }
    });

    return Array.from(map.values()).sort((a, b) => b.date.localeCompare(a.date));
  }, [filteredProductions]);

  // Set of expanded dates
  const [expandedDates, setExpandedDates] = useState<Set<string>>(() => new Set());
  const [hasInitializedExpanded, setHasInitializedExpanded] = useState(false);

  useEffect(() => {
    if (!hasInitializedExpanded && groupedProductions.length > 0) {
      setExpandedDates(new Set([groupedProductions[0].date]));
      setHasInitializedExpanded(true);
    }
  }, [hasInitializedExpanded, groupedProductions]);

  const toggleDateExpand = (date: string) => {
    setExpandedDates((prev) => {
      const next = new Set(prev);
      if (next.has(date)) {
        next.delete(date);
      } else {
        next.add(date);
      }
      return next;
    });
  };

  const allExpanded = groupedProductions.length > 0 && expandedDates.size === groupedProductions.length;

  const handleToggleAllDates = () => {
    if (allExpanded) {
      setExpandedDates(new Set());
    } else {
      setExpandedDates(new Set(groupedProductions.map((g) => g.date)));
    }
  };

  // Selected reference object for the edit modal to display live stock preview
  const editingRefObj = useMemo(() => {
    if (!editReference) return null;
    return references.find((r) => r.code === editReference) || null;
  }, [references, editReference]);

  return (
    <div className="space-y-6" id="production-workspace">
      
      {/* Overview Metrics Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
        <div className="glass-panel p-5 flex items-center gap-4">
          <div className="p-3 rounded-xl bg-blue-50 text-blue-600">
            <TrendingDown className="w-5 h-5" />
          </div>
          <div>
            <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block font-mono">Total Consumed</span>
            <span className="text-xl font-bold text-slate-900 font-mono mt-0.5 block">
              {stats.totalQtyConsumed.toLocaleString()} pcs
            </span>
          </div>
        </div>

        <div className="glass-panel p-5 flex items-center gap-4">
          <div className="p-3 rounded-xl bg-indigo-50 text-indigo-600">
            <Calendar className="w-5 h-5" />
          </div>
          <div>
            <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block font-mono">Production Days</span>
            <span className="text-xl font-bold text-slate-900 font-mono mt-0.5 block">
              {stats.uniqueDays} days
            </span>
          </div>
        </div>

        <div className="glass-panel p-5 flex flex-col justify-center">
          <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block mb-2 font-mono">Top Consumed</span>
          <div className="flex flex-wrap gap-2">
            {stats.topConsumedReferences.length === 0 ? (
              <span className="text-xs text-slate-400 italic">No production logs entered yet</span>
            ) : (
              stats.topConsumedReferences.map((ref) => (
                <span key={ref.code} className="px-2.5 py-1 bg-slate-100/80 border border-slate-200/80 rounded-lg text-xs font-semibold text-slate-700 flex items-center gap-1.5 font-mono" title={`Total of ${ref.val} pcs consumed`}>
                  <span className="font-bold text-blue-600">{ref.val}</span>
                  <span className="text-[10px] text-slate-400 uppercase font-sans font-bold">{ref.code}</span>
                </span>
              ))
            )}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        
        {/* Left Column: Register Daily Production */}
        <div className="lg:col-span-5 space-y-6">
          <div className="glass-panel p-5 sm:p-6">
            <div className="flex items-center gap-2.5 mb-5 pb-3 border-b border-slate-100">
              <Factory className="w-5 h-5 text-blue-600" />
              <div>
                <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider font-mono">Production Log</h3>
              </div>
            </div>

            <form onSubmit={handleSubmit} className="space-y-5" id="production-consumption-form">
              <div className="space-y-2">
                <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider">
                  Date
                </label>
                
                <div className="flex items-center gap-2">
                  <div className="relative flex-1">
                    <Calendar className="absolute left-3 top-2.5 w-3.5 h-3.5 text-slate-400" />
                    <input
                      type="date"
                      value={productionDate}
                      onChange={(e) => setProductionDate(e.target.value)}
                      className="w-full pl-8 pr-2.5 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-600 focus:bg-white transition-all text-slate-900 font-semibold"
                      required
                    />
                  </div>
                  
                  <button
                    type="button"
                    onClick={setDateToYesterday}
                    className="px-3 py-2 bg-slate-100/80 hover:bg-slate-200/80 text-slate-700 rounded-xl text-[11px] font-bold transition-all cursor-pointer border border-slate-200/80"
                  >
                    Yesterday
                  </button>
                  <button
                    type="button"
                    onClick={setDateToToday}
                    className="px-3 py-2 bg-slate-100/80 hover:bg-slate-200/80 text-slate-700 rounded-xl text-[11px] font-bold transition-all cursor-pointer border border-slate-200/80"
                  >
                    Today
                  </button>
                </div>
              </div>

              {/* Multiple Reference Rows */}
              <div className="space-y-3.5">
                <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                  <span className="text-[10px] font-bold text-slate-400 uppercase tracking-widest font-mono">
                    Items
                  </span>
                  <span className="text-[10px] font-mono text-slate-400">
                    {rows.length} reference{rows.length > 1 ? "s" : ""}
                  </span>
                </div>

                <div className="space-y-3 overflow-visible">
                  {rows.map((row, index) => {
                    const selectedRefObj = references.find((r) => r.code === row.referenceCode);
                    return (
                      <div key={index} className="p-3 bg-slate-50/80 border border-slate-200/80 rounded-xl relative space-y-2.5 overflow-visible">
                        <div className="flex items-center justify-between">
                          <span className="text-[10px] font-mono font-bold bg-slate-200/80 text-slate-700 px-2 py-0.5 rounded-md">
                            Ref #{index + 1}
                          </span>
                          {rows.length > 1 && (
                            <button
                              type="button"
                              onClick={() => handleRemoveRow(index)}
                              className="p-1 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-colors cursor-pointer"
                              title="Remove Reference"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>

                        <div className="grid grid-cols-12 gap-2.5 items-start overflow-visible">
                          {/* Reference Selector */}
                          <div className="col-span-12 sm:col-span-8 overflow-visible">
                            <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-1">
                              Reference
                            </label>
                            <CustomReferenceSelect
                              references={references}
                              value={row.referenceCode}
                              onChange={(val) => handleRowChange(index, "referenceCode", val)}
                              placeholder="Select reference..."
                              required
                              size="sm"
                            />
                          </div>

                          {/* Quantity */}
                          <div className="col-span-12 sm:col-span-4">
                            <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-1">
                              Quantity (PCS)
                            </label>
                            <input
                              type="number"
                              min="1"
                              placeholder="Qty..."
                              value={row.quantity}
                              onChange={(e) => handleRowChange(index, "quantity", e.target.value)}
                              className="w-full min-h-[38px] px-3 py-1.5 text-xs bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-600 text-slate-900 font-mono font-bold"
                              required
                            />
                          </div>
                        </div>

                        {/* Stock 2 Subtype selection (Normal vs Disassembly) */}
                        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                          <div className="flex items-center gap-1.5">
                            <span className="text-[10px] font-bold text-slate-500 uppercase font-mono">Deduct from:</span>
                            <div className="inline-flex rounded-lg p-0.5 bg-slate-200/70 text-[10px] font-mono font-bold">
                              <button
                                type="button"
                                onClick={() => handleRowChange(index, "stock2Subtype", "normal")}
                                className={`px-2.5 py-1 rounded-md transition-all cursor-pointer ${
                                  (row.stock2Subtype || "normal") === "normal"
                                    ? "bg-white text-slate-900 shadow-xs font-black"
                                    : "text-slate-600 hover:text-slate-900"
                                }`}
                              >
                                NORMAL STOCK 2
                              </button>
                              <button
                                type="button"
                                onClick={() => handleRowChange(index, "stock2Subtype", "disassembly")}
                                className={`px-2.5 py-1 rounded-md transition-all cursor-pointer ${
                                  row.stock2Subtype === "disassembly"
                                    ? "bg-purple-600 text-white shadow-xs font-black"
                                    : "text-purple-700 hover:text-purple-900"
                                }`}
                              >
                                DISASSEMBLY STOCK 2
                              </button>
                            </div>
                          </div>
                        </div>

                        {selectedRefObj && (
                          <div className="flex flex-wrap items-center justify-between text-[10px] font-mono pt-1.5 border-t border-slate-200/50 gap-2">
                            <span className="text-slate-500 font-sans truncate max-w-[200px]">{selectedRefObj.description}</span>
                            <div className="flex flex-wrap gap-2">
                              <span className="text-slate-600">
                                S2 Normal: <strong className="text-amber-700 font-bold">{Math.max(0, selectedRefObj.stock2Normal !== undefined ? selectedRefObj.stock2Normal : (selectedRefObj.stock2 || 0) - (selectedRefObj.stock2Disassembly || 0)).toLocaleString()}</strong>
                              </span>
                              <span className="text-purple-700">
                                S2 Disassembly: <strong className="text-purple-700 font-bold">{(selectedRefObj.stock2Disassembly || 0).toLocaleString()}</strong>
                              </span>
                              <span className="text-slate-600">
                                S3: <strong className="text-emerald-600 font-bold">{(selectedRefObj.stock3 || 0).toLocaleString()}</strong>
                              </span>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                <button
                  type="button"
                  onClick={handleAddRow}
                  className="w-full py-2 bg-slate-50 hover:bg-slate-100/80 border border-dashed border-slate-200/80 rounded-xl text-xs font-bold text-slate-600 flex items-center justify-center gap-1.5 transition-all cursor-pointer font-mono"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>+ Add Reference</span>
                </button>
              </div>

              {/* Comments */}
              <div>
                <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">
                  Notes
                </label>
                <textarea
                  placeholder="Notes..."
                  rows={2}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-600 focus:bg-white transition-all text-slate-800"
                />
              </div>

              {/* Notifications */}
              <AnimatePresence mode="wait">
                {errorMsg && (
                  <motion.div
                    initial={{ opacity: 0, y: -5 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -5 }}
                    className="p-3 bg-rose-50 border border-rose-200 text-rose-800 text-xs rounded-xl flex items-start gap-2"
                  >
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <p className="font-medium">{errorMsg}</p>
                  </motion.div>
                )}

                {successMsg && (
                  <motion.div
                    initial={{ opacity: 0, y: -5 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -5 }}
                    className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs rounded-xl flex items-start gap-2"
                  >
                    <CheckCircle className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600" />
                    <p className="font-medium">{successMsg}</p>
                  </motion.div>
                )}
              </AnimatePresence>

              {/* Submit button */}
              <button
                type="submit"
                disabled={submitting}
                className={`w-full py-2.5 rounded-xl text-xs font-bold text-white shadow-xs flex items-center justify-center gap-2 transition-all cursor-pointer uppercase tracking-wider font-mono ${
                  submitting
                    ? "bg-slate-400 cursor-not-allowed"
                    : "bg-blue-600 hover:bg-blue-700 active:scale-98"
                }`}
              >
                <Factory className="w-4 h-4" />
                <span>{submitting ? "Saving..." : "Save Log"}</span>
              </button>
            </form>
          </div>
        </div>

        {/* Right Column: Daily Production Logs History */}
        <div className="lg:col-span-7">
          <div className="glass-panel p-5 sm:p-6 flex flex-col h-[600px] lg:h-[630px] max-h-[640px] shadow-xs" id="production-history-ledger-card">
            {/* Card Header (Fixed at top) */}
            <div className="shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4 pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2">
                <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider font-mono">Consumption Ledger</h3>
                <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-slate-100 text-slate-600 border border-slate-200/60">
                  {filteredProductions.length} logs • {groupedProductions.length} {groupedProductions.length === 1 ? "day" : "days"}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {/* Search */}
                <div className="relative">
                  <Search className="absolute left-3 top-2.5 w-3.5 h-3.5 text-slate-400" />
                  <input
                    type="text"
                    placeholder="Search refs, operators..."
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    className="pl-8 pr-3 py-1.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-medium focus:outline-none focus:border-blue-600 focus:bg-white transition-all w-36 sm:w-44 text-slate-800"
                  />
                </div>

                {/* Date Filter */}
                <CustomSelect
                  value={dateFilter}
                  onChange={(val) => setDateFilter(val)}
                  options={[
                    { value: "", label: "All Dates" },
                    ...uniqueDates.map((d) => ({ value: d, label: d }))
                  ]}
                  className="w-32"
                  size="sm"
                />

                {/* Expand / Collapse All Toggle Button */}
                {groupedProductions.length > 0 && (
                  <button
                    type="button"
                    onClick={handleToggleAllDates}
                    className="p-1.5 sm:px-2.5 sm:py-1.5 bg-slate-100 hover:bg-slate-200/80 text-slate-700 rounded-xl text-xs font-mono font-semibold transition-all border border-slate-200 flex items-center gap-1 cursor-pointer shrink-0"
                    title={allExpanded ? "Collapse all days" : "Expand all days"}
                  >
                    <ChevronsUpDown className="w-3.5 h-3.5 text-slate-500" />
                    <span className="hidden sm:inline text-[11px]">{allExpanded ? "Collapse" : "Expand"}</span>
                  </button>
                )}
              </div>
            </div>

            {/* Internal Scroll Container: Limited Squared, scrolls inside this div */}
            <div className="flex-1 overflow-y-auto pr-1 space-y-2 min-h-0">
              {groupedProductions.map((group) => {
                const isExpanded = expandedDates.has(group.date);
                const isToday = group.date === getTodayString();
                const isYesterday = group.date === getYesterdayString();

                return (
                  <div 
                    key={group.date}
                    className="border border-slate-200/80 rounded-xl overflow-hidden bg-white shadow-2xs transition-all hover:border-slate-300"
                  >
                    {/* Day Row Header: One Line with Dropdown */}
                    <div
                      onClick={() => toggleDateExpand(group.date)}
                      className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2.5 text-left cursor-pointer select-none bg-slate-50/70 hover:bg-slate-100/70 transition-colors"
                      role="button"
                      tabIndex={0}
                    >
                      {/* Left: Chevron + Date + Badges + Ref preview */}
                      <div className="flex items-center gap-2 min-w-0 flex-1">
                        <div className={`p-0.5 rounded text-slate-400 transition-transform duration-200 ${isExpanded ? "rotate-90 text-blue-600" : ""}`}>
                          <ChevronRight className="w-4 h-4" />
                        </div>
                        <Calendar className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                        <span className="font-mono font-bold text-xs text-slate-900 whitespace-nowrap">
                          {group.date}
                        </span>

                        {isToday && (
                          <span className="px-1.5 py-0.2 rounded text-[9px] font-mono font-bold bg-blue-100 text-blue-700 shrink-0">
                            TODAY
                          </span>
                        )}
                        {isYesterday && (
                          <span className="px-1.5 py-0.2 rounded text-[9px] font-mono font-bold bg-slate-200 text-slate-700 shrink-0">
                            YESTERDAY
                          </span>
                        )}

                        <span className="px-1.5 py-0.5 rounded text-[10px] font-mono font-medium bg-slate-200/70 text-slate-600 shrink-0">
                          {group.items.length} {group.items.length === 1 ? "entry" : "entries"}
                        </span>

                        {/* References Summary */}
                        <div className="hidden md:flex items-center gap-1 overflow-hidden">
                          {group.uniqueReferences.slice(0, 3).map((ref) => (
                            <span 
                              key={ref} 
                              className="text-[10px] font-mono px-1.5 py-0.2 bg-white border border-slate-200 rounded text-slate-600 truncate max-w-[80px]"
                            >
                              {ref}
                            </span>
                          ))}
                          {group.uniqueReferences.length > 3 && (
                            <span className="text-[9px] font-mono text-slate-400">
                              +{group.uniqueReferences.length - 3}
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Right: Total PCS Consumed for this Day + General Edit Day */}
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="text-[10px] font-mono text-slate-400 uppercase hidden sm:inline">Total:</span>
                        <span className="font-mono font-bold text-xs text-blue-700 bg-blue-50 px-2 py-0.5 rounded-md border border-blue-100">
                          {group.totalQuantity.toLocaleString()} pcs
                        </span>
                        {(onUpdateProductionBatch || onUpdateProduction) && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleOpenDayEdit(group.date, group.items);
                            }}
                            className="px-2 py-1 text-[11px] font-mono font-bold text-slate-600 hover:text-blue-700 bg-white hover:bg-blue-50 border border-slate-200 hover:border-blue-200 rounded-lg transition-colors flex items-center gap-1 cursor-pointer shadow-2xs"
                            title={`Edit all ${group.items.length} records for ${group.date}`}
                          >
                            <Edit2 className="w-3 h-3" />
                            <span className="hidden sm:inline">Edit Day</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Day Dropdown: Table of that day's records */}
                    {isExpanded && (
                      <div className="border-t border-slate-100 bg-white">
                        <div className="overflow-x-auto">
                          <table className="industrial-table">
                            <thead>
                              <tr className="bg-slate-50/70 text-[10px]">
                                <th className="py-2 px-3">Reference Code</th>
                                <th className="py-2 px-3 text-right">Consumed Qty</th>
                                <th className="py-2 px-3">Logged By</th>
                                <th className="py-2 px-3">Notes</th>
                                <th className="py-2 px-3">Timestamp</th>
                                {(onUpdateProduction || onDeleteProduction) && (
                                  <th className="py-2 px-3 text-right">Actions</th>
                                )}
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100 font-medium">
                              {group.items.map((p) => {
                                const formattedDate = formatSystemTime(p.timestamp);

                                return (
                                  <tr key={p.id} className="hover:bg-slate-50/80 transition-colors">
                                    <td className="py-2 px-3 font-mono font-bold text-blue-700 whitespace-nowrap">
                                      <div className="flex items-center gap-1.5">
                                        <span>{p.reference}</span>
                                        {p.status === "edited" && (
                                          <span 
                                            className="px-1.5 py-0.2 rounded text-[9px] font-mono font-bold bg-amber-100 text-amber-800 border border-amber-200"
                                            title="This production record was modified"
                                          >
                                            EDITED
                                          </span>
                                        )}
                                      </div>
                                    </td>
                                    <td className="py-2 px-3 font-mono font-bold text-slate-900 text-xs text-right whitespace-nowrap">
                                      {p.quantity.toLocaleString()} pcs
                                    </td>
                                    <td className="py-2 px-3 text-slate-600 font-sans font-medium text-xs whitespace-nowrap">
                                      {p.operatorName}
                                    </td>
                                    <td className="py-2 px-3 text-slate-500 max-w-[140px] truncate" title={p.notes || ""}>
                                      {p.notes || <span className="text-slate-300 italic">-</span>}
                                    </td>
                                    <td className="py-2 px-3 text-slate-400 font-mono text-[10px] whitespace-nowrap">
                                      {formattedDate}
                                    </td>
                                    {(onUpdateProduction || onDeleteProduction) && (
                                      <td className="py-2 px-3 text-right whitespace-nowrap">
                                        <div className="flex items-center justify-end gap-1">
                                          {onUpdateProduction && (
                                            <button
                                              type="button"
                                              onClick={(e) => {
                                                e.stopPropagation();
                                                handleOpenEdit(p);
                                              }}
                                              className="p-1.5 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors cursor-pointer"
                                              title="Edit Production Record"
                                            >
                                              <Edit2 className="w-3.5 h-3.5" />
                                            </button>
                                          )}
                                          {onDeleteProduction && (
                                            <button
                                              type="button"
                                              onClick={(e) => {
                                                e.stopPropagation();
                                                handleDeleteRecord(p);
                                              }}
                                              className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-colors cursor-pointer"
                                              title="Delete & Revert Stock"
                                            >
                                              <Trash2 className="w-3.5 h-3.5" />
                                            </button>
                                          )}
                                        </div>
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
                  </div>
                );
              })}

              {groupedProductions.length === 0 && (
                <div className="h-64 flex flex-col items-center justify-center text-center text-slate-400 bg-slate-50/40 rounded-xl border border-dashed border-slate-200">
                  <AlertCircle className="w-8 h-8 mb-2 opacity-40 text-slate-500" />
                  <p className="text-xs font-semibold">No production records found</p>
                </div>
              )}
            </div>
          </div>
        </div>

      </div>

      {/* Edit Production Record Modal */}
      <AnimatePresence>
        {editingProduction && (
          <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4">
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              className="bg-white border border-slate-200 rounded-3xl shadow-2xl max-w-lg w-full overflow-hidden flex flex-col"
            >
              {/* Modal Header */}
              <div className="p-5 sm:p-6 bg-slate-50 border-b border-slate-100 flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-2xl bg-blue-100 text-blue-700 flex items-center justify-center shadow-xs">
                    <Edit2 className="w-5 h-5" />
                  </div>
                  <div>
                    <h3 className="text-sm font-bold text-slate-900 font-mono">Edit Production Record</h3>
                    <p className="text-xs text-slate-500 font-mono mt-0.5">
                      Adjust output quantity or reference with automatic stock balancing.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleCloseEdit}
                  className="p-2 text-slate-400 hover:text-slate-700 hover:bg-slate-200/70 rounded-xl transition-colors cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {/* Modal Body Form */}
              <form onSubmit={handleSaveEdit} className="p-5 sm:p-6 space-y-4">
                {editError && (
                  <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 text-xs rounded-xl flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                    <p className="font-medium">{editError}</p>
                  </div>
                )}

                {/* Date */}
                <div>
                  <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">
                    Production Date
                  </label>
                  <div className="relative">
                    <Calendar className="absolute left-3 top-2.5 w-4 h-4 text-slate-400" />
                    <input
                      type="date"
                      value={editDate}
                      onChange={(e) => setEditDate(e.target.value)}
                      className="w-full pl-9 pr-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:border-blue-600 focus:bg-white font-semibold text-slate-900"
                      required
                    />
                  </div>
                </div>

                {/* Reference */}
                <div>
                  <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">
                    Reference
                  </label>
                  <CustomReferenceSelect
                    references={references}
                    value={editReference}
                    onChange={(val) => setEditReference(val)}
                    placeholder="Select Reference..."
                    required
                  />
                  {editingRefObj && (
                    <div className="flex items-center gap-3 text-[11px] font-mono mt-1.5 px-2.5 py-1 bg-slate-50 rounded-lg border border-slate-100 text-slate-600">
                      <span>S2 WIP: <strong className="text-amber-600">{editingRefObj.stock2 || 0}</strong></span>
                      <span>S3 Finished: <strong className="text-emerald-600">{editingRefObj.stock3 || 0}</strong></span>
                    </div>
                  )}
                </div>

                {/* Quantity */}
                <div>
                  <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">
                    Consumed / Produced Quantity (PCS)
                  </label>
                  <div className="relative">
                    <input
                      type="number"
                      min="1"
                      value={editQuantity}
                      onChange={(e) => setEditQuantity(e.target.value)}
                      className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:border-blue-600 focus:bg-white font-mono font-bold text-slate-900"
                      required
                    />
                  </div>
                  {editingProduction && parseInt(editQuantity, 10) !== editingProduction.quantity && !isNaN(parseInt(editQuantity, 10)) && (
                    <div className="text-[10px] font-mono text-blue-600 mt-1 flex items-center gap-1 font-semibold">
                      <span>Diff: {parseInt(editQuantity, 10) - editingProduction.quantity > 0 ? "+" : ""}{parseInt(editQuantity, 10) - editingProduction.quantity} PCS</span>
                      <span className="text-slate-400">(Original: {editingProduction.quantity} PCS)</span>
                    </div>
                  )}
                </div>

                {/* Notes */}
                <div>
                  <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">
                    Shift Notes
                  </label>
                  <input
                    type="text"
                    placeholder="Shift or line notes..."
                    value={editNotes}
                    onChange={(e) => setEditNotes(e.target.value)}
                    className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:border-blue-600 focus:bg-white text-slate-800"
                  />
                </div>

                {/* Reason for Edit */}
                <div>
                  <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">
                    Reason for Modification (Audit Trail)
                  </label>
                  <input
                    type="text"
                    placeholder="e.g. Corrected count typo / adjusted shift log"
                    value={editReason}
                    onChange={(e) => setEditReason(e.target.value)}
                    className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:border-blue-600 focus:bg-white text-slate-800"
                  />
                </div>

                {/* Footer Buttons */}
                <div className="pt-3 border-t border-slate-100 flex items-center justify-end gap-2.5">
                  <button
                    type="button"
                    onClick={handleCloseEdit}
                    disabled={savingEdit}
                    className="px-4 py-2 text-xs font-bold text-slate-600 hover:text-slate-800 hover:bg-slate-100 rounded-xl transition-all cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={savingEdit}
                    className="px-5 py-2 text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 rounded-xl transition-all shadow-xs cursor-pointer flex items-center gap-1.5"
                  >
                    {savingEdit ? (
                      <>
                        <RotateCcw className="w-3.5 h-3.5 animate-spin" />
                        <span>Saving...</span>
                      </>
                    ) : (
                      <>
                        <CheckCircle className="w-3.5 h-3.5" />
                        <span>Save Changes</span>
                      </>
                    )}
                  </button>
                </div>
              </form>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* General Day Edit Modal (Edit Entire Day Selection) */}
      <AnimatePresence>
        {editingDayOriginalDate && (
          <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4">
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              className="bg-white border border-slate-200 rounded-3xl shadow-2xl max-w-2xl w-full max-h-[90vh] overflow-hidden flex flex-col"
            >
              {/* Modal Header */}
              <div className="p-5 sm:p-6 bg-slate-50 border-b border-slate-100 flex items-center justify-between shrink-0">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-2xl bg-blue-100 text-blue-700 flex items-center justify-center shadow-xs">
                    <Calendar className="w-5 h-5" />
                  </div>
                  <div>
                    <h3 className="text-sm font-bold text-slate-900 font-mono">
                      Edit Day Selection ({editingDayOriginalDate})
                    </h3>
                    <p className="text-xs text-slate-500 font-mono mt-0.5">
                      Modify the shared date and adjust all {editingDayEntries.length} {editingDayEntries.length === 1 ? "record" : "records"} for this day.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleCloseDayEdit}
                  className="p-2 text-slate-400 hover:text-slate-700 hover:bg-slate-200/70 rounded-xl transition-colors cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {/* Modal Body Form */}
              <form onSubmit={handleSaveDayEdit} className="flex flex-col flex-1 min-h-0">
                <div className="p-5 sm:p-6 space-y-4 overflow-y-auto flex-1">
                  {dayEditError && (
                    <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 text-xs rounded-xl flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                      <p className="font-medium">{dayEditError}</p>
                    </div>
                  )}

                  {/* Shared Date for Entire Day */}
                  <div className="p-3.5 bg-blue-50/50 border border-blue-100 rounded-2xl space-y-2">
                    <label className="block text-[10px] font-bold text-slate-600 uppercase tracking-wider font-mono">
                      Production Date (Applies to All {editingDayEntries.length} {editingDayEntries.length === 1 ? "Entry" : "Entries"})
                    </label>
                    <div className="flex items-center gap-2">
                      <div className="relative flex-1">
                        <Calendar className="absolute left-3 top-2.5 w-4 h-4 text-slate-400" />
                        <input
                          type="date"
                          value={editingDayDate}
                          onChange={(e) => setEditingDayDate(e.target.value)}
                          className="w-full pl-9 pr-3 py-2 text-xs bg-white border border-slate-200 rounded-xl focus:outline-none focus:border-blue-600 font-semibold text-slate-900"
                          required
                        />
                      </div>
                      <button
                        type="button"
                        onClick={() => setEditingDayDate(getYesterdayString())}
                        className="px-3 py-2 bg-white hover:bg-slate-100 text-slate-700 rounded-xl text-[11px] font-bold transition-all cursor-pointer border border-slate-200"
                      >
                        Yesterday
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingDayDate(getTodayString())}
                        className="px-3 py-2 bg-white hover:bg-slate-100 text-slate-700 rounded-xl text-[11px] font-bold transition-all cursor-pointer border border-slate-200"
                      >
                        Today
                      </button>
                    </div>
                    {editingDayDate && editingDayDate !== editingDayOriginalDate && (
                      <div className="text-[11px] font-mono text-blue-700 font-semibold flex items-center gap-1.5 pt-0.5">
                        <span>Moving entire day:</span>
                        <span className="line-through text-slate-400">{editingDayOriginalDate}</span>
                        <span>→</span>
                        <span className="px-1.5 py-0.5 bg-blue-100 rounded text-blue-800">{editingDayDate}</span>
                      </div>
                    )}
                  </div>

                  {/* All Records in this Day */}
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider font-mono">
                        Day Entries ({editingDayEntries.length})
                      </span>
                      {(() => {
                        const origTotal = editingDayEntries.reduce((s, e) => s + (e.original.quantity || 0), 0);
                        const newTotal = editingDayEntries.reduce((s, e) => {
                          const q = parseInt(e.quantity, 10);
                          return s + (isNaN(q) ? 0 : q);
                        }, 0);
                        const diff = newTotal - origTotal;
                        return (
                          <div className="text-[11px] font-mono font-bold text-slate-600 flex items-center gap-2">
                            <span>Total: <strong className="text-blue-700">{newTotal.toLocaleString()} pcs</strong></span>
                            {diff !== 0 && (
                              <span className={diff > 0 ? "text-emerald-600" : "text-rose-600"}>
                                ({diff > 0 ? "+" : ""}{diff.toLocaleString()})
                              </span>
                            )}
                          </div>
                        );
                      })()}
                    </div>

                    <div className="space-y-2.5">
                      {editingDayEntries.map((entry, idx) => {
                        const parsedQty = parseInt(entry.quantity, 10);
                        const qtyDiff = !isNaN(parsedQty) ? parsedQty - entry.original.quantity : 0;
                        return (
                          <div
                            key={entry.id}
                            className="p-3 bg-slate-50/80 border border-slate-200/80 rounded-xl space-y-2"
                          >
                            <div className="flex items-center justify-between">
                              <span className="text-[10px] font-mono font-bold text-slate-500">
                                #{idx + 1} • Logged by {entry.original.operatorName}
                              </span>
                              {qtyDiff !== 0 && (
                                <span className={`text-[10px] font-mono font-bold ${qtyDiff > 0 ? "text-emerald-600" : "text-rose-600"}`}>
                                  {qtyDiff > 0 ? "+" : ""}{qtyDiff} PCS (orig: {entry.original.quantity})
                                </span>
                              )}
                            </div>

                            <div className="grid grid-cols-12 gap-2 items-start">
                              <div className="col-span-12 sm:col-span-5">
                                <label className="block text-[9px] font-bold text-slate-400 uppercase mb-1 font-mono">
                                  Reference
                                </label>
                                <CustomReferenceSelect
                                  references={references}
                                  value={entry.reference}
                                  onChange={(val) => handleDayEntryChange(entry.id, "reference", val)}
                                  placeholder="Select reference..."
                                  required
                                  size="sm"
                                />
                              </div>

                              <div className="col-span-5 sm:col-span-3">
                                <label className="block text-[9px] font-bold text-slate-400 uppercase mb-1 font-mono">
                                  Qty (PCS)
                                </label>
                                <input
                                  type="number"
                                  min="1"
                                  value={entry.quantity}
                                  onChange={(e) => handleDayEntryChange(entry.id, "quantity", e.target.value)}
                                  className="w-full min-h-[38px] px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-xl focus:outline-none focus:border-blue-600 font-mono font-bold text-slate-900"
                                  required
                                />
                              </div>

                              <div className="col-span-7 sm:col-span-4">
                                <label className="block text-[9px] font-bold text-slate-400 uppercase mb-1 font-mono">
                                  Notes
                                </label>
                                <input
                                  type="text"
                                  placeholder="Notes..."
                                  value={entry.notes}
                                  onChange={(e) => handleDayEntryChange(entry.id, "notes", e.target.value)}
                                  className="w-full min-h-[38px] px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-xl focus:outline-none focus:border-blue-600 text-slate-800"
                                />
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* Reason for Modification */}
                  <div>
                    <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-1">
                      Reason for Modification (Audit Trail)
                    </label>
                    <input
                      type="text"
                      placeholder="e.g. Corrected production date for shift log"
                      value={editingDayReason}
                      onChange={(e) => setEditingDayReason(e.target.value)}
                      className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:border-blue-600 focus:bg-white text-slate-800"
                    />
                  </div>
                </div>

                {/* Footer Buttons */}
                <div className="p-4 sm:px-6 border-t border-slate-100 bg-slate-50/70 flex items-center justify-end gap-2.5 shrink-0">
                  <button
                    type="button"
                    onClick={handleCloseDayEdit}
                    disabled={savingDayEdit}
                    className="px-4 py-2 text-xs font-bold text-slate-600 hover:text-slate-800 hover:bg-slate-200/60 rounded-xl transition-all cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={savingDayEdit}
                    className="px-5 py-2 text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 rounded-xl transition-all shadow-xs cursor-pointer flex items-center gap-1.5"
                  >
                    {savingDayEdit ? (
                      <>
                        <RotateCcw className="w-3.5 h-3.5 animate-spin" />
                        <span>Saving All...</span>
                      </>
                    ) : (
                      <>
                        <CheckCircle className="w-3.5 h-3.5" />
                        <span>Save Day Changes</span>
                      </>
                    )}
                  </button>
                </div>
              </form>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

    </div>
  );
}
