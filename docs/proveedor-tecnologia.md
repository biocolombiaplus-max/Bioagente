# Ser Proveedor de tecnología de Meta (Tech Provider) — paso a paso

Con esto tus clientes conectan su WhatsApp **ellos mismos con un botón**, y pueden **seguir usando la app WhatsApp Business del celular** (coexistencia). BioAgente ya tiene todo programado; esta guía es lo que haces tú en Meta.

> Revisa los nombres exactos de los menús en tu panel de Meta: cambian con frecuencia.

## Lo que ya está listo en BioAgente
| Pieza | Dónde |
|---|---|
| Páginas legales | `/privacidad`, `/terminos`, `/eliminacion-datos` (en tu landing y en el servidor) |
| Botón "Conectar WhatsApp" (registro integrado, con coexistencia) | `/conectar?i=…` — el enlace lo generas en el panel → cliente → **WhatsApp** |
| App del cliente estilo WhatsApp Business | `/app` — acceso de un toque desde el panel → cliente → **Agente IA** |
| Administrador de plantillas | En la app del cliente → pestaña **Plantillas** |
| Coexistencia | Si el dueño responde desde su celular, el mensaje aparece en la app y el asistente se pausa en ese chat |

## Paso 1 · Verificar tu negocio (empieza hoy)
**business.facebook.com → Configuración del negocio → Centro de seguridad → Verificación del negocio.** Sube RUT o Cámara de Comercio. Nombre, dirección y teléfono deben coincidir con tu web. Activa la **verificación en dos pasos** en tu Facebook.

## Paso 2 · Configurar la app de Meta
En **developers.facebook.com → tu app (tipo Empresa)**:

1. **Configuración → Básica**
   - Ícono: `public/assets/logo-icon.png` · Categoría: Negocios · Correo de contacto.
   - URL de la política de privacidad: `https://TU-DOMINIO/privacidad`
   - URL de las condiciones del servicio: `https://TU-DOMINIO/terminos`
   - URL de instrucciones para eliminar datos: `https://TU-DOMINIO/eliminacion-datos`
   - Copia el **Identificador de la app** → variable `META_APP_ID` en Railway.
   - Copia la **Clave secreta** → `META_APP_SECRET` en Railway.
2. **WhatsApp → Configuración → Webhook**
   - URL: `https://bioagente-production.up.railway.app/webhook` · Token: tu `WEBHOOK_VERIFY_TOKEN`.
   - Suscríbete a los campos **messages** y **smb_message_echoes** (este último es el de coexistencia: avisa cuando el dueño responde desde su celular).
3. **Inicio de sesión con Facebook para empresas → Configuraciones → Crear configuración**
   - Tipo/variante: **Registro integrado de WhatsApp (WhatsApp Embedded Signup)**.
   - Permisos: `whatsapp_business_management` y `whatsapp_business_messaging`.
   - Copia el **ID de la configuración** → variable `META_ES_CONFIG_ID` en Railway.
4. **Inicio de sesión con Facebook para empresas → Configuración**
   - Dominios permitidos para el SDK de JavaScript: `https://bioagente-production.up.railway.app` (y tu dominio propio si lo usas para el servidor).
   - Activa **Inicio de sesión con el SDK de JavaScript**.
5. En Railway, toca **Deploy** para aplicar las variables nuevas.

## Paso 3 · Revisión de la app
**Revisión de la app → Permisos y funciones** → solicita **acceso avanzado** para:
- `whatsapp_business_messaging`
- `whatsapp_business_management`

Meta pide un **video por permiso** mostrando que tu plataforma lo usa. Graba la pantalla (Windows: `Win + Alt + R`) en español con subtítulos o narración clara.

### Video 1 · `whatsapp_business_messaging` (≈1 min)
1. Abre `https://…/app` (app del cliente) con un cliente de prueba conectado.
2. Desde tu celular personal, escribe al número del negocio: "Hola, ¿qué horario tienen?".
3. Muestra cómo llega el mensaje a la app y cómo **responde el asistente de IA**.
4. Toca **Tomar chat**, escribe una respuesta manual y **muestra que llega a tu celular**.
5. Narra: *"Nuestra plataforma Bioagente usa la API de WhatsApp Business para recibir y responder los mensajes de los clientes de nuestros clientes, con un asistente de IA y atención humana."*

### Video 2 · `whatsapp_business_management` (≈1 min)
1. En la app del cliente → pestaña **Plantillas** → **+**.
2. Crea una plantilla (ej. `recordatorio_cita`, categoría Utilidad) y toca **Enviar a revisión de Meta**.
3. Muestra que aparece con estado **En revisión** y, si ya tienes una aprobada, envíala desde un chat con **Enviar plantilla**.
4. Muestra también el panel de agencia → cliente → **WhatsApp → Enviar enlace de conexión** y la página `/conectar`.
5. Narra: *"Usamos la API de administración para conectar las cuentas de WhatsApp Business de nuestros clientes mediante el registro integrado y gestionar sus plantillas de mensaje."*

En la descripción de cada permiso escribe en inglés o español qué hace Bioagente (puedes reutilizar las frases de arriba).

## Paso 4 · Verificación de acceso
**Configuración de la app → Básica → Verificación de acceso** (o donde Meta te la pida tras la revisión). Formulario sobre tu empresa y cómo atiendes a tus clientes.

## Resultado
- Límite inicial: 10 clientes nuevos por semana; con las verificaciones: **200 por semana**.
- Para conectar un cliente: panel → cliente → **WhatsApp → Enviar enlace de conexión**. El cliente elige:
  - **📱 Seguir usando mi WhatsApp Business del celular** (coexistencia): conecta su número actual y lo sigue usando en la app.
  - **🆕 Número nuevo solo para el asistente.**
- Cuando termina, el cliente queda conectado automáticamente (token, suscripción y registro del número). Luego le envías su **acceso a la app** desde la pestaña **Agente IA**.

## Qué pasa con la coexistencia en el día a día
- Los mensajes de los clientes llegan **a la app del celular y a BioAgente**.
- El asistente responde solo en los chats que no está atendiendo una persona.
- Si el dueño o su equipo **responden desde el celular**, BioAgente lo detecta y **pausa el asistente en ese chat** para no responder encima. Desde la app de Bioagente se puede **Devolver al asistente**.
