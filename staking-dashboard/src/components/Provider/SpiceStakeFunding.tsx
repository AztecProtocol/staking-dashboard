import { useCallback, useEffect, useRef, useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { getEmbeddedConnectedWallet, PrivyProvider, useCreateWallet, useLoginWithSiwe, usePrivy, useWallets } from "@privy-io/react-auth"
import { requireViemChain } from "@spicenet-io/spiceflow-core"
import {
  assetPositionId, relayerService, SpiceFlowProvider, useSpiceActionActivity, useSpiceSupply,
  type Asset, type BuildActionCallsContext,
} from "@spicenet-io/spiceflow-ui"
import { erc20Abi, formatEther, formatUnits, isAddressEqual, isHash, parseAbi, type Address, type PublicClient } from "viem"
import { useAccount, usePublicClient, useSignMessage } from "wagmi"
import { config } from "@/config"
import { contracts } from "@/contracts"
import { useTermsModal } from "@/contexts/TermsModalContext"
import { useTransactionCart } from "@/contexts/TransactionCartContext"
import { useApproveStakingRegistry } from "@/hooks/erc20/useApproveStakingRegistry"
import { useWalletStake } from "@/hooks/stakingRegistry/useWalletStake"
import { fetchStakingData } from "@/hooks/atp/useAggregatedStakingData"
import { SequencerStatus } from "@/hooks/rollup/sequencerStatus"
import type { ProviderDetail } from "@/hooks/providers/useProviderDetail"
import { formatBipsToPercentage } from "@/utils/formatNumber"
import { aztec, checkDelivery, checkOriginal, creditedAttester, fundingCalls, previousStake, shortfall, stakeKey, type Stake } from "./spiceStake"

const api = "https://tx-submission-api.spicenet.io"
const rpc: Record<number, string> = {
  1: config.rpcUrl,
  56: "https://bsc-dataseed.bnbchain.org",
  137: "https://polygon.drpc.org",
  143: "https://rpc.monad.xyz",
  4114: "https://rpc.mainnet.citrea.xyz",
  4663: "https://rpc.mainnet.chain.robinhood.com",
  8453: "https://mainnet.base.org",
  42161: "https://arb1.arbitrum.io/rpc",
  99901: "https://rpc.elysium.kinetiq.xyz",
}
const chains = Object.keys(rpc).map(Number)
const sources = chains.filter(id => id !== aztec.chainId)
const supportedChains = chains.map(id => ({ ...requireViemChain(id), rpcUrls: { default: { http: [rpc[id]] } } }))
const units = (amount: bigint, token: { decimals: number, symbol: string } = aztec) =>
  `${formatUnits(amount, token.decimals)} ${token.symbol}`
const same = (a?: string | null, b?: string | null) => !!a && a.toLowerCase() === b?.toLowerCase()
const primary = "btn-lime w-full py-3 text-sm disabled:opacity-50"
const secondary = "btn-glass w-full py-3 text-sm disabled:opacity-50"

interface Props {
  owner: Address
  provider: ProviderDetail
  onBack: () => void
}

async function readStake(client: PublicClient, owner: Address, provider: bigint) {
  const registry = contracts.stakingRegistry
  const rollup = contracts.rollup
  if (await client.getChainId() !== aztec.chainId) throw Error("Check the Ethereum network connection.")
  const blockNumber = await client.getBlockNumber({ cacheTime: 0 })
  const [asset, rollupRegistry, threshold, version, [, rate], slots, balance, allowance, code] = await Promise.all([
    client.readContract({ ...registry, functionName: "STAKING_ASSET", blockNumber }),
    client.readContract({ ...registry, functionName: "ROLLUP_REGISTRY", blockNumber }),
    client.readContract({ ...rollup, functionName: "getActivationThreshold", blockNumber }),
    client.readContract({ ...rollup, functionName: "getVersion", blockNumber }),
    client.readContract({ ...registry, functionName: "providerConfigurations", args: [provider], blockNumber }),
    client.readContract({ ...registry, functionName: "getProviderQueueLength", args: [provider], blockNumber }),
    client.readContract({ abi: erc20Abi, address: aztec.address, functionName: "balanceOf", args: [owner], blockNumber }),
    client.readContract({ abi: erc20Abi, address: aztec.address, functionName: "allowance", args: [owner, registry.address], blockNumber }),
    client.getCode({ address: owner, blockNumber }),
  ])
  const canonical = await client.readContract({
    address: rollupRegistry, abi: parseAbi(["function getCanonicalRollup() view returns (address)"]),
    functionName: "getCanonicalRollup", blockNumber,
  })
  if (!isAddressEqual(asset, aztec.address) || threshold <= 0n || !isAddressEqual(canonical, rollup.address))
    throw Error("The staking asset or rollup has changed. Reload the dashboard.")
  if (code && !/^0xef0100[0-9a-f]{40}$/i.test(code))
    throw Error("Use the regular delegation flow for contract wallets.")
  return { owner, provider, threshold, version, rate, rollup: rollup.address, slots, balance, allowance }
}

type Details = Awaited<ReturnType<typeof readStake>>

export default function SpiceStakeFunding(props: Props) {
  const { owner, provider, onBack } = props
  const client = usePublicClient({ chainId: aztec.chainId })
  const [verified, setVerified] = useState("")
  const details = useQuery({
    queryKey: ["stake-funding", owner, provider.id, verified],
    queryFn: () => readStake(client!, owner, BigInt(provider.id)),
    enabled: !!client, retry: 1, gcTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false,
  })
  const [busy, setBusy] = useState(false)
  const [complete, setComplete] = useState("")
  const queryClient = useQueryClient()

  function finish(hash: string) {
    setComplete(hash)
    void queryClient.invalidateQueries({ queryKey: ["staking-data", owner] })
    void queryClient.invalidateQueries({ queryKey: ["provider", provider.id] })
    void queryClient.invalidateQueries({ queryKey: ["readContract"] })
  }

  return (
    <div className="space-y-4 text-sm break-words">
      <h4 className="font-arizona-serif text-xl text-parchment">Delegate to {provider.name}</h4>
      {complete ? (
        <>
          <p role="status">Your validator is active. <a className="text-accent" href={`https://etherscan.io/tx/${complete}`}>View delegation</a></p>
          <button type="button" className={primary} onClick={() => {
            setVerified(complete)
            setComplete("")
            setBusy(false)
          }}>Review another stake</button>
        </>
      ) : details.isError ? (
        <p role="alert">{details.error.message}</p>
      ) : !details.data || !client ? <p role="status">Checking stake requirements…</p> : (
        <PrivyProvider appId="cmltzt02300i20cl8zqgzgho8" config={{
          supportedChains, loginMethods: ["wallet"], embeddedWallets: { ethereum: { createOnLogin: "all-users" } },
        }}>
          <FundingAccount verified={verified} details={details.data} client={client} setBusy={setBusy} finish={finish} />
        </PrivyProvider>
      )}
      <button type="button" disabled={busy && !complete} className={secondary} onClick={onBack}>Back to provider</button>
    </div>
  )
}

interface PaymentProps {
  verified: string
  details: Details
  client: PublicClient
  setBusy: (busy: boolean) => void
  finish: (hash: string) => void
}

function FundingAccount(props: PaymentProps) {
  const { details: { owner, threshold, balance, slots }, setBusy } = props
  const { ready, authenticated, user, logout } = usePrivy()
  const { wallets, ready: loaded } = useWallets()
  const { generateSiweMessage, loginWithSiwe } = useLoginWithSiwe()
  const { signMessageAsync } = useSignMessage()
  const { connector, chainId } = useAccount()
  const { createWallet } = useCreateWallet()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  const linked = user?.linkedAccounts.some(a => a.type === "wallet" && a.chainType === "ethereum" &&
    a.connectorType !== "embedded" && same(a.address, owner))
  const account = user?.linkedAccounts.find(a => a.type === "wallet" && a.chainType === "ethereum" && a.connectorType === "embedded")
  const embedded = getEmbeddedConnectedWallet(wallets)

  async function setup() {
    setPending(true)
    setBusy(true)
    setError("")
    try {
      if (authenticated && !linked) await logout()
      else if (authenticated) await createWallet()
      else {
        if (!connector || !chainId || !same((await connector.getAccounts())[0], owner)) throw Error("Reconnect your staking wallet.")
        const message = await generateSiweMessage({ address: owner, chainId: `eip155:${chainId}` })
        const signature = await signMessageAsync({ account: owner, message })
        await loginWithSiwe({ message, signature, connectorType: connector.type })
      }
    } catch (e) {
      setError(/cancel|reject|denied/i.test(String(e)) ? "Sign-in cancelled." : "Could not open your funding wallet. Check your connection and try again.")
    } finally {
      setPending(false)
      setBusy(false)
    }
  }

  if (!ready || (authenticated && !loaded)) return <p role="status">Checking your wallet…</p>
  if (authenticated && linked && account?.type === "wallet") {
    if (!embedded || !same(embedded.address, account.address) || same(embedded.address, owner))
      return <p role="status">Opening your Spice Flow wallet…</p>
    return (
      <SpiceFlowProvider network="mainnet" mode="7702" apiUrl={api} appName="Aztec staking"
        nativeChainId={aztec.chainId} supportedChainIds={chains} rpcOverrides={rpc}>
        <Payment {...props} key={embedded.address} embedded={embedded.address as Address} />
      </SpiceFlowProvider>
    )
  }
  return (
    <>
      <p>{slots > 0n && balance < threshold
        ? `Fund the remaining ${units(threshold - balance)} for one ${units(threshold)} stake.`
        : "Check an existing delegation."} Sign in with your connected wallet to use Spice Flow through Privy.</p>
      {error && <p role="alert">{error}</p>}
      <button type="button" className={primary} disabled={pending} onClick={setup}>
        {pending ? "Check your wallet…" : !authenticated ? "Sign in with wallet" : linked ? "Create funding wallet" : "Sign out of previous account"}
      </button>
    </>
  )
}

function Payment({ verified, details, client, finish, embedded, setBusy }: PaymentProps & { embedded: Address }) {
  const { owner, provider, threshold, version, rate, balance, allowance, slots } = details
  const approve = useApproveStakingRegistry(aztec.address)
  const delegate = useWalletStake()
  const { connector } = useAccount()
  const { transactions } = useTransactionCart()
  const { hasAcceptedTerms, requireTermsAcceptance } = useTermsModal()
  // Terms may stay open across quote refreshes. Acknowledge them separately
  // so only a fresh click on the visible review can send a payment.
  const reviewTerms = () => requireTermsAcceptance(() => undefined)
  const [stake] = useState<Stake>(() => ({
    ...details,
    approval: approve.buildRawTx(threshold),
    delegation: delegate.buildRawTx(provider, version, owner, rate, owner, true),
  }))
  const key = stakeKey(stake)
  const activity = useSpiceActionActivity(embedded)
  const latest = previousStake(activity.actions, key, verified)
  const release = useQuery({
    queryKey: ["stake-cancellation", embedded, latest?.actionId],
    enabled: !!latest && latest.intents.length === 1 &&
      latest.externalExecution?.calls.every(call => call.status === "unsubmitted"),
    queryFn: () => relayerService.getIntentRecoveryStatus(latest!.actionId, 0),
    refetchInterval: query => query.state.data === "unresolved" ? 5000 : false,
    retry: 1,
  })
  const cancelled = release.data === "cancelled" ? latest?.actionId : undefined
  const original = previousStake(activity.actions, key, verified, cancelled)
  const execution = original?.externalExecution
  const [source, setSource] = useState<Asset | null>(null)
  const [checking, setChecking] = useState(false)
  const [failure, setFailure] = useState("")
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const missing = shortfall(threshold, balance)
  const paymentAmount = formatUnits(execution ? BigInt(execution.inputAmount) : missing, aztec.decimals)
  const inCart = transactions.some(tx => tx.type === "wallet-delegation" &&
    tx.metadata?.providerId === Number(provider) && same(tx.metadata.walletAddress, owner) &&
    tx.status !== "completed" && tx.status !== "failed")

  async function verifyWallet() {
    const accounts = await connector?.getAccounts()
    if (!mounted.current || !same(accounts?.[0], owner)) throw Error("Reconnect the original staking wallet.")
  }

  async function verifyPosition(hash: string) {
    if (!isHash(hash)) throw Error("Waiting for the delegation transaction.")
    const [tx, receipt, data] = await Promise.all([
      client.getTransaction({ hash }), client.getTransactionReceipt({ hash }), fetchStakingData(owner),
    ])
    if (tx.hash !== hash || tx.value !== 0n || tx.chainId !== aztec.chainId)
      throw Error("Could not verify the Ethereum stake transaction.")
    const attester = creditedAttester(stake, hash, tx.input, receipt, data.erc20DelegationBreakdown)
    const view = await client.readContract({ ...contracts.rollup, functionName: "getAttesterView", args: [attester] })
    if (view.status !== SequencerStatus.VALIDATING || !isAddressEqual(view.config.withdrawer, owner) ||
      view.effectiveBalance < threshold) throw Error("The wallet's active validator balance is not yet verified.")
    await verifyWallet()
    finish(hash)
  }

  async function recheck(resuming: boolean) {
    const next = await readStake(client, owner, provider)
    if (inCart || next.slots < 1n || next.rate !== rate || next.threshold !== threshold || next.version !== version)
      throw Error("The provider, queue or staking terms changed. Review your delegation again.")
    if (!resuming && (next.balance !== balance || (next.allowance < threshold) !== (allowance < threshold)))
      throw Error("Your balance or allowance changed. Reopen funding for a new quote.")
    if (resuming && (next.balance < threshold || (next.allowance < threshold &&
      (execution?.calls.length === 1 || execution?.calls[0].status === "confirmed"))))
      throw Error("Check the original AZTEC delivery and registry allowance before continuing.")
    await verifyWallet()
  }

  const buildActionCalls = useCallback((amount: bigint, ctx: BuildActionCallsContext) =>
    fundingCalls(stake, amount, ctx, balance, allowance), [stake, balance, allowance])

  const flow = useSpiceSupply({
    selectedAsset: source && { asset: source, amount: paymentAmount },
    destinationToken: aztec, recipient: owner, sourceChains: sources, sourceWallet: "external", includeExternalWalletAssets: true,
    actionExecution: { wallet: "external", recoveryKey: key },
    amountDirection: "output", paymentAmount, maxSlippage: 0.01, buildActionCalls,
    async beforeSubmit(review) {
      if (!source || !review.selectedAsset || assetPositionId(review.selectedAsset.asset) !== assetPositionId(source) ||
        original || missing === 0n || review.operationKey !== flow.operationKey ||
        review.feeQuote !== flow.feeQuote || review.feeQuote?.destinationAmount !== missing ||
        !same(flow.assets.externalAddress, owner) || !same(flow.assets.embeddedWalletAddress, embedded))
        throw Error("Your wallet or quote changed. Review funding again.")
      const [history] = await Promise.all([relayerService.getWalletActions(embedded), recheck(false)])
      if (previousStake(history, key, verified, cancelled))
        throw Error("Check the original delegation before funding again.")
    },
    onSuccess: verifyPosition,
  })
  const { assets, fees, status } = flow
  const { preview, sourceSpendCap, externalGasReserve: reserve } = fees
  const busy = checking || status.isExecuting || status.finalizing
  useEffect(() => {
    setBusy(busy)
    return () => setBusy(false)
  }, [busy, setBusy])

  async function continueOriginal() {
    if (!original || busy) return
    setChecking(true)
    setFailure("")
    try {
      const accepted = await relayerService.getExternalExecution(original.actionId)
      checkOriginal(stake, accepted)
      const final = accepted.calls.at(-1)!
      if (final.status === "confirmed" && final.transactionHash) return await verifyPosition(final.transactionHash)
      if (status.actionId !== original.actionId || !status.canResumeExternalAction || !flow.canExecute ||
        accepted.calls.some(call => call.status === "conflict") || !same(assets.externalAddress, owner) || !same(assets.embeddedWalletAddress, embedded))
        throw Error("Wait for the original funding transaction to settle.")
      const delivery = original.intents[0]?.steps.filter(step => step.chainId === aztec.chainId).at(-1)
      const hash = delivery?.transactionHash
      if (original.intents.length !== 1 || delivery?.status !== "success" || !hash || !isHash(hash))
        throw Error("Waiting for the original Ethereum delivery.")
      checkDelivery(owner, embedded, BigInt(accepted.inputAmount), hash, await client.getTransactionReceipt({ hash }))
      await recheck(true)
      await flow.resumeExternalAction()
    } catch (e) {
      setFailure(e instanceof Error ? e.message : "Check the original transaction in your wallet.")
    } finally {
      setChecking(false)
    }
  }

  const terms = (
    <div className="space-y-1 border-y border-parchment/20 py-3">
      <p className="text-accent">One validator · {units(threshold)}</p>
      <p>Provider #{provider.toString()} · {formatBipsToPercentage(rate)}% fee</p>
      <p>Rollup {version.toString()} · Move with latest rollup</p>
      <p className="break-all">Withdrawal and rewards · {owner}</p>
      <p className="break-all">Registry · {stake.delegation.to}</p>
    </div>
  )
  if (status.finalizationError) return (
    <>
      {terms}
      <p role="status">{status.finalizationError}</p>
      <button type="button" disabled={busy} className={primary} onClick={flow.retryFinalization}>Check position again</button>
    </>
  )
  if (busy || original || status.pending || status.submissionStatus === "unknown" || status.canResumeExternalAction || status.step === "success") {
    const done = execution?.status === "complete"
    const stopped = execution?.status === "failed" || execution?.status === "unverified-envelope" ||
      original?.status === "error" || release.isError
    const finalHash = execution?.calls.at(-1)?.transactionHash
    return (
      <>
        {terms}
        {execution && <p>Original funding · {units(BigInt(execution.inputAmount))}</p>}
        {execution?.calls.map((call, index) => (
          <p key={index}>{index === execution.calls.length - 1 ? "Delegation" : "Registry approval"} · {call.status}</p>
        ))}
        {finalHash && isHash(finalHash) &&
          <a href={`https://etherscan.io/tx/${finalHash}`} className="text-accent">View delegation transaction</a>}
        <p role="status">{done ? "Verify your validator position." : stopped
          ? "Delegation interrupted. Check wallet activity and the original transaction before continuing."
          : status.statusMsg || "Checking the original delegation…"}</p>
        {(failure || status.error || activity.error) && <p role="alert">{failure || status.error || activity.error}</p>}
        {!busy && original && (done || status.canResumeExternalAction) &&
          <button type="button" className={primary}
            onClick={done || hasAcceptedTerms ? continueOriginal : reviewTerms}>
            {done ? "Check position" : hasAcceptedTerms ? "Continue original delegation" : "Review staking terms"}
          </button>}
      </>
    )
  }
  if (activity.error || status.recoveryError) return <p role="alert">{activity.error || status.recoveryError}</p>
  if (!activity.updatedAt) return <p role="status">Checking previous funding…</p>
  if (inCart) return <p role="alert">Review your existing wallet delegation in the cart first.</p>
  if (slots === 0n) return <p>No sequencer keys available.</p>
  if (!missing) return <p>Your wallet has enough AZTEC. Choose Delegate Stake to use your balance.</p>

  const choices = assets.selectable.filter(a => a._source === "wallet" && a.location === "external" &&
    same(a.owner, owner) && sources.includes(a.chainId) && !a.balanceStatus && !a.balanceError && a.balance > 0n)
  const selected = source && choices.find(a => assetPositionId(a) === assetPositionId(source))
  const error = fees.error || flow.quote.quoteError || flow.capability?.reason ||
    (flow.amount.isInsufficientBalance ? "Insufficient balance for funding and fees." : null)
  const ready = !error && selected && same(assets.externalAddress, owner) && same(assets.embeddedWalletAddress, embedded) && preview && fees.ready && fees.destinationAmount === missing &&
    sourceSpendCap !== undefined && sourceSpendCap > 0n && sourceSpendCap <= selected.balance
  const extra = reserve?.fundingSource
  return (
    <>
      {terms}
      {cancelled && <p role="status">Previous funding cancelled. Review a new quote before continuing.</p>}
      <p>Use {units(balance)} in your wallet and receive {units(missing)} on Ethereum.</p>
      <label className="block">Pay from your connected wallet
        <select className="mt-2 w-full bg-ink p-3 text-parchment" value={source ? assetPositionId(source) : ""}
          onChange={e => setSource(choices.find(a => assetPositionId(a) === e.target.value) ?? null)}>
          <option value="">Select a token and chain</option>
          {choices.map(a => <option key={assetPositionId(a)} value={assetPositionId(a)}>
            {units(a.balance, a)} · {requireViemChain(a.chainId).name}
          </option>)}
        </select>
      </label>
      {!choices.length && <p role="status">{assets.loading ? "Checking balances…" : assets.error || "No eligible balance on another chain."}</p>}
      {ready && (
        <div className="space-y-1">
          <p className="text-accent">Maximum spend · {units(sourceSpendCap, selected)}</p>
          <p>Network and bridge · {units(preview.gasFee + (preview.bridgeFee ?? 0n) - (reserve?.feeAmount ?? 0n), preview)}</p>
          <p>Spicenet fee · {units(preview.spicenetFee, preview)}</p>
          {reserve && reserve.nativeAmount > 0n && <p>Ethereum gas top-up · {formatEther(reserve.nativeAmount)} ETH
            {extra ? ` (extra ${units(extra.amount, extra.asset)} on ${requireViemChain(extra.asset.chainId).name})` :
              ` (${units(reserve.feeAmount, preview)} included)`}</p>}
          <p className="break-all">Spice Flow funding wallet · {embedded}</p>
          <p>Maximum slippage 1%. Wallet gas is separate. {allowance < threshold
            ? `Approve ${units(threshold)} for the registry, then sign the stake.`
            : "Sign the stake with your existing registry allowance."}</p>
        </div>
      )}
      {(status.error || (source && error)) && <p role="alert">{status.error || error}</p>}
      {source && !ready && !error && <p role="status">{selected ? "Checking quote and fees…" : "Check your funding balance."}</p>}
      <button type="button" className={primary} disabled={!ready || !flow.canExecute}
        onClick={hasAcceptedTerms ? () => void flow.submitPay() : reviewTerms}>
        {hasAcceptedTerms ? "Fund and stake with Spice Flow" : "Review staking terms"}
      </button>
    </>
  )
}
