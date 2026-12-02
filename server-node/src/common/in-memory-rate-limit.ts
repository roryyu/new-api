export interface RateLimitReservation {
  complete(succeeded: boolean): void | Promise<void>;
}

interface MemoryBucket {
  timestamps: number[];
  reservations: number;
  lastActiveMs: number;
  idleMs: number;
}

export class InMemoryModelRequestRateLimiter {
  private readonly buckets = new Map<string, MemoryBucket>();

  constructor(private readonly now: () => number = Date.now) {}

  request(key: string, maxRequests: number, durationSeconds: number): boolean {
    const now = this.now();
    const bucket = this.touch(key, now, durationSeconds);
    this.removeExpired(bucket, now, durationSeconds);
    if (bucket.timestamps.length >= maxRequests) return false;
    bucket.timestamps.push(Math.floor(now / 1000));
    return true;
  }

  reserve(key: string, maxRequests: number, durationSeconds: number): RateLimitReservation | null {
    const now = this.now();
    const bucket = this.touch(key, now, durationSeconds);
    this.removeExpired(bucket, now, durationSeconds);
    if (bucket.timestamps.length + bucket.reservations >= maxRequests) return null;
    bucket.reservations += 1;
    let completed = false;
    return {
      complete: (succeeded: boolean): void => {
        if (completed) return;
        completed = true;
        const current = this.buckets.get(key);
        if (current === undefined) return;
        current.reservations -= 1;
        if (succeeded) {
          const completedAt = this.now();
          const target = this.touch(key, completedAt, durationSeconds);
          target.timestamps.push(Math.floor(completedAt / 1000));
        }
      },
    };
  }

  deleteExpired(): void {
    const now = this.now();
    for (const [key, bucket] of this.buckets) {
      if (bucket.reservations === 0 && now - bucket.lastActiveMs >= bucket.idleMs) {
        this.buckets.delete(key);
      }
    }
  }

  private touch(key: string, now: number, durationSeconds: number): MemoryBucket {
    const idleMs = Math.max(60_000, Math.min(Number.MAX_SAFE_INTEGER, durationSeconds * 1000));
    let bucket = this.buckets.get(key);
    if (bucket === undefined) {
      bucket = { timestamps: [], reservations: 0, lastActiveMs: now, idleMs };
      this.buckets.set(key, bucket);
      return bucket;
    }
    bucket.lastActiveMs = now;
    bucket.idleMs = Math.max(bucket.idleMs, idleMs);
    return bucket;
  }

  private removeExpired(bucket: MemoryBucket, now: number, durationSeconds: number): void {
    const seconds = Math.floor(now / 1000);
    let first = 0;
    while (first < bucket.timestamps.length && seconds - bucket.timestamps[first] >= durationSeconds) {
      first += 1;
    }
    if (first > 0) bucket.timestamps.splice(0, first);
  }
}
