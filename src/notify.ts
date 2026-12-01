import type { Tenant } from "./db.js";

/**
 * Avisa al equipo del cliente (citas nuevas, leads, escalamientos) enviando un POST JSON
 * a la URL configurada: n8n, Make, Zapier, Google Apps Script, Slack, CRM, etc.
 */
export async function notifyTeam(tenant: Tenant, event: string, data: Record<string, unknown>): Promise<void> {
  console.log(`[${tenant.id}] ${event}`, data);
  if (!tenant.notify_webhook) return;
  try {
    await fetch(tenant.notify_webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event, tenant: tenant.id, tenant_name: tenant.name, at: new Date().toISOString(), data }),
      signal: AbortSignal.timeout(5000),
    });
  } catch (e) {
    console.warn(`[${tenant.id}] no se pudo notificar ${event}:`, (e as Error).message);
  }
}
