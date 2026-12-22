# Notification Hub (PoC)

Servicio de notificaciones en Node.js (CommonJS) y Express. Expone un endpoint único para recibir eventos y despacharlos a distintos canales con carga dinámica de adaptadores, aislamiento de fallos por canal, envío opcional de correos reales con SendGrid, pruebas en Jest y soporte para Docker.

## Demo en vivo

- URL: https://test-te17.onrender.com/
- Al entrar en la raíz se carga una página HTML simple para probar `POST /v1/notifications/dispatch` desde el navegador.
- Nota: está montado en el plan gratuito de Render, así que si estuvo inactivo la primera petición puede tardar ~30 segundos en despertar la instancia.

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

Levanta en `http://localhost:3000` (o el puerto definido en `PORT`).

### Envío real con SendGrid (opcional)

Por defecto el canal `email` funciona en modo simulado. Si quieres enviar correos reales contra la API v3 de SendGrid, crea un archivo `.env` en la raíz (o configura las variables en Render / Docker) con tu API Key y un remitente verificado en SendGrid:

```env
PORT=3000
SENDGRID_API_KEY=SG.tu_api_key
SENDGRID_FROM_EMAIL=remitente_verificado@tudominio.com
```

`app.js` lee el `.env` local al iniciar sin librerías extra. También puedes mandar `payload.subject` opcionalmente; si no viene, usa `[<event_type>] Notification`.

## Pruebas (Jest)

```bash
npm test
```

## Ejecución con Docker

Con Docker Compose:

```bash
docker compose up --build
```

O directo con Docker:

```bash
docker build -t notification-hub .
docker run -p 3000:3000 notification-hub
```

## Endpoints

- `GET /`: Interfaz HTML (`index.html`) para probar el servicio desde el navegador.
- `GET /health`: Verifica que el servicio responde (`{ "status": "ok" }`).
- `GET /v1/notifications/channels`: Devuelve los canales cargados desde `channels/`.
- `POST /v1/notifications/dispatch`: Recibe el evento y despacha en paralelo (`200` todo ok, `207` fallo parcial, `422` todos fallaron, `400` payload inválido).

## Ejemplos con `curl`

### 1. Éxito total (200)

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

### 2. Fallo parcial (207)

`slack` se envía correctamente mientras `email` falla por no traer `payload.email`:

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

### 3. Ruteo por `event_type` (sin mandar `channels`)

Usa el mapa `EVENT_ROUTING` de `app.js` (`USER_WELCOME` -> `["email", "slack"]`, `ORDER_CREATED` -> `["email"]`, `SECURITY_ALERT` -> `["slack", "email"]`):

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

## Cómo agregar un canal nuevo (ej. `telegram.js`) sin tocar `app.js`

1. Crea `channels/telegram.js` exportando `{ name, validate, send }`:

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

2. Reinicia el servidor (`npm start`). `channels/index.js` lo carga automáticamente y queda disponible en `GET /v1/notifications/channels` y en `POST /v1/notifications/dispatch` con `"channels": ["telegram"]`.
