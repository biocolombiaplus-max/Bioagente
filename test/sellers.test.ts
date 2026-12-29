/** Programa de vendedoras: registro, atribución, comisiones y portal. */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";

const PORT = 3988, base = `http://127.0.0.1:${PORT}`, ADMIN = "adm-sell";
const DB = `data/test-sellers-${process.pid}.db`;
let app: ChildProcess;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const adm = (p: string, method = "GET", body?: unknown) =>
  fetch(base + "/api" + p, { method, headers: { "Content-Type": "application/json", Authorization: "Bearer " + ADMIN }, body: body ? JSON.stringify(body) : undefined });
const day = (d: number) => { const x = new Date(new Date().toLocaleDateString("en-CA", { timeZone: "America/Bogota" }) + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() + d); return x.toISOString().slice(0, 10); };

before(async () => {
  app = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    env: { ...process.env, PORT: String(PORT), ADMIN_API_KEY: ADMIN, MASTER_KEY: "e".repeat(64), DATABASE_PATH: DB, LANDING_URL: "https://bioagente.vercel.app", GEMINI_API_KEY: "" },
    stdio: "inherit",
  });
  for (let i = 0; i < 50; i++) { try { if ((await fetch(base + "/health")).ok) return; } catch {} await wait(200); }
  throw new Error("no arrancó");
});
after(() => { app.kill(); for (const f of [DB, DB + "-wal", DB + "-shm"]) fs.rmSync(f, { force: true }); });

test("vendedoras: registro, código, prospectos, comisiones y pagos", async () => {
  const { url } = await (await adm("/agency/sellers/invite", "POST", { label: "prueba" })).json();
  const invite = new URL(url).searchParams.get("i")!;
  assert.equal((await fetch(base + "/vendedoras?i=" + invite)).status, 200);
  const inv = await (await fetch(base + "/api/seller/invite/" + invite)).json();
  assert.equal(inv.valid, true); assert.equal(inv.rates.sale, 50000);

  const reg = async (b: any) => fetch(base + "/api/seller/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) });
  assert.equal((await reg({ invite: "malo", name: "X Y Z", email: "x@x.co", phone: "3001112222", password: "12345678" })).status, 410);
  assert.equal((await reg({ invite, name: "Ana María Ríos", email: "ana@correo.co", phone: "300 111 2222", password: "corta" })).status, 400);
  const r = await (await reg({ invite, name: "Ana María Ríos", email: "Ana@Correo.co", phone: "300 111 2222", password: "clave-segura-1", payout: "Nequi 3001112222" })).json();
  assert.match(r.code, /^ANAMA\d{2}$/);
  assert.equal((await reg({ invite, name: "Ana Bis", email: "ana@correo.co", phone: "3001112222", password: "clave-segura-1" })).status, 400, "correo repetido");

  const login = await fetch(base + "/api/seller/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "ana@correo.co", password: "clave-segura-1" }) });
  const { token } = await login.json();
  const me = (p: string) => fetch(base + "/api/seller" + p, { headers: { Authorization: "Bearer " + token } }).then((x) => x.json());
  const m = await me("/me");
  assert.equal(m.link, `https://bioagente.vercel.app/?ref=${r.code}`);
  assert.equal((await fetch(base + "/api/seller/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "ana@correo.co", password: "mala" }) })).status, 401);

  // Prospecto que llega por su enlace
  await fetch(base + "/api/public/lead", { method: "POST", headers: { "Content-Type": "application/json", "x-forwarded-for": "8.8.8.8" }, body: JSON.stringify({ name: "Clínica Sol", phone: "3015556666", ref: r.code.toLowerCase() }) });
  await fetch(base + "/api/public/lead", { method: "POST", headers: { "Content-Type": "application/json", "x-forwarded-for": "8.8.4.4" }, body: JSON.stringify({ name: "Otro", phone: "3015557777", ref: "NOEXISTE1" }) });
  const leads = await me("/leads");
  assert.equal(leads.length, 1); assert.equal(leads[0].name, "Clínica Sol");

  // La agencia crea el cliente asignado a la vendedora y registra pagos
  const sellerId = m.seller.id;
  await adm("/agency/clients", "POST", { id: "clinica-sol", name: "Clínica Sol", billing: { seller_id: sellerId, monthly_price: 160000, contact_name: "Dra. Sol", contact_phone: "3015556666" } });
  await adm("/agency/clients/clinica-sol/payments", "POST", { amount: 250000, months: 0, concept: "Configuración" }); // instalación: no genera comisión
  await adm("/agency/clients/clinica-sol/payments", "POST", { amount: 160000, months: 1 });                          // primer mes: venta
  await adm("/agency/clients/clinica-sol/payments", "POST", { amount: 160000, months: 1 });                          // renovación antes del corte: a tiempo
  await adm("/agency/clients/clinica-sol/billing", "PUT", { next_due_date: day(-2) });
  await adm("/agency/clients/clinica-sol/payments", "POST", { amount: 160000, months: 1 });                          // pagó 2 días tarde: sin comisión
  const coms = await me("/commissions");
  assert.deepEqual(coms.map((c: any) => [c.type, c.amount]).reverse(), [["venta", 50000], ["mensualidad", 12000]]);

  const clients = await me("/clients");
  assert.equal(clients[0].name, "Clínica Sol"); assert.equal(clients[0].steps.pago, true); assert.equal(clients[0].steps.whatsapp, false);
  const stats = (await me("/me")).stats;
  assert.equal(stats.pending, 62000); assert.equal(stats.sales, 1); assert.equal(stats.leads, 1);

  // Superadministrador paga y ve el detalle
  const list = await (await adm("/agency/sellers")).json();
  assert.equal(list[0].stats.pending, 62000);
  assert.equal((await (await adm(`/agency/sellers/${sellerId}/pay-all`, "POST")).json()).paid, 2);
  assert.equal((await me("/me")).stats.paid, 62000);

  // Suspendida: no puede entrar
  await adm(`/agency/sellers/${sellerId}`, "PATCH", { status: "suspendida" });
  assert.equal((await fetch(base + "/api/seller/me", { headers: { Authorization: "Bearer " + token } })).status, 401);
  assert.equal((await fetch(base + "/api/agency/sellers", { headers: { Authorization: "Bearer " + token } })).status, 401, "una vendedora no entra al panel de agencia");
});

test("formulario de alta: crea el cliente con su agente entrenado y lo asigna a la vendedora", async () => {
  const post = (b: any, ip: string) => fetch(base + "/api/public/intake", { method: "POST", headers: { "Content-Type": "application/json", "x-forwarded-for": ip }, body: JSON.stringify(b) });
  const cfg = await (await fetch(base + "/api/public/intake/config")).json();
  assert.ok(cfg.sectors.length > 5 && cfg.plans.length === 3);
  assert.equal((await fetch(base + "/formulario")).status, 200);

  const { url } = await (await adm("/agency/sellers/invite", "POST", {})).json();
  const invite = new URL(url).searchParams.get("i")!;
  const { code } = await (await fetch(base + "/api/seller/register", { method: "POST", headers: { "Content-Type": "application/json", "x-forwarded-for": "9.9.9.1" }, body: JSON.stringify({ invite, name: "Laura Gómez", email: "laura@correo.co", phone: "3009998888", password: "clave-segura-2" }) })).json();

  const good = {
    business_name: "Laboratorio Clínico Vida", sector: "laboratorio", country: "CO", city: "Medellín",
    description: "Laboratorio clínico con 15 años, exámenes de sangre y toma de muestras a domicilio.",
    contact_name: "Dra. Paula", contact_phone: "300 444 5555", contact_email: "paula@vida.co",
    services: [{ name: "Hemograma", price: "$35.000", details: "Ayuno no necesario" }],
    days: ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado"], open_time: "06:00", close_time: "17:00",
    payment_methods: ["Nequi", "Efectivo"], appointments: "si", tone: "profesional", agent_name: "Sofi",
    faqs: [{ q: "¿Debo ir en ayunas?", a: "Depende del examen; para glicemia sí, 8 horas." }],
    plan: "Premium", consent: true, ref: code.toLowerCase(),
  };
  assert.equal((await post({ ...good, consent: false }, "7.7.7.1")).status, 400);
  const bad = await (await post({ ...good, contact_email: "no-es-correo" }, "7.7.7.1")).json();
  assert.equal(bad.field, "contact_email");
  assert.equal((await post({ ...good, services: [] }, "7.7.7.1")).status, 400);
  assert.equal((await post(good, "7.7.7.2")).status, 200);

  const c = (await (await adm("/agency/clients")).json()).find((x: any) => x.name === "Laboratorio Clínico Vida");
  assert.equal(c.id, "laboratorio-clinico-vida");
  assert.equal(c.business_type, "laboratorio");
  assert.equal(c.agent_name, "Sofi");
  assert.equal(c.business_hours, "lunes a sábado de 06:00 a 17:00");
  assert.match(c.knowledge, /Hemograma: \$35\.000/);
  assert.match(c.knowledge, /P: ¿Debo ir en ayunas\?/);
  assert.equal(c.billing.plan, "Premium");
  assert.equal(c.billing.monthly_price, 350000);
  assert.equal(c.billing.contact_phone, "3004445555");
  assert.ok(c.intake_at);
  // Ganancia real: mensualidad − comisión de la vendedora (sin WhatsApp conectado aún no hay costo de plataforma)
  assert.equal(c.usage.commission_cop, 12000);
  assert.equal(c.usage.platform_cost_cop, 0);
  assert.equal(c.usage.margin_cop, 350000 - 12000 - c.usage.ai_cost_cop);
  await adm(`/agency/clients/${c.id}/billing`, "PUT", { meta_paid_by: "agencia", platform_cost: 0 });
  const c2 = (await (await adm("/agency/clients")).json()).find((x: any) => x.id === c.id);
  assert.equal(c2.billing.meta_paid_by, "agencia"); assert.equal(c2.usage.meta_cost_cop, 0);
  const sellers = await (await adm("/agency/sellers")).json();
  assert.equal(c.billing.seller_id, sellers.find((s: any) => s.code === code).id);

  // Segundo envío con el mismo nombre no pisa al primero
  const again = await post({ ...good, country: "VE" }, "7.7.7.3");
  assert.equal(again.status, 200);
  const twin = (await (await adm("/agency/clients")).json()).find((x: any) => x.id.startsWith("laboratorio-clinico-vida-"));
  assert.equal(twin.billing.currency, "USD");

  // Profesional de la salud y fundación con número de Venezuela
  assert.equal((await post({ ...good, business_name: "Psicóloga Ana Ruiz", sector: "psicologia", contact_phone: "584121234567", country: "VE" }, "7.7.7.5")).status, 200);
  const psi = (await (await adm("/agency/clients")).json()).find((x: any) => x.name === "Psicóloga Ana Ruiz");
  assert.equal(psi.business_type, "psicologia"); assert.equal(psi.billing.sector, "Psicología"); assert.equal(psi.billing.contact_phone, "584121234567");
  assert.equal((await post({ ...good, business_name: "Fundación Luz", sector: "fundacion" }, "7.7.7.6")).status, 200);

  // El autocompletar del navegador llenó el campo anti-spam: el formulario válido se guarda igual (antes se perdía)
  assert.equal((await post({ ...good, business_name: "Biomin Laboratorios C.A.", country: "VE", company_site: "https://biomin.com" }, "7.7.7.7")).status, 200);
  const bio = (await (await adm("/agency/clients")).json()).find((x: any) => x.name === "Biomin Laboratorios C.A.");
  assert.ok(bio, "aparece en clientes"); assert.match(bio.billing.notes, /Revisar: el campo anti-spam/);
  // Un bot que solo llena basura sigue recibiendo un "ok" falso y no crea nada
  assert.equal((await post({ company_site: "spam", business_name: "x" }, "7.7.7.8")).status, 200);
  const f = await (await adm(`/agency/clients/${c.id}/intake`)).json();
  assert.equal(f.data.contact_email, "paula@vida.co");
  assert.equal((await adm("/agency/clients").then((r) => r.json())).length, 6, "el envío basura no creó nada");
});

test("propuestas: descuento, página, aceptación con cliente, precio promocional y contrato", async () => {
  const p = await (await adm("/agency/proposals", "POST", { company: "Clínica Aurora", contact_name: "Marta Ruiz", phone: "3001234567", sector: "Clínica / IPS",
    plan: "Pro", currency: "COP", discount_pct: 20, discount_months: 3, setup_discount_pct: 50, bonuses: "Capacitación de 1 hora", valid_days: 15 })).json();
  assert.match(p.number, /^PR-\d{5}$/);
  assert.equal(p.pricing.monthly, 128000); assert.equal(p.pricing.setup, 125000); assert.equal(p.pricing.first, 253000);
  assert.equal(p.pricing.saving, 32000 * 3 + 125000);

  const vista = await (await fetch(base + "/p/" + p.token + "?vista=1")).text();
  assert.match(vista, /Clínica Aurora/); assert.match(vista, /-20%/); assert.match(vista, /Capacitación de 1 hora/);
  assert.equal((await (await adm("/agency/proposals")).json()).find((x: any) => x.id === p.id).state, "enviada", "la vista previa no cuenta");
  await fetch(base + "/p/" + p.token);
  assert.equal((await (await adm("/agency/proposals")).json()).find((x: any) => x.id === p.id).state, "vista");

  const acc = (b: any) => fetch(base + "/p/" + p.token + "/aceptar", { method: "POST", headers: { "Content-Type": "application/json", "x-forwarded-for": "5.5.5.5" }, body: JSON.stringify(b) });
  assert.equal((await acc({ name: "Ma", doc: "1" })).status, 400);
  const r = await (await acc({ name: "Marta Ruiz", doc: "900123456" })).json();
  assert.match(r.contract_url, /\/c\/[\w-]+$/);
  const c = (await (await adm("/agency/clients")).json()).find((x: any) => x.name === "Clínica Aurora");
  assert.equal(c.business_type, "clinica");
  assert.equal(c.billing.monthly_price, 160000); assert.equal(c.billing.promo_price, 128000); assert.equal(c.billing.price_now, 128000);
  assert.equal(c.billing.setup_fee, 125000); assert.equal(c.billing.nit, "900123456");
  const contrato = await (await fetch(r.contract_url.replace(/^https?:\/\/[^/]+/, base))).text();
  assert.match(contrato, /128\.000/); assert.match(contrato, /160\.000/);
  assert.match(contrato, /Ley Estatutaria 1581 de 2012/); assert.match(contrato, /CONFIDENCIALIDAD DE LA INFORMACIÓN CLÍNICA/); assert.match(contrato, /Ley 527 de 1999/);
  assert.match(vista, /Confidencialidad de la información clínica/); assert.match(vista, /Superintendencia de Industria y Comercio/);
  // Propuesta para Ecuador: su ley de datos
  const ec = await (await adm("/agency/proposals", "POST", { company: "Clínica Quito", phone: "593991234567", sector: "Odontología", plan: "Pro", currency: "USD" })).json();
  const ecPage = await (await fetch(base + "/p/" + ec.token + "?vista=1")).text();
  assert.match(ecPage, /Ley Orgánica de Protección de Datos Personales/); assert.match(ecPage, /911/);
  // Segunda aceptación: devuelve el mismo contrato y no duplica el cliente
  assert.equal((await (await acc({ name: "Marta Ruiz", doc: "900123456" })).json()).contract_url, r.contract_url);
  assert.equal((await (await adm("/agency/clients")).json()).filter((x: any) => x.name === "Clínica Aurora").length, 1);
  assert.equal((await adm(`/agency/proposals/${p.id}`, "PUT", { company: "X", plan: "Pro" })).status, 400, "no se edita una aceptada");
});
