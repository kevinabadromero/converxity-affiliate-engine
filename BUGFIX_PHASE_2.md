# BUGFIX Phase 2 — Reparar contrato endpoint pixel + diagnosticar GraphQL

> Este documento corrige desviaciones del `IMPLEMENTATION_PLAN_PHASE_2.md` original.
> Léelo completo antes de tocar archivos. Implementa los pasos en orden.
> Tienes permisos para leer todo el repo. Empieza leyendo los archivos del paso 1 antes de cambiar nada.

---

## 1. Diagnóstico de lo que está mal

### 1.1 Síntomas observados

**A.** El endpoint `/api/pixel/conversion` en respuesta a un POST con payload mínimo devuelve:

```json
{"error":"Missing required fields: shop, orderId, affiliateCode, totalAmount, currency, occurredAt"}
```

→ **El endpoint exige 6 campos**, pero el plan original pedía solo 3 (`shop`, `orderId`, `affiliateCode`).

**B.** Cuando el Web Pixel real dispara, el endpoint llama a la Admin API de Shopify pero la respuesta es:

```
body: { data: { order: null }, errors: { graphQLErrors: [Array], message: "GraphQL Client: An error occurred..." } }
POST /api/pixel/conversion 502 - - 220.768 ms
```

→ La query a Shopify devuelve `order: null` con errores GraphQL **que no se están imprimiendo de forma legible** (solo dice `[Array]`).

### 1.2 Por qué esto rompe la arquitectura

El plan original (`IMPLEMENTATION_PLAN_PHASE_2.md`, sección 2.3 "La defensa correcta: validar contra la fuente de verdad") establece explícitamente:

> "En lugar de confiar en el payload del pixel, el backend:
> 1. Recibe del pixel solo: `{ shop, orderId, affiliateCode, currency }`.
> 2. Re-consulta la Admin API de Shopify con el access token guardado en la sesión, usando el `orderId` para obtener el `totalPrice` real.
> 3. Solo persiste la `Sale` con datos verificados de Shopify, nunca con los del cliente."

**Recibir `totalAmount` desde el pixel es inseguro** porque un atacante puede hacer `curl` al endpoint con un total inflado y, si el backend confía en él, generar comisiones falsas. La defensa correcta es validar el total contra Shopify.

Adicionalmente, el pixel `runtime_context = "strict"` no garantiza acceso a `crypto.subtle`, así que firmar el payload con HMAC tampoco es viable. Por eso la única defensa real es no aceptar datos sensibles del cliente.

### 1.3 Causa probable del `order: null`

La query GraphQL devuelve `order: null` con errores. **Las hipótesis en orden de probabilidad:**

1. **Falta scope `read_orders` en el access token guardado.** El `shopify.app.toml` declara los scopes, pero si la app fue instalada antes de añadir `read_orders`, el token offline guardado no lo tiene. Reinstalar con `--reset` resuelve.
2. **El `orderId` que recibe el endpoint no es un ID válido de Order.** El Web Pixel reporta el `id` del checkout o un GID con formato distinto al esperado. La normalización a `gid://shopify/Order/{id}` puede no estar funcionando.
3. **La orden todavía no está disponible en la Admin API** (lag de propagación, raro pero posible).

Para diferenciarlas necesitamos imprimir el error GraphQL real, no `[Array]`.

---

## 2. Plan de corrección

Aplica los pasos en orden. Después de cada paso verifica que `npm run dev` sigue corriendo sin errores.

---

### Paso 1 — Leer el estado actual

Antes de tocar nada, lee estos archivos y entiende qué tienen hoy:

```bash
cat app/routes/api.pixel.conversion.ts
cat extensions/affiliate-pixel/src/index.ts
cat app/lib/shopify-admin-client.server.ts
cat app/lib/conversions.server.ts
cat shopify.app.toml
```

Si encuentras algo que se desvía del plan original más allá de lo descrito en este documento, **detente y pregunta antes de cambiarlo.**

---

### Paso 2 — Reescribir `app/routes/api.pixel.conversion.ts`

Reemplaza el archivo entero con esta versión. Mantiene exactamente el contrato del plan original: solo acepta `{ shop, orderId, affiliateCode }` del cliente, y obtiene `totalAmount`, `currency`, `occurredAt` desde Shopify Admin API.

```ts
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Decimal } from "decimal.js";
import { getOrCreateShop } from "../lib/shop.server";
import { fetchOrderTotal } from "../lib/shopify-admin-client.server";
import { processConversion } from "../lib/conversions.server";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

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

  // 1. Parse payload — ONLY accept shop, orderId, affiliateCode.
  // totalAmount/currency/occurredAt come from Shopify Admin API, NEVER from the client.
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

  // Defensive sanitization
  if (typeof shop !== "string" || !shop.endsWith(".myshopify.com")) {
    return jsonResponse({ error: "Invalid shop" }, 400);
  }
  if (typeof orderId !== "string" || orderId.length > 200) {
    return jsonResponse({ error: "Invalid orderId" }, 400);
  }
  if (typeof affiliateCode !== "string" || !/^[A-Z0-9_-]{1,50}$/.test(affiliateCode)) {
    return jsonResponse({ error: "Invalid affiliateCode" }, 400);
  }

  // 2. Resolve internal Shop record
  const shopRecord = await getOrCreateShop(shop);

  // 3. Validate order against Shopify Admin API — source of truth for orderTotal
  let order: Awaited<ReturnType<typeof fetchOrderTotal>> = null;
  try {
    order = await fetchOrderTotal(shop, orderId);
  } catch (e) {
    console.error("[pixel/conversion] fetchOrderTotal threw:", e);
    return jsonResponse({ error: "Could not verify order with Shopify" }, 502);
  }

  if (!order) {
    console.warn(`[pixel/conversion] Order ${orderId} not found or not accessible in shop ${shop}`);
    return jsonResponse({ error: "Order not found" }, 404);
  }

  // 4. Process conversion using verified data only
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

  return jsonResponse({ status: result.status }, 200);
};

function jsonResponse(body: unknown, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
```

---

### Paso 3 — Mejorar logging de errores GraphQL en `app/lib/shopify-admin-client.server.ts`

Reemplaza el archivo. La diferencia con la versión anterior es que **ahora imprime los errores GraphQL de forma legible** en vez de mostrar `[Array]`. Esto nos permite diagnosticar por qué `order: null`.

```ts
import { unauthenticated } from "../shopify.server";

/**
 * Returns an offline admin GraphQL client for a given shop, using the
 * access token persisted by the session storage adapter.
 */
export async function getOfflineAdminClient(shopDomain: string) {
  const { admin } = await unauthenticated.admin(shopDomain);
  return admin;
}

/**
 * Queries the Shopify Admin API for an order's verified total.
 * Returns null if the order doesn't exist or isn't accessible.
 *
 * IMPORTANT: this is the source of truth for order amounts. The Web Pixel
 * cannot be trusted to send the real total — only the orderId and the
 * affiliate code. Everything else is fetched here.
 */
export async function fetchOrderTotal(shopDomain: string, orderId: string): Promise<{
  totalAmount: string;
  currencyCode: string;
  createdAt: string;
} | null> {
  const admin = await getOfflineAdminClient(shopDomain);

  // Normalize to GID format. Accepts either:
  //  - "5234567890123" (numeric)
  //  - "gid://shopify/Order/5234567890123"
  //  - "gid://shopify/Checkout/..." (incorrect — log and bail)
  let gid: string;
  if (orderId.startsWith("gid://shopify/Order/")) {
    gid = orderId;
  } else if (orderId.startsWith("gid://")) {
    // Wrong type — likely Checkout or something else
    console.warn(`[fetchOrderTotal] Unexpected GID type for orderId: ${orderId}`);
    return null;
  } else if (/^\d+$/.test(orderId)) {
    gid = `gid://shopify/Order/${orderId}`;
  } else {
    console.warn(`[fetchOrderTotal] Unrecognized orderId format: ${orderId}`);
    return null;
  }

  console.log(`[fetchOrderTotal] Querying order with gid=${gid} for shop=${shopDomain}`);

  let response: Response;
  try {
    response = await admin.graphql(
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
  } catch (e) {
    console.error("[fetchOrderTotal] admin.graphql threw:", e);
    return null;
  }

  let json: any;
  try {
    json = await response.json();
  } catch (e) {
    console.error("[fetchOrderTotal] Could not parse JSON response:", e);
    return null;
  }

  // Print GraphQL errors in a readable form
  if (json.errors) {
    const errs = Array.isArray(json.errors) ? json.errors : [json.errors];
    for (const err of errs) {
      console.error(
        "[fetchOrderTotal] GraphQL error:",
        JSON.stringify({
          message: err.message,
          extensions: err.extensions,
          path: err.path,
          locations: err.locations,
        }, null, 2)
      );
    }
    return null;
  }

  if (!json.data?.order) {
    console.warn(`[fetchOrderTotal] Order not found: gid=${gid}, shop=${shopDomain}`);
    console.warn(`[fetchOrderTotal] Full response data:`, JSON.stringify(json.data));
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

---

### Paso 4 — Verificar el Web Pixel

Lee `extensions/affiliate-pixel/src/index.ts` y asegúrate que el payload que envía contiene **solo** estos 3 campos:

```ts
const payload = {
  shop: shopDomain,
  orderId: String(orderId),
  affiliateCode: affiliateCode,
};
```

Si el archivo actual envía más campos (`totalAmount`, `currency`, etc.), **bórralos**. El pixel no debe enviar nada más que esos 3 campos. La razón está en la sección 1.2 de este documento.

Si necesitas reemplazar el archivo completo, usa la versión del paso 6 del `IMPLEMENTATION_PLAN_PHASE_2.md` original.

---

### Paso 5 — Verificar scopes en `shopify.app.toml`

Confirma que la sección de scopes incluye `read_orders`:

```toml
[access_scopes]
scopes = "read_orders,read_customers,write_pixels"
```

Si está pero la app fue instalada antes de añadirlo, el token offline no tiene ese permiso aunque el TOML lo declare. Solución en el siguiente paso.

---

### Paso 6 — Reset y reinstalación

**Esto es crítico** para que cualquier cambio de scopes surta efecto y para que el endpoint corregido entre en vigor.

```bash
# Detén el dev server (Ctrl+C en su terminal)

PORT=6633 npm run dev -- --reset
```

1. La CLI te va a pedir confirmar org, app, dev store. Confirma.
2. Va a imprimir un link de instalación. Cópialo y ábrelo en el browser local.
3. **Acepta los scopes** en la pantalla de Shopify (esto re-emite el token offline con `read_orders`).
4. La app se carga en el admin, ya con permisos correctos.

---

### Paso 7 — Verificación con curl

Antes de probar el pixel real, valida el endpoint con curl. Necesitas un `orderId` real de tu dev store.

#### 7.1 Obtener un orderId real

Ve al admin de Shopify → **Pedidos** ("Orders"). Si no tienes ninguna orden, crea una manual:
1. Click "Crear pedido".
2. Añade un producto cualquiera.
3. **Marcar como pagado**.

Una vez creada, abre la orden. La URL será algo como:
```
https://admin.shopify.com/store/auraexample-rexm10bs/orders/5234567890123
```

El `5234567890123` es el orderId que necesitas.

#### 7.2 Probar el endpoint

```bash
ORDER_ID="<paste real order id here>"

curl -i -X POST https://affiliates.auraux.dev/api/pixel/conversion \
  -H "Content-Type: application/json" \
  -d "{
    \"shop\":\"auraexample-rexm10bs.myshopify.com\",
    \"orderId\":\"${ORDER_ID}\",
    \"affiliateCode\":\"TEST123\"
  }"
```

**Resultados esperados según escenario:**

| Si la respuesta es | Significa |
|---|---|
| `200 {"status":"processed"}` | ✅ Todo funciona. Orden encontrada, afiliado válido, Sale creada. |
| `200 {"status":"duplicate"}` | ✅ Ya procesado antes (idempotencia). Funciona. |
| `200 {"status":"no-affiliate"}` | ⚠️ El código `TEST123` no existe. Crear afiliado con ese code. |
| `200 {"status":"no-active-affiliate"}` | ⚠️ El afiliado existe pero está inactivo. Activarlo. |
| `400` | ❌ Validación falla. Pega el body exacto. |
| `404 "Order not found"` | ❌ Shopify no encontró la orden — mira logs `npm run dev` para el error GraphQL detallado del paso 3. |
| `502` | ❌ Excepción al llamar Shopify. Mira logs. |

#### 7.3 Si sale 404 o 502

**Mira los logs de `npm run dev`.** Con el logging mejorado del paso 3, ahora deberías ver algo legible como:

```
[fetchOrderTotal] Querying order with gid=gid://shopify/Order/5234567890123 for shop=auraexample-rexm10bs.myshopify.com
[fetchOrderTotal] GraphQL error: {
  "message": "Access denied for order field. Required access: ...",
  "extensions": { ... }
}
```

Pega esos logs en el chat principal — con eso identificamos la causa exacta.

---

### Paso 8 — Verificación end-to-end con Web Pixel real

Una vez `curl` funcione (paso 7 devolviendo `processed`), repetir compra real:

1. Ventana incógnito → `https://auraexample-rexm10bs.myshopify.com/?ref=TEST123`.
2. `localStorage.getItem('converxity_affiliate_code')` → `"TEST123"`.
3. Add to cart → checkout → Bogus Gateway → Card `1` → Complete order.
4. Esperar 3-5 segundos.
5. Mirar logs `npm run dev`. Debe aparecer:
   ```
   [fetchOrderTotal] Querying order with gid=gid://shopify/Order/...
   [pixel/conversion] result: { status: 'processed', saleId: '...', jobId: '...' }
   ```
6. Verificar dashboard de la app: las métricas se actualizan, fila nueva en "Ventas recientes" con status `Pendiente`.

---

## 3. Criterios de aceptación del fix

- [ ] `curl -X POST .../api/pixel/conversion` con solo `{shop, orderId, affiliateCode}` (3 campos) devuelve 200 + `{status: "processed"}` (asumiendo afiliado existe y orden válida).
- [ ] Los logs de errores GraphQL muestran `message`, `extensions`, `path` legibles — no `[Array]`.
- [ ] El Web Pixel real dispara correctamente y procesa la conversión end-to-end.
- [ ] El dashboard de la app muestra la nueva venta tras el checkout.
- [ ] Si se hace replay del mismo POST con curl, devuelve `{status: "duplicate"}` (idempotencia).

---

## 4. Cosas que NO debes hacer

- ❌ NO añadir `totalAmount`, `currency`, `occurredAt` como campos required del payload. El cliente NO los envía.
- ❌ NO añadir HMAC ni firmas en el pixel — el sandbox strict no garantiza `crypto.subtle`.
- ❌ NO confiar en datos del payload distintos a `{shop, orderId, affiliateCode}`.
- ❌ NO instalar dependencias nuevas.
- ❌ NO modificar `prisma/schema.prisma`.

---

## 5. Cómo me cuentas que terminaste

Cuando los criterios de aceptación pasen, dime:

> "Bugfix Fase 2 aplicado. End-to-end funcionando."

Si te trabas en el paso 7 (orden no se encuentra), pégame **al chat principal**:
- Output completo de `curl` con verbose (`-v`).
- Las 30 líneas de logs `npm run dev` que aparecen en el momento del request.
- Output de `cat shopify.app.toml`.
- Output de `cat app/shopify.server.ts` (las primeras 80 líneas).

Con eso identifico exactamente qué scope/access token está fallando.
