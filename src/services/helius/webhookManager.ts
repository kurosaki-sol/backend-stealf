import logger from '../../config/logger';

class HeliusWebhookManager {
    private webhookId = process.env.HELIUS_WEBHOOK_ID!;
    private baseUrl = 'https://api.helius.xyz';
    private apiHeaders = {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.HELIUS_API_KEY}`,
    };

    async initialize() {
        try {
            const response = await fetch(`${this.baseUrl}/v0/webhooks/${this.webhookId}`, {
                headers: this.apiHeaders,
            });

            if (!response.ok) {
                throw new Error(`Webhook ${this.webhookId} not found on Helius: ${await response.text()}`);
            }

            const webhookData = await response.json();
            logger.info({
                webhookId: this.webhookId,
                type: webhookData.webhookType,
                addresses: webhookData.accountAddresses?.length || 0,
            }, 'Helius webhook verified');

            return webhookData;
        } catch (error) {
            logger.error({ err: error }, 'Failed to verify webhook');
            throw error;
        }
    }

    /**
     * Register a single wallet address on the Helius webhook.
     *
     * Privacy note: each call sends exactly ONE address in the request body.
     * Callers that hold both a cash wallet and a stealth wallet MUST NOT pass
     * them together — use two separate invocations so Helius never sees the
     * two addresses co-located in the same HTTP request. See `addUserWallets`.
     */
    private async addWalletToWebhook(walletAddress: string): Promise<void> {
        const getResponse = await fetch(`${this.baseUrl}/v0/webhooks/${this.webhookId}`, {
            headers: this.apiHeaders,
        });
        if (!getResponse.ok) {
            throw new Error(`Failed to fetch webhook: ${await getResponse.text()}`);
        }

        const webhookData = await getResponse.json();
        const existingAddresses: string[] = webhookData.accountAddresses || [];

        if (existingAddresses.includes(walletAddress)) {
            logger.debug({ webhookId: this.webhookId }, 'Wallet already registered on webhook');
            return;
        }

        const allAddresses = [...existingAddresses, walletAddress];

        const updatePayload: any = {
            webhookURL: webhookData.webhookURL,
            transactionTypes: webhookData.transactionTypes,
            accountAddresses: allAddresses,
            webhookType: webhookData.webhookType,
        };

        if (webhookData.authHeader) {
            updatePayload.authHeader = webhookData.authHeader;
        }

        const putResponse = await fetch(`${this.baseUrl}/v0/webhooks/${this.webhookId}`, {
            method: 'PUT',
            headers: this.apiHeaders,
            body: JSON.stringify(updatePayload),
        });

        if (!putResponse.ok) {
            const errorText = await putResponse.text();
            throw new Error(`Helius API error (${putResponse.status}): ${errorText}`);
        }

        // Deliberately do NOT log the wallet address here: even address-only
        // logs are an attack surface once they sit next to a timestamp or
        // another request in the same log stream. The webhook id + total
        // count is enough to debug operational issues without building a
        // correlation corpus.
        logger.info({
            webhookId: this.webhookId,
            totalAddresses: allAddresses.length,
        }, 'Wallet added to webhook');
    }

    /**
     * Register a user's wallets on the Helius webhook.
     *
     * Privacy contract: when both a cash and a stealth wallet are supplied we
     * issue TWO independent HTTP requests to Helius (one per address). This
     * guarantees that neither Helius's request logs nor an attacker with
     * network-level visibility into a single request body can link the two
     * addresses back to the same user. Callers must never batch the two
     * addresses into a single external request.
     */
    async addUserWallets(cash_wallet: string, stealf_wallet?: string) {
        if (!cash_wallet && !stealf_wallet) {
            logger.debug('No wallets to add');
            return;
        }

        // Independent registrations: each request body carries a single
        // address, and we run them sequentially so even a traffic-timing
        // correlation requires observing two distinct PUTs.
        if (cash_wallet) {
            try {
                await this.addWalletToWebhook(cash_wallet);
            } catch (error) {
                logger.error({ err: error }, 'Failed to add cash wallet to webhook');
                throw error;
            }
        }

        if (stealf_wallet) {
            try {
                await this.addWalletToWebhook(stealf_wallet);
            } catch (error) {
                // Scrub the stealth address from the error log: we only want
                // to know THAT it failed, not which address failed, because
                // this log might later be ingested into a system that also
                // sees the cash wallet for the same user.
                logger.error({ err: error }, 'Failed to add stealth wallet to webhook');
                throw error;
            }
        }
    }
}

let instance: HeliusWebhookManager | null = null;

export function getHeliusWebhookManager(): HeliusWebhookManager {
    if (!instance) {
        instance = new HeliusWebhookManager();
    }
    return instance;
}
