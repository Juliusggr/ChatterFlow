import { Check, X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { errorMessage } from "./api";
import { EmployeeSetupError, roleLabel, saveEmployee, type AgencyEmployee, type AgencyRole } from "./agency";
import {
  findEmployeeModelConflicts,
  groupSchedule,
  normalizeShiftTime,
  requiresSchedule,
  scheduleError,
  shiftsForRole,
  type ShiftPreset,
  type ShiftTemplate,
} from "./shifts";
import { blankSchedule, modelLabel, WEEKDAYS, type Model, type ScheduleDay } from "./types";

export const TEAM_ROLES: AgencyRole[] = ["owner", "admin", "chatter", "dropper"];

export function TeamDialog({ title, busy, onCancel, children, wide = false }: {
  title: string;
  busy: boolean;
  onCancel: () => void;
  children: ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  return (
    <dialog
      ref={ref}
      aria-labelledby="team-dialog-title"
      className={`team-dialog cf-card ${wide ? "w-[48rem]" : "w-[26rem]"}`}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onCancel();
      }}
    >
      <header className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3">
        <h2 id="team-dialog-title" className="text-lg font-semibold">{title}</h2>
        <button type="button" className="cf-btn-ghost team-icon" aria-label="Cerrar" disabled={busy} onClick={onCancel}>
          <X size={18} />
        </button>
      </header>
      {children}
    </dialog>
  );
}

export function ShiftHours({ start, end }: { start: string; end: string }) {
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap font-medium tabular-nums">
      {start} – {end}
      {end < start && (
        <sup className="text-[10px] text-[var(--text-secondary)]" title="Termina al día siguiente" aria-label="del día siguiente">+1</sup>
      )}
    </span>
  );
}

function dedupeShiftRows(shifts: ShiftPreset[]) {
  const byHours = new Map<string, { start: string; end: string; names: string[] }>();
  for (const shift of shifts) {
    const start = normalizeShiftTime(shift.start) || shift.start.slice(0, 5);
    const end = normalizeShiftTime(shift.end) || shift.end.slice(0, 5);
    const key = `${start}-${end}`;
    const entry = byHours.get(key) ?? { start, end, names: [] };
    const cleanName = (shift.name ?? "").trim();
    if (cleanName && !entry.names.includes(cleanName)) entry.names.push(cleanName);
    byHours.set(key, entry);
  }
  return Array.from(byHours.values(), ({ start, end, names }) => ({
    start,
    end,
    name: names.join(" / "),
  }));
}

function WeekPicker({ role, days, shiftTemplates, onChange }: {
  role: AgencyRole;
  days: ScheduleDay[];
  shiftTemplates?: ShiftTemplate[];
  onChange: (days: ScheduleDay[]) => void;
}) {
  const shifts = dedupeShiftRows(shiftsForRole(role, shiftTemplates) ?? []);
  const previous = groupSchedule(days)
    .filter(({ start, end }) => {
      const s = normalizeShiftTime(start) || start.slice(0, 5);
      const e = normalizeShiftTime(end) || end.slice(0, 5);
      return !shifts.some((shift) => shift.start === s && shift.end === e);
    })
    .map(({ start, end }) => ({ start: normalizeShiftTime(start) || start.slice(0, 5), end: normalizeShiftTime(end) || end.slice(0, 5), name: "" }));
  const required = requiresSchedule(role);
  const count = days.filter((day) => day.enabled).length;
  return (
    <fieldset>
      <legend className="mb-2 w-full">
        <span className="flex flex-wrap items-baseline justify-between gap-1">
          <span className="font-semibold">Horario semanal {required ? "(obligatorio)" : "(opcional)"}</span>
          <span className="text-xs text-[var(--text-secondary)]">{count} de 7 días</span>
        </span>
      </legend>
      <div className="team-week">
        <span className="text-left">Turno</span>
        {WEEKDAYS.map(({ day, label }) => <span key={day}>{label.slice(0, 3)}</span>)}
        {[...shifts, ...previous].map(({ start, end, name }, row) => (
          <div className="contents" key={`${start}-${end}`}>
            <div className="text-left text-[var(--text-primary)]">
              {row >= shifts.length ? (
                <>
                  <ShiftHours start={start} end={end} />
                  <span className="block text-xs text-[var(--text-secondary)]">Anterior</span>
                </>
              ) : (
                <>
                  {name && <span className="block font-semibold">{name}</span>}
                  <span className="block text-xs text-[var(--text-secondary)]">
                    <ShiftHours start={start} end={end} />
                  </span>
                </>
              )}
            </div>
            {days.map((day, index) => {
              const checked = day.enabled && (normalizeShiftTime(day.start) || day.start) === start && (normalizeShiftTime(day.end) || day.end) === end;
              const label = WEEKDAYS[index].label;
              const ariaShift = name ? `${name} ${start} – ${end}` : `${start} – ${end}`;
              return (
                <button
                  type="button"
                  key={day.day}
                  aria-pressed={checked}
                  aria-label={`${label} ${ariaShift}`}
                  disabled={!checked && row >= shifts.length}
                  onClick={() => onChange(days.map((item) => item.day !== day.day ? item : {
                    day: day.day,
                    enabled: !checked,
                    start: checked ? "" : start,
                    end: checked ? "" : end,
                  }))}
                >
                  {checked && <Check size={16} strokeWidth={2.5} />}
                </button>
              );
            })}
          </div>
        ))}
      </div>
      <p className="mt-1.5 text-xs text-[var(--text-secondary)]">
        Marca un turno por día. Vuelve a pulsarlo para dejar el día libre. +1 indica que termina al día siguiente.
      </p>
    </fieldset>
  );
}

export function TeamEditor({ employee, employees, models, shiftTemplates, isOwner, onCancel, onSaved }: {
  employee?: AgencyEmployee;
  employees: AgencyEmployee[];
  models: Model[];
  shiftTemplates?: ShiftTemplate[];
  isOwner: boolean;
  onCancel: () => void;
  onSaved: (notice: string) => void;
}) {
  const [username, setUsername] = useState(employee?.username ?? "");
  const [password, setPassword] = useState("");
  const [name, setName] = useState(employee?.name ?? "");
  const [role, setRole] = useState<AgencyRole | "">(employee?.role ?? "");
  const [days, setDays] = useState(employee?.days ?? blankSchedule());
  const [modelIds, setModelIds] = useState(employee?.modelIds ?? []);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [createdId, setCreatedId] = useState<string>();
  const employeeId = employee?.id ?? createdId;
  const editing = employeeId != null;
  const isActive = employee?.is_active ?? true;
  const assignable = requiresSchedule(role);
  const problem = scheduleError(role, days, shiftTemplates);
  const conflicts = findEmployeeModelConflicts({
    candidateUserId: employeeId,
    role,
    isActive,
    days,
    modelIds: [...modelIds, ...models.map((model) => model.id)],
    employees,
    models,
  });
  const conflict = conflicts.find((item) => modelIds.includes(item.modelId));
  const unavailable = conflict && `${conflict.modelName} ya está asignada a ${conflict.assignee}${conflict.shift ? ` (${conflict.shift})` : ""}.`;
  const message = problem || unavailable || error;

  function changeRole(next: AgencyRole | "") {
    setRole(next);
    const presets = shiftsForRole(next, shiftTemplates);
    if (!presets) return;
    setDays(days.map((day) => {
      const s = normalizeShiftTime(day.start) || day.start;
      const e = normalizeShiftTime(day.end) || day.end;
      return presets.some((shift) => shift.start === s && shift.end === e)
        ? day
        : { ...day, enabled: false, start: "", end: "" };
    }));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (saving || !role || problem || conflict) return;
    if (!editing && !/^[a-z0-9_]{3,32}$/.test(username.trim().toLowerCase())) {
      setError("El usuario debe tener de 3 a 32 letras, números o guiones bajos.");
      return;
    }
    if ((!editing || password.trim()) && password.trim().length < 6) {
      setError("La contraseña debe tener al menos 6 caracteres.");
      return;
    }
    if (!name.trim()) {
      setError("El nombre es obligatorio.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      await saveEmployee({
        id: employeeId, username, password, fullName: name, role, isActive, days, modelIds, shiftTemplates,
      });
      onSaved(!employee ? `Se agregó a ${name}.` : password.trim()
        ? `Cambios y nueva contraseña guardados para ${name}.`
        : `Cambios guardados para ${name}.`);
    } catch (caught) {
      if (caught instanceof EmployeeSetupError) {
        setCreatedId(caught.employeeId);
        setUsername(username.trim().toLowerCase());
        setPassword("");
        setError(`${caught.message} ${errorMessage(caught.cause)}`);
      } else {
        setError(errorMessage(caught));
      }
      setSaving(false);
    }
  }

  return (
    <TeamDialog title={editing ? "Editar empleado" : "Agregar empleado"} busy={saving} onCancel={onCancel} wide>
      <form onSubmit={submit} onChange={() => setError("")} className="flex min-h-0 flex-col">
        <div className="min-h-0 overflow-y-auto">
          <fieldset disabled={saving} className="flex min-w-0 flex-col gap-5 px-5 py-4">
            <div className="grid gap-3 text-xs font-medium text-[var(--text-secondary)] sm:grid-cols-2">
              <label className="grid gap-1">
                Nombre
                <input className="cf-input" required value={name} autoComplete="name" onChange={(e) => setName(e.target.value)} />
              </label>
              <label className="grid gap-1">
                Rol
                <select className="cf-input" required value={role} onChange={(e) => changeRole(e.target.value as AgencyRole | "")}>
                  <option value="">Selecciona un rol</option>
                  {TEAM_ROLES.map((item) => <option key={item} value={item}>{roleLabel(item)}</option>)}
                </select>
              </label>
              <label className="grid gap-1">
                Usuario
                <input className="cf-input" required readOnly={editing} value={username} autoComplete="off" onChange={(e) => setUsername(e.target.value)} />
              </label>
              {(!editing || isOwner) && (
                <label className="grid gap-1">
                  {editing ? "Nueva contraseña (opcional)" : "Contraseña"}
                  <input
                    type="password" className="cf-input" required={!editing} value={password} autoComplete="new-password"
                    placeholder={editing ? "Dejar en blanco para no cambiar" : "Mínimo 6 caracteres"}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                </label>
              )}
            </div>
            {role && <WeekPicker role={role} days={days} shiftTemplates={shiftTemplates} onChange={(next) => { setDays(next); setError(""); }} />}
            {assignable && (
              <fieldset>
                <legend className="mb-2 font-semibold">Modelos asignadas ({modelIds.length})</legend>
                <p className="mb-2 text-xs text-[var(--text-secondary)]">
                  Una modelo puede compartirse con otro empleado del mismo rol si sus horarios no se solapan.
                </p>
                <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-2">
                  {!models.length && <p className="text-[var(--text-secondary)]">Todavía no hay modelos sincronizadas.</p>}
                  {models.map((model) => {
                    const checked = modelIds.includes(model.id);
                    const clash = conflicts.find((item) => item.modelId === model.id);
                    return (
                      <label className="team-option" key={model.id}>
                        <input type="checkbox" checked={checked} disabled={!!clash && !checked}
                          onChange={() => setModelIds(checked ? modelIds.filter((id) => id !== model.id) : [...modelIds, model.id])}
                        />
                        <span className="min-w-0 wrap-anywhere">
                          {modelLabel(model)}
                          {clash && (
                            <span className="block text-xs">
                              Turno ocupado por {clash.assignee}{clash.shift ? ` · ${clash.shift}` : ""}
                            </span>
                          )}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </fieldset>
            )}
          </fieldset>
        </div>
        <footer className="team-footer">
          <span role="alert" className="min-w-36 flex-1 text-xs text-[var(--status-danger)]">{message}</span>
          <button type="button" disabled={saving} className="cf-btn-secondary" onClick={onCancel}>Cancelar</button>
          <button type="submit" disabled={saving || !!problem || !!conflict} className="cf-btn-primary">
            {saving ? "Guardando…" : editing ? "Guardar cambios" : "Agregar empleado"}
          </button>
        </footer>
      </form>
    </TeamDialog>
  );
}
