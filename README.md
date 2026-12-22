# Notification Hub (PoC)

Microservicio minimalista de notificaciones en **Node.js (CommonJS)** y **Express**, con carga dinámica de canales, aislamiento de fallos por canal, integración opcional con **SendGrid**, pruebas con Jest, interfaz web de pruebas y soporte para Docker.

## Demo en vivo (Render)

- **URL:** `https://<tu-servicio>.onrender.com` *(abre la interfaz HTML para probar el endpoint directamente desde el navegador)*.
- **Nota:** Al estar desplegado en el plan gratuito de Render, la primera petición tras un periodo de inactividad puede tardar ~30 segundos en despertar la instancia (*cold start*).

## Estructura

```text
.
├── app.js
├── app.test.js
├── index.html
├── Dockerfile
├── docker-compose.yml
├── package.json
├── README.md
├── TECH_SPEC.md
└── channels/
    ├── index.js
    ├── email.js
    └── slack.js
```

## Instalación y ejecución local

```bash
npm install
npm start
```

El servidor inicia en `http://localhost:3000` (configurable con `PORT`).

### Envío real de correos con SendGrid (opcional)

Por defecto el canal `email` opera en modo simulado. Para enviar correos reales usando la API v3 de SendGrid (sin instalar dependencias extra), define estas dos variables de entorno con tu API Key y un remitente verificado en SendGrid:

```bash
SENDGRID_API_KEY="SG.tu_api_key"
SENDGRID_FROM_EMAIL="tu_remitente_verificado@tudominio.com"
```

También puedes pasar `payload.subject` opcionalmente en el JSON del request (si se omite usa `[<event_type>] Notification`).

## Pruebas unitarias y de integración (Jest)

```bash
npm test
```

## Ejecución con Docker

Con Docker Compose:

```bash
docker compose up --build
```

O directamente con Docker:

```bash
docker build -t notification-hub .
docker run -p 3000:3000 notification-hub
```

## Endpoints

- `GET /` — Interfaz HTML interactiva (`index.html`) para probar el endpoint desde el navegador.
- `GET /health` — Verifica que el servicio está activo (`{ "status": "ok" }`).
- `GET /v1/notifications/channels` — Lista los canales cargados dinámicamente.
- `POST /v1/notifications/dispatch` — Recibe un evento y despacha notificaciones en paralelo (`200` éxito total, `207` éxito parcial, `422` todos fallaron, `400` payload inválido).

## Ejemplos con `curl`

### 1. Éxito total (`200 OK`)

```bash
curl -i -X POST http://localhost:3000/v1/notifications/dispatch \
  -H "Content-Type: application/json" \
  -d '{
    "event_type": "USER_WELCOME",
    "channels": ["slack", "email"],
    "payload": {
      "user_id": "12345",
      "email": "dev@example.com",
      "message": "Bienvenido a la plataforma"
    }
  }'
```

### 2. Fallo parcial (`207 Multi-Status`)

`slack` se envía correctamente mientras `email` falla por ausencia de `payload.email` (o si se incluye un canal inexistente):

```bash
curl -i -X POST http://localhost:3000/v1/notifications/dispatch \
  -H "Content-Type: application/json" \
  -d '{
    "event_type": "USER_WELCOME",
    "channels": ["slack", "email"],
    "payload": {
      "user_id": "12345",
      "message": "Bienvenido a la plataforma"
    }
  }'
```

### 3. Ruteo automático por `event_type` (omitiendo `channels`)

Usa las reglas por defecto definidas en `app.js` (ej. `USER_WELCOME` → `["email", "slack"]`, `ORDER_CREATED` → `["email"]`):

```bash
curl -i -X POST http://localhost:3000/v1/notifications/dispatch \
  -H "Content-Type: application/json" \
  -d '{
    "event_type": "ORDER_CREATED",
    "payload": {
      "order_id": "ORD-1001",
      "email": "cliente@example.com",
      "message": "Tu pedido fue confirmado"
    }
  }'
```

## Cómo agregar un nuevo canal (ej. `telegram.js`) sin tocar `app.js`

1. Crea el archivo `channels/telegram.js` exportando `{ name, validate, send }`:

```js
function validate(payload) {
  if (!payload || typeof payload.chat_id !== 'string' || !payload.chat_id.trim()) {
    return 'Field "payload.chat_id" must be a non-empty string';
  }
  if (typeof payload.message !== 'string' || !payload.message.trim()) {
    return 'Field "payload.message" must be a non-empty string';
  }
  return null;
}

async function send(eventType, payload) {
  const detail = `Telegram simulated to ${payload.chat_id} [${eventType}]: ${payload.message.trim()}`;
  console.log(`[telegram] ${detail}`);

  return {
    channel: 'telegram',
    status: 'sent',
    detail,
    sentAt: new Date().toISOString(),
  };
}

module.exports = {
  name: 'telegram',
  validate,
  send,
};
```

2. Reinicia el servidor (`npm start`). `channels/index.js` lo descubrirá automáticamente y estará disponible en `GET /v1/notifications/channels` y en `POST /v1/notifications/dispatch` con `"channels": ["telegram"]`.
