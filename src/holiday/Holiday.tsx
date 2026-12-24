import { Check, ChevronDown, RotateCcw, Snowflake, TreePine, X } from "lucide-react";
import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import santa from "./santa.svg";
import elves from "./elves.svg";
import grinch from "./grinch.svg";

const themes = {
  santa: { label: "Santa Claus", portrait: santa },
  elves: { label: "Elfos", portrait: elves },
  grinch: { label: "Grinch", portrait: grinch },
};
type Theme = keyof typeof themes | "classic";
type Preferences = { theme: Theme; snow: boolean };
const storageKey = "cf-holiday-v1";

function readPreferences(): Preferences {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? "null");
    if (typeof saved?.theme === "string" && typeof saved.snow === "boolean" &&
        (saved.theme === "classic" || Object.hasOwn(themes, saved.theme))) {
      return { theme: saved.theme, snow: saved.snow };
    }
  } catch {
    // The controls also work in memory when local storage is unavailable.
  }
  return { theme: new Date().getMonth() === 11 ? "santa" : "classic", snow: true };
}

const HolidayContext = createContext<Preferences & { update: (next: Preferences) => void }>({
  theme: "classic", snow: false, update: () => {},
});

export function HolidayProvider({ children }: { children: ReactNode }) {
  const [preferences, setPreferences] = useState(readPreferences);
  useLayoutEffect(() => {
    const root = document.documentElement;
    if (preferences.theme !== "classic") root.dataset.holiday = preferences.theme;
    return () => { delete root.dataset.holiday; };
  }, [preferences.theme]);

  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key === storageKey || event.key === null) setPreferences(readPreferences());
    }
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);

  function update(next: Preferences) {
    setPreferences(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      // Keep the selection for this window.
    }
  }

  return <HolidayContext.Provider value={{ ...preferences, update }}>{children}</HolidayContext.Provider>;
}

export function HolidayPortrait() {
  const { theme } = useContext(HolidayContext);
  return theme === "classic" ? null : <img className="holiday-portrait" src={themes[theme].portrait} alt="" />;
}

export function HolidayPicker({ compact, login }: { compact?: boolean; login?: boolean }) {
  const { theme, snow, update } = useContext(HolidayContext);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  const classic = theme === "classic";
  const title = "Temas navideños";
  const label = classic ? title : themes[theme].label;
  return (
    <div className={`holiday-picker ${login ? "holiday-login-picker" : ""}`}>
      <button type="button" className="holiday-trigger" popoverTarget={id}
        aria-label={classic ? title : `${title} · ${label}`} title={title}>
        {classic ? <TreePine size={17} /> : <HolidayPortrait />}
        {!compact && <>{label}<ChevronDown size={14} className="ml-auto" /></>}
      </button>
      <div popover="auto" id={id} ref={menu} className="holiday-menu" role="group" aria-label={title}>
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold">{title}</h2>
          <button type="button" className="holiday-close" popoverTarget={id} popoverTargetAction="hide" aria-label="Cerrar">
            <X size={16} />
          </button>
        </div>
        <div className="my-3 flex gap-2">
          {(Object.keys(themes) as (keyof typeof themes)[]).map((key) => (
            <button type="button" key={key} className="holiday-option" aria-pressed={theme === key}
              onClick={() => update({ theme: key, snow })}>
              {theme === key && <Check size={14} strokeWidth={3} aria-hidden="true" />}
              <img width="52" height="52" alt="" src={themes[key].portrait} />
              {themes[key].label}
            </button>
          ))}
        </div>
        <button type="button" role="switch" aria-checked={snow && !classic} disabled={classic}
          className="holiday-snow-switch" onClick={() => update({ theme, snow: !snow })}>
          <Snowflake size={16} aria-hidden="true" /> Nieve
          <span aria-hidden="true" />
        </button>
        <button type="button" disabled={classic} className="cf-btn-secondary mt-3 w-full"
          onClick={() => {
            update({ theme: "classic", snow });
            menu.current?.hidePopover();
          }}>
          {classic ? <Check size={15} /> : <RotateCcw size={15} />}
          {classic ? "Interfaz clásica activa" : "Volver a la interfaz clásica"}
        </button>
      </div>
    </div>
  );
}

export function WinterScene() {
  const { theme, snow } = useContext(HolidayContext);
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const onVisibilityChange = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);

  if (theme === "classic") return null;
  return (
    <div className="winter-scene" aria-hidden="true">
      <div className="winter-sky" />
      <div className="winter-forest" />
      {snow && visible && <div className="winter-snow" />}
    </div>
  );
}
