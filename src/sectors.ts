/**
 * Sectores que se muestran en la landing. Cada uno trae:
 * - una conversación guionizada que se reproduce como un WhatsApp real,
 * - preguntas frecuentes que el agente responde,
 * - un negocio de DEMOSTRACIÓN (ficticio) con su información para la prueba en vivo.
 */
export interface ScriptMsg {
  from: "user" | "bot";
  text: string;
  buttons?: string[];
  card?: { title: string; lines: string[] };
}
export interface Sector {
  id: string;
  name: string;
  icon: string;
  examples: string;
  demoBusiness: string;
  headline: string;
  benefits: string[];
  faqs: { q: string; a: string }[];
  script: ScriptMsg[];
  knowledge: string;
}

export const SECTORS: Sector[] = [
  {
    id: "salud",
    name: "Salud",
    icon: "🩺",
    examples: "Clínicas, IPS, laboratorios, consultorios, odontología",
    demoBusiness: "Clínica Vital (demo)",
    headline: "Agenda citas, explica la preparación de exámenes y deriva urgencias, 24/7.",
    benefits: [
      "Solicitudes de cita y toma de muestras sin filas en el teléfono",
      "Preparación de exámenes (ayunos, recolección) explicada al instante",
      "Autorización de datos personales (Ley 1581) antes de pedir información",
      "Emergencias: remite al 123 y alerta a tu equipo como URGENTE",
    ],
    faqs: [
      { q: "¿Necesito ayuno para el perfil lipídico?", a: "Sí, *12 horas de ayuno* y sin alcohol 72 horas antes. ¿Te agendo la toma de muestra? 🧪" },
      { q: "¿Atienden por EPS?", a: "Tenemos convenio con Sura, Sanitas y Nueva EPS. Trae la orden médica vigente y tu autorización." },
      { q: "¿Cuándo están mis resultados?", a: "Los resultados se entregan por correo o en el portal. Te comunico con un asesor para revisar tu caso 👩‍⚕️" },
    ],
    script: [
      { from: "user", text: "Hola, ¿cuánto vale el perfil lipídico? ¿Hay que ir en ayunas?" },
      { from: "bot", text: "¡Hola! 😊 Soy Sofi, asistente de *Clínica Vital*.\n\nEl *perfil lipídico* cuesta *$55.000* particular. Requiere *12 horas de ayuno* y no consumir alcohol 72 horas antes." },
      { from: "bot", text: "¿Quieres que te agende la toma de muestra?", buttons: ["Sí, agendar", "Toma a domicilio", "Otra consulta"] },
      { from: "user", text: "Sí, agendar 🙌" },
      { from: "bot", text: "Antes de tomar tus datos, ¿autorizas el tratamiento de tus datos personales según nuestra política de privacidad? 🔒", buttons: ["Sí, autorizo", "No"] },
      { from: "user", text: "Sí, autorizo. Soy Laura Gómez, el sábado temprano" },
      { from: "bot", text: "¡Listo, Laura! ✅", card: { title: "Solicitud de cita #1048", lines: ["🧪 Perfil lipídico", "📅 Sábado · 6:00–8:00 a.m.", "📍 Sede Laureles", "⏳ Ayuno de 12 horas"] } },
      { from: "bot", text: "Nuestro equipo te confirma en unos minutos por este chat. ¡Feliz día! 💚" },
    ],
    knowledge: `Clínica Vital (negocio de demostración), IPS y laboratorio en Medellín.
Horario: lunes a viernes 6:00 a.m.–6:00 p.m., sábados 7:00 a.m.–12:00 m. Toma de muestras hasta las 10:00 a.m.
Servicios y precios particulares: consulta medicina general $70.000; hemograma $25.000 (sin ayuno); glicemia $12.000 (ayuno 8–12 h); perfil lipídico $55.000 (ayuno 12 h, sin alcohol 72 h); uroanálisis $15.000 (primera orina de la mañana); paquete chequeo básico $120.000. Toma a domicilio +$20.000 en Medellín y Envigado.
Convenios: Sura, Sanitas, Nueva EPS (orden médica vigente + autorización). Resultados por correo o portal en 24 h; no se interpretan por WhatsApp.`,
  },
  {
    id: "confecciones",
    name: "Confecciones",
    icon: "👗",
    examples: "Marcas de ropa, maquila, uniformes, ropa al por mayor",
    demoBusiness: "Moda Andina (demo)",
    headline: "Atiende mayoristas y detal, envía catálogo, cotiza y toma pedidos solo.",
    benefits: [
      "Precios al detal y al por mayor según cantidad",
      "Tallas, colores y disponibilidad respondidos al instante",
      "Cotizaciones de uniformes y dotaciones empresariales",
      "Pedidos listos para tu equipo de despacho",
    ],
    faqs: [
      { q: "¿Venden al por mayor?", a: "¡Sí! Desde *12 unidades surtidas* tienes precio mayorista (hasta 35% de descuento). ¿Te envío el catálogo? 📲" },
      { q: "¿Qué tallas manejan?", a: "Manejamos de la *S a la XXL* y tallas plus en referencias seleccionadas." },
      { q: "¿Hacen envíos a otras ciudades?", a: "Enviamos a toda Colombia con Interrapidísimo y Servientrega. Pago contraentrega en ciudades principales 🚚" },
    ],
    script: [
      { from: "user", text: "Buenas, ¿venden al por mayor? Tengo una tienda en Pereira" },
      { from: "bot", text: "¡Hola! 👋 Bienvenida a *Moda Andina*.\n\nSí, desde *12 unidades surtidas* tienes precio mayorista, con hasta *35% de descuento* sobre el precio al detal." },
      { from: "bot", text: "¿Qué línea te interesa?", buttons: ["Blusas", "Jeans", "Conjuntos"] },
      { from: "user", text: "Jeans, unos 24 surtidos en tallas 6 a 14" },
      { from: "bot", text: "¡Excelente elección! 👖 Te preparé la cotización:", card: { title: "Cotización mayorista", lines: ["👖 24 jeans tiro alto surtidos", "📏 Tallas 6 a 14", "💲 $48.000 c/u → $1.152.000", "🚚 Envío a Pereira incluido"] } },
      { from: "bot", text: "¿Te reservo el pedido? Un asesor te confirma colores y forma de pago 🙌", buttons: ["Reservar pedido", "Ver catálogo"] },
    ],
    knowledge: `Moda Andina (negocio de demostración), fabricante de ropa femenina en Medellín (sector Guayabal).
Detal y mayor. Mayorista desde 12 unidades surtidas con 25%–35% de descuento según cantidad.
Precios detal / mayorista: blusas $59.000 / $39.000; jeans tiro alto $72.000 / $48.000; conjuntos deportivos $95.000 / $64.000.
Tallas S a XXL (jeans 4 a 16). Envíos a toda Colombia (Interrapidísimo, Servientrega), contraentrega en ciudades principales. Cambios hasta 15 días con etiqueta.
Uniformes y dotaciones empresariales: cotización con un asesor (mínimo 30 prendas).`,
  },
  {
    id: "calzado",
    name: "Calzado",
    icon: "👟",
    examples: "Fábricas de calzado, tiendas, marcas propias",
    demoBusiness: "Pasos Firmes (demo)",
    headline: "Responde tallas, referencias, cambios y envíos, y cierra ventas por WhatsApp.",
    benefits: [
      "Guía de tallas y horma explicada sin errores",
      "Fotos y referencias del catálogo a un clic",
      "Pedidos al por mayor para distribuidores",
      "Seguimiento de envíos y política de cambios",
    ],
    faqs: [
      { q: "¿La horma es grande o pequeña?", a: "Nuestra horma es *normal*. Si estás entre dos tallas, te recomendamos la mayor 👟" },
      { q: "¿Puedo cambiar la talla?", a: "Sí, tienes *30 días* para cambios de talla sin costo, con el calzado sin uso." },
      { q: "¿Venden a distribuidores?", a: "Claro, desde *12 pares* tienes precio de distribuidor. ¿Te paso el catálogo mayorista?" },
    ],
    script: [
      { from: "user", text: "Hola! los tenis blancos de la foto, ¿los tienen en 38?" },
      { from: "bot", text: "¡Hola! 😃 Sí, los *Urban White* están disponibles en talla *38*.\n\nSon en cuero sintético, suela antideslizante y horma normal." },
      { from: "bot", text: "Cuestan *$159.900* con envío gratis a toda Colombia 🚚", buttons: ["Comprar", "Ver más colores", "Guía de tallas"] },
      { from: "user", text: "Comprar. ¿Puedo pagar contraentrega en Cali?" },
      { from: "bot", text: "¡Sí! En Cali tenemos pago contraentrega 🙌 Tu pedido quedaría así:", card: { title: "Pedido #PF-2291", lines: ["👟 Urban White · Talla 38", "💲 $159.900 · Envío gratis", "📦 Llega en 2–3 días hábiles", "💵 Pago contraentrega"] } },
      { from: "bot", text: "Compárteme tu nombre y dirección para despacharlo hoy mismo 📦" },
    ],
    knowledge: `Pasos Firmes (negocio de demostración), fábrica de calzado en Bucaramanga con venta nacional.
Referencias: Urban White (tenis blancos) $159.900; Runner Pro $189.900; Botín Cuero Café $229.900; sandalia Brisa $89.900.
Tallas 34 a 44, horma normal; si está entre dos tallas, elegir la mayor. Envío gratis a toda Colombia en 2–4 días hábiles, contraentrega en ciudades principales.
Cambios de talla hasta 30 días sin uso. Distribuidores: desde 12 pares con 30% de descuento.`,
  },
  {
    id: "textil",
    name: "Textil",
    icon: "🧵",
    examples: "Telas, insumos, hilos, tejidos, estampados",
    demoBusiness: "Textiles del Valle (demo)",
    headline: "Cotiza telas por metro o rollo, muestra fichas técnicas y atiende confeccionistas.",
    benefits: [
      "Precios por metro y por rollo según volumen",
      "Fichas técnicas: composición, gramaje y ancho",
      "Muestras y cartas de color para confeccionistas",
      "Pedidos B2B organizados para tu bodega",
    ],
    faqs: [
      { q: "¿Venden por metro?", a: "Sí, desde *1 metro* al detal y precio especial por rollo (50 m aprox.) 🧵" },
      { q: "¿Qué composición tiene el antifluido?", a: "100% poliéster con acabado antifluido, 150 g/m², ancho 1,50 m. Ideal para uniformes médicos." },
      { q: "¿Envían muestras?", a: "Enviamos carta de colores y muestras físicas a confeccionistas. ¿A qué ciudad la enviamos?" },
    ],
    script: [
      { from: "user", text: "Buen día, necesito tela antifluido para uniformes, ¿precio por rollo?" },
      { from: "bot", text: "¡Buen día! 🧵 En *Textiles del Valle* tenemos *antifluido* 100% poliéster, 150 g/m², ancho 1,50 m." },
      { from: "bot", text: "Precio: *$14.500/metro* al detal y *$11.900/metro* por rollo (≈50 m). ¿Cuántos rollos necesitas?", buttons: ["1–5 rollos", "6–20 rollos", "Más de 20"] },
      { from: "user", text: "6 a 20, en azul petróleo y negro" },
      { from: "bot", text: "¡Perfecto! Hay disponibilidad en ambos colores ✅", card: { title: "Cotización B2B", lines: ["🧵 Antifluido 150 g/m²", "🎨 Azul petróleo y negro", "📦 6–20 rollos · $11.900/m", "🎁 Descuento adicional desde 10 rollos"] } },
      { from: "bot", text: "¿Te envío la ficha técnica y te comunico con un asesor comercial para cerrar? 🤝", buttons: ["Sí, por favor"] },
    ],
    knowledge: `Textiles del Valle (negocio de demostración), distribuidor de telas en Cali con despachos nacionales.
Antifluido 100% poliéster 150 g/m², ancho 1,50 m: $14.500/m detal, $11.900/m por rollo (≈50 m); 5% adicional desde 10 rollos.
Licra algodón 220 g/m²: $18.900/m; drill industrial: $12.500/m; jersey algodón peinado 30/1: $16.900/kg.
Colores: más de 25 en stock; carta de colores y muestras gratis a confeccionistas. Pedido mínimo por rollo: 1 rollo. Despacho en 24–48 h.`,
  },
  {
    id: "belleza",
    name: "Belleza y estética",
    icon: "💅",
    examples: "Spas, peluquerías, uñas, medicina estética",
    demoBusiness: "Glow Spa (demo)",
    headline: "Llena tu agenda: responde precios, reserva turnos y envía recordatorios.",
    benefits: [
      "Reservas de turnos sin perder clientas por responder tarde",
      "Precios y duración de cada servicio al instante",
      "Promociones y paquetes explicados con claridad",
      "Recordatorios para reducir inasistencias",
    ],
    faqs: [
      { q: "¿Cuánto vale el semipermanente?", a: "El semipermanente en manos cuesta *$45.000* y dura aprox. 1 hora 💅" },
      { q: "¿Tienen disponibilidad hoy?", a: "Déjame revisar con el equipo los turnos de hoy y te confirmo en un momento ⏱️" },
      { q: "¿Qué incluye la limpieza facial?", a: "Limpieza profunda, extracción, mascarilla e hidratación. 75 minutos por *$120.000* ✨" },
    ],
    script: [
      { from: "user", text: "Holi 💕 ¿cuánto vale la limpieza facial?" },
      { from: "bot", text: "¡Hola, hermosa! ✨ En *Glow Spa* la *limpieza facial profunda* cuesta *$120.000* (75 min): extracción, mascarilla e hidratación." },
      { from: "bot", text: "Esta semana tenemos *combo facial + cejas por $135.000* 😍", buttons: ["Reservar", "Ver combos"] },
      { from: "user", text: "Reservar el combo para el jueves en la tarde" },
      { from: "bot", text: "¡Me encanta! 💖 Te dejo la solicitud lista:", card: { title: "Reserva solicitada", lines: ["✨ Combo facial + cejas", "📅 Jueves · 3:00 p.m.", "💲 $135.000", "📍 Glow Spa El Poblado"] } },
      { from: "bot", text: "Te confirmamos en minutos. Llega 10 minutos antes y sin maquillaje 😉" },
    ],
    knowledge: `Glow Spa (negocio de demostración), spa en Medellín (El Poblado).
Horario: lunes a sábado 9:00 a.m.–7:00 p.m.
Servicios: limpieza facial profunda $120.000 (75 min); cejas diseño $35.000; semipermanente manos $45.000; pedicure spa $55.000; masaje relajante 60 min $140.000. Combo facial + cejas $135.000 esta semana.
Reservas con 10% de abono para domingos y festivos. Cancelaciones con 4 horas de anticipación.`,
  },
  {
    id: "restaurantes",
    name: "Restaurantes",
    icon: "🍔",
    examples: "Restaurantes, comidas rápidas, cafés, domicilios",
    demoBusiness: "La Parrilla Criolla (demo)",
    headline: "Toma domicilios y reservas, muestra el menú y nunca deja un pedido sin responder.",
    benefits: [
      "Menú y precios siempre actualizados",
      "Domicilios con dirección, pago y tiempo estimado",
      "Reservas para grupos y eventos",
      "Cero pedidos perdidos en horas pico",
    ],
    faqs: [
      { q: "¿Hacen domicilios?", a: "Sí 🛵 de 11:30 a.m. a 10:00 p.m., en un radio de 5 km. Domicilio $5.000." },
      { q: "¿Tienen menú del día?", a: "Sí, el *ejecutivo* cuesta $22.000 con sopa, principio, proteína, arroz y jugo 🍲" },
      { q: "¿Puedo reservar para 10 personas?", a: "¡Claro! ¿Para qué día y hora? Te reservo la mesa 🎉" },
    ],
    script: [
      { from: "user", text: "Buenas noches, ¿todavía hacen domicilios?" },
      { from: "bot", text: "¡Buenas noches! 🔥 Sí, en *La Parrilla Criolla* tomamos domicilios hasta las *10:00 p.m.*", buttons: ["Ver menú", "Pedir lo de siempre"] },
      { from: "user", text: "Una picada para 2 y dos limonadas de coco" },
      { from: "bot", text: "¡Delicioso! 😋 Tu pedido:", card: { title: "Pedido #3312", lines: ["🍖 Picada para 2 · $58.000", "🥥 2 limonadas de coco · $16.000", "🛵 Domicilio · $5.000", "💲 Total $79.000 · 35–45 min"] } },
      { from: "bot", text: "¿Me confirmas tu dirección y si pagas en efectivo, Nequi o datáfono? 🙌", buttons: ["Efectivo", "Nequi", "Datáfono"] },
    ],
    knowledge: `La Parrilla Criolla (negocio de demostración), restaurante en Bogotá (Chapinero).
Horario: 11:30 a.m.–10:00 p.m. todos los días. Domicilios en un radio de 5 km por $5.000, 35–45 min.
Menú: ejecutivo $22.000 (lunes a viernes); picada para 2 $58.000; churrasco $46.000; bandeja paisa $38.000; hamburguesa criolla $29.000; limonada de coco $8.000.
Pagos: efectivo, Nequi, datáfono. Reservas para grupos desde 8 personas con anticipación.`,
  },
  {
    id: "inmobiliaria",
    name: "Inmobiliarias",
    icon: "🏠",
    examples: "Inmobiliarias, constructoras, arriendos",
    demoBusiness: "Hogar Ideal Inmobiliaria (demo)",
    headline: "Filtra interesados, comparte inmuebles y agenda visitas mientras duermes.",
    benefits: [
      "Calificación de interesados por presupuesto y zona",
      "Requisitos de arriendo explicados al instante",
      "Agenda de visitas sin llamadas perdidas",
      "Prospectos listos para tus asesores",
    ],
    faqs: [
      { q: "¿Qué requisitos piden para arrendar?", a: "Estudio con *Fianzacrédito* o 2 codeudores con finca raíz. El estudio se aprueba en 24–48 h 🏠" },
      { q: "¿El canon incluye administración?", a: "Depende del inmueble. Te indico el valor exacto en la ficha de cada uno." },
      { q: "¿Puedo visitar el apartamento?", a: "¡Claro! ¿Qué día y franja te queda mejor para la visita? 📅" },
    ],
    script: [
      { from: "user", text: "Hola, busco apartamento en arriendo en Envigado, 2 habitaciones" },
      { from: "bot", text: "¡Hola! 🏡 Con gusto. ¿Cuál es tu presupuesto mensual aproximado?", buttons: ["Hasta $2M", "$2M – $3M", "Más de $3M"] },
      { from: "user", text: "$2M – $3M" },
      { from: "bot", text: "¡Tengo 3 opciones para ti! La más destacada:", card: { title: "Apto Envigado – La Paz", lines: ["🛏️ 2 hab · 2 baños · 68 m²", "🚗 Parqueadero cubierto", "💲 $2.450.000 adm. incluida", "📍 A 5 min del Viva Envigado"] } },
      { from: "bot", text: "¿Quieres agendar una visita esta semana? 📅", buttons: ["Agendar visita", "Ver otras opciones"] },
    ],
    knowledge: `Hogar Ideal Inmobiliaria (negocio de demostración), Medellín y Valle de Aburrá.
Arriendos: Envigado La Paz 2 hab 68 m² $2.450.000 adm. incluida; Sabaneta 3 hab 82 m² $2.900.000; Laureles 1 hab 45 m² $1.850.000.
Requisitos: estudio con Fianzacrédito o 2 codeudores con finca raíz; aprobación en 24–48 h. Visitas lunes a sábado 8:00 a.m.–5:00 p.m.`,
  },
  {
    id: "educacion",
    name: "Educación",
    icon: "🎓",
    examples: "Colegios, institutos, academias, cursos",
    demoBusiness: "Academia Futuro (demo)",
    headline: "Resuelve dudas de matrícula, horarios y costos, y convierte interesados en estudiantes.",
    benefits: [
      "Información de programas, horarios y costos 24/7",
      "Proceso de matrícula paso a paso",
      "Seguimiento a interesados para que no se enfríen",
      "Atención a padres y estudiantes sin saturar a tu equipo",
    ],
    faqs: [
      { q: "¿Cuánto cuesta el curso de inglés?", a: "El nivel A1–A2 cuesta *$380.000/mes*, 3 clases por semana 🇬🇧" },
      { q: "¿Tienen clases virtuales?", a: "Sí, modalidad presencial, virtual en vivo o mixta 💻" },
      { q: "¿Cuándo inician los cursos?", a: "Iniciamos grupos nuevos el *primer lunes de cada mes*. ¿Te reservo un cupo?" },
    ],
    script: [
      { from: "user", text: "Hola, ¿tienen cursos de inglés para adultos?" },
      { from: "bot", text: "¡Hola! 🎓 Sí, en *Academia Futuro* tenemos inglés para adultos desde cero, presencial o virtual en vivo." },
      { from: "bot", text: "¿En qué horario te queda mejor?", buttons: ["Mañana", "Noche", "Sábados"] },
      { from: "user", text: "Noche, virtual" },
      { from: "bot", text: "¡Perfecto! 🙌", card: { title: "Inglés A1 – Virtual nocturno", lines: ["🗓️ Lun, mié y vie · 7:00–8:30 p.m.", "💲 $380.000/mes", "🚀 Inicia el lunes 5", "🎁 Clase de prueba gratis"] } },
      { from: "bot", text: "¿Te reservo la clase de prueba gratis? Solo necesito tu nombre 😊", buttons: ["Sí, reservar"] },
    ],
    knowledge: `Academia Futuro (negocio de demostración), instituto de idiomas y cursos en Barranquilla y virtual.
Inglés adultos: A1–A2 $380.000/mes, B1–B2 $420.000/mes, 3 clases por semana (mañana, noche o sábados intensivo), presencial o virtual en vivo. Clase de prueba gratis.
Matrícula $90.000 (gratis este mes). Grupos nuevos el primer lunes de cada mes. Certificado al terminar cada nivel.`,
  },
];

export const publicSectors = () => SECTORS.map(({ knowledge, ...s }) => s);
