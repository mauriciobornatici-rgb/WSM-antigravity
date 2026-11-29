import { describe, it, expect } from "vitest";
import { convertToCSV } from "./exportUtils";

describe("exportUtils", () => {
    it("should convert simple object array to CSV format with headers", () => {
        const data = [
            { id: 1, name: "Zapatillas Running", price: 15000, category: "Calzado" },
            { id: 2, name: 'Remera "Pro" Ultra', price: 8500, category: "Indumentaria" },
        ];

        const headers = [
            { key: "id" as const, label: "ID" },
            { key: "name" as const, label: "Producto" },
            { key: "price" as const, label: "Precio ($)" },
            { key: "category" as const, label: "Categoría" },
        ];

        const csv = convertToCSV(data, headers);
        const lines = csv.split("\r\n");

        expect(lines[0]).toBe('"ID","Producto","Precio ($)","Categoría"');
        expect(lines[1]).toBe('"1","Zapatillas Running","15000","Calzado"');
        expect(lines[2]).toBe('"2","Remera ""Pro"" Ultra","8500","Indumentaria"');
    });

    it("muestra como texto lo que Excel ejecutaría como fórmula, sin tocar los números, y acepta ;", () => {
        const csv = convertToCSV(
            [{ name: "=HYPERLINK(\"x\")", note: "@sum", sku: "-REM", balance: -150, plain: "Remera" }],
            [
                { key: "name", label: "Nombre" },
                { key: "note", label: "Nota" },
                { key: "sku", label: "SKU" },
                { key: "balance", label: "Saldo" },
                { key: "plain", label: "Texto" },
            ],
            { separator: ";" }
        );
        expect(csv.split("\r\n")[1]).toBe('"\'=HYPERLINK(""x"")";"\'@sum";"\'-REM";"-150";"Remera"');
    });

    it("escribe los importes sin ruido de punto flotante y con coma decimal cuando separa con ;", () => {
        const data = [{ total: 1234.5600000000002, rate: 10.5, whole: 300 }];
        const headers = [
            { key: "total" as const, label: "Total" },
            { key: "rate" as const, label: "Alícuota" },
            { key: "whole" as const, label: "Unidades" },
        ];
        expect(convertToCSV(data, headers, { separator: ";" }).split("\r\n")[1]).toBe('"1234,56";"10,5";"300"');
        expect(convertToCSV(data, headers).split("\r\n")[1]).toBe('"1234.56","10.5","300"');
    });

    it("should handle empty data gracefully", () => {
        const csv = convertToCSV([], [{ key: "name", label: "Nombre" }]);
        expect(csv).toBe("");
    });
});
