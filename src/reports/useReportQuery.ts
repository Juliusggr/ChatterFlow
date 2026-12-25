import { useEffect, useEffectEvent, useState } from "react";
import { errorMessage } from "../api";

// A background refresh can keep the current data visible. A different period
// must never display the previous period's values, even before effects run.
export function useReportQuery<T>(key: string, load: () => Promise<T>, revision = 0) {
  const [result, setResult] = useState<{ key: string; data: T | null; error: string | null }>();
  const run = useEffectEvent(load);

  useEffect(() => {
    let active = true;
    run().then(
      (data) => {
        if (active) setResult({ key, data, error: null });
      },
      (cause) => {
        if (active) setResult({ key, data: null, error: errorMessage(cause) });
      },
    );
    return () => {
      active = false;
    };
  }, [key, revision]);

  if (result?.key !== key) return { data: null, error: null, loading: true };
  return { data: result.data, error: result.error, loading: false };
}
