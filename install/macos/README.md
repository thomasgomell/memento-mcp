# Installation auf macOS

Installiert Memento MCP (migRaven-Erweiterung) zusammen mit der Graphdatenbank
[relate](https://relatedb.ai) als unsichtbaren Hintergrunddienst und trägt den Server
in Claude Desktop ein. Getestet für Apple Silicon und Intel.

## Voraussetzungen

- macOS mit Claude Desktop
- Node.js 20 oder neuer: `brew install node` oder <https://nodejs.org>
- ein Embedding-Zugang: Azure OpenAI / Azure AI Foundry, OpenAI oder lokal Ollama

## Installation

```bash
git clone https://github.com/thomasgomell/memento-mcp.git
cd memento-mcp
./install/macos/install.sh
```

Der Installer

1. baut Memento nach `~/Library/Application Support/memento-mcp-migraven/app`,
2. installiert relate über den offiziellen Installer nach `~/.local/bin/relate`
   (der Installer prüft Signatur und Prüfsumme),
3. legt die Datenbank `~/Library/Application Support/memento-mcp-migraven/brain.rl` an
   oder übernimmt eine vorhandene,
4. richtet relate als launchd-Dienst ein (`de.migraven.memento-relate`): startet bei der
   Anmeldung, läuft ohne Fenster, nur auf `127.0.0.1`, mit zufällig erzeugtem Passwort,
5. fragt den Embedding-Anbieter und die Zugangsdaten ab,
6. trägt den Server in `~/Library/Application Support/Claude/claude_desktop_config.json`
   ein (vorher wird ein Backup angelegt),
7. prüft mit einem Selbsttest, ob Memento startet und die Datenbank erreicht.

Danach Claude Desktop mit **Cmd+Q** beenden und neu starten.

## Vorhandenes Brain übernehmen (z. B. von Windows)

Die relate-Datenbankdatei (`.rl`) ist plattformunabhängig. Auf dem bisherigen Rechner
relate kurz beenden, die Datei kopieren und auf dem Mac importieren:

```bash
./install/macos/install.sh --import ~/Downloads/privatbrain.rl
```

Wichtig: denselben Embedding-Anbieter und dasselbe Modell wie bisher wählen, sonst passen
neue Suchanfragen nicht zu den gespeicherten Vektoren.

## Optionen

| Option / Variable | Standard | Bedeutung |
|---|---|---|
| `--import <datei>` | – | vorhandene `.rl`-Datenbank übernehmen |
| `--name <name>` / `SERVER_NAME` | `memento-mcp-privat` | Name des Servers in Claude Desktop |
| `--bolt-port` / `BOLT_PORT` | `7690` | Bolt-Port von relate |
| `--http-port` / `HTTP_PORT` | `7477` | HTTP-Port von relate |
| `EMBEDDING_PROVIDER` | Abfrage | `azure`, `openai` oder `ollama` |
| `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_EMBEDDING_DEPLOYMENT` | Abfrage | für Azure |
| `OPENAI_API_KEY` | Abfrage | für OpenAI |
| `RELATE_PASSWORD` | zufällig | eigenes Passwort für relate |

Sind die Variablen gesetzt, läuft der Installer ohne Rückfragen. Ohne Terminal (z. B. durch
einen KI-Agenten aufgerufen) bricht er bei einem fehlenden Wert mit dem Namen der Variable ab;
siehe [AGENTS.md](../../AGENTS.md).

## Betrieb

- Status: `launchctl print gui/$(id -u)/de.migraven.memento-relate | head`
- Log: `~/Library/Logs/memento-relate.log`
- Neustart des Dienstes: `launchctl kickstart -k gui/$(id -u)/de.migraven.memento-relate`
- Update: Repository aktualisieren (`git pull`) und `./install/macos/install.sh` erneut
  ausführen. Datenbank und Passwort bleiben erhalten; relate wird auf die neueste Version
  gebracht.
- Sicherung: Dienst stoppen (`launchctl bootout gui/$(id -u)/de.migraven.memento-relate`),
  `brain.rl` kopieren, Dienst wieder starten (Installer erneut ausführen oder
  `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/de.migraven.memento-relate.plist`).

## Deinstallation

```bash
./install/macos/uninstall.sh            # Datenbank bleibt erhalten
./install/macos/uninstall.sh --purge    # löscht auch Datenbank und Passwort
```
