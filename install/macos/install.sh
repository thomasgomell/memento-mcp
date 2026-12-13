#!/usr/bin/env bash
# Memento MCP (migRaven) + relate - Installation auf macOS
#
# Installiert:
#   - Memento MCP aus diesem Repository (gebaut nach ~/Library/Application Support/memento-mcp-migraven/app)
#   - relate (offizieller Installer, ~/.local/bin/relate)
#   - relate als Hintergrunddienst (launchd, startet bei Anmeldung, ohne Fenster)
#   - Eintrag in der Claude-Desktop-Konfiguration
#
# Aufruf (aus dem geklonten Repository):
#   ./install/macos/install.sh [--import /pfad/zu/brain.rl] [--name memento-mcp-privat]
#
# Ohne Rueckfragen (z. B. fuer Skripte): Werte als Umgebungsvariablen setzen, siehe README.md.
set -euo pipefail

# ---------- Einstellungen ----------
SERVER_NAME="${SERVER_NAME:-memento-mcp-privat}"
BOLT_PORT="${BOLT_PORT:-7690}"
HTTP_PORT="${HTTP_PORT:-7477}"
IMPORT_DB=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --import) IMPORT_DB="$2"; shift 2 ;;
    --name) SERVER_NAME="$2"; shift 2 ;;
    --bolt-port) BOLT_PORT="$2"; shift 2 ;;
    --http-port) HTTP_PORT="$2"; shift 2 ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "Unbekannte Option: $1"; exit 1 ;;
  esac
done

REPO_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
BASE="$HOME/Library/Application Support/memento-mcp-migraven"
APP_DIR="$BASE/app"
DB_FILE="$BASE/brain.rl"
LOG_DIR="$HOME/Library/Logs"
LABEL="de.migraven.memento-relate"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
CLAUDE_CFG="$HOME/Library/Application Support/Claude/claude_desktop_config.json"
RELATE="$HOME/.local/bin/relate"

step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
fail() { printf '\nFEHLER: %s\n' "$*" >&2; exit 1; }
# ask VAR "Frage" [standard] [geheim]: nutzt die Umgebungsvariable, fragt sonst im Terminal,
# ohne Terminal (z. B. KI-Agent) bricht es mit dem Namen der fehlenden Variable ab.
ask() {
  local var="$1" prompt="$2" def="${3:-}" secret="${4:-}" val="${!1:-}"
  if [[ -z "$val" ]]; then
    if [[ -t 0 ]]; then
      if [[ -n "$secret" ]]; then read -r -s -p "$prompt: " val; echo; else read -r -p "$prompt${def:+ [$def]}: " val; fi
    elif [[ -z "$def" ]]; then
      fail "Nicht-interaktiver Aufruf: Umgebungsvariable $var fehlt ($prompt)."
    fi
  fi
  val="${val:-$def}"
  [[ -n "$val" ]] || fail "$var darf nicht leer sein."
  printf -v "$var" '%s' "$val"; export "$var"
}

# ---------- 1) Voraussetzungen ----------
step "1) Voraussetzungen pruefen"
[[ "$(uname -s)" == "Darwin" ]] || fail "Dieses Skript ist fuer macOS."
echo "macOS $(sw_vers -productVersion), $(uname -m)"
NODE="$(command -v node || true)"
[[ -n "$NODE" ]] || fail "Node.js fehlt. Installieren mit: brew install node  (oder https://nodejs.org, Version 20 oder neuer)"
NODE_MAJOR="$("$NODE" -p 'process.versions.node.split(".")[0]')"
(( NODE_MAJOR >= 20 )) || fail "Node.js $NODE_MAJOR ist zu alt, benoetigt wird 20 oder neuer."
command -v npm >/dev/null || fail "npm fehlt (gehoert zu Node.js)."
command -v curl >/dev/null || fail "curl fehlt."
echo "Node.js: $NODE ($("$NODE" --version))"

# ---------- 2) Memento bauen ----------
step "2) Memento MCP bauen"
mkdir -p "$APP_DIR"
rsync -a --delete --exclude node_modules --exclude .git --exclude dist "$REPO_DIR/" "$APP_DIR/"
( cd "$APP_DIR" && npm ci --no-audit --no-fund && npm run build )
[[ -f "$APP_DIR/dist/index.js" ]] || fail "Build fehlgeschlagen: $APP_DIR/dist/index.js fehlt."
echo "Memento: $APP_DIR/dist/index.js"

# ---------- 3) relate installieren ----------
step "3) relate installieren (offizieller Installer, prueft Signatur)"
curl -fsSL https://relatedb.ai/install.sh | sh
[[ -x "$RELATE" ]] || RELATE="$(command -v relate || true)"
[[ -x "$RELATE" ]] || fail "relate wurde nicht gefunden (erwartet: ~/.local/bin/relate)."
"$RELATE" --version | head -1

# ---------- 4) Datenbank ----------
step "4) Datenbank"
mkdir -p "$BASE"
if [[ -n "$IMPORT_DB" ]]; then
  [[ -f "$IMPORT_DB" ]] || fail "Importdatei nicht gefunden: $IMPORT_DB"
  if [[ -f "$DB_FILE" ]]; then cp "$DB_FILE" "$DB_FILE.backup-$(date +%Y%m%d-%H%M%S)"; echo "Bestehende Datenbank gesichert."; fi
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  cp "$IMPORT_DB" "$DB_FILE"
  echo "Importiert: $IMPORT_DB -> $DB_FILE"
elif [[ -f "$DB_FILE" ]]; then
  echo "Bestehende Datenbank wird weiter genutzt: $DB_FILE"
else
  echo "Neue, leere Datenbank: $DB_FILE (wird beim ersten Start angelegt)"
fi

# Zugangsdaten fuer relate (nur lokal, 127.0.0.1)
SECRET_FILE="$BASE/relate.secret"
if [[ -n "${RELATE_PASSWORD:-}" ]]; then
  printf '%s' "$RELATE_PASSWORD" > "$SECRET_FILE"
elif [[ ! -f "$SECRET_FILE" ]]; then
  # relate prueft das Passwort beim Start (RELATE_AUTH), es steckt nicht in der Datenbank
  openssl rand -hex 16 | tr -d '\n' > "$SECRET_FILE"
fi
chmod 600 "$SECRET_FILE"
RELATE_PASSWORD="$(cat "$SECRET_FILE")"

# ---------- 5) Hintergrunddienst ----------
step "5) relate als Hintergrunddienst (launchd)"
mkdir -p "$(dirname "$PLIST")" "$LOG_DIR"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$RELATE</string><string>serve</string>
    <string>--database</string><string>$DB_FILE</string>
    <string>--host</string><string>127.0.0.1</string>
    <string>--bolt</string><string>$BOLT_PORT</string>
    <string>--http</string><string>$HTTP_PORT</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict><key>RELATE_AUTH</key><string>relate:$RELATE_PASSWORD</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$LOG_DIR/memento-relate.log</string>
  <key>StandardErrorPath</key><string>$LOG_DIR/memento-relate.log</string>
</dict>
</plist>
PL
chmod 600 "$PLIST"
launchctl bootstrap "gui/$(id -u)" "$PLIST"
for i in $(seq 1 30); do nc -z 127.0.0.1 "$BOLT_PORT" 2>/dev/null && break; sleep 1; done
nc -z 127.0.0.1 "$BOLT_PORT" || fail "relate startet nicht. Log: $LOG_DIR/memento-relate.log"
echo "relate laeuft auf bolt://127.0.0.1:$BOLT_PORT (Log: $LOG_DIR/memento-relate.log)"

# ---------- 6) Embeddings ----------
step "6) Embedding-Anbieter"
PROVIDER="${EMBEDDING_PROVIDER:-}"
if [[ -z "$PROVIDER" ]]; then
  [[ -t 0 ]] || fail "Nicht-interaktiver Aufruf: EMBEDDING_PROVIDER fehlt (azure, openai oder ollama)."
  echo "  [1] Azure OpenAI / Azure AI Foundry (text-embedding-3-large, 3072 Dim.)"
  echo "  [2] OpenAI (text-embedding-3-large, 3072 Dim.)"
  echo "  [3] Ollama lokal (qwen3-embedding:8b, gekuerzt auf 3072 Dim.)"
  read -r -p "Auswahl [1]: " C
  case "${C:-1}" in 1) PROVIDER=azure ;; 2) PROVIDER=openai ;; 3) PROVIDER=ollama ;; *) fail "Ungueltige Auswahl." ;; esac
fi
echo "Anbieter: $PROVIDER"
echo "Wichtig: Bei importierter Datenbank denselben Anbieter und dasselbe Modell wie bisher verwenden."
case "$PROVIDER" in
  azure)
    ask AZURE_OPENAI_ENDPOINT "Azure-Endpunkt (https://<resource>.openai.azure.com)"
    ask AZURE_OPENAI_EMBEDDING_DEPLOYMENT "Deployment-Name" "text-embedding-3-large"
    ask AZURE_OPENAI_API_KEY "Azure API-Key" "" secret ;;
  openai)
    ask OPENAI_API_KEY "OpenAI API-Key" "" secret ;;
  ollama)
    command -v ollama >/dev/null || echo "Hinweis: Ollama ist nicht installiert (brew install ollama). Danach: ollama pull qwen3-embedding:8b" ;;
  *) fail "Unbekannter Anbieter: $PROVIDER (erlaubt: azure, openai, ollama)" ;;
esac
export PROVIDER

# ---------- 7) Claude Desktop konfigurieren ----------
step "7) Claude Desktop konfigurieren"
mkdir -p "$(dirname "$CLAUDE_CFG")"
[[ -f "$CLAUDE_CFG" ]] && cp "$CLAUDE_CFG" "$CLAUDE_CFG.backup-$(date +%Y%m%d-%H%M%S)" && echo "Backup der Konfiguration angelegt."
export CLAUDE_CFG SERVER_NAME NODE APP_DIR BOLT_PORT RELATE_PASSWORD
"$NODE" - <<'JS'
const fs = require("fs");
const p = process.env.CLAUDE_CFG;
let cfg = {};
if (fs.existsSync(p)) { const t = fs.readFileSync(p, "utf8").trim(); if (t) cfg = JSON.parse(t); }
cfg.mcpServers = cfg.mcpServers || {};
const old = cfg.mcpServers[process.env.SERVER_NAME]?.env || {};
const env = {
  NEO4J_URI: `bolt://localhost:${process.env.BOLT_PORT}`,
  NEO4J_USERNAME: "relate",
  NEO4J_PASSWORD: process.env.RELATE_PASSWORD,
  NEO4J_DATABASE: "neo4j",
  NEO4J_VECTOR_DIMENSIONS: "3072",
  // eigene Zusatzeinstellungen eines frueheren Eintrags behalten
  ...Object.fromEntries(Object.entries(old).filter(([k]) => k.startsWith("MEMENTO_"))),
};
const P = process.env.PROVIDER;
if (P === "azure") Object.assign(env, { EMBEDDING_PROVIDER: "azure", AZURE_OPENAI_ENDPOINT: process.env.AZURE_OPENAI_ENDPOINT.replace(/\/+$/, ""), AZURE_OPENAI_API_KEY: process.env.AZURE_OPENAI_API_KEY, AZURE_OPENAI_EMBEDDING_DEPLOYMENT: process.env.AZURE_OPENAI_EMBEDDING_DEPLOYMENT });
if (P === "openai") Object.assign(env, { OPENAI_API_KEY: process.env.OPENAI_API_KEY, OPENAI_EMBEDDING_MODEL: "text-embedding-3-large" });
if (P === "ollama") Object.assign(env, { EMBEDDING_PROVIDER: "ollama", OLLAMA_BASE_URL: "http://localhost:11434", OLLAMA_EMBEDDING_MODEL: "qwen3-embedding:8b", OLLAMA_EMBEDDING_TRUNCATE: "true" });
cfg.mcpServers[process.env.SERVER_NAME] = { command: process.env.NODE, args: [`${process.env.APP_DIR}/dist/index.js`], env };
fs.writeFileSync(p, JSON.stringify(cfg, null, 2));
fs.chmodSync(p, 0o600);
console.log(`Eintrag "${process.env.SERVER_NAME}" gespeichert in ${p}`);
JS

# ---------- 8) Selbsttest ----------
step "8) Selbsttest"
"$NODE" "$REPO_DIR/install/macos/selftest.mjs" "$CLAUDE_CFG" "$SERVER_NAME" || fail "Selbsttest fehlgeschlagen."

step "Fertig"
echo "Claude Desktop jetzt komplett beenden (Cmd+Q) und neu starten."
echo "Deinstallation: ./install/macos/uninstall.sh"
