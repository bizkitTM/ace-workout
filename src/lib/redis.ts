import Redis from 'ioredis';
import { DaySchedule, DecisionRule, WorkoutLog } from '../types/workout';
import { INITIAL_SCHEDULE, INITIAL_RULES, INITIAL_LOGS } from '../data/initialData';

let redis: Redis | null = null;

export function getRedis(): Redis | null {
  // Serverless instances can be frozen/reused; drop a dead connection so we rebuild it
  if (redis && (redis.status === 'end' || redis.status === 'close')) {
    try { redis.disconnect(); } catch {}
    redis = null;
  }
  if (redis) return redis;

  const url = process.env.REDIS_URL;
  if (!url || url.trim() === '') {
    return null;
  }

  try {
    redis = new Redis(url, {
      maxRetriesPerRequest: 1,
      connectTimeout: 2500,
      commandTimeout: 2500,
      enableOfflineQueue: false,
      lazyConnect: true,
      retryStrategy: () => null, // Don't loop retries on dead host
    });

    // Suppress unhandled error crashes
    redis.on('error', (err) => {
      console.warn('Redis connection issue (app continuing in local mode):', err.message);
    });

    return redis;
  } catch (err) {
    console.warn('Failed to initialize Redis client:', err);
    return null;
  }
}

async function connectIfNeeded(client: Redis): Promise<void> {
  if (client.status === 'wait') {
    await Promise.race([
      client.connect(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Redis connect timeout')), 2500)),
    ]);
  }
}

// Run a Redis operation; if the connection turns out to be closed, rebuild the client and retry once
async function withRedis<T>(op: (client: Redis) => Promise<T>): Promise<T | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const client = getRedis();
    if (!client) return null;
    try {
      await connectIfNeeded(client);
      return await op(client);
    } catch (err) {
      if (attempt === 1) throw err;
      try { client.disconnect(); } catch {}
      if (redis === client) redis = null;
    }
  }
  return null;
}

export const REDIS_KEYS = {
  schedule: 'workout:schedule',
  rules: 'workout:rules',
  logs: 'workout:logs',
};

export async function fetchWorkoutDataFromRedis(): Promise<{
  schedule: DaySchedule[];
  rules: DecisionRule[];
  logs: WorkoutLog[];
  redisConnected: boolean;
}> {
  const fallback = {
    schedule: INITIAL_SCHEDULE,
    rules: INITIAL_RULES,
    logs: INITIAL_LOGS,
    redisConnected: false,
  };

  try {
    const result = await withRedis(async (client) => {
      const [rawSchedule, rawRules, rawLogs] = await Promise.all([
        client.get(REDIS_KEYS.schedule),
        client.get(REDIS_KEYS.rules),
        client.get(REDIS_KEYS.logs),
      ]);
      return {
        schedule: (rawSchedule ? JSON.parse(rawSchedule) : INITIAL_SCHEDULE) as DaySchedule[],
        rules: (rawRules ? JSON.parse(rawRules) : INITIAL_RULES) as DecisionRule[],
        logs: (rawLogs ? JSON.parse(rawLogs) : INITIAL_LOGS) as WorkoutLog[],
        redisConnected: true,
      };
    });
    return result ?? fallback;
  } catch (err) {
    console.warn('Redis unavailable, using local initial data:', err);
    return fallback;
  }
}

export async function saveLogToRedis(log: WorkoutLog): Promise<boolean> {
  try {
    const ok = await withRedis(async (client) => {
      const rawLogs = await client.get(REDIS_KEYS.logs);
      const logs: WorkoutLog[] = rawLogs ? JSON.parse(rawLogs) : INITIAL_LOGS;
      const updated = [log, ...logs.filter((l) => l.id !== log.id)];
      await client.set(REDIS_KEYS.logs, JSON.stringify(updated));
      return true;
    });
    return ok === true;
  } catch (err) {
    console.warn('Failed to save log to Redis:', err);
    return false;
  }
}

export async function deleteLogFromRedis(id: string): Promise<boolean> {
  try {
    const ok = await withRedis(async (client) => {
      const rawLogs = await client.get(REDIS_KEYS.logs);
      if (!rawLogs) return true;
      const logs: WorkoutLog[] = JSON.parse(rawLogs);
      await client.set(REDIS_KEYS.logs, JSON.stringify(logs.filter((l) => l.id !== id)));
      return true;
    });
    return ok === true;
  } catch (err) {
    console.warn('Failed to delete log from Redis:', err);
    return false;
  }
}

export async function saveScheduleToRedis(schedule: DaySchedule[]): Promise<boolean> {
  try {
    const ok = await withRedis(async (client) => {
      await client.set(REDIS_KEYS.schedule, JSON.stringify(schedule));
      return true;
    });
    return ok === true;
  } catch (err) {
    console.warn('Failed to save schedule to Redis:', err);
    return false;
  }
}

export async function saveRulesToRedis(rules: DecisionRule[]): Promise<boolean> {
  try {
    const ok = await withRedis(async (client) => {
      await client.set(REDIS_KEYS.rules, JSON.stringify(rules));
      return true;
    });
    return ok === true;
  } catch (err) {
    console.warn('Failed to save rules to Redis:', err);
    return false;
  }
}
