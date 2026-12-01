/** WhatsApp usa *negrita* con un asterisco; los modelos a veces escriben **negrita** (Markdown). */
export function toWhatsAppFormat(text: string): string {
  return text.replace(/\*\*(.+?)\*\*/g, "*$1*").replace(/^#{1,6}\s+(.+)$/gm, "*$1*");
}
