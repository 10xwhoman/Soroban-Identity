import { useCallback, useEffect, useRef, useState } from "react";
import type { xdr } from "@stellar/stellar-sdk";
import {
  estimateInvocationFee,
  fetchXlmUsdPrice,
  hasPriceDrifted,
  type FeeEstimate,
} from "../utils/feeEstimate";

export interface UseFeeEstimateParams {
  contractId: string;
  method: string;
  /** Builds the call args; return null when the form is not yet valid. */
  buildArgs: () => xdr.ScVal[] | null;
  source: string | null;
  /**
   * Primitive values the estimate depends on (form inputs). The simulation
   * re-runs only when one of these changes — never on collapse/expand.
   */
  deps: ReadonlyArray<string | number | boolean | null | undefined>;
  debounceMs?: number;
}

export type FeeEstimateStatus = "idle" | "loading" | "ready" | "error";

export function useFeeEstimate({
  contractId,
  method,
  buildArgs,
  source,
  deps,
  debounceMs = 400,
}: UseFeeEstimateParams) {
  const [estimate, setEstimate] = useState<FeeEstimate | null>(null);
  const [status, setStatus] = useState<FeeEstimateStatus>("idle");
  const [xlmUsd, setXlmUsd] = useState<number | null>(null);
  const buildArgsRef = useRef(buildArgs);
  buildArgsRef.current = buildArgs;
  const requestId = useRef(0);

  const depsKey = JSON.stringify([contractId, method, source, ...deps]);

  useEffect(() => {
    const args = buildArgsRef.current();
    if (!contractId || !source || !args) {
      setStatus("idle");
      setEstimate(null);
      return;
    }
    const id = ++requestId.current;
    setStatus("loading");
    const timer = setTimeout(() => {
      estimateInvocationFee({ contractId, method, args, source })
        .then((fee) => {
          if (id !== requestId.current) return;
          setEstimate(fee);
          setStatus("ready");
        })
        .catch(() => {
          if (id !== requestId.current) return;
          setEstimate(null);
          setStatus("error");
        });
      fetchXlmUsdPrice()
        .then((p) => id === requestId.current && setXlmUsd(p))
        .catch(() => undefined);
    }, debounceMs);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [depsKey, debounceMs]);

  /**
   * Call right before submit: re-fetches the XLM price and updates the USD
   * figures if the price moved by more than 2% since the estimate rendered.
   * Returns true when the displayed USD value changed.
   */
  const refreshPriceBeforeSubmit = useCallback(async (): Promise<boolean> => {
    try {
      const latest = await fetchXlmUsdPrice(true);
      if (xlmUsd == null || hasPriceDrifted(xlmUsd, latest)) {
        setXlmUsd(latest);
        return true;
      }
    } catch {
      /* keep last known price */
    }
    return false;
  }, [xlmUsd]);

  return { estimate, status, xlmUsd, refreshPriceBeforeSubmit };
}
