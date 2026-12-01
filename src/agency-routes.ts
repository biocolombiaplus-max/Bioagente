import express from "express";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  billing, BILLING_FIELDS, clientsOverview, contracts, contractTemplate, DEFAULT_CONTRACT, payments,
  registerPayment, runBillingCheck, setContractTemplate, site, today, webLeads, type SiteSettings,
} from "./agency.js";
import { config } from "./config.js";
import { tenants, TENANT_EDITABLE_FIELDS } from "./db.js";
import { wa, WhatsAppError } from "./whatsapp.js";

export const agency = express.Router();
export const UPLOAD_DIR = path.join(path.dirname(config.databasePath), "uploads");
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const fail = (res: express.Response, e: unknown) =>
  e instanceof WhatsAppError
    ? res.status(502).json({ error: "Meta rechazó la solicitud", detail: e.body })
    : res.status(400).json({ error: (e as Error).message });

// ---------- Tablero ----------
agency.get("/overview", (_req, res) => {
  const clients = clientsOverview();
  const active = clients.filter((c) => c.active);
  res.json({
    today: today(),
    mrr: active.reduce((s, c) => s + (c.billing.monthly_price || 0), 0),
    collected_this_month: payments.monthTotal(),
    clients: clients.length,
    active: active.length,
    due_soon: clients.filter((c) => ["por_vencer", "vence_hoy"].includes(c.billing_status.status)).length,
    overdue: clients.filter((c) => c.billing_status.status === "en_gracia").length,
    suspended: clients.filter((c) => c.billing_status.status === "suspendido").length,
    new_leads: (webLeads.list() as { status: string }[]).filter((l) => l.status === "nuevo").length,
  });
});

// ---------- Clientes ----------
agency.get("/clients", (_req, res) => res.json(clientsOverview()));

agency.post("/clients", (req, res) => {
  try {
    const b = req.body ?? {};
    const id = String(b.id ?? "").trim();
    if (!/^[a-z0-9-]{2,40}$/.test(id)) throw new Error("ID inválido: minúsculas, números y guiones (ej: calzado-andino)");
    const tenantInput: Record<string, unknown> = { id };
    for (const f of TENANT_EDITABLE_FIELDS) if (b[f] !== undefined) tenantInput[f] = b[f];
    if (b.access_token) tenantInput.access_token = b.access_token;
    tenants.upsert(tenantInput as any);
    const billingInput: Record<string, unknown> = {};
    for (const f of BILLING_FIELDS) if (b.billing?.[f] !== undefined) billingInput[f] = b.billing[f];
    billing.update(id, billingInput as any);
    res.json(clientsOverview().find((c) => c.id === id));
  } catch (e) {
    fail(res, e);
  }
});

agency.put("/clients/:id/billing", (req, res) => {
  if (!tenants.get(req.params.id)) return res.status(404).json({ error: "Cliente no encontrado" });
  res.json(billing.update(req.params.id, req.body ?? {}));
});

/** Activar / suspender manualmente el agente del cliente. */
agency.post("/clients/:id/active", (req, res) => {
  const t = tenants.get(req.params.id);
  if (!t) return res.status(404).json({ error: "Cliente no encontrado" });
  tenants.upsert({ id: t.id, active: req.body?.active ? 1 : 0 });
  res.json({ ok: true });
});

// ---------- WhatsApp: configuración rápida ----------
agency.put("/clients/:id/whatsapp", (req, res) => {
  try {
    const { phone_number_id, waba_id, access_token } = req.body ?? {};
    const t = tenants.upsert({
      id: req.params.id,
      ...(phone_number_id !== undefined && { phone_number_id: String(phone_number_id).trim() }),
      ...(waba_id !== undefined && { waba_id: String(waba_id).trim() }),
      ...(access_token && { access_token: String(access_token).trim() }),
    });
    res.json({ ok: true, whatsapp_ready: !!(t.phone_number_id && t.access_token_enc) });
  } catch (e) {
    fail(res, e);
  }
});

/** Prueba la conexión con Meta y (si hay WABA) suscribe la app para recibir los mensajes. */
agency.post("/clients/:id/whatsapp/test", async (req, res) => {
  const t = tenants.get(req.params.id);
  if (!t) return res.status(404).json({ error: "Cliente no encontrado" });
  try {
    const info = await wa.phoneInfo(t);
    let subscribed: unknown = null;
    if (t.waba_id && req.body?.subscribe !== false) subscribed = await wa.subscribeApp(t).catch((e) => ({ error: e.body ?? e.message }));
    res.json({ ok: true, info, subscribed, webhook_url: `${config.publicUrl}/webhook` });
  } catch (e) {
    fail(res, e);
  }
});

// ---------- Pagos y recibos ----------
agency.get("/clients/:id/payments", (req, res) => res.json(payments.forTenant(req.params.id)));
agency.post("/clients/:id/payments", (req, res) => {
  try {
    const p = registerPayment(req.params.id, req.body ?? {});
    res.json({ ...p, url: `${config.publicUrl}/r/${p.token}` });
  } catch (e) {
    fail(res, e);
  }
});

// ---------- Contratos ----------
agency.get("/clients/:id/contracts", (req, res) =>
  res.json(contracts.forTenant(req.params.id).map((c) => ({ ...c, url: `${config.publicUrl}/c/${c.token}` }))),
);
agency.post("/clients/:id/contracts", (req, res) => {
  try {
    const c = contracts.create(req.params.id);
    res.json({ ...c, url: `${config.publicUrl}/c/${c.token}` });
  } catch (e) {
    fail(res, e);
  }
});
agency.get("/contract-template", (_req, res) => res.json({ template: contractTemplate(), default: DEFAULT_CONTRACT }));
agency.put("/contract-template", (req, res) => {
  const text = String(req.body?.template ?? "");
  if (text.length < 50) return res.status(400).json({ error: "La plantilla es muy corta" });
  setContractTemplate(text);
  res.json({ ok: true });
});

// ---------- Cobros automáticos ----------
agency.post("/billing/run", (_req, res) => res.json({ suspended: runBillingCheck() }));

// ---------- Landing ----------
agency.get("/site", (_req, res) => res.json(site.get()));
agency.put("/site", (req, res) => {
  const body = req.body ?? {};
  const allowed: (keyof SiteSettings)[] = [
    "agency_name", "agency_legal_name", "agency_nit", "agency_city", "agency_whatsapp", "agency_email",
    "payment_instructions", "hero_title", "hero_subtitle", "hero_image", "logos", "gallery", "testimonials", "plans", "demo_live",
  ];
  const patch: Partial<SiteSettings> = {};
  for (const k of allowed) if (body[k] !== undefined) (patch as any)[k] = body[k];
  res.json(site.set(patch));
});

agency.get("/leads", (_req, res) => res.json(webLeads.list()));
agency.patch("/leads/:id", (req, res) => {
  webLeads.setStatus(Number(req.params.id), String(req.body?.status ?? "nuevo"));
  res.json({ ok: true });
});

/** Subida de imágenes para la landing (logos, galería, foto principal). Sin SVG por seguridad. */
const MIME: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
agency.post("/uploads", (req, res) => {
  const m = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body?.data ?? ""));
  if (!m) return res.status(400).json({ error: "Formato no permitido (usa PNG, JPG, WEBP o GIF)" });
  const buf = Buffer.from(m[2], "base64");
  if (buf.length > 4 * 1024 * 1024) return res.status(400).json({ error: "La imagen supera 4 MB" });
  const name = `${crypto.randomBytes(10).toString("hex")}.${MIME[m[1]]}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
  res.json({ url: `/uploads/${name}` });
});
