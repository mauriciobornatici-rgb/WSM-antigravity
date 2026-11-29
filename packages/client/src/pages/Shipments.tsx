import { useEffect, useState } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ExternalLink, Plus } from "lucide-react";
import { toast } from "sonner";
import { hasPermission, PERMISSIONS } from "@wsm/common";
import { useAuth } from "@/context/AuthContext";
import { getErrorMessage, showErrorToast } from "@/lib/errorHandling";
import { formatMoney } from "@/lib/formatters";
import {
    CLOSING_EVENT_STATUSES, PROBLEM_STATUSES, SHIPMENT_EVENT_OPTIONS, SHIPMENT_STATUS_LABEL, isShipmentOpen, shipmentDestination, shippingApi,
    type Carrier, type Shipment, type ShipmentEventStatus, type ShipmentFilter,
} from "@/services/shipping";
import { ArgentinaDateInput } from "@/components/common/ArgentinaDateInput";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

const FILTERS: Array<{ value: ShipmentFilter | "all"; label: string }> = [
    { value: "open", label: "En curso" },
    { value: "overdue", label: "Demorados" },
    { value: "delivered", label: "Entregados" },
    { value: "returned_to_sender", label: "Devueltos al remitente" },
    { value: "lost", label: "Extraviados" },
    { value: "claims", label: "Reclamos al transportista en gestión" },
    { value: "all", label: "Todos" },
];

const dateTime = (value?: string | null) => (value ? new Date(value).toLocaleString("es-AR", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "America/Argentina/Buenos_Aires" }) : "—");
const dateOnly = (value?: string | null) => (value ? new Date(value).toLocaleDateString("es-AR", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "America/Argentina/Buenos_Aires" }) : "—");

function StatusBadge({ shipment }: { shipment: Pick<Shipment, "status" | "overdue"> }) {
    return (
        <span className="inline-flex flex-wrap items-center gap-1">
            <Badge variant={shipment.status === "delivered" ? "default" : PROBLEM_STATUSES.includes(shipment.status) ? "destructive" : "outline"}>{SHIPMENT_STATUS_LABEL[shipment.status]}</Badge>
            {shipment.overdue ? (
                <Badge variant="outline" className="border-amber-500/50 text-amber-800 dark:text-amber-300">
                    <AlertTriangle className="mr-1 h-3 w-3" aria-hidden="true" /> Fecha vencida
                </Badge>
            ) : null}
        </span>
    );
}

export default function ShipmentsPage() {
    const queryClient = useQueryClient();
    const { user } = useAuth();
    const canDispatch = hasPermission(user?.role, PERMISSIONS.ORDERS_DISPATCH);
    const [filter, setFilter] = useState<ShipmentFilter | "all">("open");
    const [carrierFilter, setCarrierFilter] = useState("all");
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [editingCarrier, setEditingCarrier] = useState<Carrier | "new" | null>(null);

    const carriersQuery = useQuery({ queryKey: ["carriers", "all"], queryFn: () => shippingApi.getCarriers(true) });
    const [searchText, setSearchText] = useState("");
    const [search, setSearch] = useState("");
    const [fromDate, setFromDate] = useState("");
    const [toDate, setToDate] = useState("");
    // The list is asked again a moment after the last key, not on every one.
    useEffect(() => {
        const timer = window.setTimeout(() => setSearch(searchText.trim()), 350);
        return () => window.clearTimeout(timer);
    }, [searchText]);
    const shipmentsQuery = useQuery({
        queryKey: ["shipments", filter, carrierFilter, search, fromDate, toDate],
        queryFn: () => shippingApi.getShipments({
            ...(filter !== "all" ? { status: filter } : {}),
            ...(carrierFilter !== "all" ? { carrier_id: carrierFilter } : {}),
            ...(search ? { q: search } : {}),
            ...(fromDate ? { from: fromDate } : {}),
            ...(toDate ? { to: toDate } : {}),
        }),
        // The rows stay while the next search loads: the table does not blink on every key.
        placeholderData: keepPreviousData,
    });
    const filtering = Boolean(search || fromDate || toDate);
    const carriers = carriersQuery.data ?? [];
    const shipments = shipmentsQuery.data ?? [];

    return (
        <div className="space-y-6 p-4 sm:p-6">
            <div>
                <h1 className="text-3xl font-bold text-foreground">Envíos</h1>
                <p className="mt-1 text-muted-foreground">
                    Seguí cada envío: con quién salió, a dónde va, cuándo debía llegar y quién lo recibió.
                </p>
            </div>

            <Tabs defaultValue="shipments" className="space-y-4">
                <TabsList>
                    <TabsTrigger value="shipments">Envíos</TabsTrigger>
                    <TabsTrigger value="carriers">Transportistas</TabsTrigger>
                </TabsList>

                <TabsContent value="shipments" className="space-y-4">
                    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
                        <div className="space-y-1 sm:col-span-2 lg:col-span-1">
                            <Label htmlFor="shipments-search">Buscar</Label>
                            <Input
                                id="shipments-search"
                                type="search"
                                className="h-11 lg:h-9"
                                placeholder="Cliente, código o transportista"
                                value={searchText}
                                maxLength={100}
                                onChange={(event) => setSearchText(event.target.value)}
                            />
                        </div>
                        <div className="space-y-1">
                            <Label htmlFor="shipments-from">Salió desde</Label>
                            <ArgentinaDateInput id="shipments-from" value={fromDate} onChange={setFromDate} ariaLabel="Salió desde" />
                        </div>
                        <div className="space-y-1">
                            <Label htmlFor="shipments-to">Salió hasta</Label>
                            <ArgentinaDateInput id="shipments-to" value={toDate} onChange={setToDate} ariaLabel="Salió hasta" />
                        </div>
                        <div className="space-y-1">
                            <Label htmlFor="shipments-filter">Mostrar</Label>
                            <Select value={filter} onValueChange={(value) => setFilter(value as ShipmentFilter | "all")}>
                                <SelectTrigger id="shipments-filter" className="h-11 lg:h-9"><SelectValue /></SelectTrigger>
                                <SelectContent>
                                    {FILTERS.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
                                </SelectContent>
                            </Select>
                        </div>
                        <div className="space-y-1">
                            <Label htmlFor="shipments-carrier">Transportista</Label>
                            <Select value={carrierFilter} onValueChange={setCarrierFilter}>
                                <SelectTrigger id="shipments-carrier" className="h-11 lg:h-9"><SelectValue /></SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="all">Todos</SelectItem>
                                    {carriers.map((carrier) => <SelectItem key={carrier.id} value={carrier.id}>{carrier.name}</SelectItem>)}
                                </SelectContent>
                            </Select>
                        </div>
                    </div>

                    {shipmentsQuery.isError ? (
                        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm">
                            <span>No pudimos cargar los envíos. Revisá la conexión y reintentá.</span>
                            <Button size="sm" variant="outline" onClick={() => void shipmentsQuery.refetch()}>Reintentar</Button>
                        </div>
                    ) : null}

                    <div className="overflow-x-auto rounded-md border">
                        <Table className="min-w-[860px]" aria-label="Envíos">
                            <TableHeader>
                                <TableRow>
                                    <TableHead>Cliente</TableHead>
                                    <TableHead>Transportista y código</TableHead>
                                    <TableHead>Destino</TableHead>
                                    <TableHead>Salió</TableHead>
                                    <TableHead>Llega (estimado)</TableHead>
                                    <TableHead>Estado</TableHead>
                                    <TableHead className="text-right">Acciones</TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {shipmentsQuery.isLoading ? (
                                    <TableRow><TableCell colSpan={7} className="py-8 text-center text-muted-foreground">Cargando envíos…</TableCell></TableRow>
                                ) : shipmentsQuery.isError ? null : shipments.length === 0 ? (
                                    <TableRow><TableCell colSpan={7} className="py-8 text-center text-muted-foreground">{filtering ? "Ningún envío coincide con lo que buscaste. Probá con \"Mostrar: Todos\" o sacá las fechas." : "No hay envíos para este filtro. Los envíos se crean al despachar un pedido en Pedidos."}</TableCell></TableRow>
                                ) : shipments.map((shipment) => (
                                    <TableRow key={shipment.id} className={shipment.overdue ? "bg-amber-500/5" : undefined}>
                                        <TableCell>
                                            <div className="font-medium">{shipment.recipient_name || shipment.order_customer_name || "Sin nombre"}</div>
                                            <div className="text-xs text-muted-foreground">
                                                Pedido del {dateOnly(shipment.ordered_at)}{shipment.external_source === "tiendanube" ? " · Tiendanube" : ""}
                                            </div>
                                        </TableCell>
                                        <TableCell>
                                            <div>{shipment.carrier_name || "Sin transportista"}</div>
                                            <div className="font-mono text-xs text-muted-foreground">{shipment.tracking_code || "Sin código"}</div>
                                        </TableCell>
                                        <TableCell className="max-w-[260px] text-sm">{shipmentDestination(shipment)}</TableCell>
                                        <TableCell className="whitespace-nowrap text-sm">{dateTime(shipment.dispatched_at)}</TableCell>
                                        <TableCell className="whitespace-nowrap text-sm">{dateOnly(shipment.estimated_delivery)}</TableCell>
                                        <TableCell><StatusBadge shipment={shipment} /></TableCell>
                                        <TableCell className="text-right">
                                            <Button size="sm" variant="outline" className="min-h-11 lg:min-h-8" onClick={() => setSelectedId(shipment.id)}>
                                                Ver seguimiento
                                            </Button>
                                        </TableCell>
                                    </TableRow>
                                ))}
                            </TableBody>
                        </Table>
                    </div>
                </TabsContent>

                <TabsContent value="carriers" className="space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-sm text-muted-foreground">Las empresas o personas que llevan los envíos.</p>
                        {canDispatch ? (
                            <Button className="h-11 lg:h-9" onClick={() => setEditingCarrier("new")}>
                                <Plus className="mr-1 h-4 w-4" aria-hidden="true" /> Nuevo transportista
                            </Button>
                        ) : null}
                    </div>
                    <div className="overflow-x-auto rounded-md border">
                        <Table className="min-w-[640px]">
                            <TableHeader>
                                <TableRow>
                                    <TableHead>Nombre</TableHead>
                                    <TableHead>Teléfono</TableHead>
                                    <TableHead>Página de seguimiento</TableHead>
                                    <TableHead>Estado</TableHead>
                                    <TableHead className="text-right">Acciones</TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {carriers.length === 0 ? (
                                    <TableRow>
                                        <TableCell colSpan={5} className="py-8 text-center text-muted-foreground">
                                            {carriersQuery.isLoading ? "Cargando…" : carriersQuery.isError ? "No pudimos cargar los transportistas. Revisá la conexión y recargá la página." : "Todavía no cargaste transportistas."}
                                        </TableCell>
                                    </TableRow>
                                ) : carriers.map((carrier) => (
                                    <TableRow key={carrier.id}>
                                        <TableCell className="font-medium">{carrier.name}</TableCell>
                                        <TableCell>{carrier.phone || "—"}</TableCell>
                                        <TableCell className="max-w-[280px] truncate text-xs text-muted-foreground">{carrier.tracking_url_template || "—"}</TableCell>
                                        <TableCell><Badge variant="outline">{Number(carrier.active) ? "Activo" : "Dado de baja"}</Badge></TableCell>
                                        <TableCell className="text-right">
                                            {canDispatch ? (
                                                <Button size="sm" variant="outline" className="min-h-11 lg:min-h-8" onClick={() => setEditingCarrier(carrier)}>Editar</Button>
                                            ) : null}
                                        </TableCell>
                                    </TableRow>
                                ))}
                            </TableBody>
                        </Table>
                    </div>
                </TabsContent>
            </Tabs>

            {selectedId ? (
                <ShipmentDialog
                    key={selectedId}
                    shipmentId={selectedId}
                    canDispatch={canDispatch}
                    onClose={() => setSelectedId(null)}
                    onChanged={() => void queryClient.invalidateQueries({ queryKey: ["shipments"] })}
                />
            ) : null}
            {editingCarrier ? (
                <CarrierDialog
                    key={editingCarrier === "new" ? "new" : editingCarrier.id}
                    carrier={editingCarrier === "new" ? null : editingCarrier}
                    onClose={() => setEditingCarrier(null)}
                    onSaved={() => void queryClient.invalidateQueries({ queryKey: ["carriers"] })}
                />
            ) : null}
        </div>
    );
}

function ShipmentDialog({ shipmentId, canDispatch, onClose, onChanged }: {
    shipmentId: string; canDispatch: boolean; onClose: () => void; onChanged: () => void;
}) {
    const queryClient = useQueryClient();
    const detailQuery = useQuery({ queryKey: ["shipment", shipmentId], queryFn: () => shippingApi.getShipment(shipmentId) });
    const [status, setStatus] = useState<ShipmentEventStatus>("in_transit");
    const [description, setDescription] = useState("");
    const [location, setLocation] = useState("");
    const [newEta, setNewEta] = useState("");
    const eventMutation = useMutation({
        mutationFn: () => shippingApi.addShipmentEvent(shipmentId, {
            status,
            ...(description.trim() ? { description: description.trim() } : {}),
            ...(location.trim() ? { location: location.trim() } : {}),
            ...(newEta ? { estimated_delivery: newEta } : {}),
        }),
        onSuccess: async () => {
            await queryClient.invalidateQueries({ queryKey: ["shipment", shipmentId] });
            onChanged();
        },
    });
    const shipment = detailQuery.data;

    const { user } = useAuth();
    const canWriteOff = hasPermission(user?.role, PERMISSIONS.RETURNS_APPROVE);
    const [confirmWriteOff, setConfirmWriteOff] = useState(false);
    const writeOffMutation = useMutation({
        mutationFn: () => shippingApi.writeOffLostShipment(shipmentId),
        onSuccess: async () => {
            await queryClient.invalidateQueries({ queryKey: ["shipment", shipmentId] });
            onChanged();
        },
    });

    async function writeOff() {
        try {
            const result = await writeOffMutation.mutateAsync();
            toast.success(result.credit_note_number
                ? `Envío dado de baja. Nota de crédito ${result.credit_note_number} a favor del cliente.`
                : "Envío dado de baja.");
            setConfirmWriteOff(false);
        } catch (error) {
            showErrorToast("No se pudo dar de baja el envío", error);
        }
    }

    const closesShipment = CLOSING_EVENT_STATUSES.includes(status);
    const needsDetail = closesShipment || status === "delivery_failed";
    const [eventError, setEventError] = useState("");
    const [confirmClose, setConfirmClose] = useState(false);

    async function addEvent() {
        if (needsDetail && description.trim().length === 0) {
            setEventError("Contá qué pasó con el envío.");
            return;
        }
        if (closesShipment && !confirmClose) {
            setEventError("");
            setConfirmClose(true);
            return;
        }
        setEventError("");
        setConfirmClose(false);
        try {
            await eventMutation.mutateAsync();
            toast.success("Novedad registrada");
            setDescription("");
            setLocation("");
            setNewEta("");
        } catch (error) {
            showErrorToast("No se pudo registrar la novedad", error);
        }
    }

    return (
        <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
            <DialogContent className="w-[95vw] max-h-[92vh] overflow-y-auto sm:max-w-2xl">
                <DialogHeader>
                    <DialogTitle>Seguimiento del envío{shipment ? ` de ${shipment.recipient_name || shipment.order_customer_name || "Consumidor final"}` : ""}</DialogTitle>
                    <DialogDescription>Quién pidió, con quién salió, a dónde va y qué pasó en el camino.</DialogDescription>
                </DialogHeader>
                {detailQuery.isLoading ? <p className="py-6 text-center text-muted-foreground">Cargando…</p> : null}
                {detailQuery.isError ? <p role="alert" className="py-6 text-center text-destructive">No pudimos cargar el envío.</p> : null}
                {shipment ? (
                    <div className="space-y-4">
                        <dl className="grid gap-x-6 gap-y-2 rounded-md border p-3 text-sm sm:grid-cols-2">
                            <div><dt className="text-xs text-muted-foreground">Pidió</dt><dd>{shipment.order_customer_name || "Consumidor final"} · {dateOnly(shipment.ordered_at)}</dd></div>
                            <div><dt className="text-xs text-muted-foreground">Estado</dt><dd><StatusBadge shipment={shipment} /></dd></div>
                            <div>
                                <dt className="text-xs text-muted-foreground">Transportista y código</dt>
                                <dd>
                                    {shipment.carrier_name || "Sin transportista"} · <span className="font-mono">{shipment.tracking_code || "sin código"}</span>
                                    {shipment.tracking_url ? (
                                        <a href={shipment.tracking_url} target="_blank" rel="noopener noreferrer" className="ml-2 inline-flex items-center gap-1 text-primary underline">
                                            Ver en el transportista <ExternalLink className="h-3 w-3" aria-hidden="true" /><span className="sr-only"> (se abre en otra pestaña)</span>
                                        </a>
                                    ) : null}
                                </dd>
                            </div>
                            <div><dt className="text-xs text-muted-foreground">Bultos</dt><dd>{shipment.packages}</dd></div>
                            <div className="sm:col-span-2"><dt className="text-xs text-muted-foreground">Destino</dt><dd>{shipmentDestination(shipment)}</dd></div>
                            <div><dt className="text-xs text-muted-foreground">Para</dt><dd>{shipment.recipient_name || "—"}{shipment.recipient_phone ? ` · ${shipment.recipient_phone}` : ""}</dd></div>
                            <div><dt className="text-xs text-muted-foreground">Despachó</dt><dd>{shipment.dispatched_by_name || "—"} · {dateTime(shipment.dispatched_at)}</dd></div>
                            <div><dt className="text-xs text-muted-foreground">Llegada estimada</dt><dd>{dateOnly(shipment.estimated_delivery)}</dd></div>
                            <div>
                                <dt className="text-xs text-muted-foreground">Llegó</dt>
                                <dd>
                                    {shipment.delivered_at
                                        ? `${dateTime(shipment.delivered_at)} · recibió ${shipment.received_by_name || "sin nombre"}${shipment.received_by_dni ? ` (DNI ${shipment.received_by_dni})` : ""}`
                                        : "Todavía no"}
                                </dd>
                            </div>
                        </dl>

                        <section aria-labelledby="shipment-history">
                            <h3 id="shipment-history" className="mb-2 text-sm font-semibold">Historial</h3>
                            {(shipment.events ?? []).length === 0 ? <p className="text-sm text-muted-foreground">Todavía no hay novedades.</p> : null}
                            <ol className="space-y-2 border-l pl-4">
                                {(shipment.events ?? []).map((event) => (
                                    <li key={event.id} className="text-sm">
                                        <div className="font-medium">{SHIPMENT_STATUS_LABEL[event.status] ?? event.status}</div>
                                        <div className="text-xs text-muted-foreground">
                                            {dateTime(event.occurred_at)}
                                            {event.location ? ` · ${event.location}` : ""}
                                            {event.user_name ? ` · ${event.user_name}` : event.source === "tiendanube" ? " · Tiendanube" : ""}
                                        </div>
                                        {event.description ? <div>{event.description}</div> : null}
                                    </li>
                                ))}
                            </ol>
                        </section>

                        {shipment.status === "lost" ? (
                            <section className="space-y-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm" aria-labelledby="shipment-lost">
                                <h3 id="shipment-lost" className="font-semibold">Envío extraviado</h3>
                                {shipment.order_status === "returned" ? (
                                    <>
                                        <p>Ya se dio de baja: la mercadería quedó como pérdida y el cliente tiene su nota de crédito. Si hay que devolverle el dinero, hacelo desde Devoluciones con "Reintegrar".</p>
                                        <CarrierClaim shipment={shipment} canEdit={canWriteOff} onChanged={() => { void queryClient.invalidateQueries({ queryKey: ["shipment", shipmentId] }); onChanged(); }} />
                                    </>
                                ) : canWriteOff ? (
                                    <>
                                        <p>Al darlo de baja, la mercadería queda como pérdida y al cliente se le acredita todo el pedido, envío incluido. Después podés reintegrarle el dinero desde Devoluciones. No se puede deshacer.</p>
                                        <div className="flex flex-wrap justify-end gap-2">
                                            {confirmWriteOff ? <Button type="button" variant="outline" className="h-11 lg:h-9" onClick={() => setConfirmWriteOff(false)}>Volver</Button> : null}
                                            <Button
                                                type="button"
                                                variant="destructive"
                                                className="h-11 lg:h-9"
                                                disabled={writeOffMutation.isPending}
                                                onClick={() => (confirmWriteOff ? void writeOff() : setConfirmWriteOff(true))}
                                            >
                                                {writeOffMutation.isPending ? "Dando de baja…" : confirmWriteOff ? "Sí, dar de baja y acreditar" : "Dar de baja y acreditar al cliente"}
                                            </Button>
                                        </div>
                                    </>
                                ) : (
                                    <p>Lo da de baja un gerente o administrador: la mercadería queda como pérdida y al cliente se le acredita el pedido.</p>
                                )}
                            </section>
                        ) : null}

                        {canDispatch && isShipmentOpen(shipment.status) ? (
                            <form
                                className="space-y-3 rounded-md border p-3"
                                onSubmit={(event) => { event.preventDefault(); void addEvent(); }}
                            >
                                <h3 className="text-sm font-semibold">Registrar una novedad</h3>
                                <div className="grid gap-3 sm:grid-cols-2">
                                    <div className="space-y-1">
                                        <Label htmlFor="shipment-event-status">Qué pasó</Label>
                                        <Select value={status} onValueChange={(value) => { setStatus(value as ShipmentEventStatus); setConfirmClose(false); setEventError(""); }}>
                                            <SelectTrigger id="shipment-event-status" className="h-11 lg:h-9"><SelectValue /></SelectTrigger>
                                            <SelectContent>
                                                {SHIPMENT_EVENT_OPTIONS.map((option) => <SelectItem key={option} value={option}>{SHIPMENT_STATUS_LABEL[option]}</SelectItem>)}
                                            </SelectContent>
                                        </Select>
                                    </div>
                                    <div className="space-y-1">
                                        <Label htmlFor="shipment-event-location">Dónde</Label>
                                        <Input id="shipment-event-location" className="h-11 lg:h-9" value={location} maxLength={200} onChange={(event) => setLocation(event.target.value)} />
                                    </div>
                                    <div className="space-y-1 sm:col-span-2">
                                        <Label htmlFor="shipment-event-description">Detalle{needsDetail ? " *" : ""}</Label>
                                        <Input id="shipment-event-description" className="h-11 lg:h-9" value={description} maxLength={500} aria-required={needsDetail} aria-invalid={Boolean(eventError)} aria-describedby={eventError ? "shipment-event-error" : undefined} onChange={(event) => { setDescription(event.target.value); setEventError(""); }} />
                                        {eventError ? <p id="shipment-event-error" role="alert" className="text-sm text-destructive">{eventError}</p> : null}
                                    </div>
                                    <div className="space-y-1">
                                        <Label htmlFor="shipment-event-eta">Nueva fecha estimada de entrega</Label>
                                        <ArgentinaDateInput id="shipment-event-eta" value={newEta} onChange={setNewEta} ariaLabel="Nueva fecha estimada de entrega" />
                                    </div>
                                </div>
                                <p className="text-xs text-muted-foreground">La entrega se registra desde el pedido, donde se carga quién recibió.</p>
                                {confirmClose ? (
                                    <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm">
                                        Esto cierra el envío y no se puede reabrir. Si es correcto, tocá de nuevo el botón.
                                    </p>
                                ) : null}
                                <div className="flex justify-end">
                                    <Button type="submit" className="h-11 lg:h-9" disabled={eventMutation.isPending}>
                                        {eventMutation.isPending ? "Guardando…" : confirmClose ? "Sí, cerrar el envío" : "Registrar novedad"}
                                    </Button>
                                </div>
                            </form>
                        ) : null}
                    </div>
                ) : null}
            </DialogContent>
        </Dialog>
    );
}

const CLAIM_TEXT = {
    open: "En gestión",
    recovered: "El transportista pagó",
    dismissed: "Cerrado sin cobrar",
} as const;

/** ADR-035: el reclamo al transportista por un envío extraviado ya dado de baja. */
function CarrierClaim({ shipment, canEdit, onChanged }: { shipment: Shipment; canEdit: boolean; onChanged: () => void }) {
    const [outcome, setOutcome] = useState<"recovered" | "dismissed">("recovered");
    const [amount, setAmount] = useState("");
    const [notes, setNotes] = useState("");
    const [error, setError] = useState("");
    const claimMutation = useMutation({
        meta: { silentError: true },
        mutationFn: (data: Parameters<typeof shippingApi.updateCarrierClaim>[1]) => shippingApi.updateCarrierClaim(shipment.id, data),
        onSuccess: onChanged,
    });
    const status = shipment.carrier_claim_status;
    if (!status) return null;

    async function save(next: "open" | "recovered" | "dismissed") {
        const value = Math.round(Number(amount.trim().replace(/\./g, "").replace(",", ".")) * 100) / 100;
        if (next === "recovered" && !(value > 0)) {
            setError("Indicá cuánto pagó el transportista, por ejemplo 15000,50.");
            return;
        }
        setError("");
        try {
            await claimMutation.mutateAsync({ status: next, ...(next === "recovered" ? { amount: value } : {}), ...(notes.trim() ? { notes: notes.trim() } : {}) });
            toast.success(next === "open" ? "Reclamo reabierto" : "Reclamo cerrado");
            setAmount("");
            setNotes("");
        } catch (saveError) {
            setError(getErrorMessage(saveError, "No se pudo guardar el reclamo."));
        }
    }

    return (
        <div className="space-y-2 border-t border-destructive/30 pt-2">
            <p>
                <strong>Reclamo al transportista:</strong> {CLAIM_TEXT[status]}
                {status === "recovered" && shipment.carrier_claim_amount != null ? ` (${formatMoney(shipment.carrier_claim_amount)})` : ""}
                {shipment.carrier_claim_notes ? `. ${shipment.carrier_claim_notes}` : ""}
            </p>
            {status === "recovered" ? (
                <p className="text-xs text-muted-foreground">Lo que pagó el transportista se registra aparte, como ingreso en la caja o en el banco: acá solo queda anotado el reclamo.</p>
            ) : null}
            {canEdit && status === "open" ? (
                <form className="grid gap-3 sm:grid-cols-2" noValidate onSubmit={(event) => { event.preventDefault(); void save(outcome); }}>
                    <div className="space-y-1">
                        <Label htmlFor="claim-outcome">Cómo terminó</Label>
                        <Select value={outcome} onValueChange={(value) => { setOutcome(value as "recovered" | "dismissed"); setError(""); }}>
                            <SelectTrigger id="claim-outcome" className="h-11 lg:h-9"><SelectValue /></SelectTrigger>
                            <SelectContent>
                                <SelectItem value="recovered">El transportista pagó</SelectItem>
                                <SelectItem value="dismissed">No pagó: se cierra sin cobrar</SelectItem>
                            </SelectContent>
                        </Select>
                    </div>
                    {outcome === "recovered" ? (
                        <div className="space-y-1">
                            <Label htmlFor="claim-amount">Cuánto pagó *</Label>
                            <Input id="claim-amount" className="h-11 lg:h-9" inputMode="decimal" value={amount} aria-required="true" aria-invalid={Boolean(error)} aria-describedby={error ? "claim-error" : undefined} onChange={(event) => { setAmount(event.target.value); setError(""); }} />
                        </div>
                    ) : null}
                    <div className="space-y-1 sm:col-span-2">
                        <Label htmlFor="claim-notes">Notas (número de reclamo, con quién se habló)</Label>
                        <Input id="claim-notes" className="h-11 lg:h-9" value={notes} maxLength={500} onChange={(event) => setNotes(event.target.value)} />
                    </div>
                    {error ? <p id="claim-error" role="alert" className="text-sm text-destructive sm:col-span-2">{error}</p> : null}
                    <div className="flex justify-end sm:col-span-2">
                        <Button type="submit" variant="outline" className="h-11 lg:h-9" disabled={claimMutation.isPending}>
                            {claimMutation.isPending ? "Guardando…" : "Cerrar el reclamo"}
                        </Button>
                    </div>
                </form>
            ) : null}
            {canEdit && status !== "open" ? (
                <div className="flex justify-end">
                    <Button type="button" variant="outline" className="h-11 lg:h-9" disabled={claimMutation.isPending} onClick={() => void save("open")}>Reabrir el reclamo</Button>
                </div>
            ) : null}
        </div>
    );
}

function CarrierDialog({ carrier, onClose, onSaved }: { carrier: Carrier | null; onClose: () => void; onSaved: () => void }) {
    const [name, setName] = useState(carrier?.name ?? "");
    const [phone, setPhone] = useState(carrier?.phone ?? "");
    const [template, setTemplate] = useState(carrier?.tracking_url_template ?? "");
    const [notes, setNotes] = useState(carrier?.notes ?? "");
    const [active, setActive] = useState(carrier ? Boolean(Number(carrier.active)) : true);
    const [error, setError] = useState("");
    const saveMutation = useMutation({
        mutationFn: () => {
            const data = { name: name.trim(), phone: phone.trim() || null, tracking_url_template: template.trim() || null, notes: notes.trim() || null, active };
            return carrier ? shippingApi.updateCarrier(carrier.id, data) : shippingApi.createCarrier(data);
        },
    });

    async function save() {
        if (name.trim().length < 2) {
            setError("Ingresá el nombre del transportista");
            document.getElementById("carrier-name")?.focus();
            return;
        }
        if (template.trim() && !/^https?:\/\//i.test(template.trim())) {
            setError("La página de seguimiento tiene que empezar con https://");
            document.getElementById("carrier-template")?.focus();
            return;
        }
        if (template.trim() && !template.includes("{code}")) {
            setError("La página de seguimiento tiene que incluir {code} donde va el código");
            document.getElementById("carrier-template")?.focus();
            return;
        }
        setError("");
        try {
            await saveMutation.mutateAsync();
            toast.success(carrier ? "Transportista actualizado" : "Transportista creado");
            onSaved();
            onClose();
        } catch (saveError) {
            showErrorToast("No se pudo guardar el transportista", saveError);
        }
    }

    return (
        <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
            <DialogContent className="w-[95vw] max-h-[92vh] overflow-y-auto sm:max-w-lg">
                <DialogHeader>
                    <DialogTitle>{carrier ? "Editar transportista" : "Nuevo transportista"}</DialogTitle>
                    <DialogDescription>Con estos datos se arma el enlace de seguimiento de cada envío.</DialogDescription>
                </DialogHeader>
                <form noValidate className="space-y-3" onSubmit={(event) => { event.preventDefault(); void save(); }}>
                    <div className="space-y-1">
                        <Label htmlFor="carrier-name">Nombre *</Label>
                        <Input id="carrier-name" className="h-11 lg:h-9" value={name} maxLength={120} onChange={(event) => setName(event.target.value)} />
                    </div>
                    <div className="space-y-1">
                        <Label htmlFor="carrier-phone">Teléfono</Label>
                        <Input id="carrier-phone" className="h-11 lg:h-9" inputMode="tel" value={phone} maxLength={60} onChange={(event) => setPhone(event.target.value)} />
                    </div>
                    <div className="space-y-1">
                        <Label htmlFor="carrier-template">Página de seguimiento</Label>
                        <Input
                            id="carrier-template"
                            className="h-11 lg:h-9"
                            placeholder="https://transportista.com/seguimiento/{code}"
                            value={template}
                            maxLength={500}
                            aria-describedby="carrier-template-help"
                            onChange={(event) => setTemplate(event.target.value)}
                        />
                        <p id="carrier-template-help" className="text-xs text-muted-foreground">
                            Es opcional. Abrí un envío en la página del transportista, copiá la dirección y reemplazá el número de seguimiento por {"{code}"}.
                        </p>
                    </div>
                    <div className="space-y-1">
                        <Label htmlFor="carrier-notes">Notas</Label>
                        <Input id="carrier-notes" className="h-11 lg:h-9" value={notes} maxLength={500} onChange={(event) => setNotes(event.target.value)} />
                    </div>
                    {carrier ? (
                        <div className="flex min-h-11 items-center gap-2">
                            <input id="carrier-active" type="checkbox" checked={active} onChange={(event) => setActive(event.target.checked)} className="h-4 w-4 cursor-pointer rounded accent-primary" />
                            <Label htmlFor="carrier-active" className="cursor-pointer">Activo (aparece al despachar)</Label>
                        </div>
                    ) : null}
                    {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
                    <div className="flex flex-col-reverse gap-2 border-t pt-3 sm:flex-row sm:justify-end">
                        <Button type="button" variant="outline" className="h-11 lg:h-9" onClick={onClose}>Cancelar</Button>
                        <Button type="submit" className="h-11 lg:h-9" disabled={saveMutation.isPending}>{saveMutation.isPending ? "Guardando..." : "Guardar"}</Button>
                    </div>
                </form>
            </DialogContent>
        </Dialog>
    );
}
