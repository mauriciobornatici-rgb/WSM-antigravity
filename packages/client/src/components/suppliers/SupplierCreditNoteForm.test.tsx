import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { SupplierCreditNoteBasis } from '@wsm/common';
import type { SupplierInvoiceResponse } from '@/services/api';
import { SupplierCreditNoteForm } from './SupplierCreditNoteForm';

const line = (vat_rate: number, net_amount: number, vat_amount: number) => ({ vat_rate, net_amount, vat_amount });
const invoice: SupplierInvoiceResponse = {
    id: 'inv', supplier_name: 'Proveedor QA', invoice_type: 'A', invoice_number: '0001-00000009', issue_date: '2026-10-21',
    net_amount: 400, vat_amount: 52.5, total_amount: 452.5,
};
const original: SupplierCreditNoteBasis = {
    invoice_net: 400, invoice_vat: 52.5, credited_vat: 0, pending_amount: 250, available_total: 452.5,
    invoice_lines: [line(21, 100, 21), line(10.5, 300, 31.5)], credited_lines: [], rate_limits_known: true,
};

function open(basis = original, type: SupplierInvoiceResponse['invoice_type'] = 'A') {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const view = render(<SupplierCreditNoteForm invoice={{ ...invoice, invoice_type: type }} basis={basis} onSubmit={onSubmit} onCancel={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/Número de la nota/), { target: { value: '1-15' } });
    return { onSubmit, ...view };
}

const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Registrar nota de crédito' }));

describe('nota de crédito del proveedor', () => {
    it('permite dos NC mixtas parciales y muestra el IVA que queda por cada tasa', async () => {
        const first = open();
        expect(screen.getByRole('table', { name: /IVA de la factura/ })).toBeVisible();
        expect(screen.getByLabelText('Neto 1')).toHaveValue(null);
        change('Neto 1', '80');
        change('Neto 2', '20');
        save();
        await waitFor(() => expect(first.onSubmit).toHaveBeenCalledWith(expect.objectContaining({
            net_amount: 100, vat_amount: 18.9, total_amount: 118.9, vat_lines: [line(21, 80, 16.8), line(10.5, 20, 2.1)],
        })));
        first.unmount();
        const second = open({ ...original, pending_amount: 150, available_total: 333.6, credited_vat: 18.9, credited_lines: [line(21, 80, 16.8), line(10.5, 20, 2.1)] });
        change('Neto 1', '25');
        save();
        expect(screen.getByRole('alert')).toHaveTextContent('Quedan $ 4,20');
        expect(second.onSubmit).not.toHaveBeenCalled();
        change('Neto 1', '20');
        change('Neto 2', '130');
        save();
        await waitFor(() => expect(second.onSubmit).toHaveBeenCalledWith(expect.objectContaining({
            net_amount: 150, vat_amount: 17.85, total_amount: 167.85, vat_lines: [line(21, 20, 4.2), line(10.5, 130, 13.65)],
        })));
    });

    it('un histórico sin detalle exige alícuota explícita y muestra el disponible global', async () => {
        const { onSubmit } = open({ ...original, invoice_lines: [], rate_limits_known: false, credited_vat: 48.3 });
        expect(screen.getByLabelText('Alícuota 1')).toHaveValue('');
        change('Neto 1', '40');
        save();
        expect(screen.getByText('Elegí la alícuota del comprobante')).toBeVisible();
        change('Alícuota 1', '21');
        expect(screen.getByText(/Quedan \$ 4,20 de IVA/)).toBeVisible();
        save();
        expect(onSubmit).not.toHaveBeenCalled();
        change('Alícuota 1', '10.5');
        save();
        await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ vat_lines: [line(10.5, 40, 4.2)] })));
    });

    it('una B salda el importe con IVA y una C usa su importe sin discriminar IVA', async () => {
        const b = open({ ...original, invoice_lines: [], rate_limits_known: false, pending_amount: 110.5, invoice_vat: 0 }, 'B');
        change('Alícuota 1', '10.5');
        expect(screen.getByLabelText('Neto 1')).toHaveValue(100);
        save();
        await waitFor(() => expect(b.onSubmit).toHaveBeenCalledWith(expect.objectContaining({ net_amount: 100, vat_amount: 10.5, total_amount: 110.5 })));
        b.unmount();
        const c = open({ ...original, pending_amount: 33.75 }, 'C');
        expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
        save();
        await waitFor(() => expect(c.onSubmit).toHaveBeenCalledOnce());
        expect(c.onSubmit.mock.calls[0]?.[0]).toMatchObject({ net_amount: 33.75, vat_amount: 0, total_amount: 33.75 });
        expect(c.onSubmit.mock.calls[0]?.[0]).not.toHaveProperty('vat_lines');
    });
});
