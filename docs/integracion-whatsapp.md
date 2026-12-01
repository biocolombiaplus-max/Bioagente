# Guía de integración: conectar el WhatsApp de un cliente (API oficial de Meta)

Esta guía es para ti como agencia. La **Parte A** se hace **una sola vez**. La **Parte B** se repite con **cada cliente** y toma unos 20–40 minutos si el cliente tiene sus documentos a la mano.

> **Sobre "garantizar que no habrá bloqueos":** nadie puede garantizarlo, ni siquiera Meta o sus socios oficiales. Meta puede restringir cualquier número que incumpla sus políticas o que la gente reporte como spam. Lo que sí puedes garantizar, y es lo que debes vender, es esto: **usamos exclusivamente la API oficial de Meta y aplicamos las prácticas que evitan los bloqueos.** Casi todos los bloqueos vienen de apps piratas (WhatsApp Web automatizado, extensiones, "APIs no oficiales") o de enviar mensajes masivos a gente que no los pidió. Con esta guía eliminas las dos causas.

---

## Parte A — Configuración de la agencia (una sola vez)

### A1. Portafolio comercial de Meta de BioMarketing
1. Entra a **business.facebook.com** con tu cuenta personal de Facebook y crea el portafolio comercial de la agencia (si no lo tienes).
2. Ve a **Configuración del negocio → Centro de seguridad → Verificación del negocio** y verifica la agencia con el **RUT** o el **certificado de Cámara de Comercio**, un sitio web con el nombre de la agencia y un teléfono o correo del dominio.
   Esto te quita los límites de cuenta nueva y le da credibilidad a todo lo que conectes.
3. Copia tu **identificador del negocio** (Configuración del negocio → Información del negocio). Se lo darás a cada cliente.

### A2. App de Meta (una para todos tus clientes)
1. Entra a **developers.facebook.com → Mis apps → Crear app** → tipo **Empresa (Business)** → vincúlala a tu portafolio.
2. Agrega el producto **WhatsApp**.
3. En **Configuración de la app → Básica**: agrega la **URL de política de privacidad** (puede ser una página de tu web) y copia la **clave secreta de la app**, que va en `META_APP_SECRET` del `.env`.
4. En **WhatsApp → Configuración → Webhook**:
   - URL de devolución de llamada: `https://TU-DOMINIO/webhook`
   - Token de verificación: el valor de `WEBHOOK_VERIFY_TOKEN`
   - Suscríbete al campo **messages**.
5. Pon la app en modo **Activo (Live)**.

### A3. Usuario del sistema (el "robot" con el que BioAgente habla con Meta)
1. **Configuración del negocio → Usuarios → Usuarios del sistema → Agregar** → rol **Administrador**.
2. **Asignar activos → Apps** → tu app → control total.
3. **Generar token**: elige tu app, caducidad **Nunca**, y marca los permisos `whatsapp_business_messaging` y `whatsapp_business_management`.
4. Guarda ese token en un lugar seguro. **Sirve para todos tus clientes**: cada vez que un cliente te comparta su WhatsApp, lo asignas a este mismo usuario (paso B4).

---

## Parte B — Integrar un cliente nuevo (cada vez)

### B0. Lo que debes pedirle al cliente antes de empezar
- [ ] **Número** que va a usar. Puede ser el actual o uno nuevo. Si ese número tiene **WhatsApp en el celular** (normal o Business), hay que **eliminar esa cuenta desde la app** antes del paso B2 (Ajustes → Cuenta → Eliminar cuenta). Que haga respaldo de sus chats antes.
- [ ] **RUT o Cámara de Comercio** y la **cuenta de Facebook** del dueño o representante.
- [ ] **Sitio web o página de Facebook/Instagram** con el **mismo nombre** que se va a mostrar en WhatsApp. Meta aprueba el nombre visible solo si coincide con la marca.
- [ ] **Tarjeta de crédito** del negocio. Solo se cobra si se envían plantillas (recordatorios, campañas); responder a quien escribe no tiene costo de Meta.
- [ ] La información del negocio para entrenar al agente: servicios, precios, horarios, sedes y preguntas frecuentes.

> **Consejo de venta:** cobra el **valor de configuración** (lo tienes en cada plan) antes de empezar. Este proceso es tu trabajo más especializado.

### B1. El cliente crea (o usa) su portafolio comercial
El cliente entra a **business.facebook.com** con su Facebook, crea el portafolio de **su empresa** y, si puede, **verifica su negocio** (igual que en A1).
Así el número y la cuenta quedan a nombre del cliente (le da confianza), y tú los administras como socio.

### B2. El cliente crea la cuenta de WhatsApp y agrega el número
1. En su portafolio: **Configuración del negocio → Cuentas → Cuentas de WhatsApp → Agregar**.
2. Agrega el número:
   - **Nombre visible**: el nombre comercial exacto (el mismo de su web o redes).
   - **Categoría**: por ejemplo, Salud, Ropa y accesorios o Restaurante.
3. Verifica el número con el **código por SMS o llamada**.

> Puedes hacer este paso **junto con el cliente en una videollamada** compartiendo pantalla. Es lo más rápido.

### B3. El cliente te comparte la cuenta como socio
1. En su portafolio: **Configuración del negocio → Cuentas → Cuentas de WhatsApp** → elige la cuenta → **Asignar socios**.
2. Pega **tu identificador del negocio** (paso A1) y dale **control total**.

### B4. Tú asignas la cuenta a tu usuario del sistema
1. En **tu** portafolio: **Configuración del negocio → Usuarios → Usuarios del sistema** → tu usuario → **Asignar activos → Cuentas de WhatsApp** → la del cliente → **control total**.
2. Abre la cuenta en **WhatsApp Manager** y copia:
   - el **Phone Number ID** (identificador del número), y
   - el **WhatsApp Business Account ID** (identificador de la cuenta).

### B5. Conéctalo en BioAgente (2 minutos)
1. Entra a **/panel/agencia.html → Clientes → Gestionar → WhatsApp**.
2. Pega el **Phone Number ID**, el **WABA ID** y el **token** de tu usuario del sistema (A3).
3. Pulsa **Guardar y probar conexión**. Verás el número, el nombre verificado y la calidad, y la app quedará suscrita para recibir los mensajes.
4. En **Registrar el número en la API**, inventa un **PIN de 6 dígitos**, guárdalo y pulsa **Registrar número**. Es obligatorio una sola vez.

### B6. Entrena al agente y prueba
1. Pestaña **Agente IA**: nombre del asistente, tono, horario, dirección, URL de su política de datos y la **base de conocimiento** (servicios, precios, preguntas frecuentes).
2. Escríbele al número desde tu celular y revisa la conversación en **/panel/** (Conversaciones).
3. Genera la **llave de portal** del cliente (en el panel de conversaciones, pestaña Configuración) para que él vea sus chats.
4. Genera y envía el **contrato** y registra el **primer pago** (el sistema fija el cobro cada 30 días).

### B7. Antes de lanzar: checklist anti‑bloqueo
- [ ] El número **no** está abierto en ninguna app de WhatsApp ni en WhatsApp Web.
- [ ] El nombre visible está **aprobado** en WhatsApp Manager.
- [ ] El cliente **no** va a enviar mensajes masivos con este número desde otras herramientas.
- [ ] Las campañas se envían **solo con plantillas aprobadas** y **solo a personas que dieron su autorización** (opt‑in), nunca a bases de datos compradas.
- [ ] El cliente sabe que "BAJA" detiene las promociones, y lo respeta.
- [ ] Sector salud: **no se venden medicamentos** (y menos con fórmula) por WhatsApp. Las políticas de comercio de WhatsApp lo prohíben.
- [ ] Las primeras semanas, las campañas empiezan **pequeñas** (decenas, no miles). Meta sube los límites de envío a medida que la calidad se mantiene alta.

---

## Cómo mantener los números sanos (mensual)
- En **WhatsApp Manager**, revisa la **calificación de calidad** de cada número: verde es buena, amarilla es media y roja es baja. Si baja, pausa las campañas de ese cliente y revisa a quién se le está escribiendo.
- Responde rápido: el agente lo hace, pero los casos escalados a humano deben atenderse el mismo día.
- Revisa en **/panel/agencia.html** el consumo de IA y el margen de cada cliente.

## Qué decir al vender (honesto y profesional)
> "Trabajamos únicamente con la **API oficial de WhatsApp Business de Meta**, la misma que usan los bancos y las grandes marcas. No usamos apps piratas, que son las que causan los bloqueos. Además, el agente respeta las reglas de Meta: no envía spam, respeta las solicitudes de baja y solo usa plantillas aprobadas. Así tu número está protegido."

No prometas "nunca te bloquearán". Promete **"API oficial + buenas prácticas"**, que es lo que realmente protege el número, y deja claro en el contrato que el uso indebido (spam, listas compradas, productos prohibidos) es responsabilidad del cliente.

---

## Siguiente nivel: conexión con un botón (Embedded Signup)
Cuando tengas varios clientes, puedes registrarte como **Proveedor de tecnología (Tech Provider)** de Meta. Con eso, el cliente conecta su número **solo**: entra a un enlace, inicia sesión con Facebook, elige o crea su cuenta, verifica el número con el código, y queda conectado a BioAgente automáticamente. Se eliminan los pasos B1–B4. Requiere tener tu negocio verificado y pasar la revisión de la app en Meta. Esta función se puede agregar a BioAgente cuando estés listo.
