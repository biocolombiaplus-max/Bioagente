import express from "express";
import { PAYMENT_DEFAULTS } from "./legal.js";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  billing, BILLING_FIELDS, clientsOverview, metaRates, contracts, contractTemplate, DEFAULT_CONTRACT, payments,
  registerPayment, runBillingCheck, setAgentActive, setContractTemplate, site, today, webLeads, type SiteSettings,
} from "./agency.js";
import { config } from "./config.js";
import { db, tenants, TENANT_EDITABLE_FIELDS } from "./db.js";
import { kapsoPaused } from "./wa-health.js";
import { decrypt, encrypt } from "./crypto.js";
import { explainError } from "./health.js";
import { LEARN_EVERY_HOURS, runLearning } from "./learning.js";
import { whatsappUsage } from "./usage.js";
import { aiUsage } from "./db.js";
import { generateWithFallback, modelChain, tenantGeminiKey, tenantGeminiKeys } from "./llm/gemini.js";
import { recoverAiFailures } from "./webhook.js";
import { wa, WhatsAppError } from "./whatsapp.js";
import { invites, signupEnabled } from "./signup.js";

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
    mrr: active.filter((c) => c.billing.currency !== "USD").reduce((s, c) => s + (c.billing.price_now || 0), 0),
    mrr_usd: active.filter((c) => c.billing.currency === "USD").reduce((s, c) => s + (c.billing.price_now || 0), 0),
    collected_this_month: payments.monthTotal().COP,
    collected_this_month_usd: payments.monthTotal().USD,
    clients: clients.length,
    active: active.length,
    due_soon: clients.filter((c) => ["por_vencer", "vence_hoy"].includes(c.billing_status.status)).length,
    overdue: clients.filter((c) => c.billing_status.status === "en_gracia").length,
    suspended: clients.filter((c) => c.billing_status.status === "suspendido").length,
    new_leads: (webLeads.list() as { status: string }[]).filter((l) => l.status === "nuevo").length,
    // En Railway sin volumen la base de datos se borra en cada despliegue
    storage_warning: !!process.env.RAILWAY_PROJECT_ID && !process.env.RAILWAY_VOLUME_MOUNT_PATH,
    kapso_paused: kapsoPaused(),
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
  res.json({ ok: true, ...setAgentActive(t.id, !!req.body?.active) });
});

// ---------- WhatsApp: configuración rápida ----------
agency.put("/clients/:id/whatsapp", (req, res) => {
  try {
    const { phone_number_id, waba_id, access_token } = req.body ?? {};
    const t = tenants.upsert({
      id: req.params.id,
      ...(phone_number_id !== undefined && { phone_number_id: String(phone_number_id).trim() }),
      ...(waba_id !== undefined && { waba_id: String(waba_id).trim() }),
      ...(access_token && { access_token: String(access_token).trim(), connected_via: "manual" }),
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

/** Registra el número en la Cloud API con el PIN de verificación en dos pasos (una sola vez por número). */
agency.post("/clients/:id/whatsapp/register", async (req, res) => {
  const t = tenants.get(req.params.id);
  if (!t) return res.status(404).json({ error: "Cliente no encontrado" });
  try {
    res.json({ ok: true, result: await wa.register(t, String(req.body?.pin ?? "")) });
  } catch (e) {
    fail(res, e);
  }
});

/** Enlace para que el cliente conecte su WhatsApp con el registro oficial de Meta (con o sin coexistencia). */
agency.post("/clients/:id/signup-link", (req, res) => {
  if (!tenants.get(req.params.id)) return res.status(404).json({ error: "Cliente no encontrado" });
  const token = invites.create(req.params.id);
  res.json({ url: `${config.publicUrl}/conectar?i=${token}`, enabled: signupEnabled() });
});

/**
 * Enlace de acceso de un toque a la app del cliente (estilo WhatsApp Business).
 * Siempre devuelve el MISMO enlace (la llave se guarda cifrada), así las apps ya instaladas siguen entrando.
 * Solo con { rotate: true } se genera una llave nueva y la anterior deja de funcionar (para cerrar un acceso).
 */
agency.post("/clients/:id/app-link", (req, res) => {
  const t = tenants.get(req.params.id) as (ReturnType<typeof tenants.get> & { portal_key_enc?: string | null }) | undefined;
  if (!t) return res.status(404).json({ error: "Cliente no encontrado" });
  let key = "";
  if (!req.body?.rotate && t.portal_key_enc) {
    try {
      const k = decrypt(t.portal_key_enc);
      if (crypto.createHash("sha256").update(k).digest("hex") === t.portal_key_hash) key = k;
    } catch {}
  }
  const rotated = !key;
  if (rotated) {
    key = "bio_" + crypto.randomBytes(24).toString("base64url");
    tenants.upsert({ id: t.id, portal_key_hash: crypto.createHash("sha256").update(key).digest("hex") });
    db.prepare("UPDATE tenants SET portal_key_enc = ? WHERE id = ?").run(encrypt(key), t.id);
  }
  res.json({ url: `${config.publicUrl}/app?k=${key}`, rotated });
});

/** Clave de Gemini propia del negocio: se prueba antes de guardarla. Vacía = usar la de la agencia. */
/** Claves de respaldo: cuentas o proyectos de Google distintos que entran si la principal se queda sin cupo o falla. */
const backupKeys = (t: object) => tenantGeminiKeys({ gemini_backup_enc: (t as { gemini_backup_enc?: string | null }).gemini_backup_enc });
const saveBackups = (id: string, keys: string[]) =>
  db.prepare("UPDATE tenants SET gemini_backup_enc = ? WHERE id = ?").run(keys.length ? encrypt(JSON.stringify(keys)) : null, id);

agency.delete("/clients/:id/gemini-backup/:idx", (req, res) => {
  const t = tenants.get(req.params.id);
  if (!t) return res.status(404).json({ error: "Cliente no encontrado" });
  const keys = backupKeys(t);
  const i = Number(req.params.idx);
  if (!(i >= 0 && i < keys.length)) return res.status(404).json({ error: "Clave de respaldo no encontrada" });
  keys.splice(i, 1);
  saveBackups(t.id, keys);
  res.json({ ok: true, backups: keys.map((k) => "…" + k.slice(-4)) });
});

agency.put("/clients/:id/gemini-key", async (req, res) => {
  const t = tenants.get(req.params.id);
  if (!t) return res.status(404).json({ error: "Cliente no encontrado" });
  const key = String(req.body?.key ?? "").trim();
  if (req.body?.backup) {
    if (!/^[\w-]{30,60}$/.test(key)) return res.status(400).json({ error: "Pega la clave completa de Gemini (empieza por AIza…)" });
    const keys = backupKeys(t);
    if (keys.includes(key) || tenantGeminiKey(t) === key) return res.status(400).json({ error: "Esa clave ya está guardada" });
    if (keys.length >= 4) return res.status(400).json({ error: "Máximo 4 claves de respaldo: borra una antes de agregar otra" });
    try {
      await generateWithFallback(modelChain(t.model), (model) => ({ model, contents: [{ role: "user", parts: [{ text: "Responde solo: OK" }] }], config: { maxOutputTokens: 20 } }), key);
    } catch (e) {
      const msg = explainError(e);
      if (!/saturado|sin cupo/.test(msg)) return res.status(400).json({ error: msg });
    }
    keys.push(key);
    saveBackups(t.id, keys);
    return res.json({ ok: true, backups: keys.map((k) => "…" + k.slice(-4)) });
  }
  if (!key) {
    db.prepare("UPDATE tenants SET gemini_key_enc = NULL WHERE id = ?").run(t.id);
    return res.json({ ok: true, own: false });
  }
  try {
    const r = await generateWithFallback(modelChain(t.model), (model) => ({ model, contents: [{ role: "user", parts: [{ text: "Responde solo: OK" }] }], config: { maxOutputTokens: 20 } }), key);
    db.prepare("UPDATE tenants SET gemini_key_enc = ? WHERE id = ?").run(encrypt(key), t.id);
    // Clave nueva y funcionando: se responde ya a los clientes que quedaron esperando por la falla de la IA
    const retried = recoverAiFailures(t.id);
    res.json({ ok: true, own: true, reply: (r.text ?? "").trim().slice(0, 20), retried });
  } catch (e) {
    const msg = explainError(e);
    // Si la clave es válida pero Google está saturado, se guarda igual (no es culpa de la clave)
    if (/saturado|sin cupo/.test(msg)) {
      db.prepare("UPDATE tenants SET gemini_key_enc = ? WHERE id = ?").run(encrypt(key), t.id);
      return res.json({ ok: true, own: true, warning: msg });
    }
    res.status(400).json({ error: msg });
  }
});

// ---------- Aprendizaje de las conversaciones del equipo ----------
const learningView = (id: string) => {
  const r = db.prepare("SELECT learn_enabled, learned_knowledge, learned_at, learn_summary FROM tenants WHERE id = ?").get(id) as
    { learn_enabled: number; learned_knowledge: string; learned_at: string | null; learn_summary: string | null } | undefined;
  if (!r) return null;
  const humanMsgs = (db.prepare("SELECT COUNT(*) n FROM messages WHERE tenant_id = ? AND sender = 'human'").get(id) as { n: number }).n;
  return { enabled: !!r.learn_enabled, knowledge: r.learned_knowledge ?? "", learned_at: r.learned_at, summary: r.learn_summary, every_hours: LEARN_EVERY_HOURS, human_messages: humanMsgs };
};
agency.get("/clients/:id/learning", (req, res) => {
  const v = learningView(req.params.id);
  return v ? res.json(v) : res.status(404).json({ error: "Cliente no encontrado" });
});
agency.put("/clients/:id/learning", (req, res) => {
  if (!tenants.get(req.params.id)) return res.status(404).json({ error: "Cliente no encontrado" });
  const b = req.body ?? {};
  if (typeof b.enabled === "boolean") db.prepare("UPDATE tenants SET learn_enabled = ? WHERE id = ?").run(b.enabled ? 1 : 0, req.params.id);
  if (typeof b.knowledge === "string") db.prepare("UPDATE tenants SET learned_knowledge = ? WHERE id = ?").run(b.knowledge.slice(0, 5000), req.params.id);
  res.json(learningView(req.params.id));
});
agency.post("/clients/:id/learning/run", async (req, res) => {
  try {
    const r = await runLearning(req.params.id, { force: true });
    if (!r.ok) return res.status(400).json({ error: r.skipped });
    res.json({ ...r, ...learningView(req.params.id) });
  } catch (e) {
    res.status(502).json({ error: explainError(e) });
  }
});

// ---------- Consumo de WhatsApp y costo real de Meta ----------
agency.get("/clients/:id/usage", (req, res) => {
  const t = tenants.get(req.params.id) as (ReturnType<typeof tenants.get> & { reply_scope?: string | null }) | undefined;
  if (!t) return res.status(404).json({ error: "Cliente no encontrado" });
  const st = site.get(), b = billing.get(t.id);
  const wu = whatsappUsage(t.id, metaRates(st, b));
  const ai = aiUsage.thisMonth(t.id);
  const ai_cop = Math.round(((ai.input_tokens / 1e6) * config.aiPriceInUsdPerM + (ai.output_tokens / 1e6) * config.aiPriceOutUsdPerM) * config.usdToCop);
  const kapso = t.connected_via === "kapso";
  const platform_cop = t.phone_number_id ? b.platform_cost ?? (kapso ? st.cost_platform ?? 0 : 0) : 0;
  // Kapso cuenta todo lo que pasa por el número: lo que entra y lo que sale (incluido lo que se responde desde el celular)
  const kapso_count = wu.inbound + wu.bot + wu.panel + wu.app + wu.automatic + wu.templates;
  const tips: string[] = [];
  if (wu.panel > wu.app && wu.panel > 200) tips.push("El equipo responde mucho desde el panel: esas respuestas van por la API y cuentan para el cobro. Desde la app WhatsApp Business del celular son gratis.");
  if (wu.bot > 0 && wu.free_ad === 0 && t.reply_scope !== "ads") tips.push("Si el negocio pauta, usa anuncios Click-to-WhatsApp (objetivo Mensajes): las respuestas a quien llega por el anuncio son gratis 72 horas.");
  if ((t.reply_scope ?? "all") === "all" && wu.bot > (wu.service_free_tier || 1000)) tips.push("El asistente responde a todos. Con “Solo clientes nuevos” los clientes de siempre los atiende el equipo desde el celular (gratis) y el bot se enfoca en vender.");
  if (kapso) tips.push(`Por Kapso este mes van ~${kapso_count.toLocaleString("es-CO")} mensajes contados (entrada + salida). Con la conexión directa a Meta no hay costo de plataforma ni tope de mensajes.`);
  if (b.meta_paid_by !== "cliente") tips.push("Lo ideal: que Meta le cobre directo al negocio con su tarjeta (en su cuenta de WhatsApp) y tú cobres solo tu servicio.");
  res.json({
    ...wu, via: t.connected_via, kapso_count, reply_scope: t.reply_scope ?? "all", meta_paid_by: b.meta_paid_by,
    cop: { meta: Math.round(wu.meta_cost_usd * config.usdToCop), ai: ai_cop, platform: platform_cop, usd_to_cop: config.usdToCop },
    tips,
  });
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
const withPayDefaults = <T extends object>(x: T) => ({ ...x, payment_defaults: PAYMENT_DEFAULTS });
agency.get("/site", (_req, res) => res.json(withPayDefaults(site.get())));
agency.put("/site", (req, res) => {
  const body = req.body ?? {};
  const allowed: (keyof SiteSettings)[] = [
    "agency_name", "agency_legal_name", "agency_nit", "agency_city", "agency_whatsapp", "agency_email",
    "payment_instructions", "payment_co", "payment_ve", "payment_ec", "payment_mx", "hero_title", "hero_subtitle", "hero_image", "logos", "gallery", "testimonials", "plans", "demo_live", "sector_images", "section_images", "lab_images", "lab_gallery", "lab_video", "lab_offer", "lab_offer_until", "lab_offer_slots", "meta_pixel_id", "lab_demo_live", "commission_sale", "commission_renewal", "cost_platform", "cost_meta_rate_co", "cost_meta_rate_intl", "cost_meta_free", "cost_meta_rate_marketing",
  ];
  const patch: Partial<SiteSettings> = {};
  for (const k of allowed) if (body[k] !== undefined) (patch as any)[k] = body[k];
  // Landing de laboratorios: valores limpios (enlace seguro, fecha válida, cupos razonables)
  if (patch.lab_video !== undefined) {
    const v = String(patch.lab_video || "").trim();
    if (v && !/^https:\/\/[^\s"'<>]+$/.test(v)) return res.status(400).json({ error: "El enlace del video debe empezar por https://" });
    patch.lab_video = v;
  }
  if (patch.lab_offer_until !== undefined) {
    const d = String(patch.lab_offer_until || "").trim();
    if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) return res.status(400).json({ error: "Fecha de la oferta inválida" });
    patch.lab_offer_until = d;
  }
  const okImg = (u: unknown) => typeof u === "string" && /^(\/uploads\/[\w.-]+|https:\/\/[^\s"'<>]+)$/.test(u);
  if (patch.lab_images !== undefined) {
    const src = patch.lab_images && typeof patch.lab_images === "object" ? (patch.lab_images as Record<string, unknown>) : {};
    patch.lab_images = Object.fromEntries(["hero", "recepcion", "equipo", "cta"].filter((k) => okImg(src[k])).map((k) => [k, src[k] as string]));
  }
  if (patch.lab_gallery !== undefined) patch.lab_gallery = (Array.isArray(patch.lab_gallery) ? patch.lab_gallery : []).filter(okImg).slice(0, 24);
  if (patch.lab_offer !== undefined) patch.lab_offer = String(patch.lab_offer || "").slice(0, 300);
  if (patch.lab_demo_live !== undefined) patch.lab_demo_live = !!patch.lab_demo_live;
  if (patch.meta_pixel_id !== undefined) {
    const id = String(patch.meta_pixel_id || "").replace(/\s/g, "");
    if (id && !/^\d{10,20}$/.test(id)) return res.status(400).json({ error: "El ID del Píxel son solo números (10 a 20 dígitos)" });
    patch.meta_pixel_id = id;
  }
  if (patch.lab_offer_slots !== undefined) patch.lab_offer_slots = Math.max(0, Math.min(50, Math.round(Number(patch.lab_offer_slots) || 0)));
  res.json(withPayDefaults(site.set(patch)));
});

agency.get("/leads", (_req, res) => res.json(webLeads.list()));
agency.patch("/leads/:id", (req, res) => {
  webLeads.setStatus(Number(req.params.id), String(req.body?.status ?? "nuevo"));
  res.json({ ok: true });
});

/**
 * Genera fotos para la landing con el modelo de imágenes de Gemini (requiere facturación activa en Google).
 * Solo crea las que faltan, salvo que se pida `overwrite`.
 */
const SECTOR_PROMPTS: Record<string, string> = {
  salud: "a friendly Latin American nurse at the reception of a modern bright clinic, helping a patient, holding a smartphone",
  confecciones: "a Latin American fashion entrepreneur in a stylish clothing workshop with garments on racks, checking orders on her smartphone",
  calzado: "a modern Colombian shoe store with elegant leather shoes and sneakers on wooden shelves, a young owner holding a smartphone",
  textil: "rolls of colorful fabric in a textile warehouse, a Latin American businessman reviewing orders on a smartphone",
  belleza: "an elegant beauty spa with a Latin American esthetician smiling, soft warm light, plants",
  restaurantes: "a cozy modern Latin American restaurant kitchen counter with a delivery order ready, a waiter checking a smartphone",
  inmobiliaria: "a bright modern apartment living room in Medellín with city view, a real estate agent holding a smartphone",
  educacion: "young Latin American adults learning in a modern classroom with laptops, a teacher smiling",
};
const SECTION_PROMPTS: Record<string, string> = {
  como: "a Latin American small business owner smiling at her desk, looking at a laptop dashboard and a smartphone, modern office, warm light",
  control: "a customer service team in a modern Colombian office reviewing chats on large monitors, collaborative, bright",
  cta: "a confident Latin American entrepreneur holding a smartphone in front of her store, golden hour, optimistic",
};
agency.post("/site/generate-images", async (req, res) => {
  if (!process.env.GEMINI_API_KEY) return res.status(400).json({ error: "Falta GEMINI_API_KEY" });
  const { GoogleGenAI } = await import("@google/genai");
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const model = process.env.GEMINI_IMAGE_MODEL ?? "gemini-3.1-flash-image";
  const s = site.get();
  const overwrite = !!req.body?.overwrite;
  const jobs: { kind: "sector_images" | "section_images"; key: string; prompt: string }[] = [
    ...Object.entries(SECTOR_PROMPTS).map(([key, prompt]) => ({ kind: "sector_images" as const, key, prompt })),
    ...Object.entries(SECTION_PROMPTS).map(([key, prompt]) => ({ kind: "section_images" as const, key, prompt })),
  ].filter((j) => overwrite || !s[j.kind]?.[j.key]);
  const done: string[] = [];
  for (const j of jobs) {
    try {
      const r = await ai.models.generateContent({
        model,
        contents: `Professional editorial commercial photograph, ${j.prompt}. Natural light, shallow depth of field, premium brand aesthetic, realistic, no text, no logos, no watermarks.`,
        config: { responseModalities: ["IMAGE"], imageConfig: { aspectRatio: "4:3" } } as any,
      });
      const part = r.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
      if (!part?.inlineData?.data) throw new Error("El modelo no devolvió imagen");
      const ext = MIME[part.inlineData.mimeType ?? "image/png"] ?? "png";
      const name = `ia-${j.key}-${crypto.randomBytes(5).toString("hex")}.${ext}`;
      fs.writeFileSync(path.join(UPLOAD_DIR, name), Buffer.from(part.inlineData.data, "base64"));
      s[j.kind] = { ...s[j.kind], [j.key]: `/uploads/${name}` };
      site.set({ [j.kind]: s[j.kind] });
      done.push(j.key);
    } catch (e) {
      const status = (e as { status?: number }).status;
      return res.status(status === 429 ? 402 : 502).json({
        error: status === 429
          ? "Google no permite generar imágenes en el nivel gratis. Activa la facturación en AI Studio y vuelve a intentarlo."
          : `No se pudo generar la imagen (${j.key}): ${(e as Error).message}`,
        done,
      });
    }
  }
  res.json({ ok: true, done });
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

// ---------- Archivar / restaurar / eliminar clientes ----------
/**
 * Archivar: el cliente desaparece de la lista, el agente se apaga, su app deja de entrar y su número queda libre para
 * conectarlo de nuevo (en otro cliente o en este mismo). Se guarda todo (chats, pagos, contrato) por si se restaura.
 */
agency.post("/clients/:id/archive", (req, res) => {
  const t = tenants.get(req.params.id);
  if (!t) return res.status(404).json({ error: "Cliente no encontrado" });
  db.prepare(`UPDATE tenants SET archived_at = datetime('now'), archived_phone = COALESCE(phone_number_id, archived_phone), phone_number_id = NULL,
    active = 0, portal_key_hash = NULL, portal_key_enc = NULL WHERE id = ?`).run(t.id);
  res.json({ ok: true });
});

agency.get("/clients-archived", (_req, res) =>
  res.json(tenants.listArchived().map((t) => ({ id: t.id, name: t.name, business_type: t.business_type, archived_at: (t as { archived_at?: string }).archived_at, created_at: t.created_at }))));

agency.post("/clients/:id/restore", (req, res) => {
  const t = tenants.get(req.params.id) as (ReturnType<typeof tenants.get> & { archived_phone?: string | null }) | undefined;
  if (!t) return res.status(404).json({ error: "Cliente no encontrado" });
  // El número se devuelve solo si nadie más lo está usando; el agente queda apagado hasta que lo enciendas
  const phone = t.archived_phone && !tenants.byPhoneNumberId(t.archived_phone) ? t.archived_phone : null;
  db.prepare("UPDATE tenants SET archived_at = NULL, archived_phone = NULL, phone_number_id = ? WHERE id = ?").run(phone, t.id);
  res.json({ ok: true, phone_restored: !!phone, note: phone ? undefined : "El número ya está conectado en otro cliente (o no tenía): conéctalo de nuevo si lo necesitas." });
});

/** Eliminar para siempre: borra el cliente y todo lo suyo. Pide escribir el nombre exacto para confirmar. */
agency.delete("/clients/:id", (req, res) => {
  const t = tenants.get(req.params.id);
  if (!t) return res.status(404).json({ error: "Cliente no encontrado" });
  if (String(req.body?.confirm ?? "").trim().toLowerCase() !== t.name.trim().toLowerCase())
    return res.status(400).json({ error: "Escribe el nombre exacto del cliente para confirmar" });
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name != 'tenants' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[])
    .map((r) => r.name)
    .filter((n) => (db.prepare(`PRAGMA table_info("${n}")`).all() as { name: string }[]).some((c) => c.name === "tenant_id"));
  db.transaction(() => {
    // Varias pasadas: primero lo que depende de otras tablas, luego el resto (respeta las llaves foráneas)
    let left = tables;
    for (let pass = 0; pass < 5 && left.length; pass++) {
      const failed: string[] = [];
      for (const n of left) {
        try { db.prepare(`DELETE FROM "${n}" WHERE tenant_id = ?`).run(t.id); } catch { failed.push(n); }
      }
      left = failed;
    }
    if (left.length) throw new Error("No se pudo borrar: " + left.join(", "));
    db.prepare("DELETE FROM tenants WHERE id = ?").run(t.id);
  })();
  console.log(`[agencia] cliente eliminado: ${t.id} (${t.name})`);
  res.json({ ok: true });
});
