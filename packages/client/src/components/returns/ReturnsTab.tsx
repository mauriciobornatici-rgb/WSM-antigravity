import { useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Plus } from "lucide-react"
import { toast } from "sonner"
import { api } from "@/services/api"
import { queryKeys } from "@/lib/queryKeys"
import { showErrorToast } from "@/lib/errorHandling"
import { formatMoney } from "@/lib/formatters"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { QueryErrorBanner, QueryLoadingState } from "./QueryStates"
import { mapClientReturnRows, returnChannelLabel, returnItemsSummary, returnStatusLabel, returnsToStockDamaged, RETURN_ITEM_CONDITIONS, RETURN_REASONS } from "./helpers"
import { RefundReturnDialog } from "./RefundReturnDialog"
import type { ClientReturnRow, ReturnFormItem, OrderReturnSourceItem } from "@/types/returns"
import type { Client } from "@/types"
import { useAuth } from "@/context/AuthContext"
import { hasPermission, PERMISSIONS } from "@wsm/common"

const EMPTY_CLIENTS: Client[] = []
const EMPTY_CLIENT_RETURNS: ClientReturnRow[] = []

export function ReturnsTab() {
    const queryClient = useQueryClient()

    const [createOpen, setCreateOpen] = useState(false)
    const [clientId, setClientId] = useState("")
    const [orderId, setOrderId] = useState("")
    const [reason, setReason] = useState("")
    const [channel, setChannel] = useState<"counter" | "shipment">("counter")
    const [refundShipping, setRefundShipping] = useState(false)
    const [returnItems, setReturnItems] = useState<ReturnFormItem[]>([])

    const returnsQuery = useQuery({
        queryKey: queryKeys.clientReturns.all,
        queryFn: async () => mapClientReturnRows(await api.getClientReturns()),
    })

    const clientsQuery = useQuery({
        queryKey: queryKeys.clients.all,
        queryFn: () => api.getClients(),
    })

    // Los pedidos solo hacen falta para cargar una devolución: se piden al abrir el diálogo.
    const ordersQuery = useQuery({
        queryKey: queryKeys.orders.all,
        queryFn: () => api.getOrders(),
        enabled: createOpen,
    })

    const createReturnMutation = useMutation({
        mutationFn: (payload: Parameters<typeof api.createClientReturn>[0]) => api.createClientReturn(payload),
        onSuccess: async () => {
            await queryClient.invalidateQueries({ queryKey: queryKeys.clientReturns.all })
        },
    })

    const { user } = useAuth()
    // Aprobar, rechazar o anular es de gerente o administrador; registrar, de quien atiende.
    const canDecide = hasPermission(user?.role, PERMISSIONS.RETURNS_APPROVE)
    const [decision, setDecision] = useState<{ id: string; kind: "reject" | "cancel" } | null>(null)
    const [decisionReason, setDecisionReason] = useState("")
    const [decisionError, setDecisionError] = useState("")
    const [approving, setApproving] = useState<ClientReturnRow | null>(null)
    const [refunding, setRefunding] = useState<ClientReturnRow | null>(null)
    const canRefund = hasPermission(user?.role, PERMISSIONS.CASH_MANAGE) || hasPermission(user?.role, PERMISSIONS.ACCOUNTING_MANAGE)

    const closeReturnMutation = useMutation({
        mutationFn: ({ id, kind, reason }: { id: string; kind: "reject" | "cancel"; reason: string }) =>
            kind === "reject" ? api.rejectClientReturn(id, reason) : api.cancelClientReturn(id, reason),
        onSuccess: async () => {
            await queryClient.invalidateQueries({ queryKey: queryKeys.clientReturns.all })
        },
    })

    const approveReturnMutation = useMutation({
        mutationFn: (id: string) => api.approveClientReturn(id),
        onSuccess: async () => {
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: queryKeys.clientReturns.all }),
                queryClient.invalidateQueries({ queryKey: queryKeys.creditNotes.all }),
            ])
        },
    })

    const returns = returnsQuery.data ?? EMPTY_CLIENT_RETURNS
    const clients = clientsQuery.data ?? EMPTY_CLIENTS
    // Solo se devuelve lo que ya salió: pedidos despachados, entregados o completados.
    const orders = (ordersQuery.data ?? []).filter((order) => ["dispatched", "delivered", "completed"].includes(order.status))

    const loading = returnsQuery.isLoading
    const hasLoadError = returnsQuery.isError || clientsQuery.isError || ordersQuery.isError
    const damagedToStock = returnItems.some(returnsToStockDamaged)

    function updateReturnItem(index: number, patch: Partial<ReturnFormItem>) {
        setReturnItems((current) => current.map((item, position) => (position === index ? { ...item, ...patch } : item)))
    }

    function handleOrderChange(nextOrderId: string) {
        setOrderId(nextOrderId)
        setRefundShipping(false)
        if (!nextOrderId) {
            setReturnItems([])
            setClientId("")
            return
        }

        const order = orders.find((o) => o.id === nextOrderId)
        if (order && order.items) {
            const items = order.items.map((i: OrderReturnSourceItem): ReturnFormItem => ({
                product_id: i.product_id,
                product_name: i.product_name || i.product?.name || "Producto desconocido",
                quantity: 0,
                max_quantity: i.quantity,
                condition_status: "sellable",
                unit_price: i.unit_price || 0,
            }))
            setReturnItems(items)
            if (order.client_id) {
                setClientId(order.client_id)
            }
        }
    }

    async function handleCreateReturn() {
        const validItems = returnItems.filter((i) => i.quantity > 0)
        if (!orderId || validItems.length === 0) {
            toast.error("Elegí el pedido e indicá cuántas unidades vuelven de al menos un producto.")
            return
        }
        if (validItems.some((item) => !item.reason_code || !item.item_condition)) {
            toast.error("Indicá por qué lo devuelve y en qué estado volvió cada producto.")
            return
        }
        if (validItems.some(returnsToStockDamaged)) {
            toast.error("Un producto dañado o con falla no puede volver al stock: elegí otro destino.")
            return
        }
        try {
            const selectedClient = clients.find((client) => client.id === clientId)
            const payload: Parameters<typeof api.createClientReturn>[0] = {
                order_id: orderId,
                customer_name: selectedClient?.name || "Consumidor final",
                reason,
                channel,
                refund_shipping: refundShipping,
                items: validItems.map((i) => ({
                    product_id: i.product_id,
                    quantity: i.quantity,
                    condition_status: i.condition_status,
                    unit_price: i.unit_price,
                    ...(i.reason_code ? { reason_code: i.reason_code } : {}),
                    ...(i.item_condition ? { item_condition: i.item_condition } : {}),
                })),
            }
            if (clientId) payload.client_id = clientId

            await createReturnMutation.mutateAsync(payload)
            toast.success("Devolución registrada")
            setCreateOpen(false)
            setClientId("")
            setOrderId("")
            setReturnItems([])
            setReason("")
            setRefundShipping(false)
        } catch (error) {
            showErrorToast("No se pudo registrar la devolución", error)
        }
    }

    async function handleApproveReturn(id: string) {
        try {
            await approveReturnMutation.mutateAsync(id)
            toast.success("Devolución aprobada")
            setApproving(null)
        } catch (error) {
            showErrorToast("No se pudo aprobar la devolución", error)
        }
    }

    async function handleCloseReturn() {
        if (!decision) return
        const reason = decisionReason.trim()
        if (reason.length < 3) {
            setDecisionError("Escribí el motivo (al menos 3 letras).")
            return
        }
        try {
            await closeReturnMutation.mutateAsync({ ...decision, reason })
            toast.success(decision.kind === "reject" ? "Devolución rechazada" : "Devolución anulada")
            setDecision(null)
            setDecisionReason("")
            setDecisionError("")
        } catch (error) {
            showErrorToast("No se pudo guardar la decisión", error)
        }
    }

    function retry() {
        void Promise.all([returnsQuery.refetch(), clientsQuery.refetch(), ordersQuery.refetch()])
    }

    return (
        <Card>
            <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <CardTitle>Devoluciones de clientes</CardTitle>
                <Button className="w-full sm:w-auto" onClick={() => setCreateOpen(true)}>
                    <Plus className="mr-2 h-4 w-4" />
                    Nueva devolución
                </Button>
            </CardHeader>
            <CardContent className="space-y-4">
                {hasLoadError ? <QueryErrorBanner onRetry={retry} /> : null}
                {loading ? <QueryLoadingState /> : null}

                {!loading ? (
                    <div className="overflow-x-auto">
                        <Table className="min-w-[860px]">
                            <TableHeader>
                                <TableRow>
                                    <TableHead>Fecha</TableHead>
                                    <TableHead>Cliente</TableHead>
                                    <TableHead>Por qué volvió</TableHead>
                                    <TableHead>Estado</TableHead>
                                    <TableHead className="text-right">Importe</TableHead>
                                    <TableHead className="text-right">Reintegrado</TableHead>
                                    <TableHead className="text-right">Acciones</TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {returns.length === 0 && !returnsQuery.isError ? (
                                    <TableRow>
                                        <TableCell colSpan={7} className="h-20 text-center text-muted-foreground">
                                            Todavía no hay devoluciones. Cargá una con "Nueva devolución".
                                        </TableCell>
                                    </TableRow>
                                ) : (
                                    returns.map((row) => {
                                        const remaining = Math.round((row.total_amount - row.refunded_amount) * 100) / 100
                                        const summary = returnItemsSummary(row.items)
                                        return (
                                        <TableRow key={row.id}>
                                            <TableCell>
                                                {new Date(row.created_at).toLocaleDateString("es-AR", { timeZone: "America/Argentina/Buenos_Aires" })}
                                                <span className="block text-xs text-muted-foreground">{returnChannelLabel(row.channel)}</span>
                                            </TableCell>
                                            <TableCell>
                                                {row.client_name}
                                                {row.received_by_name ? <span className="block text-xs text-muted-foreground">Recibió: {row.received_by_name}</span> : null}
                                            </TableCell>
                                            <TableCell>
                                                {summary || row.reason || "Sin indicar"}
                                                {summary && row.reason ? <span className="block text-xs text-muted-foreground">{row.reason}</span> : null}
                                            </TableCell>
                                            <TableCell>
                                                <Badge variant={row.status === "approved" ? "default" : "outline"}>
                                                    {returnStatusLabel(row.status)}
                                                </Badge>
                                                {row.closed_reason ? <span className="mt-1 block text-xs text-muted-foreground">{row.closed_reason}</span> : null}
                                            </TableCell>
                                            <TableCell className="text-right font-mono font-bold">
                                                {formatMoney(row.total_amount)}
                                            </TableCell>
                                            <TableCell className="text-right font-mono">
                                                {row.status === "approved" ? (
                                                    <>
                                                        {formatMoney(row.refunded_amount)}
                                                        {remaining > 0 ? <span className="block text-xs font-sans text-muted-foreground">{formatMoney(remaining)} sin reintegrar</span> : null}
                                                    </>
                                                ) : "-"}
                                            </TableCell>
                                            <TableCell className="text-right">
                                                {row.status === "pending" && canDecide ? (
                                                    <div className="flex flex-wrap justify-end gap-2">
                                                        <Button size="sm" variant="outline" className="min-h-11 lg:min-h-8" aria-label={`Aprobar la devolución de ${row.client_name}`} onClick={() => setApproving(row)}>
                                                            Aprobar
                                                        </Button>
                                                        <Button size="sm" variant="outline" className="min-h-11 lg:min-h-8" aria-label={`Rechazar la devolución de ${row.client_name}`} onClick={() => setDecision({ id: row.id, kind: "reject" })}>
                                                            Rechazar
                                                        </Button>
                                                        <Button size="sm" variant="ghost" className="min-h-11 lg:min-h-8" aria-label={`Anular la devolución de ${row.client_name}`} onClick={() => setDecision({ id: row.id, kind: "cancel" })}>
                                                            Anular
                                                        </Button>
                                                    </div>
                                                ) : row.status === "pending" ? (
                                                    <span className="text-xs text-muted-foreground">La aprueba un gerente</span>
                                                ) : row.status === "approved" && remaining > 0 && canRefund ? (
                                                    <Button size="sm" variant="outline" className="min-h-11 lg:min-h-8" aria-label={`Reintegrar la devolución de ${row.client_name}`} onClick={() => setRefunding(row)}>
                                                        Reintegrar
                                                    </Button>
                                                ) : null}
                                            </TableCell>
                                        </TableRow>
                                        )
                                    })
                                )}
                            </TableBody>
                        </Table>
                    </div>
                ) : null}
            </CardContent>

            <RefundReturnDialog row={refunding} onClose={() => setRefunding(null)} />

            <Dialog open={Boolean(approving)} onOpenChange={(open) => { if (!open) setApproving(null) }}>
                <DialogContent className="sm:max-w-md">
                    <DialogHeader>
                        <DialogTitle>Aprobar la devolución</DialogTitle>
                        <DialogDescription>
                            {approving
                                ? `Devolución de ${approving.client_name}. Se genera la nota de crédito y cada unidad va al destino indicado (stock, proveedor o pérdida). No se puede deshacer.`
                                : ""}
                        </DialogDescription>
                    </DialogHeader>
                    <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                        <Button variant="outline" className="h-11 lg:h-9" onClick={() => setApproving(null)}>Volver</Button>
                        <Button className="h-11 lg:h-9" disabled={approveReturnMutation.isPending} onClick={() => { if (approving) void handleApproveReturn(approving.id) }}>
                            {approveReturnMutation.isPending ? "Aprobando…" : "Aprobar"}
                        </Button>
                    </div>
                </DialogContent>
            </Dialog>

            <Dialog open={Boolean(decision)} onOpenChange={(open) => { if (!open) { setDecision(null); setDecisionReason(""); setDecisionError("") } }}>
                <DialogContent className="sm:max-w-md">
                    <DialogHeader>
                        <DialogTitle>{decision?.kind === "reject" ? "Rechazar la devolución" : "Anular la devolución"}</DialogTitle>
                        <DialogDescription>
                            {decision?.kind === "reject"
                                ? "No se le acepta al cliente. No mueve stock ni genera nota de crédito."
                                : "Se cargó por error. No mueve stock ni genera nota de crédito."}
                        </DialogDescription>
                    </DialogHeader>
                    <form className="space-y-4" noValidate onSubmit={(event) => { event.preventDefault(); void handleCloseReturn() }}>
                        <div className="space-y-2">
                            <Label htmlFor="return-decision-reason">Motivo *</Label>
                            <Input
                                id="return-decision-reason"
                                className="h-11 lg:h-9"
                                value={decisionReason}
                                onChange={(event) => { setDecisionReason(event.target.value); setDecisionError("") }}
                                maxLength={500}
                                aria-required="true"
                                aria-invalid={Boolean(decisionError)}
                                aria-describedby={decisionError ? "return-decision-error" : undefined}
                            />
                            {decisionError ? <p id="return-decision-error" role="alert" className="text-sm text-destructive">{decisionError}</p> : null}
                        </div>
                        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                            <Button type="button" variant="outline" className="h-11 lg:h-9" onClick={() => { setDecision(null); setDecisionReason(""); setDecisionError("") }}>Volver</Button>
                            <Button type="submit" variant="destructive" className="h-11 lg:h-9" disabled={closeReturnMutation.isPending}>
                                {closeReturnMutation.isPending ? "Guardando…" : decision?.kind === "reject" ? "Rechazar" : "Anular"}
                            </Button>
                        </div>
                    </form>
                </DialogContent>
            </Dialog>
            <Dialog open={createOpen} onOpenChange={setCreateOpen}>
                <DialogContent className="w-[95vw] max-h-[92vh] overflow-y-auto sm:max-w-3xl">
                    <DialogHeader>
                        <DialogTitle>Nueva devolución</DialogTitle>
                        <DialogDescription>Registrá la mercadería que vuelve de un pedido ya despachado o entregado.</DialogDescription>
                    </DialogHeader>
                    <div className="space-y-4">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                            <div className="space-y-2">
                                <Label htmlFor="return-order">Pedido *</Label>
                                <Select value={orderId} onValueChange={handleOrderChange}>
                                    <SelectTrigger id="return-order" className="h-11 lg:h-9">
                                        <SelectValue placeholder={ordersQuery.isLoading ? "Cargando pedidos…" : "Elegí el pedido"} />
                                    </SelectTrigger>
                                    <SelectContent>
                                        {orders.map((order) => (
                                            <SelectItem key={order.id} value={order.id}>
                                                {order.client_name || order.customer_name || "Consumidor final"} ·{" "}
                                                {new Date(order.created_at).toLocaleDateString("es-AR", { timeZone: "America/Argentina/Buenos_Aires" })} ·{" "}
                                                {formatMoney(order.total_amount)}
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                            </div>
                            <div className="space-y-1">
                                <p className="text-sm font-medium">Cliente</p>
                                <p className="flex min-h-11 items-center text-sm lg:min-h-9">
                                    {clients.find((client) => client.id === clientId)?.name || "Consumidor final"}
                                </p>
                            </div>
                        </div>
                        <div className="grid gap-3 sm:grid-cols-2">
                            <div className="space-y-2">
                                <Label htmlFor="return-channel">Cómo llegó la mercadería</Label>
                                <Select value={channel} onValueChange={(value) => setChannel(value as "counter" | "shipment")}>
                                    <SelectTrigger id="return-channel" className="h-11 lg:h-9"><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="counter">La trajo al local</SelectItem>
                                        <SelectItem value="shipment">La mandó por envío</SelectItem>
                                    </SelectContent>
                                </Select>
                            </div>
                            <div className="space-y-2">
                                <Label htmlFor="return-notes">Observaciones</Label>
                                <Input
                                    id="return-notes"
                                    className="h-11 lg:h-9"
                                    value={reason}
                                    onChange={(event) => setReason(event.target.value)}
                                    placeholder="Lo que haga falta aclarar"
                                />
                            </div>
                        </div>

                        {orderId ? (
                            <div className="flex items-start gap-2">
                                <input
                                    id="return-refund-shipping"
                                    type="checkbox"
                                    checked={refundShipping}
                                    onChange={(event) => setRefundShipping(event.target.checked)}
                                    className="mt-0.5 h-4 w-4 cursor-pointer rounded accent-primary"
                                />
                                <div className="space-y-0.5">
                                    <Label htmlFor="return-refund-shipping" className="cursor-pointer">
                                        Bonificar el envío (se le devuelve al cliente)
                                    </Label>
                                    <p className="text-xs text-muted-foreground">
                                        Incluye en la nota de crédito lo que quede del envío cobrado.
                                    </p>
                                </div>
                            </div>
                        ) : null}

                        {orderId && returnItems.length > 0 && (
                            <div className="border-t pt-4">
                                <h3 className="mb-2 text-sm font-semibold">Productos del pedido</h3>
                                <div className="space-y-3">
                                    {returnItems.map((item, index) => (
                                        <div
                                            key={`${item.product_id}-${index}`}
                                            className="grid grid-cols-1 gap-3 rounded-lg border p-3 sm:grid-cols-12 items-center"
                                        >
                                            <div className="sm:col-span-4">
                                                <span className="text-xs text-muted-foreground block">Producto</span>
                                                <span className="text-sm font-medium">{item.product_name}</span>
                                            </div>
                                            <div className="sm:col-span-3">
                                                <Label htmlFor={`return-qty-${index}`} className="text-xs text-muted-foreground block">
                                                    Cantidad a devolver
                                                </Label>
                                                <div className="flex items-center gap-2">
                                                    <Input
                                                        id={`return-qty-${index}`}
                                                        type="number"
                                                        inputMode="numeric"
                                                        min="0"
                                                        max={item.max_quantity}
                                                        step="1"
                                                        value={item.quantity}
                                                        aria-label={`Cantidad a devolver de ${item.product_name}, máximo ${item.max_quantity}`}
                                                        onChange={(e) => {
                                                            const typed = Math.trunc(Number(e.target.value))
                                                            const quantity = Number.isFinite(typed) ? Math.min(item.max_quantity, Math.max(0, typed)) : 0
                                                            updateReturnItem(index, { quantity })
                                                        }}
                                                        className="h-11 w-20 lg:h-8"
                                                    />
                                                    <span className="text-xs text-muted-foreground">
                                                        de {item.max_quantity}
                                                    </span>
                                                </div>
                                            </div>
                                            <div className="sm:col-span-5">
                                                <Label htmlFor={`return-destination-${index}`} className="text-xs text-muted-foreground block">A dónde va la unidad</Label>
                                                <Select
                                                    value={item.condition_status}
                                                    onValueChange={(val) => updateReturnItem(index, { condition_status: val })}
                                                >
                                                    <SelectTrigger id={`return-destination-${index}`} className="h-11 lg:h-8">
                                                        <SelectValue />
                                                    </SelectTrigger>
                                                    <SelectContent>
                                                        <SelectItem value="sellable">Vuelve al stock</SelectItem>
                                                        <SelectItem value="supplier_rma">Se manda al proveedor</SelectItem>
                                                        <SelectItem value="loss">Se da de baja (no sirve)</SelectItem>
                                                        <SelectItem value="rejected">No se le acepta al cliente</SelectItem>
                                                    </SelectContent>
                                                </Select>
                                            </div>
                                            {/* Plan integral 3.3: por qué volvió y cómo volvió, aparte de a dónde va. */}
                                            <div className="sm:col-span-6">
                                                <Label htmlFor={`return-reason-${index}`} className="text-xs text-muted-foreground block">Por qué lo devuelve</Label>
                                                <Select value={item.reason_code || "none"} onValueChange={(val) => updateReturnItem(index, { reason_code: val === "none" ? "" : val })}>
                                                    <SelectTrigger id={`return-reason-${index}`} className="h-11 lg:h-8">
                                                        <SelectValue />
                                                    </SelectTrigger>
                                                    <SelectContent>
                                                        <SelectItem value="none">Sin indicar</SelectItem>
                                                        {RETURN_REASONS.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
                                                    </SelectContent>
                                                </Select>
                                            </div>
                                            <div className="sm:col-span-6">
                                                <Label htmlFor={`return-condition-${index}`} className="text-xs text-muted-foreground block">Estado en que volvió</Label>
                                                <Select value={item.item_condition || "none"} onValueChange={(val) => updateReturnItem(index, { item_condition: val === "none" ? "" : val })}>
                                                    <SelectTrigger id={`return-condition-${index}`} className="h-11 lg:h-8">
                                                        <SelectValue />
                                                    </SelectTrigger>
                                                    <SelectContent>
                                                        <SelectItem value="none">Sin indicar</SelectItem>
                                                        {RETURN_ITEM_CONDITIONS.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
                                                    </SelectContent>
                                                </Select>
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        )}
                    </div>
                    {damagedToStock ? (
                        <p role="alert" className="mt-3 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
                            Hay un producto dañado o con falla que vuelve al stock. Elegí "Se manda al proveedor" o "Se da de baja".
                        </p>
                    ) : null}
                    <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end mt-4">
                        <Button variant="outline" className="h-11 lg:h-9" onClick={() => setCreateOpen(false)}>
                            Cancelar
                        </Button>
                        <Button className="h-11 lg:h-9" onClick={() => void handleCreateReturn()} disabled={createReturnMutation.isPending}>
                            {createReturnMutation.isPending ? "Guardando…" : "Guardar"}
                        </Button>
                    </div>
                </DialogContent>
            </Dialog>
        </Card>
    )
}
