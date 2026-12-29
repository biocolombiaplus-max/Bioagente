import crypto from "node:crypto";
import express, { type Request } from "express";
import { z } from "zod";
import { billing, site, today, webLeads } from "./agency.js";
import { config } from "./config.js";
import { db, tenants } from "./db.js";
import { sellers } from "./sellers.js";
import { GROUP_LABELS, SECTOR_CATALOG } from "./sector-catalog.js";

/**
 * Formulario de alta: el cliente llena los datos de su negocio desde un enlace público,
 * se crea automáticamente en el módulo administrativo y su asistente queda con la base de conocimiento lista.
 */

// Sectores del formulario → tipo de negocio del agente (los de salud activan las reglas médicas del prompt)
export const INTAKE_SECTORS: [id: string, label: string, businessType: string][] = SECTOR_CATALOG.map((x) => [x.id, x.label, x.id]);

const str = (max: number) => z.string().trim().max(max).optional().default("");
const list = <T extends z.ZodTypeAny>(item: T, max: number) => z.array(item).max(max).optional().default([]);

export const intakeSchema = z.object({
  // 1. Empresa
  business_name: z.string().trim().min(2, "Escribe el nombre de tu negocio").max(100),
  legal_name: str(150), nit: str(40),
  sector: z.string().transform((v) => (v === "otro" ? "general" : v)).refine((v) => INTAKE_SECTORS.some(([id]) => id === v), "Elige el sector de tu negocio"),
  sector_other: str(80),
  country: z.enum(["CO", "VE", "EC", "MX", "OTRO"]).optional().default("CO"),
  city: z.string().trim().min(2, "Escribe la ciudad").max(80),
  description: z.string().trim().min(15, "Cuéntanos un poco más sobre qué hace tu negocio").max(2000),
  differentiators: str(1000),
  website: str(200), instagram: str(120), facebook: str(200), tiktok: str(120),
  // 2. Contacto
  contact_name: z.string().trim().min(2, "Escribe tu nombre").max(100),
  contact_role: str(80),
  contact_phone: z.string().trim().transform((v) => v.replace(/[^\d+]/g, "")).refine((v) => v.length >= 7 && v.length <= 20, "Escribe un WhatsApp válido"),
  contact_email: z.string().trim().email("Escribe un correo válido").max(150),
  business_whatsapp: str(30),
  uses_wa_business: z.enum(["si", "no", "nose"]).optional().default("nose"),
  // 3. Productos y servicios
  services: list(z.object({ name: z.string().trim().max(120), price: str(60), details: str(600) }), 80),
  price_list: str(8000),
  promotions: str(1500),
  // 4. Atención
  days: list(z.string().max(12), 7),
  open_time: str(10), close_time: str(10),
  hours_notes: str(400),
  address: str(300), locations: str(1500), directions: str(600),
  delivery: z.enum(["no", "si", "virtual"]).optional().default("no"),
  delivery_notes: str(600),
  payment_methods: list(z.string().max(40), 20),
  payment_notes: str(400),
  appointments: z.enum(["no", "si"]).optional().default("no"),
  appointments_notes: str(800),
  policies: str(2000),
  // 5. Asistente
  agent_name: str(40),
  tone: z.enum(["cercano", "profesional", "juvenil", "premium"]).optional().default("cercano"),
  emojis: z.enum(["si", "pocos", "no"]).optional().default("pocos"),
  greeting: str(400),
  faqs: list(z.object({ q: z.string().trim().max(250), a: z.string().trim().max(1200) }), 40),
  avoid: str(1000),
  handoff: str(800),
  handoff_phone: str(30),
  extra: str(4000),
  // 6. Plan
  plan: str(40),
  consent: z.literal(true, { error: "Debes aceptar el tratamiento de datos para continuar" }),
  ref: str(20),
});
export type Intake = z.infer<typeof intakeSchema>;

const TONES: Record<Intake["tone"], string> = {
  cercano: "cercano, cálido y amable, como una persona del equipo",
  profesional: "profesional, claro y respetuoso",
  juvenil: "juvenil, alegre y dinámico",
  premium: "elegante, exclusivo y muy cordial",
};
const EMOJIS: Record<Intake["emojis"], string> = { si: "Usa emojis con naturalidad.", pocos: "Usa pocos emojis (máximo uno por mensaje).", no: "No uses emojis." };
const DAY_ORDER = ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"];

export const sectorLabel = (d: Pick<Intake, "sector" | "sector_other">) =>
  (d.sector === "general" || d.sector === "otro") && d.sector_other ? d.sector_other : INTAKE_SECTORS.find(([id]) => id === d.sector)?.[1] ?? d.sector;

export function hoursText(d: Intake): string {
  const days = DAY_ORDER.filter((x) => d.days.includes(x));
  let txt = "";
  if (days.length) {
    // agrupa días consecutivos: "lunes a viernes, domingo"
    const groups: string[][] = [];
    for (const x of days) {
      const last = groups.at(-1);
      if (last && DAY_ORDER.indexOf(x) === DAY_ORDER.indexOf(last.at(-1)!) + 1) last.push(x);
      else groups.push([x]);
    }
    txt = groups.map((g) => (g.length > 2 ? `${g[0]} a ${g.at(-1)}` : g.join(" y "))).join(", ");
    if (d.open_time && d.close_time) txt += ` de ${d.open_time} a ${d.close_time}`;
  }
  return [txt, d.hours_notes].filter(Boolean).join(". ");
}

/** Convierte las respuestas en la base de conocimiento que usa el asistente. */
export function buildKnowledge(d: Intake): string {
  const S: string[] = [];
  const sec = (title: string, body: string) => body.trim() && S.push(`## ${title}\n${body.trim()}`);
  sec("Sobre el negocio", [`${d.business_name} (${sectorLabel(d)}) en ${d.city}.`, d.description, d.differentiators && `Lo que nos diferencia: ${d.differentiators}`].filter(Boolean).join("\n"));
  const services = d.services.filter((s) => s.name).map((s) => `- ${s.name}${s.price ? `: ${s.price}` : ""}${s.details ? ` — ${s.details}` : ""}`).join("\n");
  sec("Productos y servicios", [services, d.price_list].filter(Boolean).join("\n\n"));
  sec("Promociones vigentes", d.promotions);
  sec("Horario de atención", hoursText(d));
  sec("Ubicación", [d.address && `Dirección principal: ${d.address}`, d.locations && `Sedes: ${d.locations}`, d.directions && `Cómo llegar / parqueadero: ${d.directions}`].filter(Boolean).join("\n"));
  const delivery = d.delivery === "si" ? "Sí hacemos domicilios / envíos." : d.delivery === "virtual" ? "Atendemos también de forma virtual." : "";
  sec("Domicilios, envíos y cobertura", [delivery, d.delivery_notes].filter(Boolean).join(" "));
  sec("Medios de pago", [d.payment_methods.join(", "), d.payment_notes].filter(Boolean).join(". "));
  sec("Citas y reservas", d.appointments === "si" ? ["Se agendan citas / reservas por este WhatsApp.", d.appointments_notes].filter(Boolean).join(" ") : d.appointments_notes);
  sec("Políticas (cambios, cancelaciones, garantías)", d.policies);
  sec("Preguntas frecuentes", d.faqs.filter((f) => f.q && f.a).map((f) => `P: ${f.q}\nR: ${f.a}`).join("\n\n"));
  sec("Redes y web", [d.website && `Web: ${d.website}`, d.instagram && `Instagram: ${d.instagram}`, d.facebook && `Facebook: ${d.facebook}`, d.tiktok && `TikTok: ${d.tiktok}`].filter(Boolean).join("\n"));
  sec("Estilo de conversación", [EMOJIS[d.emojis], d.greeting && `Saludo de bienvenida sugerido: "${d.greeting}"`].filter(Boolean).join("\n"));
  sec("Lo que NO debes decir ni hacer", d.avoid);
  sec("Cuándo pasar con una persona del equipo", [d.handoff, d.handoff_phone && `Número del equipo para casos especiales: ${d.handoff_phone}`].filter(Boolean).join("\n"));
  sec("Información adicional", d.extra);
  return S.join("\n\n");
}

const slugify = (s: string) =>
  s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "cliente";

export function uniqueId(name: string): string {
  const base = slugify(name);
  if (!tenants.get(base)) return base;
  for (;;) {
    const id = `${base}-${crypto.randomBytes(2).toString("hex")}`;
    if (!tenants.get(id)) return id;
  }
}

/** Crea el cliente (inactivo en cobros hasta el primer pago) con su agente configurado. */
export function createFromIntake(d: Intake): string {
  const id = uniqueId(d.business_name);
  const businessType = INTAKE_SECTORS.find(([x]) => x === d.sector)?.[2] ?? "general";
  const seller = d.ref ? sellers.byCode(d.ref) : undefined;
  const st = site.get();
  const plan = st.plans.find((p) => p.name === d.plan) ?? st.plans.find((p) => p.highlight) ?? st.plans[0];
  const usd = d.country !== "CO";
  db.transaction(() => {
    tenants.upsert({
      id,
      name: d.business_name,
      business_type: businessType,
      agent_name: d.agent_name || "Asistente",
      tone: TONES[d.tone],
      knowledge: buildKnowledge(d),
      business_hours: hoursText(d),
      address: [d.address, d.city].filter(Boolean).join(", "),
      website: d.website,
    });
    billing.update(id, {
      legal_name: d.legal_name, nit: d.nit, contact_name: d.contact_name, contact_phone: d.contact_phone, contact_email: d.contact_email,
      city: d.city, sector: sectorLabel(d), plan: plan?.name ?? "Pro", currency: usd ? "USD" : "COP", country: d.country,
      monthly_price: (usd ? plan?.price_usd : plan?.price) ?? 0, setup_fee: (usd ? plan?.setup_usd : plan?.setup) ?? 0,
      seller_id: seller?.id ?? null,
      notes: `📋 Creado desde el formulario de alta el ${today()}.` +
        (d.business_whatsapp ? `\nWhatsApp del negocio para el agente: ${d.business_whatsapp} (usa WhatsApp Business: ${d.uses_wa_business}).` : "") +
        (d.contact_role ? `\nCargo del contacto: ${d.contact_role}.` : ""),
    } as any);
    db.prepare("INSERT INTO intake_forms (tenant_id, data, ref_code) VALUES (?, ?, ?)").run(id, JSON.stringify(d), seller?.code ?? "");
    webLeads.create({
      name: d.contact_name, phone: d.contact_phone, company: d.business_name, sector: sectorLabel(d),
      message: `📋 Llenó el formulario de alta (plan ${plan?.name ?? "—"}). Cliente creado: ${id}`,
      country: d.country, ref_code: seller?.code ?? "",
    });
  })();
  console.log(`[formulario] nuevo cliente ${id} (${d.business_name})`);
  return id;
}

export const intakeFor = (tenantId: string) => {
  const row = db.prepare("SELECT data, created_at FROM intake_forms WHERE tenant_id = ? ORDER BY id DESC LIMIT 1").get(tenantId) as { data: string; created_at: string } | undefined;
  return row ? { data: JSON.parse(row.data) as Intake, created_at: row.created_at } : null;
};

// ---------------- Rutas ----------------
const ipOf = (req: Request) => req.header("x-forwarded-for")?.split(",")[0].trim() || req.socket.remoteAddress || "?";
const hits = new Map<string, number[]>();
let day = "", dayCount = 0;
const DAILY = Number(process.env.INTAKE_DAILY_LIMIT ?? 60);

export const intakePublic = express.Router();
intakePublic.get("/api/public/intake/config", (_req, res) => {
  const st = site.get();
  res.json({
    agency: st.agency_name, whatsapp: st.agency_whatsapp,
    sectors: SECTOR_CATALOG.map(({ id, label, group }) => ({ id, label, group })),
    groups: GROUP_LABELS,
    plans: st.plans.map((p) => ({ name: p.name, price: p.price, price_usd: p.price_usd, setup: p.setup, setup_usd: p.setup_usd, conversations: p.conversations, tagline: p.tagline, highlight: p.highlight })),
  });
});
intakePublic.post("/api/public/intake", express.json({ limit: "96kb" }), (req, res) => {
  // Trampa anti-bots: un campo oculto que las personas no llenan. OJO: el autocompletar del navegador a veces lo llena,
  // así que si el resto del formulario es válido se guarda igual (marcado para revisar) en vez de perderlo.
  const trap = !!(req.body?.company_site || req.body?.hp_note);
  const key = ipOf(req), now = Date.now();
  const list = (hits.get(key) ?? []).filter((t) => now - t < 3_600_000);
  const d0 = new Date().toISOString().slice(0, 10);
  if (d0 !== day) (day = d0), (dayCount = 0);
  if (list.length >= 4 || dayCount >= DAILY) return res.status(429).json({ error: "Recibimos muchos formularios. Escríbenos por WhatsApp y te ayudamos." });
  const parsed = intakeSchema.safeParse(req.body ?? {});
  if (!parsed.success && trap) return res.json({ ok: true });
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Revisa los datos", field: parsed.error.issues[0]?.path[0] });
  if (!parsed.data.services.some((s) => s.name) && !parsed.data.price_list) {
    return res.status(400).json({ error: "Agrega al menos un producto o servicio", field: "services" });
  }
  hits.set(key, [...list, now]);
  dayCount++;
  try {
    const id = createFromIntake(parsed.data);
    if (trap) {
      db.prepare("UPDATE billing SET notes = notes || ? WHERE tenant_id = ?").run("\n⚠️ Revisar: el campo anti-spam venía lleno (suele ser el autocompletar del navegador).", id);
      console.warn(`[formulario] ${id}: campo anti-spam lleno, se guardó igual para revisar`);
    }
    res.json({ ok: true, agency: site.get().agency_name, whatsapp: site.get().agency_whatsapp });
  } catch (e) {
    console.error("[formulario] error:", (e as Error).message);
    res.status(500).json({ error: "No pudimos guardar el formulario. Intenta de nuevo." });
  }
});

/** Rutas del superadministrador (se montan dentro de /api/agency). */
export const intakeAdmin = express.Router();
intakeAdmin.get("/intake/link", (_req, res) => res.json({ url: `${config.publicUrl}/formulario` }));
intakeAdmin.get("/clients/:id/intake", (req, res) => res.json(intakeFor(req.params.id)));
intakeAdmin.post("/clients/:id/intake/rebuild", (req, res) => {
  const f = intakeFor(req.params.id);
  if (!f) return res.status(404).json({ error: "Este cliente no tiene formulario" });
  tenants.upsert({ id: req.params.id, knowledge: buildKnowledge(f.data) });
  res.json({ ok: true });
});
