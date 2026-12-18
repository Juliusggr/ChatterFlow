import { CalendarClock, KeyRound, Pencil, Plus, Search, Trash2, UserCheck, UserPlus, UserRoundMinus } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { errorMessage } from "./api";
import {
  changeEmployeePassword,
  deactivateEmployee,
  deleteEmployee,
  listEmployees,
  listShiftTemplates,
  roleLabel,
  setEmployeeActive,
  subscribeShiftTemplates,
  type AgencyEmployee,
  type AgencyRole,
} from "./agency";
import { SegmentedTabs } from "./components/ui";
import {
  defaultShiftTemplates,
  findEmployeeModelConflicts,
  groupSchedule,
  normalizeShiftTime,
  requiresSchedule,
  scheduleError,
  type ShiftTemplate,
} from "./shifts";
import { ShiftTemplatesPanel, type ShiftPanel } from "./ShiftTemplatesPanel";
import { ShiftHours, TEAM_ROLES, TeamDialog, TeamEditor } from "./TeamEditor";
import { avatarColor, initials, modelLabel, type Model } from "./types";
import "./teams.css";

type TeamTab = "employees" | "shifts";
type StatusFilter = "all" | "active" | "inactive";
type Action = "password" | "deactivate" | "reactivate" | "delete";
type Panel = { kind: "add" } | { kind: "edit" | Action; employee: AgencyEmployee };

const ACTIONS = {
  password: { label: "Cambiar contraseña", icon: KeyRound },
  deactivate: { label: "Desactivar", icon: UserRoundMinus },
  reactivate: { label: "Reactivar", icon: UserCheck },
  delete: { label: "Eliminar", icon: Trash2 },
  edit: { label: "Editar", icon: Pencil },
};

function Schedule({ employee, shiftTemplates }: { employee: AgencyEmployee; shiftTemplates: ShiftTemplate[] }) {
  const groups = groupSchedule(employee.days);
  if (!groups.length) {
    return (
      <span className={`inline-flex items-center gap-1.5 ${requiresSchedule(employee.role) ? "team-warning" : "text-[var(--text-secondary)]"}`}>
        <CalendarClock size={15} /> Sin horario
      </span>
    );
  }
  return (
    <div className="team-hours">
      {groups.map(({ start, end, label }) => {
        const s = normalizeShiftTime(start) || start;
        const e = normalizeShiftTime(end) || end;
        const matched = shiftTemplates.find(
          (item) => (item.role === employee.role || !requiresSchedule(employee.role)) && item.start === s && item.end === e,
        );
        return (
          <div className="contents" key={`${start}-${end}`}>
            <span className="text-[var(--text-secondary)]">{label}</span>
            <span className="inline-flex flex-wrap items-center gap-x-1.5">
              {matched && <span className="text-xs font-medium text-[var(--text-secondary)]">{matched.name}</span>}
              <ShiftHours start={start} end={end} />
            </span>
          </div>
        );
      })}
    </div>
  );
}

function ModelTag({ model }: { model: Model }) {
  const [failed, setFailed] = useState(false);
  const name = modelLabel(model);
  return (
    <span className="team-model" title={model.username}>
      <span className="grid size-5 shrink-0 place-items-center overflow-hidden rounded-full text-[10px] font-semibold text-white"
        style={{ background: avatarColor(model.id) }}>
        {model.avatar_url && !failed
          ? <img src={model.avatar_url} className="size-full object-cover" alt="" loading="lazy" onError={() => setFailed(true)} />
          : initials(name)}
      </span>
      <span className="wrap-anywhere">{name}</span>
    </span>
  );
}

function searchable(value: string) {
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

export function TeamsView({
  models, currentUserId, currentUserRole = "owner",
}: {
  models: Model[];
  currentUserId?: string;
  currentUserRole?: AgencyRole;
}) {
  const [tab, setTab] = useState<TeamTab>("employees");
  const [employees, setEmployees] = useState<AgencyEmployee[]>([]);
  const [shiftTemplates, setShiftTemplates] = useState<ShiftTemplate[]>(() => defaultShiftTemplates());
  const [shiftsPersisted, setShiftsPersisted] = useState(true);
  const [shiftsGraceSupported, setShiftsGraceSupported] = useState(true);
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState<StatusFilter>("all");
  const [role, setRole] = useState("");
  const [query, setQuery] = useState("");
  const [panel, setPanel] = useState<Panel | null>(null);
  const [shiftPanel, setShiftPanel] = useState<ShiftPanel | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const isOwner = currentUserRole === "owner";
  const modelById = new Map(models.map((model) => [model.id, model]));

  async function reload(silent = false) {
    if (!silent) setLoading(true);
    try {
      const [all, shiftsResult] = await Promise.all([listEmployees(), listShiftTemplates()]);
      setEmployees(all.sort((a, b) => Number(b.is_active) - Number(a.is_active) || a.name.localeCompare(b.name, "es")));
      setShiftTemplates(shiftsResult.templates);
      setShiftsPersisted(shiftsResult.persisted);
      setShiftsGraceSupported(shiftsResult.graceSupported);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      if (!silent) setLoading(false);
    }
  }

  useEffect(() => {
    void reload();
    return subscribeShiftTemplates(() => {
      void reload(true);
    });
  }, []);

  function open(next: Panel | null) {
    setError("");
    setNotice("");
    setPanel(next);
  }

  function openShift(next: ShiftPanel | null) {
    setError("");
    setNotice("");
    setShiftPanel(next);
  }

  function finish(message: string) {
    open(null);
    setShiftPanel(null);
    setNotice(message);
    void reload();
  }

  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !panel || panel.kind === "add" || panel.kind === "edit") return;
    const { kind, employee } = panel;
    setBusy(true);
    setError("");
    try {
      if (kind === "password") {
        const password = String(new FormData(event.currentTarget).get("password") ?? "");
        await changeEmployeePassword(employee.id, password);
        open(null);
        setNotice(`Contraseña actualizada para ${employee.name}.`);
      } else if (kind === "delete") {
        await deleteEmployee(employee.id);
        finish(`Se eliminó la cuenta de ${employee.name}.`);
      } else if (kind === "deactivate") {
        await deactivateEmployee(employee.id);
        finish(`Se desactivó la cuenta de ${employee.name}.`);
      } else {
        const problem = scheduleError(employee.role, employee.days, shiftTemplates);
        if (problem) throw new Error("Edita el horario semanal antes de reactivar esta cuenta. " + problem);
        const [conflict] = findEmployeeModelConflicts({
          candidateUserId: employee.id, role: employee.role, isActive: true, days: employee.days,
          modelIds: employee.modelIds, employees, models,
        });
        if (conflict) {
          const shift = conflict.shift ? ` (${conflict.shift})` : "";
          throw new Error(`${conflict.modelName} ya está asignada a ${conflict.assignee}${shift}.`);
        }
        await setEmployeeActive(employee.id, true);
        finish(`Se reactivó la cuenta de ${employee.name}.`);
      }
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  const active = employees.filter((employee) => employee.is_active).length;
  const term = searchable(query.trim());
  const visible = employees.filter((employee) => {
    if (status === "active" && !employee.is_active) return false;
    if (status === "inactive" && employee.is_active) return false;
    if (role && role !== employee.role) return false;
    if (!term || searchable(`${employee.name} @${employee.username}`).includes(term)) return true;
    return employee.modelIds.some((id) => {
      const model = modelById.get(id);
      return model && searchable(`${modelLabel(model)} @${model.username}`).includes(term);
    });
  });

  return (
    <section className="team-view">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-xl font-semibold tracking-tight">Equipos y Roles</h1>
          <SegmentedTabs<TeamTab>
            value={tab}
            onChange={(next) => { setError(""); setNotice(""); setPanel(null); setShiftPanel(null); setTab(next); }}
            label="Secciones de Equipos y Roles"
            options={[
              { id: "employees", label: `Empleados (${employees.length})` },
              { id: "shifts", label: `Turnos (${shiftTemplates.length})` },
            ]}
          />
        </div>
        {tab === "employees" ? (
          <button type="button" className="cf-btn-primary" disabled={loading} onClick={() => open({ kind: "add" })}>
            <UserPlus size={16} /> Agregar empleado
          </button>
        ) : (
          <button
            type="button"
            className="cf-btn-primary"
            disabled={loading || !shiftsPersisted}
            title={!shiftsPersisted ? "Aplica la migración shift_templates en Supabase para gestionar turnos" : undefined}
            onClick={() => openShift({ kind: "add" })}
          >
            <Plus size={16} /> Nuevo turno
          </button>
        )}
      </header>
      {notice && <p role="status" className="text-sm text-[var(--text-secondary)]">{notice}</p>}
      {!panel && !shiftPanel && error && (
        <div role="alert" className="flex items-center gap-2 text-[var(--status-danger)]">
          {error}
          <button type="button" className="cf-btn-secondary" onClick={() => { setError(""); void reload(); }}>Reintentar</button>
        </div>
      )}
      {tab === "shifts" ? (
        <ShiftTemplatesPanel
          templates={shiftTemplates}
          persisted={shiftsPersisted}
          graceSupported={shiftsGraceSupported}
          employees={employees}
          models={models}
          loading={loading}
          panel={shiftPanel}
          onOpenPanel={openShift}
          onSaved={finish}
        />
      ) : (
      <div className="cf-card">
        <div className="team-toolbar">
          <label className="relative min-w-40 flex-1">
            <Search size={16} aria-hidden="true" className="absolute top-1/2 left-3 -translate-y-1/2 text-[var(--text-secondary)]" />
            <input type="search" value={query} className="cf-input" placeholder="Buscar empleado o modelo"
              aria-label="Buscar empleado o modelo" onChange={(e) => setQuery(e.target.value)} />
          </label>
          <select className="cf-select" aria-label="Filtrar por rol" value={role} onChange={(e) => setRole(e.target.value)}>
            <option value="">Todos los roles</option>
            {TEAM_ROLES.map((item) => <option key={item} value={item}>{roleLabel(item)}</option>)}
          </select>
          <SegmentedTabs<StatusFilter> value={status} onChange={setStatus} label="Filtrar empleados por estado" options={[
            { id: "all", label: `Todos (${employees.length})` },
            { id: "active", label: `Activos (${active})` },
            { id: "inactive", label: `Desactivados (${employees.length - active})` },
          ]} />
        </div>
        <table className="team-table" aria-busy={loading}>
          <caption className="sr-only">Empleados registrados</caption>
          <thead>
            <tr>
              {["Empleado", "Rol", "Horario semanal", "Modelos asignadas", "Estado", "Acciones"].map((title) => (
                <th key={title} scope="col" className="cf-th">{title}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visible.length === 0 && (
              <tr>
                <td colSpan={6} className="py-10 text-center text-[var(--text-secondary)]">
                  {loading ? "Cargando equipo…" : error ? "No se pudo cargar el equipo." :
                    employees.length ? "No hay empleados que coincidan con los filtros." : "No hay empleados registrados."}
                </td>
              </tr>
            )}
            {visible.map((employee) => {
              const self = currentUserId === employee.id;
              const actions: Array<keyof typeof ACTIONS> = [];
              if (isOwner || employee.role !== "owner") {
                actions.push("edit");
                if (isOwner) actions.push("password");
                if (!self) actions.push(employee.is_active ? "deactivate" : "reactivate");
                if (!self && isOwner) actions.push("delete");
              }
              return (
                <tr key={employee.id} className="team-row cf-row">
                  <th scope="row" className="team-name">
                    <div className="font-semibold">{employee.name}</div>
                    <div className="text-xs font-normal text-[var(--text-secondary)]">@{employee.username}</div>
                  </th>
                  <td className="team-role">
                    <span className="cf-badge cf-badge-neutral" data-role={employee.role}>{roleLabel(employee.role)}</span>
                  </td>
                  <td className="team-schedule"><Schedule employee={employee} shiftTemplates={shiftTemplates} /></td>
                  <td className="team-assignments">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {employee.modelIds.length ? employee.modelIds.map((id) => {
                        const model = modelById.get(id);
                        return model ? <ModelTag key={id} model={model} /> :
                          <span key={id} className="text-xs text-[var(--text-secondary)]">Modelo no disponible</span>;
                      }) : <span className="text-[var(--text-secondary)]">{requiresSchedule(employee.role) ? "Sin asignar" : "—"}</span>}
                    </div>
                  </td>
                  <td className="team-status">
                    {!employee.is_active ? <span className="text-[var(--status-danger)]">Desactivado</span> :
                      employee.is_clocked_in ? <span className="cf-badge cf-badge-live">En turno</span> :
                      <span className="text-[var(--text-secondary)]">Fuera</span>}
                  </td>
                  <td className="team-actions">
                    <div className="flex justify-end">
                      {actions.map((kind) => {
                        const { label, icon: Icon } = ACTIONS[kind];
                        const title = `${label} · ${employee.name}`;
                        return (
                          <button key={kind} type="button" disabled={loading} title={title} aria-label={title}
                            className={`team-icon ${kind === "delete" ? "cf-btn-danger" : "cf-btn-ghost"}`}
                            onClick={() => open({ kind, employee })}>
                            <Icon size={16} />
                          </button>
                        );
                      })}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      )}
      {panel && (panel.kind === "add" || panel.kind === "edit" ? (
        <TeamEditor employee={panel.kind === "edit" ? panel.employee : undefined} employees={employees}
          models={models} shiftTemplates={shiftTemplates} isOwner={isOwner} onCancel={() => {
            open(null);
            if (panel.kind === "add") void reload();
          }} onSaved={finish} />
      ) : (
        <TeamDialog title={ACTIONS[panel.kind].label} busy={busy} onCancel={() => open(null)}>
          <form onSubmit={confirm} className="overflow-y-auto">
            <div className="grid gap-3 px-5 py-4">
              <p className="wrap-anywhere"><strong>{panel.employee.name}</strong> · @{panel.employee.username}</p>
              {panel.kind === "password" ? (
                <label className="grid gap-1">Nueva contraseña
                  <input className="cf-input" type="password" name="password" required minLength={6}
                    placeholder="Mínimo 6 caracteres" autoComplete="new-password" disabled={busy} />
                </label>
              ) : panel.kind === "delete" ? <p>Se eliminará la cuenta de forma permanente.</p> :
                <p>{panel.kind === "deactivate" ? "Esta persona perderá el acceso a la aplicación." : "Esta persona recuperará el acceso a la aplicación."}</p>}
              {error && <p role="alert" className="text-[var(--status-danger)]">{error}</p>}
            </div>
            <footer className="team-footer">
              <button type="button" className="cf-btn-secondary" disabled={busy} onClick={() => open(null)}>Cancelar</button>
              <button type="submit" disabled={busy}
                className={panel.kind === "delete" || panel.kind === "deactivate" ? "cf-btn-danger-confirm" : "cf-btn-primary"}>
                {busy ? "Guardando…" : ACTIONS[panel.kind].label}
              </button>
            </footer>
          </form>
        </TeamDialog>
      ))}
    </section>
  );
}
