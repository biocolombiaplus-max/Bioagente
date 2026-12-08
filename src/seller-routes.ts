import crypto from "node:crypto";
import { paymentText } from "./legal.js";
import express, { type NextFunction, type Request, type Response } from "express";
import { billing, billingStatus, site } from "./agency.js";
import { config } from "./config.js";
import { db, tenants } from "./db.js";
import {
  checkPassword, commissions, leaderboard, publicSeller, sellerInvites, sellers, sellerSessions, sellerStats, type Seller,
} from "./sellers.js";

/** Rutas del portal de vendedoras (/api/seller/...). */
export const sellerApi = express.Router();
sellerApi.use(express.json({ limit: "64kb" }));

const ipOf = (req: Request) => req.header("x-forwarded-for")?.split(",")[0].trim() || req.socket.remoteAddress || "?";
const attempts = new Map<string, number[]>();
function tooMany(key: string, max: number): boolean {
  const now = Date.now(), list = (attempts.get(key) ?? []).filter((t) => now - t < 15 * 60_000);
  attempts.set(key, list);
  return list.length >= max;
}
const fail = (key: string) => attempts.set(key, [...(attempts.get(key) ?? []), Date.now()]);

export const referralLink = (code: string) => `${config.landingUrl}/?ref=${encodeURIComponent(code)}`;

// ---------------- Públicas ----------------
sellerApi.get("/invite/:token", (req, res) => {
  const st = site.get();
  res.json({ valid: sellerInvites.valid(String(req.params.token)), agency: st.agency_name, rates: { sale: st.commission_sale ?? 50000, renewal: st.commission_renewal ?? 12000 } });
});

sellerApi.post("/register", (req, res) => {
  const b = req.body ?? {};
  if (tooMany("reg:" + ipOf(req), 5)) return res.status(429).json({ error: "Demasiados intentos, espera unos minutos." });
  if (!sellerInvites.valid(String(b.invite ?? ""))) return res.status(410).json({ error: "El enlace de registro no es válido o venció. Pide uno nuevo." });
  try {
    const s = sellers.create({
      name: String(b.name ?? ""), email: String(b.email ?? ""), phone: String(b.phone ?? ""), password: String(b.password ?? ""),
      city: String(b.city ?? ""), country: String(b.country ?? ""), social: String(b.social ?? ""), payout: String(b.payout ?? ""),
    });
    sellerInvites.use(String(b.invite));
    console.log(`[vendedoras] nueva vendedora ${s.name} (${s.code})`);
    res.json({ token: sellerSessions.create(s.id), code: s.code });
  } catch (e) {
    fail("reg:" + ipOf(req));
    res.status(400).json({ error: (e as Error).message });
  }
});

sellerApi.post("/login", (req, res) => {
  const key = "login:" + ipOf(req);
  if (tooMany(key, 8)) return res.status(429).json({ error: "Demasiados intentos. Espera 15 minutos." });
  const s = sellers.byEmail(String(req.body?.email ?? ""));
  if (!s || !checkPassword(String(req.body?.password ?? ""), s.password_hash)) {
    fail(key);
    return res.status(401).json({ error: "Correo o clave incorrectos" });
  }
  if (s.status !== "activa") return res.status(403).json({ error: "Tu cuenta está suspendida. Habla con la agencia." });
  res.json({ token: sellerSessions.create(s.id) });
});

// ---------------- Con sesión ----------------
function auth(req: Request, res: Response, next: NextFunction) {
  const token = (req.header("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const s = token.startsWith("sel_") ? sellerSessions.seller(token) : undefined;
  if (!s) return res.status(401).json({ error: "Inicia sesión de nuevo" });
  res.locals.seller = s;
  res.locals.token = token;
  next();
}

/** Clientes de una vendedora con su avance (para su portal y para el superadministrador). */
export function sellerClients(sellerId: number) {
  const rows = db.prepare("SELECT tenant_id FROM billing WHERE seller_id = ?").all(sellerId) as { tenant_id: string }[];
  return rows
    .map(({ tenant_id }) => {
      const t = tenants.get(tenant_id);
      if (!t) return null;
      const b = billing.get(tenant_id);
      const contract = db.prepare("SELECT accepted_at FROM contracts WHERE tenant_id = ? ORDER BY id DESC LIMIT 1").get(tenant_id) as { accepted_at: string | null } | undefined;
      const paid = !!db.prepare("SELECT 1 FROM payments WHERE tenant_id = ? AND period_from IS NOT NULL").get(tenant_id);
      const steps = {
        registrado: true,
        contrato: !!contract?.accepted_at,
        pago: paid,
        whatsapp: !!(t.phone_number_id && t.access_token_enc),
        activo: !!t.active && paid && !!(t.phone_number_id && t.access_token_enc),
      };
      return {
        id: t.id, name: t.name, contact_name: b.contact_name, contact_phone: b.contact_phone, country: b.country, city: b.city, sector: b.sector,
        plan: b.plan, monthly_price: b.monthly_price, currency: b.currency, next_due_date: b.next_due_date,
        billing_status: billingStatus(b, t), steps, created_at: t.created_at,
      };
    })
    .filter(Boolean);
}

sellerApi.get("/me", auth, (_req, res) => {
  const s = res.locals.seller as Seller;
  const st = site.get();
  res.json({
    seller: publicSeller(s),
    stats: sellerStats(s.id),
    link: referralLink(s.code),
    form_link: `${config.publicUrl}/formulario?ref=${encodeURIComponent(s.code)}`,
    rates: { sale: st.commission_sale ?? 50000, renewal: st.commission_renewal ?? 12000 },
    leaderboard: leaderboard(),
    agency: { name: st.agency_name, whatsapp: st.agency_whatsapp, payment_instructions: st.payment_instructions, payment_by_country: { CO: paymentText(st, "CO"), VE: paymentText(st, "VE"), EC: paymentText(st, "EC"), MX: paymentText(st, "MX") }, landing: config.landingUrl },
    plans: st.plans.map((p) => ({ name: p.name, price: p.price, price_usd: p.price_usd, conversations: p.conversations })),
  });
});
sellerApi.get("/leads", auth, (_req, res) => {
  const s = res.locals.seller as Seller;
  res.json(db.prepare("SELECT id, name, phone, company, sector, country, message, status, created_at FROM web_leads WHERE ref_code = ? ORDER BY id DESC LIMIT 500").all(s.code));
});
sellerApi.get("/clients", auth, (_req, res) => res.json(sellerClients((res.locals.seller as Seller).id)));
sellerApi.get("/commissions", auth, (_req, res) => res.json(commissions.forSeller((res.locals.seller as Seller).id)));
sellerApi.put("/me", auth, (req, res) => {
  const b = req.body ?? {};
  const s = res.locals.seller as Seller;
  sellers.update(s.id, {
    ...(b.phone !== undefined && { phone: String(b.phone).replace(/[^\d+]/g, "").slice(0, 20) }),
    ...(b.city !== undefined && { city: String(b.city).slice(0, 60) }),
    ...(b.social !== undefined && { social: String(b.social).slice(0, 80) }),
    ...(b.payout !== undefined && { payout: String(b.payout).slice(0, 200) }),
  });
  res.json({ ok: true });
});
sellerApi.post("/password", auth, (req, res) => {
  const s = res.locals.seller as Seller;
  if (!checkPassword(String(req.body?.current ?? ""), s.password_hash)) return res.status(400).json({ error: "La clave actual no es correcta" });
  try {
    sellers.setPassword(s.id, String(req.body?.password ?? ""));
    res.json({ token: sellerSessions.create(s.id) });
  } catch (e) {
    res.status(400).json({ error: (e as Error).message });
  }
});
sellerApi.post("/logout", auth, (_req, res) => {
  sellerSessions.remove(res.locals.token);
  res.json({ ok: true });
});

// ---------------- Superadministrador (se monta dentro de /api/agency) ----------------
export const sellerAdmin = express.Router();
sellerAdmin.get("/sellers", (_req, res) =>
  res.json(sellers.list().map((s) => ({ ...publicSeller(s), link: referralLink(s.code), stats: sellerStats(s.id) }))),
);
sellerAdmin.post("/sellers/invite", (req, res) => {
  const token = sellerInvites.create(String(req.body?.label ?? ""), Number(req.body?.days ?? 30));
  res.json({ url: `${config.publicUrl}/vendedoras?i=${token}` });
});
sellerAdmin.get("/sellers/:id", (req, res) => {
  const s = sellers.get(Number(req.params.id));
  if (!s) return res.status(404).json({ error: "No existe" });
  res.json({
    seller: { ...publicSeller(s), link: referralLink(s.code) },
    stats: sellerStats(s.id),
    clients: sellerClients(s.id),
    commissions: commissions.forSeller(s.id),
    leads: db.prepare("SELECT id, name, phone, company, sector, country, status, created_at FROM web_leads WHERE ref_code = ? ORDER BY id DESC LIMIT 200").all(s.code),
  });
});
sellerAdmin.patch("/sellers/:id", (req, res) => {
  const status = String(req.body?.status ?? "");
  if (!["activa", "suspendida"].includes(status)) return res.status(400).json({ error: "Estado inválido" });
  sellers.update(Number(req.params.id), { status });
  res.json({ ok: true });
});
sellerAdmin.post("/sellers/:id/reset-password", (req, res) => {
  const s = sellers.get(Number(req.params.id));
  if (!s) return res.status(404).json({ error: "No existe" });
  const temp = "Bio-" + crypto.randomBytes(4).toString("hex");
  sellers.setPassword(s.id, temp);
  res.json({ password: temp });
});
sellerAdmin.post("/sellers/:id/pay-all", (req, res) => res.json({ paid: commissions.payAllPending(Number(req.params.id)) }));
sellerAdmin.patch("/commissions", (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Boolean) : [];
  const status = req.body?.status;
  if (!["pendiente", "pagada", "anulada"].includes(status)) return res.status(400).json({ error: "Estado inválido" });
  res.json({ updated: commissions.setStatus(ids, status) });
});
