/**
 * Programa de vendedoras / creadoras UGC (afiliadas).
 *
 * - Se registran con un enlace de invitación y tienen usuario (correo) y clave.
 * - Cada una tiene un código (ej. ANA25) y un enlace personal: la landing guarda el código (?ref=ANA25)
 *   y lo adjunta a los prospectos y a los mensajes de WhatsApp.
 * - Comisiones automáticas al registrar pagos del cliente:
 *     · venta cerrada (primer pago de mensualidad)         → commission_sale     (por defecto $50.000 COP)
 *     · cada mensualidad pagada a tiempo (antes del corte) → commission_renewal  (por defecto $12.000 COP por mes)
 */
import crypto from "node:crypto";
import { db } from "./db.js";

db.exec(`
CREATE TABLE IF NOT EXISTS sellers (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  email         TEXT NOT NULL UNIQUE,
  phone         TEXT NOT NULL DEFAULT '',
  code          TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  city          TEXT NOT NULL DEFAULT '',
  country       TEXT NOT NULL DEFAULT 'Colombia',
  social        TEXT NOT NULL DEFAULT '',      -- @instagram / @tiktok
  payout        TEXT NOT NULL DEFAULT '',      -- Nequi, Daviplata, cuenta bancaria…
  status        TEXT NOT NULL DEFAULT 'activa', -- activa | suspendida
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS seller_sessions (
  token_hash TEXT PRIMARY KEY,
  seller_id  INTEGER NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS seller_invites (
  token_hash TEXT PRIMARY KEY,
  label      TEXT NOT NULL DEFAULT '',
  expires_at TEXT NOT NULL,
  uses       INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS commissions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  seller_id  INTEGER NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
  tenant_id  TEXT NOT NULL,
  payment_id INTEGER,
  type       TEXT NOT NULL,                   -- venta | mensualidad
  amount     INTEGER NOT NULL,
  currency   TEXT NOT NULL DEFAULT 'COP',
  status     TEXT NOT NULL DEFAULT 'pendiente', -- pendiente | pagada | anulada
  note       TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  paid_at    TEXT
);
`);
// (Las columnas billing.seller_id y web_leads.ref_code se crean en agency.ts, dueño de esas tablas)

export interface Seller {
  id: number;
  name: string;
  email: string;
  phone: string;
  code: string;
  password_hash: string;
  city: string;
  country: string;
  social: string;
  payout: string;
  status: string;
  created_at: string;
}

const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

// ---------------- Claves (scrypt con sal) ----------------
export function hashPassword(pw: string): string {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString("hex")}$${crypto.scryptSync(pw, salt, 32).toString("hex")}`;
}
export function checkPassword(pw: string, stored: string): boolean {
  const [, salt, hash] = stored.split("$");
  if (!salt || !hash) return false;
  const h = crypto.scryptSync(pw, Buffer.from(salt, "hex"), 32);
  return crypto.timingSafeEqual(h, Buffer.from(hash, "hex"));
}

/** Código corto y legible a partir del nombre: "Ana María" → ANA27 */
function makeCode(name: string): string {
  const base = name.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z]/g, "").slice(0, 5).toUpperCase() || "BIO";
  for (let i = 0; i < 50; i++) {
    const code = base + String(crypto.randomInt(10, 99));
    if (!db.prepare("SELECT 1 FROM sellers WHERE code = ?").get(code)) return code;
  }
  return base + crypto.randomBytes(3).toString("hex").toUpperCase();
}

export const publicSeller = (s: Seller) => {
  const { password_hash, ...rest } = s;
  return rest;
};

export const sellers = {
  get: (id: number) => db.prepare("SELECT * FROM sellers WHERE id = ?").get(id) as Seller | undefined,
  byEmail: (email: string) => db.prepare("SELECT * FROM sellers WHERE email = ?").get(email.trim().toLowerCase()) as Seller | undefined,
  byCode: (code: string) => db.prepare("SELECT * FROM sellers WHERE code = ? AND status = 'activa'").get(code.trim().toUpperCase()) as Seller | undefined,
  list: () => db.prepare("SELECT * FROM sellers ORDER BY created_at DESC").all() as Seller[],
  create(input: { name: string; email: string; phone: string; password: string; city?: string; country?: string; social?: string; payout?: string }): Seller {
    const email = input.email.trim().toLowerCase();
    if (input.name.trim().length < 3) throw new Error("Escribe tu nombre completo");
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("Correo inválido");
    if (input.password.length < 8) throw new Error("La clave debe tener mínimo 8 caracteres");
    if (input.phone.replace(/\D/g, "").length < 7) throw new Error("Escribe tu número de WhatsApp");
    if (sellers.byEmail(email)) throw new Error("Ya existe una cuenta con ese correo");
    const res = db
      .prepare(
        `INSERT INTO sellers (name, email, phone, code, password_hash, city, country, social, payout)
         VALUES (@name, @email, @phone, @code, @hash, @city, @country, @social, @payout)`,
      )
      .run({
        name: input.name.trim().slice(0, 80), email, phone: input.phone.replace(/[^\d+]/g, "").slice(0, 20),
        code: makeCode(input.name), hash: hashPassword(input.password),
        city: (input.city ?? "").slice(0, 60), country: (input.country || "Colombia").slice(0, 40),
        social: (input.social ?? "").slice(0, 80), payout: (input.payout ?? "").slice(0, 200),
      });
    return sellers.get(Number(res.lastInsertRowid))!;
  },
  update(id: number, patch: Partial<Pick<Seller, "name" | "phone" | "city" | "country" | "social" | "payout" | "status">>): void {
    const allowed = ["name", "phone", "city", "country", "social", "payout", "status"];
    const cols = Object.keys(patch).filter((k) => allowed.includes(k));
    if (cols.length) db.prepare(`UPDATE sellers SET ${cols.map((c) => `${c} = @${c}`).join(", ")} WHERE id = @id`).run({ ...patch, id });
  },
  setPassword(id: number, pw: string): void {
    if (pw.length < 8) throw new Error("La clave debe tener mínimo 8 caracteres");
    db.prepare("UPDATE sellers SET password_hash = ? WHERE id = ?").run(hashPassword(pw), id);
    db.prepare("DELETE FROM seller_sessions WHERE seller_id = ?").run(id);
  },
};

// ---------------- Sesiones e invitaciones ----------------
export const sellerSessions = {
  create(sellerId: number): string {
    const token = "sel_" + crypto.randomBytes(32).toString("base64url");
    db.prepare("DELETE FROM seller_sessions WHERE expires_at < datetime('now')").run();
    db.prepare("INSERT INTO seller_sessions (token_hash, seller_id, expires_at) VALUES (?, ?, datetime('now', '+30 days'))").run(sha(token), sellerId);
    return token;
  },
  seller(token: string): Seller | undefined {
    const row = db.prepare("SELECT seller_id FROM seller_sessions WHERE token_hash = ? AND expires_at > datetime('now')").get(sha(token)) as { seller_id: number } | undefined;
    const s = row ? sellers.get(row.seller_id) : undefined;
    return s && s.status === "activa" ? s : undefined;
  },
  remove: (token: string) => db.prepare("DELETE FROM seller_sessions WHERE token_hash = ?").run(sha(token)),
};

export const sellerInvites = {
  create(label: string, days = 30): string {
    const token = crypto.randomBytes(12).toString("base64url");
    db.prepare("INSERT INTO seller_invites (token_hash, label, expires_at) VALUES (?, ?, datetime('now', ?))").run(sha(token), label.slice(0, 60), `+${days} days`);
    return token;
  },
  valid: (token: string) => !!db.prepare("SELECT 1 FROM seller_invites WHERE token_hash = ? AND expires_at > datetime('now')").get(sha(token)),
  use: (token: string) => db.prepare("UPDATE seller_invites SET uses = uses + 1 WHERE token_hash = ?").run(sha(token)),
};

// ---------------- Comisiones ----------------
export interface CommissionRates { sale: number; renewal: number }

/**
 * Se llama al registrar un pago de mensualidad del cliente.
 * isFirst: es el primer pago de mensualidad del cliente (venta cerrada).
 * onTime: pagó en o antes de la fecha de corte (renovación a tiempo).
 */
export function onClientPayment(
  tenantId: string,
  paymentId: number,
  months: number,
  isFirst: boolean,
  onTime: boolean,
  rates: CommissionRates,
): void {
  if (months <= 0) return;
  const b = db.prepare("SELECT seller_id FROM billing WHERE tenant_id = ?").get(tenantId) as { seller_id: number | null } | undefined;
  if (!b?.seller_id || !sellers.get(b.seller_id)) return;
  const insert = db.prepare(
    "INSERT INTO commissions (seller_id, tenant_id, payment_id, type, amount, note) VALUES (?, ?, ?, ?, ?, ?)",
  );
  if (isFirst) {
    const already = db.prepare("SELECT 1 FROM commissions WHERE tenant_id = ? AND type = 'venta' AND status != 'anulada'").get(tenantId);
    if (!already) insert.run(b.seller_id, tenantId, paymentId, "venta", rates.sale, "Venta cerrada: primer pago del cliente");
    // Si en el primer pago adelantó varios meses, los meses extra cuentan como mensualidades a tiempo
    if (months > 1) insert.run(b.seller_id, tenantId, paymentId, "mensualidad", rates.renewal * (months - 1), `${months - 1} mensualidad(es) adelantada(s)`);
  } else if (onTime) {
    insert.run(b.seller_id, tenantId, paymentId, "mensualidad", rates.renewal * months, months > 1 ? `${months} mensualidades a tiempo` : "Mensualidad pagada a tiempo");
  }
}

export const commissions = {
  forSeller: (sellerId: number) =>
    db
      .prepare(
        `SELECT c.*, t.name AS client_name FROM commissions c LEFT JOIN tenants t ON t.id = c.tenant_id
         WHERE c.seller_id = ? ORDER BY c.id DESC LIMIT 500`,
      )
      .all(sellerId),
  setStatus(ids: number[], status: "pendiente" | "pagada" | "anulada"): number {
    const stmt = db.prepare(`UPDATE commissions SET status = ?, paid_at = CASE WHEN ? = 'pagada' THEN datetime('now') ELSE NULL END WHERE id = ?`);
    let n = 0;
    for (const id of ids) n += stmt.run(status, status, id).changes;
    return n;
  },
  payAllPending(sellerId: number): number {
    return db
      .prepare("UPDATE commissions SET status = 'pagada', paid_at = datetime('now') WHERE seller_id = ? AND status = 'pendiente'")
      .run(sellerId).changes;
  },
};

/** Resumen de una vendedora (para su portal y para el superadministrador). */
export function sellerStats(sellerId: number) {
  const s = sellers.get(sellerId)!;
  const one = (sql: string, ...p: unknown[]) => (db.prepare(sql).get(...p) as { n: number }).n;
  const month = new Date().toLocaleDateString("en-CA", { timeZone: "America/Bogota" }).slice(0, 7);
  return {
    leads: one("SELECT COUNT(*) n FROM web_leads WHERE ref_code = ?", s.code),
    clients: one("SELECT COUNT(*) n FROM billing WHERE seller_id = ?", sellerId),
    active_clients: one("SELECT COUNT(*) n FROM billing b JOIN tenants t ON t.id = b.tenant_id WHERE b.seller_id = ? AND t.active = 1", sellerId),
    sales: one("SELECT COUNT(*) n FROM commissions WHERE seller_id = ? AND type = 'venta' AND status != 'anulada'", sellerId),
    pending: one("SELECT COALESCE(SUM(amount),0) n FROM commissions WHERE seller_id = ? AND status = 'pendiente'", sellerId),
    paid: one("SELECT COALESCE(SUM(amount),0) n FROM commissions WHERE seller_id = ? AND status = 'pagada'", sellerId),
    month_earned: one("SELECT COALESCE(SUM(amount),0) n FROM commissions WHERE seller_id = ? AND status != 'anulada' AND created_at >= ?", sellerId, month + "-01"),
  };
}

/** Ranking del mes (solo primer nombre, para motivar al equipo). */
export function leaderboard() {
  const month = new Date().toLocaleDateString("en-CA", { timeZone: "America/Bogota" }).slice(0, 7);
  return (
    db
      .prepare(
        `SELECT s.id, s.name, COUNT(CASE WHEN c.type = 'venta' THEN 1 END) AS sales, COALESCE(SUM(c.amount),0) AS earned
         FROM sellers s LEFT JOIN commissions c ON c.seller_id = s.id AND c.status != 'anulada' AND c.created_at >= ?
         WHERE s.status = 'activa' GROUP BY s.id ORDER BY sales DESC, earned DESC LIMIT 10`,
      )
      .all(month + "-01") as { id: number; name: string; sales: number; earned: number }[]
  ).map((r) => ({ ...r, name: r.name.split(/\s+/)[0] }));
}
