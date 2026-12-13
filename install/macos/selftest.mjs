// Startet Memento wie Claude Desktop und prueft Werkzeuge und Datenbankzugriff.
// node selftest.mjs <claude_desktop_config.json> <serverName>
import { spawn } from "node:child_process"; import fs from "node:fs";
const [cfgPath, name] = process.argv.slice(2);
const s = JSON.parse(fs.readFileSync(cfgPath, "utf8")).mcpServers[name];
if (!s) { console.error(`Server "${name}" nicht in ${cfgPath}`); process.exit(1); }
const child = spawn(s.command, s.args || [], { env: { ...process.env, ...(s.env || {}) } });
let buf = "", err = ""; const pend = new Map(); let id = 0;
child.stdout.on("data", d => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); try { const m = JSON.parse(l); pend.get(m.id)?.(m); } catch {} } });
child.stderr.on("data", d => err += d);
const rpc = (method, params, ms = 60000) => new Promise(r => { const k = ++id; pend.set(k, r); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: k, method, params }) + "\n"); setTimeout(() => r({ error: { message: "TIMEOUT" } }), ms); });
let ok = true; const check = (l, c, i = "") => { console.log(`[${c ? "OK    " : "FEHLER"}] ${l}${i ? ": " + i : ""}`); if (!c) ok = false; };
const init = await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "selftest", version: "1" } });
check("Memento startet", !init.error, init.error?.message);
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
await new Promise(r => setTimeout(r, 3000));
const tools = (await rpc("tools/list", {})).result?.tools?.map(t => t.name) || [];
check("Werkzeuge vorhanden", ["semantic_search", "maintenance_report", "merge_entities"].every(t => tools.includes(t)), `${tools.length} Werkzeuge`);
const r = await rpc("tools/call", { name: "maintenance_report", arguments: {} });
const t = (r.result?.content || []).map(c => c.text).join("");
let rep = null; try { rep = JSON.parse(t); } catch {}
check("Datenbank erreichbar", !!rep?.summary, rep?.summary ? `${rep.summary.currentEntities} Eintraege, ${rep.summary.missingEmbeddings} ohne Embedding` : t.slice(0, 200));
if (!ok) console.log(err.split("\n").filter(l => /ERROR/.test(l)).slice(0, 5).join("\n"));
child.kill(); process.exit(ok ? 0 : 1);
