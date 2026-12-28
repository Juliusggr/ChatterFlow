import { MessageSquare } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { errorMessage } from "../api";
import { supabase } from "../supabase";
import { Select } from "../components/ui";
import { queryWindow, type ReportRangeId } from "./data";
import { duration, reportActivity, responseSpeed, summarize, type Activity } from "./responseStats";

function ArtSummary({rows}: {rows: Activity[]}) {
  const stats = useMemo(() => summarize(rows), [rows]);
  const speed = responseSpeed(stats.mean);
  return <section aria-label="Average Response Time" className="mb-5">
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h2 className="text-base font-semibold">Tiempo promedio de respuesta (ART)</h2>
      <span className="text-xs text-[var(--text-secondary)]">{stats.answered} respuestas medidas</span>
    </div>
    <div className="mt-3 grid grid-cols-2 gap-4 sm:grid-cols-4">
      <div>
        <strong className="text-2xl tabular-nums">{duration(stats.mean)}</strong>
        {speed && <p className="text-xs font-medium" style={{color:speed.color}}>{speed.label}</p>}
      </div>
      {[
        ["Mediana",duration(stats.median)],
        ["En menos de 1 min",stats.quick],
        ["Sin respuesta al cierre",stats.missed],
      ].map(([label,value]) => <div key={label}>
        <p className="text-xl font-semibold tabular-nums">{value}</p>
        <p className="text-xs text-[var(--text-secondary)]">{label}</p>
      </div>)}
    </div>
    <p className="mt-3 text-xs text-[var(--text-secondary)]">{stats.answered
      ? "Desde el primer mensaje pendiente del fan hasta la primera respuesta del chatter en su turno."
      : "Aún no hay respuestas confirmadas del mismo chatter en el mismo turno para calcular el ART."}</p>
  </section>;
}

function Pending({
  rows,
  onOpenChat,
}: {
  rows: Activity[];
  onOpenChat?: (modelId: string, fanId: string) => Promise<void> | void;
}) {
  const [now,setNow] = useState(Date.now);
  const [limit,setLimit] = useState(() => Number(localStorage.getItem("cf.waitMinutes")) || 5);
  const [openingKey, setOpeningKey] = useState<string | null>(null);
  const [openError, setOpenError] = useState("");
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()),1000);
    return () => clearInterval(tick);
  },[]);
  const late = rows.filter(r => now-Date.parse(r.at)>=limit*60000).length;
  async function handleOpen(row: Activity) {
    if (!onOpenChat || !row.fan) return;
    const key = row.modelId + ":" + row.fan;
    setOpeningKey(key);
    setOpenError("");
    try {
      await onOpenChat(row.modelId, row.fan);
    } catch (caught) {
      setOpenError(errorMessage(caught));
    } finally {
      setOpeningKey(current => (current === key ? null : current));
    }
  }
  return <>
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
      <h2 className="font-semibold">Chats en espera ({rows.length})</h2>
      <label className="text-xs">Resaltar a partir de{" "}
        <Select value={limit} onChange={e => {setLimit(Number(e.target.value)); localStorage.setItem("cf.waitMinutes",e.target.value);}}>
          {[1,2,3,5,10,15].map(n => <option key={n} value={n}>{n} min</option>)}
        </Select>
      </label>
    </div>
    {late > 0 && <p role="status" className="mb-2 text-sm text-[var(--status-danger)]">{late} conversaciones llevan al menos {limit} min esperando.</p>}
    {openError && <p role="alert" className="mb-2 text-sm text-[var(--status-danger)]">{openError}</p>}
    {!rows.length ? <p className="text-sm text-[var(--text-secondary)]">Sin conversaciones pendientes en turnos activos.</p> :
      <div className="max-h-72 overflow-auto"><table className="w-full text-left text-sm">
        <thead><tr>
          {["Chatter","Modelo","ID de fan","Espera"].map(t => <th key={t} className="cf-th">{t}</th>)}
          {onOpenChat && <th className="cf-th text-right"><span className="sr-only">Acción</span></th>}
        </tr></thead>
        <tbody>{rows.map(r => {
          const age = now-Date.parse(r.at);
          const rowKey = r.modelId + ":" + (r.fan ?? "");
          const isOpening = openingKey === rowKey;
          return <tr className="cf-row" key={r.modelId+r.fan+r.at}><td className="p-2">@{r.employee}</td><td>{r.model}</td>
            <td>{r.fan}</td><td className="tabular-nums" style={{color:age>=limit*60000?"var(--status-danger)":undefined}}>{duration(age)}</td>
            {onOpenChat && <td className="p-2 text-right">
              <button
                type="button"
                className="cf-btn-secondary inline-flex h-7 items-center gap-1.5 px-2.5 text-xs"
                disabled={!r.fan || openingKey !== null}
                onClick={() => void handleOpen(r)}
                title={r.fan ? `Abrir chat con ${r.fan} en ${r.model}` : "Sin ID de fan"}
              >
                <MessageSquare size={13} aria-hidden />
                <span>{isOpening ? "Abriendo…" : "Ir al chat"}</span>
              </button>
            </td>}
          </tr>;
        })}</tbody>
      </table></div>}
  </>;
}

export function ResponseReports({
  live=false,
  compact=false,
  range="today",
  timeZone="America/Caracas",
  onOpenChat,
}:{
  live?:boolean;
  compact?:boolean;
  range?:ReportRangeId;
  timeZone?:string;
  onOpenChat?: (modelId: string, fanId: string) => Promise<void> | void;
}) {
  const [report,setReport] = useState<ReturnType<typeof reportActivity> | null>(null);
  const data = report?.rows;
  const [error,setError] = useState("");
  const [employee,setEmployee] = useState("");
  const [model,setModel] = useState("");
  const [shift,setShift] = useState("");
  const [revision,retry] = useState(0);
  // Expire waits between refreshes, including in reports that don't poll.
  useEffect(() => {
    if (!report || !Number.isFinite(report.nextExpiry)) return;
    const timer = setTimeout(() => {
      setReport(current => current && reportActivity(current.rows, Date.now()));
    }, Math.max(0, report.nextExpiry - Date.now()));
    return () => clearTimeout(timer);
  }, [report]);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const intervalMs = live ? 30_000 : 60_000;
    const shouldPoll = live || range === "today";
    setReport(null); setError(""); setEmployee(""); setModel(""); setShift("");
    const scheduleNext = () => {
      if (!shouldPoll || stopped) return;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        if (stopped) return;
        if (document.visibilityState === "hidden") {
          scheduleNext();
          return;
        }
        void refresh();
      }, intervalMs);
    };
    async function refresh() {
      try {
        const window = queryWindow(range,timeZone);
        const result = await supabase.rpc("cf_response_report", {
          p_from:live ? null : window.from,p_to:live ? new Date().toISOString() : window.to,p_live:live,
        });
        if (stopped) return;
        if (result.error || !Array.isArray(result.data)) throw new Error();
        setReport(reportActivity(result.data as Activity[], Date.now())); setError("");
      } catch {
        if (!stopped) setError("No se pudo actualizar la actividad.");
      } finally {
        scheduleNext();
      }
    }
    const onVisibility = () => {
      if (shouldPoll && !stopped && document.visibilityState === "visible") {
        if (timer !== undefined) clearTimeout(timer);
        void refresh();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    void refresh();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  },[live,range,timeZone,revision]);
  const filtered = useMemo(() => (data ?? []).filter(r => (!employee || employee===r.employee) &&
    (!model || model===r.modelId) && (!shift || shift===r.shift)),[data,employee,model,shift]);
  const groups = useMemo(() => {
    const byName = new Map<string,Activity[]>();
    for (const row of filtered) {
      if (!byName.has(row.employee)) byName.set(row.employee,[]);
      byName.get(row.employee)!.push(row);
    }
    return Array.from(byName,([name,rows]) => ({name,...summarize(rows)}));
  },[filtered]);
  const date = (iso:string) => new Date(iso).toLocaleString("es",{timeZone,dateStyle:"short",timeStyle:"short"});
  const chatters = groups.filter(g => g.answered + g.pending + g.missed + g.other > 0);
  return <section className="cf-card p-5">
    {error && <p role="alert">{error} <button className="cf-btn-secondary" onClick={() => retry(n=>n+1)}>Reintentar</button></p>}
    {!data ? !error && <p>Cargando actividad…</p> : live ? <Pending rows={data} onOpenChat={onOpenChat}/> : compact ? <>
      <ArtSummary rows={data}/>
      {chatters.length > 0 && <div className="max-h-64 overflow-auto">
        <table className="w-full whitespace-nowrap text-left text-sm tabular-nums">
          <thead><tr>{["Chatter","ART","Velocidad","Respondidas","En espera","Sin respuesta"].map(h =>
            <th key={h} className="cf-th px-3 py-2">{h}</th>)}</tr></thead>
          <tbody>{chatters.map(g => {
            const speed = responseSpeed(g.mean);
            return <tr key={g.name} className="cf-row">
              <td className="px-3 py-2">@{g.name}</td>
              <td className="px-3 font-semibold">{duration(g.mean)}</td>
              <td className="px-3" style={{color:speed?.color}}>{speed?.label ?? "—"}</td>
              {[g.answered,g.pending,g.missed].map((v,i)=><td key={i} className="px-3">{v}</td>)}
            </tr>;
          })}</tbody>
        </table>
      </div>}
    </> : <>
      <div className="mb-4 flex flex-wrap gap-2">
        <Select aria-label="Empleado" value={employee} onChange={e=>{setEmployee(e.target.value);setShift("");}}>
          <option value="">Todos los empleados</option>
          {[...new Set(data.map(r=>r.employee))].sort().map(n=><option key={n} value={n}>@{n}</option>)}
        </Select>
        <Select aria-label="Modelo" value={model} onChange={e=>{setModel(e.target.value);setShift("");}}>
          <option value="">Todas las modelos</option>
          {[...new Map(data.map(r=>[r.modelId,r.model]))].map(([id,n])=><option key={id} value={id}>{n}</option>)}
        </Select>
        <Select aria-label="Turno" value={shift} onChange={e=>setShift(e.target.value)}>
          <option value="">Todos los turnos</option>
          {[...new Map(data.filter(r=>(!employee || employee===r.employee)&&(!model || model===r.modelId)).map(r=>[r.shift,r]))]
            .map(([id,r])=><option key={id} value={id}>@{r.employee} · {date(r.start)}</option>)}
        </Select>
      </div>
      <ArtSummary rows={filtered}/>
      {!groups.length ? <p>Sin actividad registrada para estos filtros.</p> :
        <div className="overflow-x-auto"><table className="w-full whitespace-nowrap text-left text-sm tabular-nums">
          <thead><tr>{["Empleado","Enviados","Posts","Respondidas","ART","Mediana","Más rápida","Más lenta","< 1 min","En espera","Sin respuesta","Otra sesión"].map(h=><th key={h} className="cf-th px-3 py-2">{h}</th>)}</tr></thead>
          <tbody>{groups.map(g=><tr key={g.name} className="cf-row">{["@"+g.name,g.sent,g.posts,g.answered,duration(g.mean),duration(g.median),duration(g.fastest),duration(g.slowest),g.quick,g.pending,g.missed,g.other].map((v,i)=><td key={i} className="px-3 py-3">{v}</td>)}</tr>)}</tbody>
        </table></div>}
      <p className="mt-4 text-xs text-[var(--text-secondary)]">Solo se cuenta actividad desde el {date("2026-12-18T18:52:06.967Z")} durante turnos. Los tiempos y el porcentaje se calculan desde el primer mensaje pendiente hasta la respuesta confirmada del mismo chatter en ese turno. Otra sesión incluye respuestas confirmadas de otro empleado o turno.</p>
    </>}
  </section>;
}
