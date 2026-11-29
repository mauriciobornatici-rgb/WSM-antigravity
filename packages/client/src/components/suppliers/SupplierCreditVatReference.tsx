import type { SupplierCreditNoteBasis } from '@wsm/common';
import { formatMoney } from '@/lib/formatters';
import { formatVatRate } from '@/lib/pricing';
import { round2 } from './supplierCredit';

export function SupplierCreditVatReference({ basis, fiscalCredit }: { basis: SupplierCreditNoteBasis; fiscalCredit: boolean }) {
    const original = basis.invoice_lines.length ? basis.invoice_lines : [
        { vat_rate: null, net_amount: basis.invoice_net, vat_amount: basis.invoice_vat },
    ];
    const rates = [...new Set([...original, ...basis.credited_lines].map((line) => line.vat_rate))];
    return (
        <div className="space-y-2 text-sm">
            <div className="overflow-x-auto">
                <table className="w-full text-right text-xs tabular-nums">
                    <caption className="pb-2 text-left text-sm font-medium">IVA de la factura y de las notas anteriores</caption>
                    <thead className="border-b text-muted-foreground">
                        <tr>
                            <th scope="col" className="p-1 text-left">Alícuota</th>
                            <th scope="col" className="p-1">Neto factura</th>
                            <th scope="col" className="p-1">IVA factura</th>
                            <th scope="col" className="p-1">IVA acreditado</th>
                            {fiscalCredit && basis.rate_limits_known && <th scope="col" className="p-1">IVA disponible</th>}
                        </tr>
                    </thead>
                    <tbody>
                        {rates.map((rate) => {
                            const invoice = original.find((line) => line.vat_rate === rate);
                            const credited = basis.credited_lines.find((line) => line.vat_rate === rate)?.vat_amount ?? 0;
                            return (
                                <tr key={rate ?? 'unknown'} className="border-b">
                                    <th scope="row" className="p-1 text-left font-medium">{rate === null ? 'Sin desglose' : formatVatRate(rate)}</th>
                                    <td className="p-1">{invoice ? formatMoney(invoice.net_amount) : '—'}</td>
                                    <td className="p-1">{invoice ? formatMoney(invoice.vat_amount) : '—'}</td>
                                    <td className="p-1">{formatMoney(credited)}</td>
                                    {fiscalCredit && basis.rate_limits_known && <td className="p-1">{formatMoney(Math.max(0, round2((invoice?.vat_amount ?? 0) - credited)))}</td>}
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            </div>
            {!basis.rate_limits_known && (
                <p className="text-xs text-muted-foreground">
                    Falta el desglose histórico por alícuota. Ingresá las alícuotas y los importes que figuran en la nota del proveedor.
                    {fiscalCredit && ` IVA total disponible: ${formatMoney(Math.max(0, round2(basis.invoice_vat - basis.credited_vat)))}.`}
                </p>
            )}
        </div>
    );
}
