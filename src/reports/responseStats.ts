export type Activity = {
  employee: string; model: string; modelId: string; shift: string; start: string;
  at: string; fan: string | null; state: string; ms: number | null; qty: number;
};

const MAX_WAIT_MS = 60 * 60_000;

export function reportActivity(activity: Activity[], now: number) {
  let nextExpiry = Infinity;
  const rows = activity.filter(row => {
    if (row.state !== "pending") return true;
    const expiresAt = Date.parse(row.at) + MAX_WAIT_MS;
    if (expiresAt <= now) return false;
    if (expiresAt < nextExpiry) nextExpiry = expiresAt;
    return true;
  });
  return { rows, nextExpiry };
}

export function summarize(rows: Activity[]) {
  // One sample per completed wait. Never average the averages of individual shifts.
  const times = rows.flatMap(r => r.state === "answered" && r.ms !== null && Number.isFinite(r.ms) && r.ms >= 0
    ? [r.ms] : []).sort((a,b) => a-b);
  const count = (...states: string[]) => rows.reduce((n,r) => n + (states.includes(r.state) ? r.qty : 0), 0);
  const n = times.length;
  return {
    sent: count("text","media","ppv","script"), posts: count("post"),
    answered: n, pending: count("pending"), missed: count("unanswered"), other: count("other"),
    mean: n ? times.reduce((a,b) => a+b,0)/n : null,
    median: n ? (times[Math.floor((n-1)/2)] + times[Math.floor(n/2)])/2 : null,
    fastest: times[0] ?? null, slowest: times[n-1] ?? null,
    quick: n ? Math.round(100*times.filter(t => t < 60000).length/n) + "%" : "—",
  };
}

export function responseSpeed(ms: number | null) {
  if (ms === null) return null;
  if (ms <= 30000) return {label: "Excelente", color: "var(--status-success)"};
  if (ms <= 60000) return {label: "Bueno", color: "var(--status-success)"};
  if (ms <= 120000) return {label: "Regular", color: "var(--accent-amber)"};
  if (ms <= 300000) return {label: "Lento", color: "var(--accent-amber)"};
  return {label: "Muy lento", color: "var(--status-danger)"};
}

export function duration(ms: number | null) {
  if (ms === null) return "—";
  if (ms > 0 && ms < 1000) return "<1 s";
  const seconds = Math.max(0, Math.floor(ms/1000));
  return seconds < 60 ? seconds + " s" : Math.floor(seconds/60) + " min " + seconds%60 + " s";
}
