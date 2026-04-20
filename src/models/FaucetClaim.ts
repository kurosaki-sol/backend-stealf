import mongoose, { Document, Schema } from "mongoose";

export interface IFaucetClaim extends Document {
  userId: mongoose.Types.ObjectId;
  wallet: string;
  walletType: "cash" | "stealf";
  amountLamports: number;
  signature: string;
  createdAt: Date;
}

const faucetClaimSchema = new Schema<IFaucetClaim>(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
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

// Compound index used by getLastClaim({ userId, walletType })
// walletType in the middle allows prefix (userId) and (userId, walletType) queries.
faucetClaimSchema.index({ userId: 1, walletType: 1, createdAt: -1 });

export const FaucetClaim = mongoose.model<IFaucetClaim>(
  "FaucetClaim",
  faucetClaimSchema
);
