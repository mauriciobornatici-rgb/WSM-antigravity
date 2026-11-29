import { httpClient } from "./httpClient";

// Plan integral, etapa 2: transportistas y envíos.

export type Carrier = {
    id: string;
    name: string;
    tracking_url_template?: string | null;
    phone?: string | null;
    notes?: string | null;
    active: number | boolean;
};

export type CarrierInput = {
    name: string;
    tracking_url_template?: string | null;
    phone?: string | null;
    notes?: string | null;
    active?: boolean;
};

export type ShipmentStatus =
    | "dispatched" | "in_transit" | "at_branch" | "out_for_delivery" | "delivery_failed"
    | "delayed" | "returned_to_sender" | "lost" | "delivered" | "cancelled";

export type ShipmentEvent = {
    id: string;
    status: ShipmentStatus;
    occurred_at: string;
    description?: string | null;
    location?: string | null;
    source: "manual" | "system" | "tiendanube";
    user_name?: string | null;
};

export type Shipment = {
    id: string;
    order_id: string;
    direction: "outbound" | "inbound";
    carrier_id?: string | null;
    carrier_name?: string | null;
    tracking_code?: string | null;
    tracking_url?: string | null;
    status: ShipmentStatus;
    overdue: boolean;
    recipient_name?: string | null;
    recipient_dni?: string | null;
    recipient_phone?: string | null;
    address_line?: string | null;
    city?: string | null;
    province?: string | null;
    postal_code?: string | null;
    packages: number;
    estimated_delivery?: string | null;
    dispatched_at?: string | null;
    dispatched_by_name?: string | null;
    delivered_at?: string | null;
    received_by_name?: string | null;
    received_by_dni?: string | null;
    notes?: string | null;
    order_customer_name?: string | null;
    order_status?: string | null;
    /** Reclamo al transportista por un envío extraviado dado de baja. */
    carrier_claim_status?: "open" | "recovered" | "dismissed" | null;
    carrier_claim_amount?: number | string | null;
    carrier_claim_notes?: string | null;
    ordered_at?: string | null;
    external_source?: string | null;
    events?: ShipmentEvent[];
};

export type ShipmentFilter = "open" | "overdue" | "claims" | "delivered" | "returned_to_sender" | "lost" | "";

// Novedades que se cargan a mano. La entrega se registra desde el pedido (deja quién recibió).
export type ShipmentEventStatus = Exclude<ShipmentStatus, "dispatched" | "delivered">;

export type ShipmentEventInput = {
    status: ShipmentEventStatus;
    description?: string;
    location?: string;
    estimated_delivery?: string;
};

function query(params: Record<string, string | undefined>): string {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value) search.append(key, value);
    const text = search.toString();
    return text ? `?${text}` : "";
}

export const shippingApi = {
    getCarriers: (all = false) => httpClient.get<Carrier[]>(`/api/carriers${all ? "?all=true" : ""}`),
    createCarrier: (data: CarrierInput) => httpClient.post<Carrier>("/api/carriers", data),
    updateCarrier: (id: string, data: CarrierInput) => httpClient.put<Carrier>(`/api/carriers/${id}`, data),
    getShipments: (filters: { status?: string; carrier_id?: string; order_id?: string; q?: string; from?: string; to?: string } = {}) =>
        httpClient.get<Shipment[]>(`/api/shipments${query(filters)}`),
    getShipment: (id: string) => httpClient.get<Shipment>(`/api/shipments/${id}`),
    updateCarrierClaim: (id: string, data: { status: "open" | "recovered" | "dismissed"; amount?: number; notes?: string }) =>
        httpClient.put<{ success: boolean }>(`/api/shipments/${id}/carrier-claim`, data),
    writeOffLostShipment: (id: string) =>
        httpClient.post<{ credit_note_number: string | null; total_amount: number }>(`/api/shipments/${id}/write-off`, {}),

    addShipmentEvent: (id: string, data: ShipmentEventInput) =>
        httpClient.post<{ success: boolean }>(`/api/shipments/${id}/events`, data),
};

export const SHIPMENT_STATUS_LABEL: Record<ShipmentStatus, string> = {
    dispatched: "Despachado",
    in_transit: "En tránsito",
    at_branch: "En sucursal",
    out_for_delivery: "En reparto",
    delivery_failed: "Intento fallido",
    delayed: "Demorado",
    returned_to_sender: "Devuelto al remitente",
    lost: "Extraviado",
    cancelled: "Anulado (pedido anulado)",
    delivered: "Entregado",
};

export const SHIPMENT_EVENT_OPTIONS: ShipmentEventStatus[] = [
    "in_transit", "at_branch", "out_for_delivery", "delivery_failed", "delayed", "returned_to_sender", "lost",
];

const FINAL_STATUSES: ShipmentStatus[] = ["delivered", "returned_to_sender", "lost", "cancelled"];
/** Estados que piden atención: se muestran destacados. */
export const PROBLEM_STATUSES: ShipmentStatus[] = ["delivery_failed", "delayed", "returned_to_sender", "lost"];
/** Novedades que cierran el envío o necesitan explicación. */
export const CLOSING_EVENT_STATUSES: ShipmentStatus[] = ["returned_to_sender", "lost"];
export const isShipmentOpen = (status: ShipmentStatus) => !FINAL_STATUSES.includes(status);

// Destino en una línea: dirección, localidad, provincia y código postal, lo que haya.
export function shipmentDestination(shipment: Pick<Shipment, "address_line" | "city" | "province" | "postal_code">): string {
    const place = [shipment.city, shipment.province].filter(Boolean).join(", ");
    const postal = shipment.postal_code ? `(${shipment.postal_code})` : "";
    return [shipment.address_line, [place, postal].filter(Boolean).join(" ")].filter(Boolean).join(" · ") || "Sin destino cargado";
}
