export type PurchaseVatLine = { vat_rate: number; net_amount: number; vat_amount: number };
export type CreditedVatLine = { vat_rate: number | null; net_amount: number; vat_amount: number };

export interface SupplierCreditNoteBasis {
  invoice_net: number;
  invoice_vat: number;
  credited_vat: number;
  pending_amount: number;
  available_total: number;
  invoice_lines: PurchaseVatLine[];
  credited_lines: CreditedVatLine[];
  rate_limits_known: boolean;
}

const cents = (amount: number) => Math.round(amount * 100);

/** Same rounding allowance for a supplier document as entered on screen and posted on the server. */
export function purchaseVatMatchesRate(net: number, vat: number, rate: number): boolean {
  if (rate === 0) return vat === 0;
  // Rates have at most one decimal. Compare thousandths of a cent to avoid float ties.
  const difference = Math.abs(cents(vat) * 1000 - cents(net) * Math.round(rate * 10));
  return difference <= Math.max(5000, cents(net));
}

/** An A/M note can reverse only VAT still available on its invoice. */
export function supplierCreditVatLimitError(basis: SupplierCreditNoteBasis, lines: PurchaseVatLine[]): string | null {
  const amount = (value: number) => (value / 100).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const noteByRate = new Map<number, number>();
  let noteVat = 0;
  for (const line of lines) {
    const vat = cents(line.vat_amount);
    noteByRate.set(line.vat_rate, (noteByRate.get(line.vat_rate) || 0) + vat);
    noteVat += vat;
  }
  if (basis.rate_limits_known) {
    for (const [rate, vat] of noteByRate) {
      const original = basis.invoice_lines.find((line) => line.vat_rate === rate)?.vat_amount ?? 0;
      const credited = basis.credited_lines.find((line) => line.vat_rate === rate)?.vat_amount ?? 0;
      const remaining = Math.max(0, cents(original) - cents(credited));
      if (vat > remaining) {
        return `El IVA al ${String(rate).replace('.', ',')} % de esta nota es $ ${amount(vat)}. Quedan $ ${amount(remaining)} por acreditar a esa alícuota en la factura.`;
      }
    }
  }
  const remaining = Math.max(0, cents(basis.invoice_vat) - cents(basis.credited_vat));
  return noteVat > remaining
    ? `El IVA de esta nota es $ ${amount(noteVat)}. Quedan $ ${amount(remaining)} de IVA por acreditar en la factura.`
    : null;
}
