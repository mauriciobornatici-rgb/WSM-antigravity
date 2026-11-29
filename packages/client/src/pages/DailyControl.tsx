import { useRef, useState } from "react";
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

// El control corre una vez por día: pasado este tiempo, lo que muestra ya no vale como "hoy".
const STALE_AFTER_HOURS = 36;

const needsReview = (result: ControlResult) => result.status === "failed" || result.status === "error";
const pendingText = (count: number) => `${count} ${count === 1 ? "control para revisar" : "controles para revisar"}`;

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

function ControlRow({ result, showGroup = false, canRun }: { result: ControlResult; showGroup?: boolean; canRun: boolean }) {
    const hasValue = result.value !== null && result.value !== "";
    return (
        <li className="flex gap-3 border-b py-3 last:border-b-0">
            <StatusIcon status={result.status} />
            <div className="min-w-0 flex-1 space-y-1">
                {showGroup ? <p className="text-xs text-muted-foreground">{result.group}</p> : null}
                <div className="flex flex-col gap-x-3 sm:flex-row sm:items-baseline sm:justify-between">
                    <span className="font-medium">{result.label}</span>
                    <span className={result.status === "ok" ? "shrink-0 text-sm text-muted-foreground" : "shrink-0 text-sm font-semibold"}>
                        {STATUS_TEXT[result.status]}
                    </span>
                </div>
                {hasValue ? <p className="text-sm">{result.value}</p> : null}
                {result.status === "error" ? (
                    <>
                        <p className="text-sm">
                            Este control no terminó, así que no sabemos si está bien.{" "}
                            {canRun ? "Volvé a correrlo con \"Controlar ahora\"; si sigue igual, avisá a quien mantiene el sistema." : "Avisá a quien mantiene el sistema."}
                        </p>
                        {result.error ? (
                            <details className="text-xs text-muted-foreground">
                                <summary className="cursor-pointer">Detalle técnico</summary>
                                {result.error}
                            </details>
                        ) : null}
                    </>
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
    // Lo que se le dice a un lector de pantalla: el toast solo no alcanza.
    const [announcement, setAnnouncement] = useState("");
    // El momento en que se abrió la pantalla: contra eso se mide si el último control quedó viejo.
    const [openedAt] = useState(() => Date.now());
    const pendingHeading = useRef<HTMLHeadingElement>(null);
    const runMutation = useMutation({
        mutationFn: () => controlsApi.run(),
        onSuccess: async () => {
            await queryClient.invalidateQueries({ queryKey: ["controls"] });
        },
    });

    async function runNow() {
        // El botón no se deshabilita mientras corre: deshabilitarlo le saca el foco al teclado.
        if (runMutation.isPending) return;
        setAnnouncement("Controlando…");
        try {
            const run = await runMutation.mutateAsync();
            const message = run.ok ? "Control terminado: todo bien." : `Control terminado: ${pendingText(run.failed_count)}.`;
            setAnnouncement(message);
            if (run.ok) toast.success(message);
            else {
                toast.warning(message);
                window.setTimeout(() => pendingHeading.current?.focus(), 0);
            }
        } catch (error) {
            setAnnouncement("No se pudo correr el control.");
            showErrorToast("No se pudo correr el control", error);
        }
    }

    const run = latestQuery.data?.run ?? null;
    const results = run?.results ?? [];
    const pending = results.filter(needsReview);
    const skipped = results.filter((result) => result.status === "skipped").length;
    // Los que hay que revisar se muestran una sola vez, arriba; los grupos llevan el resto.
    const groups = new Map<string, ControlResult[]>();
    for (const result of results.filter((item) => !needsReview(item))) {
        groups.set(result.group, [...(groups.get(result.group) ?? []), result]);
    }
    const hoursOld = run ? Math.max(0, openedAt - new Date(run.started_at).getTime()) / 3_600_000 : 0;
    const stale = hoursOld > STALE_AFTER_HOURS;
    const daysOld = Math.max(1, Math.floor(hoursOld / 24));
    const tone = stale ? "border-amber-500/50 bg-amber-500/5" : run?.ok ? "border-emerald-500/40 bg-emerald-500/5" : "border-destructive/40 bg-destructive/5";

    return (
        <div className="space-y-6 p-4 sm:p-6">
            <p role="status" aria-live="polite" className="sr-only">{announcement}</p>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div>
                    <h1 className="text-3xl font-bold text-foreground">Control diario</h1>
                    <p className="mt-1 text-muted-foreground">
                        Una vez por día el sistema revisa que el stock, la contabilidad, las cajas, las facturas y los envíos cierren entre sí.
                        Si algo aparece en "Para revisar", seguí lo que dice cada punto.
                    </p>
                </div>
                {canRun ? (
                    <Button className="h-11 w-full sm:w-auto lg:h-9" aria-disabled={runMutation.isPending} onClick={() => void runNow()}>
                        <RefreshCw className={`mr-2 h-4 w-4 ${runMutation.isPending ? "animate-spin" : ""}`} aria-hidden="true" />
                        {runMutation.isPending ? "Controlando…" : "Controlar ahora"}
                    </Button>
                ) : null}
            </div>

            {latestQuery.isLoading ? <p className="py-8 text-center text-muted-foreground">Cargando el último control…</p> : null}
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
                    <div className={`flex items-center gap-3 rounded-md border p-4 ${tone}`}>
                        {stale
                            ? <AlertTriangle className="h-8 w-8 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                            : run.ok
                                ? <CheckCircle2 className="h-8 w-8 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                                : <XCircle className="h-8 w-8 shrink-0 text-destructive" aria-hidden="true" />}
                        <div className="space-y-0.5">
                            <p className="text-lg font-semibold">
                                {stale
                                    ? `No se controla desde hace ${daysOld} ${daysOld === 1 ? "día" : "días"}`
                                    : run.ok ? "Todo bien" : pendingText(run.failed_count)}
                            </p>
                            {stale ? (
                                <p className="text-sm">
                                    El control de todos los días no se está corriendo.{" "}
                                    {canRun ? "Tocá \"Controlar ahora\" y avisá a quien mantiene el sistema." : "Avisá a quien mantiene el sistema."}
                                </p>
                            ) : null}
                            <p className="text-sm text-muted-foreground">Último control: {dateTime(run.started_at)}</p>
                            {skipped > 0 ? (
                                <p className="text-sm text-muted-foreground">
                                    {skipped === 1 ? "1 control todavía no se aplica" : `${skipped} controles todavía no se aplican`} (figuran como "Sin controlar").
                                </p>
                            ) : null}
                        </div>
                    </div>

                    {pending.length > 0 ? (
                        <Card>
                            <CardHeader>
                                <CardTitle ref={pendingHeading} tabIndex={-1} className="outline-none">Para revisar</CardTitle>
                            </CardHeader>
                            <CardContent><ul>{pending.map((result) => <ControlRow key={result.id} result={result} showGroup canRun={canRun} />)}</ul></CardContent>
                        </Card>
                    ) : null}

                    {[...groups.entries()].map(([group, groupResults]) => (
                        <Card key={group}>
                            <CardHeader><CardTitle>{group}</CardTitle></CardHeader>
                            <CardContent><ul>{groupResults.map((result) => <ControlRow key={result.id} result={result} canRun={canRun} />)}</ul></CardContent>
                        </Card>
                    ))}
                </>
            ) : null}

            <Card>
                <CardHeader><CardTitle>Controles anteriores</CardTitle></CardHeader>
                <CardContent>
                    {historyQuery.isLoading ? <p className="text-sm text-muted-foreground">Cargando…</p> : null}
                    {historyQuery.isError ? <p role="alert" className="text-sm text-destructive">No pudimos cargar el historial.</p> : null}
                    {historyQuery.data ? <HistoryList runs={historyQuery.data} /> : null}
                </CardContent>
            </Card>
        </div>
    );
}
