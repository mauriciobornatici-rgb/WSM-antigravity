import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { formatMoney } from "@/lib/formatters";
import type { CashRegisterChoiceState } from "./useCashRegisterChoice";

export function CashRegisterChoice({ choice, id }: { choice: CashRegisterChoiceState; id: string }) {
    if (!choice.collectsCash) return null;
    if (choice.isChecking) {
        return <p role="status" className="text-xs text-muted-foreground">Verificando las cajas abiertas…</p>;
    }
    if (choice.isUnknown) {
        return (
            <div role="alert" className="flex flex-wrap items-center gap-2 rounded-md border p-2.5 text-sm">
                <span>No pudimos ver las cajas abiertas. El efectivo necesita una caja abierta para registrarse.</span>
                <Button type="button" variant="outline" size="sm" onClick={choice.retry}>Reintentar</Button>
            </div>
        );
    }
    if (choice.noneOpen) {
        return (
            <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 p-2.5 text-sm font-medium text-destructive">
                No hay ninguna caja abierta y este cobro es en efectivo. Abrí una caja en Gestión de caja y volvé, o usá otro medio de cobro.
            </p>
        );
    }
    if (!choice.needsChoice) {
        return (
            <p className="text-xs text-muted-foreground">
                El efectivo entra a «{choice.openRegisters[0]?.name}» y se suma a su arqueo.
            </p>
        );
    }
    return (
        <div className="space-y-1.5">
            <Label htmlFor={id}>Caja a la que entra el efectivo *</Label>
            <Select value={choice.cashRegisterId} onValueChange={choice.setCashRegisterId}>
                <SelectTrigger
                    id={id}
                    className="h-11 lg:h-9"
                    aria-required="true"
                    aria-describedby={choice.missingChoice ? `${id}-hint` : undefined}
                >
                    <SelectValue placeholder="Elegí la caja" />
                </SelectTrigger>
                <SelectContent>
                    {choice.openRegisters.map((register) => (
                        <SelectItem key={register.id} value={register.id}>
                            {register.name} ({formatMoney(register.expected_balance ?? 0)} en caja)
                        </SelectItem>
                    ))}
                </SelectContent>
            </Select>
            {choice.missingChoice ? (
                <p id={`${id}-hint`} className="text-xs font-medium text-destructive">
                    Elegí la caja para poder registrar el cobro.
                </p>
            ) : null}
        </div>
    );
}
