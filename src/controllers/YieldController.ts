import { Request, Response, NextFunction } from "express";
import { getMxeKey } from "../services/yield/anchorProvider";
import { withdraw } from "../services/yield/withdraw";
import { queryBalanceByHash } from "../services/yield/balance";
import { yieldWithdrawSchema } from "../utils/validations";
import { uuidToU128, getUserIdHash } from "../services/yield/constant";
import { JitoRateService } from "../services/pricing/jitoRate";
import logger from "../config/logger";

export class YieldController {
  static getMxePublicKey(_req: Request, res: Response, next: NextFunction) {
    try {
      const mxePublicKey = getMxeKey();
      return res.status(200).json({ mxePublicKey: Array.from(mxePublicKey) });
    } catch (error) {
      next(error);
    }
  }

  static async getBalance(req: Request, res: Response, next: NextFunction) {
    try {
      const userIdHashHex = req.params.userId as string;
      if (!userIdHashHex || !/^[0-9a-f]{64}$/.test(userIdHashHex)) {
        return res.status(400).json({ error: "Valid userIdHash (64 hex chars) is required" });
      }

      // Enforce ownership: derive the expected userIdHash from the authenticated
      // JWT subOrgId (organizationId) and compare. Without this check, any
      // authenticated user could query another user's encrypted yield balance.
      const authOrgId = req.user?.organizationId;
      if (!authOrgId) {
        return res.status(401).json({ error: "Authentication required" });
      }
      const expectedHashHex = getUserIdHash(uuidToU128(authOrgId)).toString("hex");
      if (userIdHashHex !== expectedHashHex) {
        logger.warn(
          {
            authOrgId: authOrgId.slice(0, 8),
            userIdHashPrefix: userIdHashHex.slice(0, 8),
          },
          "Yield balance request with mismatched userIdHash — rejected",
        );
        return res.status(403).json({ error: "userIdHash does not match authenticated user" });
      }

      const balance = await queryBalanceByHash(Buffer.from(userIdHashHex, "hex"));
      const { rate, apy } = await JitoRateService.getStats();

      const balanceJitosol = Number(balance) / 1e9;
      const balanceSol = balanceJitosol * rate;

      return res.status(200).json({
        balanceLamports: balance.toString(),
        balanceJitosol,
        balanceSol,
        rate,
        apy,
      });
    } catch (error: any) {
      if (error?.message?.includes("circuit breaker open")) {
        return res.status(503).json({ error: "MPC service temporarily unavailable" });
      }
      next(error);
    }
  }

  static async getStats(_req: Request, res: Response, next: NextFunction) {
    try {
      const stats = await JitoRateService.getStats();
      return res.status(200).json(stats);
    } catch (error) {
      next(error);
    }
  }

  static async withdraw(req: Request, res: Response, next: NextFunction) {
    try {
      const { userId, amount, wallet } = yieldWithdrawSchema.parse(req.body);

      // Enforce userId ownership: the body userId (Turnkey subOrgId) must match
      // the organizationId of the authenticated JWT. Without this check, any
      // authenticated user could drain another user's yield balance by sending
      // the victim's subOrgId.
      const authOrgId = req.user?.organizationId;
      if (!authOrgId || userId !== authOrgId) {
        logger.warn(
          {
            authOrgId: authOrgId?.slice(0, 8),
            bodyUserId: userId.slice(0, 8),
            wallet: wallet.slice(0, 8),
          },
          "Yield withdraw with mismatched userId — rejected",
        );
        return res.status(403).json({ error: "userId does not match authenticated user" });
      }

      // Note on destination wallet: cash_wallet is persisted in User, but
      // stealf_wallet is not stored server-side (see User model). We cannot
      // fully validate the destination, so we trust the authenticated client
      // for it — the ownership of the encrypted balance has already been
      // enforced above via the userId check.

      const result = await withdraw(uuidToU128(userId), amount, wallet);

      logger.info(
        { wallet: wallet.slice(0, 8), sol: result.estimatedSolOut },
        "Withdrawal completed",
      );

      return res.status(200).json(result);
    } catch (error: any) {
      if (error?.message?.includes("Withdraw: Insufficient balance")) {
        return res.status(400).json({ error: error.message });
      }
      if (error?.message?.includes("circuit breaker open")) {
        return res.status(503).json({ error: "MPC service temporarily unavailable" });
      }
      next(error);
    }
  }
}
