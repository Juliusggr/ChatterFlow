#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const REPO_OWNER = "Juliusggr";
const REPO_NAME = "ChatterFlow";

function printHelp() {
  console.log(`
Uso:
  npm run release -- <version|patch|minor|major> [opciones] ["Notas de la actualización"]
  npm run release:cloud -- <version|patch|minor|major> [opciones] ["Notas de la actualización"]

Opciones:
  --mandatory, --obligatorio   Marca la actualización como obligatoria ([OBLIGATORIO])
  --cloud                      No compila en local: sube versión + tag y deja que GitHub Actions compile y publique
  --bump-only                  Solo actualiza la versión en los archivos del proyecto (usado por CI)
  --allow-dirty                Permite ejecutar aunque haya cambios locales sin confirmar
  --dry-run                    Valida argumentos, versión y claves sin modificar ni subir nada
  -h, --help                   Muestra esta ayuda

Ejemplos:
  npm run release -- 0.5.0 "Mejoras en reportes y sincronización"
  npm run release -- patch --mandatory "Corrección crítica obligatoria"
  npm run release:cloud -- 0.5.0 "Compilado desde GitHub Actions"
`.trim());
}

function parseArgs(argv) {
  let versionSpec = null;
  let mandatory = false;
  let cloud = false;
  let bumpOnly = false;
  let allowDirty = false;
  let dryRun = false;
  const noteParts = [];

  for (const arg of argv) {
    if (arg === "-h" || arg === "--help") {
      printHelp();
      process.exit(0);
    } else if (arg === "--mandatory" || arg === "--obligatorio") {
      mandatory = true;
    } else if (arg === "--cloud") {
      cloud = true;
    } else if (arg === "--bump-only") {
      bumpOnly = true;
    } else if (arg === "--allow-dirty") {
      allowDirty = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg.startsWith("--")) {
      throw new Error(`Opción desconocida: ${arg}. Usa --help para ver las opciones.`);
    } else if (!versionSpec) {
      versionSpec = arg.trim();
    } else {
      noteParts.push(arg);
    }
  }

  return {
    versionSpec,
    mandatory,
    cloud,
    bumpOnly,
    allowDirty,
    dryRun,
    notes: noteParts.join(" ").trim(),
  };
}

function parseSemver(ver) {
  const clean = ver.replace(/^v/i, "").split("-")[0];
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(clean);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function resolveNextVersion(currentVersion, spec) {
  if (!spec) {
    throw new Error(
      `Debes indicar la nueva versión (actual: ${currentVersion}), por ejemplo: npm run release -- patch "Notas"`,
    );
  }
  const base = parseSemver(currentVersion);
  if (!base) {
    throw new Error(`La versión actual (${currentVersion}) no tiene formato X.Y.Z válido.`);
  }
  const [major, minor, patch] = base;
  if (spec === "patch") return `${major}.${minor}.${patch + 1}`;
  if (spec === "minor") return `${major}.${minor + 1}.0`;
  if (spec === "major") return `${major + 1}.0.0`;

  const explicit = spec.replace(/^v/i, "");
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(explicit)) {
    throw new Error(`Versión inválida "${spec}". Usa formato SemVer como 0.5.0, o patch / minor / major.`);
  }
  return explicit;
}

function git(args, options = {}) {
  return execFileSync("git", args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    ...options,
  }).trim();
}

function gitWithIdentity(args, options = {}) {
  let hasEmail = false;
  try {
    hasEmail = Boolean(git(["config", "user.email"]));
  } catch {
    hasEmail = false;
  }
  if (hasEmail) {
    return git(args, options);
  }
  const fallbackName = git(["log", "-1", "--format=%an"]) || "CreatorFloww Release";
  const fallbackEmail = git(["log", "-1", "--format=%ae"]) || "noreply@github.com";
  return git(
    ["-c", `user.name=${fallbackName}`, "-c", `user.email=${fallbackEmail}`, ...args],
    options,
  );
}

function updateVersionFiles(nextVersion) {
  // 1. package.json
  const pkgPath = path.join(ROOT, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  pkg.version = nextVersion;
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");

  // 2. package-lock.json (if present)
  const lockPath = path.join(ROOT, "package-lock.json");
  if (fs.existsSync(lockPath)) {
    const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    lock.version = nextVersion;
    if (lock.packages && lock.packages[""]) {
      lock.packages[""].version = nextVersion;
    }
    fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
  }

  // 3. src-tauri/tauri.conf.json
  const tauriConfPath = path.join(ROOT, "src-tauri", "tauri.conf.json");
  const tauriConf = JSON.parse(fs.readFileSync(tauriConfPath, "utf8"));
  tauriConf.version = nextVersion;
  fs.writeFileSync(tauriConfPath, `${JSON.stringify(tauriConf, null, 2)}\n`, "utf8");

  // 4. src-tauri/Cargo.toml
  const cargoTomlPath = path.join(ROOT, "src-tauri", "Cargo.toml");
  const cargoToml = fs.readFileSync(cargoTomlPath, "utf8");
  const updatedCargoToml = cargoToml.replace(
    /^(\[package\][\s\S]*?^version\s*=\s*")([^"]+)(")/m,
    `$1${nextVersion}$3`,
  );
  fs.writeFileSync(cargoTomlPath, updatedCargoToml, "utf8");

  // 5. src-tauri/Cargo.lock
  const cargoLockPath = path.join(ROOT, "src-tauri", "Cargo.lock");
  if (fs.existsSync(cargoLockPath)) {
    const cargoLock = fs.readFileSync(cargoLockPath, "utf8");
    const updatedCargoLock = cargoLock.replace(
      /(name\s*=\s*"creatorfloww"\r?\nversion\s*=\s*")([^"]+)(")/,
      `$1${nextVersion}$3`,
    );
    fs.writeFileSync(cargoLockPath, updatedCargoLock, "utf8");
  }
}

function loadSigningKey() {
  if (process.env.TAURI_SIGNING_PRIVATE_KEY?.trim()) {
    return process.env.TAURI_SIGNING_PRIVATE_KEY.trim();
  }
  const keyFile =
    process.env.TAURI_SIGNING_PRIVATE_KEY_PATH?.trim() ||
    path.join(os.homedir(), ".tauri", "creatorfloww.key");
  if (!fs.existsSync(keyFile)) {
    throw new Error(
      `No se encontró la clave privada de firma en ${keyFile}.\nDefine TAURI_SIGNING_PRIVATE_KEY o coloca creatorfloww.key en ${path.join(os.homedir(), ".tauri")}.`,
    );
  }
  return fs.readFileSync(keyFile, "utf8").trim();
}

function resolveGitHubToken() {
  const envToken = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "").trim();
  if (envToken) return envToken;

  try {
    const ghToken = execFileSync("gh", ["auth", "token"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (ghToken) return ghToken;
  } catch {
    // gh CLI not installed or not logged in; fall back to Git Credential Manager.
  }

  try {
    const credOut = execFileSync("git", ["credential", "fill"], {
      cwd: ROOT,
      input: "protocol=https\nhost=github.com\n\n",
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
    });
    for (const line of credOut.split(/\r?\n/)) {
      if (line.startsWith("password=")) {
        const token = line.slice("password=".length).trim();
        if (token) return token;
      }
    }
  } catch {
    // Ignore and throw clear error below.
  }

  throw new Error(
    "No se encontró token de GitHub para subir el instalador. Define la variable GITHUB_TOKEN o usa 'npm run release:cloud' para compilar desde GitHub Actions.",
  );
}

async function githubRequest(url, token, init = {}) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(url, {
        ...init,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "User-Agent": `${REPO_NAME}-Release-Script`,
          "X-GitHub-Api-Version": "2022-11-28",
          ...(init.headers || {}),
        },
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(`GitHub API (${response.status}): ${detail || response.statusText}`);
      }
      if (response.status === 204) return null;
      return response.json();
    } catch (err) {
      lastError = err;
      const isHttpError = err instanceof Error && err.message.startsWith("GitHub API (");
      if (isHttpError || attempt === 3) {
        if (err instanceof Error && err.cause) {
          throw new Error(`${err.message} (${String(err.cause)})`);
        }
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, attempt * 1500));
    }
  }
  throw lastError;
}

function findNsisArtifacts(version) {
  const nsisDir = path.join(ROOT, "src-tauri", "target", "release", "bundle", "nsis");
  if (!fs.existsSync(nsisDir)) {
    throw new Error(`No existe la carpeta de salida NSIS: ${nsisDir}`);
  }
  const entries = fs.readdirSync(nsisDir);
  const exeName = entries.find(
    (name) => name.endsWith("-setup.exe") && name.includes(`_${version}_`),
  );
  if (!exeName) {
    throw new Error(
      `No se encontró el instalador NSIS para la versión ${version} en ${nsisDir}. Archivos encontrados: ${entries.join(", ")}`,
    );
  }
  const sigName = `${exeName}.sig`;
  const exePath = path.join(nsisDir, exeName);
  const sigPath = path.join(nsisDir, sigName);
  if (!fs.existsSync(sigPath)) {
    throw new Error(
      `No se generó el archivo de firma ${sigName}. Verifica createUpdaterArtifacts y TAURI_SIGNING_PRIVATE_KEY.`,
    );
  }
  return { nsisDir, exeName, exePath, sigName, sigPath };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const currentVersion = pkg.version;
  const nextVersion = resolveNextVersion(currentVersion, opts.versionSpec);
  const tag = `v${nextVersion}`;

  const rawNotes = opts.notes || `Actualización CreatorFloww ${tag}`;
  const cleanNotes = rawNotes.replace(/^\s*\[(?:OBLIGATORIO|MANDATORY)\]\s*/i, "").trim();
  const finalNotes = opts.mandatory ? `[OBLIGATORIO] ${cleanNotes}` : cleanNotes;

  if (opts.bumpOnly) {
    if (!opts.dryRun) {
      updateVersionFiles(nextVersion);
    }
    console.log(nextVersion);
    return;
  }

  if (!opts.allowDirty) {
    const dirty = git(["status", "--porcelain"]);
    if (dirty) {
      throw new Error(
        "Tienes cambios sin guardar en git. Haz commit primero (o pasa --allow-dirty) antes de publicar una actualización.",
      );
    }
  }

  const existingTags = git(["tag", "-l", tag]);
  if (existingTags) {
    throw new Error(`El tag ${tag} ya existe localmente. Elige un número de versión superior.`);
  }

  console.log(`→ Versión actual : v${currentVersion}`);
  console.log(`→ Nueva versión  : ${tag}${opts.mandatory ? " (OBLIGATORIA)" : ""}`);
  console.log(`→ Modo           : ${opts.cloud ? "GitHub Actions (Nube)" : "Compilación local + subida directa"}`);
  console.log(`→ Notas          : ${finalNotes}`);

  if (opts.cloud) {
    if (opts.dryRun) {
      console.log("✓ Validación dry-run completada (modo nube).");
      return;
    }

    updateVersionFiles(nextVersion);
    git(["add", "package.json", "package-lock.json", "src-tauri/tauri.conf.json", "src-tauri/Cargo.toml", "src-tauri/Cargo.lock"]);
    gitWithIdentity(["commit", "-m", `chore(release): ${tag}`]);
    gitWithIdentity(["tag", "-a", tag, "-m", finalNotes]);
    console.log("→ Subiendo commit y tag a GitHub para iniciar GitHub Actions…");
    git(["push", "origin", "main"]);
    git(["push", "origin", tag]);
    console.log(`✓ Listo. GitHub Actions compilará y publicará ${tag} en:\n  https://github.com/${REPO_OWNER}/${REPO_NAME}/actions`);
    return;
  }

  // Local mode: verify signing key and GitHub API token BEFORE compiling
  const signingKey = loadSigningKey();
  const githubToken = resolveGitHubToken();
  await githubRequest(`https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}`, githubToken);

  if (opts.dryRun) {
    console.log("✓ Validación dry-run completada (clave de firma y acceso a GitHub verificados).");
    return;
  }

  console.log("→ Actualizando versión en archivos del proyecto…");
  updateVersionFiles(nextVersion);

  console.log("→ Compilando y firmando instalador NSIS con Tauri…");
  const npxCmd = process.platform === "win32" ? "npx.cmd" : "npx";
  const buildResult = spawnSync(npxCmd, ["tauri", "build"], {
    cwd: ROOT,
    stdio: "inherit",
    shell: process.platform === "win32",
    env: {
      ...process.env,
      TAURI_SIGNING_PRIVATE_KEY: signingKey,
      TAURI_SIGNING_PRIVATE_KEY_PASSWORD: process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? "",
    },
  });

  if (buildResult.status !== 0) {
    throw new Error(`La compilación de Tauri falló con código ${buildResult.status ?? 1}.`);
  }

  const { nsisDir, exeName, exePath, sigName, sigPath } = findNsisArtifacts(nextVersion);
  const signature = fs.readFileSync(sigPath, "utf8").trim();
  const downloadUrl = `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases/download/${tag}/${encodeURIComponent(exeName)}`;

  const latestManifest = {
    version: nextVersion,
    notes: finalNotes,
    pub_date: new Date().toISOString(),
    platforms: {
      "windows-x86_64": {
        signature,
        url: downloadUrl,
      },
    },
  };

  const latestJsonPath = path.join(nsisDir, "latest.json");
  fs.writeFileSync(latestJsonPath, `${JSON.stringify(latestManifest, null, 2)}\n`, "utf8");

  console.log("→ Confirmando versión y subiendo main a GitHub…");
  const versionFiles = ["package.json", "package-lock.json", "src-tauri/tauri.conf.json", "src-tauri/Cargo.toml", "src-tauri/Cargo.lock"];
  git(["add", ...versionFiles]);
  if (git(["status", "--porcelain", "--", ...versionFiles])) {
    gitWithIdentity(["commit", "-m", `chore(release): ${tag}`]);
    git(["push", "origin", "main"]);
  }
  const headSha = git(["rev-parse", "HEAD"]);

  console.log(`→ Creando Release borrador ${tag} en GitHub…`);
  const draftRelease = await githubRequest(
    `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases`,
    githubToken,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tag_name: tag,
        target_commitish: headSha,
        name: `CreatorFloww ${tag}`,
        body: finalNotes,
        draft: true,
        prerelease: false,
      }),
    },
  );

  const uploadBase = draftRelease.upload_url.replace(/\{\?name,label\}$/, "");
  const assetsToUpload = [
    { name: exeName, filePath: exePath, contentType: "application/vnd.microsoft.portable-executable" },
    { name: sigName, filePath: sigPath, contentType: "text/plain; charset=utf-8" },
    { name: "latest.json", filePath: latestJsonPath, contentType: "application/json" },
  ];

  for (const asset of assetsToUpload) {
    console.log(`  • Subiendo ${asset.name}…`);
    const buffer = fs.readFileSync(asset.filePath);
    await githubRequest(
      `${uploadBase}?name=${encodeURIComponent(asset.name)}`,
      githubToken,
      {
        method: "POST",
        headers: {
          "Content-Type": asset.contentType,
          "Content-Length": String(buffer.byteLength),
        },
        body: buffer,
      },
    );
  }

  console.log("→ Publicando Release en vivo…");
  const published = await githubRequest(
    `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/${draftRelease.id}`,
    githubToken,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ draft: false }),
    },
  );

  git(["fetch", "origin", "--tags"]);
  console.log(`✓ Actualización ${tag} publicada exitosamente:\n  ${published.html_url}`);
}

main().catch((err) => {
  console.error(`\n✗ Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
