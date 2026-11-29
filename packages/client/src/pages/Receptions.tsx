import { useState } from "react";
import { QualityCheckDialog, type QualityCheckItemInput } from "@/components/receptions/QualityCheckDialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, RotateCcw, Download, Tag } from "lucide-react";
import { toast } from "sonner";
import { api, type SupplierCreditNoteCreateInput, type SupplierInvoiceResponse } from "@/services/api";
import type { QualityCheckCreateInput } from "@/types/api";
import { queryKeys } from "@/lib/queryKeys";
import { useAuth } from "@/context/AuthContext";
import { hasPermission, PERMISSIONS } from "@wsm/common";
import { formatMoney } from "@/lib/formatters";
import { convertToCSV, downloadCSV } from "@/lib/exportUtils";
import { todayInArgentina } from "@/lib/argentinaDate";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { PendingOrdersSection } from "@/components/receptions/PendingOrdersSection";
import { ReceptionForm } from "@/components/receptions/ReceptionForm";
import { ReceptionsHistorySection } from "@/components/receptions/ReceptionsHistorySection";
import { ReturnForm } from "@/components/receptions/ReturnForm";
import { SupplierReturnsSection } from "@/components/receptions/SupplierReturnsSection";
import { SupplierInvoiceForm, type SupplierInvoicePayload } from "@/components/suppliers/SupplierInvoiceForm";
import { SupplierCreditNoteForm } from "@/components/suppliers/SupplierCreditNoteForm";
import { creditPending } from "@/components/suppliers/supplierCredit";
import { PrintableBarcodeLabelsDialog } from "@/components/receptions/PrintableBarcodeLabelsDialog";
import type {
    PendingReceptionOrder,
    ReceptionRecord,
    ReceptionsFilter,
    ReceptionsTab,
    SupplierReturnRecord,
} from "@/components/receptions/types";

type SupplierReturnRaw = Awaited<ReturnType<typeof api.getReturns>>[number];

const EMPTY_RECEPTIONS: ReceptionRecord[] = [];
const EMPTY_RETURNS: SupplierReturnRecord[] = [];
const EMPTY_PENDING_ORDERS: PendingReceptionOrder[] = [];

function readText(value: unknown, fallback = "-"): string {
    return typeof value === "string" && value.length > 0 ? value : fallback;
}

function readIsoDate(value: unknown): string {
    const candidate = typeof value === "string" && value.length > 0 ? value : new Date().toISOString();
    return candidate;
}

function toSupplierReturnRecord(row: SupplierReturnRaw): SupplierReturnRecord {
    return {
        id: readText(row.id, ""),
        return_number: readText(row.return_number),
        supplier_name: readText(row.supplier_name),
        created_at: readIsoDate(row.created_at),
        status: readText(row.status, "draft"),
    };
}

export default function ReceptionsPage() {
    const queryClient = useQueryClient();
    const { user } = useAuth();
    // ADR-029: loading a supplier credit note is purchasing's (the server checks it too).
    const canManageProcurement = hasPermission(user?.role, PERMISSIONS.PROCUREMENT_MANAGE);

    const [filter, setFilter] = useState<ReceptionsFilter>("all");
    const [activeTab, setActiveTab] = useState<ReceptionsTab>("pending");

    const [isCreateDialogOpen, setIsCreateDialogOpen] = useState(false);
    const [isReturnDialogOpen, setIsReturnDialogOpen] = useState(false);
    const [isInvoiceDialogOpen, setIsInvoiceDialogOpen] = useState(false);
    const [prefilledOrderId, setPrefilledOrderId] = useState<string | undefined>(undefined);
    const [prefilledSupplierId, setPrefilledSupplierId] = useState<string | undefined>(undefined);
    const [isQcDialogOpen, setIsQcDialogOpen] = useState(false);
    const [selectedQcReception, setSelectedQcReception] = useState<ReceptionRecord | null>(null);
    const [isQcSubmitting, setIsQcSubmitting] = useState(false);
    const [printingReception, setPrintingReception] = useState<ReceptionRecord | null>(null);
    // ADR-029: la factura cuya nota de crédito del proveedor se está cargando.
    const [creditNoteInvoice, setCreditNoteInvoice] = useState<SupplierInvoiceResponse | null>(null);

    const pendingOrdersQuery = useQuery({
        queryKey: queryKeys.purchaseOrders.pendingReception,
        queryFn: async () => {
            const orders = await api.getPurchaseOrders();
            return orders.filter((order) => order.status === "sent" || order.status === "partial");
        },
        enabled: activeTab === "pending",
    });

    const receptionsQuery = useQuery({
        queryKey: queryKeys.receptions.byFilter(filter),
        queryFn: () => api.getReceptions(filter !== "all" ? { status: filter } : undefined),
        enabled: activeTab === "history",
    });

    const supplierReturnsQuery = useQuery({
        queryKey: queryKeys.supplierReturns.all,
        queryFn: async () => {
            const rows = await api.getReturns();
            return rows.map(toSupplierReturnRecord);
        },
        enabled: activeTab === "returns",
    });

    const supplierInvoicesQuery = useQuery({
        queryKey: ["supplier-invoices"],
        queryFn: () => api.getSupplierInvoices(),
        enabled: activeTab === "invoices",
    });

    const creditNoteBasis = useQuery({
        queryKey: ["supplier-invoices", creditNoteInvoice?.id, "credit-note-basis"],
        queryFn: () => api.getSupplierCreditNoteBasis(creditNoteInvoice!.id),
        enabled: Boolean(creditNoteInvoice),
    });

    const suppliersQuery = useQuery({
        queryKey: queryKeys.suppliers.all,
        queryFn: () => api.getSuppliers(),
        enabled: activeTab === "invoices",
    });

    const createReceptionMutation = useMutation({
        mutationFn: (payload: Parameters<typeof api.createReception>[0]) => api.createReception(payload),
        onSuccess: async () => {
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: queryKeys.receptions.all }),
                queryClient.invalidateQueries({ queryKey: queryKeys.purchaseOrders.all }),
            ]);
        },
    });

    const createReturnMutation = useMutation({
        mutationFn: (payload: Parameters<typeof api.createReturn>[0]) => api.createReturn(payload),
        onSuccess: async () => {
            await queryClient.invalidateQueries({ queryKey: queryKeys.supplierReturns.all });
        },
    });

    const approveReceptionMutation = useMutation({
        mutationFn: (receptionId: string) => api.approveReception(receptionId),
        onSuccess: async () => {
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: queryKeys.receptions.all }),
                queryClient.invalidateQueries({ queryKey: queryKeys.purchaseOrders.all }),
            ]);
        },
    });

    const approveReturnMutation = useMutation({
        mutationFn: (returnId: string) => api.approveReturn(returnId),
        onSuccess: async () => {
            await queryClient.invalidateQueries({ queryKey: queryKeys.supplierReturns.all });
        },
    });

    const createInvoiceMutation = useMutation({
        mutationFn: (payload: Parameters<typeof api.createSupplierInvoice>[0]) => api.createSupplierInvoice(payload),
        onSuccess: async () => {
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: ["supplier-invoices"] }),
                queryClient.invalidateQueries({ queryKey: ["supplier-payments", "pending-invoices"] }),
                queryClient.invalidateQueries({ queryKey: queryKeys.suppliers.all }),
            ]);
        },
    });

    const createCreditNoteMutation = useMutation({
        mutationFn: (payload: SupplierCreditNoteCreateInput) => api.createSupplierCreditNote(payload),
        onError: () => queryClient.invalidateQueries({ queryKey: ["supplier-invoices"] }),
        onSuccess: async () => {
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: ["supplier-invoices"] }),
                queryClient.invalidateQueries({ queryKey: queryKeys.suppliers.all }),
                queryClient.invalidateQueries({ queryKey: ["current-accounts"] }),
                queryClient.invalidateQueries({ queryKey: ["supplier-payments", "pending-invoices"] }),
            ]);
        },
    });

    const receptions = receptionsQuery.data ?? EMPTY_RECEPTIONS;
    const returns = supplierReturnsQuery.data ?? EMPTY_RETURNS;
    const pendingOrders = pendingOrdersQuery.data ?? EMPTY_PENDING_ORDERS;

    const activeQuery =
        activeTab === "history"
            ? receptionsQuery
            : activeTab === "returns"
                ? supplierReturnsQuery
                : activeTab === "invoices"
                    ? supplierInvoicesQuery
                    : pendingOrdersQuery;
    const loading = activeQuery.isLoading;
    const hasLoadError = activeQuery.isError;

    function retryActiveQuery() {
        if (activeTab === "history") {
            void receptionsQuery.refetch();
            return;
        }
        if (activeTab === "returns") {
            void supplierReturnsQuery.refetch();
            return;
        }
        if (activeTab === "invoices") {
            void supplierInvoicesQuery.refetch();
            return;
        }
        void pendingOrdersQuery.refetch();
    }

    async function handleCreateReception(data: Parameters<typeof api.createReception>[0]) {
        try {
            await createReceptionMutation.mutateAsync(data);
            toast.success("Recepción registrada correctamente");
            setIsCreateDialogOpen(false);
            setPrefilledOrderId(undefined);
            setPrefilledSupplierId(undefined);
        } catch {
            // El manejo global de React Query ya informa el error.
        }
    }

    async function handleCreateReturn(data: Parameters<typeof api.createReturn>[0]) {
        try {
            await createReturnMutation.mutateAsync(data);
            toast.success("Devolución registrada en borrador");
            setIsReturnDialogOpen(false);
        } catch {
            // El manejo global de React Query ya informa el error.
        }
    }

    async function handleQcSubmit(qcItems: QualityCheckItemInput[], qcNotes: string) {
        if (!selectedQcReception) return;
        setIsQcSubmitting(true);
        try {
            for (const item of qcItems) {
                let result: "pass" | "fail" | "conditional" = "pass";
                if (item.quantityFailed === item.quantityReceived) {
                    result = "fail";
                } else if (item.quantityFailed > 0) {
                    result = "conditional";
                }

                const payload: QualityCheckCreateInput = {
                    reception_id: selectedQcReception.id,
                    product_id: item.productId,
                    result,
                    quantity_checked: item.quantityReceived,
                    quantity_passed: item.quantityPassed,
                    quantity_failed: item.quantityFailed,
                    action_taken: "approve",
                };

                if (item.defectDescription) {
                    payload.defect_description = item.defectDescription;
                }
                if (qcNotes) {
                    payload.notes = qcNotes;
                }

                await api.createQualityCheck(payload);
            }

            await approveReceptionMutation.mutateAsync(selectedQcReception.id);

            toast.success("Control de calidad y remito procesados con éxito", {
                description: `${selectedQcReception.reception_number} fue aprobado y el stock se actualizó.`,
            });
            setIsQcDialogOpen(false);
            setSelectedQcReception(null);
        } catch {
            // El ruteo de errores de react-query ya informa al usuario.
        } finally {
            setIsQcSubmitting(false);
        }
    }

    async function handleApproveReturn(id: string, returnNumber: string) {
        try {
            await approveReturnMutation.mutateAsync(id);
            toast.success("Devolución aprobada", {
                description: `${returnNumber} fue procesada correctamente.`,
            });
        } catch {
            // El manejo global de React Query ya informa el error.
        }
    }

    async function handleCreateSupplierInvoice(data: SupplierInvoicePayload) {
        try {
            const result = await createInvoiceMutation.mutateAsync(data);
            toast.success("Factura registrada correctamente", {
                description: "Se actualizó el saldo del proveedor y el Libro IVA Compras contable.",
            });
            setIsInvoiceDialogOpen(false);
            await queryClient.invalidateQueries({ queryKey: ["supplier-invoices"] });
            return result;
        } catch {
            // El manejo global de React Query ya informa el error.
        }
    }

    async function handleCreateCreditNote(data: SupplierCreditNoteCreateInput) {
        const result = await createCreditNoteMutation.mutateAsync(data);
        const parts = [`Saldó ${formatMoney(result.applied_amount)} de lo que faltaba recibir.`];
        if (result.holding_result > 0) parts.push(`${formatMoney(result.holding_result)} de más se registraron a favor, como mejor precio.`);
        if (result.credit_left > 0) parts.push(`Faltan ${formatMoney(result.credit_left)} por recibir.`);
        toast.success("Nota de crédito registrada", { description: parts.join(" ") });
        setCreditNoteInvoice(null);
    }

    const handleExportLibroIVACompras = async () => {
        try {
            const records = await api.getIVACompras();
            if (records.length === 0) {
                toast.warning("No hay comprobantes de compra aprobados para exportar.");
                return;
            }

            // Numbers, comprobante numbers and names typed by people: every text cell is quoted and
            // neutralized against formulas (exportUtils); the amounts stay numbers (negative ones too).
            const money = (value: number | string) => Math.round(Number(value || 0) * 100) / 100;
            const rows = records.map((r) => ({
                date: new Date(r.date).toLocaleDateString("es-AR"),
                type: r.type,
                number: r.number,
                tax_id: r.tax_id,
                supplier_name: r.supplier_name,
                subtotal: money(r.subtotal),
                iva: money(r.iva),
                total: money(r.total),
            }));
            const csvContent = convertToCSV(rows, [
                { key: "date", label: "Fecha" },
                { key: "type", label: "Tipo de comprobante" },
                { key: "number", label: "Número" },
                { key: "tax_id", label: "CUIT del proveedor" },
                { key: "supplier_name", label: "Proveedor / Razón social" },
                { key: "subtotal", label: "Neto gravado" },
                { key: "iva", label: "IVA crédito fiscal" },
                { key: "total", label: "Total" },
            ], { separator: ";" });
            downloadCSV(`libro_iva_compras_${todayInArgentina()}.csv`, csvContent);
            toast.success("Libro IVA Compras exportado con éxito");
        } catch {
            toast.error("Error al exportar Libro IVA Compras");
        }
    };

    return (
        <div className="space-y-6 p-6">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div>
                    <h1 className="text-3xl font-bold text-foreground">Mercadería entrante</h1>
                    <p className="mt-1 text-muted-foreground">Gestión de recepciones, devoluciones y facturas de compra.</p>
                </div>

                <div className="flex flex-col gap-2 sm:flex-row w-full sm:w-auto">
                    <button
                        onClick={handleExportLibroIVACompras}
                        className="flex w-full items-center justify-center gap-2 rounded-lg bg-muted text-foreground border border-border px-4 py-2 hover:bg-muted/80 transition sm:w-auto font-medium"
                    >
                        <Download className="h-5 w-5" />
                        Exportar Libro IVA
                    </button>

                    <button
                        onClick={() => {
                            const latest = receptions[0] || (receptionsQuery.data && receptionsQuery.data[0]);
                            if (latest) {
                                setPrintingReception(latest);
                            } else {
                                toast.info("No hay recepciones registradas para etiquetar");
                            }
                        }}
                        className="flex w-full items-center justify-center gap-2 rounded-lg border border-border bg-card px-4 py-2 text-card-foreground transition hover:bg-muted font-medium sm:w-auto"
                        title="Imprimir lote de etiquetas de códigos de barras EAN-13"
                    >
                        <Tag className="h-5 w-5 text-blue-600 dark:text-blue-400" />
                        Imprimir Etiquetas
                    </button>

                    <button
                        onClick={() => {
                            if (activeTab === "returns") {
                                setIsReturnDialogOpen(true);
                                return;
                            }
                            if (activeTab === "invoices") {
                                setIsInvoiceDialogOpen(true);
                                return;
                            }
                            setPrefilledOrderId(undefined);
                            setPrefilledSupplierId(undefined);
                            setIsCreateDialogOpen(true);
                        }}
                        className={`flex w-full items-center justify-center gap-2 rounded-lg px-4 py-2 text-white transition sm:w-auto ${
                            activeTab === "returns" ? "bg-red-600 hover:bg-red-700" :
                            activeTab === "invoices" ? "bg-emerald-600 hover:bg-emerald-700" : "bg-blue-600 hover:bg-blue-700"
                        }`}
                    >
                        {activeTab === "returns" ? <RotateCcw className="h-5 w-5" /> : <Plus className="h-5 w-5" />}
                        {activeTab === "returns" ? "Nueva devolucion" :
                         activeTab === "invoices" ? "Nueva factura" : "Nueva recepción"}
                    </button>
                </div>
            </div>

            <div className="flex gap-1 overflow-x-auto border-b border-border">
                <button
                    onClick={() => setActiveTab("pending")}
                    className={`shrink-0 px-6 py-3 text-sm font-medium ${
                        activeTab === "pending" ? "border-b-2 border-primary text-primary font-bold" : "text-muted-foreground hover:text-foreground"
                    }`}
                >
                    Pedidos pendientes
                </button>
                <button
                    onClick={() => setActiveTab("history")}
                    className={`shrink-0 px-6 py-3 text-sm font-medium ${
                        activeTab === "history" ? "border-b-2 border-blue-600 text-blue-600" : "text-slate-600 hover:text-slate-800"
                    }`}
                >
                    Historial (Remitos)
                </button>
                <button
                    onClick={() => setActiveTab("invoices")}
                    className={`shrink-0 px-6 py-3 text-sm font-medium ${
                        activeTab === "invoices" ? "border-b-2 border-emerald-600 text-emerald-600" : "text-slate-600 hover:text-slate-800"
                    }`}
                >
                    Facturas de Compra
                </button>
                <button
                    onClick={() => setActiveTab("returns")}
                    className={`shrink-0 px-6 py-3 text-sm font-medium ${
                        activeTab === "returns" ? "border-b-2 border-red-600 text-red-600" : "text-slate-600 hover:text-slate-800"
                    }`}
                >
                    Devoluciones
                </button>
            </div>

            {hasLoadError ? (
                <div className="flex flex-col gap-2 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800 md:flex-row md:items-center md:justify-between">
                    <span>No pudimos cargar los datos de esta sección. Reintenta para actualizar la vista.</span>
                    <button
                        type="button"
                        onClick={retryActiveQuery}
                        className="rounded border border-red-300 px-3 py-1 font-medium text-red-700 transition hover:bg-red-100"
                    >
                        Reintentar
                    </button>
                </div>
            ) : null}

            {loading ? (
                <div className="flex h-48 items-center justify-center">
                    <div className="h-8 w-8 animate-spin rounded-full border-b-2 border-blue-600" />
                </div>
            ) : null}

            {!loading && activeTab === "pending" ? (
                <PendingOrdersSection
                    pendingOrders={pendingOrders}
                    onStartReception={(order) => {
                        setPrefilledOrderId(order.id);
                        setPrefilledSupplierId(order.supplier_id);
                        setIsCreateDialogOpen(true);
                    }}
                />
            ) : null}

            {!loading && activeTab === "returns" ? (
                <SupplierReturnsSection
                    returns={returns}
                    approving={approveReturnMutation.isPending}
                    onApproveReturn={(id, returnNumber) => {
                        void handleApproveReturn(id, returnNumber);
                    }}
                />
            ) : null}

            {!loading && activeTab === "history" ? (
                <ReceptionsHistorySection
                    receptions={receptions}
                    filter={filter}
                    approving={approveReceptionMutation.isPending || isQcSubmitting}
                    onFilterChange={setFilter}
                    onApproveReception={(reception) => {
                        setSelectedQcReception(reception);
                        setIsQcDialogOpen(true);
                    }}
                    onPrintLabels={(reception) => setPrintingReception(reception)}
                />
            ) : null}

            {!loading && activeTab === "invoices" ? (
                <div className="border rounded-md bg-white dark:bg-slate-950">
                    <div className="overflow-x-auto">
                        <table className="min-w-full divide-y divide-slate-200 dark:divide-slate-800 text-sm">
                            <thead className="bg-slate-50 dark:bg-slate-900">
                                <tr>
                                    <th className="px-6 py-3 text-left font-semibold text-slate-500 dark:text-slate-400">Tipo / Nro</th>
                                    <th className="px-6 py-3 text-left font-semibold text-slate-500 dark:text-slate-400">Fecha Emisión</th>
                                    <th className="px-6 py-3 text-left font-semibold text-slate-500 dark:text-slate-400">Proveedor</th>
                                    <th className="px-6 py-3 text-left font-semibold text-slate-500 dark:text-slate-400">Vínculos</th>
                                    <th className="px-6 py-3 text-right font-semibold text-slate-500 dark:text-slate-400">Neto</th>
                                    <th className="px-6 py-3 text-right font-semibold text-slate-500 dark:text-slate-400">IVA</th>
                                    <th className="px-6 py-3 text-right font-semibold text-slate-500 dark:text-slate-400">Total</th>
                                    <th className="px-6 py-3 text-right font-semibold text-slate-500 dark:text-slate-400"><abbr title="Nota de crédito" className="no-underline">NC</abbr> a recibir</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                                {(supplierInvoicesQuery.data || []).map((inv) => (
                                    <tr key={inv.id} className="hover:bg-slate-50 dark:hover:bg-slate-900 transition-colors">
                                        <td className="px-6 py-4 font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                                            Factura {inv.invoice_type} <span className="text-slate-500 font-normal">#{inv.invoice_number}</span>
                                        </td>
                                        <td className="px-6 py-4 text-slate-600 dark:text-slate-400 whitespace-nowrap">
                                            {new Date(inv.issue_date).toLocaleDateString("es-AR")}
                                        </td>
                                        <td className="px-6 py-4 text-slate-900 dark:text-slate-100 whitespace-nowrap">
                                            <div className="font-semibold text-slate-900 dark:text-slate-100">{inv.supplier_name}</div>
                                            <div className="text-xs text-slate-500 font-mono">{inv.supplier_tax_id}</div>
                                        </td>
                                        <td className="px-6 py-4 text-slate-600 dark:text-slate-400 whitespace-nowrap">
                                            <div className="flex flex-col gap-0.5 text-xs text-slate-600 dark:text-slate-400">
                                                {inv.reception_number && <span>Remito: {inv.reception_number}</span>}
                                                {inv.po_number && <span className="text-[10px] font-mono text-slate-500">OC: {inv.po_number}</span>}
                                                {!inv.reception_number && !inv.po_number && <span className="text-slate-400 italic">Directa</span>}
                                            </div>
                                        </td>
                                        <td className="px-6 py-4 text-right text-foreground font-mono whitespace-nowrap">
                                            {formatMoney(inv.net_amount)}
                                        </td>
                                        <td className="px-6 py-4 text-right text-foreground font-mono whitespace-nowrap">
                                            {formatMoney(inv.vat_amount)}
                                        </td>
                                        <td className="px-6 py-4 text-right font-bold text-emerald-600 dark:text-emerald-400 font-mono whitespace-nowrap">
                                            {formatMoney(inv.total_amount)}
                                        </td>
                                        <td className="px-6 py-4 text-right whitespace-nowrap">
                                            {creditPending(inv) > 0 ? (
                                                <div className="flex flex-col items-end gap-1">
                                                    <span className="font-mono text-amber-800 dark:text-amber-300">{formatMoney(creditPending(inv))}</span>
                                                    {canManageProcurement ? <button
                                                        type="button"
                                                        onClick={() => setCreditNoteInvoice(inv)}
                                                        aria-label={`Cargar NC de la factura ${inv.invoice_type} ${inv.invoice_number}`}
                                                        className="min-h-11 rounded border border-border px-3 text-xs font-medium hover:bg-muted lg:min-h-8"
                                                    >
                                                        Cargar NC
                                                    </button> : null}
                                                </div>
                                            ) : Number(inv.credit_expected_amount || 0) > 0 ? (
                                                <span className="text-xs text-muted-foreground">NC recibida</span>
                                            ) : (
                                                <span className="text-muted-foreground" aria-label="Sin nota de crédito a recibir">—</span>
                                            )}
                                        </td>
                                    </tr>
                                ))}
                                {(supplierInvoicesQuery.data || []).length === 0 && (
                                    <tr>
                                        <td colSpan={8} className="px-6 py-12 text-center text-muted-foreground">
                                            No hay facturas de proveedor registradas.
                                        </td>
                                    </tr>
                                )}
                            </tbody>
                        </table>
                    </div>
                </div>
            ) : null}

            <Dialog open={isCreateDialogOpen} onOpenChange={setIsCreateDialogOpen}>
                <DialogContent className="w-[95vw] max-h-[92vh] overflow-y-auto sm:max-w-4xl">
                    <DialogHeader>
                        <DialogTitle>Registrar ingreso de mercadería</DialogTitle>
                        <DialogDescription>Confirma cantidades recibidas y estado de cada ítem.</DialogDescription>
                    </DialogHeader>
                    <ReceptionForm
                        onSubmit={handleCreateReception}
                        onCancel={() => setIsCreateDialogOpen(false)}
                        {...(prefilledOrderId ? { initialOrderId: prefilledOrderId } : {})}
                        {...(prefilledSupplierId ? { initialSupplierId: prefilledSupplierId } : {})}
                    />
                </DialogContent>
            </Dialog>

            <Dialog open={isInvoiceDialogOpen} onOpenChange={setIsInvoiceDialogOpen}>
                <DialogContent className="w-[95vw] max-h-[92vh] overflow-y-auto sm:max-w-4xl">
                    <DialogHeader>
                        <DialogTitle>Cargar Factura de Proveedor</DialogTitle>
                        <DialogDescription>Registra el comprobante impositivo de compra y actualiza la deuda del proveedor.</DialogDescription>
                    </DialogHeader>
                    <SupplierInvoiceForm
                        suppliers={suppliersQuery.data ?? []}
                        onSubmit={handleCreateSupplierInvoice}
                        onCancel={() => setIsInvoiceDialogOpen(false)}
                    />
                </DialogContent>
            </Dialog>

            <Dialog open={Boolean(creditNoteInvoice)} onOpenChange={(open) => { if (!open) setCreditNoteInvoice(null); }}>
                <DialogContent className="w-[95vw] max-h-[92vh] overflow-y-auto sm:max-w-2xl">
                    <DialogHeader>
                        <DialogTitle>Nota de crédito del proveedor</DialogTitle>
                        <DialogDescription>
                            Registrá la nota de crédito por las unidades que la factura cobró de más. Baja la deuda con el proveedor.
                        </DialogDescription>
                    </DialogHeader>
                    {creditNoteInvoice && creditNoteBasis.isError ? (
                        <div role="alert" className="space-y-2">
                            <p>No se pudo cargar el detalle de la factura y sus notas anteriores.</p>
                            <Button type="button" variant="outline" onClick={() => void creditNoteBasis.refetch()}>Reintentar</Button>
                        </div>
                    ) : creditNoteInvoice && creditNoteBasis.data ? (
                        <SupplierCreditNoteForm
                            key={creditNoteInvoice.id}
                            invoice={creditNoteInvoice}
                            basis={creditNoteBasis.data}
                            onSubmit={handleCreateCreditNote}
                            onCancel={() => setCreditNoteInvoice(null)}
                        />
                    ) : <p role="status">Cargando el detalle de la factura…</p>}
                </DialogContent>
            </Dialog>

            <Dialog open={isReturnDialogOpen} onOpenChange={setIsReturnDialogOpen}>
                <DialogContent className="w-[95vw] max-h-[92vh] overflow-y-auto sm:max-w-4xl">
                    <DialogHeader>
                        <DialogTitle>Nueva devolución a proveedor</DialogTitle>
                        <DialogDescription>Registra la salida de mercadería y su motivo.</DialogDescription>
                    </DialogHeader>
                    <ReturnForm onSubmit={handleCreateReturn} onCancel={() => setIsReturnDialogOpen(false)} />
                </DialogContent>
            </Dialog>

            <QualityCheckDialog
                key={selectedQcReception?.id || "none"}
                reception={selectedQcReception}
                open={isQcDialogOpen}
                onClose={() => {
                    setIsQcDialogOpen(false);
                    setSelectedQcReception(null);
                }}
                onSubmit={handleQcSubmit}
                submitting={isQcSubmitting}
            />

            <PrintableBarcodeLabelsDialog
                open={Boolean(printingReception)}
                onOpenChange={(open) => {
                    if (!open) setPrintingReception(null);
                }}
                reception={printingReception}
            />
        </div>
    );
}
