/** USDC on Base — one of the two tokens the x402 facilitator settles payments in. */
export const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

/** USDC on Solana mainnet — the other one. */
export const USDC_SOLANA = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

/** Base mainnet, as the API names it in a 402 challenge (CAIP-2). */
export const BASE_NETWORK = "eip155:8453";

/** Solana mainnet, as the API names it in a 402 challenge (CAIP-2). */
export const SOLANA_NETWORK = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";

/**
 * This package's version, sent in the User-Agent so the API can tell which
 * client versions are still in use (and so when an old client behaviour can be
 * retired). Kept equal to package.json by a test.
 */
export const AGENT_SHARED_VERSION = "0.1.14";

/** The User-Agent every request carries, paid retries included. */
export const USER_AGENT = `houdiniswap-agent-shared/${AGENT_SHARED_VERSION}`;
