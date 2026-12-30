import crypto from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import { config } from "./config.js";
import {
  adminSessions, appointments, contacts, db, handoffs, messages, stats, tenants, TENANT_EDITABLE_FIELDS, type Tenant,
} from "./db.js";
import { wa, WhatsAppError } from "./whatsapp.js";
import { agency } from "./agency-routes.js";
import { sellerAdmin, sellerApi } from "./seller-routes.js";
import { intakeAdmin } from "./intake.js";
import { assist } from "./assist.js";
import { clientCountry } from "./legal.js";
import { aiStatus, explainError, recordAiError, recordAiOk } from "./health.js";
import { activeLabels, addLabel, ensureAlertTemplate, humanReplied, LABELS, labeledChats, parsePhones, resolveLabels, testAlerts } from "./labels.js";
import { followupCandidates, pipeline, runFollowups, scoreContact, setStage, STAGES } from "./crm.js";
import { generateWithFallback, modelChain, tenantGeminiKey, tenantGeminiKeys } from "./llm/gemini.js";
import { recoverAiFailures, resumeChat, shouldResume } from "./webhook.js";
import { kapsoAdmin } from "./kapso-routes.js";
import { proposalAdmin } from "./proposals.js";
import { z } from "zod";
import { fetchPageText, products, syncCatalog } from "./catalog.js";
import { tenantLinks } from "./prompt.js";
import { sectorGroup } from "./sector-catalog.js";
import { testAgent } from "./agent.js";
import { checkWhatsApp, inboundStatus } from "./wa-health.js";

export const admin = express.Router();
admin.use(express.json({ limit: "8mb" })); // 8 MB por la subida de imágenes de la landing

const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
const safeEqual = (a: string, b: string) =>
  a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

type Role = { kind: "admin" } | { kind: "tenant"; tenantId: string };

// ---------------- Inicio de sesión con PIN ----------------
const ipOf = (req: Request) => req.header("x-forwarded-for")?.split(",")[0].trim() || req.socket.remoteAddress || "?";
const fails = new Map<string, number[]>(); // intentos fallidos por IP
let globalFails: number[] = [];
const WINDOW = 15 * 60 * 1000;

// Portal de vendedoras (autenticación propia con usuario y clave)
admin.use("/seller", sellerApi);

admin.get("/login/info", (_req, res) => res.json({ pin_enabled: !!config.adminPin, pin_length: config.adminPin.length || 6 }));

admin.post("/login", (req, res) => {
  const ip = ipOf(req);
  const now = Date.now();
  const mine = (fails.get(ip) ?? []).filter((t) => now - t < WINDOW);
  globalFails = globalFails.filter((t) => now - t < WINDOW);
  if (mine.length >= 5 || globalFails.length >= 30) {
    const wait = Math.ceil((WINDOW - (now - (mine[0] ?? globalFails[0]))) / 60000);
    return res.status(429).json({ error: `Demasiados intentos. Espera ${wait} min.` });
  }
  const pin = String(req.body?.pin ?? "").trim();
  const ok =
    (!!config.adminPin && safeEqual(sha256(pin), sha256(config.adminPin))) ||
    safeEqual(sha256(pin), sha256(config.adminApiKey));
  if (!ok) {
    mine.push(now);
    fails.set(ip, mine);
    globalFails.push(now);
    return res.status(401).json({ error: "PIN incorrecto", remaining: Math.max(0, 5 - mine.length) });
  }
  fails.delete(ip);
  const days = req.body?.remember === false ? 1 : 30;
  const token = "ses_" + crypto.randomBytes(32).toString("base64url");
  adminSessions.create(sha256(token), days, ip);
  res.json({ token, days });
});

/** Autenticación: llave de la agencia (ve todo) o llave de portal de un cliente (solo ve lo suyo). */
admin.use((req: Request, res: Response, next: NextFunction) => {
  const token = (req.header("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return res.status(401).json({ error: "Falta Authorization: Bearer <llave>" });
  if (safeEqual(sha256(token), sha256(config.adminApiKey)) || (token.startsWith("ses_") && adminSessions.valid(sha256(token)))) {
    res.locals.role = { kind: "admin" } satisfies Role;
    res.locals.token = token;
    return next();
  }
  const t = tenants.byPortalKeyHash(sha256(token));
  if (t) {
    res.locals.role = { kind: "tenant", tenantId: t.id } satisfies Role;
    return next();
  }
  return res.status(401).json({ error: "Llave inválida" });
});

const isAdmin = (res: Response) => (res.locals.role as Role).kind === "admin";
function onlyAdmin(_req: Request, res: Response, next: NextFunction) {
  if (!isAdmin(res)) return res.status(403).json({ error: "Solo la agencia puede hacer esto" });
  next();
}

/** Carga el cliente de la URL y verifica que el usuario tenga acceso a él. */
function loadTenant(req: Request, res: Response, next: NextFunction) {
  const role = res.locals.role as Role;
  const id = String(req.params.tenantId);
  if (role.kind === "tenant" && role.tenantId !== id) return res.status(403).json({ error: "Sin acceso" });
  const t = tenants.get(id);
  if (!t) return res.status(404).json({ error: "Cliente no encontrado" });
  res.locals.tenant = t;
  next();
}

function publicTenant(t: Tenant) {
  // Nunca se devuelven credenciales, ni siquiera cifradas
  const { access_token_enc, portal_key_hash, wa_pin_enc, kapso_key_enc, gemini_key_enc, gemini_backup_enc, portal_key_enc, ...rest } =
    t as Tenant & { kapso_key_enc?: string | null; gemini_key_enc?: string | null; gemini_backup_enc?: string | null; portal_key_enc?: string | null };
  return { ...rest, has_portal_key: !!portal_key_hash, has_own_gemini_key: !!gemini_key_enc };
}

function loadContact(req: Request, res: Response) {
  const t = res.locals.tenant as Tenant;
  const c = contacts.get(Number(req.params.contactId));
  if (!c || c.tenant_id !== t.id) {
    res.status(404).json({ error: "Contacto no encontrado" });
    return undefined;
  }
  return c;
}

const within24h = (iso: string | null) =>
  !!iso && Date.now() - new Date(iso.replace(" ", "T") + (iso.includes("Z") ? "" : "Z")).getTime() < 24 * 3600 * 1000;

function sendError(res: Response, e: unknown) {
  if (e instanceof WhatsAppError) return res.status(502).json({ error: "WhatsApp rechazó el envío", detail: e.body });
  return res.status(400).json({ error: (e as Error).message });
}

// ---------------- Rutas ----------------

// Módulo de agencia (clientes, cobros, contratos, landing): solo con la llave de la agencia
admin.use("/agency", onlyAdmin, agency);
admin.use("/agency", onlyAdmin, sellerAdmin);
admin.use("/agency", onlyAdmin, intakeAdmin);
admin.use("/agency", onlyAdmin, kapsoAdmin);
admin.use("/agency", onlyAdmin, proposalAdmin);

admin.get("/me", (_req, res) => res.json(res.locals.role));

/** Cerrar sesión (o todas las sesiones abiertas con `all: true`). */
admin.post("/logout", (req, res) => {
  const t = String(res.locals.token ?? "");
  if (req.body?.all && isAdmin(res)) adminSessions.removeAll();
  else if (t.startsWith("ses_")) adminSessions.remove(sha256(t));
  res.json({ ok: true });
});

admin.get("/tenants", (_req, res) => {
  const role = res.locals.role as Role;
  const list = role.kind === "admin" ? tenants.list() : [tenants.get(role.tenantId)!];
  res.json(list.map(publicTenant));
});

/** Crear o actualizar un cliente (solo agencia). */
admin.post("/tenants", onlyAdmin, (req, res) => {
  try {
    const body = req.body ?? {};
    if (!/^[a-z0-9-]{2,40}$/.test(body.id ?? "")) throw new Error("id inválido: usa minúsculas, números y guiones (ej: lab-vida)");
    const input: Record<string, unknown> = { id: body.id };
    for (const f of TENANT_EDITABLE_FIELDS) if (body[f] !== undefined) input[f] = body[f];
    if (body.access_token) input.access_token = body.access_token;
    res.json(publicTenant(tenants.upsert(input as any)));
  } catch (e) {
    sendError(res, e);
  }
});

/** Genera (o rota) la llave de portal del cliente. Se muestra UNA sola vez. */
admin.post("/tenants/:tenantId/portal-key", onlyAdmin, loadTenant, (_req, res) => {
  const t = res.locals.tenant as Tenant;
  const key = "bio_" + crypto.randomBytes(24).toString("base64url");
  tenants.upsert({ id: t.id, portal_key_hash: sha256(key) });
  res.json({ portal_key: key, note: "Guárdala: no se puede volver a mostrar." });
});

admin.get("/tenants/:tenantId", loadTenant, (_req, res) => res.json(publicTenant(res.locals.tenant)));
admin.get("/tenants/:tenantId/stats", loadTenant, (_req, res) => res.json({ ...stats(res.locals.tenant.id), ai: aiStatus(res.locals.tenant.id), inbound: inboundStatus(res.locals.tenant.id),
  kapso_pause: (db.prepare("SELECT kapso_pause FROM tenants WHERE id = ?").get(res.locals.tenant.id) as { kapso_pause: string | null })?.kapso_pause ?? null }));
/** Diagnóstico de la conexión de WhatsApp (y reparación: vuelve a suscribir la app). Lo puede usar la agencia o el negocio. */
admin.post("/tenants/:tenantId/whatsapp-check", loadTenant, async (_req, res) => {
  try { res.json(await checkWhatsApp(res.locals.tenant)); } catch (e) { res.status(502).json({ error: (e as Error).message }); }
});

/** Comportamiento del asistente (lo puede cambiar la agencia o el propio negocio desde su app). */
admin.put("/tenants/:tenantId/behavior", loadTenant, (req, res) => {
  const t = res.locals.tenant as Tenant & { reply_scope?: string };
  const scope = req.body?.reply_scope;
  if (scope !== undefined && !["all", "new", "leads", "ads"].includes(scope)) return res.status(400).json({ error: "Opción inválida" });
  if (scope !== undefined) {
    // Al elegir "solo nuevas", las conversaciones que ya existían quedan como antiguas desde este momento
    db.prepare("UPDATE tenants SET reply_scope = ?, new_since = CASE WHEN ? IN ('new','leads') AND (reply_scope NOT IN ('new','leads') OR new_since IS NULL) THEN datetime('now') ELSE new_since END WHERE id = ?").run(scope, scope, t.id);
  }
  if (req.body?.mark_read !== undefined) db.prepare("UPDATE tenants SET mark_read = ? WHERE id = ?").run(req.body.mark_read === 2 || req.body.mark_read === "2" ? 2 : req.body.mark_read ? 1 : 0, t.id);
  if (req.body?.lead_keywords !== undefined) db.prepare("UPDATE tenants SET lead_keywords = ? WHERE id = ?").run(String(req.body.lead_keywords).slice(0, 2000), t.id);
  if (req.body?.followup_enabled !== undefined) db.prepare("UPDATE tenants SET followup_enabled = ? WHERE id = ?").run(req.body.followup_enabled ? 1 : 0, t.id);
  if (req.body?.followup_minutes !== undefined) {
    const m = Math.round(Number(req.body.followup_minutes));
    if (!(m >= 15 && m <= 720)) return res.status(400).json({ error: "El seguimiento debe ser entre 15 minutos y 12 horas" });
    db.prepare("UPDATE tenants SET followup_minutes = ? WHERE id = ?").run(m, t.id);
  }
  if (req.body?.consent_mode !== undefined) {
    if (!["auto", "expreso", "aviso", "no"].includes(req.body.consent_mode)) return res.status(400).json({ error: "Opción de autorización de datos inválida" });
    db.prepare("UPDATE tenants SET consent_mode = ? WHERE id = ?").run(req.body.consent_mode, t.id);
  }
  if (req.body?.crm_auto !== undefined) db.prepare("UPDATE tenants SET crm_auto = ? WHERE id = ?").run(req.body.crm_auto ? 1 : 0, t.id);
  const r = db.prepare("SELECT reply_scope, new_since, mark_read, lead_keywords, followup_enabled, followup_minutes, crm_auto, consent_mode FROM tenants WHERE id = ?").get(t.id);
  res.json(r);
});

// ---------------- Entrenar al asistente (lo usa el propio negocio desde su app) ----------------
const trainingSchema = z.object({
  agent_name: z.string().trim().min(2, "El nombre del asistente es muy corto").max(40).optional(),
  tone: z.string().trim().max(160).optional(),
  business_hours: z.string().trim().max(400).optional(),
  address: z.string().trim().max(400).optional(),
  website: z.string().trim().max(300).optional(),
  knowledge: z.string().max(30000, "La información es muy larga (máx. 30.000 caracteres)").optional(),
  instructions: z.string().max(5000, "Las indicaciones son muy largas (máx. 5.000 caracteres)").optional(),
  links: z.array(z.object({
    label: z.string().trim().max(60),
    url: z.string().trim().max(500).regex(/^https?:\/\/[^\s]+\.[^\s]+$/i, "Revisa los enlaces: deben empezar por https://"),
  })).max(15, "Máximo 15 enlaces").optional(),
});

function trainingView(t: Tenant) {
  const list = products.list(t.id);
  return {
    agent_name: t.agent_name, tone: t.tone, business_hours: t.business_hours, address: t.address, website: t.website,
    knowledge: t.knowledge, instructions: t.instructions ?? "", links: tenantLinks(t), business_type: t.business_type, group: sectorGroup(t.business_type),
    catalog: { id: t.catalog_id ?? null, synced_at: t.catalog_synced_at ?? null, count: list.length, products: list.slice(0, 400) },
  };
}

admin.get("/tenants/:tenantId/training", loadTenant, (_req, res) => res.json(trainingView(res.locals.tenant)));

admin.put("/tenants/:tenantId/training", loadTenant, (req, res) => {
  const t = res.locals.tenant as Tenant;
  const p = trainingSchema.safeParse(req.body ?? {});
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message ?? "Datos inválidos" });
  const d = p.data;
  const sets: string[] = [], vals: unknown[] = [];
  for (const k of ["agent_name", "tone", "business_hours", "address", "website", "knowledge", "instructions"] as const) {
    if (d[k] !== undefined) { sets.push(`${k} = ?`); vals.push(d[k]); }
  }
  if (d.links !== undefined) { sets.push("links = ?"); vals.push(JSON.stringify(d.links.filter((l) => l.url))); }
  if (sets.length) db.prepare(`UPDATE tenants SET ${sets.join(", ")} WHERE id = ?`).run(...vals, t.id);
  res.json(trainingView(tenants.get(t.id)!));
});

admin.post("/tenants/:tenantId/training/import-url", loadTenant, async (req, res) => {
  try { res.json(await fetchPageText(String(req.body?.url ?? ""))); }
  catch (e) { res.status(400).json({ error: (e as Error).message }); }
});

admin.post("/tenants/:tenantId/catalog/sync", loadTenant, async (req, res) => {
  const t = res.locals.tenant as Tenant;
  const id = String(req.body?.catalog_id ?? "").replace(/\D/g, "");
  try { const r = await syncCatalog(t, id || undefined); res.json({ ...r, ...trainingView(tenants.get(t.id)!).catalog }); }
  catch (e) { res.status(400).json({ error: (e as Error).message }); }
});

const productSchema = z.object({
  name: z.string().trim().min(2, "Escribe el nombre del producto").max(200),
  price: z.string().trim().max(60).optional(),
  description: z.string().trim().max(1000).optional(),
  image_url: z.union([z.literal(""), z.string().trim().max(800).regex(/^https:\/\/\S+$/i, "La foto debe ser un enlace https:// público")]).optional(),
  url: z.union([z.literal(""), z.string().trim().max(500).regex(/^https?:\/\/\S+$/i, "Enlace inválido")]).optional(),
  retailer_id: z.string().trim().max(60).optional(),
});

admin.post("/tenants/:tenantId/catalog/products", loadTenant, (req, res) => {
  const t = res.locals.tenant as Tenant;
  const p = productSchema.safeParse(req.body ?? {});
  if (!p.success) return res.status(400).json({ error: p.error.issues[0]?.message ?? "Datos inválidos" });
  try { products.addManual(t.id, p.data); res.json(trainingView(t).catalog); }
  catch (e) { res.status(400).json({ error: (e as Error).message }); }
});

admin.delete("/tenants/:tenantId/catalog/products/:pid", loadTenant, (req, res) => {
  const t = res.locals.tenant as Tenant;
  if (!products.remove(t.id, Number(req.params.pid))) return res.status(404).json({ error: "Producto no encontrado" });
  res.json(trainingView(t).catalog);
});

/** Chat de prueba: responde con la configuración guardada, sin enviar nada por WhatsApp. Máx. 60 por hora por negocio. */
const testHits = new Map<string, number[]>();
admin.post("/tenants/:tenantId/training/test", loadTenant, async (req, res) => {
  const t = res.locals.tenant as Tenant;
  const now = Date.now();
  const hits = (testHits.get(t.id) ?? []).filter((x) => now - x < 3_600_000);
  if (hits.length >= 60) return res.status(429).json({ error: "Muchas pruebas seguidas: espera unos minutos" });
  hits.push(now); testHits.set(t.id, hits);
  const raw = Array.isArray(req.body?.messages) ? req.body.messages : [];
  const history = raw.slice(-16).map((m: any) => ({ role: m?.role === "assistant" ? "assistant" : "user", text: String(m?.text ?? "").slice(0, 1500) }))
    .filter((m: { text: string }) => m.text.trim()) as { role: "user" | "assistant"; text: string }[];
  while (history.length && history[0].role !== "user") history.shift();
  if (!history.length || history[history.length - 1].role !== "user") return res.status(400).json({ error: "Escribe un mensaje" });
  try { res.json(await testAgent(t, history)); }
  catch (e) { res.status(502).json({ error: "El asistente no pudo responder: " + explainError(e as Error) }); }
});

/**
 * Clientes antiguos: números (o un archivo de contactos .vcf exportado del celular) que el asistente NO debe atender
 * con la opción "solo conversaciones nuevas". Los números sin indicativo toman el del país del negocio.
 */
admin.post("/tenants/:tenantId/known-contacts", express.json({ limit: "6mb" }), loadTenant, (req, res) => {
  const t = res.locals.tenant as Tenant;
  const raw = String(req.body?.text ?? "");
  if (!raw.trim()) return res.status(400).json({ error: "Pega los números o sube el archivo de contactos" });
  const b = db.prepare("SELECT contact_phone, currency, country FROM billing WHERE tenant_id = ?").get(t.id) as { contact_phone?: string; currency?: string; country?: string } | undefined;
  const cc = ({ CO: "57", VE: "58", EC: "593", MX: "52" } as Record<string, string>)[clientCountry(b)];
  // En un .vcf solo se leen las líneas TEL; en texto libre, cualquier secuencia de dígitos con o sin +
  const lines = /BEGIN:VCARD/i.test(raw) ? raw.split(/\r?\n/).filter((l) => /^TEL/i.test(l)).map((l) => l.split(":").pop() ?? "") : raw.split(/[\n,;]+/);
  const nums = new Set<string>();
  for (const l of lines) {
    let d = l.replace(/[^\d+]/g, "");
    if (!d) continue;
    const plus = d.startsWith("+") || d.startsWith("00");
    d = d.replace(/^\+|^00/, "").replace(/\D/g, "");
    if (!plus) d = d.replace(/^0+/, "");
    if (!plus && cc && d.length <= 10) d = cc + d;
    if (d.length >= 10 && d.length <= 15) nums.add(d);
  }
  let marked = 0;
  for (const n of nums) {
    const c = contacts.upsert(t.id, n);
    marked += db.prepare("UPDATE contacts SET known_before = 1, known_checked = 1 WHERE id = ? AND known_before = 0").run(c.id).changes;
  }
  res.json({ found: nums.size, marked });
});

/** Prueba rápida: ¿la IA responde ahora mismo para este cliente? */
admin.post("/tenants/:tenantId/ai-test", loadTenant, async (_req, res) => {
  const t = res.locals.tenant as Tenant;
  const t0 = Date.now();
  try {
    if ((t.provider || config.aiProvider) === "claude") return res.json({ ok: true, note: "Este cliente usa Claude" });
    let used = "";
    const r = await generateWithFallback(modelChain(t.model), (model) => ((used = model), { model, contents: [{ role: "user", parts: [{ text: "Responde solo: OK" }] }], config: { maxOutputTokens: 20 } }), tenantGeminiKeys(t));
    recordAiOk(t.id);
    // La IA responde: los clientes que quedaron esperando por una falla reciben ya su respuesta
    const retried = recoverAiFailures(t.id);
    res.json({ ok: true, ms: Date.now() - t0, model: used, own_key: !!tenantGeminiKey(t), reply: (r.text ?? "").trim().slice(0, 40), retried });
  } catch (e) {
    res.json({ ok: false, error: recordAiError(t.id, e) });
  }
});
admin.get("/tenants/:tenantId/contacts", loadTenant, (_req, res) => res.json(contacts.listForTenant(res.locals.tenant.id)));

// ---------- Embudo de ventas (CRM) ----------
admin.get("/tenants/:tenantId/pipeline", loadTenant, (req, res) => {
  const t = res.locals.tenant as Tenant & { followup_enabled?: number; followup_minutes?: number; crm_auto?: number };
  const days = Math.min(365, Math.max(1, Number(req.query.days) || 60));
  res.json({ stages: STAGES, contacts: pipeline(t.id, days), followup_enabled: t.followup_enabled ?? 1, followup_minutes: t.followup_minutes ?? 60, crm_auto: t.crm_auto ?? 1 });
});
admin.patch("/tenants/:tenantId/contacts/:cid/crm", loadTenant, (req, res) => {
  const t = res.locals.tenant as Tenant, cid = Number(req.params.cid);
  const c = contacts.get(cid);
  if (!c || c.tenant_id !== t.id) return res.status(404).json({ error: "Contacto no encontrado" });
  try {
    if (req.body?.stage !== undefined) setStage(cid, String(req.body.stage), true);
    if (req.body?.deal_value !== undefined) db.prepare("UPDATE contacts SET deal_value = ? WHERE id = ?").run(req.body.deal_value === null || req.body.deal_value === "" ? null : Math.max(0, Math.round(Number(req.body.deal_value) || 0)), cid);
    if (req.body?.auto === true) db.prepare("UPDATE contacts SET stage_manual = 0 WHERE id = ?").run(cid); // devolver la etapa a la IA
  } catch (e) { return res.status(400).json({ error: (e as Error).message }); }
  res.json(db.prepare("SELECT id, COALESCE(stage,'nuevo') stage, stage_manual, deal_value, score, temperature FROM contacts WHERE id = ?").get(cid));
});
// ---------- Etiquetas de atención ----------
/** Indicativo del país del negocio (para escribir los números de alertas sin el +). */
function tenantDialCode(tenantId: string): string {
  const b = db.prepare("SELECT contact_phone, currency, country FROM billing WHERE tenant_id = ?").get(tenantId) as { contact_phone?: string; currency?: string; country?: string } | undefined;
  return ({ CO: "57", VE: "58", EC: "593", MX: "52" } as Record<string, string>)[clientCountry(b)] ?? "57";
}
admin.get("/tenants/:tenantId/labels", loadTenant, (_req, res) => {
  const t = res.locals.tenant as Tenant & { alert_phones?: string; alert_template?: string | null; alert_error?: string | null };
  const al = (t as { alert_labels?: string | null }).alert_labels;
  res.json({ labels: LABELS, chats: labeledChats(t.id), alert_phones: t.alert_phones ?? "", alert_template: t.alert_template ?? null, alert_error: t.alert_error ?? null, dial_code: tenantDialCode(t.id),
    alert_labels: al == null ? LABELS.map((l) => l.id) : al.split(",").filter(Boolean), can_template: !!t.waba_id });
});
admin.post("/tenants/:tenantId/contacts/:contactId/labels", loadTenant, (req, res) => {
  const c = loadContact(req, res); if (!c) return;
  try { addLabel(res.locals.tenant, c, String(req.body?.label ?? ""), req.body?.note ? String(req.body.note) : null, "equipo"); res.json({ labels: activeLabels(c.id) }); }
  catch (e) { res.status(400).json({ error: (e as Error).message }); }
});
admin.delete("/tenants/:tenantId/contacts/:contactId/labels/:label", loadTenant, (req, res) => {
  const c = loadContact(req, res); if (!c) return;
  resolveLabels(c.id, req.params.label === "all" ? "all" : [String(req.params.label)], "equipo");
  res.json({ labels: activeLabels(c.id) });
});
admin.put("/tenants/:tenantId/alerts", loadTenant, (req, res) => {
  const t = res.locals.tenant as Tenant;
  const phones = parsePhones(String(req.body?.alert_phones ?? ""), tenantDialCode(t.id));
  const bad = phones.find((p) => p.length < 10 || p.length > 15);
  if (bad) return res.status(400).json({ error: `El número +${bad} no parece completo. Elige el país y escribe el celular.` });
  if (phones.includes(String(t.phone_number_id))) return res.status(400).json({ error: "Usa números distintos al del negocio" });
  db.prepare("UPDATE tenants SET alert_phones = ?, alert_error = NULL WHERE id = ?").run(phones.join(", "), t.id);
  if (Array.isArray(req.body?.alert_labels)) {
    const ids = (req.body.alert_labels as unknown[]).map(String).filter((x) => LABELS.some((l) => l.id === x));
    db.prepare("UPDATE tenants SET alert_labels = ? WHERE id = ?").run(ids.join(","), t.id);
  }
  // La plantilla de alertas se pide sola a Meta: así las alertas llegan aunque el número del equipo no haya escrito en 24 h
  const tt = t as Tenant & { alert_template?: string | null };
  if (phones.length && !tt.alert_template && t.waba_id) void ensureAlertTemplate(t).catch((e) => console.warn(`[${t.id}] plantilla de alertas:`, (e as Error).message));
  res.json({ alert_phones: phones.join(", ") });
});
const alertTestHits = new Map<string, number[]>();
admin.post("/tenants/:tenantId/alerts/test", loadTenant, async (_req, res) => {
  const t = tenants.get(res.locals.tenant.id)!;
  const now = Date.now(), list = (alertTestHits.get(t.id) ?? []).filter((x) => now - x < 3_600_000);
  if (list.length >= 6) return res.status(429).json({ error: "Ya enviaste varias pruebas. Intenta en un rato." });
  alertTestHits.set(t.id, [...list, now]);
  if (!String((t as { alert_phones?: string }).alert_phones ?? "").trim()) return res.status(400).json({ error: "Primero agrega y guarda un número del equipo" });
  res.json({ results: await testAlerts(t) });
});
admin.post("/tenants/:tenantId/alert-template", loadTenant, async (_req, res) => {
  try { res.json(await ensureAlertTemplate(res.locals.tenant)); } catch (e) { sendError(res, e); }
});
admin.get("/tenants/:tenantId/followups", loadTenant, (_req, res) => res.json({ pending: followupCandidates(res.locals.tenant.id).length }));
admin.post("/tenants/:tenantId/followups/run", loadTenant, async (_req, res) => res.json({ sent: await runFollowups({ anyHour: true, tenantId: res.locals.tenant.id }) }));
admin.post("/tenants/:tenantId/contacts/:cid/score", loadTenant, async (req, res) => {
  const t = res.locals.tenant as Tenant, cid = Number(req.params.cid);
  const c = contacts.get(cid);
  if (!c || c.tenant_id !== t.id) return res.status(404).json({ error: "Contacto no encontrado" });
  try { res.json(await scoreContact(t.id, cid)); } catch (e) { res.status(502).json({ error: explainError(e) }); }
});
admin.get("/tenants/:tenantId/appointments", loadTenant, (_req, res) =>
  res.json(appointments.listForTenant(res.locals.tenant.id)),
);
admin.patch("/tenants/:tenantId/appointments/:id", loadTenant, (req, res) => {
  const status = String(req.body?.status ?? "");
  if (!["pendiente", "confirmada", "cancelada", "atendida"].includes(status)) return res.status(400).json({ error: "estado inválido" });
  appointments.setStatus(Number(req.params.id), res.locals.tenant.id, status);
  res.json({ ok: true });
});
admin.get("/tenants/:tenantId/handoffs", loadTenant, (_req, res) => res.json(handoffs.openForTenant(res.locals.tenant.id)));

admin.get("/tenants/:tenantId/contacts/:contactId/messages", loadTenant, (req, res) => {
  const c = loadContact(req, res);
  if (c) res.json({ contact: c, messages: messages.recent(c.id, 200), window_open: within24h(c.last_inbound_at), labels: activeLabels(c.id) });
});

/** Pausar / reanudar el bot para un contacto (tomar el control humano). */
admin.post("/tenants/:tenantId/contacts/:contactId/pause", loadTenant, (req, res) => {
  const c = loadContact(req, res);
  if (!c) return;
  const paused = !!req.body?.paused;
  contacts.update(c.id, { bot_paused: paused ? 1 : 0 });
  let replying = false;
  if (!paused) {
    handoffs.resolveForContact(c.id);
    replying = resumeChat(res.locals.tenant.id, c.id); // si el cliente quedó esperando, el asistente le responde ya
  }
  res.json({ ok: true, bot_paused: paused, replying });
});

/** Foto, audio o documento de un mensaje (se descarga de WhatsApp al momento; Meta los guarda unos 30 días). */
admin.get("/tenants/:tenantId/messages/:messageId/media", loadTenant, async (req, res) => {
  const t = res.locals.tenant as Tenant;
  const m = db.prepare("SELECT media_id, media_mime FROM messages WHERE id = ? AND tenant_id = ?").get(Number(req.params.messageId), t.id) as { media_id: string | null; media_mime: string | null } | undefined;
  if (!m?.media_id) return res.status(404).json({ error: "Este mensaje no tiene archivo" });
  try {
    const f = await wa.downloadMedia(t, m.media_id);
    res.set("Content-Type", (f.mimeType || m.media_mime || "application/octet-stream").split(";")[0]);
    res.set("Cache-Control", "private, max-age=86400");
    res.send(f.data);
  } catch (e) {
    res.status(410).json({ error: "El archivo ya no está disponible en WhatsApp" });
  }
});

/** Copiloto del asesor: respuestas sugeridas por la IA o mejora del borrador. */
admin.post("/tenants/:tenantId/contacts/:contactId/assist", loadTenant, async (req, res) => {
  const c = loadContact(req, res);
  if (!c) return;
  const mode = req.body?.mode === "improve" ? "improve" : "suggest";
  const draft = String(req.body?.draft ?? "").trim();
  if (mode === "improve" && !draft) return res.status(400).json({ error: "Escribe primero un borrador para mejorarlo" });
  try {
    res.json({ suggestions: await assist(res.locals.tenant as Tenant, c, mode, draft) });
  } catch (e) {
    console.warn("[assist]", (e as Error).message);
    res.status(503).json({ error: "La IA no está disponible en este momento. Intenta de nuevo." });
  }
});

/** Devuelve al asistente todos los chats pausados (por ejemplo, tras activar la coexistencia). */
admin.post("/tenants/:tenantId/resume-all", loadTenant, (_req, res) => {
  const t = res.locals.tenant as Tenant;
  const ids = (db.prepare("SELECT id FROM contacts WHERE tenant_id = ? AND bot_paused = 1").all(t.id) as { id: number }[]).map((x) => x.id);
  db.prepare("UPDATE contacts SET bot_paused = 0 WHERE tenant_id = ? AND bot_paused = 1").run(t.id);
  db.prepare("UPDATE handoffs SET resolved_at = datetime('now') WHERE tenant_id = ? AND resolved_at IS NULL").run(t.id);
  // Responde a los clientes que quedaron esperando, de a uno y con pausa (cuida los límites de WhatsApp y de la IA)
  let replying = 0;
  ids.forEach((id) => {
    const delay = replying * 2500;
    const tenantId = t.id;
    if (shouldResume(tenantId, id)) { replying++; setTimeout(() => resumeChat(tenantId, id), delay); }
  });
  res.json({ resumed: ids.length, replying });
});

/** Mensaje manual de un asesor. Solo texto libre dentro de la ventana de 24h (regla de Meta). */
admin.post("/tenants/:tenantId/contacts/:contactId/send", loadTenant, async (req, res) => {
  const t = res.locals.tenant as Tenant;
  const c = loadContact(req, res);
  if (!c) return;
  const text = String(req.body?.text ?? "").trim();
  if (!text) return res.status(400).json({ error: "Texto vacío" });
  if (!within24h(c.last_inbound_at)) {
    return res.status(409).json({ error: "Pasaron más de 24h desde el último mensaje del contacto: usa una plantilla aprobada." });
  }
  try {
    const ids = await wa.sendText(t, c.wa_id, text);
    messages.insert({ tenant_id: t.id, contact_id: c.id, direction: "out", sender: "human", type: "text", body: text, wa_message_id: ids[0] ?? null });
    // Si un humano responde, el bot se pausa para no pisarlo
    contacts.update(c.id, { bot_paused: 1 });
    humanReplied(c.id);
    res.json({ ok: true });
  } catch (e) {
    sendError(res, e);
  }
});

// ---------- Plantillas de WhatsApp (las ve y gestiona también el cliente desde su app) ----------
admin.get("/tenants/:tenantId/templates", loadTenant, async (_req, res) => {
  try {
    res.json(await wa.listTemplates(res.locals.tenant));
  } catch (e) {
    sendError(res, e);
  }
});

admin.post("/tenants/:tenantId/templates", loadTenant, async (req, res) => {
  const b = req.body ?? {};
  const name = String(b.name ?? "").toLowerCase().trim().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  if (!name || name.length > 512) return res.status(400).json({ error: "Nombre inválido (solo minúsculas, números y _)" });
  if (!["UTILITY", "MARKETING", "AUTHENTICATION"].includes(b.category)) return res.status(400).json({ error: "Categoría inválida" });
  const body = String(b.body ?? "").trim();
  if (body.length < 5 || body.length > 1024) return res.status(400).json({ error: "El texto debe tener entre 5 y 1024 caracteres" });
  try {
    res.json(await wa.createTemplate(res.locals.tenant, {
      name, category: b.category, language: String(b.language || "es"), body,
      header: b.header ? String(b.header).slice(0, 60) : undefined,
      footer: b.footer ? String(b.footer).slice(0, 60) : undefined,
      examples: Array.isArray(b.examples) ? b.examples.map(String) : [],
      buttons: Array.isArray(b.buttons) ? b.buttons.map(String).filter(Boolean) : [],
    }));
  } catch (e) {
    sendError(res, e);
  }
});

admin.delete("/tenants/:tenantId/templates/:name", loadTenant, async (req, res) => {
  try {
    res.json(await wa.deleteTemplate(res.locals.tenant, String(req.params.name)));
  } catch (e) {
    sendError(res, e);
  }
});

/**
 * Enviar plantilla aprobada (recordatorios, resultados listos, seguimiento).
 * Para plantillas de marketing se respeta el opt-out del contacto.
 */
admin.post("/tenants/:tenantId/template", loadTenant, async (req, res) => {
  const t = res.locals.tenant as Tenant;
  const { to, name, language = "es", params = [], category = "utility" } = req.body ?? {};
  if (!to || !name) return res.status(400).json({ error: "to y name son obligatorios" });
  const waId = String(to).replace(/\D/g, "");
  const c = contacts.upsert(t.id, waId);
  if (category === "marketing" && c.opted_out_at) {
    return res.status(409).json({ error: "El contacto pidió no recibir mensajes promocionales (opt-out)." });
  }
  try {
    const id = await wa.sendTemplate(t, waId, name, language, params.map(String));
    messages.insert({ tenant_id: t.id, contact_id: c.id, direction: "out", sender: "system", type: "template", body: `[Plantilla ${name}] ${params.join(" | ")}`, wa_message_id: id });
    res.json({ ok: true, id });
  } catch (e) {
    sendError(res, e);
  }
});
