import { useEffect, useRef, useState } from "react"
import type { Hash, PublicClient } from "viem"
import type { CartTransaction } from "@/contexts/TransactionCartContext"
import { resolveOutcome, fromSendContext } from "@/utils/txOutcome"
import { applyTxOutcome } from "./applyTxOutcome"

const RECHECK_UNKNOWN_AFTER_MS = 60_000

/**
 * Resume tracking executing transactions (after a page refresh, or when an
 * executor stopped waiting because the receipt took too long).
 *
 * Each hash gets one waiter, and its outcome is written to every entry that
 * carries the hash (a Multicall3 chunk shares one hash). A timeout or an RPC
 * error never marks an entry failed: only the on-chain outcome does.
 */
export function useTransactionTracking(
  publicClient: PublicClient | undefined,
  transactions: CartTransaction[],
  setTransactions: React.Dispatch<React.SetStateAction<CartTransaction[]>>,
  currentExecutingId: string | null,
  setCurrentExecutingId: React.Dispatch<React.SetStateAction<string | null>>,
  isExecuting: boolean
) {
  const tracked = useRef(new Set<string>())
  const mounted = useRef(true)
  const [recheck, setRecheck] = useState(0)
  useEffect(() => {
    // Set on every mount: React StrictMode unmounts and mounts again in development.
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    // While an executor runs, it waits for its own transactions.
    if (!publicClient || isExecuting) return

    const hashes = new Set(
      transactions
        .filter(tx => tx.status === 'executing' && tx.txHash)
        .map(tx => tx.txHash!.toLowerCase())
    )

    for (const hash of hashes) {
      if (tracked.current.has(hash)) continue
      tracked.current.add(hash)

      void (async () => {
        // The send context (persisted with the hash) lets tracking recognise a
        // sped-up or replaced transaction even after a page reload.
        const ctx = transactions.find(t => t.txHash?.toLowerCase() === hash)?.sendContext
        const outcome = await resolveOutcome(publicClient, hash as Hash, {
          expected: ctx ? fromSendContext(ctx) : undefined,
          sentAt: ctx?.sentAt,
          isCancelled: () => !mounted.current,
        })
        // Always release the hash, so a later effect run can track it again.
        tracked.current.delete(hash)
        if (!mounted.current) return

        if (outcome.kind === 'unknown') {
          // Still not mined: keep the entries `executing` and check again later.
          setTimeout(() => { if (mounted.current) setRecheck(n => n + 1) }, RECHECK_UNKNOWN_AFTER_MS)
          return
        }
        applyTxOutcome(setTransactions, t => t.txHash?.toLowerCase() === hash, outcome)
        setCurrentExecutingId(id => (id && transactions.find(t => t.id === id)?.txHash?.toLowerCase() === hash ? null : id))
      })()
    }
  }, [publicClient, transactions, setTransactions, setCurrentExecutingId, isExecuting, recheck])

  // Kept for API stability; the current id is cleared through the setter above.
  void currentExecutingId
}
