# Implementation Plan — Phase 2: Web Pixel + Theme Extension + Conversion Endpoint

> Lee el documento completo antes de empezar. Implementa los pasos en orden.
> La Fase 1 (CRUD + dashboard) ya está completa y funcionando.
> Después de cada paso, verifica que la app sigue cargando sin errores y que `npm run dev` sigue ejecutando.
> Si te trabas en algo, detente y pregunta antes de improvisar.

---

## 1. Contexto y objetivo

En esta fase construimos el **flujo de tracking de conversiones** end-to-end:

1. **Captura del afiliado en el storefront** — cuando un cliente entra a `https://tienda.com/?ref=CODIGO`, persistimos el código en `localStorage`. Esto lo hace una **theme app extension** (un `.liquid` block que se inyecta en el theme).
2. **Detección del checkout completado** — un **Web Pixel app extension** se suscribe al evento `checkout_completed` de Shopify, lee el código de afiliado del `localStorage` y reporta al backend.
3. **Endpoint del backend** (`/api/pixel/conversion`) — recibe el reporte, valida contra la Admin API de Shopify, aplica idempotencia, persiste la `Sale`, y encola un job para crear el `UsageRecord` (el job en sí es Fase 3).
4. **Cola BullMQ** — infraestructura de cola con Redis para procesamiento async. El worker se construye en Fase 3; en esta fase solo encolamos.

---

## 2. Decisiones de arquitectura ya tomadas

> Estas decisiones van textualmente al README final. NO las cuestiones, NO las cambies. Si necesitas algo distinto, pregunta primero.

### 2.1 Por qué Web Pixel y no ScriptTag

ScriptTags son legacy y están siendo deprecados por Shopify. Web Pixels app extension corren en un sandbox aislado, son la forma oficial de tracking en 2026, y funcionan en todas las superficies (storefront, checkout extensibility, customer accounts).

### 2.2 Por qué NO firmamos los requests del pixel con HMAC

**El sandbox strict del Web Pixel no garantiza `crypto.subtle`.** Los únicos globals garantizados son `console`, `setTimeout`, `setInterval`, `fetch`, `Headers`, `Request`, `Response`. Confirmar en https://shopify.dev/docs/apps/build/marketing-analytics/pixels (sección "About web pixels").

Embebir un secret HMAC en el código del pixel también es inseguro — el código es público y cualquiera lo puede leer.

### 2.3 La defensa correcta: validar contra la fuente de verdad

En lugar de confiar en el payload del pixel, el backend:

1. Recibe del pixel solo: `{ shop, orderId, affiliateCode, currency }`.
2. **Re-consulta la Admin API de Shopify** con el access token guardado en la sesión, usando el `orderId` para obtener el `totalPrice` real.
3. Solo persiste la `Sale` con datos verificados de Shopify, nunca con los del cliente.

Esto elimina ataques de inflado de comisiones sin necesidad de criptografía en el cliente.

### 2.4 Idempotencia en dos capas

- **Capa 1 (nuestra BD):** `ProcessedEvent.id = "{shopId}:{orderId}"`. `INSERT ... ON CONFLICT DO NOTHING`. Si conflict, ya procesado, descartar.
- **Capa 2 (Shopify):** cuando el worker de Fase 3 cree el `UsageRecord`, pasará una `idempotencyKey` para que Shopify deduplique aunque el job se reintente.

### 2.5 Cola BullMQ desde ya

Aunque el worker que crea el `UsageRecord` en Shopify se implementa en Fase 3, en esta fase ya **encolamos** el job. Razones:

- Refactorizar de síncrono a async después es 3× el trabajo y suele introducir bugs de concurrencia.
- BullMQ trae rate limiting (leaky bucket) que necesitamos para respetar los límites de la Admin API de Shopify.
- En Fase 2 dejamos un "stub worker" que solo loguea el job recibido y simula éxito.

---

## 3. Stack y dependencias

Ya están instaladas (Fase 1):

- `bullmq` + `ioredis` (cola).
- `decimal.js` (cálculos de dinero).

**Redis local** debe estar corriendo en `redis://localhost:6379`. Verifica con:

```bash
docker ps | grep redis
# o
redis-cli ping  # → PONG
```

Si no está corriendo:

```bash
docker start converxity-redis
```

**No instalar dependencias nuevas en esta fase.**

---

## 4. Variables de entorno requeridas

El `.env` debe tener (verificar):

```bash
DATABASE_URL="file:./dev.sqlite"
SCOPES=read_orders,read_customers,write_pixels
REDIS_URL="redis://localhost:6379"
PIXEL_HMAC_SECRET="..."  # legacy, no se usa pero no borrar
NODE_ENV=development
```

Si falta `REDIS_URL` añadirlo.

---

## 5. Plan de implementación

Sigue el orden estricto. Después de cada paso, verifica que `npm run dev` sigue funcionando y la app carga.

---

### Paso 1 — Infraestructura de cola: `app/lib/queue.server.ts`

Setup de BullMQ. Singleton para que no se cree una conexión Redis nueva por cada import.

```ts
import { Queue } from "bullmq";
import IORedis from "ioredis";

// Singleton para prevenir multiples conexiones en hot reload
const globalForRedis = globalThis as unknown as {
  redis: IORedis | undefined;
  billingQueue: Queue | undefined;
};

export const redisConnection =
  globalForRedis.redis ??
  new IORedis(process.env.REDIS_URL ?? "redis://localhost:6379", {
    maxRetriesPerRequest: null, // requerido por BullMQ
  });

if (process.env.NODE_ENV !== "production") globalForRedis.redis = redisConnection;

export type BillingJobData = {
  saleId: string;        // id interno de la Sale
  shopId: string;        // id interno del Shop
  shopDomain: string;    // ej. "auraexample-rexm10bs.myshopify.com"
  appServiceFee: string; // Decimal serializado a string (ej. "5.00")
  currency: string;      // "USD", "COP", etc.
  // idempotencyKey igual a saleId — usado al crear el UsageRecord
};

export const billingQueue =
  globalForRedis.billingQueue ??
  new Queue<BillingJobData>("billing-usage-records", {
    connection: redisConnection,
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: "exponential", delay: 5000 }, // 5s, 25s, 125s, ...
      removeOnComplete: { age: 7 * 24 * 3600, count: 1000 },
      removeOnFail: { age: 30 * 24 * 3600 }, // jobs fallidos viven 30 días para auditoría
    },
  });

if (process.env.NODE_ENV !== "production") globalForRedis.billingQueue = billingQueue;

/**
 * Encola un job de billing. El jobId es determinístico (saleId) — si BullMQ ya tiene
 * un job con ese ID, NO lo duplica. Es la última capa de defensa contra duplicados.
 */
export async function enqueueBillingJob(data: BillingJobData) {
  return billingQueue.add("create-usage-record", data, {
    jobId: data.saleId, // idempotency a nivel de cola
  });
}
```

**Verifica:** importa este módulo desde una ruta de prueba y comprueba que no rompe `npm run dev`. Si Redis no está corriendo, BullMQ se queja en logs pero la app no debe crashear.

---

### Paso 2 — Servicio de conversión: `app/lib/conversions.server.ts`

Toda la lógica de procesar un evento de pixel.

```ts
import db from "../db.server";
import { Decimal } from "decimal.js";
import type { Affiliate } from "@prisma/client";
import { enqueueBillingJob } from "./queue.server";

export const APP_SERVICE_FEE_RATE = new Decimal("0.05"); // 5% fijo

export type ConversionInput = {
  shopId: string;
  shopDomain: string;
  shopifyOrderId: string;       // formato: gid://shopify/Order/123 o "123"
  affiliateCode: string;
  orderTotal: Decimal;          // ya validado contra Shopify Admin API
  currency: string;
  occurredAt: Date;
};

export type ConversionResult =
  | { status: "duplicate"; message: string }
  | { status: "no-affiliate"; message: string }
  | { status: "no-active-affiliate"; message: string }
  | { status: "processed"; saleId: string; jobId: string };

/**
 * Procesa un evento de conversión.
 * 1. Idempotencia: INSERT ProcessedEvent. Si conflict → "duplicate".
 * 2. Resuelve afiliado por code. Si no existe → "no-affiliate".
 * 3. Si afiliado inactivo → "no-active-affiliate" (igual lo registramos? No: el reto
 *    pide cobrar venta referida, si el afiliado fue desactivado el código viejo no
 *    debe seguir generando comisiones).
 * 4. Calcula appServiceFee (5%) y affiliateCommission (rate del afiliado).
 * 5. Crea Sale.
 * 6. Encola job de billing.
 *
 * IMPORTANTE: pasos 1-6 dentro de una transacción de Prisma para garantizar
 * que NO se cree una Sale sin su ProcessedEvent o sin que se encole el job.
 */
export async function processConversion(input: ConversionInput): Promise<ConversionResult> {
  const eventId = `${input.shopId}:${input.shopifyOrderId}`;

  // Paso 1: idempotencia.
  // Usamos createMany con skipDuplicates como aproximación de ON CONFLICT DO NOTHING.
  const inserted = await db.processedEvent.createMany({
    data: [{ id: eventId, shopId: input.shopId }],
    skipDuplicates: true,
  });
  if (inserted.count === 0) {
    return { status: "duplicate", message: `Event ${eventId} already processed` };
  }

  // Paso 2: resolver afiliado.
  const affiliate = await db.affiliate.findUnique({
    where: { shopId_code: { shopId: input.shopId, code: input.affiliateCode } },
  });
  if (!affiliate) {
    // Cleanup: borrar ProcessedEvent para que un retry pueda procesar si el merchant
    // crea el afiliado luego (caso edge: pixel disparó antes de que el merchant
    // configurara el código). No es crítico — alternativamente dejar y aceptar pérdida.
    await db.processedEvent.delete({ where: { id: eventId } }).catch(() => {});
    return { status: "no-affiliate", message: `Affiliate code ${input.affiliateCode} not found` };
  }
  if (!affiliate.active) {
    return { status: "no-active-affiliate", message: `Affiliate ${affiliate.code} is inactive` };
  }

  // Paso 3-5: cálculos + crear Sale.
  const orderTotal = input.orderTotal;
  const affiliateCommission = orderTotal.mul(affiliate.commissionRate.toString()).toDecimalPlaces(2);
  const appServiceFee = orderTotal.mul(APP_SERVICE_FEE_RATE).toDecimalPlaces(2);

  const sale = await db.sale.create({
    data: {
      shopId: input.shopId,
      affiliateId: affiliate.id,
      shopifyOrderId: input.shopifyOrderId,
      orderTotal: orderTotal.toString(),
      currency: input.currency,
      affiliateCommission: affiliateCommission.toString(),
      appServiceFee: appServiceFee.toString(),
      occurredAt: input.occurredAt,
    },
  });

  // Paso 6: encolar billing.
  const job = await enqueueBillingJob({
    saleId: sale.id,
    shopId: input.shopId,
    shopDomain: input.shopDomain,
    appServiceFee: appServiceFee.toString(),
    currency: input.currency,
  });

  return { status: "processed", saleId: sale.id, jobId: String(job.id) };
}
```

**Notas de implementación:**

- `db.affiliate.findUnique` con `where: { shopId_code: { ... } }` requiere que Prisma tenga el unique compound key generado. Si no funciona, usa `findFirst` con `where: { shopId, code }`.
- El cleanup del `ProcessedEvent` cuando no hay afiliado es discutible. Lo dejamos así por la justificación dada. Alternativa: registrar el evento como descartado en un log table.
- **No** uses transacciones interactivas de Prisma para SQLite — son lentas y problemáticas. La secuencia de operaciones acá es safe sin tx porque el `ProcessedEvent` es la barrera de idempotencia.

---

### Paso 3 — Cliente para llamar la Admin API de Shopify offline

Necesitamos consultar `order(id: $id)` desde el endpoint del pixel **sin tener una request del admin** (el pixel viene del storefront, no del admin embebido). Para esto usamos el access token guardado en la sesión.

**Crea `app/lib/shopify-admin-client.server.ts`:**

```ts
import { unauthenticated } from "../shopify.server";

/**
 * Crea un cliente GraphQL Admin para un shop dado, usando el access token
 * almacenado en la tabla Session por el adapter. Útil para webhooks y endpoints
 * de pixel donde no hay request del admin embebido.
 *
 * @param shopDomain - ej. "auraexample-rexm10bs.myshopify.com"
 */
export async function getOfflineAdminClient(shopDomain: string) {
  // unauthenticated.admin obtiene una sesión offline persistida.
  // El template ya lo expone desde shopify.server.ts.
  const { admin } = await unauthenticated.admin(shopDomain);
  return admin;
}

/**
 * Consulta una orden por su ID numérico o GID y devuelve el total real.
 * Devuelve null si la orden no existe o no es accesible.
 */
export async function fetchOrderTotal(shopDomain: string, orderId: string): Promise<{
  totalAmount: string;   // Decimal string
  currencyCode: string;
  createdAt: string;
} | null> {
  const admin = await getOfflineAdminClient(shopDomain);

  // Normaliza a GID
  const gid = orderId.startsWith("gid://") ? orderId : `gid://shopify/Order/${orderId}`;

  const response = await admin.graphql(
    `#graphql
    query OrderTotal($id: ID!) {
      order(id: $id) {
        id
        createdAt
        totalPriceSet {
          shopMoney {
            amount
            currencyCode
          }
        }
      }
    }`,
    { variables: { id: gid } }
  );

  const json = await response.json() as any;

  if (json.errors || !json.data?.order) {
    return null;
  }

  const order = json.data.order;
  return {
    totalAmount: order.totalPriceSet.shopMoney.amount,
    currencyCode: order.totalPriceSet.shopMoney.currencyCode,
    createdAt: order.createdAt,
  };
}
```

**Importante:** verifica que `app/shopify.server.ts` exporta `unauthenticated`. El template de React Router lo hace. Si tu archivo no exporta nada llamado `unauthenticated`, mira el archivo y dime qué exporta — el patrón equivalente puede llamarse distinto.

---

### Paso 4 — Endpoint del pixel: `app/routes/api.pixel.conversion.ts`

Esta ruta es **pública** (no autenticada por App Bridge). Es a la que el Web Pixel le manda fetch.

**Detalles importantes:**

- La ruta acepta solo `POST`.
- Responde con CORS abierto a cualquier origen (el pixel corre en el dominio del store, que es variable).
- Loguea siempre el resultado (success, duplicate, error) para auditoría.
- Devuelve `200` para idempotencia tanto en éxito como en duplicado (Shopify reintenta si recibe non-200, y queremos dejarlo en paz cuando ya procesamos).
- Devuelve `4xx` solo para errores irrecuperables (payload malformado).
- Devuelve `5xx` si Shopify Admin API falló — para que Shopify reintente el pixel después.

```ts
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Decimal } from "decimal.js";
import { getOrCreateShop } from "../lib/shop.server";
import { fetchOrderTotal } from "../lib/shopify-admin-client.server";
import { processConversion } from "../lib/conversions.server";

// Headers CORS — necesarios porque el pixel corre en un origen distinto
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

// OPTIONS preflight
export const loader = async ({ request }: LoaderFunctionArgs) => {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  return new Response("Method Not Allowed", { status: 405, headers: corsHeaders });
};

export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: corsHeaders });
  }

  // 1. Parsear payload
  let payload: any;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400);
  }

  const { shop, orderId, affiliateCode } = payload as {
    shop?: string;
    orderId?: string;
    affiliateCode?: string;
  };

  if (!shop || !orderId || !affiliateCode) {
    return jsonResponse(
      { error: "Missing required fields: shop, orderId, affiliateCode" },
      400
    );
  }

  // Sanitización defensiva
  if (typeof shop !== "string" || !shop.endsWith(".myshopify.com")) {
    return jsonResponse({ error: "Invalid shop" }, 400);
  }
  if (typeof orderId !== "string" || orderId.length > 200) {
    return jsonResponse({ error: "Invalid orderId" }, 400);
  }
  if (typeof affiliateCode !== "string" || !/^[A-Z0-9_-]{1,50}$/.test(affiliateCode)) {
    return jsonResponse({ error: "Invalid affiliateCode" }, 400);
  }

  // 2. Resolver shop interno
  const shopRecord = await getOrCreateShop(shop);

  // 3. Validar contra Shopify Admin API — fuente de verdad del orderTotal
  let order: Awaited<ReturnType<typeof fetchOrderTotal>> = null;
  try {
    order = await fetchOrderTotal(shop, orderId);
  } catch (e) {
    console.error("[pixel/conversion] fetchOrderTotal failed:", e);
    return jsonResponse({ error: "Could not verify order with Shopify" }, 502);
  }

  if (!order) {
    // Orden no existe o no accesible — descartar como inválida
    console.warn(`[pixel/conversion] Order ${orderId} not found in shop ${shop}`);
    return jsonResponse({ error: "Order not found" }, 404);
  }

  // 4. Procesar conversión
  const result = await processConversion({
    shopId: shopRecord.id,
    shopDomain: shop,
    shopifyOrderId: orderId,
    affiliateCode,
    orderTotal: new Decimal(order.totalAmount),
    currency: order.currencyCode,
    occurredAt: new Date(order.createdAt),
  });

  console.log(`[pixel/conversion] result:`, result);

  // 200 para todos los casos resolved (incluido duplicate / no-affiliate)
  // — el pixel no debe reintentar.
  return jsonResponse({ status: result.status }, 200);
};

function jsonResponse(body: unknown, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
```

**Verifica end-to-end con `curl`** después de implementar:

```bash
# OPTIONS preflight debe responder 204
curl -i -X OPTIONS https://affiliates.auraux.dev/api/pixel/conversion

# POST con payload mal formado debe responder 400
curl -i -X POST https://affiliates.auraux.dev/api/pixel/conversion \
  -H "Content-Type: application/json" -d '{}'

# POST con afiliado inexistente debe responder 404 (porque la orden no existe en Shopify dev store)
curl -i -X POST https://affiliates.auraux.dev/api/pixel/conversion \
  -H "Content-Type: application/json" \
  -d '{"shop":"auraexample-rexm10bs.myshopify.com","orderId":"99999","affiliateCode":"TEST123"}'
```

---

### Paso 5 — Generar la theme app extension

Esta extensión inyecta JS en el theme que captura `?ref=CODE` y lo guarda en `localStorage`.

Desde la raíz del proyecto:

```bash
shopify app generate extension
```

Selecciona:
- **Theme app extension** (a veces aparece como "Theme app extension" o "Online Store theme extension").
- Nombre sugerido: `affiliate-tracker`.

Esto crea `extensions/affiliate-tracker/` con esta estructura:

```
extensions/affiliate-tracker/
├── shopify.extension.toml
├── blocks/
│   └── star_rating.liquid    # ejemplo, se borra
├── snippets/
├── assets/
└── locales/
```

Modifica:

**`extensions/affiliate-tracker/shopify.extension.toml`:**

```toml
name = "affiliate-tracker"
type = "theme"

[[extensions]]
type = "theme"
name = "Affiliate Tracker"
handle = "affiliate-tracker"
```

**Borra `blocks/star_rating.liquid`** y crea `blocks/affiliate_tracker.liquid`:

```liquid
{% comment %}
  Affiliate Tracker — captures ?ref=CODE from URL and persists to localStorage.
  This block must be added to the theme's main layout (theme.liquid) to load
  on every page. Merchants enable it from theme customizer after installing the app.
{% endcomment %}

<script>
  (function () {
    try {
      var url = new URL(window.location.href);
      var ref = url.searchParams.get('ref');
      if (ref) {
        var clean = String(ref).toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 50);
        if (clean.length >= 1) {
          localStorage.setItem('converxity_affiliate_code', clean);
          localStorage.setItem('converxity_affiliate_captured_at', String(Date.now()));
        }
      }
    } catch (e) {
      // silently fail — no afectar UX del storefront
    }
  })();
</script>

{% schema %}
{
  "name": "Affiliate Tracker",
  "target": "head",
  "settings": []
}
{% endschema %}
```

**Notas:**
- `target: "head"` hace que el script cargue en el `<head>` antes de cualquier otra cosa.
- Sanitizamos `ref` antes de guardarlo: uppercase, solo alfanumérico + guiones, max 50 chars. Esto previene XSS y código basura.
- El `try/catch` evita que un error rompa el storefront.
- No expira en X días intencionalmente — el merchant decide. Si en una review el evaluador pregunta "y si el cliente hace click en otro afiliado luego?" la respuesta correcta es: **last-click attribution** — el último `?ref=` gana, sobreescribimos. Eso es lo estándar en affiliate marketing.

---

### Paso 6 — Generar el Web Pixel app extension

```bash
shopify app generate extension
```

Selecciona:
- **Web Pixel** (extension type).
- Nombre: `affiliate-pixel`.

Esto crea `extensions/affiliate-pixel/` con:

```
extensions/affiliate-pixel/
├── shopify.extension.toml
├── package.json
└── src/
    └── index.ts
```

Modifica:

**`extensions/affiliate-pixel/shopify.extension.toml`:**

```toml
api_version = "2026-01"

[[extensions]]
name = "Affiliate Conversion Pixel"
type = "web_pixel_extension"
handle = "affiliate-pixel"
runtime_context = "strict"

[extensions.settings]
type = "object"
[extensions.settings.fields.endpoint]
name = "endpoint"
description = "URL pública del backend que recibe los eventos de conversión."
type = "single_line_text_field"
validations = [{ name = "min", value = "1" }]

[extensions.privacy]
analytics = true
marketing = false
preferences = false
sale_of_data = false
```

**`extensions/affiliate-pixel/src/index.ts`:**

```ts
import { register } from "@shopify/web-pixels-extension";

register(({ analytics, browser, settings, init }) => {
  // El endpoint viene de las settings del pixel (configurable por shop)
  const endpoint = (settings as any)?.endpoint as string | undefined;
  if (!endpoint) {
    console.error("[affiliate-pixel] No endpoint configured in pixel settings");
    return;
  }

  analytics.subscribe("checkout_completed", async (event) => {
    try {
      // 1. Leer código de afiliado del localStorage (async — devuelve Promise)
      const affiliateCode = await browser.localStorage.getItem("converxity_affiliate_code");
      if (!affiliateCode) {
        // No hay afiliado → este evento no nos interesa
        return;
      }

      // 2. Extraer datos del evento
      const orderId = event?.data?.checkout?.order?.id;
      if (!orderId) {
        console.error("[affiliate-pixel] checkout_completed without order.id");
        return;
      }

      // 3. shop domain del init context
      const shopDomain = init?.context?.document?.location?.host as string | undefined;
      if (!shopDomain) {
        console.error("[affiliate-pixel] No shop domain in init context");
        return;
      }

      // 4. Construir payload mínimo. El backend va a re-validar el orderTotal contra Shopify.
      const payload = {
        shop: shopDomain,
        orderId: String(orderId),
        affiliateCode: affiliateCode,
      };

      // 5. Fetch al endpoint con keepalive (sobrevive si la pestaña se cierra)
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        keepalive: true,
      });

      if (!response.ok) {
        console.error("[affiliate-pixel] Backend responded:", response.status);
        return;
      }

      // 6. Limpiar el código del localStorage tras éxito
      // Nota: solo limpiamos si la conversión fue procesada o duplicada (200 con status conocido)
      const result = await response.json().catch(() => null);
      if (result?.status === "processed" || result?.status === "duplicate") {
        await browser.localStorage.removeItem("converxity_affiliate_code");
        await browser.localStorage.removeItem("converxity_affiliate_captured_at");
      }
    } catch (err) {
      console.error("[affiliate-pixel] error:", err);
    }
  });
});
```

**Notas críticas:**

- **`browser.localStorage.getItem` es async** — devuelve una Promise. Esto es distinto del `localStorage` de window.
- **`init.context.document.location.host`** — la mejor forma documentada de obtener el shop domain. Si la propiedad cambia entre versiones de la API, mira la doc de https://shopify.dev/docs/api/web-pixels-api/standard-api/init.
- **`keepalive: true`** garantiza que el fetch sobreviva si el cliente cierra la pestaña tras checkout.
- **No firmamos con HMAC** — el sandbox strict no garantiza `crypto.subtle`. La seguridad la maneja el backend re-consultando Shopify (ver decisión 2.3).

---

### Paso 7 — Activar el Web Pixel programáticamente

Cuando un merchant instala la app, hay que crear el pixel para su tienda con la mutation `webPixelCreate`. Esto va en el flujo `afterAuth` del template, o en una ruta de instalación.

**Edita `app/shopify.server.ts`** y añade en el bloque de configuración (busca donde está `shopifyApp({...})`):

```ts
const shopify = shopifyApp({
  // ... resto de config existente ...
  hooks: {
    afterAuth: async ({ session, admin }) => {
      shopify.registerWebhooks({ session });

      // Crear el Web Pixel para esta tienda si aún no existe.
      // Idempotente: webPixelCreate falla si ya existe; lo capturamos.
      try {
        const response = await admin.graphql(
          `#graphql
          mutation WebPixelCreate($webPixel: WebPixelInput!) {
            webPixelCreate(webPixel: $webPixel) {
              webPixel { id settings }
              userErrors { field message }
            }
          }`,
          {
            variables: {
              webPixel: {
                settings: JSON.stringify({
                  endpoint: `${process.env.SHOPIFY_APP_URL ?? "https://affiliates.auraux.dev"}/api/pixel/conversion`,
                }),
              },
            },
          }
        );
        const result = await response.json() as any;
        const errors = result.data?.webPixelCreate?.userErrors ?? [];
        const alreadyExists = errors.some((e: any) => /already.*exist/i.test(e.message ?? ""));
        if (errors.length > 0 && !alreadyExists) {
          console.error("[afterAuth] webPixelCreate errors:", errors);
        }
      } catch (e) {
        console.error("[afterAuth] webPixelCreate threw:", e);
      }
    },
  },
});
```

**Importante:**
- El template puede tener el `hooks.afterAuth` en otro archivo o estructura. Si ya existe un `afterAuth`, **añade** la lógica del pixel sin borrar lo que ya hay.
- `process.env.SHOPIFY_APP_URL` debe estar disponible. Si no, usa el fallback hardcodeado a `https://affiliates.auraux.dev`. En producción esto vendría de env vars distintas por ambiente.

---

### Paso 8 — Reset y reinstalación

Cuando hayas terminado los pasos 1-7:

1. Detén `npm run dev` (Ctrl+C).
2. Reinicia con `--reset` para que la CLI re-registre las extensiones nuevas:
   ```bash
   PORT=6633 npm run dev -- --reset
   ```
3. Vuelve a instalar la app en el dev store siguiendo el link que imprime la CLI.
4. Tras la instalación, ve al admin de Shopify → **Configuración** → **Eventos de cliente** (Customer events). Debe aparecer "Affiliate Conversion Pixel" como conectado.

---

## 6. Criterios de aceptación

Para considerar Fase 2 completa, verifica TODO esto manualmente:

### Backend / Endpoint

- [ ] `curl OPTIONS https://affiliates.auraux.dev/api/pixel/conversion` → 204.
- [ ] `curl POST` con payload vacío → 400.
- [ ] `curl POST` con `affiliateCode: "test 123"` (con espacio) → 400.
- [ ] `curl POST` con orderId inexistente en Shopify → 404.
- [ ] BullMQ está conectado: `redis-cli -p 6379 KEYS 'bull:*'` después de un evento exitoso debe mostrar keys.

### Theme extension

- [ ] La extension `affiliate-tracker` aparece en `Customize theme` del dev store.
- [ ] Al añadir el block "Affiliate Tracker" al `theme.liquid` (o vía el editor) y visitar `https://auraexample-rexm10bs.myshopify.com/?ref=TEST123`, en DevTools Console:
  ```js
  localStorage.getItem('converxity_affiliate_code') // → "TEST123"
  ```

### Web Pixel

- [ ] En **Settings → Customer events** del admin de Shopify aparece "Affiliate Conversion Pixel" como **Connected**.
- [ ] El Pixel Helper de Shopify (extensión de Chrome) muestra el pixel registrado y los eventos llegando cuando navegas el storefront.

### End-to-end

- [ ] Crear afiliado `TEST123` con comisión 15% (Fase 1).
- [ ] Visitar `https://auraexample-rexm10bs.myshopify.com/?ref=TEST123`.
- [ ] Comprar un producto cualquiera con el método de pago de prueba `bogus` (Shopify dev store).
- [ ] Tras completar el checkout, en los logs de `npm run dev` debe aparecer `[pixel/conversion] result: { status: 'processed', ... }`.
- [ ] En el dashboard, el card "Total ventas referidas" debe mostrar el monto. La tabla "Ventas recientes" debe tener una fila nueva con status `PENDING`.
- [ ] Reproducir la compra (mismo `?ref=TEST123`, generar segunda orden) → segunda venta aparece.
- [ ] Forzar duplicado: en Postman/curl, replay el último POST al endpoint con el mismo `orderId` → response `{ status: "duplicate" }`. NO debe crear segunda Sale.

### Resilencia

- [ ] Apagar Redis (`docker stop converxity-redis`). Reproducir compra. El endpoint debe responder error (porque la cola falla), pero la app **no debe crashear**.
- [ ] Levantar Redis. Las siguientes compras procesan normal.

---

## 7. Cosas que NO debes hacer en esta fase

- ❌ NO implementes el worker que crea el `UsageRecord` en Shopify — eso es Fase 3.
- ❌ NO implementes el flujo de Capped Amount / `appSubscriptionCreate` — eso es Fase 3.
- ❌ NO toques el CRUD de afiliados ni el dashboard — Fase 1 ya cerrada.
- ❌ NO instales paquetes nuevos.
- ❌ NO modifiques el `prisma/schema.prisma`.
- ❌ NO uses `crypto.subtle` ni HMAC en el Web Pixel — está prohibido por la arquitectura (sección 2.2 y 2.3).

---

## 8. Cómo me cuentas que terminaste

Cuando hayas pasado todos los criterios de aceptación, dime:

> "Fase 2 completa. Listo para Fase 3 (worker billing + UsageRecord)."

Si te trabas:
- Pégame el archivo problemático.
- Pégame el error o comportamiento inesperado.
- Pégame los logs relevantes de `npm run dev`.

NO improvises soluciones a problemas que no entiendes. Mejor pregunta.

---

## 9. Notas finales para el README (recordatorio)

Estas decisiones de Fase 2 van a la sustentación del README final:

1. **Web Pixel vs ScriptTag** — ScriptTags deprecados, Web Pixels son oficiales 2026.
2. **Por qué no HMAC** — sandbox strict no garantiza `crypto.subtle`.
3. **Validación contra Shopify** — más fuerte que HMAC porque verifica los datos, no solo el origen.
4. **Idempotencia en dos capas** — `ProcessedEvent` en BD + `idempotencyKey` en `UsageRecord` (último vendrá en Fase 3).
5. **BullMQ con jobId determinístico** — última red de seguridad.
6. **Last-click attribution** — el último `?ref=` gana, estándar en affiliate marketing.

No las escribas todavía — guárdalas en tu cabeza para cuando lleguemos al paso del README.
