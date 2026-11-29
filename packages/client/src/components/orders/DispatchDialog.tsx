import { useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { AlertCircle } from "lucide-react"
import { toast } from "sonner"
import { api } from "@/services/api"
import { shippingApi } from "@/services/shipping"
import { queryKeys } from "@/lib/queryKeys"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { ArgentinaDateInput } from "@/components/common/ArgentinaDateInput"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import type { Order } from "@/types"
import type { ShippingMethod } from "@/types/orders"

interface DispatchDialogProps {
    open: boolean
    onOpenChange: (open: boolean) => void
    order: Order | null
}

type FieldErrors = Partial<Record<"carrier" | "address", string>>

export function DispatchDialog({ open, onOpenChange, order }: DispatchDialogProps) {
    const queryClient = useQueryClient()

    const [shippingMethod, setShippingMethod] = useState<ShippingMethod>(order?.shipping_method || "delivery")
    const [carrierId, setCarrierId] = useState("")
    const [trackingNumber, setTrackingNumber] = useState(order?.tracking_number || "")
    const [shippingAddress, setShippingAddress] = useState(order?.shipping_address || "")
    const [city, setCity] = useState("")
    const [province, setProvince] = useState("")
    const [postalCode, setPostalCode] = useState("")
    const [recipientPhone, setRecipientPhone] = useState("")
    const [packages, setPackages] = useState("1")
    const [estimatedDelivery, setEstimatedDelivery] = useState(order?.estimated_delivery || "")
    const [dispatchRecipientName, setDispatchRecipientName] = useState(order?.recipient_name || "")
    const [dispatchRecipientDni, setDispatchRecipientDni] = useState(order?.recipient_dni || "")
    const [errors, setErrors] = useState<FieldErrors>({})

    // Plan integral, etapa 2: un envío sale con su transportista y su destino.
    const carriersQuery = useQuery({
        queryKey: ["carriers"],
        queryFn: () => shippingApi.getCarriers(),
        enabled: open && shippingMethod === "delivery",
    })
    const carriers = carriersQuery.data ?? []

    const dispatchOrderMutation = useMutation({
        mutationFn: ({ orderId, payload }: { orderId: string; payload: Parameters<typeof api.dispatchOrder>[1] }) =>
            api.dispatchOrder(orderId, payload),
        onSuccess: async () => {
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: queryKeys.orders.all }),
                queryClient.invalidateQueries({ queryKey: ["shipments"] }),
            ])
        },
    })

    async function submitDispatch() {
        if (!order) return
        const payload: Parameters<typeof api.dispatchOrder>[1] = { shipping_method: shippingMethod }
        if (shippingMethod === "delivery") {
            const found: FieldErrors = {}
            if (!carrierId) found.carrier = "Elegí el transportista"
            if (!shippingAddress.trim()) found.address = "Indicá la dirección de entrega"
            setErrors(found)
            if (found.carrier || found.address) {
                document.getElementById(found.carrier ? "dispatch-carrier" : "dispatch-address")?.focus()
                return
            }
            payload.carrier_id = carrierId
            payload.shipping_address = shippingAddress.trim()
            if (trackingNumber.trim()) payload.tracking_number = trackingNumber.trim()
            if (city.trim()) payload.city = city.trim()
            if (province.trim()) payload.province = province.trim()
            if (postalCode.trim()) payload.postal_code = postalCode.trim()
            if (recipientPhone.trim()) payload.recipient_phone = recipientPhone.trim()
            if (dispatchRecipientName.trim()) payload.recipient_name = dispatchRecipientName.trim()
            if (Number(packages) > 1) payload.packages = Number(packages)
            if (estimatedDelivery) payload.estimated_delivery = estimatedDelivery
        } else {
            if (dispatchRecipientName) payload.recipient_name = dispatchRecipientName
            if (dispatchRecipientDni) payload.recipient_dni = dispatchRecipientDni
        }

        try {
            await dispatchOrderMutation.mutateAsync({ orderId: order.id, payload })
            toast.success(shippingMethod === "delivery" ? "Pedido despachado. El envío quedó registrado." : "Pedido entregado")
            onOpenChange(false)
        } catch {
            // El manejo global de React Query ya informa el error.
        }
    }

    const fieldError = (field: keyof FieldErrors, id: string) => (errors[field] ? (
        <p id={id} role="alert" className="flex items-center gap-1 text-xs text-destructive">
            <AlertCircle className="h-3.5 w-3.5" aria-hidden="true" /> {errors[field]}
        </p>
    ) : null)

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="w-[95vw] max-h-[92vh] overflow-y-auto sm:max-w-xl">
                <DialogHeader>
                    <DialogTitle>Despachar pedido</DialogTitle>
                    <DialogDescription>
                        {shippingMethod === "delivery"
                            ? "Indicá con quién sale y a dónde va. Después vas a poder seguirlo desde Envíos."
                            : "Registrá quién retira el pedido."}
                    </DialogDescription>
                </DialogHeader>
                <form
                    noValidate
                    className="space-y-4"
                    onSubmit={(event) => {
                        event.preventDefault()
                        void submitDispatch()
                    }}
                >
                    <div className="space-y-2">
                        <Label htmlFor="dispatch-method">Cómo se entrega</Label>
                        <Select
                            value={shippingMethod}
                            onValueChange={(value) => setShippingMethod(value as ShippingMethod)}
                        >
                            <SelectTrigger id="dispatch-method" className="h-11 lg:h-9">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                <SelectItem value="delivery">Envío</SelectItem>
                                <SelectItem value="pickup">Retiro en el local</SelectItem>
                            </SelectContent>
                        </Select>
                    </div>
                    {shippingMethod === "delivery" ? (
                        <div className="grid gap-3 sm:grid-cols-2">
                            <div className="space-y-2 sm:col-span-2">
                                <Label htmlFor="dispatch-carrier">Transportista *</Label>
                                <Select value={carrierId} onValueChange={(value) => { setCarrierId(value); setErrors(({ address }) => (address ? { address } : {})) }}>
                                    <SelectTrigger
                                        id="dispatch-carrier"
                                        className={`h-11 lg:h-9 ${errors.carrier ? "border-destructive" : ""}`}
                                        aria-invalid={Boolean(errors.carrier)}
                                        aria-describedby={errors.carrier ? "dispatch-carrier-error" : "dispatch-carrier-help"}
                                    >
                                        <SelectValue placeholder={carriersQuery.isLoading ? "Cargando…" : "Elegí un transportista"} />
                                    </SelectTrigger>
                                    <SelectContent>
                                        {carriers.map((carrier) => (
                                            <SelectItem key={carrier.id} value={carrier.id}>{carrier.name}</SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                                {fieldError("carrier", "dispatch-carrier-error")}
                                <p id="dispatch-carrier-help" className="text-xs text-muted-foreground">
                                    {carriersQuery.isError
                                        ? "No pudimos cargar los transportistas. Cerrá y volvé a abrir."
                                        : !carriersQuery.isLoading && carriers.length === 0
                                            ? "Todavía no hay transportistas: cargalos en Envíos, pestaña Transportistas."
                                            : "Los transportistas se cargan en Envíos."}
                                </p>
                            </div>
                            <div className="space-y-2">
                                <Label htmlFor="dispatch-tracking">Código de seguimiento</Label>
                                <Input
                                    id="dispatch-tracking"
                                    className="h-11 lg:h-9"
                                    value={trackingNumber}
                                    maxLength={100}
                                    onChange={(event) => setTrackingNumber(event.target.value)}
                                />
                            </div>
                            <div className="space-y-2">
                                <Label htmlFor="dispatch-eta">Fecha estimada de entrega</Label>
                                <ArgentinaDateInput
                                    id="dispatch-eta"
                                    value={estimatedDelivery}
                                    onChange={setEstimatedDelivery}
                                    ariaLabel="Fecha estimada de entrega"
                                />
                            </div>
                            <div className="space-y-2 sm:col-span-2">
                                <Label htmlFor="dispatch-address">Dirección de entrega *</Label>
                                <Input
                                    id="dispatch-address"
                                    className={`h-11 lg:h-9 ${errors.address ? "border-destructive" : ""}`}
                                    placeholder="Calle y número, piso, departamento"
                                    value={shippingAddress}
                                    aria-invalid={Boolean(errors.address)}
                                    aria-describedby={errors.address ? "dispatch-address-error" : undefined}
                                    onChange={(event) => { setShippingAddress(event.target.value); setErrors(({ carrier }) => (carrier ? { carrier } : {})) }}
                                />
                                {fieldError("address", "dispatch-address-error")}
                            </div>
                            <div className="space-y-2">
                                <Label htmlFor="dispatch-city">Localidad</Label>
                                <Input id="dispatch-city" className="h-11 lg:h-9" value={city} maxLength={120} onChange={(event) => setCity(event.target.value)} />
                            </div>
                            <div className="space-y-2">
                                <Label htmlFor="dispatch-province">Provincia</Label>
                                <Input id="dispatch-province" className="h-11 lg:h-9" value={province} maxLength={120} onChange={(event) => setProvince(event.target.value)} />
                            </div>
                            <div className="space-y-2">
                                <Label htmlFor="dispatch-postal">Código postal</Label>
                                <Input id="dispatch-postal" className="h-11 lg:h-9" value={postalCode} maxLength={20} onChange={(event) => setPostalCode(event.target.value)} />
                            </div>
                            <div className="space-y-2">
                                <Label htmlFor="dispatch-packages">Bultos</Label>
                                <Input
                                    id="dispatch-packages"
                                    type="number"
                                    min="1"
                                    step="1"
                                    inputMode="numeric"
                                    className="h-11 lg:h-9"
                                    value={packages}
                                    onChange={(event) => setPackages(event.target.value)}
                                />
                            </div>
                            <div className="space-y-2">
                                <Label htmlFor="dispatch-recipient">Quién recibe</Label>
                                <Input
                                    id="dispatch-recipient"
                                    className="h-11 lg:h-9"
                                    placeholder="Si no lo cargás, se usa el nombre del cliente"
                                    value={dispatchRecipientName}
                                    onChange={(event) => setDispatchRecipientName(event.target.value)}
                                />
                            </div>
                            <div className="space-y-2">
                                <Label htmlFor="dispatch-phone">Teléfono de contacto</Label>
                                <Input id="dispatch-phone" className="h-11 lg:h-9" inputMode="tel" value={recipientPhone} maxLength={60} onChange={(event) => setRecipientPhone(event.target.value)} />
                            </div>
                        </div>
                    ) : (
                        <div className="grid gap-3 sm:grid-cols-2">
                            <div className="space-y-2">
                                <Label htmlFor="dispatch-pickup-name">Nombre de quien retira</Label>
                                <Input
                                    id="dispatch-pickup-name"
                                    className="h-11 lg:h-9"
                                    value={dispatchRecipientName}
                                    onChange={(event) => setDispatchRecipientName(event.target.value)}
                                />
                            </div>
                            <div className="space-y-2">
                                <Label htmlFor="dispatch-pickup-dni">DNI de quien retira</Label>
                                <Input
                                    id="dispatch-pickup-dni"
                                    className="h-11 lg:h-9"
                                    inputMode="numeric"
                                    value={dispatchRecipientDni}
                                    onChange={(event) => setDispatchRecipientDni(event.target.value)}
                                />
                            </div>
                        </div>
                    )}
                    <div className="flex flex-col-reverse gap-2 border-t pt-3 sm:flex-row sm:justify-end">
                        <Button type="button" variant="outline" className="h-11 lg:h-9" onClick={() => onOpenChange(false)}>
                            Cancelar
                        </Button>
                        <Button type="submit" className="h-11 lg:h-9" disabled={dispatchOrderMutation.isPending}>
                            {dispatchOrderMutation.isPending ? "Guardando..." : "Confirmar despacho"}
                        </Button>
                    </div>
                </form>
            </DialogContent>
        </Dialog>
    )
}
