import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { getStatsServer } from '@/lib/server/stats';

export async function GET(req: Request) {
  const startTime = performance.now();
  const tenantId = req.headers.get('x-tenant-id');
  if (!tenantId || tenantId === 'undefined') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!db) {
    return NextResponse.json({ error: 'Server error: database client unavailable' }, { status: 500 });
  }

  try {
    const stats = await getStatsServer(tenantId);
    const totalMs = Math.round((performance.now() - startTime) * 10) / 10;

    if (!stats) {
      return NextResponse.json(
        { error: 'Statistics are temporarily unavailable' },
        {
          status: 503,
          headers: {
            'Cache-Control': 'private, no-store',
            'Server-Timing': `stats;dur=${totalMs}`,
          },
        }
      );
    }

    return NextResponse.json(stats, {
      headers: {
        // Private per-tenant statistics must never be cached by shared proxies/CDNs
        'Cache-Control': 'private, no-store',
        'Server-Timing': `stats;dur=${totalMs}`,
      },
    });
  } catch (err) {
    console.error('Stats Error:', err);
    return NextResponse.json(
      { error: 'Failed to fetch stats' },
      {
        status: 500,
        headers: { 'Cache-Control': 'private, no-store' },
      }
    );
  }
}
