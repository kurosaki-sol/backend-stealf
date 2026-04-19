import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { env } from "../../config/env";
import logger from "../../config/logger";

let faucetKeypair: Keypair | null = null;
let connection: Connection | null = null;

function getFaucetKeypair(): Keypair {
  if (faucetKeypair) return faucetKeypair;

  const raw = env.FAUCET_AUTHORITY_PRIVATE_KEY;
  try {
    const parsed = JSON.parse(raw);
    faucetKeypair = Keypair.fromSecretKey(new Uint8Array(parsed));
    return faucetKeypair;
  } catch (err) {
    throw new Error("FAUCET_AUTHORITY_PRIVATE_KEY must be a JSON array of bytes");
  }
}

function getConnection(): Connection {
  if (connection) return connection;
  const rpcUrl = env.FAUCET_RPC_URL || env.SOLANA_RPC_URL;
  connection = new Connection(rpcUrl, "confirmed");
  return connection;
}

export function getFaucetPublicKey(): string {
  return getFaucetKeypair().publicKey.toBase58();
}

export async function getFaucetBalanceLamports(): Promise<number> {
  const conn = getConnection();
  const pk = getFaucetKeypair().publicKey;
  return conn.getBalance(pk, "confirmed");
}

export async function sendFaucet(
  recipient: string,
  amountLamports: number
): Promise<string> {
  const conn = getConnection();
  const payer = getFaucetKeypair();

  let recipientPk: PublicKey;
  try {
    recipientPk = new PublicKey(recipient);
  } catch {
    throw new Error("Invalid recipient address");
  }

  const faucetBalance = await conn.getBalance(payer.publicKey, "confirmed");
  if (faucetBalance < amountLamports + 10_000) {
    logger.error(
      { faucetBalance, amountLamports },
      "Faucet balance too low"
    );
    throw new Error("Faucet is temporarily out of funds");
  }

  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: payer.publicKey,
      toPubkey: recipientPk,
      lamports: amountLamports,
    })
  );

  try {
    const signature = await sendAndConfirmTransaction(conn, tx, [payer], {
      commitment: "confirmed",
      skipPreflight: false,
    });
    logger.info(
      {
        recipient: recipient.slice(0, 8),
        amountLamports,
        sig: signature.slice(0, 12),
      },
      "Faucet transfer confirmed"
    );
    return signature;
  } catch (err: any) {
    logger.error(
      { err, recipient: recipient.slice(0, 8) },
      "Faucet transfer failed"
    );
    throw new Error("Faucet transfer failed on-chain");
  }
}
