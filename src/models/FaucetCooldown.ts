import mongoose, { Document, Schema } from "mongoose";

/**
 * FaucetCooldown — atomic rate-limit lock per (userIdHash, walletType).
 * A unique index on (userIdHash, walletType) makes the insert in
 * FaucetController.claim fail with E11000 when another claim is still in its
 * cooldown window, preventing concurrent double-claims that would race past
 * the historical FaucetClaim check.
 *
 * Documents are automatically removed after FAUCET_COOLDOWN_HOURS via a TTL
 * index, so the next claim after the cooldown window succeeds without manual
 * cleanup. The separate FaucetClaim collection keeps a permanent audit trail.
 *
 * Privacy model: like FaucetClaim, this collection keys on a non-invertible
 * SHA-256 of the user's Turnkey subOrgId (`userIdHash`) rather than the
 * `mongoUserId`. Co-locating a `mongoUserId` with a `stealf` wallet address
 * would break the dual-wallet privacy guarantee.
 */
export interface IFaucetCooldown extends Document {
  userIdHash: string;
  walletType: "cash" | "stealf";
  expiresAt: Date;
  createdAt: Date;
}

const faucetCooldownSchema = new Schema<IFaucetCooldown>(
  {
    userIdHash: {
      type: String,
      required: true,
      // SHA-256 hex → 64 chars.
      match: /^[a-f0-9]{64}$/,
    },
    walletType: {
      type: String,
      enum: ["cash", "stealf"],
      required: true,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

// Enforces a single active cooldown per (userIdHash, walletType).
faucetCooldownSchema.index({ userIdHash: 1, walletType: 1 }, { unique: true });

// TTL — Mongo removes the doc ~60s after expiresAt is reached.
faucetCooldownSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const FaucetCooldown = mongoose.model<IFaucetCooldown>(
  "FaucetCooldown",
  faucetCooldownSchema
);
