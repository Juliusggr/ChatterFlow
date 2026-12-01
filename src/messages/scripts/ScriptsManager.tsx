import { listen } from "@tauri-apps/api/event";
import {
  Check,
  Copy,
  FileText,
  Folder,
  FolderPlus,
  Globe,
  Pencil,
  Plus,
  Search,
  Trash2,
  UserRound,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  createScriptFolder,
  createScriptItem,
  deleteScriptFolder,
  deleteScriptItem,
  errorMessage,
  listScriptsBundle,
  updateScriptFolder,
  updateScriptItem,
  type ScriptFolder,
  type ScriptItem,
} from "../../api";
import { modelLabel, type Model } from "../../types";

export function ScriptsManager({
  models,
  canManage,
}: {
  models: Model[];
  canManage: boolean;
}) {
  const [folders, setFolders] = useState<ScriptFolder[]>([]);
  const [scripts, setScripts] = useState<ScriptItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedFolderId, setSelectedFolderId] = useState<string>("__all__");
  const [modelFilter, setModelFilter] = useState<string>("__all__");
  const [search, setSearch] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Folder editor state
  const [folderModal, setFolderModal] = useState<{
    mode: "create" | "edit";
    id?: string;
    name: string;
    modelId: string;
  } | null>(null);

  // Script editor state
  const [scriptModal, setScriptModal] = useState<{
    mode: "create" | "edit";
    id?: string;
    folderId: string;
    title: string;
    body: string;
  } | null>(null);

  const [saving, setSaving] = useState(false);

  const reload = useCallback(async () => {
    try {
      const bundle = await listScriptsBundle(null, null);
      setFolders(bundle.folders);
      setScripts(bundle.scripts);
      setError(null);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    let alive = true;
    let stop = () => {};
    void listen("scripts-changed", () => {
      if (alive) void reload();
    })
      .then((unlisten) => {
        if (alive) stop = unlisten;
        else unlisten();
      })
      .catch(() => undefined);
    const timer = window.setInterval(() => {
      if (alive) void reload();
    }, 15000);
    return () => {
      alive = false;
      stop();
      window.clearInterval(timer);
    };
  }, [reload]);

  const modelNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const model of models) {
      map.set(model.id, modelLabel(model));
    }
    return map;
  }, [models]);

  const visibleFolders = useMemo(() => {
    if (modelFilter === "__all__") return folders;
    if (modelFilter === "__global__") return folders.filter((f) => !f.modelId);
    return folders.filter((f) => !f.modelId || f.modelId === modelFilter);
  }, [folders, modelFilter]);

  const visibleFolderIds = useMemo(
    () => new Set(visibleFolders.map((f) => f.id)),
    [visibleFolders],
  );

  useEffect(() => {
    if (selectedFolderId !== "__all__" && !visibleFolderIds.has(selectedFolderId)) {
      setSelectedFolderId("__all__");
    }
  }, [selectedFolderId, visibleFolderIds]);

  const folderById = useMemo(() => {
    const map = new Map<string, ScriptFolder>();
    for (const f of folders) map.set(f.id, f);
    return map;
  }, [folders]);

  const countByFolder = useMemo(() => {
    const counts = new Map<string, number>();
    let total = 0;
    for (const item of scripts) {
      if (!visibleFolderIds.has(item.folderId)) continue;
      total += 1;
      counts.set(item.folderId, (counts.get(item.folderId) ?? 0) + 1);
    }
    counts.set("__all__", total);
    return counts;
  }, [scripts, visibleFolderIds]);

  const filteredScripts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return scripts.filter((item) => {
      if (!visibleFolderIds.has(item.folderId)) return false;
      if (selectedFolderId !== "__all__" && item.folderId !== selectedFolderId) return false;
      if (!q) return true;
      const folderName = folderById.get(item.folderId)?.name.toLowerCase() ?? "";
      return (
        item.title.toLowerCase().includes(q) ||
        item.body.toLowerCase().includes(q) ||
        folderName.includes(q)
      );
    });
  }, [scripts, visibleFolderIds, selectedFolderId, search, folderById]);

  async function handleSaveFolder(event: React.FormEvent) {
    event.preventDefault();
    if (!folderModal) return;
    const name = folderModal.name.trim();
    if (!name) return;
    setSaving(true);
    try {
      const targetModel = folderModal.modelId || null;
      if (folderModal.mode === "edit" && folderModal.id) {
        await updateScriptFolder(folderModal.id, name, targetModel);
      } else {
        const created = await createScriptFolder(name, targetModel);
        setSelectedFolderId(created.id);
      }
      setFolderModal(null);
      await reload();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteFolder(folder: ScriptFolder) {
    const count = countByFolder.get(folder.id) ?? 0;
    const ok = window.confirm(
      count > 0
        ? `¿Eliminar la carpeta "${folder.name}" y sus ${count} script(s)?`
        : `¿Eliminar la carpeta "${folder.name}"?`,
    );
    if (!ok) return;
    try {
      await deleteScriptFolder(folder.id);
      if (selectedFolderId === folder.id) setSelectedFolderId("__all__");
      await reload();
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  async function handleSaveScript(event: React.FormEvent) {
    event.preventDefault();
    if (!scriptModal) return;
    const title = scriptModal.title.trim();
    const body = scriptModal.body.trim();
    if (!scriptModal.folderId || !title || !body) return;
    setSaving(true);
    try {
      if (scriptModal.mode === "edit" && scriptModal.id) {
        await updateScriptItem(scriptModal.id, scriptModal.folderId, title, body);
      } else {
        await createScriptItem(scriptModal.folderId, title, body);
      }
      setScriptModal(null);
      await reload();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteScript(item: ScriptItem) {
    if (!window.confirm(`¿Eliminar el script "${item.title}"?`)) return;
    try {
      await deleteScriptItem(item.id);
      await reload();
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  function handleCopy(item: ScriptItem) {
    void navigator.clipboard.writeText(item.body).then(() => {
      setCopiedId(item.id);
      window.setTimeout(() => {
        setCopiedId((current) => (current === item.id ? null : current));
      }, 1800);
    });
  }

  function openNewScript() {
    const defaultFolder =
      selectedFolderId !== "__all__" ? selectedFolderId : (visibleFolders[0]?.id ?? folders[0]?.id ?? "");
    if (!defaultFolder) {
      setFolderModal({ mode: "create", name: "", modelId: modelFilter.startsWith("__") ? "" : modelFilter });
      return;
    }
    setScriptModal({
      mode: "create",
      folderId: defaultFolder,
      title: "",
      body: "",
    });
  }

  return (
    <div className="flex flex-col gap-4">
      {/* Top toolbar */}
      <div className="cf-card flex flex-wrap items-center justify-between gap-3 p-3.5">
        <div className="relative min-w-[220px] flex-1">
          <Search
            size={15}
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2"
            style={{ color: "var(--text-tertiary)" }}
          />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Buscar por carpetas o mensajes..."
            className="cf-input w-full py-2 pl-9 pr-3 text-sm"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={modelFilter}
            onChange={(e) => setModelFilter(e.target.value)}
            className="cf-input py-2 pl-3 pr-7 text-xs font-medium"
            aria-label="Filtrar por modelo"
          >
            <option value="__all__">Todas las carpetas</option>
            <option value="__global__">Solo globales</option>
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {modelLabel(m)}
              </option>
            ))}
          </select>

          {canManage ? (
            <>
              <button
                type="button"
                className="cf-btn-secondary inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold"
                onClick={() =>
                  setFolderModal({
                    mode: "create",
                    name: "",
                    modelId: modelFilter.startsWith("__") ? "" : modelFilter,
                  })
                }
              >
                <FolderPlus size={14} strokeWidth={2} />
                Nueva carpeta
              </button>
              <button
                type="button"
                className="cf-btn-primary inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold"
                onClick={openNewScript}
              >
                <Plus size={14} strokeWidth={2.2} />
                Nuevo script
              </button>
            </>
          ) : null}
        </div>
      </div>

      {/* Shortcut hint banner */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3.5 py-2.5 text-xs"
        style={{
          background: "var(--bg-subtle)",
          border: "1px solid var(--border)",
          color: "var(--text-secondary)",
        }}
      >
        <span>
          En el chat de OnlyFans pulsa{" "}
          <kbd className="rounded border px-1.5 py-0.5 font-mono text-[11px] font-semibold">Tab</kbd> o el botón{" "}
          <strong>⚡ Plantillas</strong> para insertar o enviar estos scripts al instante.
        </span>
        <span style={{ color: "var(--text-tertiary)" }}>
          {folders.length} carpeta(s) · {scripts.length} script(s)
        </span>
      </div>

      {error ? (
        <div
          role="alert"
          className="rounded-xl px-3.5 py-2.5 text-xs font-medium"
          style={{
            background: "var(--danger-bg)",
            color: "var(--danger)",
            border: "1px solid var(--danger-border)",
          }}
        >
          {error}
        </div>
      ) : null}

      {/* Main 2-column layout */}
      <div className="grid gap-4 md:grid-cols-[240px_minmax(0,1fr)]">
        {/* Folders list */}
        <aside className="cf-card flex flex-col overflow-hidden p-2">
          <div className="flex items-center justify-between px-2.5 py-2">
            <span
              className="text-[11px] font-bold uppercase tracking-wider"
              style={{ color: "var(--text-tertiary)" }}
            >
              Carpetas
            </span>
          </div>

          <div className="flex flex-col gap-1">
            <button
              type="button"
              onClick={() => setSelectedFolderId("__all__")}
              className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-semibold transition-colors"
              style={
                selectedFolderId === "__all__"
                  ? { background: "var(--brand-50)", color: "var(--brand-700)" }
                  : { color: "var(--text-primary)" }
              }
            >
              <span className="flex min-w-0 items-center gap-2">
                <Folder size={14} strokeWidth={2} />
                <span className="truncate">Todas</span>
              </span>
              <span className="cf-badge cf-badge-neutral text-[11px]">
                {countByFolder.get("__all__") ?? 0}
              </span>
            </button>

            {visibleFolders.map((folder) => {
              const active = selectedFolderId === folder.id;
              const scopeLabel = folder.modelId
                ? (modelNameById.get(folder.modelId) ?? "Modelo")
                : "Global";
              return (
                <div
                  key={folder.id}
                  className="group flex items-center gap-1 rounded-lg pr-1 transition-colors"
                  style={active ? { background: "var(--brand-50)" } : undefined}
                >
                  <button
                    type="button"
                    onClick={() => setSelectedFolderId(folder.id)}
                    className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs"
                    style={
                      active
                        ? { color: "var(--brand-700)", fontWeight: 600 }
                        : { color: "var(--text-primary)", fontWeight: 500 }
                    }
                  >
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-2">
                        <Folder size={14} strokeWidth={2} className="shrink-0" />
                        <span className="truncate">{folder.name}</span>
                      </span>
                      <span
                        className="mt-0.5 flex items-center gap-1 pl-5 text-[10px]"
                        style={{ color: "var(--text-tertiary)" }}
                      >
                        {folder.modelId ? <UserRound size={10} /> : <Globe size={10} />}
                        <span className="truncate">{scopeLabel}</span>
                      </span>
                    </span>
                    <span className="cf-badge cf-badge-neutral text-[11px]">
                      {countByFolder.get(folder.id) ?? 0}
                    </span>
                  </button>

                  {canManage ? (
                    <div className="flex shrink-0 items-center opacity-0 transition-opacity group-hover:opacity-100">
                      <button
                        type="button"
                        title="Editar carpeta"
                        className="rounded p-1 hover:bg-black/10"
                        style={{ color: "var(--text-tertiary)" }}
                        onClick={() =>
                          setFolderModal({
                            mode: "edit",
                            id: folder.id,
                            name: folder.name,
                            modelId: folder.modelId ?? "",
                          })
                        }
                      >
                        <Pencil size={12} />
                      </button>
                      <button
                        type="button"
                        title="Eliminar carpeta"
                        className="rounded p-1 hover:bg-black/10"
                        style={{ color: "var(--danger)" }}
                        onClick={() => void handleDeleteFolder(folder)}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  ) : null}
                </div>
              );
            })}

            {!loading && visibleFolders.length === 0 ? (
              <p className="px-2.5 py-4 text-center text-xs" style={{ color: "var(--text-tertiary)" }}>
                Sin carpetas todavía.
              </p>
            ) : null}
          </div>
        </aside>

        {/* Scripts list */}
        <div className="cf-card flex min-h-[320px] flex-col p-3.5">
          <div className="mb-3 flex items-center justify-between">
            <span
              className="text-[11px] font-bold uppercase tracking-wider"
              style={{ color: "var(--text-tertiary)" }}
            >
              Mensajes ({filteredScripts.length})
            </span>
          </div>

          {loading ? (
            <div className="flex flex-1 items-center justify-center py-12 text-xs" style={{ color: "var(--text-tertiary)" }}>
              Cargando scripts...
            </div>
          ) : filteredScripts.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 py-12 text-center">
              <FileText size={28} strokeWidth={1.5} style={{ color: "var(--text-disabled)" }} />
              <p className="text-sm font-medium" style={{ color: "var(--text-secondary)" }}>
                {folders.length === 0
                  ? "Crea tu primera carpeta y añade scripts para tus chatters."
                  : "No hay scripts en esta vista."}
              </p>
              {canManage ? (
                <button
                  type="button"
                  className="cf-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold"
                  onClick={openNewScript}
                >
                  <Plus size={14} />
                  {folders.length === 0 ? "Crear primera carpeta" : "Crear script"}
                </button>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-col gap-2.5">
              {filteredScripts.map((item, idx) => {
                const folder = folderById.get(item.folderId);
                return (
                  <article
                    key={item.id}
                    className="rounded-xl p-3.5 transition-colors"
                    style={{
                      background: "var(--bg-subtle)",
                      border: "1px solid var(--border)",
                    }}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className="text-xs font-bold"
                            style={{ color: "var(--text-tertiary)" }}
                          >
                            {idx + 1}.
                          </span>
                          <h3
                            className="truncate text-sm font-semibold"
                            style={{ color: "var(--text-primary)" }}
                          >
                            {item.title}
                          </h3>
                          {folder ? (
                            <span className="cf-badge cf-badge-brand text-[10px]">
                              {folder.name}
                            </span>
                          ) : null}
                        </div>
                        <p
                          className="mt-1.5 whitespace-pre-wrap break-words text-xs leading-relaxed"
                          style={{ color: "var(--text-secondary)" }}
                        >
                          {item.body}
                        </p>
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          title="Copiar texto"
                          className="cf-btn-secondary inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold"
                          onClick={() => handleCopy(item)}
                        >
                          {copiedId === item.id ? <Check size={12} /> : <Copy size={12} />}
                          {copiedId === item.id ? "Copiado" : "Copiar"}
                        </button>
                        {canManage ? (
                          <>
                            <button
                              type="button"
                              title="Editar script"
                              className="cf-btn-secondary p-1.5"
                              onClick={() =>
                                setScriptModal({
                                  mode: "edit",
                                  id: item.id,
                                  folderId: item.folderId,
                                  title: item.title,
                                  body: item.body,
                                })
                              }
                            >
                              <Pencil size={13} />
                            </button>
                            <button
                              type="button"
                              title="Eliminar script"
                              className="cf-btn-secondary p-1.5"
                              style={{ color: "var(--danger)" }}
                              onClick={() => void handleDeleteScript(item)}
                            >
                              <Trash2 size={13} />
                            </button>
                          </>
                        ) : null}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Folder Modal */}
      {folderModal ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => setFolderModal(null)}
        >
          <form
            className="cf-card flex w-full max-w-md flex-col gap-4 p-5"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => void handleSaveFolder(e)}
          >
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold" style={{ color: "var(--text-primary)" }}>
                {folderModal.mode === "edit" ? "Editar carpeta" : "Nueva carpeta de scripts"}
              </h2>
              <button type="button" onClick={() => setFolderModal(null)} style={{ color: "var(--text-tertiary)" }}>
                <X size={18} />
              </button>
            </div>

            <label className="flex flex-col gap-1.5 text-xs font-semibold" style={{ color: "var(--text-secondary)" }}>
              Nombre
              <input
                type="text"
                required
                autoFocus
                value={folderModal.name}
                onChange={(e) => setFolderModal({ ...folderModal, name: e.target.value })}
                placeholder="Ej: PACKS, SEXTINGS, VIP..."
                className="cf-input px-3 py-2 text-sm"
              />
            </label>

            <label className="flex flex-col gap-1.5 text-xs font-semibold" style={{ color: "var(--text-secondary)" }}>
              Disponible para
              <select
                value={folderModal.modelId}
                onChange={(e) => setFolderModal({ ...folderModal, modelId: e.target.value })}
                className="cf-input px-3 py-2 text-sm"
              >
                <option value="">Todas las modelos (Global)</option>
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {modelLabel(m)}
                  </option>
                ))}
              </select>
            </label>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="cf-btn-secondary px-3.5 py-2 text-xs font-semibold"
                onClick={() => setFolderModal(null)}
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={saving}
                className="cf-btn-primary px-4 py-2 text-xs font-semibold"
              >
                {saving ? "Guardando..." : "Guardar carpeta"}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* Script Modal */}
      {scriptModal ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => setScriptModal(null)}
        >
          <form
            className="cf-card flex w-full max-w-lg flex-col gap-4 p-5"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => void handleSaveScript(e)}
          >
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold" style={{ color: "var(--text-primary)" }}>
                {scriptModal.mode === "edit" ? "Editar script" : "Nuevo script"}
              </h2>
              <button type="button" onClick={() => setScriptModal(null)} style={{ color: "var(--text-tertiary)" }}>
                <X size={18} />
              </button>
            </div>

            <label className="flex flex-col gap-1.5 text-xs font-semibold" style={{ color: "var(--text-secondary)" }}>
              Carpeta
              <select
                required
                value={scriptModal.folderId}
                onChange={(e) => setScriptModal({ ...scriptModal, folderId: e.target.value })}
                className="cf-input px-3 py-2 text-sm"
              >
                {folders.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex flex-col gap-1.5 text-xs font-semibold" style={{ color: "var(--text-secondary)" }}>
              Título
              <input
                type="text"
                required
                autoFocus
                value={scriptModal.title}
                onChange={(e) => setScriptModal({ ...scriptModal, title: e.target.value })}
                placeholder="Ej: Saludo, Sext 1, Oferta VIP..."
                className="cf-input px-3 py-2 text-sm"
              />
            </label>

            <label className="flex flex-col gap-1.5 text-xs font-semibold" style={{ color: "var(--text-secondary)" }}>
              Mensaje del script
              <textarea
                required
                rows={5}
                value={scriptModal.body}
                onChange={(e) => setScriptModal({ ...scriptModal, body: e.target.value })}
                placeholder="Escribe el mensaje que los chatters podrán insertar o enviar..."
                className="cf-input resize-y p-3 text-sm leading-relaxed"
              />
            </label>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="cf-btn-secondary px-3.5 py-2 text-xs font-semibold"
                onClick={() => setScriptModal(null)}
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={saving}
                className="cf-btn-primary px-4 py-2 text-xs font-semibold"
              >
                {saving ? "Guardando..." : "Guardar script"}
              </button>
            </div>
          </form>
        </div>
      ) : null}
    </div>
  );
}
