/**
 * Propuestas comerciales: la agencia arma una propuesta personalizada (plan, descuentos, bonos),
 * el prospecto la ve en una página premium (descargable en PDF) y, si la acepta, queda creado
 * como cliente con su precio y se genera el contrato para firmar.
 */
import express, { type Request } from "express";
import { addDays, billing, contracts, fmtMoney, site, today, token, webLeads } from "./agency.js";
import { config } from "./config.js";
import { db, tenants } from "./db.js";
import { uniqueId } from "./intake.js";
import { findSector, sectorGroup } from "./sector-catalog.js";
import { clientCountry, LAWS, META_DATA, paymentText, DOC_LABEL, FLAG } from "./legal.js";
import { sellers } from "./sellers.js";

db.exec(`CREATE TABLE IF NOT EXISTS proposals (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  token            TEXT NOT NULL UNIQUE,
  tenant_id        TEXT REFERENCES tenants(id) ON DELETE SET NULL,
  company          TEXT NOT NULL,
  contact_name     TEXT NOT NULL DEFAULT '',
  contact_role     TEXT NOT NULL DEFAULT '',
  phone            TEXT NOT NULL DEFAULT '',
  email            TEXT NOT NULL DEFAULT '',
  city             TEXT NOT NULL DEFAULT '',
  sector           TEXT NOT NULL DEFAULT '',
  plan             TEXT NOT NULL,
  currency         TEXT NOT NULL DEFAULT 'COP',
  base_monthly     INTEGER NOT NULL,
  base_setup       INTEGER NOT NULL DEFAULT 0,
  discount_pct     INTEGER NOT NULL DEFAULT 0,  -- descuento en la mensualidad
  discount_months  INTEGER NOT NULL DEFAULT 0,  -- 0 = todos los meses
  setup_discount_pct INTEGER NOT NULL DEFAULT 0,
  bonuses          TEXT NOT NULL DEFAULT '',    -- un bono por línea
  intro            TEXT NOT NULL DEFAULT '',
  seller_id        INTEGER,
  valid_until      TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'enviada', -- enviada | vista | aceptada | rechazada
  viewed_at        TEXT,
  accepted_at      TEXT,
  accepted_name    TEXT,
  accepted_doc     TEXT,
  contract_token   TEXT,
  created_at       TEXT NOT NULL DEFAULT (datetime('now'))
)`);
if (!(db.prepare("PRAGMA table_info(proposals)").all() as { name: string }[]).some((c) => c.name === "country")) db.exec("ALTER TABLE proposals ADD COLUMN country TEXT NOT NULL DEFAULT ''");

export interface Proposal {
  id: number; token: string; tenant_id: string | null; company: string; contact_name: string; contact_role: string; phone: string; email: string;
  city: string; sector: string; plan: string; currency: string; base_monthly: number; base_setup: number; discount_pct: number; discount_months: number;
  setup_discount_pct: number; bonuses: string; intro: string; seller_id: number | null; country: string; valid_until: string; status: string; viewed_at: string | null;
  accepted_at: string | null; accepted_name: string | null; accepted_doc: string | null; contract_token: string | null; created_at: string;
}

const pct = (n: unknown) => Math.max(0, Math.min(100, Math.round(Number(n) || 0)));
export const number = (p: Pick<Proposal, "id">) => "PR-" + String(p.id).padStart(5, "0");

/** Números de la propuesta: precios finales y ahorro. */
export function pricing(p: Proposal) {
  const monthly = Math.round((p.base_monthly * (100 - p.discount_pct)) / 100);
  const setup = Math.round((p.base_setup * (100 - p.setup_discount_pct)) / 100);
  const months = p.discount_pct ? (p.discount_months || 12) : 0; // ahorro calculado sobre el primer año si es permanente
  const saving = (p.base_monthly - monthly) * Math.min(months, 12) + (p.base_setup - setup);
  return { monthly, setup, first: monthly + setup, saving, permanent: !!p.discount_pct && !p.discount_months };
}

export const expired = (p: Proposal) => p.status !== "aceptada" && p.valid_until < today();
export const statusOf = (p: Proposal) => (expired(p) ? "vencida" : p.status);

export const proposals = {
  get: (id: number) => db.prepare("SELECT * FROM proposals WHERE id = ?").get(id) as Proposal | undefined,
  byToken: (t: string) => db.prepare("SELECT * FROM proposals WHERE token = ?").get(t) as Proposal | undefined,
  list: () => db.prepare("SELECT * FROM proposals ORDER BY id DESC LIMIT 500").all() as Proposal[],
  save(input: Record<string, any>, id?: number): Proposal {
    const st = site.get();
    const plan = st.plans.find((x) => x.name === input.plan);
    if (!plan) throw new Error("Elige un plan");
    const company = String(input.company ?? "").trim();
    if (company.length < 2) throw new Error("Escribe el nombre de la empresa");
    // Moneda: la elegida; si no viene, dólares para clientes fuera de Colombia
    const currency = input.currency === "USD" || input.currency === "COP" ? input.currency
      : clientCountry({ country: input.country, contact_phone: String(input.phone ?? "") }) === "CO" ? "COP" : "USD";
    const row = {
      tenant_id: input.tenant_id && tenants.get(String(input.tenant_id)) ? String(input.tenant_id) : null,
      company: company.slice(0, 120),
      contact_name: String(input.contact_name ?? "").trim().slice(0, 100),
      contact_role: String(input.contact_role ?? "").trim().slice(0, 80),
      phone: String(input.phone ?? "").replace(/[^\d+]/g, "").slice(0, 20),
      email: String(input.email ?? "").trim().slice(0, 150),
      city: String(input.city ?? "").trim().slice(0, 80),
      sector: String(input.sector ?? "").trim().slice(0, 80),
      country: ["CO", "VE", "EC", "MX", "OTRO"].includes(String(input.country ?? "").toUpperCase()) ? String(input.country).toUpperCase() : "",
      plan: plan.name,
      currency,
      base_monthly: Math.max(0, Math.round(Number(input.base_monthly ?? (currency === "USD" ? plan.price_usd : plan.price)) || 0)),
      base_setup: Math.max(0, Math.round(Number(input.base_setup ?? (currency === "USD" ? plan.setup_usd : plan.setup)) || 0)),
      discount_pct: pct(input.discount_pct),
      discount_months: Math.max(0, Math.min(36, Math.round(Number(input.discount_months) || 0))),
      setup_discount_pct: pct(input.setup_discount_pct),
      bonuses: String(input.bonuses ?? "").slice(0, 2000),
      intro: String(input.intro ?? "").slice(0, 3000),
      seller_id: input.seller_id ? Number(input.seller_id) || null : null,
      valid_until: /^\d{4}-\d{2}-\d{2}$/.test(String(input.valid_until ?? "")) ? String(input.valid_until) : addDays(today(), Math.max(1, Math.min(90, Number(input.valid_days) || 15))),
    };
    if (id) {
      const cur = proposals.get(id);
      if (!cur) throw new Error("La propuesta no existe");
      if (cur.status === "aceptada") throw new Error("La propuesta ya fue aceptada: crea una nueva para cambiarla");
      db.prepare(`UPDATE proposals SET ${Object.keys(row).map((k) => `${k} = @${k}`).join(", ")}, status = CASE WHEN status = 'rechazada' THEN 'enviada' ELSE status END WHERE id = @id`).run({ ...row, id });
      return proposals.get(id)!;
    }
    const r = db.prepare(`INSERT INTO proposals (token, ${Object.keys(row).join(", ")}) VALUES (@token, ${Object.keys(row).map((k) => "@" + k).join(", ")})`).run({ ...row, token: token() });
    return proposals.get(Number(r.lastInsertRowid))!;
  },
  remove: (id: number) => db.prepare("DELETE FROM proposals WHERE id = ?").run(id),
  markViewed: (p: Proposal) => {
    if (!p.viewed_at) db.prepare("UPDATE proposals SET viewed_at = datetime('now'), status = CASE WHEN status = 'enviada' THEN 'vista' ELSE status END WHERE id = ?").run(p.id);
  },
  setStatus: (id: number, status: string) => db.prepare("UPDATE proposals SET status = ? WHERE id = ? AND status != 'aceptada'").run(status, id),
};

/** Convierte la propuesta en cliente (o actualiza el existente) y genera su contrato. */
export function convert(p: Proposal, by: { name: string; doc: string }) {
  const pr = pricing(p);
  const found = findSector(p.sector);
  const fallback = { salud: "salud", social: "fundacion", negocio: "general" }[sectorGroup(p.sector)];
  const sectorRow: [string, string, string] | undefined = found ? [found.id, found.label, found.id] : p.sector ? [fallback, p.sector, fallback] : undefined;
  let tenantId = p.tenant_id;
  const tx = db.transaction(() => {
    if (!tenantId || !tenants.get(tenantId)) {
      tenantId = uniqueId(p.company);
      tenants.upsert({ id: tenantId, name: p.company, business_type: sectorRow?.[2] ?? "general" });
    }
    const b = billing.get(tenantId);
    billing.update(tenantId, {
      contact_name: p.contact_name || b.contact_name, contact_phone: p.phone || b.contact_phone, contact_email: p.email || b.contact_email,
      city: p.city || b.city, sector: sectorRow?.[1] ?? (p.sector || b.sector), plan: p.plan, currency: p.currency,
      ...(p.country ? { country: p.country } : {}),
      monthly_price: p.base_monthly, setup_fee: pr.setup,
      promo_price: p.discount_pct ? pr.monthly : null,
      promo_until: p.discount_pct ? (p.discount_months ? addDays(today(), p.discount_months * 30) : "2099-12-31") : null,
      ...(p.seller_id ? { seller_id: p.seller_id } : {}),
      ...(b.legal_name ? {} : { legal_name: p.company }),
      ...(by.doc && !b.nit ? { nit: by.doc } : {}),
      notes: [b.notes, `📄 Propuesta ${number(p)} aceptada el ${today()} por ${by.name}.`].filter(Boolean).join("\n"),
    } as any);
    const k = contracts.create(tenantId);
    db.prepare("UPDATE proposals SET status = 'aceptada', accepted_at = datetime('now'), accepted_name = ?, accepted_doc = ?, tenant_id = ?, contract_token = ? WHERE id = ?")
      .run(by.name, by.doc, tenantId, k.token, p.id);
    return k;
  });
  const k = tx();
  console.log(`[propuestas] ${number(p)} aceptada → cliente ${tenantId}`);
  return { tenant_id: tenantId!, contract_token: k.token, contract_url: `${config.publicUrl}/c/${k.token}` };
}

// ---------------- Página pública ----------------
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const fdate = (d: string) => new Date(d.slice(0, 10) + "T12:00:00Z").toLocaleDateString("es-CO", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

function page(p: Proposal): string {
  const st = site.get();
  const pr = pricing(p);
  const plan = st.plans.find((x) => x.name === p.plan);
  const country = clientCountry({ country: p.country, contact_phone: p.phone, currency: p.currency });
  const law = LAWS[country];
  const payText = paymentText(st, country);
  const payHtml = esc(payText).replace(/\*([^*\n]+)\*/g, "<b>$1</b>");
  const sec = findSector(p.sector);
  const group = sectorGroup(p.sector || p.company);
  const health = group === "salud", social = group === "social";
  const lab = sec?.id === "laboratorio" || /laborat/i.test(p.sector + " " + p.company);
  const who = health ? "paciente" : social ? "beneficiario o donante" : "cliente";
  const place = health ? (lab ? "laboratorio" : sec?.kind?.split(" ")[0] ?? "consultorio") : social ? "organización" : "negocio";
  const money = (n: number) => fmtMoney(n, p.currency);
  const state = statusOf(p);
  const first = (p.contact_name || "").split(" ")[0];
  const bonuses = p.bonuses.split("\n").map((x) => x.trim()).filter(Boolean);
  const waText = encodeURIComponent(`Hola 👋 Revisé la propuesta ${number(p)} para ${p.company} y quiero conversar.`);
  const pains = health
    ? [["⏰", "Pacientes que escriben de noche y en festivos", "y agendan con otro profesional si nadie les responde a tiempo."], ["🔁", "Las mismas preguntas todos los días", lab ? "“¿debo ir en ayunas?”, “¿cuánto vale?”, “¿ya están mis resultados?”." : "“¿cuánto vale la consulta?”, “¿tienen cita hoy?”, “¿atienden por EPS o prepagada?”."], ["📉", "Tu equipo atrapado en el celular", "en lugar de atender a los pacientes que están en consulta."]]
    : social
      ? [["⏰", "Personas que escriben y nadie alcanza a responder", "beneficiarios, voluntarios y donantes que se quedan sin respuesta."], ["🔁", "Las mismas preguntas todo el día", "requisitos, horarios, programas, cómo donar o ser voluntario."], ["📉", "Un equipo pequeño con mucho trabajo", "que pierde horas en el celular en lugar de servir a la comunidad."]]
      : [["⏰", "Clientes que escriben fuera de horario", "y compran a la competencia si nadie les contesta a tiempo."], ["🔁", "Las mismas preguntas todo el día", "precios, horarios, envíos, disponibilidad…"], ["📉", "Ventas que se enfrían", "porque la respuesta llegó horas después."]];
  const features = health
    ? [["💬", "Responde al instante 24/7", "Precios, horarios, sedes, especialidades y convenios, con el tono de tu marca."],
       lab ? ["🧪", "Indicaciones de preparación", "Ayuno, toma de muestras y requisitos de cada examen, sin errores."] : ["📋", "Indicaciones antes de la cita", "Qué traer, cómo prepararse, duración y recomendaciones de cada servicio."],
       ["📅", "Agenda citas y controles", "Toma los datos y le avisa a tu equipo en tiempo real."],
       lab ? ["📄", "Resultados y seguimiento", "Avisa cuando los resultados están listos y cómo consultarlos."] : ["🔔", "Recordatorios y seguimiento", "Confirma citas y reduce las inasistencias con mensajes oficiales."],
       ["👩‍⚕️", "Pasa a un humano cuando importa", "Urgencias, quejas o casos especiales llegan directo a tu equipo."], ["🔒", "Datos protegidos", `API oficial de Meta y tratamiento de datos según ${law.short}.`]]
    : social
      ? [["💬", "Responde al instante 24/7", "Programas, requisitos, horarios y ubicación, con calidez."], ["🙌", "Voluntarios y donantes", "Explica cómo donar o sumarse y registra a los interesados."], ["📝", "Inscripciones y citas", "Toma los datos de beneficiarios y le avisa a tu equipo."], ["📣", "Campañas y convocatorias", "Mensajes oficiales para eventos, jornadas y rendición de cuentas."], ["🙋", "Pasa a una persona cuando importa", "Casos sensibles o urgentes llegan directo a tu equipo."], ["🔒", "Datos protegidos", `API oficial de Meta y tratamiento de datos según ${law.short}.`]]
      : [["💬", "Responde al instante 24/7", "Precios, catálogo, horarios y envíos, con el tono de tu marca."], ["🛒", "Convierte conversaciones en ventas", "Recomienda productos y lleva al cliente hasta el pedido."], ["📅", "Agenda citas y reservas", "Toma los datos y le avisa a tu equipo en tiempo real."], ["🔁", "Seguimiento y recordatorios", "Mensajes oficiales para recuperar clientes y confirmar citas."], ["🙋", "Pasa a un humano cuando importa", "Quejas, pedidos grandes o casos especiales llegan a tu equipo."], ["🔒", "Sin riesgo de bloqueos", "API oficial de WhatsApp (Meta), no herramientas piratas."]];
  const other = st.plans.filter((x) => x.name !== p.plan);
  const priceOf = (x: (typeof st.plans)[number]) => (p.currency === "USD" ? x.price_usd : x.price);

  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Propuesta ${esc(number(p))} · ${esc(p.company)}</title>
<meta property="og:title" content="Propuesta para ${esc(p.company)}"><meta property="og:description" content="Asistente de WhatsApp con inteligencia artificial · ${esc(st.agency_name)}"><meta property="og:image" content="${esc(config.publicUrl)}/assets/og-image.jpg">
<link rel="icon" href="/assets/favicon-32.png"><link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap" rel="stylesheet">
<style>
:root{--night:#04110d;--night2:#0b231b;--wa:#25d366;--mint:#5ff0a3;--brand:#0e9f6e;--ink:#0f1d18;--muted:#5f716b;--line:#e3ebe7;--soft:#f3f7f5;--gold:#f5c76b}
*{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact}
body{margin:0;font:16px/1.55 "Plus Jakarta Sans",system-ui,sans-serif;color:var(--ink);background:#e9efec}
.doc{max-width:880px;margin:0 auto;background:#fff;box-shadow:0 30px 80px -40px rgba(0,0,0,.4)}
section{padding:56px 56px}
@media (max-width:640px){section{padding:36px 22px}}
h2{font-size:1.75rem;letter-spacing:-.03em;margin:0 0 .4rem}.kicker{font-size:.75rem;font-weight:800;letter-spacing:.18em;text-transform:uppercase;color:var(--brand);margin:0 0 .5rem}
.lead{color:var(--muted);margin:0 0 1.6rem;max-width:640px}
/* Portada */
.cover{background:radial-gradient(800px 480px at 90% -10%,rgba(37,211,102,.38),transparent 60%),radial-gradient(600px 400px at -10% 110%,rgba(0,194,255,.22),transparent 60%),var(--night);color:#fff;min-height:620px;display:flex;flex-direction:column;justify-content:space-between}
.brand{display:flex;align-items:center;gap:10px;font-weight:800;font-size:1.15rem}.brand img{width:40px}.brand b{color:var(--mint)}
.cover h1{font-size:clamp(2.2rem,6vw,3.6rem);line-height:1.04;letter-spacing:-.04em;margin:.6rem 0 1rem}
.cover h1 span{background:linear-gradient(90deg,var(--mint),#7cf3ff);-webkit-background-clip:text;background-clip:text;color:transparent}
.cover .for{font-size:1.05rem;color:rgba(255,255,255,.75)}.cover .for b{color:#fff;font-size:1.35rem;display:block;margin-top:.2rem}
.meta{display:flex;flex-wrap:wrap;gap:10px;margin-top:1.6rem}.meta span{border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.07);border-radius:999px;padding:.35rem .85rem;font-size:.82rem;font-weight:600}
.badge{display:inline-block;background:var(--gold);color:#3a2800;font-weight:800;border-radius:999px;padding:.35rem .9rem;font-size:.85rem}
/* Carta */
.letter p{margin:0 0 1rem;font-size:1.04rem}.sign{margin-top:1.4rem;font-weight:700}.sign small{display:block;color:var(--muted);font-weight:500}
/* Tarjetas */
.grid3{display:grid;grid-template-columns:repeat(3,1fr);gap:14px}.grid2{display:grid;grid-template-columns:repeat(2,1fr);gap:14px}
@media (max-width:640px){.grid3,.grid2{grid-template-columns:1fr}}
.pain{background:#fff6f4;border:1px solid #f9dcd6;border-radius:20px;padding:20px}.pain i{font-style:normal;font-size:1.6rem}.pain b{display:block;margin:.5rem 0 .2rem}.pain span{color:var(--muted);font-size:.92rem}
.feat{border:1px solid var(--line);border-radius:20px;padding:20px;background:linear-gradient(180deg,#fff,#f8fbf9)}.feat i{font-style:normal;width:46px;height:46px;border-radius:14px;display:grid;place-items:center;font-size:1.4rem;background:#e3f7ee}.feat b{display:block;margin:.7rem 0 .2rem}.feat span{color:var(--muted);font-size:.92rem}
.dark{background:var(--night);color:#fff}.dark .lead{color:rgba(255,255,255,.7)}.dark .kicker{color:var(--mint)}
.steps{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;counter-reset:s}@media (max-width:640px){.steps{grid-template-columns:1fr 1fr}}
.steps div{background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.12);border-radius:18px;padding:18px}.steps div::before{counter-increment:s;content:counter(s);display:grid;place-items:center;width:34px;height:34px;border-radius:50%;background:var(--wa);color:#04210f;font-weight:800;margin-bottom:.6rem}
.steps b{display:block}.steps span{font-size:.88rem;color:rgba(255,255,255,.7)}
/* Plan */
.plan{border-radius:26px;padding:3px;background:linear-gradient(135deg,var(--wa),#00c2ff,var(--gold))}
.plan .in{background:#fff;border-radius:23px;padding:30px}
.plan .top{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;flex-wrap:wrap}
.plan h3{font-size:1.6rem;margin:0;letter-spacing:-.02em}.plan .tag{color:var(--muted)}
.price{text-align:right}.price s{color:var(--muted);font-size:1rem}.price b{display:block;font-size:2.4rem;letter-spacing:-.04em;line-height:1.1}.price small{color:var(--muted)}
.off{display:inline-block;background:#e11d48;color:#fff;font-weight:800;border-radius:999px;padding:.25rem .7rem;font-size:.85rem;margin-bottom:.3rem}
.plan ul{columns:2;gap:24px;padding:0;margin:1.4rem 0 0;list-style:none}@media (max-width:640px){.plan ul{columns:1}}
.plan li{padding:.3rem 0 .3rem 1.6rem;position:relative;break-inside:avoid}.plan li::before{content:"✓";position:absolute;left:0;color:var(--brand);font-weight:800}
table{width:100%;border-collapse:collapse;margin-top:1.4rem}td{padding:.75rem 0;border-bottom:1px solid var(--line)}td:last-child{text-align:right;font-weight:700}
tr.total td{border:0;font-size:1.2rem;font-weight:800;padding-top:1rem}tr.save td{color:var(--brand)}
.bonus{display:flex;gap:12px;align-items:flex-start;background:#fff9e8;border:1px solid #f6e3a8;border-radius:16px;padding:14px 16px;margin-top:10px}.bonus i{font-style:normal;font-size:1.3rem}
.pay{margin-top:1.4rem;border-radius:22px;overflow:hidden;border:1px solid #cfe0ff;background:#fff;box-shadow:0 18px 40px -30px rgba(20,60,140,.45)}
.pay .ph{display:flex;align-items:center;gap:12px;padding:16px 18px;background:linear-gradient(135deg,#0b2a5b,#123f86);color:#fff}.pay .ph>span{width:42px;height:42px;border-radius:12px;background:rgba(255,255,255,.14);display:grid;place-items:center;font-size:1.3rem}
.pay .ph b{display:block;font-size:1.05rem}.pay .ph small{opacity:.8;font-size:.8rem}.pay .ph em{font-style:normal;margin-left:auto;font-size:1.8rem}
.pay .pb2{padding:14px 18px;display:grid;gap:8px}.pay .pb2 div{background:#f4f8ff;border:1px solid #e2ecff;border-radius:12px;padding:.6rem .8rem;font-size:.95rem}
.pay .pf{padding:0 18px 16px;font-size:.85rem;color:var(--muted)}
.others{display:flex;gap:10px;flex-wrap:wrap;margin-top:1rem}.others span{border:1px solid var(--line);border-radius:14px;padding:.5rem .8rem;font-size:.88rem;color:var(--muted)}
.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:1.3rem}@media (max-width:640px){.stats{grid-template-columns:1fr}}
.stats div{background:linear-gradient(135deg,#e9fbf2,#e6f7ff);border-radius:16px;padding:14px 16px}.stats b{display:block;font-size:1.45rem;letter-spacing:-.03em}.stats span{font-size:.82rem;color:var(--muted)}
.terms{display:grid;grid-template-columns:1fr 1fr;gap:16px}@media (max-width:640px){.terms{grid-template-columns:1fr}}
.terms .box{border:1px solid var(--line);border-radius:20px;padding:22px;background:#fff}.terms h3{margin:0 0 .8rem;font-size:1.1rem;display:flex;gap:.5rem;align-items:center}
.terms ul{margin:0;padding:0;list-style:none}.terms li{padding:.55rem 0 .55rem 1.7rem;position:relative;border-bottom:1px dashed var(--line);font-size:.92rem}.terms li:last-child{border:0}
.terms li::before{content:"•";position:absolute;left:.5rem;color:var(--brand);font-weight:800;font-size:1.2rem;line-height:1.2}.terms li b{color:var(--ink)}
.priv{display:grid;grid-template-columns:repeat(3,1fr);gap:14px}@media (max-width:640px){.priv{grid-template-columns:1fr}}
.priv .box{border:1px solid var(--line);border-radius:20px;padding:20px;background:#fff}.priv h3{margin:0 0 .6rem;font-size:1.02rem}.priv p,.priv li{font-size:.9rem;color:#33443e}
.priv ul{margin:0;padding-left:1.1rem}.priv li{margin:.35rem 0}
.clin{margin-top:16px;border-radius:22px;padding:24px;background:linear-gradient(135deg,#0b231b,#04110d);color:#fff}.clin h3{margin:0 0 .5rem;font-size:1.15rem}.clin p{color:rgba(255,255,255,.8);margin:.3rem 0 .8rem;font-size:.93rem}
.clin ul{margin:0;padding:0;list-style:none;display:grid;grid-template-columns:1fr 1fr;gap:8px}@media (max-width:640px){.clin ul{grid-template-columns:1fr}}
.clin li{background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.12);border-radius:12px;padding:10px 12px;font-size:.88rem}
.lawtag{display:inline-block;background:#e3f7ee;color:#065f46;border-radius:999px;padding:.3rem .8rem;font-size:.8rem;font-weight:700;margin:.2rem .3rem .2rem 0}
.trust{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}@media (max-width:640px){.trust{grid-template-columns:1fr 1fr}}
.trust div{text-align:center;border:1px solid var(--line);border-radius:18px;padding:16px 10px}.trust i{font-style:normal;font-size:1.6rem}.trust b{display:block;font-size:.92rem;margin-top:.3rem}.trust span{font-size:.8rem;color:var(--muted)}
/* Aceptación */
.accept{background:linear-gradient(135deg,#e9fbf2,#e6f7ff);border-radius:26px;padding:28px}
.accept input{width:100%;font:inherit;border:1.5px solid var(--line);border-radius:14px;padding:.85rem 1rem;background:#fff;margin-top:.4rem}
.accept label{font-weight:700;font-size:.85rem;display:block;margin-top:.9rem}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:.5rem;border:0;border-radius:16px;padding:1rem 1.4rem;font:inherit;font-weight:800;cursor:pointer;text-decoration:none}
.btn.main{background:var(--brand);color:#fff;width:100%;margin-top:1.2rem;font-size:1.05rem}.btn.wa{background:var(--wa);color:#04210f}.btn.ghost{background:#fff;color:var(--ink);border:1.5px solid var(--line)}
.ok{background:#e3f7ee;border:1.5px solid var(--brand);border-radius:20px;padding:22px;text-align:center}
.err{color:#c0262d;font-weight:700;margin-top:.6rem;min-height:1.2em}
.bar{position:sticky;bottom:0;z-index:5;display:flex;gap:10px;justify-content:center;padding:12px;background:rgba(255,255,255,.92);backdrop-filter:blur(10px);border-top:1px solid var(--line)}
.bar .mo{display:none}
@media (max-width:640px){.bar{gap:8px;padding:10px 10px calc(10px + env(safe-area-inset-bottom))}.bar .btn{padding:.75rem .7rem;font-size:.86rem;flex:1;white-space:nowrap}.bar .lg{display:none}.bar .mo{display:inline}}
.print-only{display:none}
footer{padding:26px 56px;color:var(--muted);font-size:.82rem;display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;border-top:1px solid var(--line)}
/* PDF */
@page{size:A4;margin:0}
@media print{.clin,.priv .box,.terms .box,.plan{break-inside:avoid}.print-only{display:block}body{background:#fff}.doc{box-shadow:none;max-width:none}.bar,.no-print{display:none!important}section{break-inside:avoid;padding:40px 48px}.cover{min-height:297mm;break-after:page}.pb{break-before:page}}
</style></head><body><div class="doc">

<section class="cover">
  <div class="brand"><img src="/assets/logo-icon-256.webp" alt=""><span>${esc(st.agency_name)}</span></div>
  <div>
    ${p.discount_pct || p.setup_discount_pct ? `<span class="badge">🎁 Condiciones especiales${p.discount_pct ? ` · ${p.discount_pct}% de descuento` : ""}</span>` : ""}
    <h1>Tu asistente de WhatsApp con <span>inteligencia artificial</span>, atendiendo 24/7</h1>
    <div class="for">Propuesta comercial preparada para<b>${esc(p.company)}</b></div>
    <div class="meta"><span>📄 ${esc(number(p))}</span><span>📅 ${esc(fdate(p.created_at))}</span><span>⏳ Válida hasta el ${esc(fdate(p.valid_until))}</span><span>${FLAG[country]} ${esc(law.country)}${p.city ? ` · ${esc(p.city)}` : ""}</span></div>
  </div>
  <div style="color:rgba(255,255,255,.55);font-size:.85rem">Bioagente · API oficial de WhatsApp Business (Meta)</div>
</section>

<section class="letter">
  <p class="kicker">Una propuesta pensada para ti</p>
  <p>${first ? `Hola ${esc(first)},` : "Hola,"}</p>
  ${(p.intro || `Gracias por el espacio para conocer ${p.company}. Preparamos esta propuesta para que tu equipo deje de perder tiempo respondiendo las mismas preguntas y ningún ${who} se quede sin respuesta, a cualquier hora.`).split("\n").filter(Boolean).map((x) => `<p>${esc(x)}</p>`).join("")}
  <div class="sign">${esc(st.agency_name)}<small>${esc([st.agency_whatsapp && "WhatsApp +" + st.agency_whatsapp, st.agency_email].filter(Boolean).join(" · "))}</small></div>
</section>

<section style="background:var(--soft)">
  <p class="kicker">El reto</p><h2>Cada mensaje sin responder es ${health ? "un paciente" : social ? "una persona" : "una venta"} que se va</h2>
  <p class="lead">${social ? "Quien escribe y no recibe respuesta pierde la confianza." : `El 80% de los ${health ? "pacientes" : "clientes"} elige al primero que le responde.`} Hoy eso depende de que alguien esté pendiente del celular.</p>
  <div class="grid3">${pains.map(([i, b, s]) => `<div class="pain"><i>${i}</i><b>${b}</b><span>${s}</span></div>`).join("")}</div>
</section>

<section class="pb">
  <p class="kicker">La solución</p><h2>Un asistente que conoce tu ${esc(place)} y responde como tú</h2>
  <p class="lead">Entrenado con tu información: servicios, precios, horarios, preguntas frecuentes y políticas. Funciona sobre tu mismo número de WhatsApp.</p>
  <div class="grid3">${features.map(([i, b, s]) => `<div class="feat"><i>${i}</i><b>${b}</b><span>${s}</span></div>`).join("")}</div>
</section>

<section class="dark">
  <p class="kicker">Implementación</p><h2>En marcha en pocos días, sin complicaciones</h2>
  <p class="lead">Sigues usando WhatsApp Business en tu celular. Cuando respondes tú, el asistente te cede la conversación.</p>
  <div class="steps"><div><b>Formulario</b><span>Nos cuentas de tu negocio en 10 minutos.</span></div><div><b>Conexión</b><span>Conectas tu número con un enlace, en 3 minutos.</span></div><div><b>Entrenamiento</b><span>Configuramos y probamos las respuestas contigo.</span></div><div><b>En vivo</b><span>Tu asistente atiende 24/7 y tú ves todo desde la app.</span></div></div>
</section>

<section class="pb">
  <p class="kicker">Tu inversión</p><h2>El plan recomendado para ${esc(p.company)}</h2>
  <div class="plan"><div class="in">
    <div class="top"><div><h3>Plan ${esc(p.plan)}</h3><div class="tag">${esc(plan?.tagline ?? "")}${plan?.conversations ? ` · hasta ${plan.conversations.toLocaleString("es-CO")} conversaciones al mes` : ""}</div></div>
      <div class="price">${p.discount_pct ? `<span class="off">-${p.discount_pct}%</span><br><s>${esc(money(p.base_monthly))}</s>` : ""}<b>${esc(money(pr.monthly))}</b><small>al mes${p.discount_pct ? (p.discount_months ? ` · primeros ${p.discount_months} meses` : " · precio especial permanente") : ""}</small></div></div>
    <div class="stats">
      <div><b>${plan?.conversations ? plan.conversations.toLocaleString("es-CO") : "Ilimitadas"}</b><span>conversaciones al mes (personas distintas que te escriben)</span></div>
      <div><b>24/7</b><span>atención automática, incluidos noches y festivos</span></div>
      <div><b>1</b><span>número de WhatsApp conectado (el tuyo, sin cambiarlo)</span></div>
    </div>
    ${plan?.features?.length ? `<ul>${plan.features.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>` : ""}
  </div></div>
  <table>
    <tr><td>Mensualidad${p.discount_pct ? (p.discount_months ? ` (primeros ${p.discount_months} meses)` : "") : ""}</td><td>${esc(money(pr.monthly))}</td></tr>
    ${p.discount_pct && p.discount_months ? `<tr><td>Mensualidad desde el mes ${p.discount_months + 1}</td><td>${esc(money(p.base_monthly))}</td></tr>` : ""}
    <tr><td>Configuración e implementación (pago único)${p.setup_discount_pct ? ` <span class="off" style="margin-left:.4rem">-${p.setup_discount_pct}%</span>` : ""}</td><td>${p.setup_discount_pct ? `<s style="color:var(--muted);font-weight:500">${esc(money(p.base_setup))}</s> ` : ""}${pr.setup ? esc(money(pr.setup)) : "Incluida"}</td></tr>
    ${pr.saving > 0 ? `<tr class="save"><td>🎉 Tu ahorro${pr.permanent ? " el primer año" : ""}</td><td>${esc(money(pr.saving))}</td></tr>` : ""}
    <tr class="total"><td>Primer pago para iniciar</td><td>${esc(money(pr.first))}</td></tr>
  </table>
  ${bonuses.length ? `<p class="kicker" style="margin-top:2rem">Bonos incluidos</p>${bonuses.map((b) => `<div class="bonus"><i>🎁</i><div>${esc(b)}</div></div>`).join("")}` : ""}
  ${other.length ? `<div class="others no-print">${other.map((x) => `<span>Plan ${esc(x.name)}: ${esc(money(priceOf(x)))}/mes</span>`).join("")}</div>` : ""}
  <p style="color:var(--muted);font-size:.82rem;margin-top:1rem">${FLAG[country]} Propuesta para ${esc(law.country)} · valores ${p.currency === "USD" ? "en dólares estadounidenses (USD)" : "en pesos colombianos (COP)"}. No incluyen las tarifas de Meta, que se explican en las condiciones.</p>
  ${payText ? `<div class="pay"><div class="ph"><span>💳</span><div><b>Cómo pagar desde ${esc(law.country)}</b><small>${p.currency === "USD" ? "Pagos en dólares (USD)" : "Pagos en pesos colombianos (COP)"}</small></div><em>${FLAG[country]}</em></div>
    <div class="pb2">${payHtml.split("\n").map((l) => `<div>${l}</div>`).join("")}</div>
    <div class="pf">🧾 Envía el comprobante por WhatsApp y activamos tu servicio el mismo día.</div></div>` : ""}
</section>

<section class="pb">
  <p class="kicker">Condiciones claras</p><h2>Todo lo que incluye y cómo funciona</h2>
  <p class="lead">Sin letra pequeña: así funciona el servicio y así cobra WhatsApp (Meta) por sus mensajes.</p>
  <div class="terms">
    <div class="box"><h3>🤖 Del servicio</h3><ul>
      <li><b>Conversaciones incluidas:</b> ${plan?.conversations ? `hasta ${plan.conversations.toLocaleString("es-CO")} al mes` : "sin límite"}. Una conversación es <b>cada persona distinta que escribe en el mes</b>, sin importar cuántos mensajes envíe.</li>
      <li><b>Si tu negocio crece</b> y superas las conversaciones del plan, te avisamos con anticipación para ajustar al plan siguiente. Nunca subimos el valor sin tu autorización.</li>
      <li><b>Pago mensual anticipado</b> por periodos de 30 días. La configuración es un pago único al iniciar.</li>
      <li><b>Días de gracia:</b> si un pago se retrasa, el asistente sigue funcionando 3 días; después se pausa y se reactiva al pagar.</li>
      <li><b>Incluye:</b> configuración, entrenamiento con la información de tu ${esc(place)}, ajustes durante el servicio y acceso a la app donde ves todas las conversaciones.</li>
      <li><b>Tu número sigue siendo tuyo:</b> lo sigues usando en WhatsApp Business en tu celular y, si respondes tú, el asistente te cede esa conversación.</li>
    </ul></div>
    <div class="box"><h3>💬 De WhatsApp (Meta)</h3><ul>
      <li><b>Responder es casi gratis:</b> cuando un ${esc(who)} te escribe, se abre una ventana de 24 horas. Meta regala <b>1.000 respuestas al mes por número</b>; desde la 1.001 cobra una tarifa muy baja por mensaje, según la tarifa de ${esc(law.country)}.</li>
      <li><b>Chats que llegan de tus anuncios</b> de Facebook o Instagram (botón de WhatsApp): todos los mensajes son <b>gratis durante 72 horas</b>.</li>
      <li><b>Mensajes que inicias tú</b> fuera de las 24 horas (recordatorios, promociones, avisos) deben ser plantillas aprobadas por Meta y tienen una tarifa por mensaje según el país y el tipo.</li>
      <li><b>Las tarifas de Meta las pagas directamente a Meta</b> con tu tarjeta en tu cuenta; no pasan por nosotros y solo aplican si se usan.</li>
      <li><b>API oficial:</b> el servicio usa la plataforma oficial de WhatsApp Business. Para cuidar tu número se deben respetar las políticas de Meta: no enviar spam y contar con la autorización de quien recibe mensajes promocionales.</li>
    </ul></div>
  </div>
  <p style="color:var(--muted);font-size:.78rem;margin-top:1rem">Las tarifas y reglas de Meta pueden cambiar; aplican las publicadas por Meta en su página oficial de precios de WhatsApp Business.</p>
</section>

<section class="pb">
  <p class="kicker">Privacidad y cumplimiento</p><h2>Tus datos y los de tus ${health ? "pacientes" : social ? "beneficiarios" : "clientes"}, protegidos</h2>
  <p class="lead">Tratamos la información conforme a la normativa de protección de datos de ${esc(law.country)} y a las condiciones de la API oficial de WhatsApp (Meta).</p>
  <div><span class="lawtag">⚖️ ${esc(law.laws)}</span><span class="lawtag">🏛️ ${esc(law.authority)}</span></div>
  <div class="priv" style="margin-top:14px">
    <div class="box"><h3>🤝 Roles claros</h3><ul>
      <li><b>Tu ${esc(place)}</b> es el <b>Responsable</b> de los datos de quienes te escriben.</li>
      <li><b>Nosotros</b> somos <b>Encargados</b>: los usamos solo para prestar el servicio y según tus instrucciones.</li>
      <li>No vendemos, cedemos ni usamos tus datos para fines propios.</li>
      <li>Al terminar el servicio, los eliminamos o te los entregamos si lo pides.</li></ul></div>
    <div class="box"><h3>🔐 Así protege Meta los mensajes</h3><ul>${META_DATA.map((x) => `<li>${x}</li>`).join("")}</ul></div>
    <div class="box"><h3>✅ Autorización y derechos</h3><ul>
      <li>El asistente <b>pide autorización</b> antes de solicitar datos personales y comparte tu política de tratamiento de datos.</li>
      <li>Solo pide los datos estrictamente necesarios.</li>
      <li>Las personas pueden <b>conocer, actualizar, rectificar y suprimir</b> sus datos y revocar la autorización.</li>
      <li>Escribiendo <b>BAJA</b> dejan de recibir mensajes promocionales.</li></ul></div>
  </div>
  ${health ? `<div class="clin"><h3>🩺 Confidencialidad de la información clínica</h3>
    <p>${esc(law.health)}. ${esc(law.clinical)}.</p>
    <ul><li>🚫 No diagnostica ni interpreta resultados.</li><li>🔒 No pide ni divulga diagnósticos, resultados, historia clínica ni tratamientos por WhatsApp.</li>
      <li>🙊 No confirma a terceros si alguien es paciente.</li><li>🚑 Emergencias: remite de inmediato a la línea ${esc(law.emergency)} y avisa a tu equipo.</li>
      <li>📄 Para resultados, solo informa si están listos y el canal oficial para consultarlos.</li><li>🛡️ Ninguna información clínica se comercializa ni se usa para fines distintos a la atención.</li></ul></div>` : ""}
  <p style="color:var(--muted);font-size:.78rem;margin-top:1rem">Intervienen proveedores tecnológicos (Meta, el proveedor de conexión, proveedores de inteligencia artificial y de alojamiento en la nube), algunos fuera de ${esc(law.country)}, con las garantías que exige la ley. Cada negocio debe tener publicada su propia política de tratamiento de datos. Esta información es de referencia y no reemplaza la asesoría legal.</p>
</section>

<section style="background:var(--soft)">
  <p class="kicker">Por qué confiar</p><h2>Tecnología oficial, acompañamiento real</h2>
  <div class="trust"><div><i>✅</i><b>API oficial de Meta</b><span>Sin herramientas piratas ni bloqueos</span></div><div><i>📱</i><b>Tu mismo número</b><span>Sigues usando tu celular</span></div><div><i>🔒</i><b>Datos protegidos</b><span>${esc(law.short)}</span></div><div><i>🤝</i><b>Soporte cercano</b><span>Ajustes y mejoras continuas</span></div></div>
</section>

<section id="aceptar">
  <p class="kicker">Siguiente paso</p><h2>${state === "aceptada" ? "¡Propuesta aceptada!" : "¿Empezamos?"}</h2>
  ${state === "aceptada"
    ? `<div class="ok"><b style="font-size:1.2rem">✓ Aceptada por ${esc(p.accepted_name)} el ${esc(fdate(p.accepted_at ?? today()))}</b><p style="margin:.5rem 0 1rem;color:var(--muted)">El contrato está listo para tu firma electrónica.</p>${p.contract_token ? `<a class="btn main" style="width:auto" href="/c/${esc(p.contract_token)}">Ver y firmar el contrato →</a>` : ""}</div>`
    : state === "vencida"
      ? `<div class="ok" style="background:#fff3dc;border-color:#f5c76b"><b>Esta propuesta venció el ${esc(fdate(p.valid_until))}.</b><p style="margin:.4rem 0 0;color:var(--muted)">Escríbenos y la actualizamos para ti.</p></div>`
      : `<div class="accept no-print"><p style="margin:0">Al aceptar, generamos tu contrato para firma electrónica y empezamos la implementación.</p>
        <form id="acc"><label>Nombre de quien acepta</label><input name="name" required minlength="3" value="${esc(p.contact_name)}" autocomplete="name">
        <label>${esc(DOC_LABEL[country])}</label><input name="doc" required minlength="5" inputmode="numeric">
        <label style="display:flex;gap:.6rem;align-items:flex-start;font-weight:500"><input type="checkbox" name="ok" required style="width:20px;height:20px;margin:0">Acepto las condiciones de esta propuesta y autorizo el tratamiento de mis datos.</label>
        <button class="btn main" type="submit">✅ Aceptar propuesta y generar contrato</button><div class="err" id="err"></div></form></div>
        <div class="print-only accept"><p style="margin:0 0 .6rem;font-size:1.05rem"><b>Acepta esta propuesta en línea</b> y recibe tu contrato para firma electrónica:</p>
          <p style="margin:0;font-weight:700;color:var(--brand);word-break:break-all">${esc(config.publicUrl)}/p/${esc(p.token)}</p>
          ${st.agency_whatsapp ? `<p style="margin:.6rem 0 0">O escríbenos por WhatsApp: <b>+${esc(st.agency_whatsapp)}</b></p>` : ""}</div>`}
</section>

<footer><span>${esc(st.agency_legal_name || st.agency_name)}${st.agency_nit ? ` · NIT ${esc(st.agency_nit)}` : ""}</span><span>${esc(number(p))} · Válida hasta el ${esc(fdate(p.valid_until))}</span></footer>
</div>
<div class="bar no-print">
  <button class="btn ghost" onclick="print()">⬇️ PDF</button>
  ${st.agency_whatsapp ? `<a class="btn wa" href="https://wa.me/${esc(st.agency_whatsapp)}?text=${waText}" target="_blank" rel="noopener">💬 <span class="lg">Hablar con un asesor</span><span class="mo">Asesor</span></a>` : ""}
  ${state === "enviada" || state === "vista" ? `<a class="btn main" style="width:auto;margin:0" href="#aceptar">Aceptar</a>` : ""}
</div>
<script>
const f = document.getElementById("acc");
if (f) f.onsubmit = async (e) => {
  e.preventDefault(); const b = f.querySelector("button"); b.disabled = true; b.textContent = "Generando contrato…";
  try {
    const r = await fetch(location.pathname + "/aceptar", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: f.name.value, doc: f.doc.value }) });
    const j = await r.json(); if (!r.ok) throw new Error(j.error || "No se pudo aceptar");
    location.href = j.contract_url;
  } catch (err) { document.getElementById("err").textContent = err.message; b.disabled = false; b.textContent = "✅ Aceptar propuesta y generar contrato"; }
};
if (new URLSearchParams(location.search).has("pdf")) addEventListener("load", () => setTimeout(print, 600));
</script></body></html>`;
}

const ipOf = (req: Request) => req.header("x-forwarded-for")?.split(",")[0].trim() || req.socket.remoteAddress || "?";
const hits = new Map<string, number[]>();

export const proposalPublic = express.Router();
proposalPublic.get("/p/:token", (req, res) => {
  const p = proposals.byToken(String(req.params.token));
  if (!p) return res.status(404).type("html").send("<h1 style='font-family:system-ui;text-align:center;margin-top:20vh'>Propuesta no encontrada</h1>");
  if (!req.query.vista) proposals.markViewed(p); // ?vista=1: vista previa de la agencia, no cuenta como abierta
  res.type("html").send(page(proposals.byToken(p.token)!));
});
proposalPublic.post("/p/:token/aceptar", express.json({ limit: "8kb" }), (req, res) => {
  const now = Date.now(), list = (hits.get(ipOf(req)) ?? []).filter((t) => now - t < 3_600_000);
  if (list.length >= 10) return res.status(429).json({ error: "Demasiados intentos. Escríbenos por WhatsApp." });
  hits.set(ipOf(req), [...list, now]);
  const p = proposals.byToken(String(req.params.token));
  if (!p) return res.status(404).json({ error: "Propuesta no encontrada" });
  if (p.status === "aceptada") return res.json({ contract_url: `${config.publicUrl}/c/${p.contract_token}` });
  if (expired(p)) return res.status(410).json({ error: "La propuesta venció. Escríbenos y la actualizamos." });
  const name = String(req.body?.name ?? "").trim().slice(0, 120), doc = String(req.body?.doc ?? "").replace(/[^\dA-Za-z.-]/g, "").slice(0, 30);
  if (name.length < 3 || doc.length < 5) return res.status(400).json({ error: "Escribe tu nombre y tu cédula o NIT" });
  try {
    const r = convert(p, { name, doc });
    webLeads.create({ name: p.contact_name || name, phone: p.phone, company: p.company, sector: p.sector, message: `✅ Aceptó la propuesta ${number(p)} (plan ${p.plan}). Cliente creado: ${r.tenant_id}`, ref_code: p.seller_id ? sellers.get(p.seller_id)?.code ?? "" : "" });
    res.json({ contract_url: r.contract_url });
  } catch (e) {
    console.error("[propuestas] error al aceptar:", (e as Error).message);
    res.status(500).json({ error: "No pudimos generar el contrato. Escríbenos por WhatsApp." });
  }
});

// ---------------- Administrador (/api/agency) ----------------
export const proposalAdmin = express.Router();
const view = (p: Proposal) => ({ ...p, number: number(p), state: statusOf(p), pricing: pricing(p), url: `${config.publicUrl}/p/${p.token}` });
proposalAdmin.get("/proposals", (_req, res) => res.json(proposals.list().map(view)));
proposalAdmin.post("/proposals", (req, res) => {
  try { res.json(view(proposals.save(req.body ?? {}))); } catch (e) { res.status(400).json({ error: (e as Error).message }); }
});
proposalAdmin.put("/proposals/:id", (req, res) => {
  try { res.json(view(proposals.save(req.body ?? {}, Number(req.params.id)))); } catch (e) { res.status(400).json({ error: (e as Error).message }); }
});
proposalAdmin.post("/proposals/:id/status", (req, res) => {
  if (!["enviada", "rechazada"].includes(req.body?.status)) return res.status(400).json({ error: "Estado inválido" });
  proposals.setStatus(Number(req.params.id), req.body.status);
  res.json({ ok: true });
});
/** La agencia cierra la propuesta (aceptación verbal o por WhatsApp): crea el cliente y el contrato. */
proposalAdmin.post("/proposals/:id/convert", (req, res) => {
  const p = proposals.get(Number(req.params.id));
  if (!p) return res.status(404).json({ error: "No existe" });
  if (p.status === "aceptada") return res.json({ tenant_id: p.tenant_id, contract_token: p.contract_token, contract_url: `${config.publicUrl}/c/${p.contract_token}` });
  try { res.json(convert(p, { name: p.contact_name || p.company, doc: "" })); } catch (e) { res.status(400).json({ error: (e as Error).message }); }
});
proposalAdmin.delete("/proposals/:id", (req, res) => {
  proposals.remove(Number(req.params.id));
  res.json({ ok: true });
});
