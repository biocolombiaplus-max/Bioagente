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
