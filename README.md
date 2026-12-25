# CreatorFloww

> CRM de escritorio para agencias de OnlyFans: autenticación por roles, modelos, equipo, turnos, mensajes, notas de fans en tiempo real y reportes de chatters, droppers y creadoras en una sola aplicación.

**CreatorFloww** es una aplicación de escritorio (Windows) construida con **Tauri v2 + React + Supabase**. La usan dueños, administradores, *chatters* y *droppers* de una agencia para gestionar las cuentas de sus modelos en sesiones aisladas, registrar empleados y turnos, trabajar los chats de OnlyFans con un panel de notas sincronizado en vivo, y analizar el rendimiento de la agencia.

> [!NOTE]
> La carpeta del repositorio se llama `ChatterFlow`, pero el nombre del producto (ejecutable, instalador e identificador `com.creatorfloww.app`) es **CreatorFloww**.

---

## Índice

1. [Funcionalidades](#funcionalidades)
2. [Roles y permisos](#roles-y-permisos)
3. [Stack tecnológico](#stack-tecnológico)
4. [Arquitectura](#arquitectura)
5. [Requisitos e instalación](#requisitos-e-instalación)
6. [Scripts disponibles](#scripts-disponibles)
7. [Cómo publicar una actualización](#cómo-publicar-una-actualización)
8. [Estructura del proyecto](#estructura-del-proyecto)
9. [Descripción de cada carpeta y archivo](#descripción-de-cada-carpeta-y-archivo)
10. [Base de datos y Supabase](#base-de-datos-y-supabase)
11. [Reglas del proyecto](#reglas-del-proyecto)

---

## Funcionalidades

| Sección | Qué hace |
|---|---|
| **Autenticación** | Inicio de sesión por usuario y contraseña sobre Supabase Auth (`<usuario>@creatorfloww.local`). Sincroniza el token JWT con el backend de Rust para habilitar sesiones, sincronización y notificaciones. |
| **Dashboard** | Resumen de ingresos en **Neto** o **Bruto** (cambio instantáneo) para *Ayer*, *Hoy*, *Esta semana* y *Este mes*. Desglose por canal (Suscripciones / conteo de fans, Mensajes, Tips, Posts), gráfico de ingresos, *Mis turnos* con *Clock in / Clock out* (y borrado de turnos para `Owner`), *Empleados activos* en tiempo real y *Ventas por empleado* (solo *chatters*). |
| **Equipos y Roles** | Alta, edición y desactivación de empleados vía Edge Function de Supabase (`manage-employees`). Permite asignar rol (`Owner`, `Admin`, `Chatter`, `Dropper`), horario semanal con turnos predefinidos por rol (incluyendo turnos nocturnos) y modelos asignadas a *chatters* y *droppers*. |
| **Modelos** | Lista de cuentas de modelos visibles según el rol. Cada modelo abre su propia ventana de OnlyFans en una **partición WebView2 aislada** con autodetección inmediata del perfil/balance al autenticar y reutilización de particiones vacías. Permite abrir mensajes, sincronizar datos y eliminar cuentas (solo managers). |
| **Messages** | Ventana compartida con selector de cuentas intercambiable entre **barra superior** y **barra lateral**, chat real de OnlyFans y panel colapsable **Fan Insights** con **notas del fan** sincronizadas en tiempo real vía Supabase Realtime. |
| **Notificaciones** | Cada cuenta autenticada se escucha en segundo plano aunque no esté seleccionada o se esté en otra vista. Los mensajes nuevos disparan un toast nativo de Windows, aviso in-app, sonido opcional y badge de no leídos. Las ventas (`ppv` y `tip`) avisan en verde y se registran automáticamente en Supabase. El dedupe, los no leídos y el historial viven en Supabase. |
| **Analytics** | Tres vistas de reportes con selector de rango (*Hoy*, *This month*, *90 days*, *This year*, *All*), zona horaria y base *Net* / *Gross*: **Chatters** (comparativa y ranking de ventas), **Droppers** (turnos, publicaciones y llegadas de fans en vivo) y **Creators** (KPIs con variación porcentual, tendencia, desglose *Messages vs Other* y tabla por creadora). |
| **Vault (backend)** | Comandos de backend (`list_vault_media`, `download_vault_media`) para listar y descargar en calidad original fotos y videos del vault de OnlyFans a una carpeta local desde las sesiones de modelo. |

Además: modo claro/oscuro (guardado en `localStorage`), carril rápido de modelos en el lateral izquierdo e instalador NSIS para Windows.

---

## Roles y permisos

| Rol | Acceso y capacidades |
|---|---|
| **Owner** | Acceso total: Dashboard (puede eliminar turnos), Equipos y Roles, Modelos (añadir, sincronizar, eliminar), Messages y Analytics completos. |
| **Admin** | Gestión operativa: Dashboard, Equipos y Roles, Modelos (añadir, sincronizar, eliminar), Messages y Analytics completos. |
| **Chatter** | Dashboard (sus turnos y ventas), Modelos asignadas, Messages (chat + notas de fans) y Analytics filtrados a su actividad. |
| **Dropper** | Dashboard, Modelos asignadas y Analytics (seguimiento de publicaciones y llegadas de fans por turno). No accede a Messages ni suma ventas al ranking de chatters. |

---

## Stack tecnológico

| Capa | Tecnología |
|---|---|
| Shell de escritorio | [Tauri v2](https://tauri.app) (WebView2 en Windows), `tauri-plugin-notification` (toasts nativos) |
| Backend local | Rust 2021 (≥ 1.95), `tokio`, `reqwest` (rustls), `serde`, `serde_json`, `chrono`, `rfd` |
| Backend en la nube | [Supabase](https://supabase.com) (PostgreSQL, Auth, PostgREST, Realtime, RPCs y Edge Functions en Deno) |
| Frontend | React 19 + TypeScript (modo `strict`) + `@supabase/supabase-js` |
| Build web | Vite 8 + `@vitejs/plugin-react` |
| Estilos | Tailwind CSS 4 (`@tailwindcss/vite`) + tokens CSS propios, fuente Satoshi |
| UI y gráficos | `lucide-react` (iconos), `recharts` (gráficos de área, barras, líneas y donut) |
| Instalador | NSIS (vía `tauri build`) |

---

## Arquitectura

```mermaid
flowchart LR
    subgraph Frontend["Frontend React (src/)"]
        AUTH["AuthGate / LoginScreen"]
        UI["Vistas: Dashboard, Teams, Models, Analytics (reports/)"]
        MSG["MessagesTabBar / FanInsights (notas)"]
        SUP_JS["supabase.ts / agency.ts / reports/data.ts"]
        API["api.ts (Tauri invoke)"]
        AUTH --> UI
        AUTH --> MSG
        UI --> SUP_JS
        UI --> API
        MSG --> SUP_JS
        MSG --> API
    end

    subgraph Backend["Backend Rust (src-tauri/src/)"]
        CMD["commands.rs"]
        SES["sessions.rs"]
        SYNC["sync.rs"]
        NOTIF["notifications.rs"]
        VAULT["vault.rs"]
        SUP_RS["supabase.rs (PostgREST + RPC)"]
        CMD --> SES
        CMD --> NOTIF
        CMD --> VAULT
        SES --> SYNC
        SYNC --> SUP_RS
        NOTIF --> SUP_RS
        SES --> SUP_RS
    end

    OF["WebView2 OnlyFans (partición aislada por modelo)"]
    SB[("Supabase (PostgreSQL · Auth · Realtime · Edge Functions)")]

    SUP_JS -->|"HTTPS / WebSocket"| SB
    API -->|"Tauri IPC"| CMD
    SES -->|"abre y controla"| OF
    OF -->|"captura HTTP/WS: ingest_of_response"| CMD
    SUP_RS -->|"PostgREST + JWT"| SB
```

**Flujo de datos:**

1. `AuthGate` autentica al empleado con Supabase Auth y envía el token JWT, `user_id` y `role` al backend de Rust mediante `set_supabase_session`.
2. Las vistas de negocio (**Dashboard**, **Equipos y Roles**, **Analytics** y **Notas de Fan Insights**) leen y escriben directamente contra Supabase usando `@supabase/supabase-js`, con actualizaciones en vivo mediante **Supabase Realtime** (`shifts`, `fan_notes`, `publications`, `fan_arrivals`, `dropper_shift_reports`).
3. La creación y actualización de cuentas de empleados se delega en la Edge Function `supabase/functions/manage-employees`, que verifica que quien llama sea `owner` o `admin`.
4. Al abrir una modelo, `sessions.rs` crea una webview de `onlyfans.com` con su propio directorio local de datos (`partitions/<partition_id>`) e inyecta un **script de captura**.
5. Ese script reenvía las respuestas de OnlyFans al comando `ingest_of_response`. `sync.rs` las clasifica (perfil, balances, transacciones, fans, publicaciones, llegadas de fans, chats, PPV, propinas) y las persiste en Supabase a través de `supabase.rs` usando *upsert* por ID real de OnlyFans.
6. La ventana compartida de **Messages** compone tres webviews: la barra de pestañas (`messages-tabs`, arriba o lateral), el chat de OnlyFans (`messages-<id>-of`) y el panel lateral de notas (`messages-<id>-insights`).
7. Al autenticarse en CreatorFloww, `sessions.rs` inicia monitores en segundo plano para las cuentas con sesión guardada. Si Mensajes se cierra, el hub se aparca fuera de pantalla en lugar de ocultarse para que OnlyFans siga entregando eventos en vivo. `notifications.rs` deduplica contra Supabase, emite `cf-notification` y dispara el toast nativo de Windows; al hacer clic, `open_incoming_chat` trae el hub al frente y abre el chat del fan.

---

## Requisitos e instalación

**Requisitos**

- [Node.js](https://nodejs.org) (LTS reciente) y npm
- [Rust](https://rustup.rs) ≥ 1.95 (toolchain MSVC en Windows)
- Microsoft Visual Studio C++ Build Tools
- WebView2 Runtime (incluido en Windows 10/11)

**Instalación**

```powershell
npm install
```

**Desarrollo** (abre la app de escritorio con recarga en caliente):

```powershell
npm run tauri:dev
```

**Generar el instalador** (`.exe` NSIS copiado a `installer/`):

```powershell
.\scripts\build-installer.ps1
```

---

## Scripts disponibles

Definidos en [`package.json`](package.json):

| Comando | Descripción |
|---|---|
| `npm run dev` | Inicia solo el servidor Vite en `http://127.0.0.1:1420` (frontend sin backend Tauri). |
| `npm run build` | Comprueba los tipos con `tsc --noEmit` y compila el frontend en `dist/`. |
| `npm run preview` | Sirve el build de `dist/` para revisarlo. |
| `npm run tauri` | Acceso directo a la CLI de Tauri (`npm run tauri -- <args>`). |
| `npm run tauri:dev` | Ejecuta la app de escritorio en modo desarrollo. |
| `npm run tauri:build` | Compila en *release* y genera el instalador NSIS. |
| `npm run installer` | Alias de `tauri build`. |
| `npm run icon` | Regenera todos los iconos a partir de `src-tauri/icons/app-icon-source.png`. |
| `npm run release -- <ver> "Notas"` | Compila localmente el instalador firmado y publica la actualización en GitHub Releases. |
| `npm run release:cloud -- <ver> "Notas"` | Sube la versión y el tag para que GitHub Actions compile y publique la actualización en la nube. |

---

## Cómo publicar una actualización

Todas las computadoras con **CreatorFloww** instalado consultan automáticamente `GitHub Releases` (`latest.json`) al iniciar, cada 15 minutos en segundo plano y al pulsar **"Buscar updates"** en la barra lateral. Cuando detectan una versión superior:

- **Actualización normal**: Muestra un banner superior con **"Actualizar ahora"** y **"Más tarde"**, más un botón destacado en el menú lateral.
- **Actualización obligatoria**: Si incluyes `--mandatory` (o `[OBLIGATORIO]` en las notas), muestra un modal bloqueante que exige actualizar antes de seguir usando la app.

### Opción A — Compilar en tu PC y subir directo (más rápido)

Requiere tener tu clave privada en `C:\Users\<usuario>\.tauri\creatorfloww.key` (o en la variable `TAURI_SIGNING_PRIVATE_KEY`):

```powershell
# Actualización opcional (versión explícita o patch / minor / major)
npm run release -- 0.5.0 "Mejoras en reportes y sincronización"

# Actualización obligatoria
npm run release -- patch --mandatory "Cambio crítico obligatorio"
```

### Opción B — Compilar en la nube con GitHub Actions

1. Configura una sola vez en GitHub (**Settings → Secrets and variables → Actions**) el secret `TAURI_SIGNING_PRIVATE_KEY` con el contenido de tu archivo `.tauri\creatorfloww.key`.
2. Lanza la actualización desde terminal sin compilar en tu PC:
   ```powershell
   npm run release:cloud -- 0.5.0 "Nuevas funciones para el equipo"
   npm run release:cloud -- patch --mandatory "Actualización obligatoria"
   ```
   O entra en **GitHub → Actions → Release CreatorFloww Update → Run workflow**, escribe la versión, marca si es obligatoria y pulsa **Run workflow**.

---

## Estructura del proyecto

```text
ChatterFlow/
├── .cursorrules.md            # Reglas obligatorias para asistentes de IA
├── .gitignore                 # Carpetas excluidas del control de versiones
├── PRODUCT.md                 # Brief inicial del producto
├── README.md                  # Este documento
├── build-installer.log        # Log de la última compilación del instalador
├── index.html                 # HTML de entrada de Vite
├── package.json               # Dependencias y scripts npm
├── package-lock.json          # Versiones exactas de dependencias npm
├── tsconfig.json              # Configuración de TypeScript
├── vite.config.ts             # Configuración de Vite
│
├── scripts/
│   └── build-installer.ps1    # Compila y copia el instalador NSIS a installer/
│
├── supabase/
│   └── functions/
│       └── manage-employees/
│           └── index.ts       # Edge Function (Deno) para alta y edición de empleados
│
├── src/                       # Frontend React + TypeScript
│   ├── main.tsx
│   ├── App.tsx
│   ├── AuthGate.tsx
│   ├── LoginScreen.tsx
│   ├── supabase.ts
│   ├── agency.ts
│   ├── shifts.ts
│   ├── api.ts
│   ├── types.ts
│   ├── index.css
│   ├── vite-env.d.ts
│   ├── DashboardView.tsx
│   ├── TeamsView.tsx
│   ├── ModelsView.tsx
│   ├── MessagesTabBar.tsx
│   ├── Notifications.tsx
│   ├── AnalyticsView.tsx
│   ├── FanInsights.tsx
│   └── reports/
│       ├── chrome.tsx
│       ├── CreatorReports.tsx
│       ├── data.ts
│       ├── DropperReports.tsx
│       ├── EmployeeReports.tsx
│       ├── format.ts
│       └── timeZone.ts
│
├── src-tauri/                 # Backend Rust + configuración de Tauri
│   ├── Cargo.toml
│   ├── Cargo.lock
│   ├── build.rs
│   ├── tauri.conf.json
│   ├── src/
│   │   ├── main.rs
│   │   ├── lib.rs
│   │   ├── commands.rs
│   │   ├── supabase.rs
│   │   ├── sessions.rs
│   │   ├── sync.rs
│   │   ├── notifications.rs
│   │   └── vault.rs
│   ├── capabilities/
│   │   ├── default.json
│   │   ├── fan-insights.json
│   │   ├── messages-tabs.json
│   │   └── model-session.json
│   ├── permissions/autogenerated/   # 20 archivos .toml (uno por comando IPC)
│   ├── gen/schemas/                 # Esquemas JSON generados por Tauri
│   ├── icons/                       # Iconos de la app (Windows, macOS, Android, iOS)
│   ├── nsis/
│   │   └── hooks.nsh
│   └── target/                      # Salida de compilación de Cargo (generada)
│
├── installer/                 # Instaladores NSIS generados (.exe, opcional)
├── dist/                      # Build del frontend (generado)
└── node_modules/              # Dependencias npm (generado)
```

---

## Descripción de cada carpeta y archivo

### Raíz del proyecto

| Archivo | Descripción |
|---|---|
| `.cursorrules.md` | Reglas estrictas para asistentes de IA: stack, estilo visual, prohibición de datos falsos, *upsert* por ID real de OnlyFans y desarrollo por fases. |
| `.gitignore` | Excluye `node_modules/`, `dist/` y `src-tauri/target/`. |
| `PRODUCT.md` | Brief original del producto (propósito, usuarios, roles, estilo visual y principios). |
| `README.md` | Este documento. |
| `build-installer.log` | Salida de la última ejecución de `tauri build` (solo informativo). |
| `index.html` | Página HTML de entrada de Vite; carga la fuente **Satoshi** e importa `src/main.tsx`. |
| `package.json` | Nombre (`creatorfloww`), versión, scripts npm y dependencias (`@supabase/supabase-js`, `@tauri-apps/api`, `react`, `recharts`, `lucide-react`, Tailwind 4, Vite 8). |
| `tsconfig.json` | Configuración de TypeScript: ES2022, `jsx: react-jsx`, modo `strict` y `moduleResolution: bundler`. |
| `vite.config.ts` | Configuración de Vite en `127.0.0.1:1420` (puerto esperado por Tauri) con plugins de React y Tailwind. |

### `scripts/` y `supabase/`

| Archivo | Descripción |
|---|---|
| `scripts/build-installer.ps1` | Compila `npm run tauri:build`, localiza el `*-setup.exe` NSIS generado y lo copia a `installer/`. |
| `supabase/functions/manage-employees/index.ts` | Edge Function en Deno que permite a `owner` y `admin` crear usuarios en Supabase Auth (`<username>@creatorfloww.local`) y actualizar nombre, rol y estado activo en `profiles`. |

### `src/` — Frontend (React + TypeScript)

| Archivo | Descripción |
|---|---|
| `main.tsx` | Monta `<App />` en `#root` dentro de `StrictMode` e importa `index.css`. |
| `App.tsx` | Enrutador de vistas embebidas (`messages-tabs`, `insights`) y shell principal (`AppShell`): carril de modelos con badges de no leídos, barra lateral colapsable filtrada por rol, notificaciones, cierre de sesión, modo claro/oscuro y secciones *Dashboard*, *Equipos y Roles*, *Modelos*, *Messages* y *Analytics*. |
| `AuthGate.tsx` | Comprueba la sesión de Supabase, carga el perfil activo del empleado y sincroniza el JWT con el backend Rust (`setSupabaseSession`). Muestra `LoginScreen` si no hay sesión. |
| `LoginScreen.tsx` | Pantalla de acceso por usuario y contraseña. |
| `supabase.ts` | Cliente `@supabase/supabase-js` y helper `usernameToEmail` (`@creatorfloww.local`). |
| `agency.ts` | Capa de datos CRM en Supabase: login/logout, perfiles, CRUD de empleados, horarios, asignaciones de modelos, *clock in / clock out*, eliminación de turnos, carga independiente de ingresos y turnos del Dashboard (`loadDashboardRevenue`, `loadDashboardShifts`), registro de ventas (`recordSale`), conteo de fans, notas de fans y suscripciones Realtime. |
| `shifts.ts` | Presets de horarios por rol (`DROPPER_SHIFTS` y `CHATTER_SHIFTS`, incluyendo turnos que cruzan la medianoche). |
| `api.ts` | Envoltorio tipado de los comandos IPC de Tauri (`invoke`) para sesiones de modelos, pestañas de mensajes, notificaciones, vault y sincronización de sesión de Supabase. |
| `types.ts` | Tipos compartidos (`Model`, `ScheduleDay`, `Weekday`) y helpers de formato (`formatMoney`, `formatStamp`, `modelLabel`, `initials`, `avatarColor`, `summarizeSchedule`, `blankSchedule`). |
| `index.css` | Estilos globales, tokens CSS para modo claro/oscuro y paleta del módulo de reportes. |
| `DashboardView.tsx` | Vista **Dashboard**: ingresos totales y promedio diario, desglose por canal (Suscripciones/Fans, Mensajes, Tips, Posts), gráfico interactivo, control de turno (*Clock in / Clock out*), *Mis turnos*, *Empleados activos* y *Ventas por empleado*. |
| `TeamsView.tsx` | Vista **Equipos y Roles** (solo `owner`/`admin`): alta, edición y desactivación de empleados, asignación de horarios con presets y selección de modelos asignadas. |
| `ModelsView.tsx` | Vista **Modelos**: tarjetas por cuenta con estado de sesión, saldos, última sincronización y acciones para abrir mensajes, enfocar sesión, sincronizar o eliminar. |
| `MessagesTabBar.tsx` | Selector de cuentas de la ventana compartida de **Messages**, intercambiable entre barra superior y barra lateral, con badges de no leídos, toggle de *Fan Insights* y cierre de pestañas. |
| `Notifications.tsx` | Pila de toasts in-app (`NotificationToastStack`), sonido opcional y campana de historial/preferencias (`NotificationBellPopover`). |
| `AnalyticsView.tsx` | Contenedor de **Analytics**: alterna entre reportes de *Chatters*, *Droppers* y *Creators*, con selectores de zona horaria, rango de fechas y base *Net* / *Gross*. |
| `FanInsights.tsx` | Panel lateral de la ventana de mensajes dedicado a las **notas del fan**, con carga y sincronización en tiempo real contra `fan_notes` en Supabase. |

### `src/reports/` — Módulo de reportes (Analytics)

| Archivo | Descripción |
|---|---|
| `data.ts` | Consultas, caché corta y agregaciones por zona horaria para `loadEmployeeReport`, `loadDropperReport`, `loadCreatorReport` y sincronización de `dropper_shift_reports`. |
| `EmployeeReports.tsx` | Reporte de **Chatters**: comparativa temporal multi-serie, podio/ranking y tabla de ventas por empleado. |
| `DropperReports.tsx` | Reporte de **Droppers**: seguimiento en tiempo real de turnos, publicaciones y llegadas de fans por dropper. |
| `CreatorReports.tsx` | Reporte de **Creators**: KPIs con variación porcentual (Total, Subscriptions, Messages, Tips), gráfico de tendencia, donut *Messages vs Other* y desglose por cuenta. |
| `chrome.tsx` | Componentes visuales compartidos de reportes (`KpiCard`, `Surface`, `MoneyTooltip`, `PersonAvatar`, estados vacíos y de carga). |
| `format.ts` | Formateadores de moneda, porcentajes, tendencias, conteos y escalas de ejes. |
| `timeZone.ts` | Utilidades de fechas y zonas horarias soportadas (`DEFAULT_TIME_ZONE`, `TIME_ZONES`, buckets locales). |

### `src-tauri/` — Backend (Rust) y configuración de Tauri

| Archivo | Descripción |
|---|---|
| `Cargo.toml` | Manifiesto del *crate* `creatorfloww` (`tauri`, `tauri-plugin-notification`, `reqwest`, `tokio`, `serde`, `chrono`, `rfd`). Sin SQLite. |
| `build.rs` | Declara el manifiesto de los 20 comandos IPC para generar automáticamente los permisos en `permissions/autogenerated/`. |
| `tauri.conf.json` | Configuración de ventana principal (1280×800), identificador `com.creatorfloww.app` e instalador NSIS (inglés/español, instalación por máquina). |
| `src/main.rs` | Punto de entrada del ejecutable Windows (`windows_subsystem = "windows"` en *release*). |
| `src/lib.rs` | Inicializa `tauri-plugin-notification`, registra el estado compartido (`SupabaseStore`, `SyncBus`, `NotificationBus`), precalienta el entorno de sesiones y expone los 20 comandos IPC. |
| `src/commands.rs` | Capa `#[tauri::command]` que valida argumentos y delega en `sessions`, `notifications`, `vault` y `supabase`. |
| `src/supabase.rs` | Cliente HTTP PostgREST/RPC hacia Supabase con autenticación por JWT de sesión, caché en memoria de modelos/etiquetas y *upserts* de cuentas, transacciones, fans, publicaciones, llegadas de fans, PPV, propinas y notificaciones. Define `ONLYFANS_NET_RATIO = 0.8`. |
| `src/sessions.rs` | Gestión de ventanas y webviews de OnlyFans (`model-<id>` y hub compartido de Messages con `messages-tabs`, `messages-<id>-of` y `messages-<id>-insights`), particiones WebView2 aisladas, inyección del script de captura, monitores en segundo plano y `SyncBus`. |
| `src/sync.rs` | Clasifica las respuestas capturadas de OnlyFans (`classify_url`) y las procesa en `supabase.rs` sin duplicar registros (perfil, balances, transacciones, fans, publicaciones de droppers, llegadas de fans, mensajes, PPV y propinas). |
| `src/notifications.rs` | Motor de notificaciones: deduplica contra Supabase (`notified_events`, `account_notify_state`), agrupa ráfagas del mismo fan, persiste historial (`notification_history`) y dispara toasts nativos de Windows. |
| `src/vault.rs` | Lista medios paginados del vault de OnlyFans (`list_vault_media`) seleccionando la mayor calidad directa disponible y descarga archivos a la carpeta elegida por el usuario (`download_vault_media`). |

### `src-tauri/capabilities/` — Permisos por ventana

| Archivo | Descripción |
|---|---|
| `default.json` | Permisos de la ventana principal (`main`): sesión de Supabase, modelos, mensajes, notificaciones (`notification:default`) y vault. |
| `fan-insights.json` | Permisos de `messages-*-insights`: sesión de Supabase, modelos, cambio de pestañas, notificaciones y colapso del panel. |
| `messages-tabs.json` | Permisos de `messages-tabs`: sesión de Supabase, modelos, estado/posición de barra de pestañas, toggle de insights y apertura/cierre de pestañas. |
| `model-session.json` | Permisos mínimos para las webviews remotas de `https://onlyfans.com/*` (`model-*`, `messages-*-of`): solo `ingest_of_response`, `fan_selected` y `download_vault_media`. |

---

## Base de datos y Supabase

Toda la persistencia de negocio vive en **Supabase (PostgreSQL)** con Row Level Security (RLS). En disco local únicamente se almacenan las particiones WebView2 de cada modelo (`%APPDATA%\com.creatorfloww.app\partitions\<partition_id>\`), que se eliminan al borrar la modelo.

| Tabla / Recurso | Contenido |
|---|---|
| `profiles` | Empleados de la agencia: `id`, `username`, `full_name`, `role` (`owner`/`admin`/`chatter`/`dropper`) y `is_active`. |
| `schedules` | Horarios semanales por empleado (`day_of_week`, `start_time`, `end_time`, soporta turnos nocturnos). |
| `shifts` | Turnos abiertos y cerrados (`clock_in`, `clock_out`, `status`). Gestionados mediante RPCs `clock_in` y `clock_out`. |
| `model_assignments` | Asignación de modelos a *chatters* y *droppers*. |
| `models` | Cuentas de OnlyFans: `of_user_id`, `handle`, `name`, `avatar_url`, `current_balance`, `pending_balance`, `fans_count`, `partition_id` y `last_synced_at`. |
| `sales` | Ventas atribuidas a empleados (`amount_gross`, `amount_net`, `recorded_at`), registradas con el RPC `record_sale`. |
| `model_earnings` / `model_transactions` | Ganancias y transacciones de OnlyFans con ID único de plataforma y tipo (`sub`, `tip`, `post`, `message`, `referral`, `stream`), en bruto y neto. |
| `fans` | Registro de fans por modelo (`upsert_fans_batch`). |
| `fan_notes` | Notas internas por `(model_id, fan_platform_id)`, sincronizadas en vivo con Supabase Realtime. |
| `ppv_timeline` / `chat_tips` | Seguimiento de PPV enviados/comprados y propinas detectadas en chat. |
| `publications` / `fan_arrivals` / `dropper_shift_reports` | Actividad de *droppers* (publicaciones y llegadas de fans registradas vía RPCs `record_publication`, `record_fan_arrival` y sus variantes en lote) y reportes agregados por turno. |
| `account_notify_state` / `notified_events` / `notification_history` | Estado de lectura por cuenta, deduplicación de eventos ya avisados e historial reciente del centro de notificaciones. |
| Edge Function `manage-employees` | Alta y actualización segura de cuentas de empleados en Supabase Auth y `profiles`. |

Todas las entidades provenientes de OnlyFans se guardan con su **ID real** mediante *upsert*, evitando duplicar o inflar métricas al sincronizar varias veces.

---

## Reglas del proyecto

Resumen de [`.cursorrules.md`](.cursorrules.md) y [`PRODUCT.md`](PRODUCT.md):

1. **Sin datos falsos:** nada de `Math.random()` para datos de negocio, *mock data* ni simulaciones.
2. **Estados vacíos reales:** si no hay datos se muestra `$0.00`, `0%`, `"No data"`, `"Unknown"`, etc.
3. **Sin métricas duplicadas:** todo lo que viene de OnlyFans se guarda con su ID único y *upsert*.
4. **Sin proxies:** conexión directa en particiones WebView2 aisladas por modelo.
5. **Trabajo modular por fases:** cada entrega debe compilar y ser funcional, sin `TODO` pendientes.
6. **Estilo visual:** CRM tipo Infloww, minimalista, tarjetas limpias con `border-slate-200` y `shadow-sm`, acentos azul y naranja.
