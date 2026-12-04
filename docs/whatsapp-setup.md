# WhatsApp Cloud API setup

Public entrypoint for members and admins. Single-response bot: any inbound message
gets one reply built from the sender's identity, resolved by phone (players.phone /
players.guardian_phone / users.phone). No menu, no flows, no conversation state.

## Cost

- Inbound message → our free-form replies within the 24h customer service window: **free**.
- Utility templates sent *inside* an open 24h window: **free**.
- Business-initiated messages outside the window (e.g. "tu cuota vence el viernes"):
  **paid per message per recipient**. Check Meta's current Argentina rate card.
- The Cloud API itself has no platform fee. Supabase edge function invocations for this
  volume sit inside the free tier.

The only guaranteed cost is the SIM.

## The phone number

- Must be able to receive an SMS or voice call once, for verification.
- Must **not** already be registered on WhatsApp or WhatsApp Business. If it is, delete
  that account first.
- Once migrated to the Cloud API it can no longer be used in the consumer apps at all.
  Do not use a number members already message.
- Avoid VoIP/virtual numbers — WhatsApp rejects many known ranges. A cheap prepaid
  physical SIM is the reliable path. Keep the line alive in case re-verification is needed.

You do not need the SIM to start. Meta provides a free test number that can message up to
5 whitelisted recipients — enough to build and debug everything first.

## Meta setup

1. Create an app at developers.facebook.com (type: Business) and add the **WhatsApp** product.
2. From **WhatsApp > API Setup**, note the **Phone number ID** and the test number.
3. Create a **System User** in Business Settings with a permanent access token scoped to
   `whatsapp_business_messaging` and `whatsapp_business_management`. The 24h token shown in
   the setup panel expires after 24h and then every send fails with OAuth error 190;
   only use it for a quick smoke test.
4. Under **App Settings > Basic**, copy the **App Secret** — this signs the webhooks.
5. Business verification is free but takes days and may need resubmission. Have the
   asociación civil's legal documents ready. Unverified businesses are capped on
   *business-initiated* conversations (currently 250/24h); inbound replies are unaffected,
   so the reply-to-inbound bot works fully before verification completes.

## Environment variables

Add to `supabase/functions/.env`:

```
WHATSAPP_APP_SECRET=        # App Settings > Basic > App Secret
WHATSAPP_VERIFY_TOKEN=      # any random string you invent; used only for the handshake
WHATSAPP_ACCESS_TOKEN=      # System User permanent token
WHATSAPP_PHONE_NUMBER_ID=   # WhatsApp > API Setup
WHATSAPP_GRAPH_VERSION=     # optional, defaults to the value in index.ts
```

## Webhook registration

The function must be publicly reachable over HTTPS. Locally, reuse the cloudflared tunnel
from `scripts/startup-local-env.sh`; in production point Meta at the deployed function URL.

In **WhatsApp > Configuration > Webhook**, set:

- Callback URL: `https://<host>/functions/v1/whatsapp-webhook`
- Verify token: the same value as `WHATSAPP_VERIFY_TOKEN`

Meta immediately sends a `GET` with `hub.challenge`; the function echoes it back. Then
subscribe to the **`messages`** field — without that subscription no inbound messages arrive.

`supabase/config.toml` sets `verify_jwt = false` (`[functions.whatsapp-webhook]`) because Meta does not send a Supabase JWT. The
`X-Hub-Signature-256` HMAC check is what authenticates requests, so `WHATSAPP_APP_SECRET`
must be set — the function returns 500 rather than accepting unsigned traffic without it.

## The reply

Whatever the message says, the sender gets one reply, composed by `handleIncoming`:

- **Player** (wa_id matches `players.phone`): greeting plus their payment/attendance
  record for the last up-to-3 active months of the current semester. The activity
  agenda derives from the `training_slots` table (a month is active when it has at
  least one training), and tariffs come from the `prices` table: singles vs the
  prepaid rate for buying a whole month, whose price is therefore the slot's
  trainings x prepaid rate (no bundle under 2 trainings). Each month line reads
  attendance / payment; the icon reflects the semester ledger: prepaid months are
  use-it-or-lose-it, unpaid attendance becomes single-rate debt, payments settle
  the current month first and old debt next, and only money paid beyond the
  month's capacity (the club's fault: a holiday miscount, a cancelled training)
  becomes bonified sessions for the following month. Closing lines report
  bonified sessions and "Deuda pendiente". Full-scholarship players only get
  their attendance reported.
- **Guardian** (wa_id matches `players.guardian_phone`): one section per player in
  their care, in third person.
- **Admin** (wa_id matches `users.phone`): greeting plus a single-use magic link into
  the dashboard (15 minutes, hash-stored in `whatsapp_login_tokens`).
- Someone who is both gets both sections in one message; an unknown number gets
  "Hola! Te conozco?".
- Whoever's message reached the Telegram group also gets "Le pasamos tu mensaje
  al club.". While the club is answering from the group (it wrote in the last
  24h), there is no automatic reply at all (see below).

Identity note: an inbound `wa_id` arrives Meta-signed and is matched against phone
columns we curate, so it is as trustworthy as a login. Names in replies come from our
tables, never from the sender-controlled profile name. Handlers must stay idempotent —
`whatsapp_processed_messages` guards redeliveries, but only after a successful insert.

The old menu/flows engine (and its `whatsapp_sessions` state) was removed in favor of
this single response; the `whatsapp_sessions` table still exists but is unused.

## Testing with the Meta test number

1. **Whitelist your personal number**: WhatsApp > API Setup, "To" field → Manage phone
   number list → add your number, confirm the code you receive on WhatsApp. Up to 5.
2. **Local stack**: `supabase start`, then
   `supabase functions serve whatsapp-webhook --env-file supabase/functions/.env`, and
   expose it with `cloudflared tunnel --url http://127.0.0.1:54321`. Point the webhook
   (WhatsApp > Configuration) at
   `https://<tunnel>.trycloudflare.com/functions/v1/whatsapp-webhook`.
3. **Find your exact wa_id**: message the bot once and read it back —
   `SELECT wa_id FROM whatsapp_processed_messages ORDER BY processed_at DESC LIMIT 1;`
   Argentine numbers arrive as `549...`. Never type it by hand: store what Meta sends.
4. **Map your wa_id to roles**: `UPDATE users SET phone = '<wa_id>' WHERE ...` to test
   the admin reply, `UPDATE players SET phone/guardian_phone = '<wa_id>' WHERE ...` to
   test the player reply.
5. For the magic link to point at your dev server, set `DASHBOARD_URL` in the env file
   (defaults to the production URL).

## Production checklist

- Secrets (`supabase secrets set NAME=value`; the function restarts on its own):
  `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_ACCESS_TOKEN` (the
  **permanent System User token** — the panel's 24h token dies with OAuth error 190),
  `WHATSAPP_PHONE_NUMBER_ID` (the number's own id, not the WABA id), and optionally
  `DASHBOARD_URL`.
- The System User must have the **WhatsApp account asset assigned** before generating
  the token, or sends fail with error 190 even with a fresh token. Validate a token
  with `curl -s "https://graph.facebook.com/v21.0/me" -H "Authorization: Bearer <t>"`.
- Deploy with `supabase functions deploy whatsapp-webhook`.
- Admin identity in prod is manual: set each admin's `users.phone` by hand.

## Recordatorio de deuda de los jueves

`supabase/functions/debt-reminders`. pg_cron la llama todos los jueves a las 11:00
UTC (8am en Buenos Aires). Si ese día no tiene `training_sessions`, no hace nada.
Si tiene, le escribe a cada jugador que deba algo: meses cerrados del período, el
mes en curso o los dos. Los montos son los mismos que muestra el dashboard
(deuda cerrada y saldo del mes). El mensaje va al teléfono del jugador **y** al
del tutor. Las becas completas no reciben nada.

Cada envío queda en `whatsapp_reminders`, con una fila por (día, jugador,
teléfono), lo que se le dijo y si Meta lo aceptó. Una corrida repetida no le
escribe dos veces a nadie, y los envíos fallidos se reintentan.

### El template

Un mensaje que inicia el club, fuera de la ventana de 24h, tiene que ser un
template aprobado, y Meta cobra cada uno. Se crea en **WhatsApp Manager >
Message templates**:

- Nombre: `recordatorio_deuda`, categoría **Utility**, idioma **Spanish (ARG)** (`es_AR`)
- Header, de tipo texto y sin variables: `Recordatorio del club`. Meta lo pide, y
  como es fijo, el envío no le pasa nada.
- Cuerpo:

  ```
  Hola! Soy Tampi, el asistente del club 🤖 y fan de los Tampa Bay! Te escribo porque {{1}} tiene un saldo pendiente de {{2}}. Hoy hay entrenamiento y se puede regularizar ahí. Si ya está pago, respondé este mensaje y lo revisamos.
  ```

- Ejemplos para la revisión: `{{1}}` = `tu cuenta`, `{{2}}` = `$30.000 de meses anteriores y $35.000 de noviembre`

Sin footer y sin botones. `{{2}}` es la deuda mes por mes, de la más vieja a la más nueva, con su origen:
los entrenamientos sin pagar con sus fechas, o lo que falta de un mes pagado en
parte. Por ejemplo: `$40.000 de septiembre (saldo de: entrenamientos del 3/9 y
10/9 sin pagar), $60.000 de octubre (resto del mes de las 22hs: se pagaron $40.000
de $100.000) y $30.000 de noviembre (entrenamiento del 12/11 sin pagar)`. Los
montos son los del dashboard: un pago de deuda salda primero el mes más viejo
("saldo de:" indica que ese mes ya se pagó en parte), y un mes pagado en parte que
se condonó al cerrar no aparece. El del mes en curso se muestra entero, aunque
después se condone. Una variable de template no admite saltos de línea, así que
va todo en una línea. Si pasa de 600 caracteres, queda solo el monto de cada mes.
Cambiar este texto no requiere volver a aprobar el template.

`{{1}}` es `tu cuenta` para el jugador y `la cuenta de <nombre>` para el tutor. Si
el template se aprueba con otro nombre o idioma, se cambia con
`WHATSAPP_REMINDER_TEMPLATE` / `WHATSAPP_REMINDER_LANGUAGE`. Hasta que esté
aprobado, cada envío falla y queda `failed` con el error de Meta.

Sin la verificación del negocio, Meta limita los mensajes que inicia el club a 250
por día. Los recordatorios entran de sobra.

### Puesta en producción

1. El secreto que comparten el cron y la función:

   ```
   SECRET=$(openssl rand -hex 32)
   supabase secrets set DEBT_REMINDERS_SECRET=$SECRET
   ```

2. El mismo secreto y la URL del proyecto en el vault (SQL editor):

   ```sql
   select vault.create_secret('https://<ref>.supabase.co', 'project_url');
   select vault.create_secret('<SECRET>', 'debt_reminders_secret');
   ```

   Sin `project_url`, el job corre y no llama a nadie.

3. `supabase db push` (tabla y cron) y `supabase functions deploy debt-reminders`. `verify_jwt = false` sale de `supabase/config.toml`: el cron no manda JWT, y con `verify_jwt` en true el gateway lo rechaza antes de llegar a la función.

4. Antes del primer jueves, revisar a quién le escribiría sin mandar nada:

   ```
   curl -s -X POST 'https://<ref>.supabase.co/functions/v1/debt-reminders' \
     -H "x-reminders-secret: $SECRET" -H 'content-type: application/json' \
     -d '{"dry": true, "date": "2026-11-12"}'
   ```

   `dry` calcula y devuelve la lista. `date` sólo se acepta junto con `dry`.

Para ver qué salió: `select * from whatsapp_reminders order by created_at desc;`
Las corridas del cron: `select * from cron.job_run_details order by start_time desc;`
Las respuestas de la función: `select * from net._http_response order by created desc;`

## Aviso de pago registrado

Cada pago que se registra, desde el dashboard o desde el bot, le manda un
WhatsApp al jugador y a su tutor (una vez por teléfono) con lo que se registró y
lo que queda debiendo de entrenamientos. Avisan todos los conceptos:
entrenamiento, mes, medio mes, pago de deuda, matrícula y torneo. Las becas
completas también lo reciben (pagan matrícula y torneos), con saldo `$0`.

Lo dispara un trigger en `payments` (`payments_whatsapp_receipt`), que llama a la
función `payment-receipts` por `pg_net` con el id del pago. El pedido sale recién
cuando el insert hace commit. Usa la misma URL y el mismo secreto del vault que el
cron de los recordatorios (`project_url`, `debt_reminders_secret`); sin ellos no
llama a nadie. Un insert de más de 5 pagos juntos no avisa: eso es una carga o
una migración, no alguien cobrando. El trigger nunca hace fallar el insert.

`whatsapp_receipts` guarda una fila por (pago, teléfono): qué se le dijo y si Meta
lo aceptó. Llamar dos veces por el mismo pago no escribe dos veces, y un envío
fallido se reintenta. Un pago borrado antes de que llegue la llamada no avisa;
uno borrado después ya avisó.

### Pausar los avisos

Para probar algo con cobros de verdad sin escribirle a nadie: **🔕 Avisos de
pago** en el dashboard (solo ROOT) los pausa 15 min, 30 min, 1 h o 2 h, y se
reanudan solos al vencer, o antes con "Reanudar ya". La pausa es una fila de
`app_settings` (`payment_receipts_pause`, `{"until": …}`) que el trigger lee
antes de llamar a nadie. Los cobros registrados durante la pausa no avisan
nunca: eran la prueba. Quién pausó y reanudó queda en [Actividad](actividad.md).
No afecta los recordatorios de los jueves.

### El template

En **WhatsApp Manager > Message templates**:

- Nombre: `pago_registrado`, categoría **Utility**, idioma **Spanish (ARG)** (`es_AR`)
- Header, de tipo texto y sin variables: `Pago registrado`
- Cuerpo:

  ```
  Hola! Soy Tampi, el asistente del club 🤖 y fan de los Tampa Bay! Te aviso que registramos en {{1}} un pago de {{2}}. Saldo pendiente de entrenamientos: {{3}}. Si algo no coincide, respondé este mensaje y lo revisamos.
  ```

- Ejemplos para la revisión: `{{1}}` = `tu cuenta`, `{{2}}` = `$35.000 (entrenamiento del 12/11)`, `{{3}}` = `$0`

Sin footer y sin botones. `{{1}}` es `tu cuenta` o `la cuenta de <nombre>`. `{{2}}`
es el monto y el concepto: `entrenamiento del 12/11`, `mes de noviembre de las
22hs`, `medio mes de noviembre de las 22hs`, `pago de deuda`, `matrícula`,
`torneo Clausura 2026` (`… completo` si es el pago anticipado). `{{3}}` es la
deuda de entrenamientos después del pago, mes por mes como en el recordatorio, o
`$0`. El texto está copiado en `supabase/functions/_shared/receiptTemplate.ts`
para el topic: si cambia en Meta, cambia ahí. Otro nombre o idioma:
`WHATSAPP_RECEIPT_TEMPLATE` / `WHATSAPP_RECEIPT_LANGUAGE`. Hasta que esté
aprobado, cada envío falla y queda `failed`.

### Puesta en producción

1. Crear el template y esperar que esté **Active**. El trigger ya está andando
   desde el `db push`: mientras tanto los avisos fallan y quedan `failed` (no se
   reintentan solos).
2. `supabase db push` y `supabase functions deploy payment-receipts whatsapp-webhook`.
3. Probar con un pago existente, sin mandar nada:

   ```
   curl -s -X POST 'https://<ref>.supabase.co/functions/v1/payment-receipts' \
     -H "x-reminders-secret: $SECRET" -H 'content-type: application/json' \
     -d '{"payment_id": "<uuid>", "dry": true}'
   ```

Para ver qué salió: `select * from whatsapp_receipts order by created_at desc;`

## Las conversaciones, en un grupo de Telegram con topics

El número vive en la Cloud API y no se puede abrir desde la app. Las
conversaciones se leen y se contestan en un supergrupo de Telegram con
**topics**, un topic por número.

**Cuando alguien escribe**, el webhook busca el topic de ese número. Si no hay,
lo crea, con el nombre del jugador, "Tutor de …" o el número. Si estaba cerrado,
lo reabre. Si alguien lo borró, crea otro. Después publica, en este orden:

1. un separador `━━━━  12/11  ━━━━`, si en el topic no hubo movimiento en las
   últimas 24h: marca dónde empieza una conversación nueva;
2. los recordatorios y avisos de pago que esa persona recibió y el topic todavía
   no mostró, con el texto exacto que le llegó;
3. su mensaje. Las fotos, audios, videos, documentos y stickers se descargan de
   Meta y se suben al topic, así que se ven y se escuchan ahí. Llevan `📩` y el
   texto que traían. Lo que Telegram no muestra en su formato (un audio `.amr`,
   un video `.3gp`, un sticker animado) se sube como documento. Si pesa más de
   50 MB, el límite de Telegram, o no se pudo descargar, llega solo el aviso. Una
   ubicación llega como link a Google Maps, y un contacto con su nombre y teléfono.

**Las reacciones** llegan como respuesta al mensaje del topic al que reaccionó:
`📩 reaccionó 👍`, o `📩 sacó su reacción`. Sirve para lo que mandó la persona, lo
que el club le escribió desde el topic, y los recordatorios y avisos de pago (si
el topic todavía no los mostraba, los muestra antes de la reacción). Las
respuestas automáticas del bot no están en el topic, así que esas reacciones
dicen "a un mensaje automático del club"; las de un topic que se borró, "a un
mensaje anterior de la conversación". Una reacción no recibe la respuesta
automática, y no cuenta para la ventana de 24h. `whatsapp_inbox_posts` guarda en
qué mensaje del topic quedó cada uno, para poder responderlo.

**Un recordatorio no abre topic.** Se muestra la primera vez que la persona
escribe después de recibirlo. Si nunca contesta, el único rastro en Telegram es
el resumen del jueves, que va al topic General: enviados, fallidos y el error de
cada uno.

**Lo que el club escribe en el topic** le llega a esa persona por WhatsApp como un
mensaje del club, sin firma. Excepciones:

- lo que empieza con `//` es un comentario interno y queda en el grupo;
- fotos, audios y archivos no se reenvían; el bot avisa en el topic;
- WhatsApp solo deja escribir texto libre hasta 24h después del último mensaje
  de la persona. Un recordatorio **no** abre esa ventana. Pasadas las 24h, el bot
  avisa en el topic que no le llegó, y hay que esperar a que vuelva a escribir.

**Cada mensaje del club que sale lleva una reacción**, como los checks de
WhatsApp. Telegram no deja que un bot reaccione con ✓, así que se usan tres de
las reacciones estándar, y cada una reemplaza a la anterior:

- 🕊 enviado: Meta lo aceptó;
- 👌 entregado: llegó al teléfono;
- 👀 leído: solo si la persona tiene activadas las confirmaciones de lectura.

Lo que no sale queda sin reacción, y el bot contesta ⚠️ con el motivo: pasaron
más de 24h, era una foto o un archivo, o WhatsApp lo rechazó, en el momento o
después de haberlo aceptado. En ese último caso se saca el 🕊 que ya tenía.
Ninguna de las reacciones que Telegram permite a un bot se lee como "no llegó". Un mensaje sin reacción y sin aviso no se intentó mandar: por ejemplo,
porque empezaba con `//`. El vínculo entre cada mensaje de WhatsApp y su mensaje en
Telegram está en `whatsapp_relay_marks`. Los avisos llegan por el mismo webhook de
Meta, en el campo `messages`, que ya está suscripto.

**Los admins anónimos** ("Permanecer anónimo" en sus permisos) escriben con el
nombre del grupo. Para Telegram los manda un bot (GroupAnonymousBot) firmado por
el grupo, y el relay los trata como una persona del club: se reenvían igual.

**La respuesta automática** (el registro de pagos) no sale mientras el club haya
escrito en el topic en las últimas 24h: alguien le está contestando. Fuera de eso,
a cada mensaje le sigue respondiendo como siempre, más "Le pasamos tu mensaje al
club.".

**Lo que empieza con `//` tampoco sale de WhatsApp.** Es la misma regla que en los
topics: `//` no sale del lugar donde se escribió. Así un admin pide su link de
login (`//login`, o `//` y cualquier cosa) sin abrir un topic, y recibe la
respuesta de siempre. Sin el prefijo, el mensaje de un admin llega al grupo como
el de cualquiera.

### Puesta en marcha

1. Crear un grupo en Telegram y activar **Topics** en la configuración del grupo
   (eso lo convierte en supergrupo).
2. Agregar al bot del club (el de `telegram-webhook`) y hacerlo **administrador**
   con permiso para **gestionar topics**. Siendo admin recibe todos los mensajes
   del grupo, no solo los comandos: es lo que necesita para reenviar lo que
   escriben en los topics.
3. Escribir `/chatid` en el grupo. El bot contesta el id (empieza con `-100`).
4. `supabase secrets set WHATSAPP_INBOX_TELEGRAM_CHAT_ID=<id>`. `TELEGRAM_BOT_TOKEN`
   y los de WhatsApp ya están cargados: los secretos son de todo el proyecto.
5. `supabase db push` y desplegar `whatsapp-webhook`, `telegram-webhook` y
   `debt-reminders`.

Fuera de los topics de conversaciones, el bot no contesta en el grupo lo que no
es un comando suyo.
