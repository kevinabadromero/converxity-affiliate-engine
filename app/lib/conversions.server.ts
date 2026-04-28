import { Decimal } from "decimal.js";
import { Prisma } from "@prisma/client";
import db from "../db.server";
import { enqueueBillingJob } from "./queue.server";

export const APP_SERVICE_FEE_RATE = new Decimal("0.05");

export type ConversionInput = {
  shopId: string;
  shopDomain: string;
  shopifyOrderId: string;
  affiliateCode: string;
  orderTotal: Decimal;
  currency: string;
  occurredAt: Date;
};

export type ConversionResult =
  | { status: "duplicate"; message: string }
  | { status: "no-affiliate"; message: string }
  | { status: "no-active-affiliate"; message: string }
  | { status: "processed"; saleId: string; jobId: string };

export async function processConversion(
  input: ConversionInput,
): Promise<ConversionResult> {
  const eventId = `${input.shopId}:${input.shopifyOrderId}`;

  // Idempotency barrier: ProcessedEvent acts as a unique-key lock for this order.
  // SQLite doesn't support `skipDuplicates`, so we rely on the unique-constraint
  // violation (P2002) to detect duplicates.
  try {
    await db.processedEvent.create({
      data: { id: eventId, shopId: input.shopId },
    });
  } catch (e) {
    if (
      e instanceof Prisma.PrismaClientKnownRequestError &&
      e.code === "P2002"
    ) {
      return {
        status: "duplicate",
        message: `Event ${eventId} already processed`,
      };
    }
    throw e;
  }

  const affiliate = await db.affiliate.findUnique({
    where: {
      shopId_code: { shopId: input.shopId, code: input.affiliateCode },
    },
  });

  if (!affiliate) {
    // Roll back the idempotency record so a retry can succeed if the merchant
    // creates the code later. Best-effort.
    await db.processedEvent
      .delete({ where: { id: eventId } })
      .catch(() => undefined);
    return {
      status: "no-affiliate",
      message: `Affiliate code ${input.affiliateCode} not found`,
    };
  }

  if (!affiliate.active) {
    return {
      status: "no-active-affiliate",
      message: `Affiliate ${affiliate.code} is inactive`,
    };
  }

  const orderTotal = input.orderTotal;
  const affiliateCommission = orderTotal
    .mul(affiliate.commissionRate.toString())
    .toDecimalPlaces(2);
  const appServiceFee = orderTotal
    .mul(APP_SERVICE_FEE_RATE)
    .toDecimalPlaces(2);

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

  const job = await enqueueBillingJob({
    saleId: sale.id,
    shopId: input.shopId,
    shopDomain: input.shopDomain,
    appServiceFee: appServiceFee.toString(),
    currency: input.currency,
  });

  return { status: "processed", saleId: sale.id, jobId: String(job.id) };
}
