import { erc20Abi, isAddressEqual, parseEventLogs, zeroAddress, type Address, type Hash, type TransactionReceipt } from "viem"
import type { AcceptedActionStatus, BuildActionCallsContext } from "@spicenet-io/spiceflow-ui"
import type { RawTransaction } from "@/contexts/TransactionCartContext"
import type { fetchStakingData } from "@/hooks/atp/useAggregatedStakingData"
import { StakingRegistryAbi } from "../../contracts/abis/StakingRegistry.ts"

export const aztec = {
  address: "0xa27ec0006e59f245217ff08cd52a7e8b169e62d2",
  chainId: 1,
  symbol: "AZTEC",
  decimals: 18,
} as const

export interface Stake {
  owner: Address
  provider: bigint
  threshold: bigint
  version: bigint
  rollup: Address
  rate: number
  approval: RawTransaction
  delegation: RawTransaction
}

export function shortfall(threshold: bigint, balance: bigint) {
  return threshold > balance ? threshold - balance : 0n
}

// Delivery changes both the balance and (after approval) the allowance.
// Neither belongs in the identity of this single wallet delegation.
export function stakeKey(stake: Stake) {
  return `aztec:1:${stake.delegation.to}:${stake.owner}:${stake.provider}`.toLowerCase()
}

export function fundingCalls(stake: Stake, amount: bigint, context: BuildActionCallsContext, balance: bigint, allowance: bigint) {
  if (amount <= 0n || amount !== shortfall(stake.threshold, balance) ||
    context.chainId !== aztec.chainId || !isAddressEqual(context.destinationToken, aztec.address) ||
    !context.executorAddress || !isAddressEqual(context.executorAddress, stake.owner) ||
    !context.beneficiary || !isAddressEqual(context.beneficiary, stake.owner)) {
    throw Error("Review the AZTEC amount and connected wallet again.")
  }
  return allowance < stake.threshold ? [stake.approval, stake.delegation] : [stake.delegation]
}

type Execution = NonNullable<AcceptedActionStatus["externalExecution"]>

// Backend history includes cancelled requests and earlier successful delegations.
// Only release an explicitly verified stake or a confirmed unspent cancellation.
export function previousStake(actions: AcceptedActionStatus[], key: string, verified: string, cancelled?: string) {
  const latest = actions.filter(a => a.externalExecution?.recoveryKey === key)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0]
  const execution = latest?.externalExecution
  if (!execution) return
  if (verified && execution.status === "complete" && execution.calls.at(-1)?.transactionHash === verified) return
  if (cancelled && latest.actionId === cancelled && execution.calls.every(call => call.status === "unsubmitted")) return
  return latest
}

export function checkOriginal(stake: Stake, original: Execution) {
  const calls = original.calls.length === 2 ? [stake.approval, stake.delegation] : [stake.delegation]
  if (original.recoveryKey !== stakeKey(stake) || original.chainId !== aztec.chainId ||
    original.executor.toLowerCase() !== stake.owner.toLowerCase() ||
    original.inputToken.toLowerCase() !== aztec.address || BigInt(original.inputAmount) <= 0n ||
    BigInt(original.inputAmount) > stake.threshold || original.executionMode === "wallet-envelope" ||
    calls.length !== original.calls.length || calls.some((expected, index) => {
      const call = original.calls[index]
      return call.to.toLowerCase() !== expected.to.toLowerCase() ||
        call.data.toLowerCase() !== expected.data || BigInt(call.value) !== 0n
    })) {
    throw Error("The original delegation differs from these staking details. Check wallet activity before continuing.")
  }
}

/** Resume only after the original exact delivery, never from a wallet balance alone. */
export function checkDelivery(owner: Address, sender: Address, amount: bigint, hash: Hash, receipt: TransactionReceipt) {
  const delivered = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: receipt.logs })
    .filter(log => isAddressEqual(log.address, aztec.address) && isAddressEqual(log.args.from, sender) &&
      isAddressEqual(log.args.to, owner))
    .reduce((sum, log) => sum + log.args.value, 0n)
  if (receipt.status !== "success" || receipt.transactionHash !== hash || delivered !== amount || amount <= 0n)
    throw Error("The original AZTEC delivery to your wallet is not verified.")
}

type Position = Awaited<ReturnType<typeof fetchStakingData>>["erc20DelegationBreakdown"][number]

/** Match the signed call, registry event and wallet's exact indexed delegation. */
export function creditedAttester(stake: Stake, hash: Hash, input: Hash, receipt: TransactionReceipt, positions: Position[]) {
  const events = parseEventLogs({ abi: StakingRegistryAbi, eventName: "StakedWithProvider", logs: receipt.logs })
    .filter(event => isAddressEqual(event.address, stake.delegation.to))
  const event = events[0]?.args
  if (receipt.status !== "success" || receipt.transactionHash !== hash || input !== stake.delegation.data ||
    !isAddressEqual(receipt.from, stake.owner) || !receipt.to || !isAddressEqual(receipt.to, stake.delegation.to) ||
    events.length !== 1 || !isAddressEqual(event.stakerAddress, stake.owner) ||
    event.providerIdentifier !== stake.provider || !isAddressEqual(event.rollupAddress, stake.rollup) ||
    event.attester === zeroAddress || event.coinbaseSplitContractAddress === zeroAddress) {
    throw Error("Could not verify the registry delegation for this wallet.")
  }
  const transfers = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: receipt.logs })
    .filter(log => isAddressEqual(log.address, aztec.address) && isAddressEqual(log.args.from, stake.owner))
  if (transfers.length !== 1 || transfers[0].args.value !== stake.threshold ||
    !isAddressEqual(transfers[0].args.to, stake.delegation.to)) {
    throw Error("The AZTEC stake amount could not be verified.")
  }
  const position = positions.find(p => p.txHash.toLowerCase() === hash &&
    BigInt(p.providerId) === stake.provider && p.providerTakeRate === stake.rate &&
    p.stakedAmount === stake.threshold.toString() && p.moveWithRollup === true &&
    p.attesterAddress.toLowerCase() === event.attester.toLowerCase() &&
    p.rollupAddress.toLowerCase() === stake.rollup.toLowerCase() &&
    p.splitContract.toLowerCase() === event.coinbaseSplitContractAddress.toLowerCase())
  if (position?.hasFailedDeposit || position?.status === "FAILED") throw Error("The validator deposit failed. Check My Positions.")
  if (position?.status !== "SUCCESS" || position.hasFailedDeposit !== false) {
    throw Error("The delegation is not active yet. Check the position again after the queue clears.")
  }
  return event.attester
}
