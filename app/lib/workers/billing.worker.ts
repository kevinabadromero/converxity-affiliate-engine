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

console.log("[billing-worker] Worker started, listening on billing-usage-records");
