# Technical Design Document (RFC): Notification Hub

- **Versión:** 1.0
- **Estado:** Propuesta Arquitectónica + Proof of Concept operativa
- **Stack de la PoC:** Node.js (CommonJS) + Express (JavaScript puro, sin dependencias externas adicionales)

---

## 1. Overview y Arquitectura

### 1.1 Contexto y Objetivo
Centralizar el envío de notificaciones hacia distintos canales (Email, Slack, SMS, Telegram, Push, etc.) detrás de un único microservicio (**Notification Hub**) para evitar que cada servicio interno implemente integraciones directas, duplique validaciones o maneje fallos de proveedores de forma inconsistente.

El diseño prioriza **simplicidad extrema, bajo acoplamiento y extensibilidad directa**:
- **Un único endpoint de despacho:** `POST /v1/notifications/dispatch`.
- **Cero dependencias innecesarias:** solo `express` y módulos nativos de Node (`fs`, `path`).
- **Auto-descubrimiento de canales:** cualquier módulo agregado en `channels/` que respete el contrato `{ name, validate, send }` queda disponible automáticamente al iniciar el servicio, sin modificar `app.js` ni `channels/index.js`.

### 1.2 Arquitectura de la PoC (Diagrama de Componentes)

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

### 1.4 Arquitectura Objetivo en Producción (Evolución sin romper contratos)

El contrato HTTP del endpoint único y el contrato de los canales (`channels/*.js`) se mantienen intactos al escalar a producción; únicamente se introduce una capa de mensajería asíncrona entre el API y los *workers* de entrega:

```mermaid
flowchart LR
    Client["Servicios Internos"] --> GW["API Gateway (Auth + Rate Limit)"]
    GW --> API["Notification Hub API (202 Accepted)"]
    API --> IDEM["Redis (Idempotency-Key)"]
    API -->|"Fan-out: 1 evento por canal"| MQ["Broker / Colas por Canal (SQS / RabbitMQ / BullMQ)"]

    MQ --> W_EMAIL["Worker Email (channels/email.js)"]
    MQ --> W_SLACK["Worker Slack (channels/slack.js)"]
    MQ --> W_TG["Worker Telegram (channels/telegram.js)"]

    W_EMAIL -->|"Reintentos agotados"| DLQ["Dead Letter Queue (DLQ)"]
    W_SLACK -->|"Reintentos agotados"| DLQ
    W_TG -->|"Reintentos agotados"| DLQ
```

---

## 2. Justificación de Decisiones (Trade-offs)

| Decisión | Alternativa considerada | Pros de la decisión elegida | Contras y mitigación |
| :--- | :--- | :--- | :--- |
| **Despacho síncrono paralelo (`Promise.allSettled`) con `200`/`207`/`422` en la PoC** | Cola asíncrona externa (`202 Accepted` + Redis/RabbitMQ) desde el día 1 | Cero infraestructura externa, retroalimentación inmediata del estado de cada canal, ideal para validar contratos y reglas de ruteo en una PoC liviana. | En producción acopla la latencia HTTP al proveedor más lento y no persiste fallos si el proceso cae. **Mitigación:** en la sección 5 se detalla la transición directa a colas por canal manteniendo intacto `channels/*.js`. |
| **`Promise.allSettled` con respuesta granular (`207 Multi-Status`)** | `Promise.all` (fallar todo si un canal falla) o ejecución secuencial con `for...of` | Aísla fallos parciales (si `email` falla, `slack` igualmente se entrega) y reduce la latencia total al tiempo del canal más lento en lugar de la suma de todos. | El cliente debe inspeccionar `results[]` ante un `207` para saber qué canal falló. |
| **Auto-descubrimiento dinámico en `channels/index.js` (`fs` + `path`)** | `switch (channel)` en `app.js` o registro manual centralizado | Cumple estrictamente el **Open/Closed Principle (OCP)**: agregar `telegram.js` requiere **0 cambios** en `app.js` y `channels/index.js`. | Los errores de un módulo mal formado se detectan al arrancar el servidor. **Mitigación:** `channels/index.js` valida que cada archivo exporte `name`, `validate` y `send` antes de registrarlo. |
| **Funciones puras y objetos planos (CommonJS)** | Clases ES6, herencia (`BaseChannel`) o frameworks opinados (NestJS) | Código directo, legible en minutos, sin *boilerplate* ni acoplamiento a jerarquías de herencia o decoradores. | Sin chequeo estático en compilación. **Mitigación:** contrato pequeño y explícito (`{ name, validate, send }`) fácil de validar al arranque y cubrir con pruebas de contrato. |
| **Ruteo híbrido (`channels` explícito + `EVENT_ROUTING` por `event_type`)** | Exigir siempre `channels` en el cliente o forzar solo reglas internas | Permite tanto invocaciones explícitas como desacoplamiento total donde el emisor solo publica el evento de dominio (`ORDER_CREATED`) sin saber qué canales están suscritos. | Mantener reglas en memoria requiere redeploy para cambiarlas. **Mitigación:** en producción `EVENT_ROUTING` se mueve a configuración externa o base de datos con caché. |

---

## 3. Contrato de API y Eventos

### 3.1 Endpoints Expuestos

| Método | Ruta | Propósito |
| :--- | :--- | :--- |
| `POST` | `/v1/notifications/dispatch` | **Endpoint único de negocio** para recibir eventos y despachar notificaciones. |
| `GET` | `/v1/notifications/channels` | Soporte operativo: lista los canales cargados dinámicamente. |
| `GET` | `/health` | *Healthcheck* de disponibilidad (`{ "status": "ok" }`). |
| `GET` | `/` | Interfaz web ligera (`index.html`) para pruebas manuales interactivas del endpoint. |

### 3.2 Petición (`POST /v1/notifications/dispatch`)

**Headers:**
- `Content-Type: application/json`
- *(Recomendado en producción)* `Idempotency-Key: <uuid>` para evitar duplicados ante reintentos HTTP.
- *(Recomendado en producción)* `X-Correlation-Id: <uuid>` para trazabilidad entre microservicios.

**Body (JSON):**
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
| `channels` | `string[]` | No | Si se envía, debe ser un arreglo no vacío de strings (se normaliza a minúsculas y se deduplica). Si se omite, se resuelve desde `EVENT_ROUTING[event_type]`. |
| `payload` | `object` | Sí | Objeto JSON plano con los datos del evento. Cada canal valida únicamente los campos que necesita. |

### 3.3 Respuestas HTTP

#### `200 OK` — Todos los canales entregados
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
      "detail": "Email simulated for dev@example.com [USER_WELCOME]: Bienvenido a la plataforma",
      "sentAt": "2026-12-21T23:00:00.001Z"
    }
  ]
}
```

#### `207 Multi-Status` — Éxito parcial (aislamiento de fallos)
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

#### `422 Unprocessable Entity` — Todos los canales fallaron
Misma estructura JSON que `200`/`207`, con `"status": "failed"` y el error específico de cada canal en `results[]` (ej. canal no registrado o payload incompatible con todos los canales destino).

#### `400 Bad Request` — Error de contrato HTTP o JSON malformado
```json
{
  "error": "Field \"event_type\" must be a non-empty string"
}
```

#### `404 Not Found` / `500 Internal Server Error`
```json
{
  "error": "Route not found"
}
```

### 3.4 Contrato Interno de un Canal (`channels/*.js`)
Cada archivo dentro de `channels/` debe exportar un objeto plano con exactamente tres propiedades:

```js
module.exports = {
  name: 'email',
  validate(payload) { /* devuelve string con error o null */ },
  async send(eventType, payload) {
    /* devuelve { channel, status: 'sent', detail, sentAt } */
  },
};
```

> **Integración real en la PoC:** `channels/email.js` soporta envío real mediante la API v3 de **SendGrid** usando el `fetch` nativo de Node (con timeout de 5 s vía `AbortSignal.timeout`) cuando se configuran `SENDGRID_API_KEY` y `SENDGRID_FROM_EMAIL`, con respaldo automático en modo simulado si las credenciales no están presentes.

---

## 4. Estrategia de Extensibilidad

La extensibilidad se apoya en tres principios simples aplicados sin sobre-ingeniería:
1. **Strategy Pattern funcional:** cada canal encapsula su propia validación (`validate`) y lógica de entrega (`send`) bajo un contrato uniforme.
2. **Registry con Auto-Discovery (`channels/index.js`):** lee dinámicamente `channels/*.js` (excluyendo `index.js`) usando `fs.readdirSync` y `path.join`, eliminando listas manuales de `import`/`require` en el núcleo.
3. **Separación entre Ruteo y Entrega:** `app.js` no conoce detalles de SMTP, Slack Webhooks ni Telegram Bot API; únicamente coordina resolución, ejecución paralela y agregación de resultados.

### 4.1 Agregar un nuevo canal (ej. `telegram`)
**Archivos modificados del core:** ninguno (`0` líneas en `app.js`, `0` líneas en `channels/index.js`).

1. Crear `channels/telegram.js` exportando `{ name: 'telegram', validate, send }`.
2. Reiniciar el servicio. El nuevo canal queda disponible inmediatamente en `GET /v1/notifications/channels` y utilizable vía `"channels": ["telegram"]`.

### 4.2 Agregar un nuevo tipo de evento (ej. `INVOICE_PAID`)
- Si el emisor envía `"channels"` explícitamente, **no se requiere ningún cambio** en el servicio: el nuevo `event_type` funciona de inmediato.
- Si se desea ruteo automático sin especificar `channels`, basta con agregar una entrada declarativa en `EVENT_ROUTING` (ej. `INVOICE_PAID: ['email', 'telegram']`). En producción, este mapa puede cargarse desde una tabla o archivo de configuración sin redesplegar código.

---

## 5. Manejo de Errores y Resiliencia

### 5.1 Cobertura implementada en la PoC
1. **Protección de entrada (`400`):** validación de JSON malformado (`SyntaxError`), `event_type`, `payload` y resolución de canales antes de ejecutar envíos.
2. **Validación descentralizada por canal:** cada canal valida solo sus requisitos (`email.js` exige correo válido; `slack.js` exige `message`), evitando que reglas de un proveedor contaminen el controlador.
3. **Aislamiento de fallos en paralelo (`Promise.allSettled`):** un canal inexistente, un payload incompleto para un canal o una excepción lanzada en `send()` jamás interrumpe la entrega hacia los demás canales.

### 5.2 Estrategia de Resiliencia para Producción
Al conectar proveedores reales (SendGrid/SES, Slack API, Twilio, Telegram) y tráfico alto, el diseño contempla cinco mecanismos complementarios:

1. **Procesamiento Asíncrono + Fan-out por Canal:**
   - El endpoint `POST /v1/notifications/dispatch` valida el contrato, persiste o publica **un mensaje independiente por canal** en un broker (SQS, RabbitMQ o BullMQ/Redis) y responde `202 Accepted` con un `notification_id`.
   - El fan-out por canal evita reenvíos duplicados: si Slack está caído, solo se reintenta el mensaje de Slack mientras Email ya quedó completado.

2. **Clasificación de Errores y Reintentos (Exponential Backoff + Jitter):**
   - **Errores transitorios (reintentables):** timeouts de red, `HTTP 429` (rate limit del proveedor) y `HTTP 5xx`. Se reintentan hasta `maxRetries` (ej. 3 a 5 intentos) con espera exponencial más *jitter* aleatorio para evitar *thundering herd*:
     $$\text{delay} = \text{baseDelay} \times 2^{(\text{intento} - 1)} \times \text{jitter}(0.8 \dots 1.2)$$
   - **Errores permanentes (no reintentables):** `HTTP 400`/`401`/`403` o errores de validación de datos. Se descartan de reintentos y pasan directamente a DLQ para revisión.

3. **Dead Letter Queue (DLQ):**
   - Todo mensaje que agote sus reintentos o sufra un error permanente se mueve a una DLQ conservando `notification_id`, `correlation_id`, `event_type`, `channel`, `payload`, `attempts`, `failedAt` y motivo del error.
   - Permite disparar alertas operativas cuando la profundidad de la DLQ crece y ejecutar reprocesamiento controlado (*redrive*) tras corregir la incidencia.

4. **Rate Limiting (Entrante y Saliente):**
   - **Entrante (protección del Hub):** límite por servicio cliente/IP en API Gateway o Redis (*Sliding Window*), respondiendo `429 Too Many Requests` + header `Retry-After`.
   - **Saliente (protección de cuotas de proveedores):** cada canal consume desde su propia cola con concurrencia y tasa máxima acorde al proveedor (ej. 1 mensaje/segundo por canal en Slack, límites de envío por segundo en SES/Twilio).

5. **Idempotencia, Timeouts y Circuit Breaker:**
   - **Idempotencia:** almacenar `Idempotency-Key` en Redis con TTL (ej. 24 h) para responder con el mismo `notification_id` ante reintentos de red del servicio emisor.
   - **Timeouts estrictos:** toda llamada HTTP saliente con `AbortSignal.timeout` (ej. 5 s) para evitar conexiones colgadas.
   - **Circuit Breaker por proveedor:** abrir el circuito temporalmente ante tasas altas de error de un tercero (ej. caída regional de un proveedor SMS) para no saturar *workers* y enrutar rápidamente a reintento diferido.
