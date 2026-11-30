import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ClientPaymentDialog } from "@/components/clients/ClientPaymentDialog";
import type { InvoiceSummary } from "@/components/clients/ClientDocumentsCards";

const apiState = vi.hoisted(() => ({
    getCashRegisters: vi.fn(),
    registerInvoicePayment: vi.fn(),
}));
vi.mock("@/services/api", () => ({ api: apiState }));

const invoice = { id: "inv-1", invoice_type: "B", point_of_sale: 1, invoice_number: 7, total_amount: 1000 } as InvoiceSummary;
const invoices = [invoice];
const paid = new Map<string, number>();

function renderDialog() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
        <QueryClientProvider client={client}>
            <ClientPaymentDialog
                open
                onOpenChange={vi.fn()}
                openInvoices={invoices}
                invoices={invoices}
                invoicePaidById={paid}
                onSuccess={vi.fn().mockResolvedValue(undefined)}
            />
        </QueryClientProvider>,
    );
}

// ADR-037: the cash of a collection enters an open register.
describe("Cobro de una factura en efectivo", () => {
    beforeEach(() => {
        Element.prototype.scrollIntoView = vi.fn();
        apiState.getCashRegisters.mockReset();
        apiState.registerInvoicePayment.mockReset().mockResolvedValue({});
    });

    it("sin ninguna caja abierta avisa y no deja registrar", async () => {
        apiState.getCashRegisters.mockResolvedValue([{ id: "reg-1", name: "Caja 1", status: "closed" }]);
        renderDialog();
        expect((await screen.findByRole("alert")).textContent).toContain("No hay ninguna caja abierta");
        expect((screen.getByRole("button", { name: "Registrar cobro" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("con una sola caja abierta no pide elegir y cobra sin indicar la caja", async () => {
        apiState.getCashRegisters.mockResolvedValue([{ id: "reg-1", name: "Caja 1", status: "open" }]);
        renderDialog();
        expect(await screen.findByText("El efectivo entra a «Caja 1» y se suma a su arqueo.")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Registrar cobro" }));
        await waitFor(() => expect(apiState.registerInvoicePayment).toHaveBeenCalledTimes(1));
        expect(apiState.registerInvoicePayment).toHaveBeenCalledWith("inv-1", { payments: [{ method: "cash", amount: 1000 }] });
    });

    it("con dos cajas abiertas no deja registrar hasta elegir una", async () => {
        apiState.getCashRegisters.mockResolvedValue([
            { id: "reg-1", name: "Caja 1", status: "open" },
            { id: "reg-2", name: "Caja 2 mostrador", status: "open" },
        ]);
        renderDialog();
        expect(await screen.findByLabelText("Caja a la que entra el efectivo *")).toBeTruthy();
        expect(screen.getByText("Elegí la caja para poder registrar el cobro.")).toBeTruthy();
        expect((screen.getByRole("button", { name: "Registrar cobro" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("si no se pueden ver las cajas no afirma nada y deja que el servidor decida", async () => {
        apiState.getCashRegisters.mockRejectedValue(new Error("403"));
        renderDialog();
        expect((await screen.findByRole("alert")).textContent).toContain("No pudimos ver las cajas abiertas");
        expect((screen.getByRole("button", { name: "Registrar cobro" }) as HTMLButtonElement).disabled).toBe(false);
    });

    it("no ofrece la cuenta corriente como medio de cobro", async () => {
        apiState.getCashRegisters.mockResolvedValue([]);
        renderDialog();
        await screen.findByRole("alert");
        expect(screen.queryByText("Cuenta corriente")).toBeNull();
    });
});
