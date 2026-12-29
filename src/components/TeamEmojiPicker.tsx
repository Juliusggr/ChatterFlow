import { useEffect, useRef, type RefObject } from "react";
import EmojiPicker, {
  Categories,
  EmojiStyle,
  SkinTonePickerLocation,
  SuggestionMode,
  type CategoryConfig,
  type EmojiClickData,
  type PickerLabels,
} from "emoji-picker-react";

const SPANISH_CATEGORIES: CategoryConfig[] = [
  { category: Categories.SUGGESTED, name: "Recientes" },
  { category: Categories.SMILEYS_PEOPLE, name: "Caras y personas" },
  { category: Categories.ANIMALS_NATURE, name: "Animales y naturaleza" },
  { category: Categories.FOOD_DRINK, name: "Comida y bebida" },
  { category: Categories.TRAVEL_PLACES, name: "Viajes y lugares" },
  { category: Categories.ACTIVITIES, name: "Actividades" },
  { category: Categories.OBJECTS, name: "Objetos" },
  { category: Categories.SYMBOLS, name: "Símbolos" },
  { category: Categories.FLAGS, name: "Banderas" },
];

const SPANISH_LABELS: Partial<PickerLabels> = {
  searchPlaceholder: "Buscar emoji...",
  searchLabel: "Buscar emoji",
  searchClear: "Limpiar búsqueda",
  searchResultsNone: "Sin resultados",
  searchResultsOne: "1 emoji encontrado",
  searchResultsMany: "%n emojis encontrados",
  searchResults: "Resultados",
  categoryNavigation: "Categorías de emojis",
  loading: "Cargando emojis…",
  loadingError: "No se pudieron cargar los emojis",
  retryLoading: "Reintentar",
  skinToneNeutral: "Tono neutro",
  skinToneLight: "Tono claro",
  skinToneMediumLight: "Tono claro medio",
  skinToneMedium: "Tono medio",
  skinToneMediumDark: "Tono medio oscuro",
  skinToneDark: "Tono oscuro",
};

export function TeamEmojiPicker({
  dark,
  onSelect,
  onClickOutside,
  ignoreRefs,
  width = 320,
  height = 380,
}: {
  dark: boolean;
  onSelect: (emoji: string) => void;
  onClickOutside?: () => void;
  ignoreRefs?: ReadonlyArray<RefObject<HTMLElement | null>>;
  width?: number | string;
  height?: number | string;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const onClickOutsideRef = useRef(onClickOutside);
  const ignoreRefsRef = useRef(ignoreRefs);

  onClickOutsideRef.current = onClickOutside;
  ignoreRefsRef.current = ignoreRefs;

  useEffect(() => {
    if (!onClickOutside) return;
    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (containerRef.current?.contains(target)) return;
      if (ignoreRefsRef.current?.some((ref) => ref.current?.contains(target))) return;
      onClickOutsideRef.current?.();
    };
    document.addEventListener("mousedown", handleMouseDown);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
    };
  }, [Boolean(onClickOutside)]);

  return (
    <div ref={containerRef} className="cf-emoji-picker">
      <EmojiPicker
        emojiStyle={EmojiStyle.NATIVE}
        colorScheme={dark ? "dark" : "light"}
        suggestedEmojisMode={SuggestionMode.RECENT}
        skinTonePickerLocation={SkinTonePickerLocation.SEARCH}
        lazyLoadEmojis={true}
        autoFocusSearch={false}
        categories={SPANISH_CATEGORIES}
        labels={SPANISH_LABELS}
        previewConfig={{ showPreview: false }}
        width={width}
        height={height}
        onEmojiClick={(data: EmojiClickData) => onSelect(data.emoji)}
      />
    </div>
  );
}
