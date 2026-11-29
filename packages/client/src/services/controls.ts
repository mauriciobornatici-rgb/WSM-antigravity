import { httpClient } from "./httpClient";

// Plan integral 1.5: control diario.

export type ControlStatus = "ok" | "failed" | "error" | "skipped" | "info";

export type ControlResult = {
    id: string;
    label: string;
    group: string;
    status: ControlStatus;
    /** Lo que encontró, en una línea ("3 productos", "$ 1.200,00 de diferencia"). */
    value: string | number | null;
    /** Hasta diez filas con el problema: cada una, un texto para leer. */
    detail: string[];
    /** Qué hacer cuando no pasa. */
    hint: string | null;
    error?: string;
    ms: number;
};

export type ControlRun = {
    id: string;
    trigger_source: "schedule" | "manual";
    started_at: string;
    finished_at: string;
    ok: boolean;
    failed_count: number;
    user_name?: string | null;
    results: ControlResult[];
};

export type ControlRunSummary = Omit<ControlRun, "results">;

export const controlsApi = {
    getLatest: () => httpClient.get<{ run: ControlRun | null }>("/api/controls/latest"),
    getHistory: () => httpClient.get<ControlRunSummary[]>("/api/controls/history"),
    run: () => httpClient.post<ControlRun>("/api/controls/run", {}),
};
