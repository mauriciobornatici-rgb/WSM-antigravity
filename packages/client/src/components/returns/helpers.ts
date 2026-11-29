import type { WarrantyRow, ClientReturnRow, ClientReturnItemRow, CreditNoteRow, GenericRow } from "@/types/returns"
import { createClientUuid } from "@/lib/clientUuid"

export function readText(value: unknown, fallback = "-"): string {
    return typeof value === "string" && value.length > 0 ? value : fallback
}

export function readNumber(value: unknown): number {
    const parsed = Number(value || 0)
    return Number.isFinite(parsed) ? parsed : 0
}

export function readIsoDate(value: unknown): string {
    return typeof value === "string" && value.length > 0 ? value : new Date().toISOString()
}

export function isGenericRow(value: unknown): value is GenericRow {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function mapClientReturnItemRows(value: unknown): ClientReturnItemRow[] | undefined {
    if (!Array.isArray(value)) return undefined
    return value.filter(isGenericRow).map((item) => ({
        ...(typeof item.id === "string" ? { id: item.id } : {}),
        ...(typeof item.product_id === "string" ? { product_id: item.product_id } : {}),
        product_name: readText(item.product_name, "Producto desconocido"),
        ...(isGenericRow(item.product) && typeof item.product.name === "string"
            ? { product: { name: item.product.name } }
            : {}),
        ...(typeof item.sku === "string" ? { sku: item.sku } : {}),
        quantity: readNumber(item.quantity),
        unit_price: readNumber(item.unit_price),
        ...(typeof item.condition_status === "string" ? { condition_status: item.condition_status } : {}),
        ...(typeof item.reason_code === "string" && item.reason_code ? { reason_code: item.reason_code } : {}),
        ...(typeof item.item_condition === "string" && item.item_condition ? { item_condition: item.item_condition } : {}),
    }))
}

export function warrantyStatusLabel(status: string): string {
    const labels: Record<string, string> = {
        initiated: "Iniciada",
        received: "Recibida",
        in_progress: "En proceso",
        resolved: "Resuelta",
        rejected: "Rechazada",
        cancelled: "Anulada",
        closed: "Cerrada",
    }
    return labels[status] ?? status
}

export function returnStatusLabel(status: string): string {
    const labels: Record<string, string> = {
        draft: "Borrador",
        initiated: "Iniciada",
        pending: "Pendiente",
        approved: "Aprobada",
        rejected: "Rechazada",
        cancelled: "Anulada",
        closed: "Cerrada",
    }
    return labels[status] ?? status
}

export function creditNoteStatusLabel(status: string): string {
    const labels: Record<string, string> = {
        draft: "Borrador",
        pending: "Pendiente",
        issued: "Emitida",
        authorizing: "En verificación con ARCA",
        authorized: "Autorizada",
        arca_conflict: "Conflicto con ARCA: revisar",
        internal: "Interna (no fiscal)",
        approved: "Aprobada",
        cancelled: "Anulada",
        closed: "Cerrada",
    }
    return labels[status] ?? status
}

/** ADR-024: an internal note annuls an invoice ARCA did not authorize. It is never fiscal. */
export function isInternalCreditNote(row: { status?: string | null; credit_note_type?: string | null | undefined }): boolean {
    return row.status === "internal" || String(row.credit_note_type || "").toUpperCase() === "INT"
}

export function mapWarrantyRows(rows: GenericRow[]): WarrantyRow[] {
    return rows.map((row) => ({
        id: readText(row.id, createClientUuid()),
        created_at: readIsoDate(row.created_at),
        client_name: readText(row.client_name),
        product_name: readText(row.product_name),
        issue_description: readText(row.issue_description),
        status: readText(row.status, "initiated"),
    }))
}

export function mapClientReturnRows(rows: GenericRow[]): ClientReturnRow[] {
    return rows.map((row) => {
        const items = mapClientReturnItemRows(row.items)
        const mapped: ClientReturnRow = {
            id: readText(row.id, createClientUuid()),
            created_at: readIsoDate(row.created_at),
            client_name: readText(row.client_name, readText(row.customer_name, "Consumidor final")),
            reason: readText(row.reason, ""),
            status: readText(row.status, "draft"),
            total_amount: readNumber(row.total_amount),
            refunded_amount: readNumber(row.refunded_amount),
        }
        if (typeof row.order_id === "string") {
            mapped.order_id = row.order_id
        }
        if (typeof row.client_id === "string") mapped.client_id = row.client_id
        if (typeof row.channel === "string") mapped.channel = row.channel
        if (typeof row.closed_reason === "string" && row.closed_reason) mapped.closed_reason = row.closed_reason
        if (typeof row.received_by_name === "string") mapped.received_by_name = row.received_by_name
        if (items) {
            mapped.items = items
        }
        return mapped
    })
}

export function mapCreditNoteRows(rows: GenericRow[]): CreditNoteRow[] {
    return rows.map((row) => ({
        id: readText(row.id, createClientUuid()),
        number: readText(row.number, "-"),
        created_at: readIsoDate(row.created_at),
        // An anonymous note shows the buyer name it was issued with.
        client_name: readText(row.client_name, readText(row.customer_name, "Consumidor Final")),
        amount: readNumber(row.amount),
        status: readText(row.status, "issued"),
        point_of_sale: row.point_of_sale ? Number(row.point_of_sale) : undefined,
        credit_note_type: typeof row.credit_note_type === "string" ? row.credit_note_type : undefined,
        cae: typeof row.cae === "string" ? row.cae : undefined,
        cae_expiration_date: typeof row.cae_expiration_date === "string" ? row.cae_expiration_date : undefined,
        arca_voucher_number: row.arca_voucher_number ? Number(row.arca_voucher_number) : undefined,
        arca_last_error: typeof row.arca_last_error === "string" ? row.arca_last_error : null,
        arca_attempts: typeof row.arca_attempts === "number" ? row.arca_attempts : undefined,
        arca_requested_at: typeof row.arca_requested_at === "string" ? row.arca_requested_at : null,
        reference_type: typeof row.reference_type === "string" ? row.reference_type : undefined,
        reference_id: typeof row.reference_id === "string" ? row.reference_id : undefined,
        customer_name: typeof row.customer_name === "string" ? row.customer_name : undefined,
        notes: typeof row.notes === "string" ? row.notes : undefined,
    }))
}

// Plan integral 3.3: por qué volvió cada producto y en qué estado.
export const RETURN_REASONS = [
    { value: "size", label: "Talle o medida" },
    { value: "defect", label: "Falla o defecto" },
    { value: "wrong_item", label: "No era lo que pidió" },
    { value: "regret", label: "Se arrepintió" },
    { value: "other", label: "Otro motivo" },
] as const

const RETURN_CHANNEL_LABELS: Record<string, string> = { counter: "En el local", shipment: "Por envío", lost_shipment: "Envío extraviado" }

export function returnChannelLabel(channel: string | undefined): string {
    return channel ? RETURN_CHANNEL_LABELS[channel] ?? "Sin indicar" : "Sin indicar"
}

/** "Talle o medida (nuevo, sin uso)" por cada producto, sin repetir. */
export function returnItemsSummary(items: ClientReturnItemRow[] | undefined): string {
    const parts = new Set<string>()
    for (const item of items ?? []) {
        const reason = RETURN_REASONS.find((option) => option.value === item.reason_code)?.label
        const condition = RETURN_ITEM_CONDITIONS.find((option) => option.value === item.item_condition)?.label
        if (reason && condition) parts.add(`${reason} (${condition.toLowerCase()})`)
        else if (reason || condition) parts.add(reason || condition || "")
    }
    return [...parts].join(" · ")
}

/** Un producto roto o con falla no debería volver al stock para la venta. */
export function returnsToStockDamaged(item: { quantity: number; condition_status: string; reason_code?: string; item_condition?: string }): boolean {
    return item.quantity > 0 && item.condition_status === "sellable" && (item.item_condition === "damaged" || item.reason_code === "defect")
}

export const RETURN_ITEM_CONDITIONS = [
    { value: "new", label: "Nuevo, sin uso" },
    { value: "used", label: "Usado" },
    { value: "damaged", label: "Dañado" },
] as const
