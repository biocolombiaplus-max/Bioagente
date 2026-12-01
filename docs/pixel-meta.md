# Píxel de Meta + API de Conversiones (paso a paso)

La landing ya trae todo programado. Solo necesitas crear el Píxel y pegar 2–3 valores en Vercel.

## Eventos que mide la landing
| Evento | Cuándo se dispara | Úsalo para |
|---|---|---|
| `PageView` | Alguien entra a la página | Públicos de visitantes |
| `ViewContent` | Ve la sección de planes | Público "interesados en precios" |
| `Contact` | Toca cualquier botón de WhatsApp | **Conversión principal** de campañas de tráfico |
| `Lead` | Envía el formulario de demo | Conversión de prospectos |
| `PruebaDemo` (personalizado) | Le escribe al agente en la demo | Público caliente para remarketing |
| `Pais` (personalizado) | Elige su país | Segmentar por país |

Cada evento va por el **Píxel** (navegador) y por la **API de Conversiones** (servidor) con el mismo `event_id`, y Meta los deduplica.

## 1. Crear el Píxel
1. Entra a **business.facebook.com/events_manager** (Administrador de eventos).
2. **Conectar orígenes de datos** → **Web** → **Conectar**.
3. Nombre: `Bioagente – Landing`. Sitio web: `https://bioagente.vercel.app`.
4. Elige **"Configurar manualmente"** → **"Instalar el código manualmente"**. **No copies el código**: solo copia el **identificador del conjunto de datos (Píxel)**, un número de 15–16 dígitos.

## 2. Token de la API de Conversiones
1. En el Administrador de eventos, abre tu Píxel → **Configuración**.
2. Baja a **API de conversiones** → **Generar token de acceso** → cópialo.

## 3. Pegarlo en Vercel
**Vercel → Project → Settings → Environment Variables**:

| Variable | Valor |
|---|---|
| `META_PIXEL_ID` | el número del Píxel |
| `META_CAPI_TOKEN` | el token del paso 2 |
| `META_TEST_EVENT_CODE` | *(solo para probar, paso 4; bórralo después)* |

Luego: **Deployments → … → Redeploy**.

## 4. Probar que funciona
1. En el Administrador de eventos → tu Píxel → **Probar eventos**. Copia el **código de prueba** (ej. `TEST12345`), ponlo en `META_TEST_EVENT_CODE` y haz Redeploy.
2. En esa misma pantalla, escribe `https://bioagente.vercel.app` y **Abrir sitio web**. Navega: elige país, baja a planes, escríbele a la demo, toca WhatsApp y envía el formulario.
3. Debes ver llegar los eventos marcados como **Navegador** y **Servidor**, con estado "Deduplicado".
4. Cuando todo llegue, **borra** `META_TEST_EVENT_CODE` y haz Redeploy.
5. Opcional: instala la extensión **Meta Pixel Helper** en Chrome para ver los eventos en vivo.

## 5. Verificar el dominio (recomendado)
1. **business.facebook.com → Configuración del negocio → Seguridad de la marca → Dominios → Agregar**.
2. Escribe el dominio y elige el método **"Etiqueta meta"**. Copia solo el código de `content="..."`.
3. Pégalo en Vercel como `META_DOMAIN_VERIFICATION` y haz Redeploy. Luego pulsa **Verificar**.

> Con `bioagente.vercel.app` puede que Meta no permita verificar el dominio. Con tu propio dominio (ej. `biomarketing.com.co`) siempre funciona y da más confianza.

## 6. Conversiones personalizadas y públicos
- **Administrador de eventos → Conversiones personalizadas → Crear**: "Probó la demo" (evento `PruebaDemo`) y "Eligió Venezuela" (evento `Pais`, parámetro `country` = Venezuela).
- **Administrador de anuncios → Públicos → Crear público personalizado → Sitio web**:
  - `RMK | Probaron demo | 30 días`: personas con el evento `PruebaDemo`.
  - `RMK | Vieron planes | 30 días`: personas con `ViewContent`.
  - `RMK | Visitantes | 60 días`: todas las visitas.
- **Público similar (lookalike)** al 1 % de "Probaron demo", para Colombia y para Venezuela.

## 7. Usarlo en la campaña
- **Campaña de tráfico o ventas hacia la landing**: optimiza por la conversión **`Contact`** (clic a WhatsApp) o **`Lead`**. Agrega UTM a la URL: `?utm_source=meta&utm_medium=paid&utm_campaign=demo_ia`.
- **Remarketing**: muestra el anuncio de precio o testimonio solo a `RMK | Probaron demo`, con poco presupuesto (COP 10.000–15.000 al día).
- Deja **7 días** de aprendizaje antes de cambiar algo.

## Privacidad
En el evento `Lead` se envía a Meta el teléfono y el nombre **cifrados (SHA‑256)** para mejorar la coincidencia de anuncios. Menciónalo en tu política de privacidad: *"Usamos el Píxel de Meta y la API de Conversiones para medir y mejorar nuestros anuncios"*.
