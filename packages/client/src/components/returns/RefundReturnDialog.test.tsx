import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RefundReturnDialog } from "@/components/returns/RefundReturnDialog";
import type { ClientReturnRow } from "@/types/returns";

const authState = vi.hoisted(() => ({ role: "accountant" }));
const apiState = vi.hoisted(() => ({
    getCashRegisters: vi.fn(),
    refundClientReturn: vi.fn(),
}));

vi.mock("@/context/AuthContext", () => ({
    useAuth: () => ({ user: { id: "u-1", role: authState.role } }),
}));
vi.mock("@/services/api", () => ({ api: apiState }));

const row: ClientReturnRow = {
    id: "ret-1", created_at: "2026-11-29T12:00:00Z", client_name: "Ana Pérez", reason: "", status: "approved",
    total_amount: 1500.5, refunded_amount: 0,
};

function renderDialog(onClose = vi.fn()) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
        <QueryClientProvider client={client}>
            <RefundReturnDialog row={row} onClose={onClose} />
        </QueryClientProvider>,
    );
    return onClose;
}

describe("Reintegro de una devolución", () => {
    beforeEach(() => {
        Element.prototype.scrollIntoView = vi.fn();
        authState.role = "accountant";
        apiState.getCashRegisters.mockResolvedValue([]);
        apiState.refundClientReturn.mockReset();
    });

    it("propone todo lo que queda, con coma, y lo muestra en el botón", async () => {
        renderDialog();
        const amount = await screen.findByLabelText("Importe a reintegrar *") as HTMLInputElement;
        await waitFor(() => expect(amount.value).toBe("1500,50"));
        expect(screen.getByRole("button", { name: /Reintegrar \$\s?1\.500,50/ })).toBeTruthy();
    });

    it("sin caja abierta no reintegra en efectivo y lo dice junto al formulario", async () => {
        renderDialog();
        fireEvent.click(await screen.findByRole("button", { name: /Reintegrar/ }));
        expect(await screen.findByRole("alert")).toHaveProperty("textContent", "No hay ninguna caja abierta: abrí una en Gestión de caja.");
        expect(apiState.refundClientReturn).not.toHaveBeenCalled();
    });

    it("entiende el importe escrito con punto de miles y coma, avisa lo que queda a favor y rechaza de más", async () => {
        apiState.getCashRegisters.mockResolvedValue([{ id: "reg-1", name: "Caja 1", status: "open", expected_balance: 5000 }]);
        apiState.refundClientReturn.mockResolvedValue({ id: "rf-1", amount: 1000, remaining_amount: 500.5 });
        const onClose = renderDialog();
        const amount = await screen.findByLabelText("Importe a reintegrar *");

        fireEvent.change(amount, { target: { value: "9.000,00" } });
        fireEvent.click(screen.getByRole("button", { name: /Reintegrar/ }));
        expect((await screen.findByRole("alert")).textContent).toMatch(/No podés reintegrar más de/);

        fireEvent.change(amount, { target: { value: "1.000,00" } });
        expect(await screen.findByText(/Quedarán \$\s?500,50 a favor del cliente\./)).toBeTruthy();
        // La única caja abierta queda elegida sola.
        await waitFor(() => expect(screen.getByLabelText("De qué caja sale").textContent).toMatch(/Caja 1/));
        fireEvent.click(screen.getByRole("button", { name: /Reintegrar \$\s?1\.000,00/ }));

        await waitFor(() => expect(apiState.refundClientReturn).toHaveBeenCalledTimes(1));
        const [id, payload] = apiState.refundClientReturn.mock.calls[0] ?? [];
        expect(id).toBe("ret-1");
        expect(payload).toMatchObject({ method: "cash", amount: 1000, cash_register_id: "reg-1" });
        expect(String(payload.idempotency_key).length).toBeGreaterThan(8);
        await waitFor(() => expect(onClose).toHaveBeenCalled());
    });

    it("un importe que no es un número pide escribirlo con números", async () => {
        renderDialog();
        const amount = await screen.findByLabelText("Importe a reintegrar *");
        fireEvent.change(amount, { target: { value: "mil" } });
        fireEvent.click(screen.getByRole("button", { name: "Reintegrar" }));
        expect((await screen.findByRole("alert")).textContent).toBe("Escribí el importe con números, por ejemplo 1500,50.");
    });

    it("quien no maneja caja ni contabilidad ve a quién pedírselo", async () => {
        authState.role = "warehouse";
        renderDialog();
        expect(await screen.findByText(/Pedíselo a esa persona/)).toBeTruthy();
        expect(screen.queryByRole("button", { name: /Reintegrar/ })).toBeNull();
    });
});
