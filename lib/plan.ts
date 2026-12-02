import "server-only";

import { cache } from "react";
import { encodeFunctionData, getAddress, isAddress, zeroAddress, type Address, type Hex } from "viem";
import { assetByAddress } from "@/lib/assets";
import { fundingCalls, superForUsd, superForWithdraw, withdrawCalls } from "@/lib/funding";
import type { Intent, Plan, PreparedCall } from "@/lib/intent";
import { isSuperPay, readPay, type PayAsset } from "@/lib/pay-math";
import { sendLabel, sendRoute, sendToken, walletBalance } from "@/lib/send";
import { celoMarket } from "@/lib/celo-market";
import { GDX_BROKER, GDX_EXCHANGE_ID, GDX_EXCHANGE_PROVIDER, GDX_TOKEN, GDX_USDM, gdxBrokerAbi, gdxCeloClient, readGdxSide } from "@/lib/gdx-reserve";
import { gdxViaSend, quoteGdxTrade, readGdxVia, uniswapExactInCall } from "@/lib/gdx-route";
import { isSendAsset, parseSendAmount, spendableEth } from "@/lib/send-math";
import { explainRevert } from "@/lib/revert-reason";
import { appGroupNet, groupKey, netFromLabel, parseGroupKey, type GroupNet } from "@/lib/group-network";
import { groupTokenAddress } from "@/lib/group-token";
import { groupSite } from "@/lib/group-site";
import { siteSuper, vaultSite, type VaultSite } from "@/lib/vault-site";
import { CELO_IDENTITY, CELO_UBI, identityAbi, ubiAbi } from "@/lib/good-fv";
import { loadIdentity } from "@/lib/good-identity";
import { readName, stableLabel, toName } from "@/lib/protocol";
import {
  addresses,
  allowAbi,
  cfaAbi,
  readGroup,
  erc20,
  factoryAbi,
  groupAbi,
  lockAbi,
  publicClient,
  vaultAbi,
  parseAmount,
  withProtocolFee,
} from "@/lib/protocol";

const slack = 15;

function encode(to: Address, abi: Parameters<typeof encodeFunctionData>[0]["abi"], functionName: string, args: readonly unknown[] = [], value = 0n): PreparedCall {
  return {
    to,
    data: encodeFunctionData({ abi, functionName, args: args as never }),
    value: value.toString(),
  };
}

function pending(intent: Intent): Plan {
  return { calls: [], intent, done: false, pending: true };
}

function done(intent: Intent, extra: { id?: string; href?: string } = {}): Plan {
  const href = intent.returnPath || extra.href;
  return { calls: [], intent, done: true, ...extra, ...(href ? { href } : {}) };
}

function productNet(intent: { network?: string; id?: string }): GroupNet {
  if (intent.network) return netFromLabel(intent.network);
  if (intent.id) return parseGroupKey(intent.id).net;
  return appGroupNet();
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForVault(site: VaultSite, owner: Address): Promise<Address> {
  for (const delay of [0, 400, 800, 1600, 2500]) {
    if (delay) await sleep(delay);
    const vault = await vaultOf(site, owner);
    if (vault !== zeroAddress) return vault;
  }
  return zeroAddress;
}

async function readyVault(site: VaultSite, owner: Address, seen?: string): Promise<Address> {
  const vault = await vaultOf(site, owner);
  if (vault !== zeroAddress) return vault;
  if (seen === "vault") return waitForVault(site, owner);
  return zeroAddress;
}

function createVaultStep(site: VaultSite, intent: Intent): Plan {
  return {
    calls: [encode(site.factory, factoryAbi, "createVault")],
    intent: { ...intent, seen: "vault" },
    done: false,
    chainId: site.chainId,
  };
}

async function vaultOf(site: VaultSite, owner: Address): Promise<Address> {
  return site.client.readContract({
    address: site.factory,
    abi: factoryAbi,
    functionName: "vaultOf",
    args: [owner],
  });
}

async function balanceOf(site: VaultSite, owner: Address, token: Address) {
  return site.client.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [owner] });
}

async function sizedAmount(pay: PayAsset | undefined, amount: string): Promise<bigint> {
  if (pay === "gdx") return parseAmount(amount);
  return pay ? superForUsd(amount, pay) : parseAmount(amount);
}

async function streamNeedOn(site: VaultSite, amount: bigint, duration: bigint, token: Address): Promise<bigint> {
  const perSecond = amount / duration;
  if (perSecond === 0n) throw new Error("That duration is too long for this amount. The stream would be less than 1 wei per second.");
  const reserved = perSecond * duration;
  const buffer = await site.client.readContract({
    address: site.cfa,
    abi: cfaAbi,
    functionName: "getBufferAmountByFlowrate",
    args: [token, perSecond],
  });
  return reserved + buffer * 2n + perSecond * 3600n;
}

async function coverVault(
  calls: PreparedCall[],
  site: VaultSite,
  owner: Address,
  vault: Address,
  pay: PayAsset | undefined,
  shortfall: bigint,
) {
  if (shortfall <= 0n) return;
  if (!pay || isSuperPay(pay)) {
    const token = siteSuper(site, pay);
    await approveIfNeeded(calls, owner, token, vault, withProtocolFee(shortfall), site.client);
    calls.push(encode(vault, vaultAbi, "depositSuper", [token, shortfall]));
    return;
  }
  calls.push(...(await fundingCalls(owner, vault, pay, shortfall, "vault", site)));
}

async function coverWallet(calls: PreparedCall[], site: VaultSite, owner: Address, pay: PayAsset, due: bigint) {
  const token = siteSuper(site, pay);
  const balance = await balanceOf(site, owner, token);
  if (balance >= due) return;
  if (isSuperPay(pay)) throw new Error(`Not enough ${pay === "gdx" ? "G$" : site.net === "celo" ? "cUSDx" : stableLabel} in this wallet.`);
  calls.push(...(await fundingCalls(owner, owner, pay, due - balance, "wallet", site)));
}

async function approveIfNeeded(
  calls: PreparedCall[],
  owner: Address,
  token: Address,
  spender: Address,
  amount: bigint,
  reader: { readContract: typeof publicClient.readContract } = publicClient,
) {
  const allowance = await reader.readContract({
    address: token,
    abi: erc20,
    functionName: "allowance",
    args: [owner, spender],
  });
  if (allowance < amount) calls.push(encode(token, erc20, "approve", [spender, amount]));
}

async function flows(site: VaultSite, owner: Address) {
  const vault = await vaultOf(site, owner);
  if (vault === zeroAddress) return { vault, rows: [] as FlowSnap[] };
  const count = await site.client.readContract({ address: vault, abi: vaultAbi, functionName: "flowCount" });
  const total = Number(count);
  if (total === 0) return { vault, rows: [] as FlowSnap[] };
  const ids = await site.client.multicall({
    contracts: Array.from({ length: total }, (_, index) => ({
      address: vault,
      abi: vaultAbi,
      functionName: "flowIdAt" as const,
      args: [BigInt(index)] as const,
    })),
    allowFailure: false,
  });
  const records = await site.client.multicall({
    contracts: ids.map((id) => ({
      address: vault,
      abi: vaultAbi,
      functionName: "getFlow" as const,
      args: [id] as const,
    })),
    allowFailure: false,
  });
  return {
    vault,
    rows: records.map((flow, index) => ({
      id: ids[index],
      createdAt: Number(flow.createdAt),
      name: readName(flow.name),
      kind: Number(flow.kind),
      token: flow.token,
      active: flow.active,
      paused: flow.paused,
      settled: flow.settled,
      reserved: flow.reserved,
      earliestStart: Number(flow.earliestStart),
    })),
  };
}

/** One flows snapshot per (net, owner) per request — create actions plan twice. */
const loadSiteFlows = cache(async (net: GroupNet, owner: Address) => flows(vaultSite(net), owner));

/** Cheap name pool for new goals: just this chain's flow names, no full portfolio. */
export const flowNames = cache(async (net: GroupNet, owner: Address, kinds: readonly number[]): Promise<string[]> => {
  const found = await loadSiteFlows(net, owner);
  return found.rows.filter((row) => kinds.includes(row.kind)).map((row) => row.name);
});

type FlowSnap = {
  id: bigint;
  createdAt: number;
  name: string;
  kind: number;
  token: Address;
  active: boolean;
  paused: boolean;
  settled: boolean;
  reserved: bigint;
  earliestStart: number;
};

function recentMatch(rows: FlowSnap[], name: string, kind: number, startedAt: number, window: number = slack) {
  return rows
    .filter((row) => row.kind === kind && row.name === name.trim() && row.createdAt >= startedAt - window)
    .sort((left, right) => right.createdAt - left.createdAt)[0];
}

async function planSaving(owner: Address, intent: Extract<Intent, { kind: "saving" }>): Promise<Plan> {
  const net = productNet(intent);
  const site = vaultSite(net);
  const found = await loadSiteFlows(net, owner);
  const match = recentMatch(found.rows, intent.name, 1, intent.startedAt, intent.resumed ? 7 * 86400 : slack);
  if (match) {
    const id = groupKey(net, match.id);
    return done(intent, { id, href: `/goals/${id}?fresh=1` });
  }
  const vault = found.vault !== zeroAddress ? found.vault : await readyVault(site, owner, intent.seen);
  if (vault === zeroAddress) return createVaultStep(site, intent);
  if (intent.submitted) return pending(intent);
  const pay = intent.pay ? readPay(intent.pay) : undefined;
  const token = siteSuper(site, pay);
  const [amount, idle] = await Promise.all([
    sizedAmount(pay, intent.amount),
    site.client.readContract({
      address: vault,
      abi: vaultAbi,
      functionName: "unallocated",
      args: [token],
    }),
  ]);
  const calls: PreparedCall[] = [];
  if (idle < amount) await coverVault(calls, site, owner, vault, pay, amount - idle);
  const startAt = intent.startAt ?? 0;
  const later = startAt > Math.floor(Date.now() / 1000);
  calls.push(
    later
      ? encode(vault, vaultAbi, "createFlow", [
          {
            token,
            recipient: owner,
            kind: 1,
            amount,
            earliestStart: BigInt(startAt),
            duration: BigInt(intent.duration),
            goalAmount: amount,
            allowSubflows: false,
            predecessorId: 0n,
            chainMode: 0,
            keeperGated: false,
            name: toName(intent.name),
          },
        ])
      : encode(vault, vaultAbi, "openSavings", [token, amount, BigInt(intent.duration), toName(intent.name), amount]),
  );
  return { calls, intent: { ...intent, submitted: true }, done: false, chainId: site.chainId };
}

async function planStream(owner: Address, intent: Extract<Intent, { kind: "stream" }>): Promise<Plan> {
  if (!isAddress(intent.recipient)) throw new Error("Pick who receives this stream.");
  const recipient = intent.flowKind === "flow" ? owner : getAddress(intent.recipient);
  if (intent.flowKind === "expense" && recipient.toLowerCase() === owner.toLowerCase()) {
    throw new Error("An expense streams to someone else. Pick another account.");
  }
  const net = productNet(intent);
  const site = vaultSite(net);
  const found = await loadSiteFlows(net, owner);
  const match = recentMatch(found.rows, intent.name, intent.flowKind === "expense" ? 0 : 2, intent.startedAt, intent.resumed ? 7 * 86400 : slack);
  if (match) {
    const id = groupKey(net, match.id);
    const now = Math.floor(Date.now() / 1000);
    const started = match.earliestStart === 0 || match.earliestStart <= now;
    const ready = started && (intent.startAt === 0 || intent.startAt <= now);
    if (ready && !match.active && !match.paused && !match.settled) {
      if (intent.submitted && intent.seen === "activate") return pending(intent);
      return {
        calls: [encode(found.vault, vaultAbi, "activate", [match.id])],
        intent: { ...intent, submitted: true, seen: "activate" },
        done: false,
        chainId: site.chainId,
      };
    }
    return done(intent, { id, href: `/goals/${id}?fresh=1` });
  }
  const vault = found.vault !== zeroAddress ? found.vault : await readyVault(site, owner, intent.seen);
  if (vault === zeroAddress) return createVaultStep(site, intent);
  if (intent.submitted) return pending(intent);
  const pay = intent.pay ? readPay(intent.pay) : undefined;
  const token = siteSuper(site, pay);
  const [amount, idle] = await Promise.all([
    sizedAmount(pay, intent.amount),
    site.client.readContract({
      address: vault,
      abi: vaultAbi,
      functionName: "unallocated",
      args: [token],
    }),
  ]);
  const duration = BigInt(intent.duration);
  const need = await streamNeedOn(site, amount, duration, token);
  const calls: PreparedCall[] = [];
  if (idle < need) await coverVault(calls, site, owner, vault, pay, need - idle);
  const perSecond = amount / duration;
  const reserved = perSecond * duration;
  calls.push(
    encode(vault, vaultAbi, "createFlow", [
      {
        token,
        recipient,
        kind: intent.flowKind === "expense" ? 0 : 2,
        amount,
        earliestStart: BigInt(intent.startAt),
        duration,
        goalAmount: intent.flowKind === "flow" ? reserved : 0n,
        allowSubflows: false,
        predecessorId: 0n,
        chainMode: 0,
        keeperGated: false,
        name: toName(intent.name),
      },
    ]),
  );
  return { calls, intent: { ...intent, submitted: true }, done: false, chainId: site.chainId };
}

type LockSnap = readonly [Address, Address, bigint, bigint, bigint, bigint, bigint, boolean, number, Hex, bigint, bigint];

function asLock(entry: unknown): LockSnap {
  return entry as LockSnap;
}

async function planLock(owner: Address, intent: Extract<Intent, { kind: "lock" }>): Promise<Plan> {
  const net = productNet(intent);
  const site = vaultSite(net);
  const pay = intent.pay ? readPay(intent.pay) : undefined;
  if (!pay && !isAddress(intent.token)) throw new Error("Pick an asset.");
  const token = pay ? siteSuper(site, pay) : getAddress(intent.token);
  const allowed = await site.client.readContract({
    address: site.allowlist,
    abi: allowAbi,
    functionName: "isAllowed",
    args: [token],
  });
  if (!allowed) throw new Error(`${assetByAddress(token).symbol} is not on the allowlist.`);
  const [ids, amount] = await Promise.all([
    site.client.readContract({ address: site.locks, abi: lockAbi, functionName: "locksOf", args: [owner] }),
    sizedAmount(pay, intent.amount),
  ]);
  if (ids.length) {
    const records = await site.client.multicall({
      contracts: ids.map((id) => ({ address: site.locks, abi: lockAbi, functionName: "locks" as const, args: [id] as const })),
      allowFailure: false,
    });
    for (let index = records.length - 1; index >= 0; index -= 1) {
      const entry = asLock(records[index]);
      const start = Number(entry[3]);
      const settled = entry[7];
      if (settled || entry[1].toLowerCase() !== token.toLowerCase()) continue;
      if (readName(entry[9]) === intent.name.trim() && start >= intent.startedAt - slack) {
        const id = groupKey(net, ids[index]);
        return done(intent, { id, href: `/vaults/${id}?fresh=1` });
      }
    }
  }
  if (intent.submitted) return pending(intent);
  if (amount > BigInt("0xffffffffffffffffffffffffffffffff")) throw new Error("That amount is too large for a lock.");
  if (intent.earnYield) {
    const rate = await site.client.readContract({
      address: site.locks,
      abi: lockAbi,
      functionName: "yieldPerTokenPerSecond",
      args: [token],
    });
    if (rate === 0n) throw new Error("Earn yield isn't funded for this token yet. Leave it off and create the lock.");
  }
  const calls: PreparedCall[] = [];
  const due = withProtocolFee(amount);
  if (pay) await coverWallet(calls, site, owner, pay, due);
  await approveIfNeeded(calls, owner, token, site.locks, due, site.client);
  calls.push(encode(site.locks, lockAbi, "lockGoal", [token, amount, BigInt(intent.duration), intent.earnYield, toName(intent.name), amount]));
  return { calls, intent: { ...intent, submitted: true }, done: false, chainId: site.chainId };
}

async function planDeposit(owner: Address, intent: Extract<Intent, { kind: "deposit" }>): Promise<Plan> {
  const chainNet = productNet(intent);
  const site = vaultSite(chainNet);
  const pay = intent.pay ? readPay(intent.pay) : undefined;
  if (pay) {
    const [net, vault] = await Promise.all([superForUsd(intent.amount, pay), readyVault(site, owner, intent.seen)]);
    if (vault === zeroAddress) return createVaultStep(site, intent);
    const idle = await site.client.readContract({
      address: vault,
      abi: vaultAbi,
      functionName: "unallocated",
      args: [siteSuper(site, pay)],
    });
    if (intent.seen && idle > BigInt(intent.seen)) return done(intent, { href: "/home/add/status?done=1" });
    if (intent.submitted) return pending(intent);
    const calls = await fundingCalls(owner, vault, pay, net, "vault", site);
    return { calls, intent: { ...intent, seen: idle.toString(), submitted: true }, done: false, chainId: site.chainId };
  }
  if (!isAddress(intent.token)) throw new Error("Pick an asset.");
  const token = getAddress(intent.token);
  const amount = parseAmount(intent.amount);
  const balance = await balanceOf(site, owner, token);
  if (intent.seen && balance <= BigInt(intent.seen) - amount) return done(intent, { href: "/home/add/status?done=1" });
  const vault = await readyVault(site, owner, intent.seen);
  const next = { ...intent, seen: intent.seen ?? balance.toString() };
  if (vault === zeroAddress) return createVaultStep(site, next);
  if (balance < withProtocolFee(amount)) {
    throw new Error(`This needs ${assetByAddress(token).symbol} in the wallet, including the 0.3% protocol fee.`);
  }
  const calls: PreparedCall[] = [];
  await approveIfNeeded(calls, owner, token, vault, withProtocolFee(amount), site.client);
  calls.push(encode(vault, vaultAbi, "depositSuper", [token, amount]));
  return { calls, intent: { ...next, submitted: true }, done: false, chainId: site.chainId };
}

async function planSend(owner: Address, intent: Extract<Intent, { kind: "send" }>): Promise<Plan> {
  if (!isSendAsset(intent.asset)) throw new Error("Pick a token.");
  if (!isAddress(intent.to)) throw new Error("Enter a wallet address.");
  const recipient = getAddress(intent.to);
  if (recipient === zeroAddress) throw new Error("Enter a wallet address.");
  if (recipient.toLowerCase() === owner.toLowerCase()) throw new Error("That address is this account.");
  const amount = parseSendAmount(intent.asset, intent.amount);
  const balance = await walletBalance(owner, intent.asset);
  if (intent.seen) {
    const before = BigInt(intent.seen);
    if (balance < before && before - balance >= amount) return done(intent, { href: "/home" });
  }
  if (intent.submitted) return pending(intent);
  const route = sendRoute(intent.asset);
  const spendable = route.fee === "native" ? spendableEth(balance) : balance;
  const label = sendLabel(intent.asset);
  if (amount > spendable) {
    throw new Error(
      route.fee === "native" && amount <= balance
        ? `Leave a little ${label} in the wallet for the network fee.`
        : `The wallet does not have that much ${label} on ${route.network}.`,
    );
  }
  const token = sendToken(intent.asset);
  const calls: PreparedCall[] = token
    ? [encode(token, erc20, "transfer", [recipient, amount])]
    : [{ to: recipient, data: "0x", value: amount.toString() }];
  return { calls, intent: { ...intent, to: recipient, seen: balance.toString(), submitted: true }, done: false, chainId: route.chainId };
}

/** Used when a send completes and a custom return path was requested. */
export function sendDoneHref(intent: Extract<Intent, { kind: "send" }>): string | undefined {
  return intent.returnPath || "/home";
}

async function planWithdraw(owner: Address, intent: Extract<Intent, { kind: "withdraw" }>): Promise<Plan> {
  const net = productNet(intent);
  const site = vaultSite(net);
  const vault = await vaultOf(site, owner);
  if (vault === zeroAddress) throw new Error("Open a goal first. That creates your vault.");
  const receive = intent.receive;
  const amount = receive ? await superForWithdraw(intent.amount) : BigInt(intent.amount);
  if (amount <= 0n) throw new Error("Enter the amount in USD.");
  const idle = await site.client.readContract({
    address: vault,
    abi: vaultAbi,
    functionName: "unallocated",
    args: [site.fusdcx],
  });
  if (intent.seen && BigInt(intent.seen) - idle >= amount) return done(intent, { href: "/home" });
  if (idle < amount) throw new Error("The vault does not have that much idle USD.");
  if (intent.submitted) return pending(intent);
  if (receive && net !== appGroupNet()) {
    throw new Error(`This vault is on ${site.name}. Withdraw as ${site.net === "celo" ? "cUSDx" : stableLabel} there, then convert.`);
  }
  const calls = receive
    ? await withdrawCalls(owner, vault, amount, receive)
    : [encode(vault, vaultAbi, "withdraw", [site.fusdcx, amount])];
  return {
    calls,
    intent: { ...intent, seen: idle.toString(), submitted: true },
    done: false,
    chainId: site.chainId,
  };
}

async function oneFlow(net: GroupNet, owner: Address, id: bigint) {
  const found = await loadSiteFlows(net, owner);
  if (found.vault === zeroAddress) throw new Error("Open a goal first. That creates your vault.");
  const row = found.rows.find((item) => item.id === id);
  if (!row) throw new Error("This goal is not on this account. Refresh and try again.");
  return { vault: found.vault, flow: row };
}

async function planGoal(owner: Address, intent: Extract<Intent, { kind: "goal" }>): Promise<Plan> {
  const parsed = parseGroupKey(intent.id);
  const id = parsed.id;
  const net = parsed.net;
  const site = vaultSite(net);
  const { vault, flow } = await oneFlow(net, owner, id);
  const href = `/goals/${intent.id}`;
  if (intent.fn === "start") {
    if (Number(flow.kind) === 1) throw new Error("A saving goal does not stream.");
    if (flow.active) return done(intent, { href });
    if (flow.settled || flow.paused) throw new Error("This stream has ended. It cannot be started.");
    if (Math.floor(Date.now() / 1000) < flow.earliestStart) throw new Error("This stream starts later. Come back at its start date.");
    if (intent.submitted) return pending(intent);
    const activate = encode(vault, vaultAbi, "activate", [id]);
    try {
      await site.client.call({ to: vault, data: activate.data });
    } catch (error) {
      const why = explainRevert(error);
      throw new Error(why === "The transaction reverted." ? "This stream cannot start yet. Close it and create it again, or try once more." : why);
    }
    return { calls: [activate], intent: { ...intent, submitted: true }, done: false, chainId: site.chainId };
  }
  if (intent.fn === "pause") {
    if (Number(flow.kind) === 1) throw new Error("A saving goal does not stream. Pause it from the app.");
    if (flow.paused) return done(intent, { href });
    if (intent.submitted) return pending(intent);
    return { calls: [encode(vault, vaultAbi, "pause", [id])], intent: { ...intent, submitted: true }, done: false, chainId: site.chainId };
  }
  if (intent.fn === "resume") {
    if (!flow.paused) return done(intent, { href });
    if (intent.submitted) return pending(intent);
    return { calls: [encode(vault, vaultAbi, "resume", [id])], intent: { ...intent, submitted: true }, done: false, chainId: site.chainId };
  }
  if (intent.fn === "cancel" || intent.fn === "settle") {
    if (flow.settled) return done(intent, { href: "/goals" });
    if (intent.submitted) return pending(intent);
    return { calls: [encode(vault, vaultAbi, intent.fn, [id])], intent: { ...intent, submitted: true }, done: false, chainId: site.chainId };
  }
  const pay = intent.pay ? readPay(intent.pay) : undefined;
  const amount = await sizedAmount(pay, intent.amount);
  if (intent.fn === "release") {
    if (intent.seen && flow.reserved < BigInt(intent.seen)) return done(intent, { href });
    if (intent.submitted) return pending(intent);
    return {
      calls: [encode(vault, vaultAbi, "release", [id, amount])],
      intent: { ...intent, seen: flow.reserved.toString(), submitted: true },
      done: false,
      chainId: site.chainId,
    };
  }
  if (intent.seen && flow.reserved > BigInt(intent.seen)) return done(intent, { href });
  if (intent.submitted) return pending(intent);
  const idle = await site.client.readContract({
    address: vault,
    abi: vaultAbi,
    functionName: "unallocated",
    args: [flow.token],
  });
  const calls: PreparedCall[] = [];
  if (idle < amount) {
    if (!pay) {
      const deposit = amount - idle;
      const balance = await balanceOf(site, owner, flow.token);
      if (balance < withProtocolFee(deposit)) {
        throw new Error("The wallet does not have enough of this token, including the 0.3% protocol fee.");
      }
    }
    await coverVault(calls, site, owner, vault, pay, amount - idle);
  }
  calls.push(encode(vault, vaultAbi, "topUp", [id, amount]));
  return { calls, intent: { ...intent, seen: flow.reserved.toString(), submitted: true }, done: false, chainId: site.chainId };
}

async function planLockAct(owner: Address, intent: Extract<Intent, { kind: "lockAct" }>): Promise<Plan> {
  const parsed = parseGroupKey(intent.id);
  const id = parsed.id;
  const site = vaultSite(parsed.net);
  const entry = asLock(await site.client.readContract({ address: site.locks, abi: lockAbi, functionName: "locks", args: [id] }));
  if (entry[0].toLowerCase() !== owner.toLowerCase()) throw new Error("That lock belongs to another account.");
  const href = "/vaults";
  if (intent.fn === "break" || intent.fn === "mature") {
    if (entry[7]) return done(intent, { href });
    if (intent.submitted) return pending(intent);
    const fn = intent.fn === "break" ? "breakEarly" : "withdrawMature";
    return { calls: [encode(site.locks, lockAbi, fn, [id])], intent: { ...intent, submitted: true }, done: false, chainId: site.chainId };
  }
  if (intent.seen && entry[2] > BigInt(intent.seen)) return done(intent, { href: `/vaults/${intent.id}` });
  if (intent.submitted) return pending(intent);
  const pay = intent.pay ? readPay(intent.pay) : undefined;
  const amount = await sizedAmount(pay, intent.amount);
  if (amount > BigInt("0xffffffffffffffffffffffffffffffff")) throw new Error("That amount is too large for a lock.");
  const calls: PreparedCall[] = [];
  const due = withProtocolFee(amount);
  if (pay) {
    if (entry[1].toLowerCase() !== siteSuper(site, pay).toLowerCase()) throw new Error("This lock is not in that token.");
    await coverWallet(calls, site, owner, pay, due);
  }
  await approveIfNeeded(calls, owner, entry[1], site.locks, due, site.client);
  calls.push(encode(site.locks, lockAbi, "topUp", [id, amount]));
  return { calls, intent: { ...intent, seen: entry[2].toString(), submitted: true }, done: false, chainId: site.chainId };
}

async function groupOf(id: bigint, net: GroupNet) {
  return readGroup(id, net);
}

async function membersOf(id: bigint, count: number, net: GroupNet) {
  if (!count) return [];
  const site = groupSite(net);
  return site.client.multicall({
    contracts: Array.from({ length: count }, (_, index) => ({
      address: site.groups,
      abi: groupAbi,
      functionName: "getMember" as const,
      args: [id, BigInt(index)] as const,
    })),
    allowFailure: false,
  });
}

async function planGroup(owner: Address, intent: Extract<Intent, { kind: "group" }>): Promise<Plan> {
  const parsed = parseGroupKey(intent.id);
  const id = parsed.id;
  const net = parsed.net;
  const site = groupSite(net);
  const group = await groupOf(id, net);
  const href = `/groups/${intent.id}`;
  const count = Number(group[10]);
  const members = await membersOf(id, count, net);
  const mine = members.findIndex((member) => member[0].toLowerCase() === owner.toLowerCase());
  if (intent.fn === "start") {
    if (group[11]) return done(intent, { href });
    if (intent.submitted) return pending(intent);
    return { calls: [encode(site.groups, groupAbi, "start", [id])], intent: { ...intent, submitted: true }, done: false, chainId: site.chainId };
  }
  if (intent.fn === "cancelBeforeStart") {
    if (group[12]) return done(intent, { href: "/groups" });
    if (intent.submitted) return pending(intent);
    return { calls: [encode(site.groups, groupAbi, "cancelBeforeStart", [id])], intent: { ...intent, submitted: true }, done: false, chainId: site.chainId };
  }
  if (intent.fn === "exitBeforeStart") {
    if (mine < 0) return done(intent, { href: "/groups" });
    if (intent.submitted) return pending(intent);
    return { calls: [encode(site.groups, groupAbi, "exitBeforeStart", [id])], intent: { ...intent, submitted: true }, done: false, chainId: site.chainId };
  }
  if (mine < 0) throw new Error("You are not a member of this group.");
  if (intent.fn === "postCollateral") {
    if (members[mine][3]) return done(intent, { href: `/groups/${intent.id}/paid` });
    if (intent.submitted) return pending(intent);
    const calls: PreparedCall[] = [];
    const due = withProtocolFee(group[4]);
    if (intent.pay) await coverWallet(calls, vaultSite(net), owner, readPay(intent.pay), due);
    await approveIfNeeded(calls, owner, group[1], site.groups, due, site.client);
    calls.push(encode(site.groups, groupAbi, "postCollateral", [id]));
    return { calls, intent: { ...intent, submitted: true }, done: false, chainId: site.chainId };
  }
  if (intent.fn === "claimCollateral") {
    if (group[13] && members[mine][2] === 0n) return done(intent, { href });
    if (intent.submitted) return pending(intent);
    return { calls: [encode(site.groups, groupAbi, "claimCollateral", [id])], intent: { ...intent, submitted: true }, done: false, chainId: site.chainId };
  }
  const given = members[mine][5];
  if (intent.seen && given > BigInt(intent.seen)) return done(intent, { href: `/groups/${intent.id}/paid` });
  if (intent.submitted) return pending(intent);
  const calls: PreparedCall[] = [];
  const due = withProtocolFee(group[3]);
  if (intent.pay) await coverWallet(calls, vaultSite(net), owner, readPay(intent.pay), due);
  await approveIfNeeded(calls, owner, group[1], site.groups, due, site.client);
  calls.push(encode(site.groups, groupAbi, "contribute", [id]));
  return { calls, intent: { ...intent, seen: given.toString(), submitted: true }, done: false, chainId: site.chainId };
}

async function planGroupCreate(owner: Address, intent: Extract<Intent, { kind: "groupCreate" }>): Promise<Plan> {
  const net = productNet(intent);
  const site = groupSite(net);
  const ids = (
    await site.client.readContract({ address: site.groups, abi: groupAbi, functionName: "groupsOf", args: [owner] })
  ).map((id) => id.toString());
  if (!intent.knownIds) {
    const contribution = parseAmount(intent.contribution);
    if (contribution > BigInt("0xffffffffffffffffffffffffffffffff")) throw new Error("That contribution is too large.");
    const members = intent.members.map((item) => {
      if (!isAddress(item)) throw new Error("A member address is not valid.");
      return getAddress(item);
    });
    if (!members.some((item) => item.toLowerCase() === owner.toLowerCase())) {
      throw new Error("You have to be a member of the group you create.");
    }
    return {
      calls: [
        encode(site.groups, groupAbi, intent.plain ? "createPlainGroup" : "createGroup", [
          groupTokenAddress(net, intent.token === "gdx" ? "gdx" : "usd"),
          contribution,
          BigInt(intent.cycleSeconds),
          BigInt(intent.windowSeconds),
          BigInt(intent.graceSeconds),
          intent.cycles,
          members,
          members.map(() => 0n),
        ]),
      ],
      intent: { ...intent, knownIds: ids, submitted: true },
      done: false,
      chainId: site.chainId,
    };
  }
  const fresh = ids.find((id) => !intent.knownIds?.includes(id));
  const groupId = intent.groupId ?? fresh;
  if (!groupId) return pending(intent);
  const next = { ...intent, groupId };
  const ref = groupKey(net, groupId);
  if (next.phones.length && !next.phonesQueued) {
    const calls = next.phones.flatMap((row) => {
      const digits = row.phone.replace(/\D/g, "");
      if (!isAddress(row.account) || digits.length < 7 || digits.length > 31) return [];
      return [encode(site.groups, groupAbi, "setMemberPhone", [BigInt(groupId), getAddress(row.account), toName(digits)])];
    });
    if (calls.length) return { calls, intent: { ...next, phonesQueued: true }, done: false, chainId: site.chainId };
  }
  return done(next, { id: ref, href: `/groups/${ref}` });
}

async function planPayout(owner: Address, intent: Extract<Intent, { kind: "payout" }>): Promise<Plan> {
  const parsed = parseGroupKey(intent.id);
  const id = parsed.id;
  const site = groupSite(parsed.net);
  const group = await groupOf(id, parsed.net);
  if (group[0].toLowerCase() !== owner.toLowerCase()) throw new Error("Only the person who created the group can do that.");
  if (group[11] || group[12]) throw new Error("The turn order is fixed once the group has started.");
  const count = Number(group[10]);
  let seats: number[];
  try {
    const order = await site.client.readContract({
      address: site.groups,
      abi: groupAbi,
      functionName: "payoutOrder",
      args: [id],
    });
    const mapped = order.map(Number);
    const valid = mapped.length === count && mapped.every((seat, index) => seat >= 0 && seat < count && mapped.indexOf(seat) === index);
    seats = valid ? mapped : Array.from({ length: count }, (_, index) => index);
  } catch {
    throw new Error("This group contract cannot rearrange turns.");
  }
  if (intent.seen && seats.join(",") === intent.seen) return done(intent, { href: `/groups/${intent.id}` });
  if (intent.submitted) return pending(intent);
  const to = intent.from + intent.dir;
  if (!Number.isInteger(intent.from) || to < 0 || to >= seats.length) {
    throw new Error("That person is already at the end of the order.");
  }
  const next = seats.slice();
  const hold = next[intent.from];
  next[intent.from] = next[to];
  next[to] = hold;
  return {
    calls: [encode(site.groups, groupAbi, "setPayoutOrder", [id, next])],
    intent: { ...intent, seen: next.join(","), submitted: true },
    done: false,
    chainId: site.chainId,
  };
}

async function planGdxSwap(owner: Address, intent: Extract<Intent, { kind: "gdxSwap" }>): Promise<Plan> {
  const side = readGdxSide(intent.side);
  const via = readGdxVia(intent.via || "usdm");
  const inAsset = side === "buy" ? gdxViaSend(via) : "celo-gdx";
  const outAsset = side === "buy" ? "celo-gdx" : gdxViaSend(via);
  const amount = parseSendAmount(inAsset, intent.amount);
  const [inBal, outBal] = await Promise.all([walletBalance(owner, inAsset), walletBalance(owner, outAsset)]);
  if (intent.seen) {
    if (outBal > BigInt(intent.seen)) return done(intent, { href: "/home/assets" });
  }
  if (intent.submitted) return pending(intent);
  if (amount > inBal) {
    throw new Error(`The wallet does not have that much ${sendLabel(inAsset)} on Celo.`);
  }
  const quoted = await quoteGdxTrade(side, via, amount);
  const calls: PreparedCall[] = [];
  if (via === "usdm") {
    const allowance = await gdxCeloClient.readContract({
      address: quoted.tokenIn,
      abi: erc20,
      functionName: "allowance",
      args: [owner, GDX_BROKER],
    });
    if (allowance < amount) calls.push(encode(quoted.tokenIn, erc20, "approve", [GDX_BROKER, amount]));
    calls.push(
      encode(GDX_BROKER, gdxBrokerAbi, "swapIn", [
        GDX_EXCHANGE_PROVIDER,
        GDX_EXCHANGE_ID,
        quoted.tokenIn,
        quoted.tokenOut,
        amount,
        quoted.minOut,
      ]),
    );
  } else if (side === "buy") {
    const routerAllow = await gdxCeloClient.readContract({
      address: quoted.tokenIn,
      abi: erc20,
      functionName: "allowance",
      args: [owner, celoMarket.swapRouter02],
    });
    if (via === "usdt" && routerAllow > 0n && routerAllow < amount) {
      calls.push(encode(quoted.tokenIn, erc20, "approve", [celoMarket.swapRouter02, 0n]));
    }
    if (routerAllow < amount) calls.push(encode(quoted.tokenIn, erc20, "approve", [celoMarket.swapRouter02, amount]));
    calls.push(uniswapExactInCall(quoted.tokenIn, GDX_USDM, quoted.feeTier, owner, amount, quoted.usdm));
    const brokerAllow = await gdxCeloClient.readContract({
      address: GDX_USDM,
      abi: erc20,
      functionName: "allowance",
      args: [owner, GDX_BROKER],
    });
    if (brokerAllow < quoted.usdm) calls.push(encode(GDX_USDM, erc20, "approve", [GDX_BROKER, quoted.usdm]));
    calls.push(
      encode(GDX_BROKER, gdxBrokerAbi, "swapIn", [
        GDX_EXCHANGE_PROVIDER,
        GDX_EXCHANGE_ID,
        GDX_USDM,
        GDX_TOKEN,
        quoted.usdm,
        quoted.minOut,
      ]),
    );
  } else {
    const brokerAllow = await gdxCeloClient.readContract({
      address: GDX_TOKEN,
      abi: erc20,
      functionName: "allowance",
      args: [owner, GDX_BROKER],
    });
    if (brokerAllow < amount) calls.push(encode(GDX_TOKEN, erc20, "approve", [GDX_BROKER, amount]));
    calls.push(
      encode(GDX_BROKER, gdxBrokerAbi, "swapIn", [
        GDX_EXCHANGE_PROVIDER,
        GDX_EXCHANGE_ID,
        GDX_TOKEN,
        GDX_USDM,
        amount,
        quoted.usdm,
      ]),
    );
    const routerAllow = await gdxCeloClient.readContract({
      address: GDX_USDM,
      abi: erc20,
      functionName: "allowance",
      args: [owner, celoMarket.swapRouter02],
    });
    if (routerAllow < quoted.usdm) calls.push(encode(GDX_USDM, erc20, "approve", [celoMarket.swapRouter02, quoted.usdm]));
    calls.push(uniswapExactInCall(GDX_USDM, quoted.tokenOut, quoted.feeTier, owner, quoted.usdm, quoted.minOut));
  }
  return { calls, intent: { ...intent, via, seen: outBal.toString(), submitted: true }, done: false, chainId: 42220 };
}

async function planClaim(owner: Address, intent: Extract<Intent, { kind: "claim" }>): Promise<Plan> {
  const identity = await loadIdentity(owner);
  if (!identity.verified) throw new Error("Verify this account first. GoodDollar pays UBI to a unique person.");
  if (identity.claimable === 0n) return done(intent, { href: "/home" });
  if (intent.submitted) return pending(intent);
  const { topCeloFaucet } = await import("@/lib/good-faucet");
  await topCeloFaucet(owner);
  return {
    calls: [encode(CELO_UBI, ubiAbi, "claim")],
    intent: { ...intent, submitted: true },
    done: false,
    chainId: 42220,
  };
}

async function planLink(owner: Address, intent: Extract<Intent, { kind: "link" }>): Promise<Plan> {
  if (!isAddress(intent.target)) throw new Error("Enter the wallet to attach.");
  const target = getAddress(intent.target);
  if (target.toLowerCase() === owner.toLowerCase()) throw new Error("That is this account.");
  const identity = await loadIdentity(owner);
  if (!identity.verified || identity.linked) {
    throw new Error("Connect the original verified wallet. This account cannot attach another one.");
  }
  const other = await loadIdentity(target);
  if (other.verified) {
    if (other.root.toLowerCase() === owner.toLowerCase()) return done(intent, { href: "/settings" });
    throw new Error("That wallet already has a GoodDollar identity.");
  }
  if (intent.submitted) return pending(intent);
  return {
    calls: [encode(CELO_IDENTITY, identityAbi, "connectAccount", [target])],
    intent: { ...intent, submitted: true },
    done: false,
    chainId: 42220,
  };
}

async function planPhone(owner: Address, intent: Extract<Intent, { kind: "phone" }>): Promise<Plan> {
  const digits = intent.phone.replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 31) throw new Error("Add a phone number with the country code in Settings first.");
  const parsed = parseGroupKey(intent.id);
  const site = groupSite(parsed.net);
  const current = await site.client.readContract({
    address: site.groups,
    abi: groupAbi,
    functionName: "memberPhone",
    args: [parsed.id, owner],
  });
  let shown = "";
  try {
    shown = readName(current as Hex);
  } catch {
    shown = "";
  }
  if (shown === digits) return done(intent, { href: `/groups/${intent.id}` });
  if (intent.submitted) return pending(intent);
  return {
    calls: [encode(site.groups, groupAbi, "setMemberPhone", [parsed.id, owner, toName(digits)])],
    intent: { ...intent, submitted: true },
    done: false,
    chainId: site.chainId,
  };
}

export async function planIntent(owner: Address, intent: Intent): Promise<Plan> {
  switch (intent.kind) {
    case "saving":
      return planSaving(owner, intent);
    case "stream":
      return planStream(owner, intent);
    case "lock":
      return planLock(owner, intent);
    case "deposit":
      return planDeposit(owner, intent);
    case "withdraw":
      return planWithdraw(owner, intent);
    case "send":
      return planSend(owner, intent);
    case "goal":
      return planGoal(owner, intent);
    case "lockAct":
      return planLockAct(owner, intent);
    case "group":
      return planGroup(owner, intent);
    case "groupCreate":
      return planGroupCreate(owner, intent);
    case "payout":
      return planPayout(owner, intent);
    case "phone":
      return planPhone(owner, intent);
    case "claim":
      return planClaim(owner, intent);
    case "link":
      return planLink(owner, intent);
    case "gdxSwap":
      return planGdxSwap(owner, intent);
  }
}
