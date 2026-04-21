import { Connection, Keypair, Transaction } from "@solana/web3.js";
import { AnchorProvider, Program } from "@coral-xyz/anchor";
import { getMXEPublicKey, awaitComputationFinalization } from "@arcium-hq/client";
import { BN } from "@coral-xyz/anchor";
import { PROGRAM_ID, MPC_TIMEOUT_MS } from "./constant";
import logger from "../../config/logger";

// --- Singleton state ---

let provider: AnchorProvider | null = null;
let program: Program | null = null;
let mxePublicKey: Uint8Array | null = null;

// --- Provider ---

function getAuthority(): Keypair {
  const key = process.env.VAULT_AUTHORITY_PRIVATE_KEY;
  if (!key) throw new Error("VAULT_AUTHORITY_PRIVATE_KEY not configured");
  return Keypair.fromSecretKey(new Uint8Array(JSON.parse(key)));
}

export function getProvider(): AnchorProvider {
  if (provider) return provider;

  const rpcUrl = process.env.SOLANA_RPC_URL;
  if (!rpcUrl) throw new Error("SOLANA_RPC_URL not configured");

  const connection = new Connection(rpcUrl, "confirmed");
  const authority = getAuthority();

  provider = new AnchorProvider(
    connection,
    {
      publicKey: authority.publicKey,
      signTransaction: async (tx: Transaction) => {
        tx.partialSign(authority);
        return tx;
      },
      signAllTransactions: async (txs: Transaction[]) => {
        txs.forEach((tx) => tx.partialSign(authority));
        return txs;
      },
    } as any,
    { commitment: "confirmed" }
  );

  return provider;
}

// --- Program ---

export function getProgram(): Program {
  if (program) return program;

  let idl: any;
  try {
    idl = require("../../program/private_yield.json");
  } catch {
    throw new Error(
      "Missing IDL: src/program/private_yield.json not found. " +
      "Copy it from private_yield/target/idl/private_yield.json after building the programme."
    );
  }
  program = new Program(idl, getProvider());
  return program;
}

// --- MXE Public Key ---

export async function initMxeKey(): Promise<Uint8Array> {
  if (mxePublicKey) return mxePublicKey;

  const prov = getProvider();
  for (let i = 0; i < 10; i++) {
    try {
      const key = await getMXEPublicKey(prov, PROGRAM_ID);
      if (key) {
        mxePublicKey = key;
        logger.info("MXE public key fetched successfully");
        return key;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("Failed to fetch MXE public key after 10 attempts");
}

export function getMxeKey(): Uint8Array {
  if (!mxePublicKey) throw new Error("MXE key not initialized. Call initMxeKey() first.");
  return mxePublicKey;
}

// --- MPC Circuit Breaker (per-user) ---
//
// Previously the breaker was a single global counter — any 3 consecutive MPC
// failures anywhere in the system blocked ALL yield operations for 60s. A
// single user hitting a transient bug (slow Arcium finalization, bad account
// state, etc.) would take out deposits, withdrawals and balance queries for
// every other user.
//
// Now each user (identified by their userIdHash — the same non-invertible
// SHA-256 of the Turnkey subOrgId used throughout the yield module) gets
// their own breaker state. One user's repeated failures no longer leaks to
// others.
//
// The global `isMpcAvailable()` is kept for /health and /ready readiness
// probes — it now means "has MPC been successfully reachable at least once
// recently" rather than "is every user unblocked". See function comment.

interface BreakerState {
  failures: number;
  openedAt: number;
}

const BREAKER_THRESHOLD = 3;
const BREAKER_COOLDOWN_MS = 60_000;

const USER_BREAKERS: Map<string, BreakerState> = new Map();

// Global liveness signal: last time any user saw a successful MPC call.
// Used only by the health endpoint. Not involved in per-user gating.
let lastGlobalMpcSuccessAt = 0;

function getBreakerKey(userIdHash: Buffer): string {
  return userIdHash.toString("hex");
}

function getOrCreateBreaker(key: string): BreakerState {
  let s = USER_BREAKERS.get(key);
  if (!s) {
    s = { failures: 0, openedAt: 0 };
    USER_BREAKERS.set(key, s);
  }
  return s;
}

function circuitBreakerCheck(userIdHash: Buffer): void {
  const key = getBreakerKey(userIdHash);
  const s = USER_BREAKERS.get(key);
  if (!s) return; // never failed → allow

  if (s.failures >= BREAKER_THRESHOLD) {
    const elapsed = Date.now() - s.openedAt;
    if (elapsed < BREAKER_COOLDOWN_MS) {
      throw new Error("MPC circuit breaker open — service temporarily unavailable");
    }
    logger.info(
      { userHashPrefix: key.slice(0, 8) },
      "MPC circuit breaker half-open, allowing probe request",
    );
  }
}

function circuitBreakerSuccess(userIdHash: Buffer): void {
  const key = getBreakerKey(userIdHash);
  lastGlobalMpcSuccessAt = Date.now();
  const s = USER_BREAKERS.get(key);
  if (!s) return;
  if (s.failures > 0) {
    logger.info(
      { userHashPrefix: key.slice(0, 8), previousFailures: s.failures },
      "MPC circuit breaker closed",
    );
  }
  // Keep the entry but reset counters. A dormant user's entry is a few bytes;
  // wholesale eviction is unnecessary at the user counts we expect.
  s.failures = 0;
  s.openedAt = 0;
}

function circuitBreakerFailure(userIdHash: Buffer): void {
  const key = getBreakerKey(userIdHash);
  const s = getOrCreateBreaker(key);
  s.failures++;
  s.openedAt = Date.now();
  logger.warn(
    {
      userHashPrefix: key.slice(0, 8),
      failures: s.failures,
      threshold: BREAKER_THRESHOLD,
    },
    "MPC failure recorded",
  );
}

/**
 * Liveness signal for /health and /ready. Returns true if ANY MPC call has
 * succeeded within the last BREAKER_COOLDOWN_MS window (currently 60s).
 *
 * This is a coarse signal: it's true even when a specific user's breaker is
 * open, as long as other users are passing through. The intent is "is the
 * MPC provider reachable from this backend?" — not "is every user unblocked?".
 *
 * On a fresh server before the first MPC call, returns true (optimistic);
 * the health endpoint combines this with an mxeInitialized check which
 * guards against calling before initMxeKey() has returned.
 */
export function isMpcAvailable(): boolean {
  if (lastGlobalMpcSuccessAt === 0) return true;
  return Date.now() - lastGlobalMpcSuccessAt < BREAKER_COOLDOWN_MS;
}

// --- Finalization ---

export async function awaitFinalization(
  computationOffset: BN,
  userIdHash: Buffer,
): Promise<string> {
  circuitBreakerCheck(userIdHash);

  return new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => {
      circuitBreakerFailure(userIdHash);
      reject(new Error("MPC finalization timeout"));
    }, MPC_TIMEOUT_MS);

    awaitComputationFinalization(
      getProvider(),
      computationOffset,
      PROGRAM_ID,
      "confirmed"
    )
      .then((sig) => {
        clearTimeout(timeout);
        circuitBreakerSuccess(userIdHash);
        resolve(sig);
      })
      .catch((err) => {
        clearTimeout(timeout);
        circuitBreakerFailure(userIdHash);
        reject(err);
      });
  });
}
