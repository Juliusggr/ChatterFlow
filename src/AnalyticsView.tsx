import { useState } from "react";
import type { EarningsBasis } from "./api";
import { SegmentedTabs, Select } from "./components/ui";
import { CreatorReports } from "./reports/CreatorReports";
import { DropperReports } from "./reports/DropperReports";
import { EmployeeReports } from "./reports/EmployeeReports";
import { REPORT_RANGES, type ReportRangeId } from "./reports/data";
import { useReportTimeZone } from "./reports/useReportTimeZone";

import { ResponseReports } from "./reports/ResponseReports";

type ReportPage = "chatters" | "droppers" | "creators" | "activity";

const PAGES: { id: ReportPage; label: string; title: string }[] = [
  { id: "chatters", label: "Chatters", title: "Employee reports" },
  { id: "droppers", label: "Droppers", title: "Dropper reports" },
  { id: "creators", label: "Creators", title: "Creator reports" },
  { id: "activity", label: "Actividad", title: "Actividad y respuestas" },
];

const BASIS_OPTIONS: { id: EarningsBasis; label: string }[] = [
  { id: "gross", label: "Bruto" },
  { id: "net", label: "Neto" },
];

export function AnalyticsView({ canDeleteShifts = false, canManage = false }: { canDeleteShifts?: boolean; canManage?: boolean }) {
  const [page, setPage] = useState<ReportPage>("chatters");
  const [range, setRange] = useState<ReportRangeId>("today");
  // The time zone is chosen once in the global Topbar and shared via localStorage.
  const [timeZone] = useReportTimeZone();
  const [basis, setBasis] = useState<EarningsBasis>("gross");
  const title = PAGES.find((item) => item.id === page)?.title ?? "Employee reports";

  return (
    <div className="cf-report min-h-full">
      <div className="mx-auto flex w-full max-w-6xl flex-col px-8 py-8">
        <header className="mb-6 flex flex-wrap items-center justify-between gap-4">
          <h1 className="text-[24px] font-semibold tracking-[-0.02em]">
            {title}
          </h1>
          <div className="flex flex-wrap items-center gap-3">
            <SegmentedTabs label="Report" value={page} options={PAGES.filter(p => canManage || p.id !== "activity")} onChange={setPage} />
            <Select
              aria-label="Rango de jornada (5:00 a. m. – 5:00 a. m.)"
              title="Filtra por jornada operativa de turnos (5:00 a. m. hasta las 5:00 a. m. del día siguiente)"
              value={range}
              onChange={(event) => setRange(event.target.value as ReportRangeId)}
            >
              {REPORT_RANGES.map((item) => (
                <option key={item.id} value={item.id}>{item.label}</option>
              ))}
            </Select>
            {page === "droppers" || page === "activity" ? null : (
              <SegmentedTabs label="Earnings basis" value={basis} options={BASIS_OPTIONS} onChange={setBasis} />
            )}
          </div>
        </header>
        {page === "activity" && canManage && <ResponseReports range={range} timeZone={timeZone} />}
        {page === "chatters" && canManage && (
          <div className="mb-6">
            <ResponseReports compact range={range} timeZone={timeZone} />
          </div>
        )}
        {page === "chatters" ? (
          <EmployeeReports range={range} basis={basis} timeZone={timeZone} canDeleteShifts={canDeleteShifts} />
        ) : null}
        {page === "droppers" ? <DropperReports range={range} timeZone={timeZone} canDeleteShifts={canDeleteShifts} /> : null}
        {page === "creators" ? <CreatorReports range={range} basis={basis} timeZone={timeZone} /> : null}
      </div>
    </div>
  );
}
