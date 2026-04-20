import { Request, Response, NextFunction } from "express";
import { User } from "../models/User";
import { FaucetClaim } from "../models/FaucetClaim";
import { FaucetCooldown } from "../models/FaucetCooldown";
import { faucetClaimSchema } from "../utils/validations";
import { env } from "../config/env";
import { sendFaucet } from "../services/faucet/faucetService";
import { getUserIdHash, uuidToU128 } from "../services/yield/constant";
import logger from "../config/logger";

const COOLDOWN_MS = () => env.FAUCET_COOLDOWN_HOURS * 60 * 60 * 1000;

type WalletType = "cash" | "stealf";

function buildWalletStatus(expiresAt: Date | null) {
  const nextAvailableAt =
    expiresAt && expiresAt.getTime() > Date.now() ? expiresAt : null;
  const canClaim = !nextAvailableAt;
  return {
    canClaim,
    // lastClaimAt is derived (expiresAt - cooldown) to avoid an extra query.
    lastClaimAt: expiresAt
      ? new Date(expiresAt.getTime() - COOLDOWN_MS()).toISOString()
      : null,
    nextAvailableAt: nextAvailableAt?.toISOString() ?? null,
  };
}

/**
 * Derive the non-invertible per-user key for faucet bookkeeping.
 * Returns a 64-char lowercase hex string (SHA-256 of the Turnkey subOrgId u128).
 *
 * Keyed on the Turnkey subOrgId rather than `mongoUserId` so the faucet
 * collections cannot correlate a user identity with their stealth address —
 * see FaucetClaim / FaucetCooldown model comments and PR_FAUCET_PRIVACY.md.
 */
function deriveUserIdHash(organizationId: string): string {
  return getUserIdHash(uuidToU128(organizationId)).toString("hex");
}

export class FaucetController {
  /**
   * GET /api/faucet/status
   * Returns cooldown state for the authenticated user, per walletType.
   */
  static async getStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const organizationId = req.user?.organizationId;
      if (!organizationId) {
        return res.status(401).json({ error: "Authentication required" });
      }
      const userIdHash = deriveUserIdHash(organizationId);

      const [cashLock, stealfLock] = await Promise.all([
        FaucetCooldown.findOne({ userIdHash, walletType: "cash" }).lean(),
        FaucetCooldown.findOne({ userIdHash, walletType: "stealf" }).lean(),
      ]);

      return res.status(200).json({
        amountLamports: env.FAUCET_AMOUNT_LAMPORTS,
        cooldownHours: env.FAUCET_COOLDOWN_HOURS,
        wallets: {
          cash: buildWalletStatus(cashLock?.expiresAt ?? null),
          stealf: buildWalletStatus(stealfLock?.expiresAt ?? null),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/faucet/claim
   * Atomically claims FAUCET_AMOUNT_LAMPORTS to the requested wallet.
   *
   * Concurrency model: a FaucetCooldown doc (unique on userIdHash+walletType)
   * is inserted BEFORE the on-chain transfer. If a cooldown is already active,
   * the insert fails with E11000 and we return 429. If the transfer fails
   * afterwards we delete the cooldown so the user can retry immediately.
   *
   * Wallet ownership:
   *   - cash:   we enforce wallet === user.cash_wallet (stored in DB). Looking
   *             up the User by mongoUserId here is fine because cash_wallet
   *             is already persisted on the User model.
   *   - stealf: user.stealf_wallet is not persisted backend-side (see User
   *             model), so the recipient is trusted from the authenticated
   *             client. We do NOT read the User at all on the stealth path to
   *             avoid co-locating mongoUserId with the stealth address at
   *             runtime. The cooldown still caps the blast radius at
   *             FAUCET_AMOUNT_LAMPORTS / FAUCET_COOLDOWN_HOURS / user.
   */
  static async claim(req: Request, res: Response, next: NextFunction) {
    try {
      const organizationId = req.user?.organizationId;
      const mongoUserId = req.user?.mongoUserId;
      if (!organizationId || !mongoUserId) {
        return res.status(401).json({ error: "Authentication required" });
      }
      const userIdHash = deriveUserIdHash(organizationId);
      const userIdHashPrefix = userIdHash.slice(0, 8);

      const parsed = faucetClaimSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: "Invalid request body",
          details: parsed.error.flatten(),
        });
      }
      const { wallet, walletType } = parsed.data;

      // Cash-side ownership check only. Deliberately skipped for stealth side
      // so the backend never joins mongoUserId with a stealf wallet in memory.
      if (walletType === "cash") {
        const user = await User.findById(mongoUserId).lean();
        if (!user) {
          return res.status(404).json({ error: "User not found" });
        }
        if (wallet !== user.cash_wallet) {
          logger.warn(
            { mongoUserId, wallet: wallet.slice(0, 8) },
            "Faucet claim with mismatched cash_wallet"
          );
          return res
            .status(403)
            .json({ error: "Wallet does not belong to user" });
        }
      }

      // Atomic cooldown lock — E11000 means an active cooldown already exists.
      const expiresAt = new Date(Date.now() + COOLDOWN_MS());
      let cooldownDoc;
      try {
        cooldownDoc = await FaucetCooldown.create({
          userIdHash,
          walletType,
          expiresAt,
        });
      } catch (err: any) {
        if (err?.code === 11000) {
          const existing = await FaucetCooldown.findOne({
            userIdHash,
            walletType,
          }).lean();
          return res.status(429).json({
            error: "Faucet cooldown active",
            walletType,
            nextAvailableAt:
              existing?.expiresAt.toISOString() ?? expiresAt.toISOString(),
            cooldownHours: env.FAUCET_COOLDOWN_HOURS,
          });
        }
        throw err;
      }

      // Release the lock if the on-chain transfer throws.
      const amountLamports = env.FAUCET_AMOUNT_LAMPORTS;
      let signature: string;
      try {
        signature = await sendFaucet(wallet, amountLamports);
      } catch (err) {
        await FaucetCooldown.deleteOne({ _id: cooldownDoc._id }).catch(
          (delErr) =>
            logger.error(
              { err: delErr, cooldownId: cooldownDoc._id },
              "Failed to release faucet cooldown after transfer error"
            )
        );
        throw err;
      }

      await FaucetClaim.create({
        userIdHash,
        wallet,
        walletType,
        amountLamports,
        signature,
      });

      // Intentionally no mongoUserId in log context on the stealth path:
      // co-locating mongoUserId with a stealf wallet would break the privacy
      // threat model even in log aggregation. userIdHash prefix is fine
      // because it is non-invertible.
      logger.info(
        {
          userIdHashPrefix,
          wallet: wallet.slice(0, 8),
          walletType,
          sig: signature.slice(0, 12),
        },
        "Faucet claim successful"
      );

      return res.status(200).json({
        signature,
        amountLamports,
        walletType,
        nextAvailableAt: expiresAt.toISOString(),
      });
    } catch (error: any) {
      if (error?.message === "Faucet is temporarily out of funds") {
        return res.status(503).json({ error: error.message });
      }
      if (error?.message === "Faucet transfer failed on-chain") {
        return res.status(502).json({ error: error.message });
      }
      if (error?.message === "Invalid recipient address") {
        return res.status(400).json({ error: error.message });
      }
      next(error);
    }
  }
}
