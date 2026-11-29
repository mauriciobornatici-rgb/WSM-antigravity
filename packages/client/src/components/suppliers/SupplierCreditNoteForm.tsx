import { useId, useRef, useState } from 'react';
import { AlertCircle, FileText, Trash2 } from 'lucide-react';
import { purchaseVatMatchesRate, supplierCreditVatLimitError, type PurchaseVatLine, type SupplierCreditNoteBasis } from '@wsm/common';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ArgentinaDateInput } from '@/components/common/ArgentinaDateInput';
import { todayInArgentina } from '@/lib/argentinaDate';
import { formatMoney } from '@/lib/formatters';
import { VAT_RATE_OPTIONS, formatVatRate } from '@/lib/pricing';
import type { SupplierCreditNoteCreateInput, SupplierInvoiceResponse } from '@/services/api';
import { round2 } from './supplierCredit';
import { SupplierCreditVatReference } from './SupplierCreditVatReference';

interface SupplierCreditNoteFormProps {
    invoice: SupplierInvoiceResponse;
    basis: SupplierCreditNoteBasis;
    onSubmit: (data: SupplierCreditNoteCreateInput) => Promise<void>;
    onCancel: () => void;
}

type DraftLine = { id: number; rate: string; net: string; vat: string };
type FieldErrors = Record<string, string>;

function splitGross(gross: number, rate: number) {
    const net = round2(gross / (1 + rate / 100));
    return { net: String(net), vat: String(round2(gross - net)) };
}

function initialLines(type: SupplierInvoiceResponse['invoice_type'], basis: SupplierCreditNoteBasis): DraftLine[] {
    const pending = Math.max(0, basis.pending_amount);
    if (type === 'C') return [{ id: 0, rate: '0', net: String(pending), vat: '0' }];
    const rates = basis.rate_limits_known ? basis.invoice_lines.map((line) => String(line.vat_rate)) : [''];
    // A mixed invoice does not tell us which units the supplier credited on this particular note.
    if (rates.length !== 1 || !rates[0]) return rates.map((rate, id) => ({ id, rate, net: '', vat: '' }));
    const rate = rates[0];
    const amounts = type === 'B' ? splitGross(pending, Number(rate)) : { net: String(pending), vat: String(round2(pending * Number(rate) / 100)) };
    return [{ id: 0, rate, ...amounts }];
}

function validMoney(value: string) {
    return value.trim() !== '' && Number.isFinite(Number(value)) && Number(value) >= 0 && round2(Number(value)) === Number(value);
}

/**
 * ADR-029: the supplier's credit note for units its invoice charged of more. It carries the
 * invoice's letter; on a Factura B its VAT is part of what was owed back (it was cost).
 */
export function SupplierCreditNoteForm({ invoice, basis, onSubmit, onCancel }: SupplierCreditNoteFormProps) {
    const ids = useId();
    const type = invoice.invoice_type;
    const pending = Math.max(0, basis.pending_amount);
    const discriminatesVat = type === 'A' || type === 'M';
    const hasVat = type !== 'C';
    const [number, setNumber] = useState('');
    const [issueDate, setIssueDate] = useState(() => todayInArgentina());
    const [lines, setLines] = useState(() => initialLines(type, basis));
    const nextId = useRef(lines.length);
    const [otherTaxes, setOtherTaxes] = useState('');
    const [notes, setNotes] = useState('');
    // The note is worth more than what is left to receive: the user confirms the difference.
    const [acceptExcess, setAcceptExcess] = useState(false);
    const [attempted, setAttempted] = useState(false);
    const [submitting, setSubmitting] = useState(false);

    const activeLines = lines.filter((line) => line.net !== '' || Number(line.vat) !== 0);
    const vatLines: PurchaseVatLine[] = activeLines.map((line) => ({
        vat_rate: Number(line.rate), net_amount: Number(line.net), vat_amount: hasVat ? Number(line.vat) : 0,
    }));
    const netCents = vatLines.reduce((sum, line) => sum + Math.round(line.net_amount * 100), 0);
    const vatCents = vatLines.reduce((sum, line) => sum + Math.round(line.vat_amount * 100), 0);
    const netValue = netCents / 100;
    const taxValue = Number(otherTaxes);
    const total = (netCents + vatCents + Math.round(taxValue * 100)) / 100;
    // Lo que vale contra lo pendiente: el neto, y en una B también su IVA (la factura lo puso en el costo).
    const base = (netCents + (discriminatesVat ? 0 : vatCents)) / 100;
    const applied = Math.min(base, pending);
    const extra = round2(base - applied);
    const left = round2(pending - applied);

    function validate(): FieldErrors {
        const found: FieldErrors = {};
        if (number.trim().length < 2) found.number = 'Ingresá el número de la nota de crédito';
        if (!issueDate) found.date = 'Ingresá la fecha de emisión';
        for (const line of activeLines) {
            if (hasVat && !line.rate) found[`rate-${line.id}`] = 'Elegí la alícuota del comprobante';
            if (!validMoney(line.net) || Number(line.net) <= 0) found[`net-${line.id}`] = 'Ingresá un importe positivo de hasta dos decimales';
            if (hasVat && (!validMoney(line.vat) || (line.rate && !purchaseVatMatchesRate(Number(line.net), Number(line.vat), Number(line.rate))))) {
                found[`vat-${line.id}`] = 'El IVA debe corresponder al neto y la alícuota, con el redondeo del comprobante';
            }
        }
        if (!activeLines.length) found[`net-${lines[0]?.id}`] = 'Ingresá el importe de la nota';
        if (otherTaxes && !validMoney(otherTaxes)) found.taxes = 'Ingresá percepciones positivas o cero con hasta dos decimales';
        const vatLimit = discriminatesVat && supplierCreditVatLimitError(basis, vatLines);
        if (vatLimit) found.total = vatLimit;
        else if (total > basis.available_total) found.total = `El total de esta nota supera los ${formatMoney(basis.available_total)} que quedan por acreditar en la factura.`;
        if (pending <= 0) found.total = 'Esta factura ya no tiene notas de crédito a recibir pendientes.';
        if (extra > 0 && !acceptExcess) found.excess = 'Confirmá la diferencia o corregí el importe';
        return found;
    }
    const found = validate();
    const errors = attempted ? found : {};

    const fieldId = (field: keyof FieldErrors) => `${ids}-${field}`;
    const errorId = (field: keyof FieldErrors) => `${ids}-${field}-error`;
    const errorProps = (field: keyof FieldErrors, hintId?: string) => ({
        'aria-invalid': Boolean(errors[field]),
        'aria-describedby': [hintId, errors[field] ? errorId(field) : ''].filter(Boolean).join(' ') || undefined,
    });
    const fieldError = (field: keyof FieldErrors) => (errors[field] ? (
        <p id={errorId(field)} role="alert" className="flex items-center gap-1 text-xs text-destructive">
            <AlertCircle className="h-3.5 w-3.5" aria-hidden="true" /> {errors[field]}
        </p>
    ) : null);
    const changeLine = (id: number, field: 'rate' | 'net' | 'vat', value: string) => {
        setAcceptExcess(false);
        setLines((current) => current.map((line) => {
            if (line.id !== id) return line;
            const next = { ...line, [field]: value };
            if (field === 'vat') return next;
            if (field === 'rate' && type === 'B' && (line.net || current.length === 1)) {
                const gross = line.net ? round2(Number(line.net) + Number(line.vat)) : pending;
                return { ...next, ...splitGross(gross, Number(value)) };
            }
            next.vat = next.net && next.rate ? String(round2(Number(next.net) * Number(next.rate) / 100)) : '';
            return next;
        }));
    };

    const handleSubmit = async (event: React.FormEvent) => {
        event.preventDefault();
        setAttempted(true);
        const first = Object.keys(found)[0];
        if (first) {
            document.getElementById(fieldId(first))?.focus();
            return;
        }
        setSubmitting(true);
        try {
            await onSubmit({
                supplier_invoice_id: invoice.id,
                credit_note_number: number.trim(),
                issue_date: issueDate,
                net_amount: round2(netValue),
                vat_amount: vatCents / 100,
                ...(hasVat ? { vat_lines: vatLines } : {}),
                other_taxes: round2(taxValue),
                total_amount: total,
                ...(notes.trim() ? { notes: notes.trim() } : {}),
                ...(extra > 0 ? { accept_excess: acceptExcess } : {}),
            });
        } catch {
            // El manejo global de React Query ya informa el error.
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <form onSubmit={handleSubmit} noValidate className="space-y-4">
            <div className="rounded-md border bg-muted/40 p-3 text-sm">
                <div>
                    Factura {type} <span className="font-mono">{invoice.invoice_number}</span> · {invoice.supplier_name}
                </div>
                <div className="mt-1">
                    Nota de crédito a recibir de esta factura: <span className="font-mono font-semibold">{formatMoney(pending)}</span>
                    <span className="text-muted-foreground">{discriminatesVat ? ' (neto, sin IVA)' : type === 'B' ? ' (con IVA)' : ''}</span>
                </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                    <Label htmlFor={fieldId('number')}>Número de la nota de crédito {type} *</Label>
                    <div className="relative">
                        <FileText className="absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
                        <Input
                            id={fieldId('number')}
                            value={number}
                            onChange={(e) => setNumber(e.target.value)}
                            placeholder="Ej: 0001-00000123"
                            className={`h-11 pl-9 lg:h-9 ${errors.number ? 'border-destructive' : ''}`}
                            maxLength={100}
                            {...errorProps('number')}
                        />
                    </div>
                    {fieldError('number')}
                </div>
                <div className="space-y-2">
                    <Label htmlFor={`${ids}-date`}>Fecha de emisión *</Label>
                    <ArgentinaDateInput id={`${ids}-date`} value={issueDate} onChange={setIssueDate} ariaLabel="Fecha de emisión" required />
                    {fieldError('date')}
                </div>
            </div>

            {hasVat && <SupplierCreditVatReference basis={basis} fiscalCredit={discriminatesVat} />}
            <fieldset className="space-y-3">
                {hasVat && <legend className="text-sm font-medium">Alícuotas de esta nota</legend>}
                {hasVat && <p className="text-xs text-muted-foreground">Cargá solo los netos que figuran en esta nota. Podés ajustar el IVA por redondeo.</p>}
                {lines.map((line, index) => (
                    <div key={line.id} className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_1fr_auto] sm:items-start">
                        {hasVat && (
                            <div className="space-y-1">
                                <Label htmlFor={fieldId(`rate-${line.id}`)}>Alícuota {index + 1}</Label>
                                <select id={fieldId(`rate-${line.id}`)} value={line.rate} onChange={(e) => changeLine(line.id, 'rate', e.target.value)}
                                    className="h-11 w-full rounded-md border border-input bg-background px-3 text-sm lg:h-9" {...errorProps(`rate-${line.id}`)}>
                                    <option value="" disabled>Elegí la alícuota</option>
                                    {VAT_RATE_OPTIONS.map((rate) => (
                                        <option key={rate} value={String(rate)} disabled={lines.some((other) => other.id !== line.id && other.rate === String(rate))}>
                                            {formatVatRate(rate)}
                                        </option>
                                    ))}
                                </select>
                                {fieldError(`rate-${line.id}`)}
                            </div>
                        )}
                        <div className="space-y-1">
                            <Label htmlFor={fieldId(`net-${line.id}`)}>{hasVat ? `Neto ${index + 1}` : 'Importe *'}</Label>
                            <Input id={fieldId(`net-${line.id}`)} type="number" step="0.01" min="0" inputMode="decimal" value={line.net}
                                onChange={(e) => changeLine(line.id, 'net', e.target.value)} className="h-11 font-mono lg:h-9" {...errorProps(`net-${line.id}`)} />
                            {fieldError(`net-${line.id}`)}
                        </div>
                        {hasVat && (
                            <div className="space-y-1">
                                <Label htmlFor={fieldId(`vat-${line.id}`)}>IVA {index + 1}</Label>
                                <Input id={fieldId(`vat-${line.id}`)} type="number" step="0.01" min="0" inputMode="decimal" value={line.vat}
                                    onChange={(e) => changeLine(line.id, 'vat', e.target.value)} className="h-11 font-mono lg:h-9" {...errorProps(`vat-${line.id}`)} />
                                {fieldError(`vat-${line.id}`)}
                            </div>
                        )}
                        {hasVat && lines.length > 1 && (
                            <Button type="button" variant="ghost" size="icon" aria-label={`Quitar alícuota ${index + 1}`} className="h-11 w-11 sm:mt-6 lg:h-9 lg:w-9"
                                onClick={() => { setLines((current) => current.filter((item) => item.id !== line.id)); setAcceptExcess(false); }}>
                                <Trash2 className="h-4 w-4" aria-hidden="true" />
                            </Button>
                        )}
                    </div>
                ))}
                {hasVat && lines.length < VAT_RATE_OPTIONS.length && (
                    <Button type="button" variant="outline" className="h-11 lg:h-9" onClick={() => {
                        const newLine = { id: nextId.current++, rate: '', net: '', vat: '' };
                        setLines((current) => [...current, newLine]);
                    }}>Agregar alícuota</Button>
                )}
            </fieldset>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                    <Label htmlFor={fieldId('taxes')}>Percepciones</Label>
                    <Input
                        id={fieldId('taxes')}
                        type="number"
                        step="0.01"
                        min="0"
                        inputMode="decimal"
                        value={otherTaxes}
                        onChange={(e) => setOtherTaxes(e.target.value)}
                        placeholder="0,00"
                        className={`h-11 font-mono lg:h-9 ${errors.taxes ? 'border-destructive' : ''}`}
                        {...errorProps('taxes')}
                    />
                    {fieldError('taxes')}
                </div>
            <div className="space-y-2">
                <Label htmlFor={`${ids}-notes`}>Notas</Label>
                <Input id={`${ids}-notes`} value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={1000} className="h-11 lg:h-9" />
            </div>
            </div>

            <div id={fieldId('total')} tabIndex={-1} className="space-y-1 rounded-md border p-3 text-sm">
                {hasVat && <p className="text-xs text-muted-foreground">Neto {formatMoney(netValue)} · IVA {formatMoney(vatCents / 100)}</p>}
                <div className="flex items-center justify-between font-semibold">
                    <span>Total de la nota (baja la deuda)</span>
                    <span className="font-mono">{formatMoney(total)}</span>
                </div>
                {found.total && <p role="alert" className="text-xs text-destructive">{found.total}</p>}
                <p role="status" className="text-xs text-muted-foreground">
                    {netValue > 0
                        ? `Salda ${formatMoney(applied)} de lo que falta recibir.${left > 0 ? ` Quedan ${formatMoney(left)} por recibir en otra nota.` : ''}`
                        : ''}
                </p>
                {extra > 0 ? (
                    <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs text-amber-800 dark:text-amber-300">
                        <p id={`${ids}-excess-help`}>
                            Esta nota es {formatMoney(extra)} mayor que lo que falta recibir. Esa diferencia se registra a favor, como mejor
                            precio de la compra. Revisá el importe antes de guardar.
                        </p>
                        <div className="flex min-h-11 items-center gap-2 lg:min-h-0">
                            <input
                                id={fieldId('excess')}
                                type="checkbox"
                                checked={acceptExcess}
                                onChange={(e) => setAcceptExcess(e.target.checked)}
                                className="h-4 w-4 shrink-0 cursor-pointer rounded accent-primary"
                                {...errorProps('excess', `${ids}-excess-help`)}
                            />
                            <Label htmlFor={fieldId('excess')} className="cursor-pointer text-xs font-medium">
                                Confirmo el importe: la diferencia es un mejor precio
                            </Label>
                        </div>
                        {fieldError('excess')}
                    </div>
                ) : null}
            </div>

            <div className="flex flex-col-reverse gap-2 border-t pt-4 sm:flex-row sm:justify-end">
                <Button type="button" variant="outline" onClick={onCancel} disabled={submitting} className="h-11 lg:h-9">
                    Cancelar
                </Button>
                <Button type="submit" disabled={submitting} className="h-11 lg:h-9">
                    {submitting ? 'Guardando...' : 'Registrar nota de crédito'}
                </Button>
            </div>
        </form>
    );
}
