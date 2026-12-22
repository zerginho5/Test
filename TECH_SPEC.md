# Technical Design Document (RFC): Notification Hub

- Versión: 1.0
- Stack PoC: Node.js (CommonJS) + Express (`jest` únicamente como dependencia de desarrollo para pruebas)
- Demo desplegada: https://test-te17.onrender.com/

---

## 1. Overview y Arquitectura

### 1.1 Contexto y Objetivo
Centralizar el envío de notificaciones hacia distintos canales (Email, Slack, SMS, Telegram, Push, etc.) detrás de un microservicio único (**Notification Hub**). Con esto evitamos que cada servicio interno implemente su propia integración con proveedores, duplique validaciones o maneje reintentos y errores de forma inconsistente.

La PoC busca mantener la base lo más simple y mantenible posible sin sacrificar desacople:
- Un único endpoint de despacho: `POST /v1/notifications/dispatch`.
- Dependencias mínimas: solo `express` en producción y módulos nativos de Node (`fs`, `path`, `fetch`).
- Auto-descubrimiento de canales: cualquier archivo `.js` agregado en `channels/` que exporte `{ name, validate, send }` queda registrado al iniciar el servicio sin editar `app.js` ni `channels/index.js`.

### 1.2 Arquitectura de la PoC (Componentes)

```mermaid
flowchart LR
    Client["Servicio Emisor"] -->|"POST /v1/notifications/dispatch"| API["Express App (app.js)"]
    Client -.->|"GET /v1/notifications/channels"| API
    Client -.->|"GET /health"| API

    API --> VALID["Validación HTTP y JSON"]
    VALID --> ROUTER["Resolución de Canales (explicit o EVENT_ROUTING)"]
    ROUTER --> FANOUT["Despacho Paralelo (Promise.allSettled)"]

    FANOUT --> REG["Channel Registry (channels/index.js)"]
    REG -.->|"Auto-discovery via fs + path"| EMAIL["channels/email.js"]
    REG -.->|"Auto-discovery via fs + path"| SLACK["channels/slack.js"]
    REG -.->|"Extensión futura sin tocar app.js"| TG["channels/telegram.js"]

    FANOUT --> RESP["Respuesta Granular (200 / 207 / 422)"]
```

### 1.3 Diagrama de Secuencia (Flujo Principal y Fallo Parcial)

```mermaid
sequenceDiagram
    autonumber
    participant C as Servicio Cliente
    participant A as app.js (Express)
    participant R as channels/index.js
    participant S as channels/slack.js
    participant E as channels/email.js

    C->>A: POST /v1/notifications/dispatch
    A->>A: Validar JSON, event_type y payload
    A->>A: Resolver canales (channels explícito o EVENT_ROUTING)

    alt Petición inválida o sin canales resolubles
        A-->>C: 400 Bad Request
    else Canales resueltos (ej. slack, email)
        par Ejecución paralela con Promise.allSettled
            A->>R: getChannel("slack")
            R-->>A: slack module
            A->>S: validate(payload) -> null
            A->>S: send(eventType, payload)
            S-->>A: { channel: "slack", status: "sent", ... }
        and
            A->>R: getChannel("email")
            R-->>A: email module
            A->>E: validate(payload) -> "Missing email" (ejemplo)
            E-->>A: Error aislado para email
        end

        A->>A: Consolidar resultados y contar éxitos/fallos
        Note over A: Todos OK -> 200 | Parcial -> 207 | Todos fallan -> 422
        A-->>C: 207 Multi-Status con detalle por canal
    end
```

### 1.4 Arquitectura Objetivo en Producción

El contrato del endpoint único y el contrato de los adaptadores (`channels/*.js`) no cambian al escalar a producción. El salto consiste en colocar una capa de colas entre el API y los workers de entrega:

```mermaid
flowchart LR
    Client["Servicios Internos"] --> GW["API Gateway (Auth + Rate Limit)"]
    GW --> API["Notification Hub API (202 Accepted)"]
    API --> IDEM["Redis (Idempotency-Key)"]
    API -->|"Fan-out: 1 mensaje por canal"| MQ["Colas por Canal (SQS / RabbitMQ / BullMQ)"]

    MQ --> W_EMAIL["Worker Email (channels/email.js)"]
    MQ --> W_SLACK["Worker Slack (channels/slack.js)"]
    MQ --> W_TG["Worker Telegram (channels/telegram.js)"]

    W_EMAIL -->|"Reintentos agotados"| DLQ["Dead Letter Queue (DLQ)"]
    W_SLACK -->|"Reintentos agotados"| DLQ
    W_TG -->|"Reintentos agotados"| DLQ
```

---

## 2. Justificación de Decisiones (Trade-offs)

| Decisión | Alternativa descartada | Por qué se eligió | Desventajas / camino a producción |
| :--- | :--- | :--- | :--- |
| Despacho paralelo síncrono (`Promise.allSettled` + `200`/`207`/`422`) en la PoC | Cola asíncrona externa (`202 Accepted` + Redis/RabbitMQ) desde el inicio | Permite levantar y probar la PoC sin infraestructura extra y devuelve el resultado exacto de cada canal en la misma respuesta. | En alto tráfico acopla la respuesta HTTP a la latencia del proveedor más lento y no persiste fallos ante caídas. En producción se mueve a colas por canal conservando `channels/*.js` intacto. |
| `Promise.allSettled` con respuesta granular (`207`) | `Promise.all` o envío secuencial en un `for` | Si un canal falla o no existe, los demás igual se ejecutan; además el tiempo total es el del canal más lento y no la suma de todos. | El servicio cliente tiene que revisar `results[]` cuando recibe un `207` para identificar fallos parciales. |
| Auto-discovery en `channels/index.js` (`fs` + `path`) | `switch (channel)` en `app.js` o registro manual | Cumple Open/Closed de forma directa: agregar `telegram.js` requiere cero cambios en `app.js` ni en `channels/index.js`. | Un canal mal exportado se detecta al arrancar; por eso `channels/index.js` valida que existan `name`, `validate` y `send` al cargar. |
| Funciones y objetos planos en CommonJS | Clases, herencia (`BaseChannel`) o frameworks como NestJS | Menos boilerplate, código fácil de leer y probar sin depender de decoradores ni jerarquías de herencia. | No hay chequeo de tipos en compilación; se compensa con un contrato mínimo de 3 campos y pruebas automatizadas en `app.test.js`. |
| Ruteo híbrido (`channels` explícito + `EVENT_ROUTING`) | Exigir siempre `channels` o permitir solo reglas internas | Sirve tanto para servicios que ya saben a qué canal enviar como para los que solo publican un `event_type` de dominio (`ORDER_CREATED`). | Hoy las reglas viven en memoria; en producción conviene sacar `EVENT_ROUTING` a base de datos o configuración dinámica con caché. |

---

## 3. Contrato de API y Eventos

### 3.1 Endpoints

| Método | Ruta | Uso |
| :--- | :--- | :--- |
| `POST` | `/v1/notifications/dispatch` | Endpoint principal para recibir eventos y despachar notificaciones. |
| `GET` | `/v1/notifications/channels` | Lista los canales cargados dinámicamente. |
| `GET` | `/health` | Healthcheck básico (`{ "status": "ok" }`). |
| `GET` | `/` | Página HTML simple (`index.html`) para pruebas manuales desde el navegador. |

### 3.2 Petición (`POST /v1/notifications/dispatch`)

Headers:
- `Content-Type: application/json`
- Opcionales recomendados en producción: `Idempotency-Key` (evitar duplicados en reintentos de red) y `X-Correlation-Id` (trazabilidad entre servicios).

Body:
```json
{
  "event_type": "USER_WELCOME",
  "channels": ["slack", "email"],
  "payload": {
    "user_id": "12345",
    "email": "dev@example.com",
    "message": "Bienvenido a la plataforma"
  }
}
```

| Campo | Tipo | Obligatorio | Reglas |
| :--- | :--- | :---: | :--- |
| `event_type` | `string` | Sí | String no vacío (se normaliza a mayúsculas). |
| `channels` | `string[]` | No | Arreglo no vacío de strings (se normaliza a minúsculas y se deduplica). Si se omite, se busca en `EVENT_ROUTING[event_type]`. |
| `payload` | `object` | Sí | Objeto JSON plano. Cada canal valida solo los campos que requiere (por ejemplo, `email` exige `payload.email` y acepta `payload.subject` opcional). |

### 3.3 Respuestas HTTP

#### 200 OK (todos los canales entregados)
```json
{
  "event_type": "USER_WELCOME",
  "status": "sent",
  "summary": { "total": 2, "sent": 2, "failed": 0 },
  "results": [
    {
      "channel": "slack",
      "status": "sent",
      "detail": "Slack message simulated to #general [USER_WELCOME]: Bienvenido a la plataforma",
      "sentAt": "2026-12-21T23:00:00.000Z"
    },
    {
      "channel": "email",
      "status": "sent",
      "detail": "Email sent via SendGrid to dev@example.com [USER_WELCOME]",
      "sentAt": "2026-12-21T23:00:00.120Z"
    }
  ]
}
```

#### 207 Multi-Status (éxito parcial)
```json
{
  "event_type": "USER_WELCOME",
  "status": "partial",
  "summary": { "total": 2, "sent": 1, "failed": 1 },
  "results": [
    {
      "channel": "slack",
      "status": "sent",
      "detail": "Slack message simulated to #general [USER_WELCOME]: Bienvenido a la plataforma",
      "sentAt": "2026-12-21T23:00:00.000Z"
    },
    {
      "channel": "email",
      "status": "failed",
      "error": "Field \"payload.email\" must be a valid email address"
    }
  ]
}
```

#### 422 Unprocessable Entity (todos los canales fallaron)
Devuelve el mismo formato JSON que `200`/`207`, con `"status": "failed"` y el detalle del error por cada canal dentro de `results[]`.

#### 400 Bad Request (error de contrato o JSON malformado)
```json
{
  "error": "Field \"event_type\" must be a non-empty string"
}
```

#### 404 Not Found / 500 Internal Server Error
```json
{
  "error": "Route not found"
}
```

### 3.4 Contrato de cada canal (`channels/*.js`)
Cada módulo en `channels/` exporta un objeto plano con tres propiedades:

```js
module.exports = {
  name: 'email',
  validate(payload) { /* devuelve string con error o null */ },
  async send(eventType, payload) {
    /* devuelve { channel, status: 'sent', detail, sentAt } */
  },
};
```

En la PoC, `channels/email.js` envía correos reales contra la API v3 de SendGrid usando `fetch` nativo de Node (con timeout de 5 s vía `AbortSignal.timeout`) cuando `SENDGRID_API_KEY` y `SENDGRID_FROM_EMAIL` están configuradas; si no están definidas, cae automáticamente en modo simulado.

---

## 4. Estrategia de Extensibilidad

El desacople se apoya en tres decisiones simples:
1. **Strategy funcional:** cada canal encapsula su propia validación (`validate`) y envío (`send`) respetando la misma firma.
2. **Registry con auto-discovery (`channels/index.js`):** recorre `channels/*.js` con `fs.readdirSync` y `path.join` excluyendo `index.js`, evitando listas manuales de `require` en el núcleo.
3. **Separación entre ruteo y proveedor:** `app.js` no conoce detalles de SendGrid, Slack ni Telegram; solo resuelve canales, ejecuta en paralelo y consolida resultados.

### 4.1 Cómo agregar un nuevo canal (ej. `telegram`)
No se modifica `app.js` ni `channels/index.js`:
1. Crear `channels/telegram.js` exportando `{ name: 'telegram', validate, send }`.
2. Reiniciar el servicio. Queda disponible de inmediato en `GET /v1/notifications/channels` y en `POST /v1/notifications/dispatch`.

Este flujo está cubierto en `app.test.js` creando un archivo temporal `channels/telegram.js`, recargando la app y validando que se descubra y despache sin tocar el núcleo.

### 4.2 Cómo agregar un nuevo tipo de evento (ej. `INVOICE_PAID`)
- Si el cliente manda `channels` en la petición, no hace falta ningún cambio en el servicio.
- Si se requiere ruteo automático por defecto, basta agregar la clave en `EVENT_ROUTING` (ej. `INVOICE_PAID: ['email', 'telegram']`). En producción ese mapa se leería desde configuración o base de datos.

---

## 5. Manejo de Errores y Resiliencia

### 5.1 Qué cubre la PoC hoy
1. **Validación HTTP temprana (`400`):** captura JSON malformado (`SyntaxError`), falta de `event_type`/`payload` o eventos sin canales resolubles antes de ejecutar envíos.
2. **Validación aislada por canal:** cada canal valida sus propios campos antes de llamar a `send()`.
3. **Aislamiento de fallos en paralelo (`Promise.allSettled`):** un error de red, un `401` de SendGrid o un canal inexistente no detiene el envío hacia los demás canales.
4. **Timeouts en llamadas externas:** `channels/email.js` corta llamadas lentas a SendGrid a los 5 segundos con `AbortSignal.timeout(5000)`.

### 5.2 Diseño de Resiliencia para Producción
Para operar con alto volumen y múltiples proveedores externos, se suman cinco piezas sobre esta misma base:

1. **Asincronía (`202 Accepted`) + fan-out en colas por canal:**
   - El endpoint valida el contrato, publica un mensaje independiente por cada canal destino en un broker (SQS, RabbitMQ o BullMQ/Redis) y responde `202 Accepted` con un `notification_id`.
   - Al separar 1 mensaje por canal, si Slack falla solo se reintenta Slack sin reenviar el correo por duplicado.

2. **Clasificación de fallos y reintentos (Exponential Backoff + Jitter):**
   - Errores transitorios (`429`, `5xx`, timeouts o caídas de red): se reintentan hasta `maxRetries` (3 a 5 intentos) con backoff exponencial y jitter aleatorio para evitar picos sincronizados al recuperarse un proveedor:
     ```text
     delay = baseDelay * 2^(intento - 1) * jitter(0.8 .. 1.2)
     ```
   - Errores permanentes (`400`, `401`, `403` o payload inválido): no se reintentan y pasan directo a DLQ.

3. **Dead Letter Queue (DLQ):**
   - Los mensajes que agotan reintentos o fallan de forma permanente caen a una DLQ guardando `notification_id`, `correlation_id`, `event_type`, `channel`, `payload`, `attempts`, `failedAt` y el error.
   - Permite configurar alertas sobre el tamaño de la DLQ y reprocesar mensajes (*redrive*) una vez resuelto el incidente.

4. **Rate Limiting (entrante y saliente):**
   - Entrante: límite por servicio cliente/IP en API Gateway o Redis (*sliding window*), devolviendo `429 Too Many Requests` con header `Retry-After`.
   - Saliente: cada worker controla su propia tasa y concurrencia según las cuotas del proveedor (ej. límites por segundo de Slack, SendGrid o Twilio).

5. **Idempotencia y Circuit Breaker:**
   - Idempotencia: guardar `Idempotency-Key` en Redis con TTL (ej. 24 h) para no duplicar envíos cuando un cliente reintenta por timeout.
   - Circuit Breaker por proveedor: abrir el circuito temporalmente si un tercero presenta una tasa alta de fallos para evitar saturar workers y derivar los mensajes a reintento diferido.
