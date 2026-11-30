import { z } from 'zod';
import { uuidSchema, optionalUuidSchema, paginationQuerySchema } from './common.js';
import { orderPaymentMethodSchema } from './order.js';

export const shiftPaymentMethodSchema = z.enum([
  'cash',
  'debit_card',
  'credit_card',
  'card',
  'transfer',
  'qr',
  'credit_account',
  'other',
]);

// 1. Order Status and Dispatch
export const orderStatusSchema = z.object({
  status: z.enum([
    'pending',
    'picking',
    'confirmed',
    'paid',
    'packed',
    'dispatched',
    'delivered',
    'completed',
    'cancelled',
    'returned',
  ]),
});

export const orderDispatchSchema = z.object({
  shipping_method: z.enum(['pickup', 'delivery']),
  tracking_number: z.string().max(100).nullable().optional(),
  estimated_delivery: z.string().nullable().optional(), // standard string representation of date or iso date
  shipping_address: z.string().max(500).nullable().optional(),
  recipient_name: z.string().nullable().optional(),
  recipient_dni: z.string().nullable().optional(),
  // Plan integral, etapa 2: a delivery says who carries it and where it goes.
  carrier_id: optionalUuidSchema,
  recipient_phone: z.string().max(60).nullable().optional(),
  city: z.string().max(120).nullable().optional(),
  province: z.string().max(120).nullable().optional(),
  postal_code: z.string().max(20).nullable().optional(),
  packages: z.coerce.number().int().min(1).max(999).optional(),
  notes: z.string().max(1000).nullable().optional(),
});

export const carrierSchema = z.object({
  name: z.string().trim().min(2).max(120),
  // Where the carrier shows a shipment: {code} is replaced by the tracking code.
  tracking_url_template: z.preprocess(
    (value) => (value === '' ? null : value),
    z.string().trim().url().max(500).refine((value) => /^https?:\/\//i.test(value), {
      message: 'La dirección de seguimiento tiene que empezar con https://',
    }).refine((value) => value.includes('{code}'), {
      message: 'La dirección de seguimiento tiene que incluir {code}',
    }).nullable().optional()
  ),
  phone: z.string().max(60).nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
  active: z.boolean().optional(),
});

export const shipmentFiltersSchema = z.object({
  status: z.enum(['open', 'overdue', 'claims', 'dispatched', 'in_transit', 'at_branch', 'out_for_delivery', 'delivery_failed',
    'delayed', 'returned_to_sender', 'lost', 'delivered', 'cancelled']).optional(),
  carrier_id: optionalUuidSchema,
  order_id: optionalUuidSchema,
  direction: z.enum(['outbound', 'inbound']).optional(),
  // Customer, recipient, tracking code or carrier.
  q: z.string().trim().max(100).optional(),
  // Dispatched between these days (YYYY-MM-DD).
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

// News of a shipment on its way. The delivery itself is recorded on the order (who received it).
export const shipmentEventSchema = z.object({
  status: z.enum(['in_transit', 'at_branch', 'out_for_delivery', 'delivery_failed', 'delayed', 'returned_to_sender', 'lost']),
  description: z.string().trim().max(500).nullable().optional(),
  location: z.string().trim().max(200).nullable().optional(),
  occurred_at: z.string().datetime().nullable().optional(),
  estimated_delivery: z.string().refine((value) => !Number.isNaN(Date.parse(value)), { message: 'Fecha no válida' }).nullable().optional(),
}).refine((data) => !['delivery_failed', 'returned_to_sender', 'lost'].includes(data.status) || Boolean(data.description), {
  path: ['description'],
  message: 'Contá qué pasó con el envío.',
});

// ADR-035: the claim to the carrier for a lost shipment written off.
export const carrierClaimSchema = z.object({
  status: z.enum(['open', 'recovered', 'dismissed']),
  amount: z.coerce.number().positive().max(999999999.99).optional(),
  notes: z.string().trim().max(500).nullable().optional(),
});

export const orderDeliverSchema = z.object({
  recipient_name: z.string().min(1),
  recipient_dni: z.string().min(1),
  delivery_notes: z.string().nullable().optional(),
});

// ADR-022: annul an invoice ARCA never authorized and issue it again (letter and/or customer).
export const invoiceReissueSchema = z.object({
  invoice_type: z.enum(['A', 'B', 'C', 'TK']).optional(),
  client_id: z.string().uuid().nullable().optional(),
});

export const orderInvoiceSchema = z.object({
  invoice_type: z.enum(['A', 'B', 'C', 'TK']).optional(),
  point_of_sale: z.coerce.number().int().min(1).optional(),
  payments: z.array(
    z.object({
      method: orderPaymentMethodSchema,
      amount: z.coerce.number().positive(),
    })
  ).min(1).optional(),
  // ADR-037: the register the cash enters when more than one is open.
  cash_register_id: optionalUuidSchema,
  notes: z.string().nullable().optional(),
});

export const orderItemPickSchema = z.object({
  picked_quantity: z.coerce.number().int().min(0),
});

// 2. Purchase Orders & Procurement
// AUD-018: the amounts of a purchase document fit DECIMAL(15,2) (a typo answers 400, not a 500).
const MAX_DOCUMENT_AMOUNT = 999_999_999;
// A calendar date as the forms send it (YYYY-MM-DD), and a real one.
const isoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'La fecha va como AAAA-MM-DD')
  .refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value), {
    message: 'Fecha inexistente',
  });
// A net unit cost: it becomes the product's cost and values its stock (ADR-027). The bound keeps
// a typo from overflowing the DECIMAL columns or posting an absurd entry.
const unitCostSchema = z.coerce.number().min(0).max(99_999_999);

export const purchaseOrderItemSchema = z.object({
  product_id: uuidSchema,
  quantity_ordered: z.coerce.number().int().min(1).optional(),
  quantity: z.coerce.number().int().min(1).optional(),
  unit_cost: unitCostSchema,
}).refine(data => (data.quantity_ordered !== undefined) !== (data.quantity !== undefined), {
  message: "Debe proveer quantity_ordered o quantity, pero no ambos.",
  path: ["quantity_ordered"]
});

export const purchaseOrderSchema = z.object({
  supplier_id: uuidSchema,
  order_date: z.string().min(1),
  expected_delivery_date: z.string().nullable().optional(),
  items: z.array(purchaseOrderItemSchema).min(1),
  notes: z.string().nullable().optional(),
});

export const purchaseOrderStatusSchema = z.object({
  status: z.enum(['draft', 'sent', 'partial', 'received', 'cancelled']),
});

export const purchaseOrderFiltersSchema = z.object({
  supplier_id: optionalUuidSchema,
  status: z.enum(['draft', 'sent', 'partial', 'received', 'cancelled']).optional(),
});

// 3. Receptions
export const receptionItemSchema = z.object({
  product_id: uuidSchema,
  po_item_id: optionalUuidSchema,
  quantity_expected: z.coerce.number().int().min(0).optional(),
  quantity_received: z.coerce.number().int().min(0),
  unit_cost: unitCostSchema.optional(),
  location_assigned: z.string().nullable().optional(),
  batch_number: z.string().nullable().optional(),
  expiration_date: z.string().nullable().optional(),
  status: z.enum(['approved', 'rejected']).optional(),
  notes: z.string().nullable().optional(),
});

export const receptionSchema = z.object({
  purchase_order_id: optionalUuidSchema,
  supplier_id: uuidSchema,
  remito_number: z.string().nullable().optional(),
  items: z.array(receptionItemSchema).min(1),
  notes: z.string().nullable().optional(),
});

export const receptionFiltersSchema = z.object({
  supplier_id: optionalUuidSchema,
  status: z.enum(['pending_qc', 'approved', 'partially_approved', 'rejected']).optional(),
});

export const approveReceptionSchema = z.object({
  approved_by: optionalUuidSchema,
});

// 4. Supplier Returns & Payments & Invoices
export const supplierReturnFiltersSchema = z.object({
  supplier_id: optionalUuidSchema,
  status: z.enum(['draft', 'approved', 'rejected', 'cancelled']).optional(),
});

export const supplierReturnCreateSchema = z.object({
  supplier_id: uuidSchema,
  // ADR-027 (D7): the delivery note the goods came with. Before the supplier invoices it, the
  // return lowers what is owed for that delivery note instead of the supplier's account.
  reception_id: optionalUuidSchema,
  notes: z.string().nullable().optional(),
  items: z.array(
    z.object({
      product_id: uuidSchema,
      // Whole units: the stock is counted in units.
      quantity: z.coerce.number().int().positive(),
      unit_cost: unitCostSchema.optional(),
      reason: z.string().nullable().optional(),
    })
  ).min(1),
});

// ADR-028: the credit cost a return suggests per product (the last one invoiced).
export const supplierReturnSuggestedCostsSchema = z.object({
  supplier_id: uuidSchema,
  reception_id: optionalUuidSchema,
  product_ids: z.preprocess(
    (value) => (typeof value === 'string' ? value.split(',').filter(Boolean) : value),
    z.array(uuidSchema).min(1).max(100)
  ),
});

export const supplierPaymentFiltersSchema = z.object({
  supplier_id: optionalUuidSchema,
});

export const supplierBankRefundFiltersSchema = z.object({ supplier_id: uuidSchema });
export const supplierBankRefundCreateSchema = z.object({
  supplier_id: uuidSchema,
  idempotency_key: uuidSchema,
  amount: z.number().positive().max(MAX_DOCUMENT_AMOUNT).multipleOf(0.01),
  currency: z.string().regex(/^[A-Z]{3}$/),
  bank_reference: z.string().trim().min(1).max(100),
  credited_on: z.iso.date(),
}).strict();
export type SupplierBankRefundInput = z.infer<typeof supplierBankRefundCreateSchema>;

export const supplierPaymentCreateSchema = z.object({
  // One key per payment attempt: a retry returns the payment already registered (ADR-015).
  idempotency_key: uuidSchema.optional(),
  supplier_id: uuidSchema,
  // Drawer the cash comes from when paying in cash and more than one register is open.
  cash_register_id: optionalUuidSchema,
  payment_date: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  payments: z.array(
    z.object({
      amount: z.coerce.number().positive(),
      payment_method: z.string().min(1).max(100).optional(),
      reference_number: z.string().nullable().optional(),
    })
  ).min(1),
});

export const supplierInvoiceFiltersSchema = z.object({
  supplier_id: optionalUuidSchema,
  status: z.enum(['approved', 'cancelled']).optional(),
});

export const supplierInvoiceCreateSchema = z.object({
  invoice_number: z.string().min(2).max(100),
  invoice_type: z.enum(['A', 'B', 'C', 'M']),
  supplier_id: uuidSchema,
  reception_id: optionalUuidSchema,
  purchase_order_id: optionalUuidSchema,
  issue_date: z.string().min(1),
  due_date: z.string().nullable().optional(),
  net_amount: z.coerce.number().min(0).max(MAX_DOCUMENT_AMOUNT),
  vat_amount: z.coerce.number().min(0).max(MAX_DOCUMENT_AMOUNT),
  // ADR-016: the invoice's VAT rate, so the fiscal credit lands in its own account.
  // null / empty means "not sent" (z.coerce would turn null into 0 %).
  vat_rate: z.preprocess(
    (value) => (value === null || value === '' ? undefined : value),
    z.coerce.number().refine((rate) => [0, 2.5, 5, 10.5, 21, 27].includes(rate), {
      message: 'Alícuota no válida (0, 2,5, 5, 10,5, 21 o 27 %)',
    }).optional()
  ),
  other_taxes: z.coerce.number().min(0).max(MAX_DOCUMENT_AMOUNT).optional(),
  total_amount: z.coerce.number().min(0).max(MAX_DOCUMENT_AMOUNT).optional(),
  notes: z.string().nullable().optional(),
  // ADR-017: an invoice with several VAT rates: one line per rate (net and VAT). When sent,
  // net_amount and vat_amount must be their sums.
  vat_lines: z.array(z.object({
    vat_rate: z.coerce.number().refine((rate) => [0, 2.5, 5, 10.5, 21, 27].includes(rate), {
      message: 'Alícuota no válida (0, 2,5, 5, 10,5, 21 o 27 %)',
    }),
    net_amount: z.coerce.number().min(0).max(MAX_DOCUMENT_AMOUNT),
    vat_amount: z.coerce.number().min(0).max(MAX_DOCUMENT_AMOUNT),
  })).max(6).optional(),
  // ADR-019: the delivery notes (receptions) the invoice covers: one or several.
  reception_ids: z.array(uuidSchema).max(50).optional(),
  // ADR-028: what the invoice charges per delivery note line (units and net unit cost). Lines of
  // the chosen delivery notes left out are not invoiced now. Without it, every pending unit is
  // invoiced and the difference with the net is spread by value.
  items: z.array(z.object({
    reception_item_id: uuidSchema,
    quantity: z.coerce.number().int().min(0).max(999_999),
    unit_cost: unitCostSchema,
  })).max(500).optional(),
  // ADR-017: goods (inventory), freight (Fletes y envíos) or another expense.
  purchase_kind: z.enum(['goods', 'shipping', 'expense']).optional(),
  // ADR-029: the supplier charged more units than the delivery notes have left and will send a
  // credit note for them ("Notas de crédito a recibir").
  expect_credit_note: z.boolean().optional(),
});

const purchaseVatRateSchema = z.union([z.number(), z.string().trim().min(1)]).pipe(z.coerce.number()).refine((rate) => [0, 2.5, 5, 10.5, 21, 27].includes(rate), {
  message: 'Alícuota no válida (0, 2,5, 5, 10,5, 21 o 27 %)',
});

export const supplierCreditNoteFiltersSchema = z.object({
  supplier_id: optionalUuidSchema,
  supplier_invoice_id: optionalUuidSchema,
});

export const supplierCreditNoteCorrectionSchema = z.object({
  reason: z.string().trim().min(1, 'Indicá el motivo de la corrección').max(500),
});

// ADR-029: the supplier's credit note for units its invoice charged of more. It carries the
// invoice's letter.
export const supplierCreditNoteCreateSchema = z.object({
  supplier_invoice_id: uuidSchema,
  credit_note_type: z.enum(['A', 'B', 'C', 'M']).optional(),
  credit_note_number: z.string().trim().min(2).max(100),
  issue_date: isoDateSchema,
  net_amount: z.coerce.number().positive().max(MAX_DOCUMENT_AMOUNT),
  vat_amount: z.coerce.number().min(0).max(MAX_DOCUMENT_AMOUNT),
  vat_rate: z.preprocess(
    (value) => (value === null || value === '' ? undefined : value),
    purchaseVatRateSchema.optional()
  ),
  other_taxes: z.coerce.number().min(0).max(MAX_DOCUMENT_AMOUNT).optional(),
  total_amount: z.coerce.number().min(0).max(MAX_DOCUMENT_AMOUNT).optional(),
  notes: z.string().max(1000).nullable().optional(),
  // The note is worth more than the credit still to receive: the user confirms the difference is a
  // better price (it is booked as a gain).
  accept_excess: z.boolean().optional(),
  vat_lines: z.array(z.object({
    vat_rate: purchaseVatRateSchema,
    net_amount: z.coerce.number().min(0).max(MAX_DOCUMENT_AMOUNT),
    vat_amount: z.coerce.number().min(0).max(MAX_DOCUMENT_AMOUNT),
  })).max(6).optional(),
});

// 5. Quality QC
export const qualityCheckSchema = z.object({
  reception_id: uuidSchema,
  product_id: uuidSchema,
  inspector_id: optionalUuidSchema,
  result: z.enum(['pass', 'fail', 'conditional']),
  quantity_checked: z.coerce.number().int().min(0),
  quantity_passed: z.coerce.number().int().min(0),
  quantity_failed: z.coerce.number().int().min(0),
  defect_description: z.string().nullable().optional(),
  action_taken: z.enum(['approve', 'reject', 'return_to_supplier', 'discount']).optional(),
  notes: z.string().nullable().optional(),
}).superRefine((data, ctx) => {
  if (data.quantity_checked !== data.quantity_passed + data.quantity_failed) {
    ctx.addIssue({
      code: 'custom',
      path: ['quantity_checked'],
      message: 'La cantidad controlada debe coincidir con la suma de aprobadas y defectuosas',
    });
  }

  const expectedResult = data.quantity_failed === 0
    ? 'pass'
    : data.quantity_passed === 0 ? 'fail' : 'conditional';
  if (data.result !== expectedResult) {
    ctx.addIssue({
      code: 'custom',
      path: ['result'],
      message: `El resultado debe ser '${expectedResult}' para las cantidades informadas`,
    });
  }

  if (data.quantity_failed > 0 && !data.defect_description?.trim()) {
    ctx.addIssue({
      code: 'custom',
      path: ['defect_description'],
      message: 'Debe detallar el defecto cuando existen unidades defectuosas',
    });
  }
});

// 6. Invoices (Customer)
export const invoiceFiltersSchema = z.object({
  client_id: optionalUuidSchema,
  status: z.enum(['issued', 'authorized', 'cancelled']).optional(),
  start_date: z.string().optional(),
  end_date: z.string().optional(),
});

export const invoiceItemsQuerySchema = z.object({
  invoice_id: uuidSchema,
});

export const manualInvoiceItemSchema = z.object({
  product_id: optionalUuidSchema,
  description: z.string().nullable().optional(),
  product_name: z.string().nullable().optional(),
  sku: z.string().nullable().optional(),
  quantity: z.coerce.number().positive(),
  unit_price: z.coerce.number().min(0),
  discount_percentage: z.coerce.number().min(0).max(100).optional(),
  discount: z.coerce.number().min(0).max(100).optional(),
  vat_rate: z.coerce.number().min(0).max(100).optional(),
});

export const manualInvoiceSchema = z.object({
  client_id: optionalUuidSchema,
  // ADR-037: the register the cash enters when more than one is open.
  cash_register_id: optionalUuidSchema,
  customer_name: z.string().nullable().optional(),
  invoice_type: z.enum(['A', 'B', 'C', 'TK']).optional(),
  point_of_sale: z.coerce.number().int().min(1).optional(),
  order_id: optionalUuidSchema,
  // A sale made offline (old queue without a shift): its letter is corrected, not refused.
  offline_captured_at: z.iso.datetime({ offset: true }).optional(),
  notes: z.string().nullable().optional(),
  payment_method: orderPaymentMethodSchema.optional(),
  payments: z.array(z.object({
    method: orderPaymentMethodSchema,
    amount: z.coerce.number().positive(),
  })).min(1).optional(),
  items: z.array(manualInvoiceItemSchema).min(1),
}).refine(data => data.items.every(item => item.description || item.product_name || item.product_id), {
  message: "Debe ingresar descripción, product_name o product_id en cada ítem",
  path: ["items"],
});

// 7. Inventory Movements & Batches & Serials
export const inventoryMovementFiltersSchema = z.object({
  product_id: optionalUuidSchema,
  type: z.string().max(50).optional(),
  start_date: z.string().optional(),
  end_date: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});


export const batchFiltersSchema = z.object({
  product_id: optionalUuidSchema,
  status: z.string().max(50).optional(),
});

export const batchUpdateSchema = z.object({
  quantity_current: z.coerce.number().min(0),
  status: z.string().max(50).optional(),
});

export const serialFiltersSchema = z.object({
  product_id: optionalUuidSchema,
  status: z.string().max(50).optional(),
});

export const serialCreateSchema = z.object({
  product_id: uuidSchema,
  serial_number: z.string().min(1).max(255),
  batch_id: optionalUuidSchema,
  location: z.string().nullable().optional(),
  warranty_months: z.coerce.number().int().min(0).optional(),
});

export const serialUpdateSchema = z.object({
  status: z.string().max(50).optional(),
  sold_to_client_id: optionalUuidSchema,
  sold_in_order_id: optionalUuidSchema,
  location: z.string().nullable().optional(),
}).refine(data => Object.keys(data).length > 0, {
  message: "Debe actualizar al menos un campo",
});

// 8. Clients
// ADR-021: the customer's VAT condition, as seeded in `tax_conditions`.
export const CLIENT_TAX_CONDITIONS = [
  { id: 'tc_ConsFinal', name: 'Consumidor Final', code: '05' },
  { id: 'tc_RespInscripto', name: 'Responsable Inscripto', code: '01' },
  { id: 'tc_Monotributo', name: 'Monotributista', code: '06' },
  { id: 'tc_Exento', name: 'Exento', code: '04' },
] as const;
export type ClientTaxConditionId = typeof CLIENT_TAX_CONDITIONS[number]['id'];
const clientTaxConditionIds = CLIENT_TAX_CONDITIONS.map((condition) => condition.id) as [ClientTaxConditionId, ...ClientTaxConditionId[]];

// A Responsable Inscripto is invoiced with an A, which needs the CUIT. A Monotributista
// receives a B (or a C from a monotributista), like everyone else (ADR-022, user 2026-10-13).
function clientCuitRule(data: { tax_condition_id?: string | null | undefined; tax_id?: string | null | undefined }) {
  return data.tax_condition_id !== 'tc_RespInscripto' || String(data.tax_id || '').replace(/\D/g, '').length === 11;
}
const clientCuitIssue = { message: 'Un Responsable Inscripto necesita el CUIT (11 dígitos).', path: ['tax_id'] };

export const clientSchema = z.object({
  name: z.string().min(2).max(255),
  email: z.string().email().nullable().or(z.literal('')).optional(),
  phone: z.string().nullable().optional(),
  tax_id: z.string().max(50).nullable().optional(),
  address: z.string().nullable().optional(),
  credit_limit: z.coerce.number().min(0).optional(),
  tax_condition_id: z.enum(clientTaxConditionIds).nullable().optional(),
  // AUD-009: the values the edit form loaded. A save over someone else's change is refused.
  expected: z.object({
    name: z.string().max(255).nullable().optional(),
    tax_id: z.string().max(50).nullable().optional(),
    email: z.string().max(255).nullable().optional(),
    phone: z.string().max(50).nullable().optional(),
    address: z.string().max(65535).nullable().optional(),
    credit_limit: z.coerce.number().nullable().optional(),
    tax_condition_id: z.string().max(36).nullable().optional(),
  }).optional(),
}).refine(clientCuitRule, clientCuitIssue);


// ADR-022: load the VAT condition (and the CUIT it may need) at the moment of use.
export const clientTaxConditionSchema = z.object({
  tax_condition_id: z.enum(clientTaxConditionIds),
  tax_id: z.string().max(50).nullable().optional(),
});

// 9. Suppliers
export const supplierSchema = z.object({
  name: z.string().min(2).max(255),
  contact_name: z.string().nullable().optional(),
  email: z.string().email().nullable().or(z.literal('')).optional(),
  phone: z.string().nullable().optional(),
  tax_id: z.string().max(50).nullable().optional(),
  address: z.string().nullable().optional(),
  category: z.string().max(100).nullable().optional(),
  account_balance: z.coerce.number().optional(),
});

// 10. Settings
export const companySettingsUpdateSchema = z.object({
  identity: z.object({
    brand_name: z.string().nullable().optional(),
    legal_name: z.string().nullable().optional(),
    tax_id: z.string().nullable().optional(),
    logo_url: z.string().nullable().optional(),
  }).optional(),
  contact: z.object({
    phone: z.string().nullable().optional(),
    email: z.string().email().nullable().or(z.literal('')).optional(),
    website: z.string().nullable().optional(),
  }).optional(),
  address: z.object({
    street: z.string().nullable().optional(),
    number: z.string().nullable().optional(),
    city: z.string().nullable().optional(),
    state: z.string().nullable().optional(),
    zip: z.string().nullable().optional(),
  }).optional(),
  socials: z.object({
    instagram: z.string().nullable().optional(),
    facebook: z.string().nullable().optional(),
    linkedin: z.string().nullable().optional(),
  }).optional(),
  operation: z.object({
    tax_rate: z.coerce.number().min(0).max(100).optional(),
    default_currency: z.string().length(3).optional(),
  }).optional(),
  billing: z.object({
    iibb: z.string().nullable().optional(),
    start_date: z.string().nullable().optional(),
    iva_condition: z.string().nullable().optional(),
    pos: z.coerce.number().int().min(1).max(99999).nullable().optional(),
    afip_crt: z.string().nullable().optional(),
    afip_key: z.string().nullable().optional(),
    afip_env: z.string().nullable().optional(),
  }).optional(),
  integrations: z.object({
    tiendanube_access_token: z.string().nullable().optional(),
    tiendanube_store_id: z.string().nullable().optional(),
    tiendanube_location_id: z.string().max(100).nullable().optional(),
    tiendanube_client_id: z.string().nullable().optional(),
    tiendanube_client_secret: z.string().nullable().optional(),
  }).optional(),
}).refine(data => Object.keys(data).length > 0, {
  message: "Debe actualizar al menos un campo",
});

// 11. Audit logs & Transactions
export const auditLogsFiltersSchema = z.object({
  entity_type: z.string().max(100).optional(),
  entity_id: z.string().max(100).optional(),
}).merge(paginationQuerySchema);

export const transactionsFiltersSchema = z.object({
  supplier_id: optionalUuidSchema,
  client_id: optionalUuidSchema,
  type: z.string().max(50).optional(),
  start_date: z.string().max(50).optional(),
  end_date: z.string().max(50).optional(),
});

// 12. Cash Management
export const cashTransactionSchema = z.object({
  register_id: uuidSchema,
  type: z.enum(['income', 'expense']),
  amount: z.coerce.number().positive(),
  reason: z.string().min(1),
  notes: z.string().nullable().optional(),
});

// VAT rates accepted by ARCA (ADR-016): the only ones a fee or charge can use.
export const ARCA_VAT_RATES = [0, 2.5, 5, 10.5, 21, 27] as const;
const vatRateValueSchema = z.coerce.number().refine((rate) => (ARCA_VAT_RATES as readonly number[]).includes(rate), {
  message: 'Alícuota no válida (0, 2,5, 5, 10,5, 21 o 27 %)',
});

// A bank debit (ADR-016): commission and maintenance carry VAT (fiscal credit at the rate
// picked, default 21 %); the tax on debits and credits and withholdings do not.
export const bankChargeConcepts = ['commission', 'maintenance', 'debits_credits_tax', 'withholding', 'other'] as const;
export const bankChargeSchema = z.object({
  concept: z.enum(bankChargeConcepts),
  amount: z.coerce.number().positive(),
  vat_rate: vatRateValueSchema.optional(),
  notes: z.string().trim().max(120).nullable().optional(),
});

export const bankChargesSchema = z.object({
  idempotency_key: uuidSchema,
  date: z.string().nullable().optional(),
  reference: z.string().trim().max(120).nullable().optional(),
  charges: z.array(bankChargeSchema).min(1).max(20),
});

export const vatRateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  rate: vatRateValueSchema,
  is_default: z.boolean().optional(),
  active: z.boolean().optional(),
});

// "Caja 2" (ADR-015): moves cash between the POS drawer, treasury cash and the bank.
export const treasuryTransferSchema = z.object({
  // Required: a double click must never move cash twice.
  idempotency_key: uuidSchema,
  from: z.enum(['drawer', 'treasury', 'bank', 'initial']),
  to: z.enum(['drawer', 'treasury', 'bank']),
  amount: z.coerce.number().positive(),
  cash_register_id: optionalUuidSchema,
  notes: z.string().trim().max(200).nullable().optional(),
  // The bank's own debits on a bank movement (ADR-016).
  charges: z.array(bankChargeSchema).max(20).optional(),
}).refine((data) => data.from !== data.to, { message: 'Origen y destino deben ser distintos', path: ['to'] })
  .refine((data) => !data.charges?.length || data.from === 'bank' || data.to === 'bank', {
    message: 'Los débitos bancarios solo acompañan un movimiento del banco',
    path: ['charges'],
  });

// Card/QR settlement: the processor deposits in the bank what was collected, minus its fee
// (VAT at the rate picked, ADR-016) and its other debits (withholdings, taxes).
export const cardSettlementSchema = z.object({
  idempotency_key: uuidSchema.optional(),
  amount: z.coerce.number().positive(),
  fee_amount: z.coerce.number().min(0).optional(),
  fee_vat_rate: vatRateValueSchema.optional(),
  charges: z.array(bankChargeSchema).max(20).optional(),
  settlement_date: z.string().nullable().optional(),
  reference: z.string().trim().max(255).nullable().optional(),
}).refine((data) => (data.fee_amount ?? 0) + (data.charges ?? []).reduce((sum, charge) => sum + charge.amount, 0) < data.amount, {
  message: 'La comisión y los débitos deben ser menores al monto acreditado',
  path: ['fee_amount'],
});

export const cashShiftOpenSchema = z.object({
  opening_balance: z.coerce.number().min(0).max(999999999.99),
  // ADR-036: the limit for a cash difference during this shift. Without it, the one in force.
  difference_limit: z.coerce.number().min(0).max(999999999.99).multipleOf(0.01).optional(),
  // AUD-021: the count differs from the close before and whoever opens has seen it and confirms.
  confirm_difference: z.boolean().optional(),
  // ADR-037: cash that moved with the register closed, declared by a supervisor when it opens.
  withdrawn_to_treasury: z.coerce.number().min(0).max(999999999.99).multipleOf(0.01).optional(),
  float_from_treasury: z.coerce.number().min(0).max(999999999.99).multipleOf(0.01).optional(),
  opened_by: optionalUuidSchema,
});

export const cashShiftCloseSchema = z.object({
  // Bounded: the difference with what was expected is posted to the ledger when the shift closes.
  actual_balance: z.coerce.number().min(0).max(999999999.99),
  notes: z.string().nullable().optional(),
  closed_by: optionalUuidSchema,
});

export const shiftPaymentSchema = z.object({
  order_id: optionalUuidSchema,
  payment_method: shiftPaymentMethodSchema.optional(),
  amount: z.coerce.number().positive(),
  // No 'refund': money goes back to a customer only through a return (client-returns/:id/refunds),
  // which caps it at what the return and the customer's account allow.
  type: z.enum(['sale', 'income', 'expense']).optional(),
});

// 13. Warranties
export const warrantiesFiltersSchema = z.object({
  client_id: optionalUuidSchema,
  status: z.string().max(50).optional(),
});

export const warrantyCreateSchema = z.object({
  client_id: optionalUuidSchema,
  customer_name: z.string().nullable().optional(),
  product_id: uuidSchema,
  serial_number: z.string().nullable().optional(),
  issue_description: z.string().min(1),
});

export const warrantyStatusUpdateSchema = z.object({
  status: z.enum([
    'initiated',
    'received',
    'in_progress',
    'resolved',
    'rejected',
    'closed',
    'sent_to_supplier',
    'supplier_approved',
    'supplier_rejected',
  ]),
  resolution_type: z.enum(['repaired', 'replaced', 'refunded']).nullable().optional(),
  resolution_notes: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
});

// 14. Returns
export const clientReturnsFiltersSchema = z.object({
  client_id: optionalUuidSchema,
  status: z.enum(['pending', 'approved', 'rejected', 'cancelled']).optional(),
});

// Rejecting or annulling a return says why.
export const clientReturnDecisionSchema = z.object({
  reason: z.string().trim().min(3).max(500),
});

// Money handed back for an approved return: cash from an open shift, or a bank transfer.
// Without an amount, everything that is left of the return.
export const clientReturnRefundSchema = z.object({
  method: z.enum(['cash', 'transfer']),
  amount: z.coerce.number().positive().multipleOf(0.01).optional(),
  cash_register_id: optionalUuidSchema,
  reference: z.string().trim().max(100).nullable().optional(),
  notes: z.string().trim().max(500).nullable().optional(),
  idempotency_key: z.string().trim().min(8).max(64).optional(),
}).refine((data) => data.method !== 'transfer' || Boolean(data.reference), {
  path: ['reference'],
  message: 'Indicá el número o la referencia de la transferencia.',
});

export const clientReturnCreateSchema = z.object({
  // How it came back: at the shop counter, or sent by the customer.
  channel: z.enum(['counter', 'shipment']).optional(),
  client_id: optionalUuidSchema,
  customer_name: z.string().nullable().optional(),
  order_id: optionalUuidSchema,
  reason: z.string().nullable().optional(),
  items: z.array(
    z.object({
      product_id: uuidSchema,
      quantity: z.coerce.number().int().min(1),
      // Where the unit goes: back to stock, to the supplier, written off, or not taken back.
      // (Other values used to be accepted and silently booked as a loss.)
      condition_status: z.enum(['sellable', 'loss', 'supplier_rma', 'rejected']).optional(),
      // Why this product came back, and the state it came back in.
      reason_code: z.enum(['size', 'defect', 'wrong_item', 'regret', 'other']).optional(),
      item_condition: z.enum(['new', 'used', 'damaged']).optional(),
      unit_price: z.coerce.number().min(0).optional(),
    })
  ).min(1).optional(),
  // ADR-017: give the shipping back too (a commercial decision per return). The credit note
  // then includes what is left of the shipping charged on the order.
  refund_shipping: z.boolean().optional(),
});

export const creditNotesFiltersSchema = z.object({
  client_id: optionalUuidSchema,
  // ADR-024: internal notes (annulment of an invoice ARCA did not authorize) only on request.
  include_internal: z.enum(['true', 'false']).optional(),
});

export const creditNoteCreateSchema = z.object({
  // One key per issuing attempt: a retry with the same key returns the note already issued.
  idempotency_key: uuidSchema.optional(),
  client_id: uuidSchema,
  // ADR-014: the invoice the note corrects (required by the service; ARCA needs the associated voucher).
  invoice_id: optionalUuidSchema,
  amount: z.coerce.number().positive(),
  reason: z.string().nullable().optional(),
  reference_type: z.enum(['return', 'warranty', 'discount', 'other', 'manual']).nullable().optional(),
  reference_id: optionalUuidSchema,
  notes: z.string().nullable().optional(),
});

// 15. Cycle counts / stock audits
export const stockAuditScopeSchema = z.enum(['A', 'B', 'C', 'ALL']);

export const stockAuditCreateSchema = z.object({
  location_code: z.string().trim().min(1).max(100),
  abc_class: stockAuditScopeSchema.default('ALL'),
  notes: z.string().trim().max(1000).nullable().optional(),
});

export const stockAuditCountSchema = z.object({
  code: z.string().trim().min(1).max(255),
  quantity: z.coerce.number().int().min(0).max(999999999),
  notes: z.string().trim().max(500).nullable().optional(),
});

export const stockAuditFiltersSchema = z.object({
  status: z.enum(['in_progress', 'completed', 'adjusted', 'cancelled']).optional(),
  abc_class: stockAuditScopeSchema.optional(),
  location_code: z.string().trim().max(100).optional(),
});
