import express, { type Request } from "express";
import { billing, contracts, fmtMoney, payments, site, webLeads } from "./agency.js";
import { config } from "./config.js";
import { tenants } from "./db.js";
import { demoReply } from "./demo.js";
import { sellers } from "./sellers.js";
import { completeSignup, invites, signupEnabled } from "./signup.js";
import { capiEnabled, capiInputFrom, sendCapiEvent } from "./capi.js";
import { publicSectors, SECTORS } from "./sectors.js";

export const publicRoutes = express.Router();

// CORS: permite que la landing publicada en otro dominio (p. ej. Vercel) use esta API pública
const ALLOWED = (process.env.CORS_ORIGINS ?? "*").split(",").map((s) => s.trim()).filter(Boolean);
publicRoutes.use("/api/public", (req, res, next) => {
  const origin = req.header("origin");
  if (origin && (ALLOWED.includes("*") || ALLOWED.includes(origin))) {
    res.setHeader("Access-Control-Allow-Origin", ALLOWED.includes("*") ? "*" : origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  }
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});
const json = express.json({ limit: "32kb" });

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const ip = (req: Request) => (req.header("x-forwarded-for")?.split(",")[0].trim() || req.socket.remoteAddress || "?");

/** Límite simple por IP en memoria (suficiente para un solo servidor). */
function limiter(max: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  return (key: string) => {
    const now = Date.now();
    const arr = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
    if (arr.length >= max) return false;
    arr.push(now);
    hits.set(key, arr);
    return true;
  };
}
const demoLimit = limiter(25, 60 * 60 * 1000);
const leadLimit = limiter(5, 60 * 60 * 1000);
let demoDay = "", demoCount = 0;
const DEMO_DAILY = Number(process.env.DEMO_DAILY_LIMIT ?? 600);

// ---------------- API pública de la landing ----------------
publicRoutes.get("/api/public/site", (_req, res) => {
  const s = site.get();
  res.json({
    agency_name: s.agency_name,
    agency_whatsapp: s.agency_whatsapp,
    agency_email: s.agency_email,
    agency_city: s.agency_city,
    hero_title: s.hero_title,
    hero_subtitle: s.hero_subtitle,
    hero_image: s.hero_image,
    logos: s.logos,
    gallery: s.gallery,
    testimonials: s.testimonials,
    plans: s.plans,
    sector_images: s.sector_images,
    section_images: s.section_images,
    lab_images: s.lab_images ?? {},
    lab_gallery: s.lab_gallery ?? [],
    lab_video: s.lab_video ?? "",
    lab_offer: s.lab_offer ?? "",
    lab_offer_until: s.lab_offer_until ?? "",
    lab_offer_slots: s.lab_offer_slots ?? 0,
    lab_demo_live: s.lab_demo_live !== false && !!process.env.GEMINI_API_KEY,
    demo_live: s.demo_live && !!process.env.GEMINI_API_KEY,
    sectors: publicSectors(),
  });
});

publicRoutes.post("/api/public/lead", json, (req, res) => {
  const { name, phone, company, sector, message, website, country, ref } = req.body ?? {};
  if (website) return res.json({ ok: true }); // trampa anti-bots (campo oculto)
  if (!leadLimit(ip(req))) return res.status(429).json({ error: "Demasiados envíos, intenta más tarde." });
  const cleanPhone = String(phone ?? "").replace(/[^\d+]/g, "");
  if (String(name ?? "").trim().length < 2 || cleanPhone.length < 7) {
    return res.status(400).json({ error: "Escribe tu nombre y un número de WhatsApp válido." });
  }
  webLeads.create({
    name: String(name).slice(0, 120),
    phone: cleanPhone.slice(0, 20),
    company: String(company ?? "").slice(0, 120),
    sector: String(sector ?? "").slice(0, 40),
    message: String(message ?? "").slice(0, 1000),
    country: String(country ?? "").slice(0, 40),
    ref_code: sellers.byCode(String(ref ?? "")) ? String(ref).trim().toUpperCase() : "",
  });
  res.json({ ok: true });
});

/** Demo en vivo: el visitante le escribe al agente del sector que eligió. */
publicRoutes.post("/api/public/demo", json, async (req, res) => {
  const s = site.get();
  const isLab = req.body?.sector === "laboratorio" || req.body?.sector === "bioagente";
  const enabled = isLab ? s.lab_demo_live !== false : s.demo_live;
  if (!enabled || !process.env.GEMINI_API_KEY) return res.status(503).json({ error: "Demo en vivo no disponible" });
  const sector = isLab ? { id: String(req.body.sector) } : SECTORS.find((x) => x.id === req.body?.sector);
  const history = Array.isArray(req.body?.messages) ? req.body.messages.slice(-10) : [];
  if (!sector || !history.length) return res.status(400).json({ error: "Solicitud inválida" });

  const d = new Date().toISOString().slice(0, 10);
  if (d !== demoDay) (demoDay = d), (demoCount = 0);
  if (demoCount >= DEMO_DAILY || !demoLimit(ip(req))) {
    return res.status(429).json({ error: "Llegaste al límite de la demo. ¡Hablemos por WhatsApp para mostrártelo completo!" });
  }
  demoCount++;

  try {
    const cop = (n: number) => "$" + Number(n || 0).toLocaleString("es-CO");
    const plans = (s.plans ?? []).map((p) => `• *${p.name}*: US$${p.price_usd}/mes + configuración US$${p.setup_usd} · en Colombia ${cop(p.price)}/mes + ${cop(p.setup)} · ${p.conversations ? `hasta ${p.conversations} conversaciones/mes` : "conversaciones sin límite"} · ${p.features.join(", ")}`).join("\n")
      + (s.lab_offer ? `\nOferta vigente: ${s.lab_offer}${s.lab_offer_slots ? ` (${s.lab_offer_slots} cupos)` : ""}${s.lab_offer_until ? ` hasta el ${s.lab_offer_until}` : ""}.` : "");
    res.json({ reply: await demoReply(sector.id, history, s.agency_name, typeof req.body?.country === "string" ? req.body.country.slice(0, 20) : undefined, sector.id === "bioagente" ? plans : undefined), ai: true });
  } catch (e) {
    console.warn("[demo] error:", (e as Error).message);
    res.status(503).json({ error: "La demo está muy solicitada en este momento, intenta de nuevo." });
  }
});

// ---------------- Registro integrado de Meta (conectar WhatsApp con un botón) ----------------
publicRoutes.get("/api/signup/config", (req, res) => {
  const t = invites.check(String(req.query.i ?? ""));
  if (!t) return res.status(410).json({ error: "Este enlace de conexión no es válido o ya venció. Pide uno nuevo a tu asesor." });
  res.json({
    enabled: signupEnabled(),
    app_id: config.metaAppId,
    config_id: config.metaEsConfigId,
    graph_version: config.graphApiVersion,
    business: t.name,
    agency: site.get().agency_name,
  });
});

const signupLimit = limiter(10, 60 * 60 * 1000);
publicRoutes.post("/api/signup/complete", json, async (req, res) => {
  if (!signupLimit(ip(req))) return res.status(429).json({ error: "Demasiados intentos, espera un momento." });
  const b = req.body ?? {};
  try {
    const r = await completeSignup({
      invite: String(b.invite ?? ""), code: String(b.code ?? ""),
      phone_number_id: String(b.phone_number_id ?? ""), waba_id: String(b.waba_id ?? ""),
      coexistence: !!b.coexistence,
    });
    console.log(`[signup] ${r.tenant_id} conectado (${r.display_phone_number ?? r.phone_number_id})${r.coexistence ? " con coexistencia" : ""}`);
    res.json({ ok: true, ...r });
  } catch (e) {
    const status = (e as { status?: number }).status ?? 500;
    console.warn("[signup] error:", (e as Error).message);
    res.status(status >= 400 && status < 600 ? status : 500).json({ error: (e as Error).message });
  }
});

/** API de Conversiones de Meta cuando la landing la sirve este servidor (en Vercel: api/capi.ts). */
publicRoutes.post("/api/capi", json, async (req, res) => {
  if (!capiEnabled()) return res.status(204).end();
  try {
    const r = await sendCapiEvent(capiInputFrom(req.body, ip(req), req.header("user-agent") ?? ""));
    res.status(r.ok ? 200 : r.status === 400 ? 400 : 502).json({ ok: r.ok });
  } catch {
    res.status(502).json({ ok: false });
  }
});

// ---------------- Páginas de recibo y contrato (enlace con token) ----------------
const pageShell = (title: string, body: string) => `<!doctype html><html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>
:root{--ink:#10201b;--muted:#5f716b;--line:#e3e9e6;--brand:#0f8f6f;--bg:#eef3f1}
*{box-sizing:border-box}body{margin:0;background:var(--bg);font:15px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--ink)}
.doc{max-width:780px;margin:32px auto;background:#fff;border-radius:18px;box-shadow:0 20px 60px rgba(16,32,27,.12);overflow:hidden}
.top{background:linear-gradient(135deg,#0b5f4b,#0f8f6f 60%,#25d366);color:#fff;padding:28px 36px;display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap}
.top h1{margin:0;font-size:22px}.top small{opacity:.85}.pad{padding:28px 36px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:18px}.box{border:1px solid var(--line);border-radius:12px;padding:14px 16px}
.lbl{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);font-weight:700}
.total{display:flex;justify-content:space-between;align-items:center;background:#f2faf7;border:1px solid #cdebe0;border-radius:12px;padding:16px 18px;margin-top:18px}
.total b{font-size:26px;color:var(--brand)}
.stamp{display:inline-block;border:2px solid var(--brand);color:var(--brand);border-radius:8px;padding:4px 10px;font-weight:800;transform:rotate(-4deg)}
pre{white-space:pre-wrap;font:inherit;margin:0}
.actions{display:flex;gap:10px;justify-content:flex-end;padding:0 36px 28px;flex-wrap:wrap}
button,.btn{background:var(--brand);color:#fff;border:0;border-radius:10px;padding:10px 16px;font:inherit;font-weight:700;cursor:pointer;text-decoration:none}
input{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:10px;font:inherit}
label{display:block;font-size:13px;font-weight:600;color:var(--muted);margin:12px 0 4px}
.ok{background:#e8f8f1;border:1px solid #bfe9d6;border-radius:12px;padding:14px 16px}
@media (max-width:640px){.grid{grid-template-columns:1fr}.pad,.top{padding:22px 18px}.doc{margin:0;border-radius:0}}
@media print{body{background:#fff}.doc{box-shadow:none;margin:0}.actions,form{display:none}}
</style></head><body>${body}</body></html>`;

publicRoutes.get("/r/:token", (req, res) => {
  const p = payments.byToken(String(req.params.token));
  if (!p) return res.status(404).send(pageShell("Recibo no encontrado", `<div class="doc pad">Recibo no encontrado.</div>`));
  const t = tenants.get(p.tenant_id)!;
  const b = billing.get(p.tenant_id);
  const s = site.get();
  res.send(
    pageShell(
      `Recibo ${p.number}`,
      `<div class="doc">
  <div class="top"><div><h1>${esc(s.agency_name)}</h1><small>${esc(s.agency_legal_name)} ${s.agency_nit ? "· NIT " + esc(s.agency_nit) : ""}<br>${esc(s.agency_city)} ${s.agency_email ? "· " + esc(s.agency_email) : ""}</small></div>
  <div style="text-align:right"><div class="lbl" style="color:#d7f5ea">Recibo de pago</div><h1>${esc(p.number)}</h1><small>Fecha: ${esc(p.paid_at)}</small></div></div>
  <div class="pad">
    <div class="grid">
      <div class="box"><div class="lbl">Recibido de</div><b>${esc(b.legal_name || t.name)}</b><br>${b.nit ? "NIT/C.C. " + esc(b.nit) + "<br>" : ""}${esc(b.contact_name)}</div>
      <div class="box"><div class="lbl">Periodo cubierto</div>${p.period_from ? `<b>${esc(p.period_from)}</b> al <b>${esc(p.period_to)}</b>` : "—"}<br><span class="lbl">Próximo cobro</span> ${esc(p.period_to ?? b.next_due_date ?? "—")}</div>
    </div>
    <div class="box" style="margin-top:18px"><div class="lbl">Concepto</div>${esc(p.concept)}<br><span class="lbl">Medio de pago</span> ${esc(p.method)} ${p.reference ? "· Ref. " + esc(p.reference) : ""}</div>
    <div class="total"><span class="stamp">PAGADO</span><div style="text-align:right"><div class="lbl">Valor recibido</div><b>${fmtMoney(p.amount, p.currency)}</b></div></div>
    <p style="color:var(--muted);font-size:13px;margin-top:18px">Gracias por confiar en ${esc(s.agency_name)}. Este documento es un recibo de caja y no reemplaza la factura electrónica cuando aplique.</p>
  </div>
  <div class="actions"><button onclick="print()">Descargar / imprimir PDF</button></div>
</div>`,
    ),
  );
});

publicRoutes.get("/c/:token", (req, res) => {
  const c = contracts.byToken(String(req.params.token));
  if (!c) return res.status(404).send(pageShell("Contrato no encontrado", `<div class="doc pad">Contrato no encontrado.</div>`));
  const s = site.get();
  const accepted = c.accepted_at
    ? `<div class="ok">✅ <b>Contrato aceptado electrónicamente</b> por ${esc(c.accepted_name)} (doc. ${esc(c.accepted_doc)}) el ${esc(c.accepted_at)} UTC desde la IP ${esc(c.accepted_ip)}.</div>`
    : `<form method="post" action="/c/${esc(c.token)}/accept">
        <h3>Aceptación electrónica</h3>
        <label>Nombre completo del representante</label><input name="name" required minlength="3" maxlength="120">
        <label>Número de documento</label><input name="doc" required minlength="5" maxlength="30">
        <label style="display:flex;gap:8px;align-items:flex-start;color:var(--ink)"><input type="checkbox" name="ok" required style="width:auto;margin-top:4px"> He leído y acepto el contrato en nombre de la empresa.</label>
        <p><button>Aceptar contrato</button></p>
      </form>`;
  res.send(
    pageShell(
      c.title,
      `<div class="doc"><div class="top"><div><h1>${esc(c.title)}</h1><small>${esc(s.agency_name)} · emitido ${esc(c.created_at)}</small></div></div>
      <div class="pad"><pre>${esc(c.body)}</pre><hr style="border:0;border-top:1px solid var(--line);margin:24px 0">${accepted}</div>
      <div class="actions"><button onclick="print()">Descargar / imprimir PDF</button></div></div>`,
    ),
  );
});

publicRoutes.post("/c/:token/accept", express.urlencoded({ extended: false, limit: "8kb" }), (req, res) => {
  const name = String(req.body?.name ?? "").trim().slice(0, 120);
  const doc = String(req.body?.doc ?? "").trim().slice(0, 30);
  if (name.length >= 3 && doc.length >= 5 && req.body?.ok) contracts.accept(String(req.params.token), name, doc, ip(req));
  res.redirect(303, `/c/${encodeURIComponent(String(req.params.token))}`);
});
