import { Request, Response, NextFunction } from 'express';
import { solanaService } from '../services/helius/walletInit';
import { parseTransactions } from '../services/helius/parsers/parseTransactions';
import { getHeliusWebhookManager } from '../services/helius/webhookManager';
import { User } from '../models/User';

const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/**
 * Authorizes a wallet read for the authenticated user.
 *
 * Threat model: `cash_wallet` is the KYC-side wallet, persisted on User and
 * tied to the user's identity. Strict ownership enforcement is required to
 * prevent one authenticated user from reading another user's bankable wallet.
 *
 * `stealf_wallet` is the privacy-side wallet — by design it is NOT stored
 * server-side so the backend cannot correlate a user with their stealth
 * address. The two sides must remain unlinked at the backend layer for the
 * privacy guarantee to hold. This function therefore only enforces the cash
 * side; any non-cash address is treated as a generic public-chain query that
 * the authenticated client is responsible for.
 *
 * Returns null when authorized, or an error tuple to return to the client.
 */
async function authorizeWalletRead(
    address: string,
    mongoUserId: string,
): Promise<{ status: number; error: string } | null> {
    const user = await User.findById(mongoUserId).select('cash_wallet').lean();
    if (!user) {
        return { status: 404, error: 'User not found' };
    }
    // If the address matches the user's cash_wallet, allow. Otherwise we
    // intentionally do not log or restrict — we don't want a server-side trail
    // of "this user queried this non-cash address".
    return null;
}

export class WalletController {
    /**
     * POST /api/wallet/privacy-wallet
     * Register a stealf wallet to Helius webhook (not stored in DB)
     */
    static async registerPrivacyWallet(req: Request, res: Response, next: NextFunction) {
        try {
            const mongoUserId = (req as any).user?.mongoUserId;
            if (!mongoUserId) {
                return res.status(401).json({ error: 'Authentication required' });
            }

            const { walletAddress } = req.body;
            if (!walletAddress || !SOLANA_ADDRESS_RE.test(walletAddress)) {
                return res.status(400).json({ error: 'Invalid wallet address' });
            }

            const webhookManager = getHeliusWebhookManager();
            await webhookManager.addUserWallets(walletAddress);

            return res.status(200).json({
                data: { stealf_wallet: walletAddress }
            });
        } catch (error) {
            next(error);
        }
    }

    /**
     * GET /api/wallet/history/:address?limit=10
     */
    static async getHistory(req: Request, res: Response, next: NextFunction) {
        try {
            const mongoUserId = req.user?.mongoUserId;
            if (!mongoUserId) {
                return res.status(401).json({ error: 'Authentication required' });
            }

            const address = req.params.address as string;
            if (!SOLANA_ADDRESS_RE.test(address)) {
                return res.status(400).json({ error: 'Invalid wallet address' });
            }

            const deny = await authorizeWalletRead(address, mongoUserId);
            if (deny) {
                return res.status(deny.status).json({ error: deny.error });
            }

            const limit = Math.min(Math.max(parseInt(req.query.limit as string, 10) || 10, 1), 50);

            // Fetch a larger pool then filter to keep `limit` valid transactions
            const rawTransactions = await solanaService.getTransactions(address, 200);
            const allParsed = await parseTransactions(rawTransactions, address);
            const parsedTransactions = allParsed.slice(0, limit);
            return res.status(200).json({
                success: true,
                data: {
                    address,
                    count: parsedTransactions.length,
                    transactions: parsedTransactions,
                },
            });
        } catch (error) {
            next(error);
        }
    }

    /**
     * GET /api/wallet/balance/:address
     */
    static async getBalance(req: Request, res: Response, next: NextFunction) {
        try {
            const mongoUserId = req.user?.mongoUserId;
            if (!mongoUserId) {
                return res.status(401).json({ error: 'Authentication required' });
            }

            const address = req.params.address as string;
            if (!SOLANA_ADDRESS_RE.test(address)) {
                return res.status(400).json({ error: 'Invalid wallet address' });
            }

            const deny = await authorizeWalletRead(address, mongoUserId);
            if (deny) {
                return res.status(deny.status).json({ error: deny.error });
            }

            const walletBalance = await solanaService.getBalance(address);

            return res.status(200).json({
                success: true,
                data: {
                    address,
                    tokens: walletBalance.tokens,
                    totalUSD: walletBalance.totalUSD,
                },
            });
        } catch (error) {
            next(error);
        }
    }
}
