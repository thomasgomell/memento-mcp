#!/usr/bin/env bash
# Entfernt Memento MCP (migRaven) und den relate-Hintergrunddienst.
# Die Datenbank bleibt erhalten, ausser mit --purge.
#   ./install/macos/uninstall.sh [--name memento-mcp-privat] [--purge]
set -euo pipefail
SERVER_NAME="${SERVER_NAME:-memento-mcp-privat}"; PURGE=0
while [[ $# -gt 0 ]]; do case "$1" in --name) SERVER_NAME="$2"; shift 2 ;; --purge) PURGE=1; shift ;; *) echo "Unbekannte Option: $1"; exit 1 ;; esac; done
BASE="$HOME/Library/Application Support/memento-mcp-migraven"
LABEL="de.migraven.memento-relate"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
CLAUDE_CFG="$HOME/Library/Application Support/Claude/claude_desktop_config.json"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$PLIST"; echo "Hintergrunddienst entfernt."
if [[ -f "$CLAUDE_CFG" ]]; then
  cp "$CLAUDE_CFG" "$CLAUDE_CFG.backup-$(date +%Y%m%d-%H%M%S)"
  CLAUDE_CFG="$CLAUDE_CFG" SERVER_NAME="$SERVER_NAME" node -e '
    const fs=require("fs"),p=process.env.CLAUDE_CFG,c=JSON.parse(fs.readFileSync(p,"utf8"));
    if (c.mcpServers) delete c.mcpServers[process.env.SERVER_NAME];
    fs.writeFileSync(p, JSON.stringify(c,null,2));'
  echo "Eintrag \"$SERVER_NAME\" aus der Claude-Konfiguration entfernt (Backup angelegt)."
fi
rm -rf "$BASE/app"; echo "Programmdateien entfernt."
if (( PURGE )); then rm -rf "$BASE"; echo "Datenbank und Zugangsdaten geloescht."; else echo "Datenbank bleibt erhalten: $BASE/brain.rl"; fi
echo "relate selbst (~/.local/bin/relate) bleibt installiert; entfernen mit: rm ~/.local/bin/relate"
