# BioAgente · Agente de WhatsApp Business con IA para el sector salud

Agente de WhatsApp **multi-cliente** para BioMarketing: una sola instalación atiende el WhatsApp de todos tus clientes (laboratorios clínicos, IPS, consultorios, odontología, estética, auditoría médica…), cada uno con su propia personalidad, base de conocimiento, panel y llave de acceso.

- **API oficial de Meta (WhatsApp Cloud API)**: sin librerías piratas (Baileys, whatsapp-web.js, extensiones…), que son las que causan los bloqueos de números.
- **IA con Gemini (Google)** por defecto, y **Claude (Anthropic)** como alternativa por cliente: responde, agenda, captura leads, lee fotos y PDF de órdenes médicas y pasa a un humano cuando hace falta.
- **Pensado para salud en Colombia**: no diagnostica, deriva emergencias a la línea 123, pide autorización de datos (Ley 1581 de 2012 – Habeas Data) antes de solicitar información personal.

---

## ¿Qué hace?

| Función | Detalle |
|---|---|
| Atención 24/7 con IA | Respuestas cortas en estilo WhatsApp, con la información real del cliente (precios, preparación de exámenes, horarios, sedes). No inventa lo que no sabe. |
| Solicitud de citas | Recoge paciente, servicio y fecha preferida → queda en el panel como *pendiente* y avisa al equipo. |
| Captura de leads | Guarda nombre, correo, ciudad e interés del contacto. |
| Pasar a humano | Por queja, pagos, resultados, emergencia o a petición del usuario: pausa el bot y avisa al equipo (con prioridad **URGENTE** si aplica). |
| Bandeja de entrada | Panel web para ver todos los chats, tomar el control, responder como asesor y devolver la conversación al bot. |
| Lectura de imágenes y PDF | Fotos de órdenes médicas, fórmulas o carnés de EPS. |
| Botones de respuesta rápida | El agente puede mostrar 2-3 opciones con botones nativos de WhatsApp. |
| Plantillas aprobadas | Endpoint para recordatorios de cita, "resultados listos", seguimientos, campañas (respetando opt-out). |
| Portal por cliente | Cada cliente recibe su llave y solo ve **su** WhatsApp. Tú (agencia) ves todos. |
| Integraciones | Cada evento (cita, lead, escalamiento) se envía por webhook a n8n, Make, Zapier, Google Sheets, CRM, Slack… |
| Seguridad | Firma de Meta verificada en cada webhook, tokens de clientes cifrados (AES-256-GCM), mensajes deduplicados. |

## Por qué no bloquean el número

Los bloqueos vienen casi siempre de (1) usar WhatsApp Web automatizado / apps no oficiales, o (2) enviar mensajes masivos no solicitados que la gente reporta. BioAgente:

1. Usa **solo la API oficial** de Meta.
2. Responde texto libre **únicamente dentro de la ventana de 24 h** desde el último mensaje del usuario; fuera de ella exige **plantillas aprobadas** (regla de Meta).
3. Procesa **BAJA / STOP** (opt-out) automáticamente y bloquea plantillas de marketing a esas personas. **ALTA** las reactiva.
4. Limita la velocidad de envío por número y reintenta con espera cuando Meta lo pide.
5. Agrupa mensajes seguidos del usuario (debounce) y responde una sola vez, marca como leído y muestra "escribiendo…" — se siente humano.
6. Nunca responde dos veces el mismo mensaje aunque Meta reenvíe el webhook.

Lo que depende de ti y de tus clientes: verificar el negocio en Meta, conseguir **opt-in** antes de enviar campañas, no comprar bases de datos y cuidar la calificación de calidad del número.

## Costos (seamos claros)

"Gratis al 100 %" no existe con la API oficial, pero el costo es bajo y **sin mensualidad** de plataformas tipo Twilio/Wati/Respond.io:

- **Meta**: no cobra por responder a quien te escribe (conversaciones de servicio dentro de 24 h). Sí cobra por **plantillas** (marketing, utilidad fuera de ventana, autenticación), según el país. Consulta la tarifa vigente en la documentación de precios de WhatsApp Business Platform.
- **Gemini API (Google)**: tiene un **nivel gratuito** con límites de uso y un nivel de pago por tokens. Importante:
  - Tu suscripción **Gemini Pro / Google AI Pro** (la app) **no incluye la API**: la llave se crea aparte en [AI Studio](https://aistudio.google.com/apikey).
  - **El nivel gratuito solo permite unas 20 peticiones al día por modelo** (medido con tu llave): sirve para probar, no para atender clientes. **Activa la facturación** antes de lanzar.
  - Según los términos de Google, en el **nivel gratuito** Google puede usar el contenido para mejorar sus productos. Para conversaciones reales de **pacientes**, activa la **facturación** en el proyecto (nivel de pago). Usa el gratuito solo para pruebas y demos.
  - Modelo por defecto `gemini-3.5-flash` (rápido y económico). Confirma el nombre vigente en AI Studio y cámbialo con `GEMINI_MODEL` o por cliente desde el panel.
- **Claude (Anthropic)** (opcional): pago por tokens; `claude-opus-5-5` por defecto. Útil para clientes que quieran la máxima calidad de razonamiento. Se elige por cliente en *Configuración > Motor de IA*.
- **Servidor**: un VPS pequeño (US$5–10/mes) aguanta a varios clientes.

Así puedes cobrar a tus clientes una mensualidad premium con un margen alto.

---

## Landing de ventas y módulo de la agencia

| Página | Para qué sirve |
|---|---|
| `/` | **Landing premium** para vender el agente: teléfono con chat estilo WhatsApp que se reproduce solo, selector por **sectores** (salud, confecciones, calzado, textil, belleza, restaurantes, inmobiliarias, educación), preguntas frecuentes que el agente responde, **demo en vivo con IA** (el visitante le escribe), planes, preguntas frecuentes y formulario de contacto. |
| `/panel/agencia.html` | **Centro de control de la agencia** (con `ADMIN_API_KEY`). |
| `/panel/` | Bandeja de conversaciones de cada cliente. |
| `/r/<código>` | Recibo de pago (para enviar al cliente; se imprime en PDF). |
| `/c/<código>` | Contrato con **aceptación electrónica** (nombre, documento, fecha, hora e IP). |

En el centro de control:

- **Resumen**: ingreso mensual recurrente, lo cobrado en el mes, clientes por cobrar, vencidos y suspendidos.
- **Clientes**: crea el cliente aunque todavía no tenga WhatsApp; luego, en la pestaña **WhatsApp**, pegas el Phone Number ID, el WABA ID y el token, y el botón **Guardar y probar** verifica el número con Meta y suscribe la app.
- **Cobros cada 30 días**: al registrar un pago se genera el recibo y la próxima fecha de cobro se corre 30 días (o los meses pagados). Si se pasa de los días de gracia sin pagar, **el agente se suspende automáticamente** (revisión cada hora) y se reactiva al registrar el pago.
- **Botones de WhatsApp**: recordatorio de cobro, envío del recibo y envío del contrato con un clic (abren WhatsApp con el mensaje listo).
- **Prospectos**: lo que llega del formulario de la landing, con botón para escribirles.
- **Landing**: nombre, WhatsApp de ventas, textos, **logos de clientes**, galería, testimonios reales y planes/precios, sin tocar código.
- **Contrato**: plantilla editable con variables. Haz que un abogado la revise antes de usarla.

---

## Integrar el WhatsApp de cada cliente

Paso a paso completo, checklist anti‑bloqueo y qué decir al vender: **[docs/integracion-whatsapp.md](docs/integracion-whatsapp.md)**.

## App del cliente y Proveedor de tecnología

- `/app`: app del cliente **estilo WhatsApp Business** (chats, tomar/devolver al asistente, citas, plantillas, respuestas rápidas con "/", alertas, instalable en el celular). Acceso de un toque desde el panel → cliente → Agente IA.
- `/conectar`: botón oficial de Meta para que el cliente conecte su WhatsApp solo, **con coexistencia** (sigue usando la app del celular).
- Páginas legales: `/privacidad`, `/terminos`, `/eliminacion-datos`.
- Guía completa: **[docs/proveedor-tecnologia.md](docs/proveedor-tecnologia.md)**.

## Publicar (Vercel + servidor)

La landing se publica en **Vercel** y el agente en un servidor 24/7 (Railway, Render o VPS). Paso a paso: **[docs/publicar.md](docs/publicar.md)**.

## Instalación

Requisitos: Node.js 20+ (o Docker) y un dominio con HTTPS (Meta exige HTTPS para el webhook).

```bash
cp .env.example .env
```

Completa `.env` (las instrucciones están dentro del archivo). Para generar las llaves:

```bash
openssl rand -hex 24
```

```bash
openssl rand -hex 32
```

Ejecutar en desarrollo:

```bash
npm install && npm run dev
```

Producción con Docker:

```bash
docker build -t bioagente . && docker run -d --name bioagente --env-file .env -p 3000:3000 -v bioagente-data:/app/data --restart unless-stopped bioagente
```

Opciones de hosting sencillas: Railway, Render, Fly.io, un VPS (Hetzner, DigitalOcean, Contabo) con Caddy/Nginx para el HTTPS. Para pruebas locales puedes exponer el puerto con `ngrok` o `cloudflared`.

## Configuración en Meta (una sola vez para la agencia)

1. Entra a **developers.facebook.com** → *Crear app* → tipo **Empresa** → agrega el producto **WhatsApp**.
2. En *Configuración > Básica* copia la **Clave secreta de la app** → `META_APP_SECRET`.
3. En *WhatsApp > Configuración > Webhook*:
   - URL de devolución de llamada: `https://TU-DOMINIO/webhook`
   - Token de verificación: el mismo valor de `WEBHOOK_VERIFY_TOKEN`
   - Suscríbete al campo **messages**.
4. Verifica tu negocio en el **Business Manager** (necesario para salir del modo prueba y subir límites).

## Conectar a cada cliente

1. El número del cliente debe estar registrado en una **cuenta de WhatsApp Business (WABA)** dentro de un Business Manager (el del cliente, compartido contigo como socio, o el tuyo). El número **no puede** estar usándose al mismo tiempo en la app de WhatsApp Business del celular.
2. Crea un **Usuario del sistema** en el Business Manager, asígnale la app y la WABA, y genera un **token permanente** con los permisos `whatsapp_business_messaging` y `whatsapp_business_management`.
3. Copia el **Phone Number ID** (en *WhatsApp > Configuración de la API*).
4. Asegúrate de que la WABA del cliente esté suscrita a tu app (si la WABA es del cliente: `POST /{WABA_ID}/subscribed_apps` con el token).
5. En el panel (`https://TU-DOMINIO/panel`) entra con tu `ADMIN_API_KEY` → **+ Nuevo cliente** → llena los datos → en **Configuración** pega su base de conocimiento (mira `ejemplos/conocimiento-laboratorio.md`).
6. Botón **Generar llave de portal** → entrégala al cliente para que vea sus chats, citas y escalamientos.

> Siguiente nivel: hacerte **Tech Provider** de Meta e implementar *Embedded Signup* para que tus clientes conecten su número solos con un botón.

## API (para automatizaciones)

Todas las rutas usan `Authorization: Bearer <ADMIN_API_KEY o llave de portal>`.

| Método | Ruta | Uso |
|---|---|---|
| GET | `/api/tenants` | Lista de clientes |
| POST | `/api/tenants` | Crear/actualizar cliente (solo agencia) |
| POST | `/api/tenants/:id/portal-key` | Generar llave de portal (solo agencia) |
| GET | `/api/tenants/:id/stats` | Indicadores |
| GET | `/api/tenants/:id/contacts` | Contactos con último mensaje |
| GET | `/api/tenants/:id/contacts/:cid/messages` | Historial |
| POST | `/api/tenants/:id/contacts/:cid/send` | Mensaje de asesor `{text}` (solo dentro de 24 h) |
| POST | `/api/tenants/:id/contacts/:cid/pause` | `{paused:true|false}` tomar/devolver control |
| GET / PATCH | `/api/tenants/:id/appointments[/:aid]` | Citas `{status}` |
| GET | `/api/tenants/:id/handoffs` | Escalamientos abiertos |
| POST | `/api/tenants/:id/template` | `{to, name, language, params[], category}` enviar plantilla aprobada |

Ejemplo: recordatorio de cita desde n8n/Make con una plantilla `recordatorio_cita` aprobada en Meta:

```bash
curl -X POST https://TU-DOMINIO/api/tenants/lab-vida/template -H "Authorization: Bearer TU_LLAVE" -H "Content-Type: application/json" -d '{"to":"573001112233","name":"recordatorio_cita","language":"es","params":["Ana","mañana 7:00 a.m."],"category":"utility"}'
```

Eventos que llegan al webhook de avisos del cliente: `nueva_cita`, `lead_actualizado`, `escalamiento`, `escalamiento_URGENTE`.

## Estructura

```
src/
  server.ts    servidor HTTP, webhook de Meta y panel
  webhook.ts   procesa mensajes: deduplicación, opt-out, agrupación, cola por contacto
  agent.ts     arma el historial y elige el motor de IA del cliente
  tools.ts     herramientas del agente (citas, leads, consentimiento, humano, botones)
  llm/gemini.ts  motor Gemini (function calling)
  llm/claude.ts  motor Claude (tool use)
  prompt.ts    personalidad y reglas de salud por cliente
  whatsapp.ts  cliente de la API oficial (texto, botones, plantillas, multimedia, límite de velocidad)
  admin.ts     API del panel con roles agencia / cliente
  agency.ts    cobros, recibos, contratos, suspensión automática, ajustes de la landing
  agency-routes.ts  API del centro de control de la agencia
  public.ts    landing: datos, prospectos, demo en vivo, páginas de recibo y contrato
  sectors.ts   sectores de la landing (guiones, preguntas frecuentes, negocios demo)
  db.ts        SQLite (clientes, contactos, mensajes, citas, escalamientos)
public/landing.html  landing de ventas
public/agencia.html  centro de control de la agencia
public/index.html    bandeja de conversaciones
test/e2e.test.ts   prueba de punta a punta con Meta, Gemini y Claude simulados
```

Pruebas:

```bash
npm test
```

## Aviso legal

Cada cliente es responsable del tratamiento de datos de sus pacientes. Publica una política de tratamiento de datos (campo *URL política de datos*) y firma un acuerdo de encargado del tratamiento con tus clientes. El agente no reemplaza el criterio de un profesional de la salud.
