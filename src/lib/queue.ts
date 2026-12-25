import { Queue, type ConnectionOptions } from 'bullmq';
import IORedis, { type RedisOptions } from 'ioredis';

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
if (process.env.DEBUG_REDIS === 'true') {
  const maskedUrl = redisUrl.replace(/:[^:@]+@/, ':****@');
  console.log(`[Queue Init] Active REDIS_URL: ${maskedUrl}`);
}

export const connection = new IORedis(redisUrl, {
  maxRetriesPerRequest: null,
  family: 0,
  tls: redisUrl.startsWith('rediss://') ? {} : undefined,
});

// Handle connection errors to prevent Node.js process crashes.
// Silences terminal output in local development, but logs errors in production for visibility.
connection.on('error', (err) => {
  if (process.env.NODE_ENV === 'production') {
    console.error('[Redis Connection Error]:', err.message || err);
  }
});

// Intercept duplicate method (used by BullMQ) to ensure all internal clients catch errors safely
const originalDuplicate = connection.duplicate.bind(connection);
connection.duplicate = function(overrideOptions?: RedisOptions) {
  const duplicated = originalDuplicate(overrideOptions);
  duplicated.on('error', (err: Error) => {
    if (process.env.NODE_ENV === 'production') {
      console.error('[Redis Duplicated Connection Error]:', err.message || err);
    }
  });
  return duplicated;
};

const queueConnection = connection as unknown as ConnectionOptions;

/**
 * Returns true only when the shared Redis client is connected and ready to serve commands.
 * Prevents indefinite hangs under `maxRetriesPerRequest: null` when Redis is disconnected.
 */
export function isRedisReady(client: IORedis | null | undefined = connection): boolean {
  return Boolean(client && client.status === 'ready');
}

/**
 * Non-blocking SCAN-based key lookup (safe replacement for O(N) blocking `KEYS`).
 */
export async function scanRedisKeys(
  pattern: string,
  client: IORedis | null | undefined = connection,
  count = 100
): Promise<string[]> {
  if (!isRedisReady(client) || !client) return [];
  const matched: string[] = [];
  let cursor = '0';
  do {
    const [nextCursor, keys] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', count);
    cursor = nextCursor;
    if (keys && keys.length > 0) {
      matched.push(...keys);
    }
  } while (cursor !== '0');
  return matched;
}

/**
 * Non-blocking SCAN + DEL helper for cache invalidation.
 */
export async function deleteRedisKeysByPattern(
  pattern: string,
  client: IORedis | null | undefined = connection
): Promise<number> {
  if (!isRedisReady(client) || !client) return 0;
  const keys = await scanRedisKeys(pattern, client);
  if (keys.length === 0) return 0;
  return await client.del(...keys);
}

// Messaging Queue with automatic exponential backoff retries
export const messageQueue = new Queue('message-queue', {
  connection: queueConnection,
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 2000,
    },
    removeOnComplete: 1000,
    removeOnFail: false, // Keep failed jobs in Redis so they can be inspected/retried from DLQ
  },
});

// Campaign Bulk Pipeline Queue
export const campaignQueue = new Queue('campaign-queue', {
  connection: queueConnection,
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 2000,
    },
    removeOnComplete: 500,
    removeOnFail: false,
  },
});

// Push Notification Background Queue for durable decoupled dispatch
export const notificationQueue = new Queue('notification-queue', {
  connection: queueConnection,
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 1500, // 1.5s, 3s, 6s exponential retries for transient push network failures
    },
    removeOnComplete: 1000,
    removeOnFail: false,
  },
});

// Outbound Developer Webhooks Queue
export const developerWebhookQueue = new Queue('developer-webhook-queue', {
  connection: queueConnection,
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 5000, // 5s, 15s, 45s exponential retries
    },
    removeOnComplete: 1000,
    removeOnFail: false,
  },
});

// Dead Letter Queue for capturing permanently failed message jobs
export const deadLetterQueue = new Queue('dead-letter-queue', {
  connection: queueConnection,
  defaultJobOptions: {
    removeOnComplete: 5000,
    removeOnFail: false,
  },
});

messageQueue.on('error', (err) => {
  if (process.env.NODE_ENV === 'production') {
    console.error('[Message Queue Error]:', err.message || err);
  }
});

campaignQueue.on('error', (err) => {
  if (process.env.NODE_ENV === 'production') {
    console.error('[Campaign Queue Error]:', err.message || err);
  }
});

notificationQueue.on('error', (err) => {
  if (process.env.NODE_ENV === 'production') {
    console.error('[Notification Queue Error]:', err.message || err);
  }
});

deadLetterQueue.on('error', (err) => {
  if (process.env.NODE_ENV === 'production') {
    console.error('[Dead Letter Queue Error]:', err.message || err);
  }
});
