/**
 * Valores por defecto de la landing (planes, textos). Sin dependencias de base de datos
 * para poder usarlos también al construir la versión estática que se publica en Vercel.
 */
export interface Plan {
  name: string;
  price: number;
  setup: number;
  conversations: number; // conversaciones IA incluidas por mes (0 = sin límite)
  price_usd: number;     // precio mensual en dólares (Venezuela, Ecuador, México)
  setup_usd: number;
  tagline: string;
  features: string[];
  highlight: boolean;
}
export interface SiteSettings {
  agency_name: string;
  agency_legal_name: string;
  agency_nit: string;
  agency_city: string;
  agency_whatsapp: string; // número para el botón "Hablar con un asesor" (con indicativo, sin +)
  agency_email: string;
  payment_instructions: string;
  // Cómo pagar según el país del cliente (si está vacío se usa payment_instructions)
  payment_co: string;
  payment_ve: string;
  payment_ec: string;
  payment_mx: string;
  hero_title: string;
  hero_subtitle: string;
  hero_image: string;
  logos: string[];
  gallery: string[];
  testimonials: { name: string; role: string; text: string; photo?: string }[];
  sector_images: Record<string, string>;   // foto por sector (si no hay, se usa la ilustración)
  section_images: Record<string, string>;  // fotos de secciones: como, control, cta
  // Landing para laboratorios clínicos (/laboratorio)
  lab_images: Record<string, string>;  // hero · recepcion · equipo · cta
  lab_gallery: string[];               // fotos de laboratorios reales (con autorización)
  lab_video: string;                   // enlace de YouTube, Vimeo o .mp4 con el video de la campaña
  lab_offer: string;                   // texto de la oferta (gatillo de urgencia)
  lab_offer_until: string;             // AAAA-MM-DD: hasta qué día va la oferta (vacío = sin cuenta regresiva)
  lab_offer_slots: number;             // cupos de la oferta (0 = no mostrar)
  lab_demo_live: boolean;              // demo con IA en /laboratorio (el visitante le escribe a "Sofi")
  meta_pixel_id: string;               // ID del Píxel de Meta para las landings (vacío = usa META_PIXEL_ID)
  plans: Plan[];
  demo_live: boolean;
  commission_sale: number;    // COP por venta cerrada (primer pago del cliente)
  commission_renewal: number; // COP por cada mensualidad pagada a tiempo
  cost_platform: number;       // COP al mes por cliente conectado (número en Kapso u otra plataforma)
  cost_meta_rate_co: number;   // USD por mensaje de servicio en Colombia (desde el mensaje 1.001)
  cost_meta_rate_intl: number; // USD por mensaje de servicio en otros países
  cost_meta_free: number;      // mensajes de servicio gratis por número al mes
  cost_meta_rate_marketing: number; // USD por plantilla de marketing (campañas)
}

export const DEFAULT_SITE: SiteSettings = {
  agency_name: "BioMarketing",
  agency_legal_name: "",
  agency_nit: "",
  agency_city: "Colombia",
  agency_whatsapp: "573505457420", // WhatsApp de ventas de Bioagente (Colombia)
  agency_email: "",
  payment_instructions: "Transferencia o Nequi a nombre de la agencia.",
  payment_co: "",
  payment_ve: "",
  payment_ec: "",
  payment_mx: "",
  hero_title: "Tu WhatsApp atendiendo y vendiendo 24/7 con inteligencia artificial",
  hero_subtitle:
    "Un asesor virtual que responde en segundos, agenda citas, toma pedidos y te pasa los clientes listos para cerrar. Con la API oficial de WhatsApp Business: sin riesgo de bloqueos por apps piratas.",
  hero_image: "",
  logos: [],
  gallery: [],
  testimonials: [],
  sector_images: {},
  section_images: {},
  lab_images: {},
  lab_gallery: [],
  lab_video: "",
  lab_offer: "Precio único de lanzamiento para los primeros laboratorios que se suscriban hoy.",
  lab_offer_until: "",
  lab_offer_slots: 2,
  lab_demo_live: true,
  meta_pixel_id: "",
  plans: [
    {
      name: "Esencial", price: 80000, setup: 150000, price_usd: 25, setup_usd: 45, conversations: 300, tagline: "Para empezar a automatizar", highlight: false,
      features: ["1 número de WhatsApp Business (API oficial)", "Respuestas con IA 24/7", "Preguntas frecuentes, precios y horarios", "Hasta 300 conversaciones al mes", "Panel de conversaciones", "Soporte por WhatsApp"],
    },
    {
      name: "Pro", price: 160000, setup: 250000, price_usd: 45, setup_usd: 70, conversations: 1000, tagline: "Ideal para crecer", highlight: true,
      features: ["Todo lo del plan Esencial", "Hasta 1.000 conversaciones al mes", "Agenda de citas / toma de pedidos", "Captura de clientes potenciales", "Pase a asesor humano con alertas", "Lectura de fotos y PDF", "Integración con Google Sheets / CRM"],
    },
    {
      name: "Premium", price: 350000, setup: 400000, price_usd: 95, setup_usd: 110, conversations: 3000, tagline: "Para empresas con alto volumen", highlight: false,
      features: ["Todo lo del plan Pro", "Hasta 3.000 conversaciones al mes", "Varias sedes o números", "Recordatorios y campañas con plantillas", "Reportes mensuales", "Entrenamiento continuo del agente", "Acompañamiento prioritario"],
    },
  ],
  demo_live: true,
  commission_sale: 50000,
  commission_renewal: 12000,
  cost_platform: 40000,
  cost_meta_rate_co: 0.0008,
  cost_meta_rate_intl: 0.01,
  cost_meta_free: 1000,
  cost_meta_rate_marketing: 0.0125,
};

