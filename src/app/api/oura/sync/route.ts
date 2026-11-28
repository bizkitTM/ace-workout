import { NextResponse } from 'next/server';
import { fetchOuraWorkouts } from '@/lib/oura';
import { getRedis, REDIS_KEYS } from '@/lib/redis';
import { WorkoutLog } from '@/types/workout';
import { INITIAL_LOGS } from '@/data/initialData';

export const dynamic = 'force-dynamic';

function getWorkoutSortTime(log: WorkoutLog): number {
  if (log.startDatetime) {
    return new Date(log.startDatetime).getTime();
  }
  const m = (log.notes || '').match(/Time:\s*(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (m) {
    let h = parseInt(m[1], 10);
    const min = parseInt(m[2], 10);
    const ampm = m[3].toUpperCase();
    if (ampm === 'PM' && h < 12) h += 12;
    if (ampm === 'AM' && h === 12) h = 0;
    return h * 60 + min;
  }
  return 0;
}

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const clientExistingIds = new Set<string>(body.existingIds || []);

    // 1. Fetch workouts from Oura Cloud API (filters out housework & formats in Eastern Time)
    const ouraWorkouts = await fetchOuraWorkouts(14);

    // 2. Load existing logs from Redis (or fallback to initial logs)
    let currentLogs: WorkoutLog[] = INITIAL_LOGS;
    let client = null;

    try {
      client = getRedis();
      if (client) {
        if (client.status === 'wait') {
          await client.connect();
        }
        const raw = await client.get(REDIS_KEYS.logs);
        if (raw) {
          currentLogs = JSON.parse(raw);
        }
      }
    } catch (redisErr) {
      console.warn('Redis read failed during Oura sync, using fallback logs:', redisErr);
      client = null;
    }

    // 3. Clean up: Keep all manual user logs (bench press, jump training, etc.)
    // Remove any housework entries and purge previous Oura imports to re-merge cleanly
    const cleanManualLogs = currentLogs.filter((l) => {
      const titleLower = (l.title || '').toLowerCase();
      const notesLower = (l.notes || '').toLowerCase();
      if (titleLower.includes('housework') || notesLower.includes('housework')) {
        return false;
      }
      if (l.id.startsWith('oura-')) {
        return false;
      }
      return true;
    });

    // 4. Merge ALL Oura workouts with manual logs!
    // Never filter out volleyball matches just because user did jump training or lifting on the same day!
    // Link Oura workouts to sessions already logged by hand (same day + same kind of workout)
    // instead of importing a duplicate. The manual log keeps its exercises and gains Oura's
    // measured start time, duration, calories and readiness. ouraWorkoutId prevents re-importing.
    const sameFamily = (a: string, b: string) =>
      a === b || (a.startsWith('Resistance') && b.startsWith('Resistance'));
    const linkedOuraIds = new Set<string>(
      cleanManualLogs.map((l) => l.ouraWorkoutId).filter((x): x is string => Boolean(x))
    );
    const finalOuraLogs: WorkoutLog[] = [];
    for (const w of ouraWorkouts) {
      const rawId = w.id.replace(/^oura-/, '');
      if (linkedOuraIds.has(rawId)) continue; // already merged into a manual log
      const manual = cleanManualLogs.find(
        (m) =>
          !m.ouraWorkoutId &&
          m.date === w.date &&
          m.modality !== 'Active Recovery' &&
          sameFamily(m.modality, w.modality)
      );
      if (manual) {
        manual.ouraWorkoutId = rawId;
        manual.startDatetime = w.startDatetime;
        manual.durationMinutes = w.durationMinutes;
        if (w.ouraReadinessScore !== undefined) manual.ouraReadinessScore = w.ouraReadinessScore;
        const ouraNote = (w.notes || '').replace('Imported from Oura Ring · ', 'Oura Ring: ');
        manual.notes = manual.notes ? manual.notes + ' | ' + ouraNote : ouraNote;
        linkedOuraIds.add(rawId);
        continue;
      }
      finalOuraLogs.push(w);
    }

    // Calculate how many workouts are ACTUALLY new to the client's current history
    const newlyAddedCount = finalOuraLogs.filter((w) => !clientExistingIds.has(w.id)).length;

    const mergedLogs = [...finalOuraLogs, ...cleanManualLogs];

    // Sort: Latest date first. Within the same day, latest time FIRST!
    mergedLogs.sort((a, b) => {
      if (a.date !== b.date) {
        return a.date > b.date ? -1 : 1;
      }
      const timeA = getWorkoutSortTime(a);
      const timeB = getWorkoutSortTime(b);
      if (timeA !== timeB) {
        return timeB - timeA; // Latest time on that day comes first!
      }
      return (b.id || '').localeCompare(a.id || '');
    });

    // 5. Save back to Redis
    if (client) {
      try {
        await client.set(REDIS_KEYS.logs, JSON.stringify(mergedLogs));
      } catch (redisWriteErr) {
        console.warn('Redis write failed during Oura sync:', redisWriteErr);
      }
    }

    return NextResponse.json({
      success: true,
      newCount: newlyAddedCount,
      totalOuraCount: ouraWorkouts.length,
      logs: mergedLogs,
    });
  } catch (error: any) {
    console.error('API POST /api/oura/sync error:', error);
    return NextResponse.json(
      { error: error.message || 'Failed to sync Oura workouts' },
      { status: 500 }
    );
  }
}
