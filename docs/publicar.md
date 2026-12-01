# Publicar BioAgente (landing en Vercel + servidor del agente)

BioAgente tiene dos partes que se publican en lugares distintos:

| Parte | Dónde | Por qué |
|---|---|---|
| **Landing** (página de ventas) | **Vercel** | Rapidísima, gratis o barata, con tu dominio. |
| **Servidor** (agente de WhatsApp, panel, cobros, base de datos) | **Railway, Render o un VPS** | Debe estar encendido 24/7 y guardar datos. Vercel no sirve para esto: congela el programa entre visitas y borra los archivos. |

## 1. Landing en Vercel (ya conectada a tu GitHub)
El archivo `vercel.json` le indica a Vercel que publique solo la landing (carpeta `site/`). Cada vez que se sube un cambio a la rama, Vercel la actualiza sola.

Variables opcionales en **Vercel → Project → Settings → Environment Variables** (después haz *Redeploy*):

| Variable | Ejemplo | Para qué |
|---|---|---|
| `AGENCY_NAME` | `BioMarketing` | Nombre en la landing |
| `AGENCY_WHATSAPP` | `573001234567` | Botones "Hablar con un asesor" y formulario |
| `AGENCY_EMAIL` | `hola@tudominio.com` | Pie de página |
| `AGENCY_CITY` | `Medellín, Colombia` | Pie de página |
| `GEMINI_API_KEY` | tu llave de Google AI Studio | Activa la **demo en vivo con IA** directamente en Vercel (función `api/demo.ts`). Pon un tope de gasto en Google. |
| `META_PIXEL_ID` | `123456789012345` | Píxel de Meta (ver `docs/pixel-meta.md`) |
| `META_CAPI_TOKEN` | token de la API de conversiones | Envía los eventos también desde el servidor |
| `META_DOMAIN_VERIFICATION` | código de verificación | Verificación del dominio en Meta |
| `BIOAGENTE_API_URL` | `https://app.tudominio.com` | Cuando tengas el servidor: activa la demo en vivo con IA, guarda los prospectos en el panel y aplica los textos, fotos y precios que edites en el panel |

Sin `BIOAGENTE_API_URL` la landing funciona sola: el chat se reproduce con los guiones y el formulario abre tu WhatsApp con los datos del prospecto.

Dominio propio: **Vercel → Settings → Domains** → agrega `tudominio.com` y copia los registros DNS que te indique en tu proveedor de dominio.

## 2. Servidor en Railway (recomendado por facilidad)
1. railway.com → **New Project → Deploy from GitHub repo** → elige este repositorio y la rama.
2. Railway detecta el `Dockerfile` y lo construye.
3. **Variables**: copia todas las de `.env.example` con tus valores (`META_APP_SECRET`, `WEBHOOK_VERIFY_TOKEN`, `GEMINI_API_KEY`, `ADMIN_API_KEY`, `MASTER_KEY`, `PUBLIC_URL`, `CORS_ORIGINS`...).
4. **Volumen**: agrega un *Volume* montado en `/app/data`. **Sin volumen se pierden los clientes y cobros en cada actualización.**
5. **Settings → Networking → Generate Domain** (o tu subdominio, ej. `app.tudominio.com`). Pon esa URL en `PUBLIC_URL`.
6. Configura en Meta el webhook: `https://app.tudominio.com/webhook`.
7. En Vercel, agrega `BIOAGENTE_API_URL=https://app.tudominio.com` y haz *Redeploy*.

Render.com funciona igual (Web Service con Docker + *Persistent Disk* en `/app/data`). En un VPS: `docker run` como indica el README, con Caddy o Nginx para el HTTPS.
