import type { Address, Hash, Hex, PublicClient, Transaction } from "viem"

export const REVERTED_MESSAGE = "Transaction reverted on-chain"
export const REPLACED_MESSAGE =
  "The transaction was replaced or cancelled in the wallet, so this action did not run"
export const NOT_FOUND_MESSAGE =
  "Transaction not found on-chain. Check your wallet activity or the block explorer before you try again"
export const PENDING_CONFIRMATION_MESSAGE =
  "Transaction sent but not confirmed yet. The cart keeps checking it — do not send it again."

/** How long an executor waits before it hands a transaction to the tracker. */
export const EXECUTOR_MAX_WAIT_MS = 3 * 60_000
/** A hash that is never seen on-chain for this long after the send ends as `notFound`. */
export const NOT_FOUND_AFTER_MS = 15 * 60_000

/**
 * Final on-chain outcome of a sent transaction.
 * - `success` / `reverted`: from the mined receipt. `hash` can differ from the
 *   hash that was sent when the wallet sped the transaction up.
 * - `replaced`: the transaction's nonce was used by a different call (wallet
 *   "cancel" or replacement). The queued action did not run.
 * - `notFound`: the hash was never seen on-chain for `NOT_FOUND_AFTER_MS` after
 *   the send (dropped, or a wallet that returned a non-transaction hash).
 * - `unknown`: still pending when the wait ended. Not a failure.
 */
export type TxOutcome =
  | { kind: "success"; hash: Hash }
  | { kind: "reverted"; hash: Hash }
  | { kind: "replaced"; hash: Hash }
  | { kind: "notFound" }
  | { kind: "unknown" }

/** The call that was queued; used to recognise a sped-up replacement. */
export interface ExpectedCall {
  from: Address
  to: Address
  data?: Hex
  value?: bigint
  /** The sender's nonce, if read before the wallet request (it can be stale). */
  nonce?: number
  /** A block at or before the send, to bound nonce searches. */
  fromBlock?: bigint
}

/** JSON-safe form of an `ExpectedCall` plus the send time, stored on cart entries. */
export interface SendContext {
  from: string
  to: string
  data?: string
  valueWei: string
  nonce?: number
  fromBlock?: string
  sentAt: number
}

export function toSendContext(expected: ExpectedCall, sentAt: number): SendContext {
  return {
    from: expected.from,
    to: expected.to,
    data: expected.data,
    valueWei: (expected.value ?? 0n).toString(),
    nonce: expected.nonce,
    fromBlock: expected.fromBlock?.toString(),
    sentAt,
  }
}

export function fromSendContext(ctx: SendContext): ExpectedCall {
  return {
    from: ctx.from as Address,
    to: ctx.to as Address,
    data: ctx.data as Hex | undefined,
    value: BigInt(ctx.valueWei),
    nonce: ctx.nonce,
    fromBlock: ctx.fromBlock !== undefined ? BigInt(ctx.fromBlock) : undefined,
  }
}

interface ResolveOptions {
  expected?: ExpectedCall
  /** When the transaction was sent (ms epoch); `notFound` is measured from here. */
  sentAt?: number
  maxWaitMs?: number
  pollMs?: number
  isCancelled?: () => boolean
}

/**
 * Poll until the transaction (or the transaction that used its nonce) is mined.
 *
 * Unlike viem's `waitForTransactionReceipt`, this never reports a replacement
 * as the original: a wallet "cancel" (0-value self-send at the same nonce) is
 * `replaced`, and a speed-up is followed to its new hash only when it carries
 * the same call. Timeouts and RPC errors are retried, never reported as a
 * failure.
 */
export async function resolveOutcome(
  publicClient: PublicClient,
  hash: Hash,
  { expected, sentAt, maxWaitMs = 10 * 60_000, pollMs = 4_000, isCancelled = () => false }: ResolveOptions = {},
): Promise<TxOutcome> {
  const started = Date.now()
  const sendTime = sentAt ?? started
  const deadline = started + maxWaitMs
  let sent: Transaction | null = null

  while (!isCancelled()) {
    try {
      const receipt = await getReceipt(publicClient, hash)
      if (receipt) return { kind: receipt.status === "success" ? "success" : "reverted", hash }

      sent ??= await publicClient.getTransaction({ hash }).catch(() => null)
      const from = sent?.from ?? expected?.from
      const nonce = sent?.nonce ?? expected?.nonce

      if (from && nonce !== undefined) {
        const mined = await publicClient.getTransactionCount({ address: from, blockTag: "latest" })
        if (mined > nonce) {
          // The nonce is used. Re-check our hash first (it can be the one that was mined).
          const again = await getReceipt(publicClient, hash)
          if (again) return { kind: again.status === "success" ? "success" : "reverted", hash }
          const other = await findTransactionByNonce(publicClient, from, nonce, expected?.fromBlock)
          if (other && other.hash !== hash) {
            const call = sent ?? expected
            if (call && sameCall(other, call)) {
              // Same call at the same nonce: the wallet sped it up. Follow it.
              const r = await getReceipt(publicClient, other.hash)
              if (r) return { kind: r.status === "success" ? "success" : "reverted", hash: other.hash }
            } else if (sent) {
              // Only when the nonce comes from the transaction itself: a nonce read
              // before the send can be stale and point at an older transaction.
              return { kind: "replaced", hash: other.hash }
            }
          }
        }
      }

      if (!sent && Date.now() - sendTime > NOT_FOUND_AFTER_MS) return { kind: "notFound" }
    } catch {
      // transient RPC error: poll again
    }
    if (Date.now() >= deadline) break
    await sleep(pollMs)
  }
  return { kind: "unknown" }
}

/**
 * Find a transaction that the wallet broadcast even though the wallet request
 * returned an error (e.g. an expired WalletConnect request that the user still
 * approved). Returns its hash only when the transaction at the expected nonce
 * carries the same call (target, calldata and value); returns `null` when the
 * nonce was used by another call or nothing appears before `maxWaitMs`.
 */
export async function findBroadcastTransaction(
  publicClient: PublicClient,
  expected: ExpectedCall & { nonce: number },
  { maxWaitMs = 15 * 60_000, pollMs = 6_000, isCancelled = () => false }: { maxWaitMs?: number; pollMs?: number; isCancelled?: () => boolean } = {},
): Promise<Hash | null> {
  const deadline = Date.now() + maxWaitMs
  while (Date.now() < deadline && !isCancelled()) {
    try {
      const mined = await publicClient.getTransactionCount({ address: expected.from, blockTag: "latest" })
      if (mined > expected.nonce) {
        const tx = await findTransactionByNonce(publicClient, expected.from, expected.nonce, expected.fromBlock)
        if (tx) return sameCall(tx, expected) ? tx.hash : null
      }
    } catch {
      // transient RPC error: try again on the next poll
    }
    await sleep(pollMs)
  }
  return null
}

const NONCE_SEARCH_MAX_DEPTH = 7_200n // about one day of blocks

/**
 * Locate the mined transaction of `from` with `nonce`. Searches back from the
 * chain head with growing steps (the nonce is almost always used in the last
 * few blocks, so only recent state is read — non-archive RPCs keep about 128
 * blocks), then binary-searches the first block whose nonce count passes
 * `nonce`, and reads only that block.
 */
async function findTransactionByNonce(
  publicClient: PublicClient,
  from: Address,
  nonce: number,
  fromBlock?: bigint,
): Promise<Transaction | null> {
  const latest = await publicClient.getBlockNumber()
  const floor = fromBlock ?? (latest > NONCE_SEARCH_MAX_DEPTH ? latest - NONCE_SEARCH_MAX_DEPTH : 0n)
  const countAt = (blockNumber: bigint) => publicClient.getTransactionCount({ address: from, blockNumber })
  if ((await countAt(latest)) <= nonce) return null

  // Invariant: count(hi) > nonce. Gallop back until count(lo) <= nonce.
  let hi = latest
  let step = 1n
  let lo = hi - step < floor ? floor : hi - step
  while ((await countAt(lo)) > nonce) {
    if (lo === floor) return null // used before the search range
    hi = lo
    step *= 2n
    lo = hi - step < floor ? floor : hi - step
  }
  // Now count(lo) <= nonce < count(hi): binary search the first block that passes.
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n
    if ((await countAt(mid)) > nonce) hi = mid
    else lo = mid
  }
  const block = await publicClient.getBlock({ blockNumber: hi, includeTransactions: true })
  return (
    block.transactions.find(
      (tx) => tx.from.toLowerCase() === from.toLowerCase() && tx.nonce === nonce,
    ) ?? null
  )
}

function sameCall(
  tx: Pick<Transaction, "to" | "input" | "value">,
  call: { to?: Address | null; data?: Hex; input?: Hex; value?: bigint },
) {
  const callData = ("input" in call && call.input) || call.data || "0x"
  return (
    (tx.to ?? "").toLowerCase() === (call.to ?? "").toLowerCase() &&
    (tx.input ?? "0x").toLowerCase() === callData.toLowerCase() &&
    (tx.value ?? 0n) === (call.value ?? 0n)
  )
}

async function getReceipt(publicClient: PublicClient, hash: Hash) {
  try {
    return await publicClient.getTransactionReceipt({ hash })
  } catch {
    return null // not mined yet, or a transient RPC error
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
