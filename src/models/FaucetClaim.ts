import mongoose, { Document, Schema } from "mongoose";

/**
 * FaucetClaim — permanent audit trail of every successful faucet transfer.
 *
 * Privacy model: this collection intentionally does NOT store a back-reference
 * to the User (no `userId: ObjectId`). Co-locating a `mongoUserId` with a
 * `stealf` wallet address would let any read of this collection correlate a
 * user identity to their stealth address, breaking the dual-wallet privacy
 * guarantee (see `PR_FAUCET_PRIVACY.md`, threat model).
 *
 * Instead we persist `userIdHash` — a non-invertible SHA-256 of the user's
 * Turnkey subOrgId (see `getUserIdHash` in `services/yield/constant.ts`). The
 * hash is sufficient for per-user cooldown lookups but cannot be reversed to
 * a `mongoUserId` by inspecting the DB alone.
 */
export interface IFaucetClaim extends Document {
  userIdHash: string;
  wallet: string;
  walletType: "cash" | "stealf";
  amountLamports: number;
  signature: string;
  createdAt: Date;
}

const faucetClaimSchema = new Schema<IFaucetClaim>(
  {
    userIdHash: {
      type: String,
      required: true,
      // SHA-256 hex → 64 chars.
      match: /^[a-f0-9]{64}$/,
    },
    wallet: {
      type: String,
      required: true,
    },
    walletType: {
      type: String,
      enum: ["cash", "stealf"],
      required: true,
    },
    amountLamports: {
      type: Number,
      required: true,
    },
    signature: {
      type: String,
      required: true,
      unique: true,
    },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

// Compound index for per-user historical lookups by walletType.
// walletType in the middle allows prefix (userIdHash) and (userIdHash, walletType) queries.
faucetClaimSchema.index({ userIdHash: 1, walletType: 1, createdAt: -1 });

export const FaucetClaim = mongoose.model<IFaucetClaim>(
  "FaucetClaim",
  faucetClaimSchema
);
