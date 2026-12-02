"use client";

import { createPublicClient, encodePacked, erc20Abi, http, maxUint256, parseErc6492Signature, type Address, type Hash, type Hex, type PublicClient } from "viem";
import { base as baseChain, celo as celoChain } from "viem/chains";
import { readyWallet, walletProvider } from "@/lib/auth-client";
import { appChain, appNetwork, appRpc, celoRpcUrls, celoTransport, walletNetwork } from "@/lib/network";
import type { PreparedCall, SignPayload } from "@/lib/intent";
import { readPasskeys } from "@/lib/passkey-vault";
import { estimationSkipped, passkeyPaysWith, usdcCanPayFee, userOpCost } from "@/lib/passkey-fee";
import { celoFeeTx, celoFeeCurrencies, celoGasSkimCall, celoSkimTransferGas, pickCeloFee, pickCeloFeeCovering, tokenAmountForCeloGas, withSkimGas } from "@/lib/celo-fee";
import { batchId, batchOutcome, batchUnsupported, walletSendCallsParam } from "@/lib/wallet-batch";
import { isCreateVaultOnly, vaultAlreadyExists } from "@/lib/vault-create";
import { explainRevert } from "@/lib/revert-reason";
import { CELO_TOP_WEI } from "@/lib/good-fv";

const network = appNetwork();
const chain = appChain();
const rpc = appRpc();
const bundlerUrl = process.env.NEXT_PUBLIC_BUNDLER_URL || `https://public.pimlico.io/v2/${chain.id}/rpc`;
const circlePaymaster = (network === "sepolia" ? "0x31BE08D380A21fc740883c0BC434FcFc88740b58" : "0x6C973eBe80dCD8660841D4356bf15c32460271C9") as Address;
const circleUsdc = (network === "sepolia" ? "0x036CbD53842c5426634e7929541eC2318f3dCF7e" : "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913") as Address;
const permitAmount = 10_000_000n;
const permitAbi = [
  ...erc20Abi,
  { type: "function", name: "nonces", stateMutability: "view", inputs: [{ name: "owner", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "version", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
] as const;

const client = createPublicClient({ chain, transport: http(rpc) });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Submits an already-prepared userOp — skips the second gas estimation sendTransaction would run. */
async function submitPrepared(
  smart: {
    sendUserOperation: (args: never) => Promise<Hash>;
    waitForUserOperationReceipt: (args: { hash: Hash; timeout?: number }) => Promise<{
      success: boolean;
      receipt: { transactionHash: Hash | null };
    }>;
  },
  prepared: unknown,
): Promise<Hash> {
  const userOpHash = (await smart.sendUserOperation(prepared as never)) as Hash;
  const receipt = await smart.waitForUserOperationReceipt({ hash: userOpHash, timeout: 120_000 });
  if (!receipt.success) throw new Error("The network did not accept this transaction.");
  const hash = receipt.receipt.transactionHash;
  if (!hash) throw new Error("The transaction was accepted, but it has not been mined yet.");
  return hash;
}

async function waitForBatch(provider: Awaited<ReturnType<typeof walletProvider>>, id: string): Promise<Hash> {
  const started = Date.now();
  while (Date.now() - started < 120_000) {
    const outcome = batchOutcome(await provider.request({ method: "wallet_getCallsStatus", params: [id] }));
    if (outcome.error) throw new Error(outcome.error);
    if (outcome.hash) return outcome.hash;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  throw new Error("The wallet accepted the transaction, but it has not confirmed yet. Refresh in a moment.");
}

type ReceiptReader = {
  waitForTransactionReceipt: (args: { hash: Hash; timeout?: number }) => Promise<{ status: string; blockNumber: bigint }>;
  getTransaction: (args: { hash: Hash }) => Promise<{ to: Address | null; input: Hex; from: Address; value: bigint }>;
  call: (args: { to: Address; data: Hex; account: Address; value: bigint; blockNumber: bigint }) => Promise<unknown>;
};

async function wait(hash: Hash, reader: ReceiptReader = client) {
  const receipt = await reader.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (receipt.status === "success") return;
  try {
    const tx = await reader.getTransaction({ hash });
    if (tx.to) {
      await reader.call({ to: tx.to, data: tx.input, account: tx.from, value: tx.value, blockNumber: receipt.blockNumber });
    }
  } catch (error) {
    throw new Error(explainRevert(error));
  }
  throw new Error("The transaction reverted.");
}

function settlement(chainId?: number) {
  if (chainId === 42220 && chain.id !== 42220) {
    const urls = celoRpcUrls();
    return {
      id: 42220,
      reader: createPublicClient({ chain: celoChain, transport: celoTransport() }),
      params: {
        chainId: "0xa4ec",
        chainName: "Celo",
        nativeCurrency: { name: "CELO", symbol: "CELO", decimals: 18 },
        rpcUrls: urls,
        blockExplorerUrls: ["https://celoscan.io"],
      },
    };
  }
  if (chainId === 8453 && chain.id !== 8453) {
    const rpcUrl = process.env.NEXT_PUBLIC_BASE_RPC_URL || "https://mainnet.base.org";
    return {
      id: 8453,
      reader: createPublicClient({ chain: baseChain, transport: http(rpcUrl) }),
      params: {
        chainId: "0x2105",
        chainName: "Base",
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
        rpcUrls: [rpcUrl],
        blockExplorerUrls: ["https://basescan.org"],
      },
    };
  }
  return { id: chain.id, reader: client, params: walletNetwork() };
}

function destinationChain(id: number) {
  if (id === 42220) return celoChain;
  if (id === 8453) return baseChain;
  return chain;
}

function bundlerFor(id: number) {
  if (id === 42220) return `${window.location.origin}/api/bundler/celo`;
  if (id === chain.id && (chain.id === 8453 || chain.id === 84532)) return `${window.location.origin}/api/bundler/base`;
  if (id === chain.id) return bundlerUrl;
  return `https://public.pimlico.io/v2/${id}/rpc`;
}

async function hexGasPrice(reader: Pick<PublicClient, "request">) {
  try {
    const hex = await reader.request({ method: "eth_gasPrice" });
    return BigInt(hex as string);
  } catch {
    /* Fall through to the raw Celo endpoints. */
  }
  for (const url of celoRpcUrls()) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_gasPrice", params: [] }),
      });
      const json = (await response.json()) as { result?: string };
      if (json.result) return BigInt(json.result);
    } catch {
      /* try the next endpoint */
    }
  }
  throw new Error("Celo gas price was not available.");
}

function txValue(value: string | undefined): Hex | undefined {
  if (!value || value === "0") return undefined;
  return `0x${BigInt(value).toString(16)}`;
}

async function onChain(
  provider: Awaited<ReturnType<typeof walletProvider>>,
  target: { chainId: string; chainName: string; nativeCurrency: { name: string; symbol: string; decimals: number }; rpcUrls: string[]; blockExplorerUrls: string[] },
) {
  const current = await provider.request({ method: "eth_chainId" });
  if (typeof current === "string" && current.toLowerCase() === target.chainId.toLowerCase()) return;
  try {
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: target.chainId }] });
  } catch (error) {
    const code = typeof error === "object" && error && "code" in error ? Number(error.code) : 0;
    if (code !== 4902) throw error;
    await provider.request({ method: "wallet_addEthereumChain", params: [target] });
  }
}

async function sendWallet(calls: PreparedCall[], from: Address, where: ReturnType<typeof settlement>, onHash?: (hash: Hash) => void) {
  const provider = await readyWallet(from);
  await onChain(provider, where.params);
  const listed = provider.accounts?.[0];
  const accounts = listed ? null : ((await provider.request({ method: "eth_accounts" })) as string[] | undefined);
  const found = listed || accounts?.[0] || "";
  if (!found || found.toLowerCase() !== from.toLowerCase()) {
    throw new Error("Reconnect the wallet for this account.");
  }
  let celoBalance = where.id === 42220 ? await where.reader.getBalance({ address: from }) : 0n;
  if (where.id === 42220 && celoBalance < CELO_TOP_WEI) {
    try {
      const top = import("@/lib/actions").then(({ topVerifiedCelo }) => topVerifiedCelo(from)).catch(() => "error");
      await Promise.race([top, sleep(4000)]);
      celoBalance = await where.reader.getBalance({ address: from });
    } catch {
      /* Faucet is optional. */
    }
  }
  const fee = where.id === 42220 && celoBalance === 0n ? await pickCeloFee(where.reader, from) : null;
  const feeFields = celoFeeTx(fee?.feeCurrency);
  if (calls.length > 1 && !fee) {
    let id: string | null = null;
    try {
      id = batchId(
        await provider.request({
          method: "wallet_sendCalls",
          params: [walletSendCallsParam(from, where.id, calls)],
        }),
      );
    } catch (error) {
      if (!batchUnsupported(error)) throw error;
    }
    if (id) {
      const hash = await waitForBatch(provider, id);
      onHash?.(hash);
      return hash;
    }
  }
  let last: Hash | undefined;
  for (let index = 0; index < calls.length; index += 1) {
    const call = calls[index];
    const value = txValue(call.value);
    const hash = (await provider.request({
      method: "eth_sendTransaction",
      params: [{ from, to: call.to, data: call.data, ...(value ? { value } : {}), ...feeFields }],
    })) as Hash;
    last = hash;
    if (index === calls.length - 1) onHash?.(hash);
    await wait(hash, where.reader);
  }
  return last;
}

function signFailDetail(error: unknown) {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      shortMessage: "shortMessage" in error ? String((error as { shortMessage?: unknown }).shortMessage ?? "") : "",
      details: "details" in error ? String((error as { details?: unknown }).details ?? "") : "",
      cause: error.cause instanceof Error ? error.cause.message : error.cause ? String(error.cause) : "",
      stack: error.stack,
    };
  }
  return { message: String(error) };
}

function logSignFail(step: string, error: unknown, extra?: Record<string, unknown>) {
  console.error(`[passkey-sign] ${step}`, { ...extra, error: signFailDetail(error) });
}

async function sendPasskey(calls: PreparedCall[], from: Address, where: ReturnType<typeof settlement>, onHash?: (hash: Hash) => void) {
  try {
    return await sendPasskeyInner(calls, from, where, onHash);
  } catch (error) {
    logSignFail("sendPasskey", error, { from, chainId: where.id, calls: calls.length });
    throw error;
  }
}

type KernelAccount = Awaited<ReturnType<(typeof import("permissionless/accounts"))["toKernelSmartAccount"]>>;

/** One kernel account per (chain, address, passkey) per session — setup does RPC the prompt should not wait for twice. */
let kernelMemo: { key: string; account: KernelAccount } | null = null;

async function sendPasskeyInner(calls: PreparedCall[], from: Address, where: ReturnType<typeof settlement>, onHash?: (hash: Hash) => void) {
  const saved = (await readPasskeys()).find((item) => item.address.toLowerCase() === from.toLowerCase());
  if (!saved) throw new Error("This browser does not have the passkey for this account. Sign in again on this device.");
  const [{ createPublicClient: createClient, http: transport }, accountAbstraction, { toKernelSmartAccount }, { createSmartAccountClient }, { getUserOperationGasPrice }, { createPimlicoClient }] =
    await Promise.all([
      import("viem"),
      import("viem/account-abstraction"),
      import("permissionless/accounts"),
      import("permissionless"),
      import("permissionless/actions/pimlico"),
      import("permissionless/clients/pimlico"),
    ]);
  const viemChain = destinationChain(where.id);
  const rpcUrl = where.id === chain.id ? rpc : where.params.rpcUrls[0];
  const bundler = bundlerFor(where.id);
  const publicClient = createClient({
    chain: viemChain,
    transport: where.id === 42220 ? celoTransport() : transport(rpcUrl),
  });
  const memoKey = `${where.id}:${from.toLowerCase()}:${saved.id}`;
  let account: KernelAccount;
  if (kernelMemo?.key === memoKey) {
    account = kernelMemo.account;
  } else {
    const owner = accountAbstraction.toWebAuthnAccount({
      credential: { id: saved.id, publicKey: saved.publicKey },
      rpId: window.location.hostname,
    });
    account = await toKernelSmartAccount({
      client: publicClient,
      owners: [owner],
      version: "0.3.1",
      entryPoint: { address: accountAbstraction.entryPoint07Address, version: "0.7" },
    });
    if (account.address.toLowerCase() !== from.toLowerCase()) {
      throw new Error("This passkey does not match the signed-in account.");
    }
    kernelMemo = { key: memoKey, account };
  }
  const pimlico = createClient({ chain: viemChain, transport: transport(bundler) });
  const batched = calls.map((call) => ({
    to: call.to,
    data: call.data,
    value: BigInt(call.value || "0"),
  }));
  const userOperation = {
    estimateFeesPerGas: async () => (await getUserOperationGasPrice(pimlico)).fast,
  };
  const smart = createSmartAccountClient({
    account,
    chain: viemChain,
    bundlerTransport: transport(bundler),
    client: publicClient,
    userOperation,
  });
  const [firstEthBalance, usdcBalance] = await Promise.all([
    publicClient.getBalance({ address: account.address }),
    where.id === 42220
      ? Promise.resolve(0n)
      : publicClient.readContract({ address: circleUsdc, abi: erc20Abi, functionName: "balanceOf", args: [account.address] }),
  ]);
  let ethBalance = firstEthBalance;
  if (where.id === 42220) {
    if (ethBalance < CELO_TOP_WEI) {
      try {
        const top = import("@/lib/actions").then(({ topCeloIfNeeded }) => topCeloIfNeeded()).catch(() => "error");
        await Promise.race([top, sleep(4000)]);
        ethBalance = await publicClient.getBalance({ address: account.address });
      } catch (error) {
        console.warn("[passkey-sign] celo faucet skipped", signFailDetail(error));
        // The faucet is optional. The passkey can still pay with CELO or a dollar token.
      }
    }
    if (ethBalance > 0n) {
      try {
        const prepared = await smart.prepareUserOperation({ calls: batched });
        const celoCost = userOpCost(prepared);
        if (celoCost > 0n && ethBalance >= celoCost) {
          const hash = await submitPrepared(smart, prepared);
          onHash?.(hash);
          return hash;
        }
        console.warn("[passkey-sign] celo native path skipped", {
          from: account.address,
          ethBalance: ethBalance.toString(),
          celoCost: celoCost.toString(),
        });
      } catch (error) {
        if (!estimationSkipped(error)) {
          logSignFail("celo native prepare/send", error, { from: account.address, ethBalance: ethBalance.toString() });
          throw error;
        }
        console.warn("[passkey-sign] celo native estimation skipped", signFailDetail(error));
      }
    }
    const pimlicoPaymaster = createPimlicoClient({
      chain: viemChain,
      transport: transport(bundler),
      entryPoint: { address: accountAbstraction.entryPoint07Address, version: "0.7" },
    });
    const sponsored = createSmartAccountClient({
      account,
      chain: viemChain,
      bundlerTransport: transport(bundler),
      client: publicClient,
      paymaster: pimlicoPaymaster,
      userOperation: {
        estimateFeesPerGas: async () => (await pimlicoPaymaster.getUserOperationGasPrice()).fast,
      },
    });
    let quoted;
    try {
      quoted = await sponsored.prepareUserOperation({ calls: batched });
    } catch (error) {
      logSignFail("celo sponsored prepareUserOperation", error, {
        from: account.address,
        ethBalance: ethBalance.toString(),
        callTos: batched.map((call) => call.to),
      });
      throw error;
    }
    const dueWei = withSkimGas(userOpCost(quoted), quoted.maxFeePerGas ?? 0n);
    const [nativePrice, amounts] = await Promise.all([
      hexGasPrice(where.reader),
      Promise.all(
        celoFeeCurrencies.map((row) =>
          where.reader.readContract({ address: row.token, abi: erc20Abi, functionName: "balanceOf", args: [account.address] }).catch(() => 0n),
        ),
      ),
    ]);
    const needed = celoFeeCurrencies.map((row) =>
      tokenAmountForCeloGas({ costWei: dueWei, nativePrice, tokenPrice: nativePrice, decimals: row.decimals }),
    );
    const feeSnapshot = celoFeeCurrencies.map((row, index) => ({
      label: row.label,
      have: (amounts[index] ?? 0n).toString(),
      need: (needed[index] ?? 0n).toString(),
      ok: (amounts[index] ?? 0n) >= (needed[index] ?? 0n) && (needed[index] ?? 0n) > 0n,
    }));
    const pick = pickCeloFeeCovering(amounts, needed);
    const due = pick ? needed[celoFeeCurrencies.findIndex((row) => row.label === pick.label)] ?? 0n : 0n;
    if (!pick || due === 0n) {
      console.error("[passkey-sign] celo fee tokens short", {
        from: account.address,
        ethBalance: ethBalance.toString(),
        dueWei: dueWei.toString(),
        nativePrice: nativePrice.toString(),
        fees: feeSnapshot,
      });
      throw new Error("This passkey needs CELO, or USDT, USDC, or USDm at this address for the Celo network fee.");
    }
    console.info("[passkey-sign] celo fee pick", {
      from: account.address,
      pick: pick.label,
      due: due.toString(),
      ethBalance: ethBalance.toString(),
      fees: feeSnapshot,
    });
    try {
      const skim = celoGasSkimCall(pick.token, due);
      const callData = await account.encodeCalls([
        { to: skim.to, data: skim.data, value: skim.value },
        ...batched,
      ]);
      const hash = await submitPrepared(sponsored, {
        ...quoted,
        callData,
        callGasLimit: (quoted.callGasLimit ?? 0n) + celoSkimTransferGas,
      });
      onHash?.(hash);
      return hash;
    } catch (error) {
      logSignFail("celo sponsored sendTransaction", error, {
        from: account.address,
        pick: pick.label,
        due: due.toString(),
        fees: feeSnapshot,
        callTos: batched.map((call) => call.to),
      });
      throw error;
    }
  }
  let ethCost: bigint | null = null;
  if (!usdcCanPayFee(usdcBalance) && ethBalance > 0n) {
    try {
      ethCost = userOpCost(await smart.prepareUserOperation({ calls: batched }));
    } catch (error) {
      if (!estimationSkipped(error)) throw error;
    }
  }
  if (passkeyPaysWith({ ethBalance, ethCost, usdcBalance }) === "eth") {
    const hash = await smart.sendTransaction({ calls: batched });
    onHash?.(hash);
    await wait(hash, where.reader);
    return hash;
  }
  let signed: { paymaster: Address; paymasterData: Hex; paymasterVerificationGasLimit: bigint; paymasterPostOpGasLimit: bigint } | null = null;
  const paymaster = {
    getPaymasterStubData: async () => ({ ...(await circlePermit()), isFinal: true as const }),
    getPaymasterData: async () => circlePermit(),
  };
  async function circlePermit() {
    if (signed) return signed;
    const [name, version, nonce] = await Promise.all([
      publicClient.readContract({ address: circleUsdc, abi: permitAbi, functionName: "name" }),
      publicClient.readContract({ address: circleUsdc, abi: permitAbi, functionName: "version" }),
      publicClient.readContract({ address: circleUsdc, abi: permitAbi, functionName: "nonces", args: [account.address] }),
    ]);
    const permit = {
      domain: { name, version, chainId: chain.id, verifyingContract: circleUsdc },
      types: {
        Permit: [
          { name: "owner", type: "address" },
          { name: "spender", type: "address" },
          { name: "value", type: "uint256" },
          { name: "nonce", type: "uint256" },
          { name: "deadline", type: "uint256" },
        ],
      },
      primaryType: "Permit",
      message: { owner: account.address, spender: circlePaymaster, value: permitAmount, nonce, deadline: maxUint256 },
    } as const;
    const wrapped = await account.signTypedData(permit);
    const code = await publicClient.getCode({ address: account.address });
    if (code && code !== "0x") {
      const valid = await publicClient.verifyTypedData({ ...permit, address: account.address, signature: wrapped });
      if (!valid) throw new Error("The passkey could not approve USDC for the network fee.");
    }
    signed = {
      paymaster: circlePaymaster,
      paymasterData: encodePacked(["uint8", "address", "uint256", "bytes"], [0, circleUsdc, permitAmount, parseErc6492Signature(wrapped).signature]),
      paymasterVerificationGasLimit: 300_000n,
      paymasterPostOpGasLimit: 35_000n,
    };
    return signed;
  }
  const sponsored = createSmartAccountClient({
    account,
    chain: viemChain,
    bundlerTransport: transport(bundler),
    client: publicClient,
    paymaster,
    userOperation,
  });
  const hash = await sponsored.sendTransaction({ calls: batched });
  onHash?.(hash);
  await wait(hash, where.reader);
  return hash;
}

async function receiptOn(
  reader: {
    getTransactionReceipt: (args: { hash: Hash }) => Promise<{ status: "success" | "reverted"; blockNumber: bigint }>;
    getBlock: (args: { blockNumber: bigint }) => Promise<{ timestamp: bigint | number }>;
  },
  hash: Hash,
) {
  try {
    const receipt = await reader.getTransactionReceipt({ hash });
    if (receipt.status !== "success") return { status: "reverted" as const };
    const block = await reader.getBlock({ blockNumber: receipt.blockNumber });
    return { status: "success" as const, timestamp: Number(block.timestamp) };
  } catch {
    return { status: "pending" as const };
  }
}

export async function depositReceipt(hash: Hash): Promise<{ status: "pending" | "success" | "reverted"; timestamp?: number }> {
  const first = await receiptOn(client, hash);
  if (first.status !== "pending" || chain.id === 42220) return first;
  return receiptOn(settlement(42220).reader, hash);
}

export async function sendCalls(sign: Pick<SignPayload, "calls" | "method" | "address" | "chainId">, options?: { onHash?: (hash: Hash) => void }) {
  if (!sign.calls.length) return;
  const where = settlement(sign.chainId);
  try {
    if (sign.method === "passkey") return await sendPasskey(sign.calls, sign.address, where, options?.onHash);
    return await sendWallet(sign.calls, sign.address, where, options?.onHash);
  } catch (error) {
    if (isCreateVaultOnly(sign.calls) && vaultAlreadyExists(error)) return;
    throw error;
  }
}
