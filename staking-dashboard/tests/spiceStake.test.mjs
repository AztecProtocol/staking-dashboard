// node --experimental-strip-types --test tests/spiceStake.test.mjs
import assert from "node:assert/strict"
import test from "node:test"
import { encodeAbiParameters, encodeEventTopics, encodeFunctionData, erc20Abi, parseAbiParameters } from "viem"
import { StakingRegistryAbi as abi } from "../src/contracts/abis/StakingRegistry.ts"
import { aztec, creditedAttester, checkDelivery, checkOriginal, fundingCalls, previousStake, shortfall, stakeKey } from "../src/components/Provider/spiceStake.ts"

const owner = "0x" + "11".repeat(20)
const registry = "0x" + "22".repeat(20)
const rollup = "0x" + "33".repeat(20)
const attester = "0x" + "44".repeat(20)
const split = "0x" + "55".repeat(20)
const hash = "0x" + "66".repeat(32)
const threshold = 200000n * 10n ** 18n
const approval = { to: aztec.address, value: 0n,
  data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [registry, threshold] }) }
const delegation = { to: registry, value: 0n,
  data: encodeFunctionData({ abi, functionName: "stake", args: [9n, 2n, owner, 100, owner, true] }) }
const stake = { owner, provider: 9n, version: 2n, rate: 100, threshold, rollup, approval, delegation }
const context = { chainId: 1, executorAddress: owner, beneficiary: owner, destinationToken: aztec.address }
const execution = { chainId: 1, executor: owner, inputToken: aztec.address, inputAmount: "1",
  recoveryKey: stakeKey(stake), calls: [approval, delegation] }
const transfer = {
  address: aztec.address,
  topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from: owner, to: registry } }),
  data: encodeAbiParameters(parseAbiParameters("uint256"), [threshold]),
}
const event = {
  address: registry,
  topics: encodeEventTopics({ abi, eventName: "StakedWithProvider", args: {
    providerIdentifier: 9n, rollupAddress: rollup, attester,
  } }),
  data: encodeAbiParameters(parseAbiParameters("address,address"), [split, owner]),
}
const receipt = { transactionHash: hash, status: "success", from: owner, to: registry, logs: [transfer, event] }
const position = { txHash: hash, providerId: 9, providerTakeRate: 100, stakedAmount: threshold.toString(),
  attesterAddress: attester, rollupAddress: rollup, splitContract: split, status: "SUCCESS",
  moveWithRollup: true, hasFailedDeposit: false }

test("one raw unit missing funds exactly one unit, but approves the full stake only if needed", () => {
  assert.equal(shortfall(threshold, threshold - 1n), 1n)
  assert.equal(shortfall(threshold, 0n), threshold)
  assert.deepEqual(fundingCalls(stake, 1n, context, threshold - 1n, threshold - 1n), [approval, delegation])
  assert.deepEqual(fundingCalls(stake, threshold, context, 0n, threshold), [delegation])
  assert.deepEqual(fundingCalls(stake, threshold, context, 0n, threshold + 1n), [delegation])
})

test("reject funded wallets, changed amounts, chains, assets, executors and recipients", () => {
  for (const balance of [threshold, threshold + 1n]) {
    assert.equal(shortfall(threshold, balance), 0n)
    assert.throws(() => fundingCalls(stake, 0n, context, balance, 0n))
    assert.throws(() => fundingCalls(stake, 1n, context, balance, 0n))
  }
  assert.throws(() => fundingCalls(stake, 2n, context, threshold - 1n, 0n))
  for (const change of [{ chainId: 10 }, { executorAddress: split }, { beneficiary: split }, { destinationToken: registry }])
    assert.throws(() => fundingCalls(stake, 1n, { ...context, ...change }, threshold - 1n, 0n))
})

test("recovery is independent of current balances and validates every original call", () => {
  assert.equal(stakeKey({ ...stake, balance: threshold, allowance: threshold }), stakeKey(stake))
  assert.notEqual(stakeKey({ ...stake, provider: 10n }), stakeKey(stake))
  assert.notEqual(stakeKey({ ...stake, owner: attester }), stakeKey(stake))
  checkOriginal(stake, execution)
  checkOriginal(stake, { ...execution, calls: [delegation] })
  for (const change of [{ executor: split }, { chainId: 10 }, { inputToken: split }, { inputAmount: "0" },
    { executionMode: "wallet-envelope" }, { inputAmount: String(threshold + 1n) }, { calls: [approval] },
    { calls: [{ ...approval, to: registry }, delegation] }, { calls: [{ ...delegation, value: "1" }] },
    { calls: [{ ...delegation, data: "0x" }] }, { recoveryKey: "unrelated" }])
    assert.throws(() => checkOriginal(stake, { ...execution, ...change }))
})

test("a transfer, an approval, or a mismatched registry event cannot finalize a stake", () => {
  assert.equal(creditedAttester(stake, hash, delegation.data, receipt, [position]).toLowerCase(), attester)
  for (const change of [{ from: split }, { to: split }, { status: "reverted" }, { transactionHash: "0x" },
    { logs: [transfer] }, { logs: [event] }, { logs: [transfer, event, event] },
    { logs: [transfer, { ...event, address: split }] },
    { logs: [{ ...transfer, data: encodeAbiParameters(parseAbiParameters("uint256"), [threshold - 1n]) }, event] }])
    assert.throws(() => creditedAttester(stake, hash, delegation.data, { ...receipt, ...change }, [position]))
  assert.throws(() => creditedAttester(stake, hash, approval.data, receipt, [position]))
})

test("queued, failed, unrelated or imprecise indexed positions are not active credit", () => {
  assert.throws(() => creditedAttester(stake, hash, delegation.data, receipt, []))
  for (const change of [{ txHash: "0x" }, { status: "PENDING" }, { status: "FAILED" }, { hasFailedDeposit: true },
    { stakedAmount: String(threshold - 1n) }, { providerId: 8 }, { providerTakeRate: 0 }, { moveWithRollup: false },
    { splitContract: owner }, { attesterAddress: owner }, { rollupAddress: owner }])
    assert.throws(() => creditedAttester(stake, hash, delegation.data, receipt, [{ ...position, ...change }]))
})


test("resuming requires original confirmed transfer from the funding wallet to the staking wallet", () => {
  const delivered = { ...receipt, logs: [transfer] }
  checkDelivery(registry, owner, threshold, hash, delivered)
  assert.throws(() => checkDelivery(owner, registry, threshold, hash, delivered))
  assert.throws(() => checkDelivery(registry, owner, threshold - 1n, hash, delivered))
  assert.throws(() => checkDelivery(registry, owner, threshold, hash, { ...delivered, status: "reverted" }))
  assert.throws(() => checkDelivery(registry, owner, threshold, hash, { ...delivered, logs: [] }))
})

test("a new review releases only the verified completion or exact unspent cancellation", () => {
  const key = stakeKey(stake)
  const done = { actionId: "old", createdAt: "2026-01-01", externalExecution: { ...execution, status: "complete",
    calls: [{ status: "confirmed", transactionHash: hash }] } }
  const pending = { actionId: "new", createdAt: "2026-01-02", externalExecution: { ...execution,
    calls: [{ status: "unsubmitted" }] } }
  assert.equal(previousStake([done], key, ""), done)
  assert.equal(previousStake([done], key, hash), undefined)
  assert.equal(previousStake([done, pending], key, hash), pending)
  assert.equal(previousStake([pending, done], key, hash, "unrelated"), pending)
  assert.equal(previousStake([pending, done], key, hash, pending.actionId), undefined)
  pending.externalExecution.calls[0].status = "submitted"
  assert.equal(previousStake([pending], key, hash, pending.actionId), pending)
})
