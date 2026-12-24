/** Extract the trailing valid IP token from x-forwarded-for, or 'unknown'. */
export function clientKeyFromRequest(request) {
  const hop = String(request?.headers?.get('x-forwarded-for') || '')
    .split(',')
    .map(part => part.trim())
    .filter(Boolean)
    .at(-1) || '';
  return /^[0-9A-Za-z.:]{1,64}$/.test(hop) ? hop : 'unknown';
}

/** Per-process burst protection. Durable daily quotas remain the cross-instance cap. */
export class RequestRateLimiter {
  constructor({ clock = () => performance.now(), maxAccounts = 10000 } = {}) {
    this.clock = clock;
    this.maxAccounts = maxAccounts;
    this.accounts = new Map();
  }

  consume(account, limit) {
    if (!Number.isFinite(limit) || limit < 1) return { allowed: false, retryAfterSeconds: 60 };
    const now = this.clock();
    // A full bucket can be discarded without granting extra requests.
    for (const [key, value] of this.accounts) {
      if (now - value.updated >= 60000) this.accounts.delete(key);
    }
    let bucket = this.accounts.get(account);
    if (!bucket) {
      if (this.accounts.size >= this.maxAccounts) {
        const oldest = this.accounts.keys().next().value;
        if (oldest !== undefined) this.accounts.delete(oldest);
      }
      bucket = { tokens: limit, updated: now, limit };
      this.accounts.set(account, bucket);
    } else {
      // Refresh recency in Map insertion order so eviction drops the least-recently-used key.
      this.accounts.delete(account);
      this.accounts.set(account, bucket);
    }
    bucket.tokens = Math.min(limit, bucket.tokens + Math.max(0, now - bucket.updated) * bucket.limit / 60000);
    bucket.updated = now;
    bucket.limit = limit;
    if (bucket.tokens < 1) {
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((1 - bucket.tokens) * 60 / limit)) };
    }
    bucket.tokens -= 1;
    return { allowed: true };
  }
}

export const chatRateLimiter = new RequestRateLimiter();
export const authRateLimiter = new RequestRateLimiter();
