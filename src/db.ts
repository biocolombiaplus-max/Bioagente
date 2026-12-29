import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { decrypt, encrypt } from "./crypto.js";

fs.mkdirSync(path.dirname(config.databasePath), { recursive: true });
export const db = new Database(config.databasePath);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
CREATE TABLE IF NOT EXISTS tenants (
  id               TEXT PRIMARY KEY,           -- slug del cliente, ej: "lab-vida"
  name             TEXT NOT NULL,              -- nombre comercial
  business_type    TEXT NOT NULL DEFAULT 'salud',
  phone_number_id  TEXT UNIQUE,                -- de Meta > WhatsApp > API Setup (puede quedar vacío al crear el cliente)
  waba_id          TEXT,
  access_token_enc TEXT,                       -- token permanente (System User), cifrado
  agent_name       TEXT NOT NULL DEFAULT 'Asistente',
  tone             TEXT NOT NULL DEFAULT 'cálido, profesional y breve',
  knowledge        TEXT NOT NULL DEFAULT '',   -- servicios, precios, preparación de exámenes, FAQs...
  business_hours   TEXT NOT NULL DEFAULT '',
  address          TEXT NOT NULL DEFAULT '',
  website          TEXT NOT NULL DEFAULT '',
  privacy_url      TEXT NOT NULL DEFAULT '',   -- política de tratamiento de datos (Ley 1581)
  notify_webhook   TEXT NOT NULL DEFAULT '',   -- URL de n8n/Make/Zapier para avisos al equipo
  portal_key_hash  TEXT,                       -- llave del portal del cliente (solo ve SU WhatsApp)
  provider         TEXT,                       -- gemini | claude (vacío = AI_PROVIDER)
  model            TEXT,
  effort           TEXT,
  active           INTEGER NOT NULL DEFAULT 1,
  created_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS contacts (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id       TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  wa_id           TEXT NOT NULL,
  profile_name    TEXT,
  full_name       TEXT,
  email           TEXT,
  city            TEXT,
  interest        TEXT,
  consent_at      TEXT,            -- aceptó tratamiento de datos
  opted_out_at    TEXT,            -- pidió no recibir más mensajes
  bot_paused      INTEGER NOT NULL DEFAULT 0, -- 1 = lo atiende un humano
  last_inbound_at TEXT,            -- abre la ventana de 24h de Meta
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, wa_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  contact_id    INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  direction     TEXT NOT NULL CHECK (direction IN ('in','out')),
  sender        TEXT NOT NULL CHECK (sender IN ('contact','bot','human','system')),
  type          TEXT NOT NULL DEFAULT 'text',
  body          TEXT NOT NULL DEFAULT '',
  wa_message_id TEXT UNIQUE,
  status        TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_messages_contact ON messages(contact_id, id);

CREATE TABLE IF NOT EXISTS appointments (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id      TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  contact_id     INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  patient_name   TEXT NOT NULL,
  document_id    TEXT,
  service        TEXT NOT NULL,
  preferred_date TEXT,
  notes          TEXT,
  status         TEXT NOT NULL DEFAULT 'pendiente',
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS handoffs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  contact_id  INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  reason      TEXT NOT NULL,
  urgent      INTEGER NOT NULL DEFAULT 0,
  resolved_at TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

// Migraciones simples para bases de datos creadas con versiones anteriores
const tenantCols = (db.prepare("PRAGMA table_info(tenants)").all() as { name: string }[]).map((c) => c.name);
for (const [col, def] of [
  ["provider", "TEXT"], ["portal_key_hash", "TEXT"],
  ["wa_pin_enc", "TEXT"],                      // PIN de verificación en dos pasos del número (cifrado)
  ["coexistence", "INTEGER NOT NULL DEFAULT 0"], // 1 = el número también se usa en la app WhatsApp Business del celular
  ["connected_via", "TEXT"],                   // manual | embedded_signup
  ["portal_key_enc", "TEXT"],                  // llave del portal cifrada, para reenviar siempre el mismo enlace
  ["gemini_key_enc", "TEXT"],
  ["gemini_backup_enc", "TEXT"],               // claves de Gemini de respaldo del negocio (JSON cifrado, en orden)                  // clave de Gemini propia del negocio (cifrada): su propio cupo
  ["reply_scope", "TEXT NOT NULL DEFAULT 'all'"], // all = responde a todos · new = solo conversaciones nuevas
  ["new_since", "TEXT"],                       // desde cuándo cuenta una conversación como "nueva"
  ["consent_mode", "TEXT NOT NULL DEFAULT 'auto'"], // auto · expreso · aviso · no (autorización de datos personales)
  ["mark_read", "INTEGER NOT NULL DEFAULT 1"], // 1 = marca como leído al responder · 0 = deja como no leído
  ["lead_keywords", "TEXT NOT NULL DEFAULT ''"], // frases extra que identifican a un cliente nuevo (una por línea)
  ["kapso_pause", "TEXT"],                      // Kapso pausó los envíos (sin créditos, tope de gasto…): texto para el panel
  ["kapso_pause_at", "TEXT"],
  ["archived_at", "TEXT"],                      // cliente archivado: oculto, apagado y con el número liberado
  ["archived_phone", "TEXT"],                   // Phone Number ID que tenía al archivarlo (para restaurarlo)
  ["instructions", "TEXT NOT NULL DEFAULT ''"],  // indicaciones del propio negocio: cómo debe responder el asistente
  ["links", "TEXT NOT NULL DEFAULT '[]'"],       // enlaces que el asistente puede compartir (JSON [{label,url}])
  ["catalog_id", "TEXT"],                       // catálogo de productos de Meta (Commerce Manager) conectado al WhatsApp
  ["catalog_synced_at", "TEXT"],
] as const) {
  if (!tenantCols.includes(col)) db.exec(`ALTER TABLE tenants ADD COLUMN ${col} ${def}`);
}

// Clientes que el negocio ya atendía antes de conectar el asistente (historial sincronizado por la coexistencia)
const contactCols = (db.prepare("PRAGMA table_info(contacts)").all() as { name: string }[]).map((c) => c.name);
if (!contactCols.includes("known_before")) db.exec("ALTER TABLE contacts ADD COLUMN known_before INTEGER NOT NULL DEFAULT 0");
if (!contactCols.includes("known_checked")) db.exec("ALTER TABLE contacts ADD COLUMN known_checked INTEGER NOT NULL DEFAULT 0"); // ya se consultó su historial
if (!contactCols.includes("lead_source")) db.exec("ALTER TABLE contacts ADD COLUMN lead_source TEXT"); // de dónde llegó el cliente nuevo (Instagram, anuncio…)
if (!contactCols.includes("from_ad")) db.exec("ALTER TABLE contacts ADD COLUMN from_ad INTEGER NOT NULL DEFAULT 0");             // llegó desde un anuncio de Facebook/Instagram

// Archivos de los mensajes (foto, audio, documento): se guarda el id de Meta para verlos desde el panel
const msgCols = (db.prepare("PRAGMA table_info(messages)").all() as { name: string }[]).map((c) => c.name);
if (!msgCols.includes("media_id")) db.exec("ALTER TABLE messages ADD COLUMN media_id TEXT");
if (!msgCols.includes("media_mime")) db.exec("ALTER TABLE messages ADD COLUMN media_mime TEXT");

// ---------- Tipos ----------
export interface Tenant {
  id: string;
  name: string;
  business_type: string;
  phone_number_id: string | null;
  waba_id: string | null;
  access_token_enc: string | null;
  agent_name: string;
  tone: string;
  knowledge: string;
  instructions?: string;
  links?: string;
  catalog_id?: string | null;
  catalog_synced_at?: string | null;
  business_hours: string;
  address: string;
  website: string;
  privacy_url: string;
  notify_webhook: string;
  portal_key_hash: string | null;
  wa_pin_enc: string | null;
  coexistence: number;
  connected_via: string | null;
  provider: string | null;
  model: string | null;
  effort: string | null;
  active: number;
  created_at: string;
}

export interface Contact {
  id: number;
  tenant_id: string;
  wa_id: string;
  profile_name: string | null;
  full_name: string | null;
  email: string | null;
  city: string | null;
  interest: string | null;
  consent_at: string | null;
  opted_out_at: string | null;
  bot_paused: number;
  last_inbound_at: string | null;
  created_at: string;
}

export interface MessageRow {
  id: number;
  tenant_id: string;
  contact_id: number;
  direction: "in" | "out";
  sender: "contact" | "bot" | "human" | "system";
  type: string;
  body: string;
  wa_message_id: string | null;
  status: string | null;
  media_id?: string | null;
  media_mime?: string | null;
  created_at: string;
}

// ---------- Tenants ----------
export const tenants = {
  byPhoneNumberId(phoneNumberId: string): Tenant | undefined {
    return db.prepare("SELECT * FROM tenants WHERE phone_number_id = ?").get(phoneNumberId) as Tenant | undefined;
  },
  get(id: string): Tenant | undefined {
    return db.prepare("SELECT * FROM tenants WHERE id = ?").get(id) as Tenant | undefined;
  },
  byPortalKeyHash(hash: string): Tenant | undefined {
    return db.prepare("SELECT * FROM tenants WHERE portal_key_hash = ?").get(hash) as Tenant | undefined;
  },
  /** Clientes vigentes (sin los archivados). */
  list(): Tenant[] {
    return db.prepare("SELECT * FROM tenants WHERE archived_at IS NULL ORDER BY created_at DESC").all() as Tenant[];
  },
  listArchived(): Tenant[] {
    return db.prepare("SELECT * FROM tenants WHERE archived_at IS NOT NULL ORDER BY archived_at DESC").all() as Tenant[];
  },
  accessToken(t: Tenant): string {
    if (!t.access_token_enc) throw new Error(`El cliente ${t.id} no tiene token de WhatsApp configurado`);
    return decrypt(t.access_token_enc);
  },
  upsert(input: Partial<Omit<Tenant, "access_token_enc">> & { id: string; access_token?: string }): Tenant {
    const existing = tenants.get(input.id);
    const fields: Record<string, unknown> = { ...input };
    delete fields.access_token;
    if (input.access_token) fields.access_token_enc = encrypt(input.access_token);
    if (fields.phone_number_id === "") fields.phone_number_id = null;
    if (!existing) {
      if (!fields.name) throw new Error("El nombre del cliente es obligatorio");
      if (!fields.phone_number_id) fields.phone_number_id = null;
      const cols = Object.keys(fields);
      db.prepare(`INSERT INTO tenants (${cols.join(",")}) VALUES (${cols.map((c) => "@" + c).join(",")})`).run(fields);
    } else {
      delete fields.id;
      const cols = Object.keys(fields);
      if (cols.length) {
        db.prepare(`UPDATE tenants SET ${cols.map((c) => `${c} = @${c}`).join(", ")} WHERE id = @id`).run({
          ...fields,
          id: input.id,
        });
      }
    }
    return tenants.get(input.id)!;
  },
};

export const TENANT_EDITABLE_FIELDS = [
  "name", "business_type", "phone_number_id", "waba_id", "agent_name", "tone", "knowledge",
  "business_hours", "address", "website", "privacy_url", "notify_webhook", "provider", "model", "effort", "active",
] as const;

// ---------- Contactos ----------
export const contacts = {
  upsert(tenantId: string, waId: string, profileName?: string): Contact {
    db.prepare(
      `INSERT INTO contacts (tenant_id, wa_id, profile_name) VALUES (?, ?, ?)
       ON CONFLICT(tenant_id, wa_id) DO UPDATE SET profile_name = COALESCE(excluded.profile_name, profile_name)`,
    ).run(tenantId, waId, profileName ?? null);
    return contacts.find(tenantId, waId)!;
  },
  find(tenantId: string, waId: string): Contact | undefined {
    return db.prepare("SELECT * FROM contacts WHERE tenant_id = ? AND wa_id = ?").get(tenantId, waId) as
      | Contact
      | undefined;
  },
  get(id: number): Contact | undefined {
    return db.prepare("SELECT * FROM contacts WHERE id = ?").get(id) as Contact | undefined;
  },
  update(id: number, patch: Partial<Contact>): void {
    const cols = Object.keys(patch);
    if (!cols.length) return;
    db.prepare(`UPDATE contacts SET ${cols.map((c) => `${c} = @${c}`).join(", ")} WHERE id = @id`).run({ ...patch, id });
  },
  touchInbound(id: number): void {
    db.prepare("UPDATE contacts SET last_inbound_at = datetime('now') WHERE id = ?").run(id);
  },
  listForTenant(tenantId: string) {
    return db
      .prepare(
        `SELECT c.*, lm.body AS last_message, lm.created_at AS last_at, lm.id AS last_id, lm.direction AS last_dir,
                lm.sender AS last_sender, lm.status AS last_status,
                (SELECT direction FROM messages m2 WHERE m2.contact_id = c.id AND m2.sender != 'system' ORDER BY m2.id DESC LIMIT 1) AS last_real_dir,
                (SELECT COUNT(*) FROM handoffs h WHERE h.contact_id = c.id AND h.resolved_at IS NULL) AS open_handoffs,
                (SELECT GROUP_CONCAT(label) FROM contact_labels l WHERE l.contact_id = c.id AND l.resolved_at IS NULL) AS labels
         FROM contacts c
         LEFT JOIN messages lm ON lm.id = (SELECT id FROM messages m WHERE m.contact_id = c.id ORDER BY m.id DESC LIMIT 1)
         WHERE c.tenant_id = ? AND lm.id IS NOT NULL ORDER BY lm.id DESC LIMIT 500`,
      )
      .all(tenantId);
  },
};

// ---------- Mensajes ----------
export const messages = {
  /** Devuelve false si el mensaje ya existía (Meta reintenta webhooks: evita respuestas duplicadas). */
  insert(m: Omit<MessageRow, "id" | "created_at" | "status"> & { status?: string | null }): boolean {
    const res = db
      .prepare(
        `INSERT OR IGNORE INTO messages (tenant_id, contact_id, direction, sender, type, body, wa_message_id, status, media_id, media_mime)
         VALUES (@tenant_id, @contact_id, @direction, @sender, @type, @body, @wa_message_id, @status, @media_id, @media_mime)`,
      )
      .run({ status: null, media_id: null, media_mime: null, ...m });
    return res.changes > 0;
  },
  recent(contactId: number, limit: number): MessageRow[] {
    const rows = db
      .prepare("SELECT * FROM messages WHERE contact_id = ? ORDER BY id DESC LIMIT ?")
      .all(contactId, limit) as MessageRow[];
    return rows.reverse();
  },
  updateStatus(waMessageId: string, status: string): void {
    db.prepare("UPDATE messages SET status = ? WHERE wa_message_id = ?").run(status, waMessageId);
  },
};

// ---------- Citas y escalamientos ----------
export const appointments = {
  create(a: {
    tenant_id: string; contact_id: number; patient_name: string; document_id?: string;
    service: string; preferred_date?: string; notes?: string;
  }): number {
    const res = db
      .prepare(
        `INSERT INTO appointments (tenant_id, contact_id, patient_name, document_id, service, preferred_date, notes)
         VALUES (@tenant_id, @contact_id, @patient_name, @document_id, @service, @preferred_date, @notes)`,
      )
      .run({ document_id: null, preferred_date: null, notes: null, ...a });
    return Number(res.lastInsertRowid);
  },
  listForTenant(tenantId: string) {
    return db
      .prepare(
        `SELECT a.*, c.wa_id FROM appointments a JOIN contacts c ON c.id = a.contact_id
         WHERE a.tenant_id = ? ORDER BY a.id DESC LIMIT 500`,
      )
      .all(tenantId);
  },
  setStatus(id: number, tenantId: string, status: string): void {
    db.prepare("UPDATE appointments SET status = ? WHERE id = ? AND tenant_id = ?").run(status, id, tenantId);
  },
};

export const handoffs = {
  create(tenantId: string, contactId: number, reason: string, urgent: boolean): number {
    const res = db
      .prepare("INSERT INTO handoffs (tenant_id, contact_id, reason, urgent) VALUES (?, ?, ?, ?)")
      .run(tenantId, contactId, reason, urgent ? 1 : 0);
    return Number(res.lastInsertRowid);
  },
  openForTenant(tenantId: string) {
    return db
      .prepare(
        `SELECT h.*, c.wa_id, COALESCE(c.full_name, c.profile_name) AS name FROM handoffs h
         JOIN contacts c ON c.id = h.contact_id WHERE h.tenant_id = ? AND h.resolved_at IS NULL ORDER BY h.urgent DESC, h.id DESC`,
      )
      .all(tenantId);
  },
  resolveForContact(contactId: number): void {
    db.prepare("UPDATE handoffs SET resolved_at = datetime('now') WHERE contact_id = ? AND resolved_at IS NULL").run(
      contactId,
    );
  },
};

export function stats(tenantId: string) {
  const one = (sql: string) => (db.prepare(sql).get(tenantId) as { n: number }).n;
  return {
    contacts: one("SELECT COUNT(*) n FROM contacts WHERE tenant_id = ?"),
    messages_today: one(
      "SELECT COUNT(*) n FROM messages WHERE tenant_id = ? AND created_at >= date('now')",
    ),
    bot_replies_today: one(
      "SELECT COUNT(*) n FROM messages WHERE tenant_id = ? AND sender = 'bot' AND created_at >= date('now')",
    ),
    pending_appointments: one("SELECT COUNT(*) n FROM appointments WHERE tenant_id = ? AND status = 'pendiente'"),
    open_handoffs: one("SELECT COUNT(*) n FROM handoffs WHERE tenant_id = ? AND resolved_at IS NULL"),
  };
}

// ---------- Consumo de IA por cliente y mes (para calcular costos y rentabilidad) ----------
db.exec(`
CREATE TABLE IF NOT EXISTS ai_usage (
  tenant_id     TEXT NOT NULL,
  month         TEXT NOT NULL,             -- AAAA-MM
  provider      TEXT NOT NULL,
  requests      INTEGER NOT NULL DEFAULT 0,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, month, provider)
);
`);

export const aiUsage = {
  add(tenantId: string, provider: string, input: number, output: number): void {
    const month = new Date().toLocaleDateString("en-CA", { timeZone: "America/Bogota" }).slice(0, 7);
    db.prepare(
      `INSERT INTO ai_usage (tenant_id, month, provider, requests, input_tokens, output_tokens) VALUES (?, ?, ?, 1, ?, ?)
       ON CONFLICT(tenant_id, month, provider) DO UPDATE SET requests = requests + 1,
         input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens`,
    ).run(tenantId, month, provider, Math.max(0, input | 0), Math.max(0, output | 0));
  },
  /** Consumo del mes actual y conversaciones (contactos distintos que escribieron este mes). */
  thisMonth(tenantId: string) {
    const month = new Date().toLocaleDateString("en-CA", { timeZone: "America/Bogota" }).slice(0, 7);
    const u = db
      .prepare(
        "SELECT COALESCE(SUM(requests),0) r, COALESCE(SUM(input_tokens),0) i, COALESCE(SUM(output_tokens),0) o FROM ai_usage WHERE tenant_id = ? AND month = ?",
      )
      .get(tenantId, month) as { r: number; i: number; o: number };
    const conv = db
      .prepare(
        "SELECT COUNT(DISTINCT contact_id) n FROM messages WHERE tenant_id = ? AND direction = 'in' AND created_at >= ?",
      )
      .get(tenantId, month + "-01") as { n: number };
    return { month, requests: u.r, input_tokens: u.i, output_tokens: u.o, conversations: conv.n };
  },
};

// ---------- Sesiones del panel (inicio con PIN) ----------
db.exec(`
CREATE TABLE IF NOT EXISTS admin_sessions (
  token_hash TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL,
  ip         TEXT
);
`);

export const adminSessions = {
  create(tokenHash: string, days: number, ip: string): void {
    db.prepare("DELETE FROM admin_sessions WHERE expires_at < datetime('now')").run();
    db.prepare(`INSERT INTO admin_sessions (token_hash, expires_at, ip) VALUES (?, datetime('now', ?), ?)`).run(
      tokenHash, `+${days} days`, ip,
    );
  },
  valid(tokenHash: string): boolean {
    return !!db.prepare("SELECT 1 FROM admin_sessions WHERE token_hash = ? AND expires_at > datetime('now')").get(tokenHash);
  },
  remove(tokenHash: string): void {
    db.prepare("DELETE FROM admin_sessions WHERE token_hash = ?").run(tokenHash);
  },
  removeAll(): void {
    db.prepare("DELETE FROM admin_sessions").run();
  },
};
