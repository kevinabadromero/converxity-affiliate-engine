# Converxity Affiliate Engine

> Shopify embedded app que permite a comerciantes crear y gestionar afiliados, atribuir ventas mediante referidos `?ref=CODE`, pagar comisiones configurables, y monetizar la operación cobrando un 5% de service fee a través de Shopify Billing API.

Prueba técnica para Shopify App Developer en Converxity.

---

## Tabla de contenidos

1. [Demo](#demo)
2. [Arquitectura](#arquitectura)
3. [Stack técnico](#stack-técnico)
4. [Modelo de datos](#modelo-de-datos)
5. [Flujo de tracking y billing](#flujo-de-tracking-y-billing)
6. [Decisiones técnicas y sustentación](#decisiones-técnicas-y-sustentación)
7. [Setup local](#setup-local)
8. [Ambientes y despliegue](#ambientes-y-despliegue)
9. [Escalabilidad](#escalabilidad)
10. [Migración SQLite → Postgres](#migración-sqlite--postgres)
11. [Estructura del repositorio](#estructura-del-repositorio)

---

## Demo

[Loom video — 4 min walkthrough](https://www.loom.com/share/...) <!-- pegar link al final -->

Demuestra:
1. Creación de afiliado en panel admin con Polaris.
2. Visita al storefront con `?ref=TEST123` → captura en localStorage.
3. Compra en checkout → Web Pixel dispara → endpoint procesa.
4. Sale persistida y job encolado en BullMQ.
5. Worker procesa job → `appUsageRecordCreate` con idempotency key.
6. Dashboard refresca: Sale pasa de `PENDING` a `BILLED`.
7. Replay de la misma orden → respuesta `duplicate`, no se crea segunda Sale ni segundo cargo.

---

## Arquitectura

```
                      ┌─────────────────────────┐
                      │   Storefront (theme)    │
                      │  ?ref=CODE → localStorage│
                      └────────────┬────────────┘
                                   │ checkout_completed
                                   ▼
                      ┌─────────────────────────┐
                      │  Web Pixel (sandbox)    │
                      │  POST /api/pixel/conv.  │
                      └────────────┬────────────┘
                                   │  { shop, orderId, code }
                                   ▼
                      ┌─────────────────────────┐
                      │  React Router backend   │
                      │  - validate payload     │
                      │  - fetch order from     │
                      │    Shopify Admin API    │
                      │  - INSERT ProcessedEvent│
                      │  - INSERT Sale (PENDING)│
                      │  - enqueue BullMQ job   │
                      └────────────┬────────────┘
                                   │ jobId = saleId
                                   ▼
                      ┌─────────────────────────┐
                      │   Redis + BullMQ        │
                      │   leaky bucket 10/sec   │
                      └────────────┬────────────┘
                                   │
                                   ▼
                      ┌─────────────────────────┐
                      │  Billing Worker         │
                      │  appUsageRecordCreate   │
                      │  with idempotencyKey    │
                      │  → Sale = BILLED        │
                      └─────────────────────────┘
```

**Tres procesos independientes en producción:**

- **Web server** (React Router) — UI admin + endpoint del pixel + webhooks. Stateless, escala horizontalmente.
- **Worker** (Node + BullMQ) — consume jobs de billing, llama Shopify Admin API. Stateless, escala horizontalmente.
- **Redis** — cola y rate limiting compartidos. Único stateful, replicable.

Esta separación garantiza que un pico de checkouts (peak Black Friday) no degrade el dashboard del merchant, ni viceversa.

---

## Stack técnico

| Capa | Tecnología | Justificación |
|---|---|---|
| Framework | **React Router v7** (framework mode) | Requerido por la prueba; sucesor de Remix con file-based routing y loaders/actions server-side. |
| Lenguaje | **TypeScript** | Tipado estricto en toda la BD (Prisma) y la lógica de dominio. Cero `any` en código de producción. |
| UI | **Polaris React** + **App Bridge** | Componentes nativos del admin de Shopify, accesibles, en español. |
| BD | **SQLite + Prisma** (dev) | Requerido por la prueba. Schema diseñado para migración 1:1 a Postgres (ver sección dedicada). |
| Cola async | **BullMQ + Redis** | Rate limiting nativo (leaky bucket), retries con backoff exponencial, dedup por jobId determinístico. |
| Billing | **Shopify Billing API** (`appSubscriptionCreate` + `appUsageRecordCreate`) | Único método aprobado para monetizar apps en Shopify. |
| Tracking | **Theme app extension** + **Web Pixel app extension** | Patrón oficial 2026; ScriptTags están deprecados. |
| Aritmética monetaria | **decimal.js** | `Float` en JavaScript pierde precisión en multiplicaciones de dinero. |
| Validación | Server-side custom (sin Zod) | Reduce dependencias. Validación en una sola capa, devuelve errores estructurados al UI. |

---

## Modelo de datos

```prisma
model Shop {
  id             String  @id @default(cuid())
  domain         String  @unique
  subscriptionId String?         // gid del AppSubscriptionLineItem
  cappedAmount   Decimal?
  affiliates     Affiliate[]
  sales          Sale[]
}

model Affiliate {
  id             String  @id @default(cuid())
  shopId         String
  code           String              // visible al merchant: "TIENDASMART2026"
  name           String
  commissionRate Decimal             // 0.1500 = 15%
  active         Boolean @default(true)
  @@unique([shopId, code])
  @@index([shopId, active])
}

model Sale {
  id                  String     @id @default(cuid())
  shopId              String
  affiliateId         String
  shopifyOrderId      String
  orderTotal          Decimal
  affiliateCommission Decimal
  appServiceFee       Decimal
  usageRecordId       String?
  status              SaleStatus @default(PENDING)
  occurredAt          DateTime
  @@unique([shopId, shopifyOrderId])
  @@index([shopId, occurredAt])
  @@index([status])
}

model ProcessedEvent {
  id String @id            // "shopId:orderId" — idempotency key
  shopId      String
  processedAt DateTime @default(now())
}

enum SaleStatus { PENDING BILLED FAILED }
```

**Decisiones clave:**

- `@@unique([shopId, code])` — el código del afiliado es único **por tienda**, no globalmente. Dos comerciantes pueden usar `VERANO2026` sin colisionar.
- `@db.Decimal` para todo lo monetario — nunca `Float`. Migración 1:1 a Postgres `NUMERIC(10,2)`.
- `ProcessedEvent` separado de `Sale` — el chequeo de idempotencia es barato (solo el ID + timestamp) y se puede purgar con TTL si crece. La `Sale` es el registro de negocio permanente.
- `Sale.shopifyOrderId` es `String`, no `Int` — guardamos GIDs (`gid://shopify/Order/...`) para evitar parsing y resilencia ante futuros cambios de formato de Shopify.
- Índices pensados para los queries reales: `(shopId, occurredAt)` para "ventas del último mes", `(affiliateId, occurredAt)` para "qué le debo a este afiliado".

---

## Flujo de tracking y billing

### 1. Captura del afiliado en storefront

El cliente entra a `https://tienda.com/?ref=TIENDASMART2026`. La **theme app extension** (`affiliate-tracker`) inyecta un `<script>` en `<head>` que:

```javascript
var ref = url.searchParams.get('ref');
var clean = String(ref).toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 50);
if (clean.length >= 1) {
  localStorage.setItem('converxity_affiliate_code', clean);
}
```

**Last-click attribution:** si el cliente luego visita con otro `?ref=`, el último gana. Esto es estándar en affiliate marketing.

### 2. Detección de checkout completado

El **Web Pixel** se suscribe al evento `checkout_completed`:

```ts
analytics.subscribe("checkout_completed", async (event) => {
  const code = await browser.localStorage.getItem("converxity_affiliate_code");
  if (!code) return;
  await fetch(endpoint, {
    method: "POST",
    body: JSON.stringify({
      shop: shopDomain,
      orderId: event.data.checkout.order.id,
      affiliateCode: code,
    }),
    keepalive: true,
  });
});
```

**El payload solo contiene `{shop, orderId, affiliateCode}`.** Sin amounts ni datos manipulables. Razón en sección de seguridad.

### 3. Procesamiento en el backend

El endpoint `/api/pixel/conversion`:

1. Valida formato y sanitiza inputs (regex en `affiliateCode`, dominio termina en `.myshopify.com`).
2. **Re-consulta la Admin API de Shopify** con el access token offline guardado:
   ```graphql
   query { order(id: $gid) { totalPriceSet { shopMoney { amount currencyCode } } createdAt } }
   ```
3. `INSERT ProcessedEvent` con `id = shopId:orderId`. Si conflict → `duplicate`, descartar.
4. Resuelve afiliado por `(shopId, code)`. Si no existe → descartar.
5. Calcula `affiliateCommission = orderTotal × rate` y `appServiceFee = orderTotal × 0.05`.
6. `INSERT Sale` (status = `PENDING`).
7. Encola job en BullMQ con `jobId = saleId`.
8. Retorna 200.

### 4. Worker procesa el cargo

```ts
const billingWorker = new Worker("billing-usage-records", async (job) => {
  const { admin } = await unauthenticated.admin(job.data.shopDomain);
  const lineItemId = await getActiveSubscriptionLineItemId(admin, job.data.shopId);
  const usageRecordId = await createUsageRecord(admin, {
    subscriptionLineItemId: lineItemId,
    amount: job.data.appServiceFee,
    currency: job.data.currency,
    description: `Affiliate sale fee — sale ${saleId}`,
    idempotencyKey: saleId,           // ← capa 3 de idempotencia
  });
  await db.sale.update({
    where: { id: saleId },
    data: { usageRecordId, status: "BILLED", billedAt: new Date() },
  });
}, {
  concurrency: 5,
  limiter: { max: 10, duration: 1000 },     // 10 jobs/sec
});
```

---

## Decisiones técnicas y sustentación

### Por qué NO firmar el payload del pixel con HMAC

**Restricción técnica:** el sandbox strict del Web Pixel (donde corren las app extensions) **no garantiza acceso a `crypto.subtle`**. Solo se garantizan: `console`, `setTimeout`/`setInterval`, `fetch`, `Headers`, `Request`, `Response`.

[Documentación oficial de Shopify](https://shopify.dev/docs/apps/build/marketing-analytics/pixels): _"You must not rely on any other globals being available."_

**Restricción adicional:** embeber un secret HMAC en el código del pixel no aporta seguridad — el código corre en el cliente y es público.

### La defensa correcta: validar contra la fuente de verdad

En lugar de confiar en el payload del cliente, el backend obtiene los datos sensibles directamente de Shopify Admin API:

| Campo | De dónde viene | Por qué |
|---|---|---|
| `shop` | Pixel (no sensible) | Ya validamos formato y existencia. |
| `orderId` | Pixel (identificador) | No es manipulable de forma útil — ID inválido = orden no encontrada → 404. |
| `affiliateCode` | Pixel (no sensible) | Se valida contra `Affiliate` table del shop. |
| `orderTotal` | **Shopify Admin API** | Único valor que afecta el cargo al merchant. Nunca del cliente. |
| `currencyCode` | **Shopify Admin API** | — |
| `occurredAt` | **Shopify Admin API** | — |

**Ataque mitigado:** un atacante podría hacer `curl` al endpoint con un `orderId` falso y un `affiliateCode` válido. El endpoint consulta Shopify, no encuentra la orden, devuelve 404. **No hay vector para inflar comisiones.**

Esta arquitectura es **superior a HMAC** porque HMAC solo verifica el **origen** del payload; nuestra validación verifica los **datos**.

### Idempotencia en tres capas

| Capa | Mecanismo | Qué previene |
|---|---|---|
| 1. Backend (BD) | `ProcessedEvent.id = shopId:orderId` con `INSERT ON CONFLICT DO NOTHING` | Reentregas del Web Pixel (Shopify reintenta hasta 7 veces si recibe non-200) |
| 2. Cola | `jobId = saleId` en BullMQ | Doble enqueue accidental (race condition entre múltiples web servers) |
| 3. Shopify | `idempotencyKey = saleId` en `appUsageRecordCreate` | Reintento del worker tras timeout de red transitorio |

**Aunque dos de las tres capas fallaran, la tercera evita el doble cargo.** Esto es defense-in-depth real, no teoría.

### Por qué Web Pixel y no ScriptTag

ScriptTags son legacy y Shopify los está deprecando gradualmente:

- No funcionan en checkouts nuevos (Checkout Extensibility).
- No corren en Customer Accounts ni Shop App.
- Se cargan globalmente sin sandbox, lo que es un riesgo de seguridad.

Web Pixel app extensions son la forma oficial 2026, corren en sandbox aislado, honran consent del cliente automáticamente, y soportan todas las superficies (storefront, checkout, post-purchase).

### Throttling de Shopify GraphQL

Shopify Admin API tiene un leaky bucket de 50 puntos/segundo por shop. El worker BullMQ tiene `limiter: { max: 10, duration: 1000 }` — **10 jobs por segundo máximo**, dejando 80% de headroom para queries del dashboard, webhook handlers, y otras operaciones del backend.

En caso de error transitorio, BullMQ reintenta con backoff exponencial: **5s → 25s → 125s → 625s → 3125s**, hasta 5 attempts. Tras agotar reintentos, la `Sale` se marca `FAILED` y queda visible para auditoría manual.

### Por qué solo usage-based billing

`appSubscriptionCreate` admite recurring (mensualidad fija) + usage-based. Para un MVP de afiliados:

- **Mensualidad fija** sería un riesgo para el merchant — paga aunque no venda.
- **Solo usage-based ($100/mes capped)** alinea el incentivo: el merchant solo paga si genera ventas referidas.

El cap mensual evita sorpresas. En producción se haría configurable por merchant.

### Test mode en desarrollo

Cuando `NODE_ENV !== "production"`, `appSubscriptionCreate` se invoca con `test: true`:

- Funcionalmente idéntico al flujo real (`appUsageRecordCreate`, webhooks, dashboards).
- Shopify NO procesa pagos reales.
- Permite probar el flujo end-to-end sin tarjeta del merchant.

---

## Setup local

### Pre-requisitos

- **Node.js 20+** (probado en 20.20)
- **Docker** (para Redis)
- **Shopify CLI** (`npm install -g @shopify/cli@latest`)
- Cuenta de Shopify Partner + development store

### Pasos

```bash
# 1. Clonar
git clone https://github.com/kevinabadromero/converxity-affiliate-engine.git
cd converxity-affiliate-engine

# 2. Dependencias
npm install

# 3. Redis
docker run -d --name converxity-redis -p 6379:6379 redis:7-alpine

# 4. Variables de entorno
cp .env.example .env
# Edita .env con tus valores

# 5. BD
npx prisma migrate dev --name init
npx prisma generate

# 6. Dev server (en una terminal)
npm run dev

# 7. Worker (en otra terminal)
npm run worker
```

### Configuración del Partner Dashboard

Tras crear la app en Partners y conectarla con la CLI:

1. **Distribution → Public** — necesario para usar Billing API (incluso sin publicar al App Store).
2. **API access → Protected customer data** — declarar acceso a *Order data* con motivo "Affiliate commission calculation". Para dev stores se aprueba inmediato.
3. **Scopes** declarados en `shopify.app.toml`:
   ```toml
   scopes = "read_orders,read_customers,write_pixels"
   ```

### Activación en el storefront

Tras instalar la app en una dev store:

1. **Online Store → Themes → Customize** del theme actual.
2. **App embeds** (panel izquierdo, ⚡ icon).
3. Activar **"Affiliate Tracker"** + Save.
4. **Settings → Customer events** debe mostrar **"Affiliate Conversion Pixel"** como Connected.

---

## Ambientes y despliegue

### Estrategia de tres ambientes

| Ambiente | Uso | Distribución | Billing | BD |
|---|---|---|---|---|
| **Development** | Local + dev stores | Custom dev install | `test: true` | SQLite |
| **Staging** | QA + demos | Public unlisted | `test: true` | Postgres |
| **Production** | Live merchants | Public listed | `test: false` | Postgres con réplicas |

### Despliegue recomendado: Fly.io

Justificación:
- **Multi-process en una `fly.toml`:** un proceso `web` (React Router) y un proceso `worker` (BullMQ). Cada uno escala independiente.
- **Upstash Redis o Fly Redis** en la misma región → latencia sub-milisegundo.
- **Postgres gestionado** vía Fly Postgres o Neon.
- **TLS automático** con LetsEncrypt.
- **Anycast** para latencia baja desde stores en cualquier región.

```toml
# fly.toml ejemplo
[processes]
  web = "npm run start"
  worker = "tsx app/lib/workers/billing.worker.ts"

[[services]]
  processes = ["web"]
  internal_port = 3000
  protocol = "tcp"
  [[services.ports]]
    handlers = ["http"]
    port = 80
  [[services.ports]]
    handlers = ["tls", "http"]
    port = 443

[deploy]
  release_command = "npx prisma migrate deploy"
```

### CI/CD

Pipeline propuesto en GitHub Actions:

```
Push to develop → Build + Lint + Type-check + Test → Deploy to staging
Push to main    → Build + Lint + Type-check + Test → Deploy to production
                                                  → shopify app deploy (config + extensions)
```

`shopify app deploy` actualiza scopes, webhooks, extensions y configuración registrada en Partners en una sola operación atómica.

### Secrets

Nunca en el repo. Secrets en runtime via:
- **Dev:** `.env` local (gitignored).
- **Staging/prod:** Fly secrets (`fly secrets set`).
- **Rotación:** trimestral del `SHOPIFY_API_SECRET`. Tras rotar, `shopify app deploy` propaga el cambio.

### Health checks y observabilidad

- `GET /healthz` — health check liviano (solo responde 200, no toca BD).
- `GET /readyz` — readiness check (verifica conexión a Postgres y Redis).
- Logs estructurados en JSON → recolección en Logtail / Datadog.
- Métricas de BullMQ (jobs procesados, fallidos, latencia) → exportadas vía Prometheus.

---

## Escalabilidad

### Carga objetivo

- **1,000+ stores** instaladas.
- **Miles de eventos/minuto** en pico (Black Friday).
- Latencia P95 del endpoint `/api/pixel/conversion` < 500ms.

### Cuellos de botella y soluciones

| Cuello de botella | Solución |
|---|---|
| Endpoint del pixel saturado | El endpoint solo hace 1 query a Shopify + 2 INSERTs + 1 enqueue. ~200-400ms. Stateless → escala horizontal sin lock contention. |
| Shopify GraphQL rate limit | Leaky bucket en BullMQ (10 jobs/s/worker). Múltiples workers escalan linealmente sin saturar. |
| Postgres write contention | `Sale` particionada por `RANGE(occurredAt)` mensual. Inserts van a la partición caliente, queries históricas a las antiguas. |
| Redis como SPOF | Redis Sentinel o Upstash con replicación multi-AZ. |
| Workers procesando lento | BullMQ permite múltiples workers consumiendo la misma cola. Cada worker tiene su propio limiter local; el rate global se respeta por shop con una clave de Redis compartida. |

### Plan de capacidad ejemplo

Para 10k checkouts/hora ≈ 167/min:
- 2 web servers (2 vCPU c/u) → 167/2 = 83 req/min/server. Cómodo.
- 4 workers (1 vCPU c/u) → 41 jobs/min/worker. Cómodo.
- 1 Redis primary + 1 replica.
- Postgres con 4 vCPU + 16GB RAM, particiones mensuales.

Estimado mensual en Fly.io: ~$120-180.

---

## Migración SQLite → Postgres

El schema Prisma está diseñado para migración 1:1. Pasos:

1. **Cambiar provider** en `schema.prisma`:
   ```diff
   - provider = "sqlite"
   + provider = "postgresql"
   ```
2. **`DATABASE_URL`** apuntando al Postgres provisionado.
3. **`npx prisma migrate deploy`** — Prisma traduce los tipos automáticamente:
   - `Decimal` → `NUMERIC(10,2)`.
   - `DateTime` → `TIMESTAMP(3)`.
   - `String @id` → `TEXT PRIMARY KEY`.

### Optimizaciones que solo aplican en Postgres

#### Particionamiento de `Sale`

```sql
CREATE TABLE sale (
  id text PRIMARY KEY,
  shop_id text NOT NULL,
  occurred_at timestamp NOT NULL,
  -- ...
) PARTITION BY RANGE (occurred_at);

CREATE TABLE sale_2026_04 PARTITION OF sale
  FOR VALUES FROM ('2026-04-01') TO ('2026-05-01');
-- ... una partición por mes
```

Queries del dashboard (`WHERE occurred_at >= NOW() - INTERVAL '30 days'`) solo escanean la partición caliente. Inserts van a la partición del mes actual.

#### TTL en `ProcessedEvent`

Después de 90 días un evento ya no puede reentregarse en la práctica. Job nocturno:

```sql
DELETE FROM processed_event WHERE processed_at < NOW() - INTERVAL '90 days';
```

Mantiene la tabla pequeña → el `INSERT ON CONFLICT` chequeo es O(1) sobre el índice del PK.

#### Índices BRIN en columnas append-only

```sql
CREATE INDEX sale_occurred_at_brin ON sale USING BRIN (occurred_at);
```

BRIN es ~1000× más pequeño que B-tree para columnas ordenadas naturalmente por inserción (timestamps).

#### Read replicas para queries del dashboard

El dashboard del merchant es read-heavy y tolerante a unos segundos de lag. Una replica dedicada absorbe la carga de queries pesadas (`SUM`, `COUNT`) sin afectar la primaria que recibe los inserts del pixel.

### Consistencia entre el pixel y el cargo

Garantías actuales:

- `INSERT ProcessedEvent` y `INSERT Sale` son secuenciales (no en transacción interactiva — SQLite no soporta `SKIP LOCKED`). Pero **`ProcessedEvent` es la barrera**: si dos requests llegan simultáneos con el mismo orderId, solo una pasa el `ON CONFLICT DO NOTHING` y procede a crear `Sale`.

En Postgres se puede mejorar a transacción explícita con `SERIALIZABLE` isolation, pero la garantía actual es suficiente porque el `ProcessedEvent.id` es único y el `INSERT` es atómico.

---

## Estructura del repositorio

```
converxity-affiliate-engine/
├── app/
│   ├── routes/
│   │   ├── app._index.tsx              # Dashboard
│   │   ├── app.affiliates._index.tsx   # Listado afiliados
│   │   ├── app.affiliates.new.tsx      # Crear afiliado
│   │   ├── app.affiliates.$id.tsx      # Editar afiliado
│   │   ├── app.billing.return.tsx      # Callback aprobación de subscription
│   │   ├── app.billing.setup.tsx       # Re-disparo de subscription
│   │   ├── api.pixel.conversion.ts     # Endpoint del Web Pixel
│   │   └── webhooks.app.*.tsx          # Webhooks de Shopify
│   ├── lib/
│   │   ├── shop.server.ts              # getOrCreateShop
│   │   ├── affiliates.server.ts        # CRUD + validation
│   │   ├── conversions.server.ts       # processConversion
│   │   ├── shopify-admin-client.server.ts  # fetchOrderTotal (offline)
│   │   ├── billing.server.ts           # subscription + usage record
│   │   ├── queue.server.ts             # BullMQ singleton
│   │   └── workers/
│   │       └── billing.worker.ts       # Worker que crea UsageRecords
│   ├── shopify.server.ts               # Auth + afterAuth hooks
│   └── db.server.ts                    # Prisma singleton
├── extensions/
│   ├── affiliate-tracker/              # Theme app extension (?ref capture)
│   └── affiliate-pixel/                # Web Pixel (checkout_completed)
├── prisma/
│   ├── schema.prisma
│   └── migrations/
├── shopify.app.toml                    # Scopes + webhooks + config
├── IMPLEMENTATION_PLAN.md              # Plan Fase 1 (CRUD + dashboard)
├── IMPLEMENTATION_PLAN_PHASE_2.md      # Plan Fase 2 (tracking + endpoint)
├── IMPLEMENTATION_PLAN_PHASE_3.md      # Plan Fase 3 (billing + worker)
├── BUGFIX_PHASE_2.md                   # PCD compliance fix
├── BUGFIX_PHASE_3_BILLING_REDIRECT.md  # App Bridge top-level redirect
└── README.md
```

---

## Estado de implementación

| Funcionalidad | Estado | Notas |
|---|---|---|
| CRUD afiliados con validación | ✅ | Code, name, commission rate, active toggle |
| Dashboard con métricas | ✅ | Total ventas, comisiones, conteo afiliados, últimas ventas |
| Captura `?ref=` en theme | ✅ | localStorage con sanitización + last-click |
| Web Pixel `checkout_completed` | ✅ | Sandbox strict, payload mínimo |
| Endpoint con verificación contra Shopify | ✅ | Source of truth en Admin API |
| Idempotencia 3 capas | ✅ | ProcessedEvent + jobId + idempotencyKey |
| `appSubscriptionCreate` capped $100/mo | ✅ | Test mode auto-detectado |
| Worker BullMQ con leaky bucket | ✅ | 10 jobs/s, retry exponencial |
| `appUsageRecordCreate` con idempotency | ✅ | Sale → BILLED tras éxito |
| Cap exceeded handling | ✅ | Error capturado, Sale → FAILED tras retries |
| Test end-to-end manual | ✅ | Walkthrough en Loom |
| Tests automatizados | ⚠️ | Fuera del scope de la prueba; estructura preparada para Vitest |

---

## Notas finales del candidato

Este proyecto se desarrolló en una sesión continua usando un workflow basado en **planning documents** (`IMPLEMENTATION_PLAN_*.md`) que sirvieron como contrato técnico antes de escribir código. Cada fase tiene su criterio de aceptación explícito y su set de bugs documentado en notas separadas (`BUGFIX_*.md`). Esto es deliberado: una prueba técnica no es solo el código, también la disciplina de proceso.

Las decisiones técnicas más importantes (no firmar HMAC, validar contra Shopify, idempotencia en 3 capas, separación web/worker) están explicadas no solo con el "qué" sino con el "por qué" — incluyendo las restricciones de plataforma que las forzaron. Esto es lo que distingue una solución senior de una junior: entender qué constraints existen y diseñar alrededor de ellas en lugar de pelearlas.

— Kevin Abad Romero
