import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Info, MinusCircle, RefreshCw, XCircle } from "lucide-react";
import { toast } from "sonner";
import { hasPermission, PERMISSIONS } from "@wsm/common";
import { useAuth } from "@/context/AuthContext";
import { showErrorToast } from "@/lib/errorHandling";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { controlsApi, type ControlResult, type ControlRunSummary } from "@/services/controls";

const dateTime = (value?: string | null) => (value
    ? new Date(value).toLocaleString("es-AR", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "America/Argentina/Buenos_Aires" })
    : "—");

function StatusIcon({ status }: { status: ControlResult["status"] }) {
    if (status === "ok") return <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />;
    if (status === "failed") return <XCircle className="h-5 w-5 shrink-0 text-destructive" aria-hidden="true" />;
    if (status === "skipped") return <MinusCircle className="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />;
    if (status === "info") return <Info className="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />;
    return <AlertTriangle className="h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />;
}

const STATUS_TEXT: Record<ControlResult["status"], string> = {
    ok: "Bien",
    failed: "Para revisar",
    error: "No se pudo controlar",
    skipped: "Sin controlar",
    info: "Informativo",
};

function ControlRow({ result }: { result: ControlResult }) {
    return (
        <li className="flex gap-3 border-b py-3 last:border-b-0">
            <StatusIcon status={result.status} />
            <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                    <span className="font-medium">{result.label}</span>
                    <span className={result.status === "ok" ? "text-sm text-muted-foreground" : "text-sm font-semibold"}>
                        {STATUS_TEXT[result.status]}{result.value !== null && result.value !== "" ? ` · ${result.value}` : ""}
                    </span>
                </div>
                {result.status === "error" ? (
                    <p className="text-sm text-muted-foreground">{result.error || "El control no terminó."} Volvé a correrlo; si sigue, avisá a quien mantiene el sistema.</p>
                ) : null}
                {result.hint ? <p className="text-sm">{result.hint}</p> : null}
                {result.detail.length > 0 ? (
                    <ul className="list-disc space-y-0.5 pl-5 text-sm text-muted-foreground">
                        {result.detail.map((line, index) => <li key={`${result.id}-${index}`}>{line}</li>)}
                    </ul>
                ) : null}
            </div>
        </li>
    );
}

function HistoryList({ runs }: { runs: ControlRunSummary[] }) {
    if (runs.length === 0) return <p className="text-sm text-muted-foreground">Todavía no hay controles anteriores.</p>;
    return (
        <ul className="divide-y text-sm">
            {runs.map((run) => (
                <li key={run.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                    <span>{dateTime(run.started_at)} · {run.trigger_source === "manual" ? `a pedido de ${run.user_name || "un usuario"}` : "automático"}</span>
                    <Badge variant={run.ok ? "outline" : "destructive"}>
                        {run.ok ? "Todo bien" : `${run.failed_count} para revisar`}
                    </Badge>
                </li>
            ))}
        </ul>
    );
}

/** Plan integral 1.5: los controles del día, en verde o en rojo, con qué hacer y el historial. */
export default function DailyControlPage() {
    const queryClient = useQueryClient();
    const { user } = useAuth();
    const canRun = hasPermission(user?.role, PERMISSIONS.ACCOUNTING_MANAGE);
    const latestQuery = useQuery({ queryKey: ["controls", "latest"], queryFn: () => controlsApi.getLatest() });
    const historyQuery = useQuery({ queryKey: ["controls", "history"], queryFn: () => controlsApi.getHistory() });
    const runMutation = useMutation({
        mutationFn: () => controlsApi.run(),
        onSuccess: async () => {
            await queryClient.invalidateQueries({ queryKey: ["controls"] });
        },
    });

    async function runNow() {
        try {
            const run = await runMutation.mutateAsync();
            if (run.ok) toast.success("Control terminado: todo bien.");
            else toast.warning(`Control terminado: ${run.failed_count} para revisar.`);
        } catch (error) {
            showErrorToast("No se pudo correr el control", error);
        }
    }

    const run = latestQuery.data?.run ?? null;
    const groups = new Map<string, ControlResult[]>();
    for (const result of run?.results ?? []) {
        groups.set(result.group, [...(groups.get(result.group) ?? []), result]);
    }
    // Lo que hay que revisar, primero.
    const pending = (run?.results ?? []).filter((result) => result.status === "failed" || result.status === "error");

    return (
        <div className="space-y-6 p-4 sm:p-6">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div>
                    <h1 className="text-3xl font-bold text-foreground">Control diario</h1>
                    <p className="mt-1 text-muted-foreground">
                        Una vez por día el sistema revisa que el stock, la contabilidad, las cajas, las facturas y los envíos cierren entre sí.
                    </p>
                </div>
                {canRun ? (
                    <Button className="h-11 w-full sm:w-auto lg:h-9" disabled={runMutation.isPending} onClick={() => void runNow()}>
                        <RefreshCw className={`mr-2 h-4 w-4 ${runMutation.isPending ? "animate-spin" : ""}`} aria-hidden="true" />
                        {runMutation.isPending ? "Controlando…" : "Controlar ahora"}
                    </Button>
                ) : null}
            </div>

            {latestQuery.isLoading ? <p role="status" className="py-8 text-center text-muted-foreground">Cargando el último control…</p> : null}
            {latestQuery.isError ? (
                <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm">
                    <span>No pudimos cargar el control. Revisá la conexión y reintentá.</span>
                    <Button size="sm" variant="outline" onClick={() => void latestQuery.refetch()}>Reintentar</Button>
                </div>
            ) : null}

            {!latestQuery.isLoading && !latestQuery.isError && !run ? (
                <Card>
                    <CardContent className="py-8 text-center text-muted-foreground">
                        Todavía no se corrió ningún control. {canRun ? "Tocá \"Controlar ahora\" para hacer el primero." : "Se corre solo una vez por día."}
                    </CardContent>
                </Card>
            ) : null}

            {run ? (
                <>
                    <div
                        role="status"
                        className={`flex items-center gap-3 rounded-md border p-4 ${run.ok ? "border-emerald-500/40 bg-emerald-500/5" : "border-destructive/40 bg-destructive/5"}`}
                    >
                        {run.ok
                            ? <CheckCircle2 className="h-8 w-8 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                            : <XCircle className="h-8 w-8 shrink-0 text-destructive" aria-hidden="true" />}
                        <div>
                            <p className="text-lg font-semibold">
                                {run.ok ? "Todo bien" : `${run.failed_count} ${run.failed_count === 1 ? "control para revisar" : "controles para revisar"}`}
                            </p>
                            <p className="text-sm text-muted-foreground">Último control: {dateTime(run.started_at)}</p>
                        </div>
                    </div>

                    {pending.length > 0 ? (
                        <Card>
                            <CardHeader><CardTitle>Para revisar</CardTitle></CardHeader>
                            <CardContent><ul>{pending.map((result) => <ControlRow key={result.id} result={result} />)}</ul></CardContent>
                        </Card>
                    ) : null}

                    {[...groups.entries()].map(([group, results]) => (
                        <Card key={group}>
                            <CardHeader><CardTitle>{group}</CardTitle></CardHeader>
                            <CardContent><ul>{results.map((result) => <ControlRow key={result.id} result={result} />)}</ul></CardContent>
                        </Card>
                    ))}
                </>
            ) : null}

            <Card>
                <CardHeader><CardTitle>Controles anteriores</CardTitle></CardHeader>
                <CardContent>
                    {historyQuery.isLoading ? <p role="status" className="text-sm text-muted-foreground">Cargando…</p> : null}
                    {historyQuery.isError ? <p role="alert" className="text-sm text-destructive">No pudimos cargar el historial.</p> : null}
                    {historyQuery.data ? <HistoryList runs={historyQuery.data} /> : null}
                </CardContent>
            </Card>
        </div>
    );
}
