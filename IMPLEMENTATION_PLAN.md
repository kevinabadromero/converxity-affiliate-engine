# Implementation Plan — Phase 1: Affiliate CRUD + Dashboard

> Este documento es la especificación de la primera fase de la app.
> Léelo completo antes de empezar a escribir código. Implementa los archivos en el orden de la sección "Plan de implementación".
> Cuando termines un paso, prueba la app (corre en otra terminal con hot-reload) y avísame antes de pasar al siguiente.

---

## 1. Contexto de negocio

Esta es una app de Shopify llamada **Converxity Affiliate Engine**. Es un MVP de un motor de afiliados:

- Los **comerciantes** (tiendas de Shopify que instalan la app) crean **afiliados** con un código único (ej. `TIENDASMART2026`).
- Los afiliados promocionan la tienda con enlaces tipo `https://midominio.com/?ref=TIENDASMART2026`.
- Cuando un cliente compra después de venir de un enlace de afiliado, registramos la **venta** en nuestra BD.
- El **comerciante le debe una comisión configurable** al afiliado (ej. 15% del total de la venta).
- Nuestra **app le cobra al comerciante un 5% fijo** sobre cada venta referida — esa es nuestra monetización (vía Shopify Billing API + UsageRecord).

Esta primera fase **NO toca billing ni el Web Pixel**. Solo construye el panel administrativo: CRUD de afiliados + dashboard con métricas. El billing y el pixel vienen en fases siguientes.

---

## 2. Stack ya configurado

- **Framework:** React Router v7 (framework mode), TypeScript.
- **UI:** `@shopify/polaris` (componentes React) + `@shopify/app-bridge-react`.
- **Autenticación:** `@shopify/shopify-app-react-router` — ya configurado en `app/shopify.server.ts`.
- **BD:** SQLite + Prisma. El cliente Prisma está en `app/db.server.ts` (importable como `import db from "../db.server"` desde rutas).
- **Migración:** ya aplicada. El esquema está en `prisma/schema.prisma`.

⚠️ **No instalar dependencias nuevas en esta fase.** Todo lo necesario ya está.

---

## 3. Esquema Prisma relevante (ya creado)

Para esta fase los modelos que importan son:

```prisma
model Shop {
  id             String           @id @default(cuid())
  domain         String           @unique
  installedAt    DateTime         @default(now())
  uninstalledAt  DateTime?
  subscriptionId String?
  cappedAmount   Decimal?
  affiliates     Affiliate[]
  sales          Sale[]
  // ...
}

model Affiliate {
  id             String   @id @default(cuid())
  shopId         String
  shop           Shop     @relation(fields: [shopId], references: [id], onDelete: Cascade)
  code           String     // visible al merchant: "TIENDASMART2026"
  name           String
  commissionRate Decimal    // 0.1500 = 15%
  active         Boolean  @default(true)
  createdAt      DateTime @default(now())
  updatedAt      DateTime @updatedAt
  sales          Sale[]
  @@unique([shopId, code])
  @@index([shopId, active])
}

model Sale {
  id                  String     @id @default(cuid())
  shopId              String
  affiliateId         String
  shopifyOrderId      String
  orderTotal          Decimal
  currency            String
  affiliateCommission Decimal
  appServiceFee       Decimal
  usageRecordId       String?
  status              SaleStatus @default(PENDING)
  occurredAt          DateTime
  createdAt           DateTime   @default(now())
  // ...
}

enum SaleStatus { PENDING BILLED FAILED }
```

**Campos clave para los cálculos del dashboard:**

- `Sale.orderTotal` — total de la orden referida.
- `Sale.affiliateCommission` — lo que el comerciante debe al afiliado.
- `Sale.appServiceFee` — lo que cobramos al comerciante (5% del total).

---

## 4. Convenciones del proyecto

### 4.1 Idioma

**Toda la UI visible al merchant en español.** Botones, títulos, labels, mensajes de error, validación, breadcrumbs, vacío states, todo. Comentarios y nombres de variables/funciones/tipos en inglés (estándar profesional).

### 4.2 Manejo de dinero y porcentajes

- En BD: `Decimal` (Prisma) — siempre.
- En código: convertir a `string` para enviar al cliente, parsear con `decimal.js` cuando se hagan cálculos (ya está en deps). **Nunca usar `Number` para dinero.**
- En UI: formatear con `Intl.NumberFormat`. Asume `es-CO` por defecto si no hay locale (ajustable después).
- `commissionRate` se guarda como decimal (0.15 = 15%). En el formulario el merchant ingresa `15` (un entero %), conviertes a 0.15 al guardar y multiplicas por 100 al mostrar.

### 4.3 Autenticación en cada loader/action

Todas las rutas bajo `app/*` deben empezar con:

```ts
import { authenticate } from "../shopify.server";
// ...
const { session } = await authenticate.admin(request);
```

`session.shop` es el dominio de la tienda (ej. `auraexample-rexm10bs.myshopify.com`). Úsalo para resolver el `Shop.id` interno.

### 4.4 Polaris

El template usa Polaris. Mira primero `app/routes/app._index.tsx` actual para ver el estilo de imports y patrones que ya se usan (p. ej. `Page`, `Layout`, `Card`, `BlockStack`, `Text`, `Button`). **Sigue ese mismo estilo.** No mezcles con Polaris web components a menos que ya estén siendo usados; usa la versión React.

### 4.5 Forms en React Router v7

Usa `<Form>` de `react-router` para mutations (POST). En el `action` validas y vuelves con `data({ errors }, { status: 400 })` si falla. Al usuario de UI: usa `useFetcher` para acciones que no cambian de página (toggle activo, eliminar inline) y `<Form method="post">` cuando sí (crear, editar y volver al listado).

### 4.6 Errores de validación

Devuelve siempre la forma:

```ts
{ errors: { code?: string, name?: string, commissionRate?: string, _form?: string } }
```

`_form` para errores generales no atados a un campo (ej. "Ya existe un afiliado con ese código").

---

## 5. Plan de implementación

Sigue este orden estricto. Después de cada paso, **verifica que la app sigue cargando sin 500** antes de continuar.

### Paso 1 — `app/lib/shop.server.ts`

Helper que asegura que existe un registro `Shop` en nuestra BD para la sesión activa.

**Por qué:** las sesiones de Shopify viven en la tabla `Session` (manejada por el adapter), pero nuestro modelo de negocio (`Shop` con id propio + relaciones a `Affiliate`/`Sale`) es separado. Cuando un merchant usa la app por primera vez, su `Shop` no existe todavía. Este helper hace `upsert`.

**Export:** `getOrCreateShop(shopDomain: string): Promise<Shop>`

```ts
import db from "../db.server";

export async function getOrCreateShop(shopDomain: string) {
  return db.shop.upsert({
    where: { domain: shopDomain },
    update: {},
    create: { domain: shopDomain },
  });
}
```

Esa es la implementación completa. Se invoca al inicio de cada loader/action que necesite el `shopId` interno.

---

### Paso 2 — `app/lib/affiliates.server.ts`

Servicio con toda la lógica de BD para afiliados. Las rutas no deben hablar con Prisma directamente, hablan con este servicio.

**Exports requeridos:**

```ts
import db from "../db.server";
import { Decimal } from "decimal.js";
import type { Affiliate } from "@prisma/client";

export type AffiliateInput = {
  code: string;
  name: string;
  commissionRatePercent: number; // 15 = 15%, no 0.15
};

export type AffiliateValidationErrors = {
  code?: string;
  name?: string;
  commissionRate?: string;
  _form?: string;
};

// Validación pura, no toca BD. Usable en cliente y servidor.
export function validateAffiliateInput(input: AffiliateInput): AffiliateValidationErrors | null {
  // - code: requerido, 3-50 chars, solo [A-Z0-9_-], se uppercase silenciosamente
  // - name: requerido, 1-100 chars
  // - commissionRatePercent: número, 0 < x <= 100, hasta 2 decimales
  // Devuelve null si todo OK, objeto con errores si no.
}

// Lista todos los afiliados de un shop, ordenados por createdAt desc.
export async function listAffiliates(shopId: string) {
  return db.affiliate.findMany({
    where: { shopId },
    orderBy: { createdAt: "desc" },
  });
}

// Lee uno por id (asegurándose de que pertenece al shop). Devuelve null si no existe.
export async function getAffiliate(shopId: string, affiliateId: string) {
  return db.affiliate.findFirst({
    where: { id: affiliateId, shopId },
  });
}

// Crea afiliado. Si ya existe (shopId, code) lanza un error con código UNIQUE_CODE.
export async function createAffiliate(shopId: string, input: AffiliateInput): Promise<Affiliate> {
  // Conviene normalizar code = input.code.trim().toUpperCase()
  // commissionRate = new Decimal(input.commissionRatePercent).div(100).toFixed(4)
  // Atrapar Prisma P2002 y lanzar error específico para que la action lo mapee a errors.code
}

// Actualiza nombre + commissionRate + active. NO permite cambiar code (es identificador estable).
export async function updateAffiliate(
  shopId: string,
  affiliateId: string,
  input: Partial<AffiliateInput> & { active?: boolean }
): Promise<Affiliate> {
  // Verificar que el afiliado pertenece al shop antes de update.
}

// Elimina afiliado. Si tiene ventas asociadas, NO eliminar — desactivar (active=false).
// Devuelve { deleted: boolean, deactivated: boolean } para que la UI muestre el mensaje correcto.
export async function deleteOrDeactivateAffiliate(shopId: string, affiliateId: string) {
  const salesCount = await db.sale.count({ where: { affiliateId } });
  if (salesCount > 0) {
    await db.affiliate.update({
      where: { id: affiliateId },
      data: { active: false },
    });
    return { deleted: false, deactivated: true };
  }
  await db.affiliate.delete({ where: { id: affiliateId } });
  return { deleted: true, deactivated: false };
}
```

**Errores típicos a evitar:**
- No olvidar verificar `shopId` en cada query (multi-tenancy).
- `Decimal` de Prisma se serializa a `string` cuando lo mandas al cliente. No conviertas a `Number` para no perder precisión.

---

### Paso 3 — `app/routes/app._index.tsx` (reemplazar)

Dashboard con métricas. **Reemplaza el contenido actual del archivo.** Conserva los imports que ya estén y siguen siendo válidos.

**Métricas a mostrar (3 cards):**

1. **Total ventas referidas** — suma de `Sale.orderTotal` (todos los tiempos).
2. **Comisión total a pagar a afiliados** — suma de `Sale.affiliateCommission`.
3. **Comisión total para la app** — suma de `Sale.appServiceFee`.

Adicionalmente:

- **Conteo de afiliados activos**.
- **Últimas 5 ventas** en una tabla pequeña (afiliado, total, fecha, status como `Badge`).
- Si no hay ventas: empty state amigable explicando que las ventas aparecen cuando se instala el Web Pixel y un cliente compra después de venir de un enlace de afiliado (todavía no implementado, mencionarlo como "próximamente").
- Si no hay afiliados: empty state con CTA "Crear primer afiliado" → `/app/affiliates/new`.

**Loader:**

```ts
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = await getOrCreateShop(session.shop);
  
  const [totals, affiliateCount, recentSales] = await Promise.all([
    db.sale.aggregate({
      where: { shopId: shop.id },
      _sum: { orderTotal: true, affiliateCommission: true, appServiceFee: true },
    }),
    db.affiliate.count({ where: { shopId: shop.id, active: true } }),
    db.sale.findMany({
      where: { shopId: shop.id },
      orderBy: { occurredAt: "desc" },
      take: 5,
      include: { affiliate: { select: { code: true, name: true } } },
    }),
  ]);
  
  return {
    totals: {
      orderTotal: totals._sum.orderTotal?.toString() ?? "0",
      affiliateCommission: totals._sum.affiliateCommission?.toString() ?? "0",
      appServiceFee: totals._sum.appServiceFee?.toString() ?? "0",
    },
    affiliateCount,
    recentSales: recentSales.map(s => ({
      id: s.id,
      affiliateCode: s.affiliate.code,
      affiliateName: s.affiliate.name,
      orderTotal: s.orderTotal.toString(),
      currency: s.currency,
      status: s.status,
      occurredAt: s.occurredAt.toISOString(),
    })),
  };
};
```

**UI:** `Page` con título "Dashboard". `Layout` con `Layout.Section` para cards de métricas (3 columnas en desktop, stack en mobile — Polaris `InlineGrid` con `columns={{ xs: 1, md: 3 }}`). Otra `Layout.Section` con la tabla de ventas recientes.

Para badges de status:
- `PENDING` → `tone: "info"`, label "Pendiente"
- `BILLED` → `tone: "success"`, label "Cobrada"
- `FAILED` → `tone: "critical"`, label "Falló"

---

### Paso 4 — `app/routes/app.affiliates._index.tsx`

Listado de afiliados.

**Layout:** `Page` con título "Afiliados" + botón `primaryAction={{ content: "Nuevo afiliado", url: "/app/affiliates/new" }}`.

**Tabla (Polaris `IndexTable`):**

Columnas: Código, Nombre, Comisión (%), Estado (Activo/Inactivo como `Badge`), Ventas (count), Total generado (sum de orderTotal de sus ventas, formateado), Acciones (link "Editar" → `/app/affiliates/:id`).

**Loader:**

```ts
const affiliates = await db.affiliate.findMany({
  where: { shopId: shop.id },
  orderBy: { createdAt: "desc" },
  include: {
    _count: { select: { sales: true } },
    sales: { select: { orderTotal: true } }, // para sumar en mapeo
  },
});
```

Mapea para enviar al cliente con el total ya calculado (suma de `sales.orderTotal`) como string.

**Empty state:** si no hay afiliados, mostrar `EmptyState` de Polaris con texto "Aún no tienes afiliados" + acción "Crear primer afiliado".

---

### Paso 5 — `app/routes/app.affiliates.new.tsx`

Formulario para crear afiliado.

**Layout:** `Page` con `backAction={{ content: "Afiliados", url: "/app/affiliates" }}` y título "Nuevo afiliado".

**Form fields (Polaris `FormLayout` + `TextField`):**

- **Código** (`code`): `TextField` autoComplete="off", helpText "Solo letras, números, guiones. Se mostrará en mayúsculas.", autoCapitalize uppercase via `value.toUpperCase()` en onChange.
- **Nombre** (`name`): `TextField`, helpText "Nombre interno para identificar al afiliado.".
- **Comisión** (`commissionRatePercent`): `TextField type="number"` con `suffix="%"`, helpText "Porcentaje de cada venta referida que se le pagará al afiliado.".

Botón submit "Crear afiliado" + botón secundario "Cancelar" → `/app/affiliates`.

**Action:**

```ts
export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = await getOrCreateShop(session.shop);
  
  const formData = await request.formData();
  const input: AffiliateInput = {
    code: String(formData.get("code") ?? ""),
    name: String(formData.get("name") ?? ""),
    commissionRatePercent: Number(formData.get("commissionRatePercent") ?? 0),
  };
  
  const errors = validateAffiliateInput(input);
  if (errors) return data({ errors, values: input }, { status: 400 });
  
  try {
    const affiliate = await createAffiliate(shop.id, input);
    return redirect(`/app/affiliates`);
  } catch (e: any) {
    if (e.code === "UNIQUE_CODE") {
      return data({ errors: { code: "Ya existe un afiliado con ese código." }, values: input }, { status: 400 });
    }
    throw e;
  }
};
```

Mostrar errores con la prop `error` del `TextField` correspondiente. Si hay `_form` mostrar `Banner tone="critical"` arriba.

---

### Paso 6 — `app/routes/app.affiliates.$id.tsx`

Detalle/edición de afiliado.

**Loader:** carga el afiliado por id. Si no existe o no pertenece al shop, `throw new Response("Not Found", { status: 404 })`.

**Layout:** `Page` con backAction y título = nombre del afiliado.

**Form:** mismos campos que crear, **excepto `code`** que se muestra como `Text` no editable (con un comentario debajo "El código no se puede modificar después de creado para preservar enlaces existentes.").

**Toggle de estado:** `Checkbox` "Afiliado activo" — controla `active`.

**Acciones:**
- Submit "Guardar cambios" → action con intent `update`.
- Botón rojo "Eliminar afiliado" → action con intent `delete`. Usa `<Form method="post">` con confirmación nativa (`onSubmit={(e) => { if (!confirm("¿Eliminar afiliado?")) e.preventDefault(); }}`).

**Action:** distingue por `formData.get("intent")`:

```ts
const intent = String(formData.get("intent"));

if (intent === "update") {
  // validar + updateAffiliate
  return redirect(`/app/affiliates`);
}

if (intent === "delete") {
  const result = await deleteOrDeactivateAffiliate(shop.id, params.id!);
  // Si solo se desactivó, redirige al listado pero idealmente con un toast.
  // Para el toast usa session flash o un query param ?status=deactivated y léelo en el listado.
  return redirect(`/app/affiliates${result.deactivated ? "?status=deactivated" : ""}`);
}
```

**Card adicional con métricas del afiliado:**
- Total de ventas: count.
- Total generado: suma de orderTotal.
- Total a pagar: suma de affiliateCommission.

Esto va en una segunda `Card` debajo del form.

---

### Paso 7 — Actualizar la navegación en `app/routes/app.tsx`

El template ya tiene un componente `<NavMenu>` (de `@shopify/app-bridge-react`) con un link "Home" y "Additional page". Reemplaza para que quede:

```tsx
<NavMenu>
  <Link to="/app" rel="home">Inicio</Link>
  <Link to="/app/affiliates">Afiliados</Link>
</NavMenu>
```

Quita "Additional page" — no la necesitamos.

---

## 6. Criterios de aceptación

Cuando termines, verifica todos estos puntos manualmente en el browser (con la app abierta en el admin de Shopify):

- [ ] El dashboard carga sin errores y muestra todas las métricas en cero (todavía no hay ventas).
- [ ] El sidebar de la app muestra "Inicio" y "Afiliados".
- [ ] Click en "Afiliados" → empty state visible con CTA "Crear primer afiliado".
- [ ] Click en CTA → carga el formulario de nuevo afiliado.
- [ ] Crear afiliado con código `TEST123`, nombre "Afiliado de prueba", comisión 15. Redirige al listado y muestra el afiliado.
- [ ] Intentar crear otro con el mismo código `TEST123` → error visible "Ya existe un afiliado con ese código".
- [ ] Validaciones: código vacío, nombre vacío, comisión 0, comisión 150, comisión "abc" — cada uno muestra error específico.
- [ ] Click en un afiliado del listado → carga detalle con el form prepopulado.
- [ ] Cambiar nombre y guardar → vuelve al listado con el cambio reflejado.
- [ ] Toggle de "Afiliado activo" → guarda, listado muestra Badge actualizado.
- [ ] Eliminar afiliado sin ventas → desaparece del listado.
- [ ] El dashboard sigue funcionando con afiliados creados (el contador de afiliados activos debe ser correcto).

---

## 7. Cosas que NO debes hacer en esta fase

- ❌ No tocar archivos de Web Pixel (`extensions/*`).
- ❌ No implementar billing ni rutas de billing.
- ❌ No instalar dependencias nuevas.
- ❌ No tocar `prisma/schema.prisma`.
- ❌ No tocar `app/shopify.server.ts` (la auth ya funciona).
- ❌ No crear el endpoint `/api/pixel/conversion` (eso es la fase 2).
- ❌ No agregar tests automatizados todavía (vienen al final).

---

## 8. Notas de estilo y calidad

- Cada archivo debe tener tipos explícitos en exports públicos.
- Funciones del servicio (`affiliates.server.ts`) son async y manejan errores con throw — la action las wrappea en try/catch.
- Comentarios en inglés, breves, solo donde la intención no sea obvia.
- Cero `any`. Si un tipo de Prisma se queda corto, importa el tipo de `@prisma/client` y extiéndelo.
- Mensajes de error en UI claros, en español, accionables ("Ya existe un afiliado con ese código" no "Error al crear").
- Consola limpia: ningún `console.log` en archivos finales (puedes usar mientras debugeas, pero quítalos antes de declarar terminado).

---

## 9. Cómo me cuentas que terminaste

Cuando hayas pasado todos los criterios de aceptación, dime simplemente:
> "Fase 1 completa. Listo para fase 2 (Web Pixel + endpoint de conversión)."

Si te trabas en algo, pégame el archivo problemático y el error o comportamiento inesperado. Te ayudo a desbloquearte.
