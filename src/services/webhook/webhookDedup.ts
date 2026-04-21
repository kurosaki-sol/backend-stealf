import redisClient from '../../config/redis';
import logger from '../../config/logger';

/**
 * Redis-backed webhook deduplication.
 *
 * Why Redis and not an in-memory Set:
 * 1. Survives process restart. In-memory Sets were emptied on every deploy,
 *    letting Helius's retry storm (up to 3× with a 1s gap on non-2xx) or any
 *    captured-and-replayed request re-trigger the full handler.
 * 2. Shared across instances. If the backend ever scales horizontally, two
 *    pods each holding their own Set would both process the same webhook.
 * 3. Time-based eviction rather than arbitrary capacity bound. The old Sets
 *    evicted "the oldest 5k entries when the Set hit 10k", which has no
 *    relation to how long a replay window actually needs to be.
 *
 * Threat context: Helius's outgoing webhook auth is a verbatim-echo of the
 * shared secret configured at webhook creation (no HMAC, no timestamp, no
 * nonce — see `memory/helius-webhook-auth.md`). A captured valid POST can be
 * replayed indefinitely. Dedup by signature is the main mitigation.
 *
 * Design:
 * - `claimSignature(sig, ttlSec)` uses Redis `SET key value NX EX ttl` which
 *   is atomic: it sets the key only if it doesn't exist, and sets a TTL in
 *   the same round trip. Returns `true` the first time the signature is
 *   seen, `false` on any subsequent claim within the TTL window.
 * - On Redis error we **fail-closed**: treat the signature as already-seen
 *   and skip processing. Rationale: Helius will retry. Losing a webhook
 *   temporarily is safe (retry recovers it); double-processing is not
 *   (double deposit or ledger corruption).
 */

/**
 * Default TTL for webhook deduplication entries.
 *
 * 24 hours comfortably covers:
 * - Helius retry window (~10 seconds total)
 * - Solana finality delays
 * - Any human-operator-triggered replay during an incident
 *
 * Redis memory cost is bounded by `throughput × 24h`. At beta scale
 * (hundreds of webhooks/day) this is a rounding error.
 */
export const DEFAULT_DEDUP_TTL_SEC = 24 * 60 * 60;

/**
 * Attempts to claim a signature for processing. Returns `true` if this is the
 * first time the signature is seen within the TTL window, `false` otherwise
 * (including when Redis is unavailable — fail-closed).
 *
 * @param namespace - A short prefix to avoid collisions across independent
 *   webhook streams. Use `"helius"`, `"vault"`, etc.
 * @param signature - The on-chain transaction signature (Solana base58).
 * @param ttlSec - How long to remember this signature. Defaults to 24h.
 */
export async function claimSignature(
    namespace: string,
    signature: string,
    ttlSec: number = DEFAULT_DEDUP_TTL_SEC,
): Promise<boolean> {
    const key = `webhook:seen:${namespace}:${signature}`;

    try {
        // NX  = set only if key doesn't exist
        // EX  = expire in N seconds
        const result = await redisClient.set(key, '1', 'EX', ttlSec, 'NX');
        return result === 'OK';
    } catch (error) {
        logger.error(
            { err: error, namespace, signature: signature.slice(0, 12) },
            'Redis dedup claim failed — failing closed (skipping webhook)',
        );
        return false;
    }
}

/**
 * Testing / admin helper: manually release a signature from the dedup set.
 * Should NOT be called from request handlers.
 */
export async function releaseSignature(
    namespace: string,
    signature: string,
): Promise<void> {
    const key = `webhook:seen:${namespace}:${signature}`;
    try {
        await redisClient.del(key);
    } catch (error) {
        logger.error(
            { err: error, namespace, signature: signature.slice(0, 12) },
            'Redis dedup release failed',
        );
    }
}
