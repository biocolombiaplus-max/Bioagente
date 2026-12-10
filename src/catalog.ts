import dns from "node:dns/promises";
import net from "node:net";
import { db, type Tenant } from "./db.js";
import { wa } from "./whatsapp.js";

/**
 * Catálogo de productos del negocio: se sincroniza desde el catálogo de Meta (el mismo que se ve en WhatsApp Business)
 * o se carga a mano desde la app. El asistente lo usa para responder precios y enviar la foto de cada producto.
 */
db.exec(`
CREATE TABLE IF NOT EXISTS products (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id    TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  source       TEXT NOT NULL DEFAULT 'manual',  -- meta | manual
  retailer_id  TEXT NOT NULL,                   -- referencia / SKU
  name         TEXT NOT NULL,
  description  TEXT NOT NULL DEFAULT '',
  price        TEXT NOT NULL DEFAULT '',
  image_url    TEXT NOT NULL DEFAULT '',
  url          TEXT NOT NULL DEFAULT '',
  available    INTEGER NOT NULL DEFAULT 1,
  updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, retailer_id)
);
CREATE INDEX IF NOT EXISTS idx_products_tenant ON products(tenant_id);
`);

export interface Product {
  id: number;
  tenant_id: string;
  source: "meta" | "manual";
  retailer_id: string;
  name: string;
  description: string;
  price: string;
  image_url: string;
  url: string;
  available: number;
  updated_at: string;
}

export const MAX_PRODUCTS = 1000;
const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export const products = {
  list(tenantId: string): Product[] {
    return db.prepare("SELECT * FROM products WHERE tenant_id = ? ORDER BY available DESC, name COLLATE NOCASE").all(tenantId) as Product[];
  },
  count(tenantId: string): number {
    return (db.prepare("SELECT COUNT(*) n FROM products WHERE tenant_id = ?").get(tenantId) as { n: number }).n;
  },
  addManual(tenantId: string, p: { name: string; price?: string; description?: string; image_url?: string; url?: string; retailer_id?: string }): Product {
    if (products.count(tenantId) >= MAX_PRODUCTS) throw new Error(`Máximo ${MAX_PRODUCTS} productos`);
    const ref = (p.retailer_id || "").trim() || "P" + Date.now().toString(36).toUpperCase().slice(-6);
    db.prepare(`INSERT INTO products (tenant_id, source, retailer_id, name, description, price, image_url, url)
      VALUES (?, 'manual', ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, retailer_id) DO UPDATE SET name=excluded.name, description=excluded.description, price=excluded.price,
        image_url=excluded.image_url, url=excluded.url, source='manual', updated_at=datetime('now')`)
      .run(tenantId, ref, p.name, p.description ?? "", p.price ?? "", p.image_url ?? "", p.url ?? "");
    return db.prepare("SELECT * FROM products WHERE tenant_id = ? AND retailer_id = ?").get(tenantId, ref) as Product;
  },
  remove(tenantId: string, id: number): boolean {
    return db.prepare("DELETE FROM products WHERE tenant_id = ? AND id = ?").run(tenantId, id).changes > 0;
  },
  /** Busca por referencia exacta o, si no, por el nombre más parecido. */
  find(tenantId: string, query: string): Product | undefined {
    const q = String(query ?? "").trim();
    if (!q) return undefined;
    const exact = db.prepare("SELECT * FROM products WHERE tenant_id = ? AND lower(retailer_id) = lower(?)").get(tenantId, q.replace(/^ref\.?\s*/i, "")) as Product | undefined;
    if (exact) return exact;
    const words = norm(q).split(" ").filter((w) => w.length > 1);
    if (!words.length) return undefined;
    let best: Product | undefined, bestScore = 0;
    for (const p of products.list(tenantId)) {
      const hay = " " + norm(`${p.name} ${p.retailer_id}`) + " ";
      const hits = words.filter((w) => hay.includes(" " + w) || hay.includes(w + " ")).length;
      const score = hits / words.length + (norm(p.name) === norm(q) ? 1 : 0);
      if (score > bestScore) { best = p; bestScore = score; }
    }
    return bestScore >= 0.6 ? best : undefined;
  },
};

/** Sección del prompt con el catálogo (resumido para no gastar de más). */
export function catalogSection(t: Tenant): string {
  const list = products.list(t.id);
  if (!list.length) return "";
  const MAX = 150;
  const lines = list.slice(0, MAX).map((p) =>
    `• ref ${p.retailer_id} · ${p.name}${p.price ? ` · ${p.price}` : ""}${p.available ? "" : " · AGOTADO"}${p.image_url ? "" : " · (sin foto)"}${p.description ? ` — ${p.description.replace(/\s+/g, " ").slice(0, 110)}` : ""}`);
  return `
# Catálogo de productos (${list.length} producto${list.length === 1 ? "" : "s"})
${lines.join("\n")}${list.length > MAX ? `\n…y ${list.length - MAX} más: si preguntan por algo que no está en la lista, ofrece confirmarlo con el equipo.` : ""}
- Cuando el cliente pregunte por un producto, quiera verlo, pida fotos, "el catálogo" o precios, usa enviar_producto con la(s) referencia(s): le llega la FOTO con nombre y precio. Máximo 4 por mensaje; si pide "todo", envía los 3 o 4 más relevantes y pregunta qué busca para afinar.
- Después de enviar fotos, escribe UNA frase corta que avance la venta (talla, color, cantidad, ciudad de envío o separar el pedido). No repitas el nombre y el precio que ya van en la foto.
- No ofrezcas productos AGOTADOS como disponibles. Los precios y referencias son los de esta lista: nunca los inventes.
`;
}

/** Sincroniza el catálogo de Meta (Commerce Manager) conectado a la cuenta de WhatsApp del negocio. */
export async function syncCatalog(t: Tenant, catalogId?: string): Promise<{ catalog_id: string; catalog_name: string; count: number }> {
  let id = (catalogId || t.catalog_id || "").trim();
  let name = "";
  if (!id) {
    if (!t.waba_id) throw new Error("Tu WhatsApp aún no está conectado. Pide a tu agencia que lo conecte o escribe el ID del catálogo.");
    let r: any;
    try { r = await wa.graph(t, `/${t.waba_id}/product_catalogs?fields=id,name`); }
    catch (e) { throw new Error("No se pudo consultar el catálogo en Meta (" + (e as Error).message.slice(0, 160) + "). Escribe el ID del catálogo o pide a tu agencia que dé el permiso de catálogo."); }
    const c = r?.data?.[0];
    if (!c?.id) throw new Error("Tu WhatsApp no tiene un catálogo conectado. Créalo en WhatsApp Business (Herramientas → Catálogo) o en Commerce Manager y conéctalo; o agrega los productos a mano aquí.");
    id = String(c.id); name = String(c.name ?? "");
  }
  if (!/^\d{5,25}$/.test(id)) throw new Error("El ID del catálogo son solo números");
  const items: any[] = [];
  let after = "";
  for (let page = 0; page < 10 && items.length < MAX_PRODUCTS; page++) {
    let r: any;
    try {
      r = await wa.graph(t, `/${id}/products?fields=id,retailer_id,name,description,price,image_url,url,availability,visibility&limit=100${after ? `&after=${encodeURIComponent(after)}` : ""}`);
    } catch (e) {
      throw new Error("Meta no dejó leer los productos del catálogo (" + (e as Error).message.slice(0, 160) + "). Revisa que el catálogo esté compartido con la cuenta de WhatsApp.");
    }
    items.push(...(r?.data ?? []));
    after = r?.paging?.cursors?.after && r?.paging?.next ? r.paging.cursors.after : "";
    if (!after) break;
  }
  const visible = items.filter((p) => p && p.name && p.visibility !== "hidden" && p.visibility !== "staging");
  const tx = db.transaction(() => {
    db.prepare("DELETE FROM products WHERE tenant_id = ? AND source = 'meta'").run(t.id);
    const ins = db.prepare(`INSERT INTO products (tenant_id, source, retailer_id, name, description, price, image_url, url, available)
      VALUES (?, 'meta', ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(tenant_id, retailer_id) DO NOTHING`);
    for (const p of visible.slice(0, MAX_PRODUCTS)) {
      ins.run(t.id, String(p.retailer_id || p.id), String(p.name).slice(0, 200), String(p.description ?? "").slice(0, 1000),
        String(p.price ?? ""), String(p.image_url ?? ""), String(p.url ?? ""), p.availability && !/in stock|available/i.test(p.availability) ? 0 : 1);
    }
    db.prepare("UPDATE tenants SET catalog_id = ?, catalog_synced_at = datetime('now') WHERE id = ?").run(id, t.id);
  });
  tx();
  return { catalog_id: id, catalog_name: name, count: visible.length };
}

// ---------- Leer una página web para alimentar la información del asistente ----------
function privateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:")) return privateIp(v.slice(7));
  return v === "::1" || v === "::" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80");
}

export async function fetchPageText(raw: string): Promise<{ title: string; text: string }> {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new Error("Enlace inválido"); }
  if (!/^https?:$/.test(url.protocol)) throw new Error("Usa un enlace que empiece por https://");
  for (let hop = 0; hop < 4; hop++) {
    const addrs = await dns.lookup(url.hostname, { all: true }).catch(() => []);
    if (!addrs.length) throw new Error("No se encontró esa página");
    if (addrs.some((a) => privateIp(a.address))) throw new Error("Ese enlace no está permitido");
    const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000), headers: { "User-Agent": "Mozilla/5.0 (compatible; BioagenteBot/1.0)", Accept: "text/html,text/plain" } });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) { url = new URL(res.headers.get("location")!, url); continue; }
    if (!res.ok) throw new Error(`La página respondió con error ${res.status}`);
    const type = res.headers.get("content-type") ?? "";
    if (!/text\/(html|plain)|xhtml/.test(type)) throw new Error("Ese enlace no es una página de texto (si es un PDF o una imagen, copia el texto y pégalo)");
    const body = (await res.text()).slice(0, 1_500_000);
    if (/text\/plain/.test(type)) return { title: url.hostname, text: clean(body) };
    const title = (body.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? url.hostname).replace(/\s+/g, " ").trim();
    const desc = body.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)/i)?.[1] ?? "";
    const text = body
      .replace(/<(script|style|noscript|svg|iframe|template)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<(nav|footer)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi, "\n")
      .replace(/<li[^>]*>/gi, "• ")
      .replace(/<[^>]+>/g, " ");
    return { title: decode(title).slice(0, 120), text: clean(decode((desc ? desc + "\n" : "") + text)) };
  }
  throw new Error("La página redirige demasiadas veces");
}

const decode = (s: string) => s
  .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));

function clean(s: string): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of s.split("\n").map((l) => l.replace(/[ \t\r]+/g, " ").trim())) {
    if (line.length < 3 || seen.has(line)) continue;
    seen.add(line); out.push(line);
  }
  return out.join("\n").slice(0, 8000);
}
