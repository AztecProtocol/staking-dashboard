import type { PublicClient } from "viem"
import type { CartTransaction, TransactionStatus } from "@/contexts/TransactionCartContext"
import {
  findBroadcastTransaction,
  toSendContext,
  NOT_FOUND_MESSAGE,
  PENDING_CONFIRMATION_MESSAGE,
  REPLACED_MESSAGE,
  REVERTED_MESSAGE,
  type ExpectedCall,
  type TxOutcome,
} from "@/utils/txOutcome"

/** Messages of errors that executors throw after the outcome is already written. */
export const OUTCOME_MESSAGES = new Set([
  PENDING_CONFIRMATION_MESSAGE,
  REVERTED_MESSAGE,
  REPLACED_MESSAGE,
  NOT_FOUND_MESSAGE,
])

/**
 * Write a resolved on-chain outcome into the matching cart entries.
 * `unknown` changes nothing: the entry stays `executing` and is tracked further.
 */
export function applyTxOutcome(
  setTransactions: React.Dispatch<React.SetStateAction<CartTransaction[]>>,
  isTarget: (t: CartTransaction) => boolean,
  outcome: TxOutcome,
) {
  if (outcome.kind === "unknown") return
  setTransactions((prev) =>
    prev.map((t) => {
      if (!isTarget(t)) return t
      switch (outcome.kind) {
        case "success":
          return { ...t, status: "completed" as TransactionStatus, txHash: outcome.hash, error: undefined }
        case "reverted":
          return { ...t, status: "failed" as TransactionStatus, txHash: outcome.hash, error: REVERTED_MESSAGE }
        case "replaced":
          return { ...t, status: "failed" as TransactionStatus, error: REPLACED_MESSAGE }
        case "notFound":
          return { ...t, status: "failed" as TransactionStatus, error: NOT_FOUND_MESSAGE }
      }
    }),
  )
}

/** The error an executor throws to stop the cart after this outcome (null on success). */
export function outcomeError(outcome: TxOutcome): Error | null {
  switch (outcome.kind) {
    case "success":
      return null
    case "reverted":
      return new Error(REVERTED_MESSAGE)
    case "replaced":
      return new Error(REPLACED_MESSAGE)
    case "notFound":
      return new Error(NOT_FOUND_MESSAGE)
    case "unknown":
      return new Error(PENDING_CONFIRMATION_MESSAGE)
  }
}

/**
 * After a wallet error, keep checking whether the wallet broadcast the
 * transaction anyway (e.g. an expired WalletConnect request that was still
 * approved on the phone). If the same call shows up at the expected nonce, the
 * failed entries go back to `executing` with that hash, and
 * useTransactionTracking resolves their real outcome.
 */
export function watchForLateBroadcast(
  publicClient: PublicClient,
  setTransactions: React.Dispatch<React.SetStateAction<CartTransaction[]>>,
  entryIds: string[],
  expected: ExpectedCall & { nonce: number },
) {
  void (async () => {
    const hash = await findBroadcastTransaction(publicClient, expected)
    if (!hash) return
    const sendContext = toSendContext(expected, Date.now())
    setTransactions((prev) =>
      prev.map((t) =>
        entryIds.includes(t.id) && t.status === "failed"
          ? { ...t, status: "executing" as TransactionStatus, txHash: hash, sendContext, error: undefined }
          : t,
      ),
    )
  })()
}
