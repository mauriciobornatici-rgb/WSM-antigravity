import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/services/api";

/**
 * ADR-037: cash collected enters an open register and stays in its shift. With one register
 * open the server uses it. With more than one, the user picks which. With none, it says so
 * before the server refuses the collection.
 */
export function useCashRegisterChoice(collectsCash: boolean) {
    const registersQuery = useQuery({
        queryKey: ["cash-registers", "for-cash-collection"],
        queryFn: () => api.getCashRegisters(),
        enabled: collectsCash,
        staleTime: 15_000,
        // Someone who collects may not be allowed to see the registers: the server still decides.
        meta: { silentError: true },
    });
    const openRegisters = (registersQuery.data ?? []).filter((register) => register.status === "open");
    const [chosen, setChosen] = useState("");
    const known = collectsCash && registersQuery.isSuccess;
    const needsChoice = known && openRegisters.length > 1;
    const cashRegisterId = needsChoice && openRegisters.some((register) => register.id === chosen) ? chosen : "";
    return {
        collectsCash,
        openRegisters,
        needsChoice,
        cashRegisterId,
        setCashRegisterId: setChosen,
        isChecking: collectsCash && registersQuery.isPending,
        // The registers could not be read: nothing is claimed and the server decides.
        isUnknown: collectsCash && registersQuery.isError,
        retry: () => { void registersQuery.refetch(); },
        noneOpen: known && openRegisters.length === 0,
        missingChoice: needsChoice && !cashRegisterId,
        // True while the collection cannot be sent: still checking, no register to receive the
        // cash, or none picked.
        blocked: collectsCash && (registersQuery.isPending || (known && (openRegisters.length === 0 || (needsChoice && !cashRegisterId)))),
    };
}

export type CashRegisterChoiceState = ReturnType<typeof useCashRegisterChoice>;
