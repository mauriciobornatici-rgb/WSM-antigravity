import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ExternalLink, Plus } from "lucide-react";
import { toast } from "sonner";
import { hasPermission, PERMISSIONS } from "@wsm/common";
import { useAuth } from "@/context/AuthContext";
import { showErrorToast } from "@/lib/errorHandling";
import {
    SHIPMENT_EVENT_OPTIONS, SHIPMENT_STATUS_LABEL, isShipmentOpen, shipmentDestination, shippingApi,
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
    { value: "all", label: "Todos" },
];

const dateTime = (value?: string | null) => (value ? new Date(value).toLocaleString("es-AR", { dateStyle: "short", timeStyle: "short" }) : "—");
const dateOnly = (value?: string | null) => (value ? new Date(value).toLocaleDateString("es-AR") : "—");

function StatusBadge({ shipment }: { shipment: Pick<Shipment, "status" | "overdue"> }) {
    return (
        <span className="inline-flex flex-wrap items-center gap-1">
            <Badge variant={shipment.status === "delivered" ? "default" : "outline"}>{SHIPMENT_STATUS_LABEL[shipment.status]}</Badge>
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
    const shipmentsQuery = useQuery({
        queryKey: ["shipments", filter, carrierFilter],
        queryFn: () => shippingApi.getShipments({
            ...(filter !== "all" ? { status: filter } : {}),
            ...(carrierFilter !== "all" ? { carrier_id: carrierFilter } : {}),
        }),
    });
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
                    <div className="grid gap-3 sm:grid-cols-2 lg:max-w-xl">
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
                            <span>No pudimos cargar los envíos.</span>
                            <Button size="sm" variant="outline" onClick={() => void shipmentsQuery.refetch()}>Reintentar</Button>
                        </div>
                    ) : null}

                    <div className="overflow-x-auto rounded-md border">
                        <Table className="min-w-[860px]">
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
                                ) : shipments.length === 0 ? (
                                    <TableRow><TableCell colSpan={7} className="py-8 text-center text-muted-foreground">No hay envíos para este filtro.</TableCell></TableRow>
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
                                            {carriersQuery.isLoading ? "Cargando…" : "Todavía no cargaste transportistas."}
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

    async function addEvent() {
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
                    <DialogTitle>Seguimiento del envío</DialogTitle>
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
                                            Ver en el transportista <ExternalLink className="h-3 w-3" aria-hidden="true" />
                                        </a>
                                    ) : null}
                                </dd>
                            </div>
                            <div><dt className="text-xs text-muted-foreground">Bultos</dt><dd>{shipment.packages}</dd></div>
                            <div className="sm:col-span-2"><dt className="text-xs text-muted-foreground">Destino</dt><dd>{shipmentDestination(shipment)}</dd></div>
                            <div><dt className="text-xs text-muted-foreground">Para</dt><dd>{shipment.recipient_name || "—"}{shipment.recipient_phone ? ` · ${shipment.recipient_phone}` : ""}</dd></div>
                            <div><dt className="text-xs text-muted-foreground">Despachó</dt><dd>{shipment.dispatched_by_name || "—"} · {dateTime(shipment.dispatched_at)}</dd></div>
                            <div><dt className="text-xs text-muted-foreground">Debía llegar</dt><dd>{dateOnly(shipment.estimated_delivery)}</dd></div>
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

                        {canDispatch && isShipmentOpen(shipment.status) ? (
                            <form
                                className="space-y-3 rounded-md border p-3"
                                onSubmit={(event) => { event.preventDefault(); void addEvent(); }}
                            >
                                <h3 className="text-sm font-semibold">Registrar una novedad</h3>
                                <div className="grid gap-3 sm:grid-cols-2">
                                    <div className="space-y-1">
                                        <Label htmlFor="shipment-event-status">Qué pasó</Label>
                                        <Select value={status} onValueChange={(value) => setStatus(value as ShipmentEventStatus)}>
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
                                        <Label htmlFor="shipment-event-description">Detalle</Label>
                                        <Input id="shipment-event-description" className="h-11 lg:h-9" value={description} maxLength={500} onChange={(event) => setDescription(event.target.value)} />
                                    </div>
                                    <div className="space-y-1">
                                        <Label htmlFor="shipment-event-eta">Nueva fecha estimada (si cambió)</Label>
                                        <ArgentinaDateInput id="shipment-event-eta" value={newEta} onChange={setNewEta} ariaLabel="Nueva fecha estimada de entrega" />
                                    </div>
                                </div>
                                <p className="text-xs text-muted-foreground">La entrega se registra desde el pedido, donde se carga quién recibió.</p>
                                <div className="flex justify-end">
                                    <Button type="submit" className="h-11 lg:h-9" disabled={eventMutation.isPending}>
                                        {eventMutation.isPending ? "Guardando..." : "Registrar novedad"}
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
            <DialogContent className="w-[95vw] sm:max-w-lg">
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
                            Escribí {"{code}"} donde va el código de seguimiento. Es opcional.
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
