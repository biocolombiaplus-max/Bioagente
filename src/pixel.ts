/**
 * Píxel de Meta en las landings que sirve este servidor (/ y /laboratorio).
 * El ID se pone en el panel (Landing › ID del Píxel) o en la variable META_PIXEL_ID.
 * El mismo ID lo usa la API de Conversiones (capi.ts) para deduplicar eventos.
 */
import { site } from "./agency.js";

export function pixelId(): string {
  const fromPanel = String(site.get().meta_pixel_id ?? "").replace(/\D/g, "");
  return fromPanel || (process.env.META_PIXEL_ID ?? "").replace(/\D/g, "");
}

export function pixelSnippet(id = pixelId()): string {
  if (!id) return "";
  return `<script>!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');fbq('init','${id}');fbq('track','PageView');</script>`
    + `<noscript><img height="1" width="1" style="display:none" alt="" src="https://www.facebook.com/tr?id=${id}&ev=PageView&noscript=1"></noscript>`;
}

/** Pone el Píxel donde la página tiene la marca <!--META_PIXEL-->. */
export const withPixel = (html: string) => html.replace("<!--META_PIXEL-->", pixelSnippet());
