import { useEffect, useMemo, useRef, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { hasPermission, PERMISSIONS } from "@wsm/common"
import { api } from "@/services/api"
import { queryKeys } from "@/lib/queryKeys"
import { getErrorMessage } from "@/lib/errorHandling"
import { formatMoney } from "@/lib/formatters"
import { createClientUuid } from "@/lib/clientUuid"
import { useAuth } from "@/context/AuthContext"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import type { ClientReturnRow } from "@/types/returns"

type Method = "cash" | "transfer"

/** "1.500,50", "1500,5" o "1500.50": el importe como lo escribe la gente. */
function parseAmount(text: string): number {
    const clean = text.trim().replace(/\s|\$/g, "")
    if (!/^\d[\d.,]*$/.test(clean)) return Number.NaN
    const normalized = clean.includes(",") ? clean.replace(/\./g, "").replace(",", ".") : clean.replace(/\.(?=\d{3}(\.|$))/g, "")
    return Math.round(Number(normalized) * 100) / 100
}

/**
 * Plan integral 3.5: devolverle el dinero al cliente por una devolución aprobada, en efectivo
 * de una caja abierta o por transferencia. Lo que no se reintegra queda como saldo a favor.
 */
export function RefundReturnDialog({ row, onClose }: { row: ClientReturnRow | null; onClose: () => void }) {
    const queryClient = useQueryClient()
    const { user } = useAuth()
    const canCash = hasPermission(user?.role, PERMISSIONS.CASH_MANAGE)
    const canTransfer = hasPermission(user?.role, PERMISSIONS.ACCOUNTING_MANAGE)
    const remaining = row ? Math.round((row.total_amount - row.refunded_amount) * 100) / 100 : 0

    const [method, setMethod] = useState<Method>(canCash ? "cash" : "transfer")
    const [amount, setAmount] = useState("")
    const [registerId, setRegisterId] = useState("")
    const [reference, setReference] = useState("")
    const [error, setError] = useState("")
    // La misma clave mientras el diálogo siga abierto: un doble clic o un reintento no paga dos veces.
    const idempotencyKey = useRef("")

    const registersQuery = useQuery({
        queryKey: ["cash-registers", "refund-dialog"],
        queryFn: () => api.getCashRegisters(),
        enabled: Boolean(row) && canCash,
    })
    const openRegisters = useMemo(
        () => (registersQuery.data ?? []).filter((register) => register.status === "open"),
        [registersQuery.data],
    )

    useEffect(() => {
        if (!row) return
        idempotencyKey.current = createClientUuid()
        setMethod(canCash ? "cash" : "transfer")
        setAmount(remaining.toFixed(2).replace(".", ","))
        setReference("")
        setRegisterId("")
        setError("")
        // Solo al abrir para otra devolución.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [row?.id])

    useEffect(() => {
        const only = openRegisters.length === 1 ? openRegisters[0] : undefined
        if (only && !registerId) setRegisterId(only.id)
    }, [openRegisters, registerId])

    const refundMutation = useMutation({
        meta: { silentError: true },
        mutationFn: (payload: Parameters<typeof api.refundClientReturn>[1]) => api.refundClientReturn(row?.id ?? "", payload),
        onSuccess: async () => {
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: queryKeys.clientReturns.all }),
                queryClient.invalidateQueries({ queryKey: queryKeys.clients.all }),
            ])
        },
    })

    async function handleSubmit(event: React.FormEvent) {
        event.preventDefault()
        if (!row) return
        const value = parseAmount(amount)
        if (!Number.isFinite(value)) {
            setError("Escribí el importe con números, por ejemplo 1500,50.")
            return
        }
        if (value <= 0) {
            setError("Indicá un importe mayor que cero.")
            return
        }
        if (value > remaining) {
            setError(`No podés reintegrar más de ${formatMoney(remaining)}, que es lo que queda de esta devolución.`)
            return
        }
        if (method === "cash" && !registerId) {
            setError(openRegisters.length === 0 ? "No hay ninguna caja abierta: abrí una en Gestión de caja." : "Elegí de qué caja sale el efectivo.")
            return
        }
        if (method === "transfer" && reference.trim().length === 0) {
            setError("Indicá el número o la referencia de la transferencia.")
            return
        }
        setError("")
        try {
            const result = await refundMutation.mutateAsync({
                method,
                amount: value,
                idempotency_key: idempotencyKey.current,
                ...(method === "cash" ? { cash_register_id: registerId } : { reference: reference.trim() }),
            })
            toast.success(
                result.remaining_amount > 0
                    ? `Reintegro registrado. Quedan ${formatMoney(result.remaining_amount)} a favor del cliente.`
                    : "Reintegro registrado.",
            )
            onClose()
        } catch (mutationError) {
            setError(getErrorMessage(mutationError, "No se pudo registrar el reintegro."))
        }
    }

    const noMethod = !canCash && !canTransfer
    const parsed = parseAmount(amount)
    const typedAmount = Number.isFinite(parsed) ? parsed : 0

    return (
        <Dialog open={Boolean(row)} onOpenChange={(open) => { if (!open) onClose() }}>
            <DialogContent className="w-[95vw] max-h-[92vh] overflow-y-auto sm:max-w-md">
                <DialogHeader>
                    <DialogTitle>Reintegrar al cliente</DialogTitle>
                    <DialogDescription>
                        {row ? `${row.client_name}: quedan ${formatMoney(remaining)} de esta devolución. Lo que no reintegres queda como saldo a favor.` : ""}
                    </DialogDescription>
                </DialogHeader>
                {noMethod ? (
                    <p className="text-sm text-muted-foreground">
                        Este reintegro lo hace quien maneja la caja (efectivo) o quien lleva la contabilidad (transferencia). Pedíselo a esa persona.
                    </p>
                ) : (
                    <form className="space-y-4" onSubmit={(event) => void handleSubmit(event)} noValidate>
                        <div className="space-y-2">
                            <Label htmlFor="refund-method">Cómo se le devuelve</Label>
                            <Select value={method} onValueChange={(value) => { setMethod(value as Method); setError("") }}>
                                <SelectTrigger id="refund-method" className="h-11 lg:h-9"><SelectValue /></SelectTrigger>
                                <SelectContent>
                                    {canCash ? <SelectItem value="cash">Efectivo de la caja</SelectItem> : null}
                                    {canTransfer ? <SelectItem value="transfer">Transferencia bancaria</SelectItem> : null}
                                </SelectContent>
                            </Select>
                        </div>
                        {method === "cash" ? (
                            <div className="space-y-2">
                                <Label htmlFor="refund-register">De qué caja sale</Label>
                                <Select value={registerId} onValueChange={setRegisterId} disabled={openRegisters.length === 0}>
                                    <SelectTrigger id="refund-register" className="h-11 lg:h-9">
                                        <SelectValue placeholder={registersQuery.isLoading ? "Cargando cajas…" : openRegisters.length === 0 ? "No hay cajas abiertas" : "Elegí la caja"} />
                                    </SelectTrigger>
                                    <SelectContent>
                                        {openRegisters.map((register) => (
                                            <SelectItem key={register.id} value={register.id}>
                                                {register.name} ({formatMoney(register.expected_balance ?? 0)} en caja)
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                                <p className="text-xs text-muted-foreground">El reintegro aparece en el arqueo de esa caja.</p>
                            </div>
                        ) : (
                            <div className="space-y-2">
                                <Label htmlFor="refund-reference">Número o referencia de la transferencia *</Label>
                                <Input id="refund-reference" className="h-11 lg:h-9" value={reference} maxLength={100} aria-required="true" onChange={(event) => setReference(event.target.value)} />
                            </div>
                        )}
                        <div className="space-y-2">
                            <Label htmlFor="refund-amount">Importe a reintegrar *</Label>
                            <Input
                                id="refund-amount"
                                className="h-11 lg:h-9"
                                inputMode="decimal"
                                value={amount}
                                aria-required="true"
                                aria-invalid={Boolean(error)}
                                aria-describedby={error ? "refund-error" : undefined}
                                onChange={(event) => setAmount(event.target.value)}
                            />
                        </div>
                        {typedAmount > 0 && typedAmount < remaining ? (
                            <p aria-live="polite" className="text-sm text-muted-foreground">Quedarán {formatMoney(Math.round((remaining - typedAmount) * 100) / 100)} a favor del cliente.</p>
                        ) : null}
                        {error ? <p id="refund-error" role="alert" className="text-sm text-destructive">{error}</p> : null}
                        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                            <Button type="button" variant="outline" className="h-11 lg:h-9" onClick={onClose}>Cancelar</Button>
                            <Button type="submit" className="h-11 lg:h-9" disabled={refundMutation.isPending}>
                                {refundMutation.isPending ? "Registrando…" : typedAmount > 0 ? `Reintegrar ${formatMoney(typedAmount)}` : "Reintegrar"}
                            </Button>
                        </div>
                    </form>
                )}
            </DialogContent>
        </Dialog>
    )
}
