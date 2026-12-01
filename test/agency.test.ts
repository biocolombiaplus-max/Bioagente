/** Módulo de agencia: cobros cada 30 días, suspensión automática, recibos, contratos y landing. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";

const PORT = 3997, base = `http://127.0.0.1:${PORT}`, ADMIN = "adm-key";
const DB = `data/test-agency-${process.pid}.db`;
let app: ChildProcess;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const api = (p: string, method = "GET", body?: unknown) =>
  fetch(base + "/api" + p, { method, headers: { "Content-Type": "application/json", Authorization: "Bearer " + ADMIN }, body: body ? JSON.stringify(body) : undefined });
// Fechas en hora de Colombia, igual que el servidor
const addDays = (d: number) => {
  const x = new Date(new Date().toLocaleDateString("en-CA", { timeZone: "America/Bogota" }) + "T12:00:00Z");
  x.setUTCDate(x.getUTCDate() + d);
  return x.toISOString().slice(0, 10);
};

before(async () => {
  app = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    env: { ...process.env, PORT: String(PORT), META_APP_SECRET: "s", WEBHOOK_VERIFY_TOKEN: "v", ADMIN_API_KEY: ADMIN, MASTER_KEY: "d".repeat(64), DATABASE_PATH: DB, GEMINI_API_KEY: "", ADMIN_PIN: "123456" },
    stdio: "inherit",
  });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(base + "/health")).ok) return; } catch {} await wait(200); }
  throw new Error("no arrancó");
});
after(() => { app.kill(); for (const f of [DB, DB + "-wal", DB + "-shm"]) fs.rmSync(f, { force: true }); });

test("landing pública y prospectos", async () => {
  const html = await (await fetch(base + "/")).text();
  assert.match(html, /¿Qué negocio quieres automatizar\?/);
  const site = await (await fetch(base + "/api/public/site")).json();
  assert.ok(site.sectors.length >= 8);
  assert.ok(site.sectors.some((s: any) => s.id === "calzado"));
  assert.equal(site.sectors[0].knowledge, undefined, "no expone el conocimiento interno");
  assert.equal(site.demo_live, false, "sin GEMINI_API_KEY la demo en vivo se apaga");
  assert.deepEqual(site.plans.map((p: any) => p.price), [80000, 160000, 350000]);
  assert.deepEqual(site.plans.map((p: any) => p.conversations), [300, 1000, 3000]);
  assert.equal((await fetch(base + "/api/public/lead", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Pedro", phone: "300 111 2233", sector: "Calzado" }) })).status, 200);
  const leads = await (await api("/agency/leads")).json();
  assert.equal(leads[0].name, "Pedro");
  assert.equal((await fetch(base + "/api/agency/leads")).status, 401, "el módulo de agencia exige llave");
});

test("cliente sin WhatsApp aún, pago, recibo, vencimiento, suspensión y reactivación", async () => {
  let r = await api("/agency/clients", "POST", { id: "calzado-andino", name: "Calzado Andino", billing: { contact_name: "Marta", contact_phone: "3001234567", plan: "Pro", monthly_price: 490000, grace_days: 3 } });
  assert.equal(r.status, 200);
  let c = await r.json();
  assert.equal(c.whatsapp_ready, false);
  assert.equal(c.billing_status.status, "sin_fecha");

  // Primer pago: desde hoy +30 días
  r = await api("/agency/clients/calzado-andino/payments", "POST", { amount: 490000, method: "Nequi", months: 1 });
  const p = await r.json();
  assert.equal(p.number, "RC-000001");
  assert.equal(p.period_to, addDays(30));
  const receipt = await (await fetch(base + "/r/" + p.token)).text();
  assert.match(receipt, /RC-000001/); assert.match(receipt, /490\.000/); assert.match(receipt, /PAGADO/);

  // Segundo pago por adelantado: suma 30 días desde la fecha de corte (no desde hoy)
  const p2 = await (await api("/agency/clients/calzado-andino/payments", "POST", { amount: 490000, months: 1 })).json();
  assert.equal(p2.period_from, addDays(30));
  assert.equal(p2.period_to, addDays(60));

  // Simula vencimiento: fecha de corte hace 5 días con 3 de gracia => suspensión
  await api("/agency/clients/calzado-andino/billing", "PUT", { next_due_date: addDays(-5) });
  const run = await (await api("/agency/billing/run", "POST")).json();
  assert.deepEqual(run.suspended, ["calzado-andino"]);
  c = (await (await api("/agency/clients")).json()).find((x: any) => x.id === "calzado-andino");
  assert.equal(c.active, 0);
  assert.equal(c.billing_status.status, "suspendido");

  // Pago => se reactiva y el nuevo periodo empieza hoy
  const p3 = await (await api("/agency/clients/calzado-andino/payments", "POST", { amount: 490000, months: 1 })).json();
  assert.equal(p3.period_from, addDays(0));
  c = (await (await api("/agency/clients")).json()).find((x: any) => x.id === "calzado-andino");
  assert.equal(c.active, 1);
  assert.equal(c.billing_status.status, "al_dia");
  assert.equal(c.usage.conversations, 0);
  assert.equal(c.usage.conversation_limit, 1000, "el plan Pro incluye 1.000 conversaciones");
  assert.equal(c.usage.margin_cop, 490000);
  const ov = await (await api("/agency/overview")).json();
  assert.equal(ov.mrr, 490000);
});

test("contrato con aceptación electrónica", async () => {
  await api("/agency/site", "PUT", { agency_name: "BioMarketing", agency_nit: "900.123.456-7" });
  const k = await (await api("/agency/clients/calzado-andino/contracts", "POST")).json();
  assert.match(k.body, /Calzado Andino/); assert.match(k.body, /\$490\.000/); assert.match(k.body, /900\.123\.456-7/);
  assert.doesNotMatch(k.body, /\{\{/);
  const form = new URLSearchParams({ name: "Marta Ríos", doc: "43123456", ok: "on" });
  const r = await fetch(`${base}/c/${k.token}/accept`, { method: "POST", body: form, redirect: "manual" });
  assert.equal(r.status, 303);
  const page = await (await fetch(`${base}/c/${k.token}`)).text();
  assert.match(page, /aceptado electrónicamente/); assert.match(page, /Marta Ríos/);
});

test("subida de imágenes: rechaza SVG", async () => {
  const png = "data:image/png;base64," + Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
  const ok = await (await api("/agency/uploads", "POST", { data: png })).json();
  assert.match(ok.url, /^\/uploads\/[a-f0-9]+\.png$/);
  assert.equal((await fetch(base + ok.url)).status, 200);
  const svg = "data:image/svg+xml;base64," + Buffer.from("<svg/>").toString("base64");
  assert.equal((await api("/agency/uploads", "POST", { data: svg })).status, 400);
});

test("acceso con PIN: sesión, bloqueo por intentos y cierre de sesión", async () => {
  const login = (pin: string, ip: string) =>
    fetch(base + "/api/login", { method: "POST", headers: { "Content-Type": "application/json", "x-forwarded-for": ip }, body: JSON.stringify({ pin }) });
  assert.equal((await fetch(base + "/admin", { redirect: "manual" })).headers.get("location"), "/panel/agencia.html");
  const r = await login("123456", "10.0.0.1");
  assert.equal(r.status, 200);
  const { token } = await r.json();
  assert.match(token, /^ses_/);
  const me = await fetch(base + "/api/agency/overview", { headers: { Authorization: "Bearer " + token } });
  assert.equal(me.status, 200, "la sesión da acceso al centro de control");

  for (let i = 0; i < 5; i++) assert.equal((await login("000000", "10.0.0.2")).status, 401);
  assert.equal((await login("123456", "10.0.0.2")).status, 429, "tras 5 intentos fallidos se bloquea aunque el PIN sea correcto");

  await fetch(base + "/api/logout", { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: "{}" });
  assert.equal((await fetch(base + "/api/agency/overview", { headers: { Authorization: "Bearer " + token } })).status, 401);
});

test("clientes en dólares (Venezuela, Ecuador, México) y país del prospecto", async () => {
  const site = await (await fetch(base + "/api/public/site")).json();
  assert.deepEqual(site.plans.map((p: any) => p.price_usd), [25, 45, 95]);
  await api("/agency/clients", "POST", { id: "tienda-caracas", name: "Tienda Caracas", billing: { plan: "Pro", currency: "USD", monthly_price: 45, contact_name: "Luis" } });
  const p = await (await api("/agency/clients/tienda-caracas/payments", "POST", { amount: 45, months: 1 })).json();
  assert.equal(p.currency, "USD");
  assert.match(await (await fetch(base + "/r/" + p.token)).text(), /US\$45 USD/);
  const k = await (await api("/agency/clients/tienda-caracas/contracts", "POST")).json();
  assert.match(k.body, /US\$45 USD/);
  const ov = await (await api("/agency/overview")).json();
  assert.equal(ov.mrr_usd, 45);
  assert.equal(ov.collected_this_month_usd, 45);
  await fetch(base + "/api/public/lead", { method: "POST", headers: { "Content-Type": "application/json", "x-forwarded-for": "9.9.9.9" }, body: JSON.stringify({ name: "Ana", phone: "+58 414 1234567", country: "Venezuela" }) });
  const leads = await (await api("/agency/leads")).json();
  assert.equal(leads[0].country, "Venezuela");
});
