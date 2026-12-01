/**
 * Construye la landing ESTÁTICA (carpeta site/) para publicarla en Vercel u otro hosting estático.
 *
 * Variables opcionales (en Vercel: Project Settings → Environment Variables):
 *   BIOAGENTE_API_URL  URL del servidor de BioAgente (ej: https://app.tudominio.com).
 *                      Con ella la landing usa la demo en vivo, guarda los prospectos y toma
 *                      los textos/fotos/planes que edites en el panel. Sin ella funciona con
 *                      los valores por defecto y el formulario abre WhatsApp.
 *   AGENCY_NAME, AGENCY_WHATSAPP, AGENCY_EMAIL, AGENCY_CITY  datos de la agencia por defecto.
 *   GEMINI_API_KEY     activa la demo en vivo con IA en la propia Vercel (función api/demo.ts).
 *   META_PIXEL_ID      Píxel de Meta: mide Contact (clic a WhatsApp), Lead (formulario) y PruebaDemo.
 */
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_SITE } from "../src/site-defaults.ts";
import { publicSectors } from "../src/sectors.ts";

const out = "site";
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });

const api = (process.env.BIOAGENTE_API_URL ?? "").trim().replace(/\/+$/, "");
if (api && !/^https:\/\//.test(api) && !/^http:\/\/localhost/.test(api)) {
  throw new Error("BIOAGENTE_API_URL debe empezar por https://");
}

const s = DEFAULT_SITE;
const data = {
  agency_name: process.env.AGENCY_NAME || s.agency_name,
  agency_whatsapp: (process.env.AGENCY_WHATSAPP || s.agency_whatsapp).replace(/\D/g, ""),
  agency_email: process.env.AGENCY_EMAIL || s.agency_email,
  agency_city: process.env.AGENCY_CITY || s.agency_city,
  hero_title: s.hero_title,
  hero_subtitle: s.hero_subtitle,
  hero_image: "",
  logos: [],
  gallery: [],
  testimonials: [],
  plans: s.plans,
  sector_images: {},
  section_images: {},
  // Demo en vivo: con servidor usa su API; sin servidor, la función de Vercel api/demo (requiere GEMINI_API_KEY)
  demo_live: !api && !!process.env.GEMINI_API_KEY,
  demo_url: !api && process.env.GEMINI_API_KEY ? "/api/demo" : "",
  sectors: publicSectors(),
};
fs.writeFileSync(path.join(out, "site-data.json"), JSON.stringify(data));

const esc = (v: string) => v.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
// Píxel de Meta (opcional) para medir y optimizar las campañas
const pixelId = (process.env.META_PIXEL_ID ?? "").replace(/\D/g, "");
const pixel = pixelId
  ? `<script>!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');fbq('init','${pixelId}');fbq('track','PageView');</script>`
  : "";

// URL pública absoluta (WhatsApp exige la imagen de vista previa con URL completa)
// (no se usa la URL de cada despliegue de Vercel: puede estar protegida con inicio de sesión y WhatsApp no vería la imagen)
const siteUrl = (process.env.SITE_URL || "https://bioagente.vercel.app").replace(/\/+$/, "");
const html = fs
  .readFileSync("public/landing.html", "utf8")
  .replaceAll("__SITE_URL__", siteUrl)
  .replace("<!--META_PIXEL-->", pixel)
  .replace("<head>", `<head>\n<meta name="bioagente-api" content="${esc(api)}">`);
fs.writeFileSync(path.join(out, "index.html"), html);
if (fs.existsSync("public/assets")) fs.cpSync("public/assets", path.join(out, "assets"), { recursive: true });

console.log(`Landing estática lista en ${out}/ ${api ? `(servidor: ${api})` : "(sin servidor: modo independiente)"}`);
