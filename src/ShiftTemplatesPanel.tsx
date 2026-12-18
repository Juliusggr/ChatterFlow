import { AlertTriangle, Clock, Pencil, Trash2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import { errorMessage } from "./api";
import {
  createShiftTemplate,
  deleteShiftTemplate,
  roleLabel,
  updateShiftTemplate,
  type AgencyEmployee,
} from "./agency";
import { SegmentedTabs } from "./components/ui";
import {
  findEmployeeModelConflicts,
  formatGraceMinutes,
  formatShiftDuration,
  formatShiftGraceSummary,
  formatShiftRangeLabel,
  MAX_GRACE_MINUTES,
  normalizeShiftTime,
  SHIFT_NAMES,
  shiftAssignedEmployees,
  shiftClockAtOffset,
  shiftGroupForRole,
  validateShiftTemplateInput,
  type ShiftName,
  type ShiftRole,
  type ShiftTemplate,
} from "./shifts";
import { invalidateEmployeeReportCache } from "./reports/data";
import { ShiftHours, TeamDialog } from "./TeamEditor";
import type { Model } from "./types";

export type ShiftPanel =
  | { kind: "add" }
  | { kind: "edit"; template: ShiftTemplate }
  | { kind: "delete"; template: ShiftTemplate };

type RoleFilter = "all" | ShiftRole;

function summarizeEmployeeNames(employees: AgencyEmployee[]): string {
  const shown = employees.slice(0, 4).map((employee) => employee.name);
  const rest = employees.length - shown.length;
  return rest > 0 ? `${shown.join(", ")} y ${rest} más` : shown.join(", ");
}

function findShiftUpdateConflict(params: {
  template: ShiftTemplate;
  nextStart: string;
  nextEnd: string;
  affected: AgencyEmployee[];
  employees: AgencyEmployee[];
  models: Model[];
}): string | null {
  const { template, nextStart, nextEnd, affected, employees, models } = params;
  const affectedIds = new Set(affected.map((employee) => employee.id));
  const simulated = employees.map((employee) => {
    if (!affectedIds.has(employee.id)) return employee;
    return {
      ...employee,
      days: employee.days.map((day) => {
        if (!day.enabled) return day;
        if (normalizeShiftTime(day.start) !== template.start || normalizeShiftTime(day.end) !== template.end) {
          return day;
        }
        return { ...day, start: nextStart, end: nextEnd };
      }),
    };
  });

  for (const candidate of simulated) {
    if (!affectedIds.has(candidate.id) || !candidate.is_active) continue;
    const [conflict] = findEmployeeModelConflicts({
      candidateUserId: candidate.id,
      role: candidate.role,
      isActive: candidate.is_active,
      days: candidate.days,
      modelIds: candidate.modelIds,
      employees: simulated,
      models,
    });
    if (conflict) {
      const shift = conflict.shift ? ` (${conflict.shift})` : "";
      return `El nuevo horario genera un conflicto: ${conflict.modelName} quedaría compartida entre ${candidate.name} y ${conflict.assignee}${shift}.`;
    }
  }
  return null;
}

function ShiftTemplateDialog({
  template,
  templates,
  graceSupported,
  employees,
  models,
  onCancel,
  onSaved,
}: {
  template?: ShiftTemplate;
  templates: ShiftTemplate[];
  graceSupported: boolean;
  employees: AgencyEmployee[];
  models: Model[];
  onCancel: () => void;
  onSaved: (notice: string) => void;
}) {
  const editing = template != null;
  const assigned = editing ? shiftAssignedEmployees(template, employees, templates) : [];
  const [role, setRole] = useState<ShiftRole>(template?.role ?? "chatter");
  const [name, setName] = useState<ShiftName>(template?.name ?? "Diurno");
  const [start, setStart] = useState(template?.start ?? "09:00");
  const [end, setEnd] = useState(template?.end ?? "17:00");
  const [graceBeforeRaw, setGraceBeforeRaw] = useState(String(template?.graceBeforeMinutes ?? 0));
  const [graceAfterRaw, setGraceAfterRaw] = useState(String(template?.graceAfterMinutes ?? 0));
  const [updateSchedules, setUpdateSchedules] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const parseMinutes = (raw: string): number => {
    const trimmed = raw.trim();
    if (trimmed === "") return 0;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  };
  const graceBeforeMinutes = role === "chatter" ? 0 : parseMinutes(graceBeforeRaw);
  const graceAfterMinutes = parseMinutes(graceAfterRaw);
  const normStart = normalizeShiftTime(start);
  const normEnd = normalizeShiftTime(end);
  const hoursChanged = editing && (normStart !== template.start || normEnd !== template.end);
  const validPreview = Boolean(normStart && normEnd && normStart !== normEnd);
  const overnight = validPreview && normEnd < normStart;
  const validationError = validateShiftTemplateInput(
    { role, name, start, end, graceBeforeMinutes, graceAfterMinutes },
    templates,
    template?.id,
  );
  const graceChanged = editing && (
    graceBeforeMinutes !== template.graceBeforeMinutes ||
    graceAfterMinutes !== template.graceAfterMinutes
  );
  const hasGracePreview = validPreview &&
    Number.isInteger(graceBeforeMinutes) &&
    Number.isInteger(graceAfterMinutes) &&
    graceBeforeMinutes >= 0 &&
    graceBeforeMinutes <= MAX_GRACE_MINUTES &&
    graceAfterMinutes >= 0 &&
    graceAfterMinutes <= MAX_GRACE_MINUTES &&
    ((role === "dropper" && graceBeforeMinutes > 0) || graceAfterMinutes > 0);
  const effectiveStart = role === "dropper" && graceBeforeMinutes > 0
    ? shiftClockAtOffset(normStart, -graceBeforeMinutes)
    : normStart;
  const effectiveEnd = graceAfterMinutes > 0
    ? shiftClockAtOffset(normEnd, graceAfterMinutes)
    : normEnd;
  const scheduleConflict = !validationError && editing && hoursChanged && updateSchedules && assigned.length > 0
    ? findShiftUpdateConflict({
      template,
      nextStart: normStart,
      nextEnd: normEnd,
      affected: assigned,
      employees,
      models,
    })
    : null;
  const message = validationError || scheduleConflict || error;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (saving || validationError || scheduleConflict) return;
    setSaving(true);
    setError("");
    try {
      if (editing) {
        const updatedSchedules = await updateShiftTemplate({
          id: template.id,
          role,
          name,
          start: normStart,
          end: normEnd,
          updateSchedules: hoursChanged ? updateSchedules : false,
          graceBeforeMinutes,
          graceAfterMinutes,
        });
        invalidateEmployeeReportCache();
        const label = `${name} (${normStart} – ${normEnd})`;
        if (hoursChanged && updateSchedules && updatedSchedules > 0) {
          onSaved(`Turno actualizado a ${label} (${updatedSchedules} ${updatedSchedules === 1 ? "día de horario actualizado" : "días de horario actualizados"}).`);
        } else {
          onSaved(`Turno actualizado: ${label}.`);
        }
      } else {
        await createShiftTemplate({
          role,
          name,
          start: normStart,
          end: normEnd,
          graceBeforeMinutes,
          graceAfterMinutes,
        });
        invalidateEmployeeReportCache();
        onSaved(`Se creó el turno ${name} (${normStart} – ${normEnd}) para ${shiftGroupForRole(role)}.`);
      }
    } catch (caught) {
      setError(errorMessage(caught));
      setSaving(false);
    }
  }

  return (
    <TeamDialog title={editing ? "Editar turno" : "Nuevo turno"} busy={saving} onCancel={onCancel}>
      <form onSubmit={submit} onChange={() => setError("")} className="flex min-h-0 flex-col">
        <div className="min-h-0 overflow-y-auto">
          <fieldset disabled={saving} className="grid gap-4 px-5 py-4 text-xs font-medium text-[var(--text-secondary)]">
            <label className="grid gap-1">
              Rol
              <select
                className="cf-input"
                value={role}
                disabled={editing && assigned.length > 0}
                onChange={(e) => {
                  const next = e.target.value as ShiftRole;
                  setRole(next);
                  if (next === "chatter") setGraceBeforeRaw("0");
                }}
              >
                <option value="chatter">Chatter</option>
                <option value="dropper">Dropper</option>
              </select>
              {editing && assigned.length > 0 && (
                <span className="text-[11px] font-normal text-[var(--text-muted)]">
                  No se puede cambiar el rol mientras haya empleados asignados.
                </span>
              )}
            </label>

            <label className="grid gap-1">
              Turno
              <select
                className="cf-input"
                required
                value={name}
                onChange={(e) => setName(e.target.value as ShiftName)}
              >
                {SHIFT_NAMES.map((item) => (
                  <option key={item} value={item}>{item}</option>
                ))}
              </select>
            </label>

            <div className="grid grid-cols-2 gap-3">
              <label className="grid gap-1">
                Hora de inicio
                <input
                  type="time"
                  className="cf-input tabular-nums"
                  required
                  value={start}
                  onChange={(e) => setStart(e.target.value)}
                />
              </label>
              <label className="grid gap-1">
                Hora de fin
                <input
                  type="time"
                  className="cf-input tabular-nums"
                  required
                  value={end}
                  onChange={(e) => setEnd(e.target.value)}
                />
              </label>
            </div>

            <div className="grid gap-2">
              <div className={role === "dropper" ? "grid grid-cols-2 gap-3" : "grid gap-1"}>
                {role === "dropper" && (
                  <label className="grid gap-1">
                    Gracia antes (min)
                    <input
                      type="number"
                      className="cf-input tabular-nums"
                      min={0}
                      max={MAX_GRACE_MINUTES}
                      step={1}
                      value={graceBeforeRaw}
                      disabled={!graceSupported}
                      onChange={(e) => setGraceBeforeRaw(e.target.value)}
                    />
                  </label>
                )}
                <label className="grid gap-1">
                  {role === "dropper" ? "Gracia después (min)" : "Período de gracia después (min)"}
                  <input
                    type="number"
                    className="cf-input tabular-nums"
                    min={0}
                    max={MAX_GRACE_MINUTES}
                    step={1}
                    value={graceAfterRaw}
                    disabled={!graceSupported}
                    onChange={(e) => setGraceAfterRaw(e.target.value)}
                  />
                </label>
              </div>
              <span className="text-[11px] font-normal text-[var(--text-muted)]">
                {!graceSupported
                  ? "Ejecuta la migración 20261218223500_shift_template_grace_periods.sql para guardar períodos de gracia."
                  : role === "dropper"
                    ? "Define cuántos minutos antes y después del turno siguen contando los suscriptores (0 a 720 min)."
                    : "Define cuántos minutos después del turno siguen contando las ventas (solo después, 0 a 720 min)."}
              </span>
            </div>

            {validPreview && (
              <div className="grid gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-2 text-[var(--text-primary)]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="grid gap-0.5">
                    <span className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="font-semibold">{name}</span>
                      <ShiftHours start={normStart} end={normEnd} />
                    </span>
                    <span className="text-[11px] font-normal text-[var(--text-secondary)]">
                      {formatShiftRangeLabel(normStart, normEnd)}
                      {overnight ? " · Termina al día siguiente" : ""}
                    </span>
                  </div>
                  <span className="cf-badge cf-badge-neutral tabular-nums">
                    {formatShiftDuration(normStart, normEnd)}
                  </span>
                </div>
                {hasGracePreview && (
                  <p className="border-t border-[var(--border-subtle)] pt-1.5 text-[11px] font-normal text-[var(--text-secondary)] tabular-nums">
                    {role === "dropper" ? "Suscriptores" : "Ventas"}: {effectiveStart} – {effectiveEnd}
                    {" "}({[
                      role === "dropper" && graceBeforeMinutes > 0 ? `${formatGraceMinutes(graceBeforeMinutes)} antes` : null,
                      graceAfterMinutes > 0 ? `${formatGraceMinutes(graceAfterMinutes)} después` : null,
                    ].filter(Boolean).join(" · ")})
                  </p>
                )}
              </div>
            )}
            {graceChanged && !hoursChanged && graceSupported && (
              <p className="text-[11px] font-normal text-[var(--text-muted)]">
                El nuevo período de gracia se aplicará automáticamente a los turnos de este horario.
              </p>
            )}

            {editing && hoursChanged && assigned.length > 0 && (
              <div className="grid gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-3 text-xs text-[var(--text-primary)]">
                <label className="flex cursor-pointer items-start gap-2 font-medium">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={updateSchedules}
                    onChange={(e) => setUpdateSchedules(e.target.checked)}
                  />
                  <span>
                    Actualizar el horario de {assigned.length} {assigned.length === 1 ? "empleado" : "empleados"} que usan este turno
                  </span>
                </label>
                <p className="font-normal text-[var(--text-secondary)]">
                  Afectados: {summarizeEmployeeNames(assigned)}.
                </p>
                {!updateSchedules && (
                  <p className="font-normal text-[var(--text-muted)]">
                    Sus horarios actuales se mantendrán marcados como “Anterior” hasta que los actualices manualmente.
                  </p>
                )}
              </div>
            )}
          </fieldset>
        </div>

        <footer className="team-footer">
          <span role="alert" className="min-w-36 flex-1 text-xs text-[var(--status-danger)]">{message}</span>
          <button type="button" className="cf-btn-secondary" disabled={saving} onClick={onCancel}>Cancelar</button>
          <button type="submit" className="cf-btn-primary" disabled={saving || !!validationError || !!scheduleConflict}>
            {saving ? "Guardando…" : editing ? "Guardar cambios" : "Crear turno"}
          </button>
        </footer>
      </form>
    </TeamDialog>
  );
}

export function ShiftTemplatesPanel({
  templates,
  persisted,
  graceSupported,
  employees,
  models,
  loading,
  panel,
  onOpenPanel,
  onSaved,
}: {
  templates: ShiftTemplate[];
  persisted: boolean;
  graceSupported: boolean;
  employees: AgencyEmployee[];
  models: Model[];
  loading: boolean;
  panel: ShiftPanel | null;
  onOpenPanel: (next: ShiftPanel | null) => void;
  onSaved: (notice: string) => void;
}) {
  const [roleFilter, setRoleFilter] = useState<RoleFilter>("all");
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");

  const chatterCount = templates.filter((item) => item.role === "chatter").length;
  const dropperCount = templates.filter((item) => item.role === "dropper").length;
  const visible = roleFilter === "all" ? templates : templates.filter((item) => item.role === roleFilter);

  const deleteTarget = panel?.kind === "delete" ? panel.template : null;
  const deleteAssigned = deleteTarget ? shiftAssignedEmployees(deleteTarget, employees, templates) : [];
  const deleteRoleRemaining = deleteTarget
    ? templates.filter((item) => item.role === deleteTarget.role).length
    : 0;
  const deleteBlockedReason = !deleteTarget
    ? null
    : deleteRoleRemaining <= 1
      ? `Debe existir al menos un turno para ${shiftGroupForRole(deleteTarget.role)}. Crea otro turno antes de eliminar este.`
      : deleteAssigned.length > 0
        ? `No se puede eliminar porque está asignado a ${deleteAssigned.length} ${deleteAssigned.length === 1 ? "empleado" : "empleados"} (${summarizeEmployeeNames(deleteAssigned)}). Reasigna sus horarios primero.`
        : null;

  async function confirmDelete(event: FormEvent) {
    event.preventDefault();
    if (!deleteTarget || deleteBlockedReason || deleting) return;
    setDeleting(true);
    setDeleteError("");
    try {
      await deleteShiftTemplate(deleteTarget.id);
      invalidateEmployeeReportCache();
      onSaved(`Se eliminó el turno ${deleteTarget.name} (${deleteTarget.start} – ${deleteTarget.end}) de ${shiftGroupForRole(deleteTarget.role)}.`);
    } catch (caught) {
      setDeleteError(errorMessage(caught));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <>
      {!persisted ? (
        <div role="status" className="team-migration-banner">
          <AlertTriangle size={16} className="shrink-0" />
          <p>
            Mostrando los turnos predeterminados. Para crear, editar o eliminar turnos, ejecuta la migración{" "}
            <code className="font-mono text-xs">supabase/migrations/20261218222500_shift_templates.sql</code> en Supabase.
          </p>
        </div>
      ) : !graceSupported && (
        <div role="status" className="team-migration-banner">
          <AlertTriangle size={16} className="shrink-0" />
          <p>
            Para guardar períodos de gracia personalizados, ejecuta la migración{" "}
            <code className="font-mono text-xs">supabase/migrations/20261218223500_shift_template_grace_periods.sql</code> en Supabase.
          </p>
        </div>
      )}

      <div className="cf-card">
        <div className="team-toolbar justify-between">
          <div className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
            <Clock size={15} aria-hidden="true" />
            <span>Turnos disponibles para asignar en el horario semanal de empleados.</span>
          </div>
          <SegmentedTabs<RoleFilter>
            value={roleFilter}
            onChange={setRoleFilter}
            label="Filtrar turnos por rol"
            options={[
              { id: "all", label: `Todos (${templates.length})` },
              { id: "chatter", label: `Chatters (${chatterCount})` },
              { id: "dropper", label: `Droppers (${dropperCount})` },
            ]}
          />
        </div>

        <table className="team-table team-shifts-table" aria-busy={loading}>
          <caption className="sr-only">Turnos configurados</caption>
          <thead>
            <tr>
              {["Turno", "Rol", "Duración", "Gracia", "Asignados", "Acciones"].map((title) => (
                <th key={title} scope="col" className="cf-th">{title}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visible.length === 0 && (
              <tr>
                <td colSpan={6} className="py-10 text-center text-[var(--text-secondary)]">
                  {loading ? "Cargando turnos…" : "No hay turnos configurados para este rol."}
                </td>
              </tr>
            )}
            {visible.map((template) => {
              const assigned = shiftAssignedEmployees(template, employees, templates);
              const assignedTitle = assigned.length ? summarizeEmployeeNames(assigned) : undefined;
              const overnight = template.end < template.start;
              const editLabel = `Editar turno ${template.name} ${template.start} – ${template.end} (${roleLabel(template.role)})`;
              const deleteLabel = `Eliminar turno ${template.name} ${template.start} – ${template.end} (${roleLabel(template.role)})`;
              return (
                <tr key={template.id} className="team-shift-row cf-row">
                  <th scope="row" className="team-shift-name">
                    <div className="font-semibold">{template.name}</div>
                    <div className="flex flex-wrap items-center gap-1.5 text-xs font-normal text-[var(--text-secondary)]">
                      <ShiftHours start={template.start} end={template.end} />
                      <span>· {template.label}</span>
                    </div>
                  </th>
                  <td className="team-role">
                    <span className="cf-badge cf-badge-neutral" data-role={template.role}>
                      {roleLabel(template.role)}
                    </span>
                  </td>
                  <td className="team-shift-duration tabular-nums">
                    <div>{formatShiftDuration(template.start, template.end)}</div>
                    {overnight && (
                      <div className="text-xs text-[var(--text-secondary)]">Cruza medianoche</div>
                    )}
                  </td>
                  <td className="team-shift-grace tabular-nums">
                    {template.graceBeforeMinutes === 0 && template.graceAfterMinutes === 0 ? (
                      <span className="text-[var(--text-secondary)]">Sin gracia</span>
                    ) : (
                      <>
                        <div>{formatShiftGraceSummary(template.role, template.graceBeforeMinutes, template.graceAfterMinutes)}</div>
                        <div className="text-xs text-[var(--text-secondary)]">
                          {template.role === "dropper" ? "Suscriptores" : "Ventas"}
                        </div>
                      </>
                    )}
                  </td>
                  <td className="team-shift-assigned" title={assignedTitle}>
                    {assigned.length === 0 ? (
                      <span className="text-[var(--text-secondary)]">Sin asignar</span>
                    ) : (
                      <span className="tabular-nums">
                        {assigned.length} {assigned.length === 1 ? "empleado" : "empleados"}
                      </span>
                    )}
                  </td>
                  <td className="team-actions">
                    <div className="flex justify-end">
                      <button
                        type="button"
                        disabled={loading || !persisted}
                        title={editLabel}
                        aria-label={editLabel}
                        className="team-icon cf-btn-ghost"
                        onClick={() => { setDeleteError(""); onOpenPanel({ kind: "edit", template }); }}
                      >
                        <Pencil size={16} />
                      </button>
                      <button
                        type="button"
                        disabled={loading || !persisted}
                        title={deleteLabel}
                        aria-label={deleteLabel}
                        className="team-icon cf-btn-danger"
                        onClick={() => { setDeleteError(""); onOpenPanel({ kind: "delete", template }); }}
                      >
                        <Trash2 size={16} />
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {panel && (panel.kind === "add" || panel.kind === "edit") && (
        <ShiftTemplateDialog
          key={panel.kind === "edit" ? panel.template.id : "add"}
          template={panel.kind === "edit" ? panel.template : undefined}
          templates={templates}
          graceSupported={graceSupported}
          employees={employees}
          models={models}
          onCancel={() => onOpenPanel(null)}
          onSaved={onSaved}
        />
      )}

      {deleteTarget && (
        <TeamDialog
          title="Eliminar turno"
          busy={deleting}
          onCancel={() => { setDeleteError(""); onOpenPanel(null); }}
        >
          <form onSubmit={confirmDelete} className="overflow-y-auto">
            <div className="grid gap-3 px-5 py-4">
              <div className="flex flex-wrap items-center gap-2">
                <strong>{deleteTarget.name}</strong>
                <ShiftHours start={deleteTarget.start} end={deleteTarget.end} />
                <span className="cf-badge cf-badge-neutral" data-role={deleteTarget.role}>
                  {roleLabel(deleteTarget.role)}
                </span>
              </div>
              <p className={deleteBlockedReason ? "text-sm text-[var(--status-danger)]" : "text-sm"}>
                {deleteBlockedReason ?? "Se eliminará este turno de los horarios disponibles en Equipos y Roles."}
              </p>
              {deleteError && <p role="alert" className="text-sm text-[var(--status-danger)]">{deleteError}</p>}
            </div>
            <footer className="team-footer">
              <button
                type="button"
                className="cf-btn-secondary"
                disabled={deleting}
                onClick={() => { setDeleteError(""); onOpenPanel(null); }}
              >
                Cancelar
              </button>
              <button
                type="submit"
                className="cf-btn-danger-confirm"
                disabled={deleting || !!deleteBlockedReason}
              >
                {deleting ? "Eliminando…" : "Eliminar"}
              </button>
            </footer>
          </form>
        </TeamDialog>
      )}
    </>
  );
}
