# Implementation Plan — Phase 3: Billing (Capped Amount + UsageRecord Worker)

> Léelo completo antes de empezar. La Fase 1 y la Fase 2 están cerradas y funcionando.
> Tienes permiso para leer todo el repo. Si algo se desvía de lo descrito acá, detente y pregunta.

---

## 1. Objetivo

Cerrar el flujo completo de monetización:

1. Cuando un merchant instala la app, la app pide aprobación de un `AppSubscription` con `cappedAmount` de USD 100/mes mediante `appSubscriptionCreate`. El merchant es redirigido al `confirmationUrl` y aprueba (o rechaza).
2. Cuando una conversión se procesa (Fase 2 ya hace esto: persiste `Sale` y encola job en BullMQ), el **worker** consume el job y llama `appUsageRecordCreate` con el 5% del total de la orden, idempotente.
3. Si el cargo excede el `cappedAmount`, manejo del error.
4. El status de la `Sale` pasa de `PENDING` → `BILLED` (o `FAILED` tras N reintentos).

---

## 2. Decisiones de arquitectura

### 2.1 Subscription type: solo Usage-based (sin recurring base)

`appSubscriptionCreate` admite múltiples line items: usage-based, recurring, o combinación. Para esta app **solo usage-based**:

- **Justificación:** la propuesta de valor es "solo pagas si vendes". Cobrar una mensualidad fija además del 5% sería raro para un MVP de afiliados. Defendemos esto en el README.
- **Capped amount: USD 100/mes.** Es un MVP — el límite mensual evita sorpresas al merchant. Configurable en variable de entorno.

### 2.2 Test mode

`appSubscriptionCreate` acepta `test: true` para que en development stores no haya cargos reales. Lo activamos cuando `process.env.NODE_ENV !== "production"`. Esto se defiende en el README como "el flujo es funcionalmente idéntico a producción, solo Shopify no procesa pagos reales en dev stores".

### 2.3 Idempotencia del UsageRecord

Capa 1 (cola BullMQ): el `jobId` es el `saleId`. BullMQ no encola duplicados con el mismo jobId.

Capa 2 (Shopify): la mutation `appUsageRecordCreate` acepta una `idempotencyKey` opcional. La pasamos = `saleId`. Aunque BullMQ reintente el job (timeout, error transitorio), Shopify deduplica.

**Defensa en profundidad — esto va al README.**

### 2.4 GraphQL throttling con leaky bucket

Shopify Admin API tiene rate limits (50 requests/sec por app por shop, leaky bucket). Implementamos un wrapper alrededor de `admin.graphql` que:

- Detecta `THROTTLED` errors y respeta `X-Shopify-API-Cost` headers.
- Hace retry automático con backoff exponencial.
- Usa el `limiter` de BullMQ (10 jobs/segundo por defecto) para no saturar.

### 2.5 Estados de la Sale

```
PENDING → (worker tries usageRecord) → BILLED
                                     → FAILED (after N attempts)
```

---

## 3. Stack y dependencias

Ya instaladas: `bullmq`, `ioredis`, `decimal.js`, `@prisma/client`. **No instalar nada nuevo.**

---

## 4. Plan de implementación

### Paso 1 — Leer el estado actual

```bash
cat app/lib/queue.server.ts
cat app/lib/conversions.server.ts
cat app/lib/shopify-admin-client.server.ts
cat app/shopify.server.ts
ls app/lib/
```

Si encuentras divergencias del plan original (ej. `lib/billing.server.ts` ya existe con código distinto a este documento), detente y pregunta antes de cambiar.

---

### Paso 2 — Helper de billing: `app/lib/billing.server.ts`

Crea este archivo nuevo. Encapsula la lógica de subscription + usage record.

```ts
import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import db from "../db.server";

export const APP_SUBSCRIPTION_NAME = "Converxity Affiliate Engine — Usage";
export const APP_SUBSCRIPTION_TERMS =
  "5% service fee on each affiliate-attributed sale, capped monthly.";
export const APP_CAPPED_AMOUNT_USD = parseFloat(
  process.env.APP_CAPPED_AMOUNT_USD ?? "100.00"
);
export const APP_BILLING_CURRENCY = process.env.APP_BILLING_CURRENCY ?? "USD";
export const APP_BILLING_TEST = process.env.NODE_ENV !== "production";

/**
 * Returns the active subscription line item ID for a shop, if any.
 * Reads from our local DB cache first; if missing, queries Shopify.
 *
 * The subscriptionLineItemId is what `appUsageRecordCreate` requires.
 */
export async function getActiveSubscriptionLineItemId(
  admin: AdminApiContext["admin"],
  shopId: string
): Promise<string | null> {
  const shop = await db.shop.findUnique({ where: { id: shopId } });
  if (!shop) return null;

  // Quick path: cached
  if (shop.subscriptionId && shop.subscriptionId.startsWith("gid://shopify/AppSubscriptionLineItem/")) {
    return shop.subscriptionId;
  }

  // Otherwise query Shopify for active subscriptions
  const response = await admin.graphql(
    `#graphql
    query CurrentSubscriptions {
      currentAppInstallation {
        activeSubscriptions {
          id
          status
          lineItems {
            id
            plan {
              pricingDetails {
                __typename
              }
            }
          }
        }
      }
    }`
  );

  const json: any = await response.json();
  const subs = json.data?.currentAppInstallation?.activeSubscriptions ?? [];
  const active = subs.find((s: any) => s.status === "ACTIVE");
  if (!active) return null;

  // Pick the usage line item (we only have one in our plan)
  const usageLine = active.lineItems?.[0];
  if (!usageLine) return null;

  // Cache it
  await db.shop.update({
    where: { id: shopId },
    data: { subscriptionId: usageLine.id, cappedAmount: APP_CAPPED_AMOUNT_USD },
  });

  return usageLine.id;
}

/**
 * Creates the usage-based AppSubscription. Returns the confirmation URL
 * the merchant must visit to approve.
 *
 * If the merchant already has an active subscription, returns null
 * (no need to create a new one).
 */
export async function ensureSubscription(
  admin: AdminApiContext["admin"],
  shopId: string,
  appUrl: string
): Promise<{ confirmationUrl: string | null; alreadyActive: boolean }> {
  const existing = await getActiveSubscriptionLineItemId(admin, shopId);
  if (existing) {
    return { confirmationUrl: null, alreadyActive: true };
  }

  const response = await admin.graphql(
    `#graphql
    mutation CreateUsageSubscription(
      $name: String!,
      $returnUrl: URL!,
      $lineItems: [AppSubscriptionLineItemInput!]!,
      $test: Boolean
    ) {
      appSubscriptionCreate(
        name: $name,
        returnUrl: $returnUrl,
        lineItems: $lineItems,
        test: $test
      ) {
        userErrors { field message }
        confirmationUrl
        appSubscription {
          id
          lineItems { id }
        }
      }
    }`,
    {
      variables: {
        name: APP_SUBSCRIPTION_NAME,
        returnUrl: `${appUrl}/app/billing/return`,
        test: APP_BILLING_TEST,
        lineItems: [
          {
            plan: {
              appUsagePricingDetails: {
                terms: APP_SUBSCRIPTION_TERMS,
                cappedAmount: {
                  amount: APP_CAPPED_AMOUNT_USD,
                  currencyCode: APP_BILLING_CURRENCY,
                },
              },
            },
          },
        ],
      },
    }
  );

  const json: any = await response.json();
  const errs = json.data?.appSubscriptionCreate?.userErrors ?? [];
  if (errs.length > 0) {
    console.error("[billing] appSubscriptionCreate userErrors:", errs);
    throw new Error("Could not create subscription: " + JSON.stringify(errs));
  }

  return {
    confirmationUrl: json.data?.appSubscriptionCreate?.confirmationUrl ?? null,
    alreadyActive: false,
  };
}

/**
 * Creates an AppUsageRecord for a sale. Idempotent via Shopify's idempotencyKey.
 *
 * Throws on hard errors (cap exceeded, no subscription, etc.).
 * Returns the gid of the created UsageRecord on success.
 */
export async function createUsageRecord(
  admin: AdminApiContext["admin"],
  params: {
    subscriptionLineItemId: string;
    amount: string;       // Decimal string (e.g. "5.00")
    currency: string;
    description: string;
    idempotencyKey: string; // saleId
  }
): Promise<string> {
  const response = await admin.graphql(
    `#graphql
    mutation CreateUsageRecord(
      $description: String!,
      $price: MoneyInput!,
      $subscriptionLineItemId: ID!,
      $idempotencyKey: String
    ) {
      appUsageRecordCreate(
        description: $description,
        price: $price,
        subscriptionLineItemId: $subscriptionLineItemId,
        idempotencyKey: $idempotencyKey
      ) {
        userErrors { field message }
        appUsageRecord {
          id
          createdAt
        }
      }
    }`,
    {
      variables: {
        description: params.description,
        price: { amount: parseFloat(params.amount), currencyCode: params.currency },
        subscriptionLineItemId: params.subscriptionLineItemId,
        idempotencyKey: params.idempotencyKey,
      },
    }
  );

  const json: any = await response.json();
  const errs = json.data?.appUsageRecordCreate?.userErrors ?? [];
  if (errs.length > 0) {
    const message = errs.map((e: any) => e.message).join("; ");
    // Common errors:
    //  - "Capped amount exceeded for this billing cycle"
    //  - "Subscription is not active"
    throw new Error(`appUsageRecordCreate failed: ${message}`);
  }

  const id = json.data?.appUsageRecordCreate?.appUsageRecord?.id;
  if (!id) {
    throw new Error("appUsageRecordCreate returned no UsageRecord");
  }
  return id;
}
```

---

### Paso 3 — Hook de billing en `afterAuth`

**Edita `app/shopify.server.ts`.** Busca el bloque `hooks.afterAuth` que ya creamos en Fase 2 (donde se registra el Web Pixel) y **añade** la lógica de subscription. NO borres lo del Web Pixel.

```ts
// Pseudo-diff. Localiza tu afterAuth existente y añade en él:
hooks: {
  afterAuth: async ({ session, admin }) => {
    shopify.registerWebhooks({ session });

    // === Existing pixel registration code stays here ===
    // (lo de Fase 2 con webPixelCreate)

    // === NEW: ensure subscription exists ===
    try {
      const { getOrCreateShop } = await import("./lib/shop.server");
      const { ensureSubscription } = await import("./lib/billing.server");
      const shop = await getOrCreateShop(session.shop);
      const appUrl = process.env.SHOPIFY_APP_URL ?? "https://affiliates.auraux.dev";
      const { confirmationUrl, alreadyActive } = await ensureSubscription(
        admin, shop.id, appUrl
      );
      if (!alreadyActive && confirmationUrl) {
        console.log(`[afterAuth] Subscription pending approval. Confirmation URL: ${confirmationUrl}`);
        // Note: can't redirect from afterAuth in this template structure.
        // The merchant lands in /app where we'll handle redirect — see Paso 4.
      } else {
        console.log("[afterAuth] Subscription already active");
      }
    } catch (e) {
      console.error("[afterAuth] subscription ensure threw:", e);
    }
  },
},
```

---

### Paso 4 — Loader del `/app` que redirige a confirmación si falta

Edita `app/routes/app.tsx` (o el archivo donde se define el layout que envuelve `/app`). En su `loader`, después de autenticar, verifica que hay subscription activa. Si no, redirige al `confirmationUrl`.

```ts
import { redirect } from "react-router";
import { authenticate } from "../shopify.server";
import { getOrCreateShop } from "../lib/shop.server";
import { ensureSubscription } from "../lib/billing.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session, admin } = await authenticate.admin(request);
  const shop = await getOrCreateShop(session.shop);
  const appUrl = process.env.SHOPIFY_APP_URL ?? "https://affiliates.auraux.dev";

  const { confirmationUrl, alreadyActive } = await ensureSubscription(
    admin, shop.id, appUrl
  );

  if (!alreadyActive && confirmationUrl) {
    // Redirect via App Bridge — outside the iframe
    return redirect(confirmationUrl);
  }

  // Existing loader logic...
  return null; // or whatever you returned before
};
```

**Importante:** la redirección de App Bridge a un confirmationUrl debe ser top-level. En el template de React Router de Shopify, el wrapper del componente `App` ya maneja esto. Si tu redirect aterriza dentro del iframe, mira la doc de App Bridge para `redirect.dispatch` en cliente.

---

### Paso 5 — Ruta de retorno: `app/routes/app.billing.return.tsx`

Cuando el merchant aprueba (o rechaza) la subscription, Shopify redirige al `returnUrl` que definimos (`/app/billing/return`). Este loader confirma el estado y vuelve al dashboard.

```ts
import type { LoaderFunctionArgs } from "react-router";
import { redirect } from "react-router";
import { authenticate } from "../shopify.server";
import { getOrCreateShop } from "../lib/shop.server";
import { getActiveSubscriptionLineItemId } from "../lib/billing.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session, admin } = await authenticate.admin(request);
  const shop = await getOrCreateShop(session.shop);

  // Refresh cached subscription info
  const lineItemId = await getActiveSubscriptionLineItemId(admin, shop.id);

  if (!lineItemId) {
    // Merchant declined or charge approval failed
    console.warn(`[billing/return] No active subscription for ${session.shop}`);
    // Redirect back to /app so they re-attempt or see a banner
    return redirect("/app");
  }

  console.log(`[billing/return] Subscription active: ${lineItemId} for ${session.shop}`);
  return redirect("/app");
};
```

---

### Paso 6 — Worker BullMQ: `app/lib/workers/billing.worker.ts`

Crea este archivo. Es el worker que consume jobs de `billingQueue`.

```ts
import { Worker, Job } from "bullmq";
import { redisConnection, type BillingJobData } from "../queue.server";
import db from "../../db.server";
import { unauthenticated } from "../../shopify.server";
import { createUsageRecord, getActiveSubscriptionLineItemId } from "../billing.server";

/**
 * Worker that creates AppUsageRecords for processed Sales.
 *
 * Concurrency: 5 (per process). Rate limited to 10 jobs/sec to respect
 * Shopify's 50 req/sec API limit while leaving headroom for other queries.
 *
 * On success: marks Sale.status = BILLED, sets usageRecordId.
 * On failure: BullMQ retries with exponential backoff (configured in queue.server.ts).
 *             After max attempts, Sale.status = FAILED (set by failed handler).
 */
export const billingWorker = new Worker<BillingJobData>(
  "billing-usage-records",
  async (job: Job<BillingJobData>) => {
    const { saleId, shopId, shopDomain, appServiceFee, currency } = job.data;

    console.log(`[billing-worker] Processing job ${job.id} for sale ${saleId}`);

    // 1. Get an offline admin client for this shop
    const { admin } = await unauthenticated.admin(shopDomain);

    // 2. Resolve subscription line item
    const lineItemId = await getActiveSubscriptionLineItemId(admin, shopId);
    if (!lineItemId) {
      throw new Error(`No active subscription for shop ${shopDomain}`);
    }

    // 3. Create usage record (idempotent via saleId)
    const usageRecordId = await createUsageRecord(admin, {
      subscriptionLineItemId: lineItemId,
      amount: appServiceFee,
      currency,
      description: `Affiliate sale fee — sale ${saleId}`,
      idempotencyKey: saleId,
    });

    // 4. Update Sale
    await db.sale.update({
      where: { id: saleId },
      data: {
        usageRecordId,
        status: "BILLED",
        billedAt: new Date(),
      },
    });

    console.log(`[billing-worker] Sale ${saleId} → BILLED (usage ${usageRecordId})`);
    return { usageRecordId };
  },
  {
    connection: redisConnection,
    concurrency: 5,
    limiter: { max: 10, duration: 1000 }, // 10 jobs / second leaky bucket
  }
);

billingWorker.on("failed", async (job, err) => {
  if (!job) return;
  console.error(`[billing-worker] Job ${job.id} failed (attempt ${job.attemptsMade}):`, err.message);

  // If exhausted retries, mark sale as FAILED
  if (job.attemptsMade >= (job.opts.attempts ?? 5)) {
    try {
      await db.sale.update({
        where: { id: job.data.saleId },
        data: { status: "FAILED" },
      });
      console.error(`[billing-worker] Sale ${job.data.saleId} → FAILED after ${job.attemptsMade} attempts`);
    } catch (e) {
      console.error(`[billing-worker] Could not mark FAILED:`, e);
    }
  }
});

billingWorker.on("completed", (job, result) => {
  console.log(`[billing-worker] Job ${job.id} completed:`, result);
});
```

---

### Paso 7 — Arranque del worker

El worker debe correr como **proceso separado** del server React Router. En desarrollo lo más simple es un script en `package.json`:

**Edita `package.json`** y añade:

```json
{
  "scripts": {
    "...existente": "...",
    "worker": "tsx app/lib/workers/billing.worker.ts"
  }
}
```

Y ejecutas en otra terminal:

```bash
npm run worker
```

⚠️ Si `tsx` no está instalado:

```bash
npm install -D tsx
```

(Permitido en este caso porque es dev tooling, no afecta producción.)

**Para producción (sustentar en README):** el worker correría como proceso separado en un container/PM2/systemd, con su propia escalabilidad horizontal independiente del server web. En Fly.io serían dos `[processes]` en `fly.toml` — `web` y `worker`.

---

### Paso 8 — Banner en el dashboard si subscription PENDING

En `app/routes/app._index.tsx` (el dashboard de Fase 1), añade un check al inicio del loader:

```ts
// dentro del loader del dashboard, después de autenticar y obtener `shop`
const lineItemId = await getActiveSubscriptionLineItemId(admin, shop.id);

return {
  // ...lo que ya retornabas...
  hasActiveSubscription: !!lineItemId,
};
```

Y en el componente, si `!hasActiveSubscription`:

```tsx
{!hasActiveSubscription && (
  <Banner tone="warning" title="Suscripción pendiente">
    <p>
      Para que la app pueda procesar conversiones, necesitas aprobar la suscripción.
      <Button onClick={() => navigate("/app/billing/setup")}>
        Aprobar suscripción
      </Button>
    </p>
  </Banner>
)}
```

(Opcional: ruta `/app/billing/setup` que vuelve a llamar `ensureSubscription` y redirige a `confirmationUrl`. Fácil — duplica el patrón del paso 5.)

---

## 5. Criterios de aceptación

### Subscription flow

- [ ] Reset + reinstall (`PORT=6633 npm run dev -- --reset`).
- [ ] En el OAuth, después de aceptar scopes, Shopify muestra una segunda pantalla con "Approve subscription — capped USD 100/month, test mode".
- [ ] Click Approve → redirige a `/app/billing/return` → redirige a `/app`.
- [ ] Console log: `[billing/return] Subscription active: gid://shopify/AppSubscriptionLineItem/...`.
- [ ] En BD: `Shop.subscriptionId` y `Shop.cappedAmount` poblados.

### Usage record flow

- [ ] Worker corriendo en otra terminal: `npm run worker` — log `Worker started, listening on billing-usage-records`.
- [ ] Compra real con `?ref=TEST123` y bogus gateway.
- [ ] Logs del web server: `[pixel/conversion] result: { status: 'processed', saleId: '...', jobId: '...' }`.
- [ ] Logs del worker (segundos después):
  ```
  [billing-worker] Processing job ... for sale ...
  [billing-worker] Sale ... → BILLED (usage gid://shopify/AppUsageRecord/...)
  ```
- [ ] En el dashboard: la fila de la venta cambia de status `Pendiente` a `Cobrada`.
- [ ] En Shopify admin → **Configuración → Facturación**: aparece el cargo de USD X (5% del total).

### Idempotencia end-to-end

- [ ] Replay con curl del mismo orderId → `{status: "duplicate"}`.
- [ ] No se crea segundo UsageRecord en Shopify (verificable en admin de Partner).

### Resilencia

- [ ] Apagar Redis (`docker stop converxity-redis`). Hacer compra. El endpoint /api/pixel/conversion debe responder con error pero la app NO crashea. Crashea solo el worker (esperado — sin Redis no puede consumir).
- [ ] Levantar Redis (`docker start converxity-redis`). El job pendiente se procesa al recuperar conexión.

### Cap exceeded

- [ ] Manualmente, hacer compras hasta superar USD 100 acumulado. La siguiente conversión debe loguear "Capped amount exceeded" y la Sale queda en PENDING/FAILED. (No es bloqueante para el demo del Loom — sí para el README, defenderlo.)

---

## 6. Cosas que NO debes hacer

- ❌ NO recurring price adicional. Solo usage-based.
- ❌ NO hardcodear el cappedAmount como número mágico — viene de env var.
- ❌ NO crear UsageRecord directamente desde el endpoint del pixel — debe ser en el worker.
- ❌ NO confiar en `appServiceFee` del payload del pixel (ya lo arreglamos en Fase 2).
- ❌ NO instalar dependencias salvo `tsx` para el worker en dev.

---

## 7. Cómo me cuentas que terminaste

Cuando todos los criterios pasen:

> "Fase 3 completa. Listo para README + Loom."

Si te trabas:
- Pégame al chat principal el archivo problemático.
- Logs relevantes del web server Y del worker (son distintos procesos).
- Output del curl que reproduce el problema.

---

## 8. Notas para el README final

Estas decisiones van textualmente a la sustentación:

1. **Solo usage-based subscription.** Justificación: alineamiento con el modelo de negocio del MVP (solo pagas si vendes).
2. **Capped amount USD 100/mes.** Configurable. Protege al merchant de cargos sorpresa.
3. **Test mode en dev stores.** Funcionalmente idéntico, sin cargos reales — Shopify garantiza isomorfismo.
4. **Worker separado del web server.** Aislamiento de carga: APIs del checkout no se ven afectadas por throttling del billing.
5. **Idempotencia en 3 capas:** ProcessedEvent (BD) + jobId determinístico (BullMQ) + idempotencyKey (Shopify).
6. **Leaky bucket en BullMQ (10 jobs/seg):** respeta límite de 50 req/seg de Shopify dejando headroom para queries del admin/dashboard.
7. **Backoff exponencial 5s/25s/125s/...:** absorbe errores transitorios sin saturar la API.
8. **FAILED status tras N intentos:** observabilidad — un dashboard interno futuro podría listar Sales en FAILED para intervención manual.
