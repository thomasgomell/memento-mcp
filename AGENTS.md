# Anleitung für KI-Agenten

Diese Datei richtet sich an KI-Agenten (z. B. Claude Code, Claude Desktop mit Terminal-Zugriff),
die dieses Repository für einen Nutzer installieren sollen. Menschen lesen besser
[install/macos/README.md](install/macos/README.md).

## Aufgabe: Memento MCP mit relate auf macOS installieren

Der Installer `install/macos/install.sh` erledigt alles. Er läuft ohne Rückfragen, wenn alle
nötigen Werte als Umgebungsvariablen gesetzt sind; fehlt ohne Terminal ein Wert, bricht er mit
`FEHLER: Nicht-interaktiver Aufruf: Umgebungsvariable … fehlt` ab.

### 1. Vorher beim Nutzer klären (nicht raten)

1. **Embedding-Anbieter:** `azure`, `openai` oder `ollama`.
   - Azure: Endpunkt (`https://<resource>.openai.azure.com`), Deployment-Name
     (Standard `text-embedding-3-large`) und API-Key.
   - OpenAI: API-Key.
   - Ollama: keine Zugangsdaten; Ollama muss laufen (`brew install ollama`,
     `ollama pull qwen3-embedding:8b`).
2. **Vorhandenes Brain übernehmen?** Wenn ja: Pfad zur `.rl`-Datei. Dann muss derselbe
   Anbieter mit demselben Modell gewählt werden wie auf dem bisherigen Rechner.
3. **Servername** in Claude Desktop (Standard `memento-mcp-privat`). Existiert dort schon ein
   anderer Server mit diesem Namen, nachfragen.

Schlüssel nur als Umgebungsvariable an den Installer geben. Nicht in Dateien im Repository
schreiben, nicht committen, nicht in der Antwort wiederholen.

### 2. Voraussetzungen prüfen

```bash
sw_vers -productVersion        # macOS
node -v                        # muss v20 oder neuer sein
```

Fehlt Node.js: den Nutzer fragen, ob es installiert werden darf (`brew install node`; fehlt
auch Homebrew, auf <https://brew.sh> bzw. <https://nodejs.org> verweisen).

### 3. Installieren

Aus dem Wurzelverzeichnis des geklonten Repositorys, in **einem** Befehl, damit die Werte nur
für diesen Aufruf gelten:

```bash
EMBEDDING_PROVIDER=azure \
AZURE_OPENAI_ENDPOINT='https://<resource>.openai.azure.com' \
AZURE_OPENAI_EMBEDDING_DEPLOYMENT='text-embedding-3-large' \
AZURE_OPENAI_API_KEY='<key>' \
./install/macos/install.sh [--import /pfad/zu/brain.rl] [--name memento-mcp-privat]
```

Für OpenAI statt der Azure-Variablen `EMBEDDING_PROVIDER=openai OPENAI_API_KEY='<key>'`, für
Ollama nur `EMBEDDING_PROVIDER=ollama`. Die Installation dauert einige Minuten (npm, Build).

### 4. Ergebnis prüfen

Erfolgreich, wenn die Ausgabe mit `== Fertig` endet und der Selbsttest drei `[OK    ]`-Zeilen
zeigt (Memento startet, Werkzeuge vorhanden, Datenbank erreichbar).

Bei Fehlern:

- `~/Library/Logs/memento-relate.log` (relate)
- `launchctl print gui/$(id -u)/de.migraven.memento-relate | head -20` (Dienst)
- `nc -z 127.0.0.1 7690 && echo erreichbar` (Bolt-Port)
- Port belegt: erneut mit `--bolt-port`/`--http-port` installieren.

Der Installer ist wiederholbar: erneut ausführen ist der normale Weg für Reparatur und Update.

### 5. Claude Desktop neu starten

Den **Nutzer bitten**, Claude Desktop mit Cmd+Q zu beenden und neu zu starten. Nicht selbst
beenden: Läuft der Agent in Claude Desktop, beendet er sonst seine eigene Sitzung.

Nach dem Neustart prüfen: Das Werkzeug `semantic_search` des neuen Servers liefert Treffer mit
den Feldern `score`, `vectorScore`, `keywordScore` und `matchedBy`.

### Nicht tun

- `uninstall.sh --purge` oder Löschen von `brain.rl` nur auf ausdrücklichen Wunsch – das
  entfernt das gesamte Brain.
- Andere Einträge in `claude_desktop_config.json` nicht verändern (der Installer ändert nur
  den eigenen Server und legt vorher ein Backup an).
- relate nicht auf einer anderen Adresse als `127.0.0.1` betreiben.

## Weitere Aufgaben

| Aufgabe | Befehl |
|---|---|
| Update | `git pull && ./install/macos/install.sh` (mit denselben Variablen) |
| Dienst neu starten | `launchctl kickstart -k gui/$(id -u)/de.migraven.memento-relate` |
| Deinstallieren (Brain bleibt) | `./install/macos/uninstall.sh` |
| Sicherung | Dienst stoppen (`launchctl bootout gui/$(id -u)/de.migraven.memento-relate`), `~/Library/Application Support/memento-mcp-migraven/brain.rl` kopieren, Installer erneut ausführen |
