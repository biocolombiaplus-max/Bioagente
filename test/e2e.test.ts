/**
 * Prueba de punta a punta: simula a Meta (webhook + Graph API) y a la API de Claude.
 * No usa red externa ni gasta tokens.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";

const APP_SECRET = "test-secret";
const ADMIN = "admin-test-key";
const graphCalls: any[] = [];
const claudeCalls: any[] = [];
let mock: http.Server, app: ChildProcess;
const DB = `data/test-${process.pid}.db`;

function startMock(): Promise<number> {
  mock = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    res.setHeader("Content-Type", "application/json");
    if (req.url?.startsWith("/v1/messages")) {
      claudeCalls.push(body);
      const hadTool = body.messages.some((m: any) => Array.isArray(m.content) && m.content.some((b: any) => b.type === "tool_result"));
      const base = { id: "msg_x", type: "message", role: "assistant", model: body.model, stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 10 } };
      if (!hadTool) {
        return res.end(JSON.stringify({ ...base, stop_reason: "tool_use", content: [
          { type: "tool_use", id: "tu_1", name: "solicitar_cita", input: { nombre_paciente: "Ana Pérez", servicio: "Hemograma", fecha_preferida: "mañana 7am" } },
        ] }));
      }
      return res.end(JSON.stringify({ ...base, stop_reason: "end_turn", content: [{ type: "text", text: "¡Listo Ana! Tu solicitud quedó registrada ✅" }] }));
    }
    graphCalls.push({ url: req.url, body, auth: req.headers.authorization });
    return res.end(JSON.stringify({ messages: [{ id: "wamid.out" + graphCalls.length }] }));
  });
  return new Promise((r) => mock.listen(0, () => r((mock.address() as any).port)));
}

const PORT = 3999;
const base = `http://127.0.0.1:${PORT}`;
const sign = (s: string) => "sha256=" + crypto.createHmac("sha256", APP_SECRET).update(s).digest("hex");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const adminFetch = (p: string, init: RequestInit = {}) =>
  fetch(base + "/api" + p, { ...init, headers: { "Content-Type": "application/json", Authorization: "Bearer " + ADMIN } });

function inbound(id: string, text: string) {
  return JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: {
    metadata: { phone_number_id: "111" }, contacts: [{ wa_id: "573001112233", profile: { name: "Ana" } }],
    messages: [{ id, from: "573001112233", type: "text", text: { body: text } }] } }] }] });
}

before(async () => {
  const mockPort = await startMock();
  app = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    env: { ...process.env, PORT: String(PORT), META_APP_SECRET: APP_SECRET, WEBHOOK_VERIFY_TOKEN: "vt", ADMIN_API_KEY: ADMIN,
      MASTER_KEY: "a".repeat(64), DATABASE_PATH: DB, DEBOUNCE_MS: "300", GRAPH_API_BASE: `http://127.0.0.1:${mockPort}`,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${mockPort}`, ANTHROPIC_API_KEY: "test" },
    stdio: "inherit",
  });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(base + "/health")).ok) return; } catch {} await wait(200); }
  throw new Error("el servidor no arrancó");
});
after(() => { app.kill(); mock.close(); for (const f of [DB, DB + "-wal", DB + "-shm"]) fs.rmSync(f, { force: true }); });

test("verificación del webhook", async () => {
  assert.equal(await (await fetch(base + "/webhook?hub.mode=subscribe&hub.verify_token=vt&hub.challenge=42")).text(), "42");
  assert.equal((await fetch(base + "/webhook?hub.mode=subscribe&hub.verify_token=mal&hub.challenge=42")).status, 403);
});

test("flujo completo: crear cliente, recibir mensaje, IA agenda y responde", async () => {
  let r = await adminFetch("/tenants", { method: "POST", body: JSON.stringify({ id: "lab-demo", name: "Lab Demo", phone_number_id: "111", access_token: "EAAG-secret", business_type: "laboratorio", knowledge: "Hemograma: $25.000" }) });
  assert.equal(r.status, 200);
  const t = await r.json();
  assert.equal(t.access_token_enc, undefined, "nunca exponer el token");

  // firma inválida => 401
  assert.equal((await fetch(base + "/webhook", { method: "POST", body: inbound("wamid.1", "hola"), headers: { "x-hub-signature-256": "sha256=00" } })).status, 401);

  // mismo mensaje dos veces (reintento de Meta) => una sola respuesta
  const body = inbound("wamid.1", "Quiero un hemograma mañana a las 7, soy Ana Pérez");
  for (let i = 0; i < 2; i++) await fetch(base + "/webhook", { method: "POST", body, headers: { "x-hub-signature-256": sign(body) } });
  await wait(1500);

  assert.equal(claudeCalls.length, 2, "una llamada con tool_use y otra final");
  assert.equal(claudeCalls[0].model, "claude-opus-5-5");
  assert.ok(claudeCalls[0].system[0].text.includes("Lab Demo"));
  const sent = graphCalls.filter((c) => c.body.type === "text");
  assert.equal(sent.length, 1, "una sola respuesta (deduplicado)");
  assert.equal(sent[0].body.to, "573001112233");
  assert.equal(sent[0].auth, "Bearer EAAG-secret");
  assert.ok(graphCalls.some((c) => c.body.status === "read" && c.body.typing_indicator), "marca leído + escribiendo");

  const appts = await (await adminFetch("/tenants/lab-demo/appointments")).json();
  assert.equal(appts.length, 1);
  assert.equal(appts[0].service, "Hemograma");
});

test("opt-out y llave de portal restringida", async () => {
  const body = inbound("wamid.2", "BAJA");
  await fetch(base + "/webhook", { method: "POST", body, headers: { "x-hub-signature-256": sign(body) } });
  await wait(500);
  assert.ok(graphCalls.some((c) => c.body.text?.body?.includes("ALTA")));
  const r = await adminFetch("/tenants/lab-demo/template", { method: "POST", body: JSON.stringify({ to: "573001112233", name: "promo", category: "marketing" }) });
  assert.equal(r.status, 409, "no se envía marketing a quien pidió baja");

  const { portal_key } = await (await adminFetch("/tenants/lab-demo/portal-key", { method: "POST" })).json();
  const asClient = (p: string) => fetch(base + "/api" + p, { headers: { Authorization: "Bearer " + portal_key } });
  assert.equal((await asClient("/tenants/lab-demo/stats")).status, 200);
  assert.equal((await asClient("/tenants/otro/stats")).status, 403);
});
