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
const geminiCalls: any[] = [];
const kapsoCalls: any[] = [];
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
    if (req.url?.includes(":generateContent")) {
      geminiCalls.push({ url: req.url, body, key: req.headers["x-goog-api-key"] });
      if (req.headers["x-goog-api-key"] === "AIzaSinCupo000000000000000000000000000") { res.statusCode = 429; return res.end(JSON.stringify({ error: { code: 429, message: "You exceeded your current quota", status: "RESOURCE_EXHAUSTED" } })); }
      if (req.headers["x-goog-api-key"] === "AIzaRespaldo0000000000000000000000000") return res.end(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "OK" }] }, finishReason: "STOP" }] }));
      if (JSON.stringify(body.contents ?? "").includes("Responde solo: OK")) { res.statusCode = 429; return res.end(JSON.stringify({ error: { code: 429, message: "Resource has been exhausted (e.g. check quota).", status: "RESOURCE_EXHAUSTED" } })); }
      // Transcripción / descripción de archivos (sin herramientas ni JSON)
      if (!body.tools && body.generationConfig?.responseMimeType !== "application/json" && body.contents?.[0]?.parts?.some((p: any) => p.inlineData)) {
        const audio = body.contents[0].parts.some((p: any) => p.inlineData?.mimeType?.startsWith("audio/"));
        return res.end(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: audio ? "Hola, ¿tienen la sandalia en talla 38?" : "Sandalia de tacón bajo color nude con tiras cruzadas" }] }, finishReason: "STOP" }] }));
      }
      if (JSON.stringify(body.contents ?? "").includes("analista comercial")) {
        return res.end(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: JSON.stringify({ etapa: "negociacion", puntaje: 78, temperatura: "caliente", resumen: "Busca 2 pares de tenis talla 38 al detal, envío a Cali", siguiente_paso: "Enviar datos de pago", valor: 169900 }) }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 60, candidatesTokenCount: 30 } }));
      }
      if (JSON.stringify(body.contents ?? "").includes("entrena al asistente")) {
        return res.end(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: JSON.stringify({ aprendizajes: "TONO Y ESTILO\n• Saluda con calidez y se presenta por su nombre.\nCÓMO CIERRA VENTAS\n• Ofrece separar el par para hoy.", resumen: "Aprendió el saludo del equipo." }) }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 40 } }));
      }
      if (body.generationConfig?.responseMimeType === "application/json") {
        return res.end(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: JSON.stringify({ respuestas: ["¡Hola! Sí tenemos ese modelo 👟", "Claro, ¿qué talla buscas?", "¿Te lo separo para hoy?"] }) }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20 } }));
      }
      // Demo de la landing (sin herramientas): responde con texto
      if (!body.tools && /DEMOSTRACIÓN|asesor comercial virtual/.test(JSON.stringify(body.systemInstruction ?? ""))) {
        return res.end(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "El *hemograma* cuesta $25.000 🩸 ¿Te lo agendo?" }] }, finishReason: "STOP" }] }));
      }
      const hadTool = body.contents.some((c: any) => c.parts?.some((p: any) => p.functionResponse));
      const convo = JSON.stringify(body.contents ?? "");
      if (convo.includes("negros en talla 40")) {
        const parts = hadTool ? [{ text: "Déjame confirmarlo con el equipo y en breve te escribimos 💕" }]
          : [{ functionCall: { id: "fc_l", name: "etiquetar_conversacion", args: { etiqueta: "disponibilidad", detalle: "Confirmar tenis negros talla 40" } }, thoughtSignature: "c2ln" }];
        return res.end(JSON.stringify({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] }));
      }
      if (convo.includes("prueba sin texto")) {
        const parts = convo.includes("el cliente está esperando") ? [{ text: "¡Hola! Claro, te comparto el catálogo 👟" }] : [{ text: "Pensando qué responder…", thought: true }];
        return res.end(JSON.stringify({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] }));
      }
      if (convo.includes("muéstrame el hemograma")) {
        const parts = hadTool ? [{ text: "¿Te lo agendo para mañana? 🩸" }]
          : [{ functionCall: { id: "fc_p", name: "enviar_producto", args: { referencias: ["HEM-01"] } }, thoughtSignature: "c2ln" }];
        return res.end(JSON.stringify({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] }));
      }
      if (convo.includes("sandalia dorada")) {
        return res.end(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "¡Qué linda elección! En un momento una de nuestras asesoras te confirma si queda en tu talla ✨" }] }, finishReason: "STOP" }] }));
      }
      const parts = hadTool
        ? [{ text: "¡Perfecto Luis! Tu solicitud de glicemia quedó registrada ✅" }]
        : [{ functionCall: { id: "fc_1", name: "solicitar_cita", args: { nombre_paciente: "Luis Gómez", servicio: "Glicemia", fecha_preferida: "viernes" } }, thoughtSignature: "c2ln" }];
      return res.end(JSON.stringify({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] }));
    }
    // ---- Kapso (API de plataforma) ----
    if (req.url?.startsWith("/platform/v1")) {
      kapsoCalls.push({ url: req.url, body, key: req.headers["x-api-key"], method: req.method });
      if (req.headers["x-api-key"] !== "kapso-key") { res.statusCode = 401; return res.end(JSON.stringify({ error: "unauthorized" })); }
      if (req.url.startsWith("/platform/v1/customers?external_customer_id=spa-kapso")) return res.end(JSON.stringify({ data: [] }));
      if (req.url.startsWith("/platform/v1/customers?external_customer_id=lab-existente")) return res.end(JSON.stringify({ data: [{ id: "cus-1", external_customer_id: "lab-existente" }] }));
      if (req.url === "/platform/v1/customers") return res.end(JSON.stringify({ data: { id: "cus-1", name: body.customer.name } }));
      if (req.url === "/platform/v1/customers/cus-1/setup_links") return res.end(JSON.stringify({ data: { url: "https://setup.kapso.ai/s/abc", expires_at: "2027-01-01T00:00:00Z" } }));
      if (req.url.startsWith("/platform/v1/whatsapp/phone_numbers?customer_id=cus-1")) return res.end(JSON.stringify({ data: [{ phone_number_id: "777" }] }));
      if (req.url === "/platform/v1/whatsapp/phone_numbers/777/webhooks" && req.method === "GET") {
        // Tras crearlo, Kapso lo "pausa" (simula fallos de entrega) para probar que el diagnóstico lo reactiva
        const made = kapsoCalls.some((x) => x.url === "/platform/v1/whatsapp/phone_numbers/777/webhooks" && x.method === "POST");
        return res.end(JSON.stringify({ data: made ? [{ id: "wh-1", kind: "meta", url: "http://localhost:3000/webhook/kapso", active: false }, { id: "wh-2", kind: "kapso", url: "http://localhost:3000/webhook/kapso", active: true }] : [] }));
      }
      if (req.url.startsWith("/platform/v1/whatsapp/phone_numbers/777/webhooks/")) return res.end(JSON.stringify({ data: { id: "wh-1" } }));
      if (req.url === "/platform/v1/whatsapp/accounts/waba-7/funding") return res.end(JSON.stringify({ data: { status: "funded", paid_messages: kapsoNoCredits ? { paused: true, reasons: ["service_credits_exhausted"] } : { paused: false, reasons: [] } } }));
      if (req.url.startsWith("/platform/v1/webhook_deliveries")) return res.end(JSON.stringify({ data: [{ phone_number_id: "777", status: "failed", response_status: 401, created_at: "2026-12-29T18:03:00Z" }] }));
      if (req.url === "/platform/v1/whatsapp/phone_numbers/777/webhooks") return res.end(JSON.stringify({ data: { id: "wh-1" } }));
      if (req.url === "/platform/v1/whatsapp/phone_numbers/777") return res.end(JSON.stringify({ data: { phone_number_id: "777", customer_id: "cus-1", business_account_id: "waba-7", is_coexistence: true, display_phone_number: "+57 310 777 0000" } }));
      // Reconexión: el registro viejo (777) perdió el acceso en Meta y Kapso creó otro (779) sin asociarlo al cliente
      if (req.url === "/platform/v1/whatsapp/phone_numbers?per_page=100") return res.end(JSON.stringify({ data: kapsoReconnected
        ? [{ phone_number_id: "777", display_phone_number: "+57 310 777 0000", created_at: "2026-12-01T00:00:00Z" }, { phone_number_id: "779", display_phone_number: "+57 310 777 0000", created_at: "2026-12-29T19:00:00Z" }]
        : [{ phone_number_id: "777", display_phone_number: "+57 310 777 0000" }] }));
      if (req.url === "/platform/v1/whatsapp/phone_numbers/779") return res.end(JSON.stringify({ data: { phone_number_id: "779", customer_id: null, business_account_id: "waba-9", is_coexistence: true, display_phone_number: "+57 310 777 0000" } }));
      if (req.url?.startsWith("/platform/v1/whatsapp/phone_numbers/779/webhooks")) return res.end(JSON.stringify({ data: req.method === "GET" ? [] : { id: "wh-9" } }));
      if (req.url === "/platform/v1/whatsapp/phone_numbers/888") return res.end(JSON.stringify({ data: { phone_number_id: "888", customer_id: "otro-cliente" } }));
      res.statusCode = 404; return res.end("{}");
    }
    // Descarga de archivos de WhatsApp (fotos y audios)
    if (req.method === "GET" && /\/media-(img|aud)\d$/.test(req.url ?? "")) {
      const kind = req.url!.includes("img") ? "image/jpeg" : "audio/ogg";
      return res.end(JSON.stringify({ url: `http://127.0.0.1:${(mock.address() as any).port}/file-${kind.replace("/", "-")}`, mime_type: kind }));
    }
    if (req.method === "GET" && req.url?.startsWith("/file-")) { res.setHeader("Content-Type", "application/octet-stream"); return res.end(Buffer.from("fake-bytes")); }
    // Historial en Kapso: este número ya conversaba antes de conectar
    if (req.method === "GET" && req.url?.includes("/conversations?phone_number=573160000009")) return res.end(JSON.stringify({ data: [{ id: "cv-old", created_at: "2020-01-01T00:00:00.000Z" }] }));
    if (req.method === "GET" && (req.url?.includes("/conversations?") || req.url?.includes("/messages?conversation_id="))) return res.end(JSON.stringify({ data: [] }));
    graphCalls.push({ url: req.url, body, auth: req.headers.authorization, apiKey: req.headers["x-api-key"], method: req.method });
    if (kapsoReconnected && req.url?.startsWith("/meta/whatsapp/v24.0/777?")) { res.statusCode = 400; return res.end(JSON.stringify({ error: { code: 100, message: "Unsupported get request. Object with ID '777' does not exist, cannot be loaded due to missing permissions" } })); }
    if (body?.type === "template" && body?.to === "593999000777") { res.statusCode = 400; return res.end(JSON.stringify({ error: { code: 132001, message: "Template name does not exist in the translation" } })); }
    if (req.url?.includes("/product_catalogs")) return res.end(JSON.stringify({ data: [{ id: "98765432101", name: "Catálogo Lab" }] }));
    if (req.url?.startsWith("/v") && req.url.includes("/98765432101/products")) return res.end(JSON.stringify({ data: [
      { id: "1", retailer_id: "HEM-01", name: "Hemograma completo", price: "$25.000", image_url: "https://cdn.example.com/hem.jpg", availability: "in stock", visibility: "published" },
      { id: "2", retailer_id: "LIP-02", name: "Perfil lipídico", price: "$45.000", image_url: "https://cdn.example.com/lip.jpg", availability: "out of stock", visibility: "published" },
      { id: "3", retailer_id: "OCULTO", name: "Oculto", price: "$1", visibility: "hidden" },
    ] }));
    if (req.url?.includes("/oauth/access_token")) return res.end(JSON.stringify({ access_token: "EAAI-integration-token", token_type: "bearer" }));
    if (req.url?.includes("/message_templates") && req.method === "GET") return res.end(JSON.stringify({ data: [{ name: "recordatorio_cita", status: "APPROVED", category: "UTILITY", language: "es", components: [{ type: "BODY", text: "Hola {{1}}" }] }] }));
    if (req.url?.includes("/message_templates") && req.method === "POST") return res.end(JSON.stringify({ id: "tpl_1", status: "PENDING", category: "UTILITY" }));
    if (req.url?.includes("fields=display_phone_number")) return res.end(JSON.stringify({ display_phone_number: "+57 300 000 0000", verified_name: "Spa Glow" }));
    return res.end(JSON.stringify({ messages: [{ id: "wamid.out" + graphCalls.length }] }));
  });
  return new Promise((r) => mock.listen(0, () => r((mock.address() as any).port)));
}

let kapsoReconnected = false;
let kapsoNoCredits = false;
const PORT = 3999;
const base = `http://127.0.0.1:${PORT}`;
const sign = (s: string) => "sha256=" + crypto.createHmac("sha256", APP_SECRET).update(s).digest("hex");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const adminFetch = (p: string, init: RequestInit = {}) =>
  fetch(base + "/api" + p, { ...init, headers: { "Content-Type": "application/json", Authorization: "Bearer " + ADMIN } });

function inbound(id: string, text: string, phoneNumberId = "111", from = "573001112233") {
  return JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: {
    metadata: { phone_number_id: phoneNumberId }, contacts: [{ wa_id: from, profile: { name: "Ana" } }],
    messages: [{ id, from, type: "text", text: { body: text } }] } }] }] });
}

before(async () => {
  const mockPort = await startMock();
  app = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    env: { ...process.env, PORT: String(PORT), META_APP_SECRET: APP_SECRET, WEBHOOK_VERIFY_TOKEN: "vt", ADMIN_API_KEY: ADMIN,
      MASTER_KEY: "a".repeat(64), DATABASE_PATH: DB, DEBOUNCE_MS: "300", GRAPH_API_BASE: `http://127.0.0.1:${mockPort}`,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${mockPort}`, ANTHROPIC_API_KEY: "test",
      GEMINI_API_BASE: `http://127.0.0.1:${mockPort}`, GEMINI_API_KEY: "gem-test", AI_PROVIDER: "gemini", META_APP_ID: "123456", META_ES_CONFIG_ID: "cfg789",
      KAPSO_API_KEY: "kapso-key", KAPSO_API_BASE: `http://127.0.0.1:${mockPort}` },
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
  let r = await adminFetch("/tenants", { method: "POST", body: JSON.stringify({ id: "lab-demo", name: "Lab Demo", phone_number_id: "111", access_token: "EAAG-secret", business_type: "laboratorio", knowledge: "Hemograma: $25.000", provider: "claude" }) });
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

test("cliente con Gemini (motor predeterminado): herramienta + respuesta + thought signature", async () => {
  const r = await adminFetch("/tenants", { method: "POST", body: JSON.stringify({ id: "ips-gem", name: "IPS Gemini", phone_number_id: "222", access_token: "EAAG-gem" }) });
  assert.equal(r.status, 200);
  const before = graphCalls.length;
  const body = inbound("wamid.g1", "Quiero glicemia el viernes, soy Luis Gómez", "222", "573009998877");
  await fetch(base + "/webhook", { method: "POST", body, headers: { "x-hub-signature-256": sign(body) } });
  await wait(1500);

  assert.equal(geminiCalls.length, 2);
  assert.equal(geminiCalls[0].key, "gem-test");
  assert.match(geminiCalls[0].url, /gemini-3\.5-flash:generateContent/);
  assert.ok(JSON.stringify(geminiCalls[0].body.systemInstruction).includes("IPS Gemini"));
  assert.equal(geminiCalls[0].body.tools[0].functionDeclarations.length, 7);
  const modelTurn = geminiCalls[1].body.contents.find((c: any) => c.role === "model");
  assert.equal(modelTurn.parts[0].thoughtSignature, "c2ln", "se devuelve la firma de pensamiento intacta");

  const sent = graphCalls.slice(before).filter((c) => c.body.type === "text");
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.text.body, /Luis/);
  assert.equal(sent[0].auth, "Bearer EAAG-gem");
  const appts = await (await adminFetch("/tenants/ips-gem/appointments")).json();
  assert.equal(appts[0].service, "Glicemia");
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

test("conectar con un botón (registro integrado de Meta) con coexistencia + app del cliente + plantillas", async () => {
  await adminFetch("/agency/clients", { method: "POST", body: JSON.stringify({ id: "spa-glow", name: "Spa Glow", billing: { contact_phone: "3001234567" } }) });
  const { url, enabled } = await (await adminFetch("/agency/clients/spa-glow/signup-link", { method: "POST" })).json();
  assert.equal(enabled, true);
  const invite = new URL(url).searchParams.get("i")!;
  const cfg = await (await fetch(`${base}/api/signup/config?i=${invite}`)).json();
  assert.equal(cfg.app_id, "123456"); assert.equal(cfg.config_id, "cfg789"); assert.equal(cfg.business, "Spa Glow");
  assert.equal((await fetch(`${base}/conectar?i=${invite}`)).status, 200);

  const before = graphCalls.length;
  const r = await fetch(`${base}/api/signup/complete`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ invite, code: "CODE123", phone_number_id: "333444", waba_id: "555666", coexistence: true }) });
  const j = await r.json();
  assert.equal(r.status, 200, JSON.stringify(j));
  assert.equal(j.display_phone_number, "+57 300 000 0000");
  const calls = graphCalls.slice(before).map((c) => c.method + " " + c.url.split("?")[0].replace(/^\/v[\d.]+/, ""));
  assert.ok(calls.includes("GET /oauth/access_token"));
  assert.ok(calls.includes("POST /555666/subscribed_apps"), "suscribe la app a la WABA");
  assert.ok(!calls.some((c) => c.includes("/register")), "en coexistencia NO se registra el número");
  assert.equal((await fetch(`${base}/api/signup/complete`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ invite, code: "X", phone_number_id: "1", waba_id: "2" }) })).status, 410, "el enlace es de un solo uso");

  const clients = await (await adminFetch("/agency/clients")).json();
  const c = clients.find((x: any) => x.id === "spa-glow");
  assert.equal(c.whatsapp_ready, true); assert.equal(c.coexistence, 1); assert.equal(c.connected_via, "embedded_signup");

  // Coexistencia: el dueño responde desde la app del celular -> queda en el chat y el asistente se pausa
  const echo = JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "smb_message_echoes", value: {
    metadata: { phone_number_id: "333444" }, message_echoes: [{ id: "wamid.echo1", from: "573000000000", to: "573112223344", type: "text", text: { body: "Hola, te atiendo yo 😊" } }] } }] }] });
  await fetch(base + "/webhook", { method: "POST", body: echo, headers: { "x-hub-signature-256": sign(echo) } });
  await wait(300);

  // App del cliente: acceso de un toque
  const app = await (await adminFetch("/agency/clients/spa-glow/app-link", { method: "POST" })).json();
  const key = new URL(app.url).searchParams.get("k")!;
  const asClient = (p: string, init: RequestInit = {}) => fetch(base + "/api" + p, { ...init, headers: { "Content-Type": "application/json", Authorization: "Bearer " + key } });
  const list = await (await asClient("/tenants/spa-glow/contacts")).json();
  assert.equal(list.length, 1);
  assert.equal(list[0].bot_paused, 1, "el asistente se pausó porque el dueño respondió desde el celular");
  assert.equal(list[0].last_sender, "human"); assert.equal(list[0].last_message, "Hola, te atiendo yo 😊");
  assert.equal((await fetch(base + "/app")).status, 200);

  // Plantillas
  const tpls = await (await asClient("/tenants/spa-glow/templates")).json();
  assert.equal(tpls[0].name, "recordatorio_cita");
  const nb = graphCalls.length;
  const created = await asClient("/tenants/spa-glow/templates", { method: "POST", body: JSON.stringify({ name: "Recordatorio Cita 2", category: "UTILITY", body: "Hola {{1}}, tu cita es el {{2}}", examples: ["Ana", "lunes"], buttons: ["Confirmo"] }) });
  assert.equal(created.status, 200);
  const sent = graphCalls.slice(nb).find((g) => g.url.includes("/message_templates"))!;
  assert.equal(sent.body.name, "recordatorio_cita_2");
  assert.deepEqual(sent.body.components.find((x: any) => x.type === "BODY").example.body_text, [["Ana", "lunes"]]);
  assert.equal((await asClient("/tenants/lab-demo/templates")).status, 403, "un cliente no ve plantillas de otro");

  for (const p of ["/privacidad", "/terminos", "/eliminacion-datos", "/manifest.webmanifest", "/sw.js"]) assert.equal((await fetch(base + p)).status, 200, p);
});

test("Kapso: enlace de conexión, vínculo seguro del número, recepción firmada y envío por el proxy", async () => {
  await adminFetch("/agency/clients", { method: "POST", body: JSON.stringify({ id: "spa-kapso", name: "Spa Kapso", knowledge: "Masaje: $90.000", provider: "gemini" }) });
  const link = await (await adminFetch("/agency/clients/spa-kapso/kapso/link", { method: "POST", body: JSON.stringify({ mode: "coexistence" }) })).json();
  assert.equal(link.url, "https://setup.kapso.ai/s/abc");
  const sl = kapsoCalls.find((c) => c.url.endsWith("/setup_links")).body.setup_link;
  assert.deepEqual(sl.allowed_connection_types, ["coexistence"]);
  assert.equal(sl.meta_billing_mode, "customer_managed");
  assert.equal(sl.language, "es");
  assert.match(sl.success_redirect_url, /\/kapso\/spa-kapso\.[0-9a-f]{24}\/listo$/);

  // Cliente que ya existía en Kapso: se reutiliza en lugar de fallar
  await adminFetch("/agency/clients", { method: "POST", body: JSON.stringify({ id: "lab-existente", name: "Lab Existente" }) });
  const posts = kapsoCalls.filter((x) => x.url === "/platform/v1/customers").length;
  assert.equal((await adminFetch("/agency/clients/lab-existente/kapso/link", { method: "POST", body: "{}" })).status, 200);
  assert.equal(kapsoCalls.filter((x) => x.url === "/platform/v1/customers").length, posts, "no intenta crearlo de nuevo");

  // Firma falsa en el regreso: no vincula
  assert.equal((await fetch(base + "/kapso/spa-kapso.000000000000000000000000/listo?phone_number_id=777")).status, 400);
  // Número de otro cliente en Kapso: no se acepta
  const back = new URL(sl.success_redirect_url).pathname;
  assert.match(await (await fetch(base + back + "?phone_number_id=888")).text(), /Casi listo/);
  // Regreso legítimo
  const ok = await (await fetch(base + back + "?phone_number_id=777&display_phone_number=%2B573107770000")).text();
  assert.match(ok, /WhatsApp conectado/);
  const c = (await (await adminFetch("/agency/clients")).json()).find((x: any) => x.id === "spa-kapso");
  assert.equal(c.phone_number_id, "777"); assert.equal(c.waba_id, "waba-7"); assert.equal(c.connected_via, "kapso");
  assert.equal(c.coexistence, 1); assert.equal(c.whatsapp_ready, true);
  const wh = kapsoCalls.find((x) => x.url === "/platform/v1/whatsapp/phone_numbers/777/webhooks" && x.method === "POST").body.whatsapp_webhook;
  assert.equal(wh.kind, "meta"); assert.match(wh.url, /\/webhook\/kapso$/);

  // Evento reenviado por Kapso: firma inválida => 401; firma válida => el asistente responde por el proxy de Kapso
  const body = inbound("wamid.k1", "Hola, ¿cuánto vale el masaje?", "777", "573009990000");
  assert.equal((await fetch(base + "/webhook/kapso", { method: "POST", body, headers: { "x-webhook-signature": "00" } })).status, 401);
  const sig = crypto.createHmac("sha256", crypto.createHmac("sha256", "a".repeat(64)).update("kapso-webhook").digest("hex")).update(body).digest("hex");
  assert.equal((await fetch(base + "/webhook/kapso", { method: "POST", body, headers: { "x-webhook-signature": sig } })).status, 200);
  await wait(1500);
  const sent = graphCalls.filter((x) => x.url.startsWith("/meta/whatsapp/v24.0/777/messages") && x.body.type === "text");
  assert.equal(sent.length, 1, "respuesta enviada por Kapso");
  assert.equal(sent[0].apiKey, "kapso-key"); assert.equal(sent[0].auth, undefined, "sin token de Meta");
  assert.equal(sent[0].body.to, "573009990000");

  // Verificar conexión desde el panel
  const chk = await (await adminFetch("/agency/clients/spa-kapso/kapso/check", { method: "POST", body: "{}" })).json();
  assert.equal(chk.connected, true);
  assert.ok(chk.notes.some((n: string) => /PAUSADO/.test(n)), JSON.stringify(chk.notes));
  assert.ok(chk.notes.some((n: string) => /fallaron.*401/.test(n)));
  const patch = kapsoCalls.find((x) => x.url === "/platform/v1/whatsapp/phone_numbers/777/webhooks/wh-1" && x.method === "PATCH").body.whatsapp_webhook;
  assert.equal(patch.active, true); assert.ok(patch.secret_key, "renueva la clave de firma");
  assert.equal(kapsoCalls.find((x) => x.url === "/platform/v1/whatsapp/phone_numbers/777/webhooks/wh-2").body.whatsapp_webhook.active, false, "apaga el webhook de formato kapso");

  // Sin créditos en Kapso: el diagnóstico y el panel de agencia lo avisan; al recargar se quita
  kapsoNoCredits = true;
  const chk0 = await (await adminFetch("/agency/clients/spa-kapso/kapso/check", { method: "POST", body: "{}" })).json();
  assert.ok(chk0.notes.some((n: string) => /^⛔ .*créditos/.test(n)), JSON.stringify(chk0.notes));
  assert.ok((await (await adminFetch("/agency/overview")).json()).kapso_paused.some((k: any) => k.id === "spa-kapso"));
  assert.match((await (await adminFetch("/tenants/spa-kapso/stats")).json()).kapso_pause, /créditos/);
  kapsoNoCredits = false;
  await adminFetch("/agency/clients/spa-kapso/kapso/check", { method: "POST", body: "{}" });
  assert.equal((await (await adminFetch("/agency/overview")).json()).kapso_paused.length, 0);
  // Reconectó: Verificar conexión cambia al registro nuevo que Meta sí reconoce y le activa el reenvío
  kapsoReconnected = true;
  const chk2 = await (await adminFetch("/agency/clients/spa-kapso/kapso/check", { method: "POST", body: "{}" })).json();
  assert.equal((await (await adminFetch("/tenants/spa-kapso")).json()).phone_number_id, "779");
  assert.ok(chk2.notes.some((n: string) => /registro viejo.*777.*779/.test(n)), JSON.stringify(chk2.notes));
  assert.ok(kapsoCalls.some((x) => x.url === "/platform/v1/whatsapp/phone_numbers/779/webhooks" && x.method === "POST"));
  kapsoReconnected = false;
  await adminFetch("/agency/clients/spa-kapso/kapso/check", { method: "POST", body: JSON.stringify({ phone_number_id: "777" }) }); // deja todo como estaba
});

test("coexistencia: el saludo automático de la app no pausa al asistente; el copiloto sugiere respuestas", async () => {
  await adminFetch("/tenants", { method: "POST", body: JSON.stringify({ id: "calzado", name: "Calzado H", phone_number_id: "555", access_token: "EAAG-c", provider: "gemini", knowledge: "Tenis $120.000" }) });
  const echo = (id: string, to: string, text: string) => JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "smb_message_echoes", value: {
    metadata: { phone_number_id: "555" }, message_echoes: [{ id, from: "555", to, type: "text", text: { body: text } }] } }] }] });
  const send = (b: string) => fetch(base + "/webhook", { method: "POST", body: b, headers: { "x-hub-signature-256": sign(b) } });
  // 1) El cliente escribe y la app responde sola con el saludo en segundos: el asistente sigue activo
  await send(inbound("wamid.h1", "Hola, info de tenis", "555", "573110000001"));
  await send(echo("wamid.e1", "573110000001", "Bienvenida a Calzado H ✨"));
  await wait(1500);
  let list = await (await adminFetch("/tenants/calzado/contacts")).json();
  const auto = list.find((c: any) => c.wa_id === "573110000001");
  assert.equal(auto.bot_paused, 0, "el saludo automático no pausa");
  // 2) Una persona responde desde el celular a un chat viejo: sí se pausa
  await send(echo("wamid.e2", "573110000002", "Hola, soy Diany"));
  await wait(300);
  list = await (await adminFetch("/tenants/calzado/contacts")).json();
  assert.equal(list.find((c: any) => c.wa_id === "573110000002").bot_paused, 1);
  // 3) Copiloto: sugerencias y mejora del borrador
  await send(inbound("wamid.h2", "¿Tienen talla 38?", "555", "573110000002"));
  await wait(800);
  const cid = list.find((c: any) => c.wa_id === "573110000002").id;
  const sug = await (await adminFetch(`/tenants/calzado/contacts/${cid}/assist`, { method: "POST", body: JSON.stringify({ mode: "suggest" }) })).json();
  assert.equal(sug.suggestions.length, 3);
  assert.equal((await adminFetch(`/tenants/calzado/contacts/${cid}/assist`, { method: "POST", body: JSON.stringify({ mode: "improve" }) })).status, 400);
  // 4) Devolver todos al asistente
  const r = await (await adminFetch("/tenants/calzado/resume-all", { method: "POST", body: "{}" })).json();
  assert.equal(r.resumed, 1);
});

test("aprendizaje: aprende de las respuestas del equipo y el asistente lo usa", async () => {
  const before = geminiCalls.length;
  const r = await (await adminFetch("/agency/clients/calzado/learning/run", { method: "POST", body: "{}" })).json();
  assert.equal(r.ok, true);
  assert.ok(r.conversations >= 1, "revisó la conversación atendida por el equipo");
  assert.match(r.knowledge, /Saluda con calidez/);
  const sent = JSON.stringify(geminiCalls.slice(before).at(-1)!.body.contents);
  assert.match(sent, /EQUIPO: Hola, soy Diany/, "aprende de lo que respondió el equipo");
  // El asistente lo recibe en sus instrucciones
  const b = inbound("wamid.h9", "Hola, ¿precio de los tenis?", "555", "573110000077");
  const n = geminiCalls.length;
  await fetch(base + "/webhook", { method: "POST", body: b, headers: { "x-hub-signature-256": sign(b) } });
  await wait(1200);
  const call = geminiCalls.slice(n).find((c) => c.body.tools && JSON.stringify(c.body.contents).includes("precio de los tenis"));
  assert.ok(call, "el asistente respondió");
  assert.match(JSON.stringify(call.body.systemInstruction), /Cómo responde el equipo[\s\S]*Saluda con calidez/);
  // Se puede pausar y editar
  const put = await (await adminFetch("/agency/clients/calzado/learning", { method: "PUT", body: JSON.stringify({ enabled: false, knowledge: "• Responde corto." }) })).json();
  assert.equal(put.enabled, false);
  assert.equal(put.knowledge, "• Responde corto.");
});

test("consumo de WhatsApp: separa lo gratis (anuncio, celular) de lo que cobra Meta", async () => {
  await adminFetch("/tenants", { method: "POST", body: JSON.stringify({ id: "consumo", name: "Tienda C", phone_number_id: "8891", access_token: "EAAG-k", provider: "gemini", knowledge: "Tenis $100.000" }) });
  const post = (b: string) => fetch(base + "/webhook", { method: "POST", body: b, headers: { "x-hub-signature-256": sign(b) } });
  const wrap = (value: any, field = "messages") => JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field, value: { metadata: { phone_number_id: "8891" }, ...value } }] }] });
  // 1) Llega desde un anuncio Click-to-WhatsApp y responde el asistente
  await post(wrap({ contacts: [{ wa_id: "573150000001", profile: { name: "Lu" } }],
    messages: [{ id: "wamid.ad1", from: "573150000001", type: "text", text: { body: "Hola, vi el anuncio" }, referral: { source_type: "ad", headline: "Tenis" } }] }));
  // 2) Cliente normal: responde el asistente
  await post(wrap({ contacts: [{ wa_id: "573150000002", profile: { name: "Mo" } }], messages: [{ id: "wamid.n1", from: "573150000002", type: "text", text: { body: "Precio?" } }] }));
  await wait(1500);
  // 3) Alguien del equipo responde desde el celular (gratis)
  await post(wrap({ message_echoes: [{ id: "wamid.app1", from: "8891", to: "573150000003", type: "text", text: { body: "Hola, soy Diany" } }] }, "smb_message_echoes"));
  await wait(300);
  const u = await (await adminFetch("/agency/clients/consumo/usage")).json();
  assert.equal(u.inbound, 2);
  assert.equal(u.bot, 2, "el asistente respondió los dos");
  assert.equal(u.app, 1, "lo del celular se cuenta aparte");
  assert.equal(u.free_ad, 1, "la respuesta al del anuncio es gratis");
  assert.equal(u.service, 1, "solo una cuenta para el cupo de Meta");
  assert.equal(u.meta_cost_usd, 0, "dentro del cupo de 1.000 no hay cobro");
  // 4) Meta informa el cobro real en el estado del mensaje
  const list = await (await adminFetch("/tenants/consumo/contacts")).json();
  const normal = list.find((c: any) => c.wa_id === "573150000002");
  const msgs = (await (await adminFetch(`/tenants/consumo/contacts/${normal.id}/messages`)).json()).messages;
  const botMsg = msgs.find((m: any) => m.sender === "bot");
  await post(wrap({ statuses: [{ id: botMsg.wa_message_id, status: "sent", recipient_id: "573150000002", pricing: { billable: true, pricing_model: "PMP", category: "service", type: "regular" } }] }));
  await wait(200);
  const u2 = await (await adminFetch("/agency/clients/consumo/usage")).json();
  assert.equal(u2.service, 1);
  assert.ok(Array.isArray(u2.tips));
});

test("mensajes atrasados (reenviados tras un bloqueo) se guardan sin responder", async () => {
  await adminFetch("/tenants", { method: "POST", body: JSON.stringify({ id: "atraso", name: "Tienda A", phone_number_id: "8892", access_token: "EAAG-a", provider: "gemini", knowledge: "Tenis $100.000" }) });
  const msg = (id: string, from: string, ts: number) => JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: {
    metadata: { phone_number_id: "8892" }, contacts: [{ wa_id: from, profile: { name: "X" } }],
    messages: [{ id, from, timestamp: String(Math.floor(ts / 1000)), type: "text", text: { body: "Hola, precio?" } }] } }] }] });
  for (const b of [msg("wamid.old1", "573150000011", Date.now() - 3 * 3600_000), msg("wamid.new1", "573150000012", Date.now())]) {
    await fetch(base + "/webhook", { method: "POST", body: b, headers: { "x-hub-signature-256": sign(b) } });
  }
  await wait(1500);
  const list = await (await adminFetch("/tenants/atraso/contacts")).json();
  const sent = async (wa: string) => {
    const c = list.find((x: any) => x.wa_id === wa);
    const msgs = (await (await adminFetch(`/tenants/atraso/contacts/${c.id}/messages`)).json()).messages;
    return { inbound: msgs.filter((m: any) => m.direction === "in").length, bot: msgs.filter((m: any) => m.sender === "bot").length };
  };
  assert.deepEqual(await sent("573150000011"), { inbound: 1, bot: 0 }, "el de hace 3 h queda guardado sin respuesta");
  assert.equal((await sent("573150000012")).bot, 1, "el nuevo sí se responde");
});

test("botón de apagar/encender: cliente sin pago deja de responder y al encenderlo sigue igual", async () => {
  await adminFetch("/agency/clients", { method: "POST", body: JSON.stringify({ id: "moroso", name: "Moroso", phone_number_id: "8897", access_token: "EAAG-a", provider: "gemini", knowledge: "Tenis $100.000",
    billing: { next_due_date: "2020-01-01", grace_days: 3, monthly_price: 100000 } }) });
  const msg = (id: string) => JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: {
    metadata: { phone_number_id: "8897" }, contacts: [{ wa_id: "573150000091", profile: { name: "Y" } }],
    messages: [{ id, from: "573150000091", timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: "Hola, precio?" } }] } }] }] });
  const send = async (id: string) => { const b = msg(id); await fetch(base + "/webhook", { method: "POST", body: b, headers: { "x-hub-signature-256": sign(b) } }); await wait(1500); };
  const bots = async () => {
    const c = (await (await adminFetch("/tenants/moroso/contacts")).json()).find((x: any) => x.wa_id === "573150000091");
    return (await (await adminFetch(`/tenants/moroso/contacts/${c.id}/messages`)).json()).messages.filter((m: any) => m.sender === "bot").length;
  };
  const client = async () => (await (await adminFetch("/agency/clients")).json()).find((x: any) => x.id === "moroso");

  // Apagar: queda suspendido y no responde (el mensaje sí se guarda)
  assert.equal((await (await adminFetch("/agency/clients/moroso/active", { method: "POST", body: JSON.stringify({ active: false }) })).json()).active, false);
  assert.equal((await client()).billing_status.status, "suspendido");
  await send("wamid.off1");
  assert.equal(await bots(), 0, "apagado no responde");

  // Encender estando vencido: responde y el cobro automático no lo vuelve a apagar durante la gracia
  const on = await (await adminFetch("/agency/clients/moroso/active", { method: "POST", body: JSON.stringify({ active: true }) })).json();
  assert.ok(on.active && on.hold_until, "encendido con días de gracia");
  assert.deepEqual((await (await adminFetch("/agency/billing/run", { method: "POST", body: "{}" })).json()).suspended.includes("moroso"), false);
  assert.equal((await client()).active, 1);
  await send("wamid.on1");
  assert.equal(await bots(), 1, "encendido vuelve a responder");

  // Registrar el pago quita la gracia (queda al día)
  await adminFetch("/agency/clients/moroso/payments", { method: "POST", body: JSON.stringify({ amount: 100000, months: 1 }) });
  const after = await client();
  assert.equal(after.billing.hold_until, null);
  assert.equal(after.active, 1);
});

test("embudo CRM y seguimiento: califica con IA, mueve etapas y reengancha una sola vez", async () => {
  const { default: Database } = await import("better-sqlite3");
  await adminFetch("/tenants", { method: "POST", body: JSON.stringify({ id: "embudo", name: "Tienda E", phone_number_id: "8893", access_token: "EAAG-e", provider: "gemini", knowledge: "Tenis $100.000" }) });
  const b = JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: {
    metadata: { phone_number_id: "8893" }, contacts: [{ wa_id: "573150000021", profile: { name: "Vane" } }],
    messages: [{ id: "wamid.crm1", from: "573150000021", type: "text", text: { body: "Hola, quiero info de los tenis" } }] } }] }] });
  await fetch(base + "/webhook", { method: "POST", body: b, headers: { "x-hub-signature-256": sign(b) } });
  await wait(1500);
  const cl = await (await adminFetch("/tenants/embudo/contacts")).json();
  const cid = cl.find((c: any) => c.wa_id === "573150000021")?.id;
  assert.ok(cid, "contacto creado: " + JSON.stringify(cl).slice(0, 300));
  // Calificación con IA: avanza de etapa sola
  const sc = await (await adminFetch(`/tenants/embudo/contacts/${cid}/score`, { method: "POST", body: "{}" })).json();
  assert.equal(sc.stage, "negociacion"); assert.equal(sc.temperature, "caliente"); assert.equal(sc.score, 78); assert.equal(sc.deal_value, 169900);
  let p = await (await adminFetch("/tenants/embudo/pipeline")).json();
  assert.equal(p.stages.length, 7); assert.equal(p.contacts.find((c: any) => c.id === cid).stage, "negociacion");
  // Una persona lo mueve a "Interesado": la IA ya no lo baja ni lo sube por encima de lo manual hacia atrás
  const mv = await (await adminFetch(`/tenants/embudo/contacts/${cid}/crm`, { method: "PATCH", body: JSON.stringify({ stage: "interesado" }) })).json();
  assert.equal(mv.stage, "interesado"); assert.equal(mv.stage_manual, 1);
  assert.equal((await adminFetch(`/tenants/embudo/contacts/${cid}/crm`, { method: "PATCH", body: JSON.stringify({ stage: "inventada" }) })).status, 400);
  // Seguimiento: el asistente respondió hace 2 horas y el cliente no contestó
  const db = new Database(DB);
  db.prepare("UPDATE messages SET created_at = datetime('now','-2 hours') WHERE contact_id = ?").run(cid);
  db.close();
  assert.equal((await (await adminFetch("/tenants/embudo/followups")).json()).pending, 1);
  const before = geminiCalls.length;
  const r1 = await (await adminFetch("/tenants/embudo/followups/run", { method: "POST", body: "{}" })).json();
  await wait(300);
  assert.equal(r1.sent, 1, "envía el seguimiento");
  const prompt = JSON.stringify(geminiCalls.slice(before));
  assert.ok(prompt.includes("NO repitas la misma pregunta"), "pide intentar otro camino");
  // No se repite por el mismo silencio
  assert.equal((await (await adminFetch("/tenants/embudo/followups")).json()).pending, 0);
  // Ajustes
  assert.equal((await adminFetch("/tenants/embudo/behavior", { method: "PUT", body: JSON.stringify({ followup_minutes: 5 }) })).status, 400);
  const bh = await (await adminFetch("/tenants/embudo/behavior", { method: "PUT", body: JSON.stringify({ followup_enabled: false, followup_minutes: 120 }) })).json();
  assert.equal(bh.followup_enabled, 0); assert.equal(bh.followup_minutes, 120);
});

test("etiquetas de atención: la IA y la red de seguridad etiquetan, se alerta al equipo y se quitan al responder", async () => {
  await adminFetch("/tenants", { method: "POST", body: JSON.stringify({ id: "etiq", name: "Tienda L", phone_number_id: "8894", access_token: "EAAG-l", provider: "gemini", knowledge: "Tenis $100.000" }) });
  const al = await (await adminFetch("/tenants/etiq/alerts", { method: "PUT", body: JSON.stringify({ alert_phones: "300 111 2233, +57 315 444 5566" }) })).json();
  assert.equal(al.alert_phones, "573001112233, 573154445566");
  const ec = await (await adminFetch("/tenants/etiq/alerts", { method: "PUT", body: JSON.stringify({ alert_phones: "+593 99 936 4618, +58 412 1234567" }) })).json();
  assert.equal(ec.alert_phones, "593999364618, 584121234567", "otros países con su indicativo");
  assert.equal((await adminFetch("/tenants/etiq/alerts", { method: "PUT", body: JSON.stringify({ alert_phones: "+57 300" }) })).status, 400, "número incompleto");
  await adminFetch("/tenants/etiq/alerts", { method: "PUT", body: JSON.stringify({ alert_phones: "300 111 2233, +57 315 444 5566" }) });
  const msg = (id: string, from: string, body: string) => JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: {
    metadata: { phone_number_id: "8894" }, contacts: [{ wa_id: from, profile: { name: "Lu" } }], messages: [{ id, from, type: "text", text: { body } }] } }] }] });
  // Los números del equipo escribieron hace poco: su ventana de 24 h está abierta → las alertas van como texto
  for (const [id, from] of [["wamid.team0a", "573001112233"], ["wamid.team0b", "573154445566"]]) {
    const h = msg(id, from, "hola"); await fetch(base + "/webhook", { method: "POST", body: h, headers: { "x-hub-signature-256": sign(h) } });
  }
  await wait(300);
  const g0 = graphCalls.length;
  for (const b of [msg("wamid.lab1", "573150000031", "Tienen los negros en talla 40?"), msg("wamid.lab2", "573150000032", "Me gusta la sandalia dorada")]) {
    await fetch(base + "/webhook", { method: "POST", body: b, headers: { "x-hub-signature-256": sign(b) } });
  }
  await wait(1800);
  const list = await (await adminFetch("/tenants/etiq/contacts")).json();
  const a = list.find((c: any) => c.wa_id === "573150000031"), b = list.find((c: any) => c.wa_id === "573150000032");
  assert.equal(a.labels, "disponibilidad", "la IA etiquetó con la herramienta");
  assert.equal(b.labels, "asesora", "la red de seguridad detectó la promesa de una asesora");
  assert.equal(a.bot_paused, 0, "etiquetar no pausa el asistente");
  // Alerta por WhatsApp a los dos números del equipo con enlace al chat
  const alerts = graphCalls.slice(g0).filter((c: any) => ["573001112233", "573154445566"].includes(c.body?.to));
  assert.equal(alerts.length, 4, "2 etiquetas × 2 números");
  assert.ok(alerts.some((c: any) => c.body.text.body.includes("Confirmar tenis negros talla 40") && c.body.text.body.includes("wa.me/573150000031")));
  const lab = await (await adminFetch("/tenants/etiq/labels")).json();
  assert.equal(lab.chats.length, 2);
  // El número de alertas escribe para abrir la ventana: no es un cliente, el asistente no le responde
  const gx = graphCalls.length;
  const team = msg("wamid.labteam", "573001112233", "hola");
  await fetch(base + "/webhook", { method: "POST", body: team, headers: { "x-hub-signature-256": sign(team) } });
  await wait(900);
  assert.ok(!(await (await adminFetch("/tenants/etiq/contacts")).json()).some((c: any) => c.wa_id === "573001112233"), "no aparece como cliente");
  assert.equal(graphCalls.slice(gx).filter((c: any) => c.body?.to === "573001112233").length, 0, "no se le responde");
  // Manual: agregar pedido y quitar
  const m = await (await adminFetch(`/tenants/etiq/contacts/${a.id}/labels`, { method: "POST", body: JSON.stringify({ label: "pedido", note: "2 pares" }) })).json();
  assert.deepEqual(m.labels.map((l: any) => l.label).sort(), ["disponibilidad", "pedido"]);
  // La asesora responde desde el celular: se quitan las de atención, el pedido queda
  const echo = JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "smb_message_echoes", value: { metadata: { phone_number_id: "8894" },
    message_echoes: [{ id: "wamid.labecho", from: "8894", to: "573150000031", type: "text", text: { body: "Sí hay en talla 40 😊" } }] } }] }] });
  { const { default: Database } = await import("better-sqlite3"); const db = new Database(DB); db.prepare("UPDATE messages SET created_at = datetime('now','-5 minutes') WHERE contact_id = ?").run(a.id); db.close(); } // no es el saludo automático
  await fetch(base + "/webhook", { method: "POST", body: echo, headers: { "x-hub-signature-256": sign(echo) } });
  await wait(300);
  const after = (await (await adminFetch(`/tenants/etiq/contacts/${a.id}/messages`)).json()).labels.map((l: any) => l.label);
  assert.deepEqual(after, ["pedido"]);
  // Venta cerrada: se quita el pedido
  await adminFetch(`/tenants/etiq/contacts/${a.id}/crm`, { method: "PATCH", body: JSON.stringify({ stage: "ganado" }) });
  assert.equal((await (await adminFetch(`/tenants/etiq/contacts/${a.id}/messages`)).json()).labels.length, 0);
});

test("modo inteligente de leído: en el celular quedan sin leer solo los chats que necesitan atención", async () => {
  await adminFetch("/tenants", { method: "POST", body: JSON.stringify({ id: "leido", name: "Tienda R", phone_number_id: "8895", access_token: "EAAG-r", provider: "gemini", knowledge: "Tenis $100.000" }) });
  const bh = await (await adminFetch("/tenants/leido/behavior", { method: "PUT", body: JSON.stringify({ mark_read: 2 }) })).json();
  assert.equal(bh.mark_read, 2);
  const msg = (id: string, from: string, body: string) => JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: {
    metadata: { phone_number_id: "8895" }, contacts: [{ wa_id: from, profile: { name: "Lu" } }], messages: [{ id, from, type: "text", text: { body } }] } }] }] });
  const g0 = graphCalls.length;
  for (const b of [msg("wamid.rd1", "573150000041", "Tienen los negros en talla 40?"), msg("wamid.rd2", "573150000042", "Quiero glicemia el viernes")]) {
    await fetch(base + "/webhook", { method: "POST", body: b, headers: { "x-hub-signature-256": sign(b) } });
  }
  await wait(1800);
  const reads = graphCalls.slice(g0).filter((c: any) => c.body?.status === "read");
  assert.ok(!reads.some((c: any) => c.body.message_id === "wamid.rd1"), "el chat con etiqueta queda sin leer");
  const r2 = reads.find((c: any) => c.body.message_id === "wamid.rd2");
  assert.ok(r2, "el chat normal se marca leído");
  assert.equal(r2.body.typing_indicator, undefined, "después de responder, sin 'escribiendo…'");
});

test("fotos de una compra: etiqueta Pedido y el chat queda sin leer; fotos sin intención de compra se marcan leídas", async () => {
  await adminFetch("/tenants", { method: "POST", body: JSON.stringify({ id: "fotoped", name: "Tienda F", phone_number_id: "8896", access_token: "EAAG-f", provider: "gemini", knowledge: "Sandalias $80.000" }) });
  const wrap = (from: string, messages: any[]) => JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: {
    metadata: { phone_number_id: "8896" }, contacts: [{ wa_id: from, profile: { name: "Lu" } }], messages } }] }] });
  const g0 = graphCalls.length;
  for (const b of [
    wrap("573150000051", [{ id: "wamid.fp1", from: "573150000051", type: "text", text: { body: "Quiero pedir estas dos" } }]),
    wrap("573150000051", [{ id: "wamid.fp2", from: "573150000051", type: "image", image: { id: "media-imgfp", mime_type: "image/jpeg" } }]),
    wrap("573150000052", [{ id: "wamid.fp3", from: "573150000052", type: "image", image: { id: "media-imgfq", mime_type: "image/jpeg" } }]),
  ]) await fetch(base + "/webhook", { method: "POST", body: b, headers: { "x-hub-signature-256": sign(b) } });
  await wait(2500);
  const list = await (await adminFetch("/tenants/fotoped/contacts")).json();
  assert.equal(list.find((c: any) => c.wa_id === "573150000051").labels, "pedido", "decidió comprar y mandó fotos: Pedido");
  assert.equal(list.find((c: any) => c.wa_id === "573150000052").labels ?? null, null, "solo una foto, sin intención: sin etiqueta");
  const reads = graphCalls.slice(g0).filter((c: any) => c.body?.status === "read").map((c: any) => c.body.message_id);
  assert.ok(!reads.includes("wamid.fp2"), "el chat del pedido queda sin leer en el celular");
  assert.ok(reads.includes("wamid.fp3"), "el otro se marca leído después de responder");
});

test("fotos y notas de voz: la IA recibe todo el bloque y el panel puede mostrar el archivo", async () => {
  await adminFetch("/tenants", { method: "POST", body: JSON.stringify({ id: "zapatos", name: "Zapatos Z", phone_number_id: "7781", access_token: "EAAG-z", provider: "gemini" }) });
  const media = (id: string, type: "image" | "audio", n: string) => JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: {
    metadata: { phone_number_id: "7781" }, contacts: [{ wa_id: "573120000009", profile: { name: "Lu" } }],
    messages: [{ id, from: "573120000009", type, [type]: { id: `media-${type === "image" ? "img" : "aud"}${n}`, mime_type: type === "image" ? "image/jpeg" : "audio/ogg; codecs=opus" } }] } }] }] });
  const before = geminiCalls.length;
  for (const b of [media("wamid.m1", "image", "1"), media("wamid.m2", "image", "2"), media("wamid.m3", "audio", "1")]) {
    await fetch(base + "/webhook", { method: "POST", body: b, headers: { "x-hub-signature-256": sign(b) } });
  }
  await wait(2000);
  const call = geminiCalls.slice(before).find((c) => c.body.tools && JSON.stringify(c.body.contents).includes("inlineData"));
  assert.ok(call, "la IA respondió");
  const parts = call.body.contents.at(-1).parts.filter((p: any) => p.inlineData);
  assert.deepEqual(parts.map((p: any) => p.inlineData.mimeType), ["image/jpeg", "image/jpeg", "audio/ogg"], "2 fotos y la nota de voz");
  const list = await (await adminFetch("/tenants/zapatos/contacts")).json();
  const msgs = (await (await adminFetch(`/tenants/zapatos/contacts/${list[0].id}/messages`)).json()).messages;
  const img = msgs.find((m: any) => m.type === "image");
  // Transcripción y descripción guardadas en el chat (para el equipo y para que el asistente no pierda el hilo)
  assert.match(msgs.find((m: any) => m.type === "audio").body, /🎙️ «Hola, ¿tienen la sandalia en talla 38\?»/);
  assert.match(img.body, /🖼️ \(Sandalia de tacón bajo/);
  assert.match(call.body.contents.map((c: any) => c.parts.map((p: any) => p.text ?? "").join(" ")).join(" "), /talla 38/, "la IA recibe la transcripción en el historial");
  assert.ok(img.media_id);
  const file = await adminFetch(`/tenants/zapatos/messages/${img.id}/media`);
  assert.equal(file.status, 200); assert.equal(file.headers.get("content-type"), "image/jpeg");
});

test("app instalada: el manifest lleva la llave para entrar sin escribir nada", async () => {
  const m = await (await fetch(base + "/manifest.webmanifest?k=bio_abcdefghijklmnopqrstuv")).json();
  assert.equal(m.start_url, "/app?k=bio_abcdefghijklmnopqrstuv");
  const plain = await (await fetch(base + "/manifest.webmanifest?k=<script>")).json();
  assert.equal(plain.start_url, "/app", "no acepta llaves raras");
});

test("app del cliente: el enlace con la llave entrega el manifest personalizado desde el servidor", async () => {
  await adminFetch("/agency/clients", { method: "POST", body: JSON.stringify({ id: "tienda-app", name: "Tienda App" }) });
  const { url } = await (await adminFetch("/agency/clients/tienda-app/app-link", { method: "POST", body: "{}" })).json();
  assert.match(url, /\/app\?k=bio_/);
  const html = await (await fetch(base + new URL(url).pathname + new URL(url).search)).text();
  const key = new URL(url).searchParams.get("k");
  assert.ok(html.includes(`href="/manifest.webmanifest?k=${key}"`), "el manifest ya viene con la llave en el HTML");
  assert.ok((await fetch(base + "/app")).ok);
  // Reenviar el acceso no cambia el enlace (la app instalada sigue entrando); cerrar acceso sí
  const again = await (await adminFetch("/agency/clients/tienda-app/app-link", { method: "POST", body: "{}" })).json();
  assert.equal(again.url, url); assert.equal(again.rotated, false);
  const nuevo = await (await adminFetch("/agency/clients/tienda-app/app-link", { method: "POST", body: JSON.stringify({ rotate: true }) })).json();
  assert.notEqual(nuevo.url, url); assert.equal(nuevo.rotated, true);
  const old = await fetch(base + "/api/me", { headers: { Authorization: "Bearer " + key } });
  assert.equal(old.status, 401, "la llave anterior ya no entra");
});

test("devolver al asistente: lee la conversación y responde al cliente que quedó esperando", async () => {
  await adminFetch("/tenants", { method: "POST", body: JSON.stringify({ id: "retoma", name: "Retoma", phone_number_id: "9191", access_token: "EAAG-r", provider: "gemini" }) });
  const send = (b: string) => fetch(base + "/webhook", { method: "POST", body: b, headers: { "x-hub-signature-256": sign(b) } });
  const echo = JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "smb_message_echoes", value: {
    metadata: { phone_number_id: "9191" }, message_echoes: [{ id: "wamid.re1", from: "9191", to: "573130000001", type: "text", text: { body: "Hola, ya te paso precios" } }] } }] }] });
  await (await adminFetch("/tenants/retoma/contacts")).json();
  await send(inbound("wamid.ri0", "Hola, info de sandalias", "9191", "573130000001"));
  await wait(30);
  await adminFetch("/tenants", { method: "POST", body: JSON.stringify({ id: "retoma", name: "Retoma", phone_number_id: "9191", access_token: "EAAG-r", provider: "gemini" }) });
  const cl = (await (await adminFetch("/tenants/retoma/contacts")).json())[0];
  await adminFetch(`/tenants/retoma/contacts/${cl.id}/pause`, { method: "POST", body: JSON.stringify({ paused: true }) }); // el equipo toma el chat
  await wait(1200);
  await send(echo);                                                      // una persona escribió desde el celular
  await wait(300);
  await send(inbound("wamid.ri1", "Por mayor, ¿cuánto vale?", "9191", "573130000001")); // el cliente responde y queda esperando
  await wait(1200);
  const before = graphCalls.filter((c) => c.body?.to === "573130000001" && c.body.type === "text").length;
  assert.equal(before, 0, "pausado: nadie respondió");
  const r = await (await adminFetch("/tenants/retoma/resume-all", { method: "POST", body: "{}" })).json();
  assert.equal(r.resumed, 1); assert.equal(r.replying, 1);
  await wait(1500);
  const sent = graphCalls.filter((c) => c.body?.to === "573130000001" && c.body.type === "text");
  assert.equal(sent.length, 1, "el asistente retomó y respondió");
  const last = geminiCalls.filter((c) => c.body.tools).at(-1);
  const prompt = JSON.stringify(last.body.contents);
  assert.match(prompt, /Retomas esta conversación/); assert.match(prompt, /Mensaje (del asesor humano|automático del negocio)\]/, "la IA ve lo que respondió el negocio");
});

test("salud del asistente: el panel explica por qué la IA no responde", async () => {
  await adminFetch("/tenants", { method: "POST", body: JSON.stringify({ id: "salud-ia", name: "Salud IA", phone_number_id: "4545", access_token: "EAAG-s", provider: "gemini" }) });
  const t = await (await adminFetch("/tenants/salud-ia/ai-test", { method: "POST", body: "{}" })).json();
  assert.equal(t.ok, false); assert.match(t.error, /sin cupo/);
  let st = await (await adminFetch("/tenants/salud-ia/stats")).json();
  assert.equal(st.ai.failing, true); assert.match(st.ai.error, /facturación/);
  // Cuando vuelve a responder bien, el aviso desaparece
  const b = inbound("wamid.salud1", "Hola", "4545", "573140000001");
  await fetch(base + "/webhook", { method: "POST", body: b, headers: { "x-hub-signature-256": sign(b) } });
  await wait(1500);
  st = await (await adminFetch("/tenants/salud-ia/stats")).json();
  assert.equal(st.ai.failing, false);
});

test("ajustes por cliente: clave propia de Gemini, solo conversaciones nuevas y dejar como no leído", async () => {
  await adminFetch("/agency/clients", { method: "POST", body: JSON.stringify({ id: "ajustes", name: "Ajustes", phone_number_id: "8282", access_token: "EAAG-a", provider: "gemini" }) });
  const send = (b: string) => fetch(base + "/webhook", { method: "POST", body: b, headers: { "x-hub-signature-256": sign(b) } });
  // Clave propia: se prueba y luego el asistente la usa
  const k = await (await adminFetch("/agency/clients/ajustes/gemini-key", { method: "PUT", body: JSON.stringify({ key: "AIza-propia-del-cliente" }) })).json();
  assert.equal(k.own, true);
  const list = await (await adminFetch("/agency/clients")).json();
  const cl = list.find((x: any) => x.id === "ajustes");
  assert.equal(cl.has_own_gemini_key, true); assert.equal(cl.gemini_key_enc, undefined, "nunca se devuelve la clave");
  // Un cliente antiguo escribe antes de activar "solo nuevas"
  await send(inbound("wamid.aj0", "Hola, soy clienta de siempre", "8282", "573150000001"));
  await wait(1200);
  // No leído + solo nuevas
  const b = await (await adminFetch("/tenants/ajustes/behavior", { method: "PUT", body: JSON.stringify({ reply_scope: "new", mark_read: false }) })).json();
  assert.equal(b.reply_scope, "new"); assert.equal(b.mark_read, 0);
  const before = graphCalls.length, gBefore = geminiCalls.length;
  await send(inbound("wamid.aj1", "¿Me separas el par?", "8282", "573150000001"));   // antigua → la atiende el equipo
  await send(inbound("wamid.aj2", "Hola, info por favor", "8282", "573150000002"));  // nueva → responde el asistente
  await wait(1500);
  const after = graphCalls.slice(before);
  assert.equal(after.filter((c) => c.body?.to === "573150000001").length, 0, "no responde a la conversación antigua");
  assert.ok(after.some((c) => c.body?.to === "573150000002" && c.body.type === "text"), "sí responde a la nueva");
  assert.ok(!after.some((c) => c.body?.status === "read"), "deja los mensajes como no leídos");
  assert.ok(geminiCalls.slice(gBefore).every((c) => c.key === "AIza-propia-del-cliente"), "usa la clave propia del cliente");
});

test("cómo pagar según el país del cliente (propuestas)", async () => {
  await adminFetch("/agency/site", { method: "PUT", body: JSON.stringify({ payment_co: "Llave Bre-B @PRUEBA-CO", payment_ve: "Zinli prueba@correo · Binance ID 000", payment_ec: "Tarjeta débito o crédito" }) });
  const mk = async (phone: string) => (await (await adminFetch("/agency/proposals", { method: "POST", body: JSON.stringify({ company: "Pago " + phone, phone, plan: "Pro", currency: phone.startsWith("57") ? "COP" : "USD" }) })).json());
  const page = async (p: any) => (await fetch(base + "/p/" + p.token + "?vista=1")).text();
  assert.match(await page(await mk("573001112233")), /Bre-B @PRUEBA-CO/);
  const ve = await page(await mk("584121234567"));
  assert.match(ve, /Zinli prueba@correo/); assert.doesNotMatch(ve, /Bre-B/);
  assert.match(await page(await mk("593991234567")), /Tarjeta débito o crédito/);
});

test("país del cliente elegido en su ficha: manda sobre el número (contrato y propuesta)", async () => {
  await adminFetch("/agency/clients", { method: "POST", body: JSON.stringify({ id: "pais-ec", name: "Clínica Quito", billing: { country: "EC", contact_phone: "573001112233", currency: "USD" } }) });
  const c = (await (await adminFetch("/agency/clients")).json()).find((x: any) => x.id === "pais-ec");
  assert.equal(c.billing.country, "EC");
  const k = await (await adminFetch("/agency/clients/pais-ec/contracts", { method: "POST", body: "{}" })).json();
  const html = await (await fetch(base + "/c/" + k.token)).text();
  assert.match(html, /Ley Orgánica de Protección de Datos Personales/); assert.doesNotMatch(html, /Ley 1581/);
  const p = await (await adminFetch("/agency/proposals", { method: "POST", body: JSON.stringify({ company: "Prop VE", phone: "573001112233", country: "VE", plan: "Pro", currency: "USD" }) })).json();
  assert.equal(p.country, "VE");
  assert.match(await (await fetch(base + "/p/" + p.token + "?vista=1")).text(), /Zinli prueba@correo/);
});

test("solo conversaciones nuevas: historial de Kapso, contactos importados y opción solo anuncios", async () => {
  const send = (b: string) => fetch(base + "/webhook/kapso", { method: "POST", body: b, headers: { "x-webhook-signature": crypto.createHmac("sha256", crypto.createHmac("sha256", "a".repeat(64)).update("kapso-webhook").digest("hex")).update(b).digest("hex") } });
  const repliedTo = (n: string, from: number) => graphCalls.slice(from).some((c) => c.body?.to === n && c.body.type === "text");
  await adminFetch("/tenants/spa-kapso/behavior", { method: "PUT", body: JSON.stringify({ reply_scope: "new", mark_read: true }) });
  await wait(1100); // los contactos nuevos deben crearse después de activar la opción
  let from = graphCalls.length;
  await send(inbound("wamid.n1", "Hola, ¿tienen promo?", "777", "573160000009")); // ya conversaba (según Kapso)
  await send(inbound("wamid.n2", "Hola, quiero información", "777", "573160000010")); // nuevo de verdad
  await wait(1500);
  assert.equal(repliedTo("573160000009", from), false, "cliente antiguo según el historial de Kapso");
  assert.equal(repliedTo("573160000010", from), true, "cliente nuevo");
  // Contactos importados del celular (.vcf)
  const vcf = "BEGIN:VCARD\nVERSION:3.0\nFN:Clienta de siempre\nTEL;TYPE=CELL:+57 316 000 0011\nEND:VCARD";
  const imp = await (await adminFetch("/tenants/spa-kapso/known-contacts", { method: "POST", body: JSON.stringify({ text: vcf }) })).json();
  assert.equal(imp.marked, 1);
  from = graphCalls.length;
  await send(inbound("wamid.n3", "Hola amiga", "777", "573160000011"));
  await wait(1200);
  assert.equal(repliedTo("573160000011", from), false, "contacto importado = antiguo");
  // Solo anuncios
  await adminFetch("/tenants/spa-kapso/behavior", { method: "PUT", body: JSON.stringify({ reply_scope: "ads" }) });
  from = graphCalls.length;
  const ad = JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: "777" }, contacts: [{ wa_id: "573160000012", profile: { name: "Lead" } }],
    messages: [{ id: "wamid.n4", from: "573160000012", type: "text", text: { body: "¡Hola! Quiero más información" }, referral: { source_type: "ad", headline: "Sandalias 2x1" } }] } }] }] });
  await send(ad);
  await send(inbound("wamid.n5", "Hola", "777", "573160000013"));
  await wait(1500);
  assert.equal(repliedTo("573160000012", from), true, "llegó desde un anuncio");
  assert.equal(repliedTo("573160000013", from), false, "no llegó desde un anuncio");
  await adminFetch("/tenants/spa-kapso/behavior", { method: "PUT", body: JSON.stringify({ reply_scope: "all" }) });
});

test("clientes nuevos de redes: responde a 'vengo de Instagram' y no a clientes antiguos ni mensajes sueltos", async () => {
  const send = (b: string) => fetch(base + "/webhook/kapso", { method: "POST", body: b, headers: { "x-webhook-signature": crypto.createHmac("sha256", crypto.createHmac("sha256", "a".repeat(64)).update("kapso-webhook").digest("hex")).update(b).digest("hex") } });
  const repliedTo = (n: string, from: number) => graphCalls.slice(from).some((c) => c.body?.to === n && c.body.type === "text");
  await adminFetch("/tenants/spa-kapso/behavior", { method: "PUT", body: JSON.stringify({ reply_scope: "leads" }) });
  await wait(1100);
  const from = graphCalls.length, g0 = geminiCalls.length;
  await send(inbound("wamid.l1", "hola diany vengo de Instagram me interesa este modelo 🤎", "777", "573170000001")); // nuevo de Instagram
  await send(inbound("wamid.l2", "Precio?", "777", "573170000002"));                                                 // frase corta de alguien nuevo
  await send(inbound("wamid.l3", "Hola vengo de Instagram, ¿precio?", "777", "573160000009"));                       // ya conversaba (Kapso)
  await wait(1800);
  assert.equal(repliedTo("573170000001", from), true, "lead nuevo de Instagram");
  assert.equal(repliedTo("573170000002", from), true, "cliente nuevo aunque escriba algo corto");
  assert.equal(repliedTo("573160000009", from), false, "cliente antiguo aunque diga Instagram");
  const prompt = JSON.stringify(geminiCalls.slice(g0).filter((c) => c.body.tools).map((c) => c.body.contents));
  assert.match(prompt, /CLIENTE NUEVO que llega desde Instagram/);
  await adminFetch("/tenants/spa-kapso/behavior", { method: "PUT", body: JSON.stringify({ reply_scope: "all" }) });
});

test("landing de laboratorios: página, oferta y fotos desde el panel", async () => {
  const page = await fetch(base + "/laboratorio");
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /laboratorio/i); assert.doesNotMatch(html, /__SITE_URL__|__OG_IMAGE__/);
  const bad = await adminFetch("/agency/site", { method: "PUT", body: JSON.stringify({ lab_video: "javascript:alert(1)" }) });
  assert.equal(bad.status, 400);
  const r = await (await adminFetch("/agency/site", { method: "PUT", body: JSON.stringify({ lab_offer_until: "2026-12-08", lab_offer_slots: 2, lab_images: { hero: "/uploads/lab.png", malo: "/x", cta: "javascript:x" }, lab_gallery: ["/uploads/a.png", "data:xx"] }) })).json();
  assert.deepEqual(r.lab_images, { hero: "/uploads/lab.png" });
  assert.deepEqual(r.lab_gallery, ["/uploads/a.png"]);
  const pub = await (await fetch(base + "/api/public/site")).json();
  assert.equal(pub.lab_offer_until, "2026-12-08"); assert.equal(pub.lab_offer_slots, 2);
  assert.match(await (await fetch(base + "/lab")).text(), /\/uploads\/lab\.png/);
});

test("demo en vivo de laboratorio: sección, interruptor del panel y validación", async () => {
  const html = await (await fetch(base + "/laboratorio")).text();
  assert.match(html, /id="demo"/); assert.match(html, /application\/ld\+json/); assert.match(html, /FAQPage/);
  assert.equal((await (await fetch(base + "/api/public/site")).json()).lab_demo_live, true);
  const ask = (body: object) => fetch(base + "/api/public/demo", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await ask({ sector: "laboratorio", messages: [] })).status, 400);
  const before = geminiCalls.length;
  const ok = await ask({ sector: "laboratorio", country: "VE", messages: [{ from: "user", text: "¿Cuánto vale el hemograma?" }] });
  assert.equal(ok.status, 200); assert.ok((await ok.json()).reply);
  const sys = JSON.stringify(geminiCalls.slice(before).at(-1)?.body.systemInstruction);
  assert.match(sys, /Laboratorio Vida/); assert.match(sys, /DÓLARES/); assert.match(sys, /Nunca diagnostiques/);
  const before2 = geminiCalls.length;
  const sales = await ask({ sector: "bioagente", country: "EC", messages: [{ from: "user", text: "¿Cuánto cuesta Bioagente?" }] });
  assert.equal(sales.status, 200); assert.equal((await sales.json()).ai, true);
  const sys2 = JSON.stringify(geminiCalls.slice(before2).at(-1)?.body.systemInstruction);
  assert.match(sys2, /asesor comercial virtual de \*Bioagente\*/); assert.match(sys2, /Esencial/); assert.match(sys2, /PayPal/); assert.match(sys2, /NO envía los PDF/);
  await adminFetch("/agency/site", { method: "PUT", body: JSON.stringify({ lab_demo_live: false }) });
  assert.equal((await ask({ sector: "laboratorio", messages: [{ from: "user", text: "hola" }] })).status, 503);
  assert.equal((await (await fetch(base + "/api/public/site")).json()).lab_demo_live, false);
  await adminFetch("/agency/site", { method: "PUT", body: JSON.stringify({ lab_demo_live: true }) });
});

test("píxel de Meta en las landings: se pone desde el panel y se valida", async () => {
  assert.doesNotMatch(await (await fetch(base + "/laboratorio")).text(), /fbq\('init'/, "sin ID no se carga el píxel");
  assert.equal((await adminFetch("/agency/site", { method: "PUT", body: JSON.stringify({ meta_pixel_id: "abc<script>" }) })).status, 400);
  await adminFetch("/agency/site", { method: "PUT", body: JSON.stringify({ meta_pixel_id: "1465788748818366" }) });
  for (const u of ["/laboratorio", "/"]) {
    const html = await (await fetch(base + u)).text();
    assert.match(html, /fbq\('init','1465788748818366'\);fbq\('track','PageView'\)/, u);
    assert.doesNotMatch(html, /<!--META_PIXEL-->/);
  }
  await adminFetch("/agency/site", { method: "PUT", body: JSON.stringify({ meta_pixel_id: "" }) });
});

test("propuesta según el país: método de pago predeterminado, moneda y documento", async () => {
  await adminFetch("/agency/site", { method: "PUT", body: JSON.stringify({ payment_instructions: "Transferencia o Nequi a nombre de la agencia.", payment_mx: "", payment_ec: "", payment_ve: "" }) });
  const mk = async (phone: string, extra: object = {}) => (await (await adminFetch("/agency/proposals", { method: "POST", body: JSON.stringify({ company: "País " + phone, phone, plan: "Pro", ...extra }) })).json());
  const page = async (p: any) => (await fetch(base + "/p/" + p.token + "?vista=1")).text();
  const mx = await mk("5215512345678");
  assert.equal(mx.currency, "USD", "fuera de Colombia la propuesta sale en dólares");
  const mxHtml = await page(mx);
  assert.match(mxHtml, /PayPal/); assert.doesNotMatch(mxHtml, /Nequi/); assert.match(mxHtml, /RFC o CURP/); assert.match(mxHtml, /Cómo pagar desde México/);
  const ve = await page(await mk("584121112233"));
  assert.match(ve, /Binance Pay/); assert.match(ve, /Zinli/); assert.match(ve, /fuera de Venezuela/); assert.match(ve, /Cédula o RIF/); assert.doesNotMatch(ve, /Nequi/);
  const ec = await page(await mk("593991112233"));
  assert.match(ec, /PayPal/); assert.match(ec, /pagos internacionales/); assert.match(ec, /Cédula o RUC/);
  const co = await mk("573001119999");
  assert.equal(co.currency, "COP");
  const coHtml = await page(co);
  assert.match(coHtml, /PRUEBA-CO|Nequi/); assert.match(coHtml, /Cédula o NIT/); assert.doesNotMatch(coHtml, /Binance|PayPal/);
  // Lo escrito en el panel para el país manda sobre el predeterminado
  await adminFetch("/agency/site", { method: "PUT", body: JSON.stringify({ payment_mx: "PayPal: pagos@agencia.test" }) });
  assert.match(await page(mx), /pagos@agencia\.test/);
  const site = await (await adminFetch("/agency/site")).json();
  assert.match(site.payment_defaults.VE, /Binance/);
});

test("nunca deja sin respuesta: anuncio de un cliente antiguo y IA que no escribe en el primer intento", async () => {
  const send = (b: string) => fetch(base + "/webhook/kapso", { method: "POST", body: b, headers: { "x-webhook-signature": crypto.createHmac("sha256", crypto.createHmac("sha256", "a".repeat(64)).update("kapso-webhook").digest("hex")).update(b).digest("hex") } });
  const repliedTo = (n: string, from: number) => graphCalls.slice(from).some((c) => c.body?.to === n && c.body.type === "text");
  // Con "solo nuevas", alguien que ya conversaba (según Kapso) pero toca el botón de un anuncio SÍ se atiende
  await adminFetch("/tenants/spa-kapso/behavior", { method: "PUT", body: JSON.stringify({ reply_scope: "new" }) });
  let from = graphCalls.length;
  await send(JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: "777" }, contacts: [{ wa_id: "573160000009", profile: { name: "Antigua" } }],
    messages: [{ id: "wamid.ad-old", from: "573160000009", type: "text", text: { body: "¡Hola! Quiero más información" }, referral: { source_type: "ad", headline: "Hamsashoes" } }] } }] }] }));
  await wait(1500);
  assert.equal(repliedTo("573160000009", from), true, "llegó por un anuncio pagado: se responde");
  await adminFetch("/tenants/spa-kapso/behavior", { method: "PUT", body: JSON.stringify({ reply_scope: "all" }) });
  // La IA solo "pensó" y no escribió: se reintenta y el cliente recibe respuesta
  from = graphCalls.length;
  await send(inbound("wamid.vacio", "prueba sin texto: me regalan catálogo", "777", "573160000077"));
  await wait(1800);
  assert.ok(graphCalls.slice(from).some((c) => c.body?.to === "573160000077" && /catálogo/.test(c.body?.text?.body ?? "")), "responde tras el reintento");
});

test("clientes con @usuario (sin número): se reciben, se responden con su ID de usuario y se unen si luego llega el número", async () => {
  const send = (b: string) => fetch(base + "/webhook/kapso", { method: "POST", body: b, headers: { "x-webhook-signature": crypto.createHmac("sha256", crypto.createHmac("sha256", "a".repeat(64)).update("kapso-webhook").digest("hex")).update(b).digest("hex") } });
  const bsuid = "CO.13491208655302741918";
  const from = graphCalls.length;
  await send(JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: "777" },
    contacts: [{ user_id: bsuid, profile: { username: "@patriciia101929" } }],
    messages: [{ id: "wamid.bsuid1", from_user_id: bsuid, username: "@patriciia101929", type: "text", text: { body: "¡Hola! Quiero más información" }, referral: { source_type: "ad", headline: "Hamsashoes" } }] } }] }] }));
  await wait(1500);
  const sent = graphCalls.slice(from).filter((c) => c.body?.recipient === bsuid && c.body.type === "text");
  assert.ok(sent.length, "responde usando el ID de usuario en 'recipient'");
  assert.ok(sent.every((c) => c.body.to === undefined), "no envía el ID de usuario en 'to'");
  const list = await (await adminFetch("/tenants/spa-kapso/contacts")).json();
  const arr = Array.isArray(list) ? list : list.contacts ?? list.items ?? [];
  const c = arr.find((x: any) => x.wa_id === bsuid);
  assert.ok(c, "el contacto queda guardado con su ID de usuario");
  assert.equal(c.profile_name, "@patriciia101929", "se muestra con su @usuario");
  // Si después llega con su número, sigue siendo el mismo chat
  await send(JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: "777" },
    contacts: [{ wa_id: "573109990001", user_id: bsuid, profile: { name: "Patricia" } }],
    messages: [{ id: "wamid.bsuid2", from: "573109990001", from_user_id: bsuid, type: "text", text: { body: "¿Precio?" } }] } }] }] }));
  await wait(1500);
  const arr2 = await (await adminFetch("/tenants/spa-kapso/contacts")).json();
  const all = Array.isArray(arr2) ? arr2 : arr2.contacts ?? arr2.items ?? [];
  assert.ok(all.some((x: any) => x.wa_id === "573109990001" && x.id === c.id), "mismo chat, ahora con número");
});

test("entrenar al asistente: información, indicaciones, enlaces, catálogo con fotos y chat de prueba", async () => {
  const cr = await adminFetch("/tenants", { method: "POST", body: JSON.stringify({ id: "lab-cat", name: "Lab Catálogo", phone_number_id: "8995", waba_id: "4455", access_token: "EAAG-cat", provider: "gemini", business_type: "laboratorio", knowledge: "Hemograma $25.000" }) });
  assert.equal(cr.status, 200, await cr.text());
  // Validaciones
  assert.equal((await adminFetch("/tenants/lab-cat/training", { method: "PUT", body: JSON.stringify({ links: [{ label: "x", url: "javascript:alert(1)" }] }) })).status, 400);
  assert.equal((await adminFetch("/tenants/lab-cat/training", { method: "PUT", body: JSON.stringify({ knowledge: "x".repeat(30001) }) })).status, 400);
  const tr = await (await adminFetch("/tenants/lab-cat/training", { method: "PUT", body: JSON.stringify({
    agent_name: "Sofi", instructions: "• Siempre termina invitando a agendar", knowledge: "Hemograma $25.000 · resultado el mismo día",
    links: [{ label: "Agendar cita", url: "https://lab.example.com/citas" }] }) })).json();
  assert.equal(tr.agent_name, "Sofi"); assert.equal(tr.links.length, 1); assert.equal(tr.group, "salud");
  // Leer una página interna está bloqueado (protección SSRF)
  const imp = await adminFetch("/tenants/lab-cat/training/import-url", { method: "POST", body: JSON.stringify({ url: "http://127.0.0.1:3999/health" }) });
  assert.equal(imp.status, 400, await imp.text());
  // Catálogo de Meta: se descubre desde la WABA, omite ocultos y marca agotados
  const sy = await (await adminFetch("/tenants/lab-cat/catalog/sync", { method: "POST", body: "{}" })).json();
  assert.equal(sy.count, 2); assert.equal(sy.catalog_id, "98765432101");
  assert.equal(sy.products.find((p: any) => p.retailer_id === "LIP-02").available, 0);
  // Producto a mano
  assert.equal((await adminFetch("/tenants/lab-cat/catalog/products", { method: "POST", body: JSON.stringify({ name: "Glicemia", image_url: "http://inseguro.com/a.jpg" }) })).status, 400, "foto debe ser https");
  const man = await (await adminFetch("/tenants/lab-cat/catalog/products", { method: "POST", body: JSON.stringify({ name: "Glicemia", price: "$12.000", retailer_id: "GLI-03" }) })).json();
  assert.equal(man.count, 3);
  // El prompt lleva indicaciones, enlaces y catálogo
  const g0 = geminiCalls.length;
  const t = await (await adminFetch("/tenants/lab-cat/training/test", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", text: "Hola, muéstrame el hemograma" }] }) })).json();
  const sys = JSON.stringify(geminiCalls[g0].body.systemInstruction);
  assert.match(sys, /Siempre termina invitando a agendar/); assert.match(sys, /lab\.example\.com\/citas/); assert.match(sys, /ref HEM-01 · Hemograma completo · \$25\.000/); assert.match(sys, /AGOTADO/);
  // Chat de prueba: simula la foto y no envía nada por WhatsApp
  const sent0 = graphCalls.filter((c: any) => c.body?.type === "image").length;
  assert.equal(t.products.length, 1); assert.equal(t.products[0].image_url, "https://cdn.example.com/hem.jpg"); assert.match(t.reply, /agendo/);
  assert.equal(graphCalls.filter((c: any) => c.body?.type === "image").length, sent0, "la prueba no envía nada");
  // Conversación real por WhatsApp: envía la foto del producto con nombre y precio
  const b = inbound("wamid.cat1", "Hola, muéstrame el hemograma", "8995", "573150000041");
  await fetch(base + "/webhook", { method: "POST", body: b, headers: { "x-hub-signature-256": sign(b) } });
  await wait(1800);
  const img = graphCalls.find((c: any) => c.body?.type === "image" && c.body?.to === "573150000041");
  assert.ok(img, "envió la foto");
  assert.equal(img.body.image.link, "https://cdn.example.com/hem.jpg");
  assert.match(img.body.image.caption, /Hemograma completo[\s\S]*\$25\.000/);
  assert.ok(graphCalls.some((c: any) => c.body?.to === "573150000041" && c.body?.type === "text" && /agendo/.test(c.body.text.body)), "y luego el texto");
});

test("claves de Gemini de respaldo: si la principal se queda sin cupo, responde con la siguiente", async () => {
  await adminFetch("/tenants", { method: "POST", body: JSON.stringify({ id: "resp", name: "Tienda R", phone_number_id: "8996", access_token: "EAAG-r", provider: "gemini", knowledge: "Tenis $100.000" }) });
  const main = "AIzaSinCupo000000000000000000000000000", backup = "AIzaRespaldo0000000000000000000000000";
  const r1 = await (await adminFetch("/agency/clients/resp/gemini-key", { method: "PUT", body: JSON.stringify({ key: main }) })).json();
  assert.ok(r1.ok, "la principal se guarda aunque esté sin cupo");
  assert.equal((await adminFetch("/agency/clients/resp/gemini-key", { method: "PUT", body: JSON.stringify({ key: "corta", backup: true }) })).status, 400);
  assert.equal((await adminFetch("/agency/clients/resp/gemini-key", { method: "PUT", body: JSON.stringify({ key: main, backup: true }) })).status, 400, "no repite la principal");
  const r2 = await (await adminFetch("/agency/clients/resp/gemini-key", { method: "PUT", body: JSON.stringify({ key: backup, backup: true }) })).json();
  assert.deepEqual(r2.backups, ["…0000"]);
  const pub = await (await adminFetch("/tenants/resp")).json();
  assert.equal(pub.gemini_backup_enc, undefined, "nunca expone las claves");
  const g0 = geminiCalls.length;
  const t = await (await adminFetch("/tenants/resp/ai-test", { method: "POST", body: "{}" })).json();
  assert.ok(t.ok, JSON.stringify(t));
  const used = geminiCalls.slice(g0).map((c: any) => c.key);
  assert.ok(used.includes(main) && used[used.length - 1] === backup, "probó la principal y respondió con el respaldo");
  // La principal queda "enfriando": la siguiente vez arranca directo con el respaldo
  const g1 = geminiCalls.length;
  assert.ok((await (await adminFetch("/tenants/resp/ai-test", { method: "POST", body: "{}" })).json()).ok);
  assert.equal(geminiCalls[g1].key, backup);
  assert.deepEqual((await (await adminFetch("/agency/clients/resp/gemini-backup/0", { method: "DELETE" })).json()).backups, []);
});

test("alertas al equipo: con la ventana cerrada usan plantilla, si no está lista quedan en cola y llegan al escribir", async () => {
  await adminFetch("/tenants", { method: "POST", body: JSON.stringify({ id: "alertas2", name: "Fundación A", phone_number_id: "8997", waba_id: "7788", access_token: "EAAG-al", provider: "gemini", knowledge: "Tenis $100.000" }) });
  // Guardar los números pide la plantilla a Meta automáticamente
  const g0 = graphCalls.length;
  await adminFetch("/tenants/alertas2/alerts", { method: "PUT", body: JSON.stringify({ alert_phones: "+593 99 936 4618" }) });
  await wait(400);
  assert.ok(graphCalls.slice(g0).some((c: any) => c.url.includes("/7788/message_templates") && c.method === "POST" && c.body.name === "alerta_equipo_bioagente"), "creó la plantilla sola");
  // Llega un cliente nuevo que necesita asesora: el número del equipo nunca escribió → va por plantilla
  const g1 = graphCalls.length;
  const b = inbound("wamid.al1", "Tienen los negros en talla 40?", "8997", "593990000001");
  await fetch(base + "/webhook", { method: "POST", body: b, headers: { "x-hub-signature-256": sign(b) } });
  await wait(1800);
  const tpl = graphCalls.slice(g1).find((c: any) => c.body?.to === "593999364618");
  assert.ok(tpl, "envió la alerta");
  assert.equal(tpl.body.type, "template");
  assert.equal(tpl.body.template.name, "alerta_equipo_bioagente");
  assert.ok(tpl.body.template.components[0].parameters.every((p: any) => !/\n/.test(p.text)), "parámetros sin saltos de línea");
  // Si Meta rechaza un texto después por ventana cerrada (131047), se reintenta con la plantilla
  const st = JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: "8997" },
    statuses: [{ id: "wamid.noexiste", status: "failed", recipient_id: "593999364618", errors: [{ code: 131047 }] }] } }] }] });
  assert.equal((await fetch(base + "/webhook", { method: "POST", body: st, headers: { "x-hub-signature-256": sign(st) } })).status, 200);
  // Plantilla aún no aprobada: la alerta queda en cola y le llega apenas ese número escribe al negocio
  await adminFetch("/tenants/alertas2/alerts", { method: "PUT", body: JSON.stringify({ alert_phones: "+593 99 900 0777" }) });
  const b2 = inbound("wamid.al2", "Tienen los negros en talla 40?", "8997", "593990000002");
  await fetch(base + "/webhook", { method: "POST", body: b2, headers: { "x-hub-signature-256": sign(b2) } });
  await wait(1800);
  const lab = await (await adminFetch("/tenants/alertas2/labels")).json();
  assert.match(lab.alert_error ?? "", /revisión de Meta|guardada/);
  const g2 = graphCalls.length;
  const hi = inbound("wamid.al3", "hola", "8997", "593999000777");
  await fetch(base + "/webhook", { method: "POST", body: hi, headers: { "x-hub-signature-256": sign(hi) } });
  await wait(600);
  const q = graphCalls.slice(g2).find((c: any) => c.body?.to === "593999000777" && c.body?.type === "text");
  assert.ok(q && /alerta pendiente/.test(q.body.text.body) && q.body.text.body.includes("593990000002"), "entregó la alerta en cola");
  assert.equal((await (await adminFetch("/tenants/alertas2/labels")).json()).alert_error, null);
  // El negocio elige cuándo avisar y prueba sus alertas
  await adminFetch("/tenants/alertas2/alerts", { method: "PUT", body: JSON.stringify({ alert_phones: "+593 99 900 0777", alert_labels: ["pedido", "asesora"] }) });
  const lab2 = await (await adminFetch("/tenants/alertas2/labels")).json();
  assert.deepEqual(lab2.alert_labels, ["pedido", "asesora"]); assert.equal(lab2.can_template, true);
  const g3 = graphCalls.length;
  const b3 = inbound("wamid.al4", "Tienen los negros en talla 40?", "8997", "593990000003");
  await fetch(base + "/webhook", { method: "POST", body: b3, headers: { "x-hub-signature-256": sign(b3) } });
  await wait(1800);
  assert.ok(!graphCalls.slice(g3).some((c: any) => c.body?.to === "593999000777"), "disponibilidad apagada: no avisa");
  const tr = await (await adminFetch("/tenants/alertas2/alerts/test", { method: "POST", body: "{}" })).json();
  assert.equal(tr.results.length, 1); assert.equal(tr.results[0].ok, true);
  assert.ok(graphCalls.some((c: any) => c.body?.to === "593999000777" && /Prueba de alertas/.test(c.body?.text?.body ?? "")));
});

test("cuando la IA vuelve a funcionar (clave nueva), responde a quienes quedaron con el mensaje de cortesía", async () => {
  await adminFetch("/tenants", { method: "POST", body: JSON.stringify({ id: "fabi", name: "Lab Fabi", phone_number_id: "8998", access_token: "EAAG-f", provider: "gemini", knowledge: "Hemograma $25.000" }) });
  await adminFetch("/agency/clients/fabi/gemini-key", { method: "PUT", body: JSON.stringify({ key: "AIzaSinCupo000000000000000000000000000" }) });
  const b = inbound("wamid.fab1", "Hola Dra buenas noches", "8998", "573110000099");
  await fetch(base + "/webhook", { method: "POST", body: b, headers: { "x-hub-signature-256": sign(b) } });
  await wait(9000);
  const c = (await (await adminFetch("/tenants/fabi/contacts")).json()).find((x: any) => x.wa_id === "573110000099");
  let msgs = (await (await adminFetch(`/tenants/fabi/contacts/${c.id}/messages`)).json()).messages;
  assert.equal(msgs.filter((m: any) => m.direction === "out").map((m: any) => m.sender).join(), "system", "solo el mensaje de cortesía");
  // Se guarda una clave que funciona: responde de inmediato al que esperaba
  const r = await (await adminFetch("/agency/clients/fabi/gemini-key", { method: "PUT", body: JSON.stringify({ key: "AIzaRespaldo0000000000000000000000000" }) })).json();
  assert.equal(r.retried, 1);
  await wait(1500);
  msgs = (await (await adminFetch(`/tenants/fabi/contacts/${c.id}/messages`)).json()).messages;
  assert.ok(msgs.some((m: any) => m.direction === "out" && m.sender === "bot"), "el asistente respondió");
  const hs = await (await adminFetch("/tenants/fabi/handoffs")).json();
  assert.ok(!(Array.isArray(hs) ? hs : hs.handoffs ?? []).some((h: any) => h.contact_id === c.id), "ya no está en Requieren humano");
});

test("conexión de WhatsApp: detecta que dejaron de llegar mensajes y el diagnóstico vuelve a suscribir la app", async () => {
  await adminFetch("/tenants", { method: "POST", body: JSON.stringify({ id: "silencio", name: "Lab Silencio", phone_number_id: "8999", waba_id: "9911", access_token: "EAAG-s", provider: "gemini", knowledge: "x" }) });
  for (let i = 0; i < 16; i++) {
    const b = inbound(`wamid.sil${i}`, "hola", "8999", `5731100001${String(i).padStart(2, "0")}`);
    await fetch(base + "/webhook", { method: "POST", body: b, headers: { "x-hub-signature-256": sign(b) } });
  }
  await wait(1500);
  assert.equal((await (await adminFetch("/tenants/silencio/stats")).json()).inbound.stalled, false, "recibe mensajes: todo normal");
  { const { default: Database } = await import("better-sqlite3"); const db = new Database(DB); db.prepare("UPDATE messages SET created_at = datetime('now','-3 days') WHERE tenant_id = 'silencio'").run(); db.close(); }
  const st = (await (await adminFetch("/tenants/silencio/stats")).json()).inbound;
  assert.equal(st.stalled, true, "3 días sin mensajes en un número activo");
  const g0 = graphCalls.length;
  const r = await (await adminFetch("/tenants/silencio/whatsapp-check", { method: "POST", body: "{}" })).json();
  assert.equal(r.ok, true); assert.equal(r.fixed, true);
  assert.ok(graphCalls.slice(g0).some((c: any) => c.url.includes("/9911/subscribed_apps") && c.method === "POST"), "volvió a suscribir la app");
});

test("clientes: archivar libera el número y lo oculta, restaurar lo devuelve, eliminar borra todo", async () => {
  await adminFetch("/tenants", { method: "POST", body: JSON.stringify({ id: "dup-a", name: "Lab Duplicado", phone_number_id: "7001", access_token: "EAAG-d", provider: "gemini", knowledge: "x" }) });
  const b = inbound("wamid.dup1", "hola", "7001", "573120000001");
  await fetch(base + "/webhook", { method: "POST", body: b, headers: { "x-hub-signature-256": sign(b) } });
  await wait(1200);
  assert.equal((await adminFetch("/agency/clients/dup-a/archive", { method: "POST", body: "{}" })).status, 200);
  const list = await (await adminFetch("/agency/clients")).json();
  assert.ok(!list.some((c: any) => c.id === "dup-a"), "ya no aparece en la lista");
  assert.ok((await (await adminFetch("/agency/clients-archived")).json()).some((c: any) => c.id === "dup-a"));
  // El número quedó libre: otro cliente lo puede usar
  const r2 = await adminFetch("/tenants", { method: "POST", body: JSON.stringify({ id: "dup-b", name: "Lab Nuevo", phone_number_id: "7001", access_token: "EAAG-d2", provider: "gemini", knowledge: "x" }) });
  assert.equal(r2.status, 200, await r2.text());
  // Restaurar: el número ya lo usa otro cliente, así que vuelve sin número
  const rs = await (await adminFetch("/agency/clients/dup-a/restore", { method: "POST", body: "{}" })).json();
  assert.equal(rs.phone_restored, false);
  // Eliminar: exige el nombre exacto y borra contactos y mensajes
  assert.equal((await adminFetch("/agency/clients/dup-a", { method: "DELETE", body: JSON.stringify({ confirm: "otro" }) })).status, 400);
  assert.equal((await adminFetch("/agency/clients/dup-a", { method: "DELETE", body: JSON.stringify({ confirm: "lab duplicado" }) })).status, 200);
  assert.equal((await adminFetch("/tenants/dup-a")).status, 404);
  const { default: Database } = await import("better-sqlite3"); const db = new Database(DB);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM contacts WHERE tenant_id = 'dup-a'").get() as any).n, 0); db.close();
});
