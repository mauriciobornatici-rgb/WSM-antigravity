import type { OrderItem } from "@/types"

export type WarrantyRow = {
    id: string;
    created_at: string;
    client_name: string;
    product_name: string;
    issue_description: string;
    status: string;
};

export type ClientReturnItemRow = {
    id?: string;
    product_id?: string;
    product_name: string;
    product?: {
        name?: string;
    };
    sku?: string;
    quantity: number;
    unit_price: number;
    vat_rate?: number;
    condition_status?: string;
    reason_code?: string;
    item_condition?: string;
};

export type ClientReturnRow = {
    id: string;
    created_at: string;
    client_name: string;
    client_id?: string;
    order_id?: string;
    reason: string;
    status: string;
    total_amount: number;
    // Lo que ya se le devolvió en dinero; el resto queda como saldo a favor.
    refunded_amount: number;
    channel?: string;
    closed_reason?: string;
    received_by_name?: string;
    items?: ClientReturnItemRow[];
};

export type CreditNoteRow = {
    id: string;
    number: string;
    created_at: string;
    client_name: string;
    amount: number;
    status: string;
    point_of_sale?: number | undefined;
    credit_note_type?: string | undefined;
    cae?: string | undefined;
    cae_expiration_date?: string | undefined;
    arca_voucher_number?: number | undefined;
    arca_last_error?: string | null | undefined;
    arca_attempts?: number | undefined;
    arca_requested_at?: string | null | undefined;
    reference_type?: string | undefined;
    reference_id?: string | undefined;
    customer_name?: string | undefined;
    notes?: string | undefined;
};

export type GenericRow = Record<string, unknown>;

export type ReturnFormItem = {
    product_id: string;
    product_name: string;
    quantity: number;
    max_quantity: number;
    condition_status: string;
    unit_price: number;
    // Por qué volvió y en qué estado (aparte de a dónde va la unidad).
    reason_code?: string;
    item_condition?: string;
};

export type SupplierReturnItem = {
    id: string;
    return_id: string;
    product_id: string;
    product_name: string;
    sku: string;
    quantity: number;
    unit_cost: number;
    vat_rate?: number;
    reason?: string;
};

export type SupplierReturnFormItem = {
    product_id: string;
    quantity: number;
    unit_cost: number;
    // Typed by purchasing (ADR-028); undefined or empty: the last invoiced cost applies.
    cost_input?: string;
    reason: string;
};

export type SupplierReturnFormField = keyof SupplierReturnFormItem;

export type OrderReturnSourceItem = OrderItem & {
    product?: {
        name?: string;
    };
};

export interface SupplierReturnRow {
    id: string;
    return_number: string;
    supplier_id: string;
    supplier_name: string;
    date: string;
    status: 'draft' | 'approved' | 'cancelled';
    notes?: string;
    created_at: string;
    items: SupplierReturnItem[];
}
