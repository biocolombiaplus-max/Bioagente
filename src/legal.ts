/**
 * Marco de protección de datos por país (Colombia, Venezuela, Ecuador, México) y cómo trata Meta los datos
 * en la API oficial de WhatsApp. Se usa en propuestas, contratos y en las reglas del asistente.
 * Textos informativos: no reemplazan la asesoría legal de cada cliente.
 */
export type Country = "CO" | "VE" | "EC" | "MX";

export interface Law {
  country: string;
  laws: string;          // normas principales
  authority: string;     // autoridad de control
  health: string;        // datos de salud
  clinical: string;      // historia / expediente clínico
  emergency: string;     // línea de emergencias
  short: string;         // nombre corto para mostrar
}

export const LAWS: Record<Country, Law> = {
  CO: {
    short: "Ley 1581 de 2012 (Habeas Data)",
    country: "Colombia",
    laws: "Ley Estatutaria 1581 de 2012 (Habeas Data) y Decreto 1377 de 2013, compilado en el Decreto 1074 de 2015",
    authority: "Superintendencia de Industria y Comercio (SIC)",
    health: "Los datos de salud son datos sensibles: solo se tratan con autorización explícita del titular, a quien se informa que no está obligado a entregarlos, y ninguna atención se condiciona a que los entregue",
    clinical: "La historia clínica es un documento privado y sometido a reserva, que solo conocen terceros con autorización del paciente o en los casos previstos por la ley (Ley 23 de 1981 y Resolución 1995 de 1999)",
    emergency: "123",
  },
  VE: {
    short: "Constitución de Venezuela, art. 28 y 60",
    country: "Venezuela",
    laws: "Constitución de la República Bolivariana de Venezuela, artículos 28 (habeas data) y 60 (honor, vida privada e intimidad)",
    authority: "No existe una autoridad especializada: los derechos se ejercen ante los tribunales mediante la acción de habeas data",
    health: "La información de salud se trata como información íntima y confidencial, con el consentimiento de la persona y solo para la finalidad informada",
    clinical: "La información clínica está protegida por el secreto profesional y el derecho a la intimidad del paciente",
    emergency: "911",
  },
  EC: {
    short: "Ley Orgánica de Protección de Datos de Ecuador",
    country: "Ecuador",
    laws: "Ley Orgánica de Protección de Datos Personales (2021) y su Reglamento General (Decreto Ejecutivo 904 de 2023)",
    authority: "Superintendencia de Protección de Datos Personales (SPDP)",
    health: "Los datos de salud son una categoría especial de datos personales: requieren consentimiento del titular y medidas de seguridad reforzadas",
    clinical: "La historia clínica es confidencial y solo se comparte con autorización del paciente o por mandato legal",
    emergency: "911",
  },
  MX: {
    short: "LFPDPPP de México (2025)",
    country: "México",
    laws: "Ley Federal de Protección de Datos Personales en Posesión de los Particulares (publicada en el DOF el 20 de marzo de 2025)",
    authority: "Secretaría Anticorrupción y Buen Gobierno",
    health: "Los datos de salud son datos personales sensibles: requieren aviso de privacidad y consentimiento expreso del titular",
    clinical: "El expediente clínico es confidencial (NOM-004-SSA3-2012) y solo se comparte con autorización del paciente o por mandato legal",
    emergency: "911",
  },
};

/** País elegido para el cliente; si no tiene, se deduce de su WhatsApp. */
export function clientCountry(b: { country?: string | null; contact_phone?: string | null; currency?: string | null } | undefined): Country {
  const c = String(b?.country ?? "").toUpperCase();
  return (["CO", "VE", "EC", "MX"].includes(c) ? c : countryOf(b?.contact_phone, b?.currency)) as Country;
}

/** País del cliente según el código de su WhatsApp (o la moneda como respaldo). */
export function countryOf(phone?: string | null, currency?: string | null): Country {
  const pre = /^([A-Z]{2})\./.exec(String(phone ?? ""))?.[1]; // ID de usuario (BSUID): empieza con el país, p. ej. "CO."
  if (pre && ["CO", "VE", "EC", "MX"].includes(pre)) return pre as Country;
  const d = String(phone ?? "").replace(/\D/g, "");
  if (d.startsWith("593") || /^57(0?9\d{8})$/.test(d) || (d.length === 9 && d.startsWith("9"))) return "EC"; // incluye Ecuador guardado con +57 por error
  if (/^57(0?4\d{9})$/.test(d)) return "VE";
  if (d.startsWith("58") && d.length >= 11) return "VE";
  if (d.startsWith("52") && d.length >= 12) return "MX";
  if (d.startsWith("57") || (d.length === 10 && d.startsWith("3"))) return "CO";
  return currency === "USD" ? "VE" : "CO";
}

/** Métodos de pago por país cuando la agencia no escribió los suyos en el panel (sin datos de cuentas). */
export const PAYMENT_DEFAULTS: Record<Country, string> = {
  CO: "",
  VE: "💛 *Binance Pay* (USDT)\n💜 *Zinli*\n💳 *Tarjeta de débito o crédito internacional* (emitida por un banco fuera de Venezuela)\n📲 Al aceptar te enviamos por WhatsApp los datos para pagar.",
  EC: "🅿️ *PayPal*\n💳 *Tarjeta de débito o crédito* habilitada para pagos internacionales\n📲 Al aceptar te enviamos por WhatsApp el enlace de pago.",
  MX: "🅿️ *PayPal* (con tu saldo o con tu tarjeta de débito o crédito)\n📲 Al aceptar te enviamos por WhatsApp el enlace de pago.",
};

/** Cómo pagar según el país: lo escrito en el panel para ese país; si no hay, los métodos del país (Colombia usa las instrucciones generales). */
export function paymentText(st: { payment_instructions?: string; payment_co?: string; payment_ve?: string; payment_ec?: string; payment_mx?: string }, country: Country): string {
  const own = String((st as Record<string, unknown>)["payment_" + country.toLowerCase()] ?? "").trim();
  if (own) return own;
  return (country === "CO" ? String(st.payment_instructions ?? "").trim() : PAYMENT_DEFAULTS[country]) || String(st.payment_instructions ?? "").trim();
}

/** Documento de identidad / tributario habitual en cada país. */
export const DOC_LABEL: Record<Country, string> = { CO: "Cédula o NIT", VE: "Cédula o RIF", EC: "Cédula o RUC", MX: "RFC o CURP" };
export const FLAG: Record<Country, string> = { CO: "🇨🇴", VE: "🇻🇪", EC: "🇪🇨", MX: "🇲🇽" };

/** Norma de comercio electrónico que da validez a la aceptación en línea. */
export const E_SIGNATURE: Record<Country, string> = {
  CO: "la Ley 527 de 1999",
  VE: "el Decreto con Fuerza de Ley sobre Mensajes de Datos y Firmas Electrónicas",
  EC: "la Ley de Comercio Electrónico, Firmas Electrónicas y Mensajes de Datos",
  MX: "el Código de Comercio en materia de comercio electrónico",
};

/** Cómo trata Meta los datos en la API oficial de WhatsApp (documentación de Meta para desarrolladores). */
export const META_DATA = [
  "Meta actúa como <b>encargado del tratamiento</b> (proveedor de servicio) de la API oficial de WhatsApp: usa los mensajes solo para entregarlos según las instrucciones del negocio y no los usa para elegir los anuncios que ve una persona.",
  "Los mensajes se guardan <b>cifrados</b> y por un <b>máximo de 30 días</b>, solo para funciones básicas como reintentar entregas.",
  "Se procesan en centros de datos de Meta, que pueden estar fuera del país; Meta ofrece además almacenamiento local en algunos países.",
];

export interface DataTermsInput { country: Country; health: boolean; place: string; who: string }

/** Cláusula de protección de datos para el contrato (texto plano). */
export function contractDataClause({ country, health }: DataTermsInput): string {
  const L = LAWS[country];
  return [
    `PROTECCIÓN DE DATOS PERSONALES Y CONFIDENCIALIDAD. EL CLIENTE es el Responsable del tratamiento de los datos de las personas que escriben a su línea de WhatsApp y EL PRESTADOR actúa como Encargado: los trata únicamente para prestar el servicio, según las instrucciones de EL CLIENTE y conforme a ${L.laws}. EL PRESTADOR no vende, cede ni usa esos datos para fines propios, limita el acceso a las personas que lo requieren para el servicio, aplica medidas de seguridad como cifrado y control de acceso, informará sin demora cualquier incidente de seguridad y, al terminar el contrato, eliminará o devolverá los datos a solicitud de EL CLIENTE, salvo los que deba conservar por ley. Para operar el servicio intervienen subencargados tecnológicos (Meta Platforms como proveedor de la API oficial de WhatsApp, el proveedor tecnológico de conexión, proveedores de inteligencia artificial y de alojamiento en la nube), algunos ubicados fuera de ${L.country}, lo que EL CLIENTE autoriza con las garantías exigidas por la ley. El asistente solicita la autorización de las personas antes de pedir sus datos e informa la política de tratamiento de datos de EL CLIENTE, quien es responsable de publicarla.`,
    health
      ? `PARÁGRAFO – CONFIDENCIALIDAD DE LA INFORMACIÓN CLÍNICA. Por tratarse del sector salud, ${L.health.charAt(0).toLowerCase() + L.health.slice(1)}. ${L.clinical}. En consecuencia, el asistente no realiza diagnósticos, no interpreta resultados, no solicita ni divulga información clínica (diagnósticos, resultados, historia clínica o tratamientos) por WhatsApp, no confirma a terceros si una persona es paciente y remite las emergencias a la línea ${L.emergency}. Ninguna información clínica de los pacientes se divulga, comercializa ni se usa para fines distintos a la atención solicitada.`
      : "",
  ].filter(Boolean).join("\n\n");
}
