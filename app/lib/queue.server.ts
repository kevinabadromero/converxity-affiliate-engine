import { Queue } from "bullmq";
import IORedis from "ioredis";

// Singleton to prevent multiple connections during hot reload.
const globalForRedis = globalThis as unknown as {
  redis: IORedis | undefined;
  billingQueue: Queue<BillingJobData> | undefined;
};

export const redisConnection =
  globalForRedis.redis ??
  new IORedis(process.env.REDIS_URL ?? "redis://localhost:6379", {
    maxRetriesPerRequest: null,
  });

if (process.env.NODE_ENV !== "production") {
  globalForRedis.redis = redisConnection;
}

export type BillingJobData = {
  saleId: string;
  shopId: string;
  shopDomain: string;
  appServiceFee: string;
  currency: string;
};

export const billingQueue =
  globalForRedis.billingQueue ??
  new Queue<BillingJobData>("billing-usage-records", {
    connection: redisConnection,
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: { age: 7 * 24 * 3600, count: 1000 },
      removeOnFail: { age: 30 * 24 * 3600 },
    },
  });

if (process.env.NODE_ENV !== "production") {
  globalForRedis.billingQueue = billingQueue;
}

// Deterministic jobId (saleId) gives us a last line of defense against duplicates.
export async function enqueueBillingJob(data: BillingJobData) {
  return billingQueue.add("create-usage-record", data, {
    jobId: data.saleId,
  });
}
