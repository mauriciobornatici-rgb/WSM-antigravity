import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import DailyControlPage from "@/pages/DailyControl";
import type { ControlResult, ControlRun } from "@/services/controls";

const authState = vi.hoisted(() => ({ role: "accountant" }));
const apiState = vi.hoisted(() => ({
    getLatest: vi.fn(),
    getHistory: vi.fn(),
    run: vi.fn(),
}));

vi.mock("@/context/AuthContext", () => ({
    useAuth: () => ({ user: { id: "u-1", role: authState.role } }),
}));
vi.mock("@/services/controls", () => ({ controlsApi: apiState }));

const result = (overrides: Partial<ControlResult>): ControlResult => ({
    id: "x", label: "Control", group: "Stock y contabilidad", status: "ok", value: null, detail: [], hint: null, ms: 1, ...overrides,
});

const runOf = (results: ControlResult[], startedAt = new Date().toISOString()): ControlRun => {
    const failed = results.filter((item) => item.status === "failed" || item.status === "error").length;
    return { id: "r-1", trigger_source: "schedule", started_at: startedAt, finished_at: startedAt, ok: failed === 0, failed_count: failed, results };
};

function renderPage() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
        <QueryClientProvider client={client}>
            <DailyControlPage />
        </QueryClientProvider>,
    );
}

describe("Control diario", () => {
    beforeEach(() => {
        authState.role = "accountant";
        apiState.getHistory.mockResolvedValue([]);
        apiState.run.mockReset();
    });

    it("muestra una sola vez lo que hay que revisar, con qué hacer, y deja el resto en su grupo", async () => {
        apiState.getLatest.mockResolvedValue({
            run: runOf([
                result({ id: "stock", label: "No hay stock negativo", status: "failed", value: "2 productos", hint: "Contá esos productos.", detail: ["SKU-1 Remera: stock -1"] }),
                result({ id: "journal", label: "Los asientos suman igual" }),
                result({ id: "backup", label: "Hay un respaldo", group: "Resguardo", status: "skipped", value: "Todavía no se registró ningún respaldo." }),
            ]),
        });
        renderPage();

        expect(await screen.findByText("1 control para revisar")).toBeTruthy();
        expect(screen.getAllByText("No hay stock negativo")).toHaveLength(1);
        const pending = screen.getByText("Para revisar", { selector: "h3,div" }).closest("div[class]")!.parentElement!;
        expect(within(pending).getByText("Contá esos productos.")).toBeTruthy();
        expect(within(pending).getByText("SKU-1 Remera: stock -1")).toBeTruthy();
        expect(screen.getByText("Los asientos suman igual")).toBeTruthy();
        expect(screen.getByText(/1 control todavía no se aplica/)).toBeTruthy();
    });

    it("avisa cuando el último control quedó viejo aunque haya dado bien", async () => {
        const threeDaysAgo = new Date(Date.now() - 3 * 24 * 3_600_000).toISOString();
        apiState.getLatest.mockResolvedValue({ run: runOf([result({})], threeDaysAgo) });
        renderPage();

        expect(await screen.findByText("No se controla desde hace 3 días")).toBeTruthy();
        expect(screen.queryByText("Todo bien")).toBeNull();
    });

    it("un control que no terminó no muestra el error técnico a la vista y dice qué hacer", async () => {
        apiState.getLatest.mockResolvedValue({ run: runOf([result({ id: "e", label: "Control roto", status: "error", error: "ER_NO_SUCH_TABLE" })]) });
        renderPage();

        expect(await screen.findByText(/Este control no terminó/)).toBeTruthy();
        expect(screen.getByText("Detalle técnico")).toBeTruthy();
    });

    it("quien lleva la contabilidad corre el control y se anuncia el resultado; el gerente no ve el botón", async () => {
        apiState.getLatest.mockResolvedValue({ run: null });
        apiState.run.mockResolvedValue(runOf([result({ status: "failed", label: "Algo" })]));
        const { unmount } = renderPage();

        fireEvent.click(await screen.findByRole("button", { name: "Controlar ahora" }));
        await waitFor(() => expect(apiState.run).toHaveBeenCalledTimes(1));
        expect(await screen.findByText("Control terminado: 1 control para revisar.")).toBeTruthy();
        unmount();

        authState.role = "manager";
        renderPage();
        expect(await screen.findByText(/Todavía no se corrió ningún control/)).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Controlar ahora" })).toBeNull();
    });
});
