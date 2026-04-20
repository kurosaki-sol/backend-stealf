import mongoose, { Document, Schema } from "mongoose";
import { env } from "../config/env";

/**
 * FaucetCooldown — atomic rate-limit lock per (userId, walletType).
 * A unique index on (userId, walletType) makes the insert in FaucetController.claim
 * fail with E11000 when another claim is still in its cooldown window, preventing
 * concurrent double-claims that would race past the historical FaucetClaim check.
 *
 * Documents are automatically removed after FAUCET_COOLDOWN_HOURS via a TTL index,
 * so the next claim after the cooldown window succeeds without manual cleanup.
 * The separate FaucetClaim collection keeps a permanent audit trail.
 */
export interface IFaucetCooldown extends Document {
  userId: mongoose.Types.ObjectId;
  walletType: "cash" | "stealf";
  expiresAt: Date;
  createdAt: Date;
}

const faucetCooldownSchema = new Schema<IFaucetCooldown>(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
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

// Enforces a single active cooldown per (userId, walletType).
faucetCooldownSchema.index({ userId: 1, walletType: 1 }, { unique: true });

// TTL — Mongo removes the doc ~60s after expiresAt is reached.
faucetCooldownSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const FaucetCooldown = mongoose.model<IFaucetCooldown>(
  "FaucetCooldown",
  faucetCooldownSchema
);
