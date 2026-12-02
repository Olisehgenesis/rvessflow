"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getAddress, isAddress, type Address } from "viem";
import { assetKind } from "@/lib/assets";
import type { DepositPreview } from "@/lib/deposit-math";
import { asTokenAmount, chosenName, localizeDollars, shortAddress, usdFromLocal } from "@/lib/display";
import { idleSuper, previewLines, previewWithdraw, walletSuper } from "@/lib/funding";
import { walletStamp } from "@/lib/holdings";
import type { Intent, SignPayload } from "@/lib/intent";
import { inferFrequency } from "@/lib/intent";
import { goalNotes, patchGoalNote, recordActivity, saveGoalNote, type ActivityRecord } from "@/lib/notes";
import { parseUsd, readPay, readReceive, type PayAsset } from "@/lib/pay-math";
import { captureServerEvent } from "@/lib/posthog-server";
import { logPostHogInfo } from "@/lib/posthog-logger";
import { activityUnits, isSendAsset, parseSendAmount, sendDecimals, type SendAsset } from "@/lib/send-math";
import { sendRoute } from "@/lib/send";
import { appGroupNet, groupNetLabel, netFromLabel, parseGroupKey, type GroupNet } from "@/lib/group-network";
import { vaultSite } from "@/lib/vault-site";
import { flowNames, planIntent } from "@/lib/plan";
import {
  addToGoal,
  broadcastCalls,
  explain,
  groupAct,
  shiftPayout,
  linkPhone,
  loadPortfolio,
  lockBreak,
  lockMature,
  chain,
  lockTopUp,
  networkName,
  openLock,
  openSaving,
  openStream,
  parseAmount,
  releaseGoal,
  vaultCall,
} from "@/lib/protocol";
import { currencyForCountry } from "@/lib/place";
import { loadQuote } from "@/lib/rates";
import {
  acceptApplicant,
  addDraftMember,
  applyToDraft,
  declineApplicant,
  deleteDraft,
  dropPhone,
  groupCreateIntent,
  codedDisplayName,
  findAccount,
  keepDisplayName,
  findGroupCode,
  hintForEmail,
  launchDraft,
  renameGroup,
  updateDraft,
  moveDraftMember,
  openDraft,
  phoneFor,
  removeDraftMember,
  saveEmail,
  saveIdentity,
  savePassword,
  savePhone,
  setDraftOpen,
} from "@/lib/circle";
import { knownDisplayName } from "@/lib/known-name";
import { filledName } from "@/lib/next-label";
import { finishTour, restartTourRecord, saveTourStep, skipTour } from "@/lib/onboarding";
import {
  clampOnceAmount,
  isStreamFrequency,
  isStreamMode,
  moneyOk,
  onceMinimum,
  streamPlanAmounts,
  type StreamFrequency,
  type StreamMode,
} from "@/lib/receive-link";
import { resolveReceiveIdentifier } from "@/lib/receive-resolve";
import { loadReceiveLink, recordReceiveEvent, saveReceiveLink } from "@/lib/receive-store";
import { acceptedTerms, accountIndex, clearPendingCreation, clearSession, contributeViewer, currencyChoice, dismissNamePrompt, pendingCreation, rememberContributeWallet, rememberCurrency, rememberName, rememberPendingCreation, rememberTerms, rememberTester, rememberWallet, signedInViewer, viewer, type Viewer } from "@/lib/session";

export type ActionState = { error?: string; sign?: SignPayload; saved?: boolean } | null;

function refIntent<T extends Intent>(intent: T): T {
  return { ...intent, ref: intent.ref || randomUUID() };
}

async function quotedAmount(raw: string, eth = false): Promise<string> {
  const clean = raw.replace(/,/g, "").trim();
  if (eth) return clean;
  return asTokenAmount(clean, await loadQuote());
}

const creationKinds: ReadonlySet<string> = new Set(["saving", "stream", "lock", "deposit"]);

async function signPayload(who: Viewer, intent: Intent, calls: SignPayload["calls"], chainId?: number): Promise<ActionState> {
  if (who.method === "tester") return { error: "This account signs on the server." };
  const sendChain = intent.kind === "send" && isSendAsset(intent.asset) ? sendRoute(intent.asset).chainId : undefined;
  if (creationKinds.has(intent.kind)) await rememberPendingCreation(intent, who.address);
  return {
    sign: {
      nonce: randomUUID(),
      calls,
      intent,
      method: who.method,
      address: who.address,
      chainId: chainId ?? sendChain,
    },
  };
}

async function rememberIntent(owner: string, intent: Intent, id?: string) {
  try {
    if ((intent.kind === "saving" || intent.kind === "stream") && id) {
      await saveGoalNote(owner, id, { description: intent.description, frequency: intent.frequency, paused: false });
    }
    if (intent.kind === "groupCreate") {
      try {
        await deleteDraft(intent.draftId);
      } catch {
        // The draft is already gone, or this account cannot remove it.
      }
    }
    const row = activityFrom(owner, intent, id);
    if (row) await recordActivity(row);
    if (intent.returnPath?.startsWith("/r/") && (intent.kind === "send" || intent.kind === "stream")) {
      const recipient = intent.kind === "send" ? intent.to : intent.recipient;
      if (isAddress(recipient)) {
        const network =
          intent.kind === "send" && isSendAsset(intent.asset) ? sendRoute(intent.asset).network : intent.kind === "stream" ? intent.network ?? "" : "";
        await recordReceiveEvent({
          recipient: getAddress(recipient),
          contributor: owner,
          kind: intent.kind === "send" ? "once" : "stream",
          amount: intent.receiveUsd || intent.amount,
          token: intent.kind === "send" ? intent.asset : intent.pay ?? "usdc",
          network,
          anonymous: false,
          message: intent.kind === "stream" ? intent.description : "",
        });
      }
    }
  } catch {
    // A missed activity line must not undo a payment that already succeeded.
  }
}

function wei(value: string): string | null {
  try {
    const amount = parseAmount(value);
    return amount > 0n ? amount.toString() : null;
  } catch {
    return null;
  }
}

function pricedWei(value: string): string | null {
  try {
    return (parseUsd(value) * 10n ** 12n).toString();
  } catch {
    return null;
  }
}

function activityAmount(value: string, priced: boolean): string | null {
  return priced ? pricedWei(value) : wei(value);
}

function rethrowRedirect(error: unknown) {
  if (typeof error === "object" && error !== null && "digest" in error && String((error as { digest?: unknown }).digest).startsWith("NEXT_REDIRECT")) {
    throw error;
  }
}

function networkField(formData: FormData): GroupNet {
  return netFromLabel(String(formData.get("network") ?? ""));
}

function wrongChain(id: string, formData: FormData): string | null {
  if (!formData.get("pay")) return null;
  const here = parseGroupKey(id).net;
  const token = networkField(formData);
  if (here === token) return null;
  return `This is on ${groupNetLabel(here)}. Swap to a ${groupNetLabel(here)} token first.`;
}

function payField(formData: FormData): PayAsset | undefined {
  const raw = String(formData.get("pay") ?? "");
  return raw ? readPay(raw) : undefined;
}

async function usdField(formData: FormData): Promise<string> {
  const raw = String(formData.get("amount") ?? "").replace(/,/g, "").trim();
  if (payField(formData) === "gdx") {
    if (!/^\d+(\.\d{1,18})?$/.test(raw) || Number(raw) <= 0) throw new Error("Enter the amount in G$.");
    return raw;
  }
  const quote = await loadQuote();
  const amount = usdFromLocal(raw, quote);
  try {
    parseUsd(amount);
  } catch {
    throw new Error(`Enter the amount in ${quote.unit}.`);
  }
  return amount;
}

async function finishTester(intent: Intent): Promise<ActionState> {
  const who = await viewer();
  const index = await accountIndex();
  let current = refIntent(intent);
  for (let step = 0; step < 6; step += 1) {
    const planned = await planIntent(who.address, current);
    if (planned.pending) return { error: "That transaction is still confirming. Refresh in a moment." };
    if (planned.chainId && planned.chainId !== chain.id) {
      return { error: `This test account signs on ${networkName}. Connect a wallet to send on the other chain.` };
    }
    if (planned.done || planned.calls.length === 0) {
      await rememberIntent(who.address, planned.intent, planned.id);
      refresh();
      redirect(planned.href ?? "/home");
    }
    await broadcastCalls(index, planned.calls);
    current = planned.intent;
  }
  return { error: "That payment took more steps than expected. Refresh and try again." };
}

function activityFrom(owner: string, intent: Intent, id?: string): ActivityRecord | null {
  const at = Math.floor(Date.now() / 1000);
  const base = { id: `app:${intent.ref}`, owner, at, asset: "usdcx" as const };
  if (intent.kind === "saving") {
    const amount = activityAmount(intent.amount, Boolean(intent.pay));
    return amount ? { ...base, title: "Saved to goal", detail: intent.name, direction: "in", amount, href: `/goals/${id ?? ""}` } : null;
  }
  if (intent.kind === "stream") {
    const amount = activityAmount(intent.amount, Boolean(intent.pay));
    return amount
      ? { ...base, title: intent.flowKind === "expense" ? "Expense" : "Streamed", detail: intent.name, direction: "out", amount, href: `/goals/${id ?? ""}` }
      : null;
  }
  if (intent.kind === "lock") {
    const amount = activityAmount(intent.amount, Boolean(intent.pay));
    return amount
      ? { ...base, title: "Locked", detail: intent.name, direction: "out", amount, asset: assetKind(intent.token) === "ethx" ? "ethx" : "usdcx", href: `/vaults/${id ?? ""}` }
      : null;
  }
  if (intent.kind === "deposit") {
    const amount = activityAmount(intent.amount, Boolean(intent.pay));
    return amount ? { ...base, title: "Added money", detail: "Wallet", direction: "in", amount, href: "/home" } : null;
  }
  if (intent.kind === "withdraw") {
    const amount = intent.receive ? pricedWei(intent.amount) : intent.amount;
    return amount ? { ...base, title: "Moved to wallet", detail: intent.receive ? intent.receive.toUpperCase() : "Vault", direction: "out", amount, href: "/home" } : null;
  }
  if (intent.kind === "send" && isSendAsset(intent.asset)) {
    const units = activityUnits(intent.asset, parseSendAmount(intent.asset, intent.amount));
    return { ...base, title: "Sent", detail: intent.label, direction: "out", amount: units.amount, asset: units.asset, href: "/home" };
  }
  if (intent.kind === "goal" && intent.fn === "topup") {
    const amount = activityAmount(intent.amount, Boolean(intent.pay));
    return amount ? { ...base, title: "Saved to goal", detail: "Top up", direction: "in", amount, href: `/goals/${intent.id}` } : null;
  }
  if (intent.kind === "goal" && intent.fn === "release") {
    const amount = wei(intent.amount);
    return amount ? { ...base, title: "Moved to idle", detail: "Goal", direction: "out", amount, href: `/goals/${intent.id}` } : null;
  }
  if (intent.kind === "lockAct" && intent.fn === "topup") {
    const amount = activityAmount(intent.amount, Boolean(intent.pay));
    return amount ? { ...base, title: "Locked", detail: "Top up", direction: "out", amount, href: `/vaults/${intent.id}` } : null;
  }
  if (intent.kind === "claim") {
    return { ...base, title: "Claimed G$", detail: "Daily UBI", direction: "in", amount: "0", href: "/home" };
  }
  if (intent.kind === "link") {
    return { ...base, title: "Linked a wallet", detail: shortAddress(intent.target), direction: "in", amount: "0", href: "/settings" };
  }
  if (intent.kind === "gdxSwap") {
    return {
      ...base,
      title: intent.side === "buy" ? "Bought G$" : "Sold G$",
      detail: "GoodDollar Reserve",
      direction: intent.side === "buy" ? "in" : "out",
      amount: "0",
      href: "/home/assets",
    };
  }
  return null;
}

async function handoff(intent: Intent): Promise<ActionState> {
  return handoffAs(await viewer(), intent);
}

async function handoffAs(who: Viewer, intent: Intent): Promise<ActionState> {
  if (who.method === "tester") throw new Error("This account signs on the server.");
  const ready = refIntent(intent);
  const step = await planIntent(who.address, ready);
  if (step.pending) return { error: "That transaction is still confirming. Refresh in a moment." };
  if (step.done || step.calls.length === 0) {
    await clearPendingCreation();
    await rememberIntent(who.address, step.intent, step.id);
    if (step.href) redirect(step.href);
    return null;
  }
  return signPayload(who, step.intent, step.calls, step.chainId);
}

async function actorForIntent(intent: Intent): Promise<Viewer> {
  if (intent.returnPath?.startsWith("/r/")) {
    const contributor = await contributeViewer();
    if (contributor) return contributor;
  }
  return viewer();
}

export async function continueIntent(intent: Intent): Promise<{ error?: string; href?: string; sign?: SignPayload }> {
  try {
    await requireTerms();
    const who = await actorForIntent(intent);
    if (who.method === "tester") return { error: "This session signs on the server. Reload and try again." };
    const step = await planIntent(who.address, intent);
    if (step.pending) return { error: "The transaction was sent, but the account has not caught up yet. Refresh in a moment." };
    if (step.done || step.calls.length === 0) {
      await clearPendingCreation();
      await rememberIntent(who.address, step.intent, step.id);
      refresh();
      return { href: step.href };
    }
    const signed = await signPayload(who, step.intent, step.calls, step.chainId);
    return signed?.sign ? { sign: signed.sign } : { error: "The wallet could not be asked to sign." };
  } catch (error) {
    return { error: explain(error) };
  }
}

function refresh() {
  revalidatePath("/", "layout");
}

function spoken(error: unknown): ActionState {
  if (typeof error === "object" && error !== null && "digest" in error && String((error as { digest?: unknown }).digest).startsWith("NEXT_REDIRECT")) {
    throw error;
  }
  const message = error instanceof Error ? error.message : "";
  if (/Failed query:|Connection terminated|MotherDuck is not configured|ENOENT|mkdir|\/var\/task|Jwt is expired|not authenticated/i.test(message)) {
    return { error: "The member directory is unavailable, so this cannot be saved right now." };
  }
  if (message && message.length < 180 && !message.includes("\n")) return { error: message };
  return { error: explain(error) };
}

async function requireTerms() {
  if (!(await acceptedTerms())) throw new Error("Accept the terms before you sign.");
}

export async function noteTerms() {
  await rememberTerms();
}

export async function acceptTerms() {
  await rememberTerms();
  refresh();
}

/** Resumes a creation the account left before signing. */
export async function resumePendingCreation(_prev: ActionState, _formData: FormData): Promise<ActionState> {
  try {
    await requireTerms();
    const who = await viewer();
    const saved = await pendingCreation();
    if (!saved || saved.owner.toLowerCase() !== who.address.toLowerCase()) return null;
    const { submitted: _sent, ...fresh } = saved.intent;
    if ((fresh.kind === "stream" || fresh.kind === "saving") && fresh.startAt) {
      const now = Math.floor(Date.now() / 1000);
      if (fresh.startAt <= now) fresh.startAt = now + 300;
    }
    return await handoffAs(who, { ...fresh, resumed: true } as Intent);
  } catch (error) {
    rethrowRedirect(error);
    return { error: explain(error) };
  }
}

export async function dismissPendingCreation(): Promise<void> {
  await clearPendingCreation();
  refresh();
}

/** How long the plan and the wallet round trip took, for one sign attempt. */
export async function reportSignTiming(timing: Record<string, string | number | boolean>) {
  const who = await viewer();
  captureServerEvent(who.address, "sign_timing", timing);
}

export async function enterApp(formData: FormData) {
  if (String(formData.get("terms")) !== "yes") throw new Error("Accept the terms before you sign.");
  await rememberTerms();
  await rememberTester(0);
  redirect("/home");
}

export async function lookUpEmail(email: string, known: string[]) {
  return hintForEmail(email, Array.isArray(known) ? known : []);
}

export type LookupState = { error?: string; name?: string; address?: string; query?: string } | null;

export async function lookupAccount(_prev: LookupState, formData: FormData): Promise<LookupState> {
  const query = String(formData.get("who") ?? "").trim();
  try {
    await requireTerms();
    const found = await findAccount(query);
    return { name: found.name, address: found.address, query };
  } catch (error) {
    return { error: error instanceof Error && error.message.length < 180 && !error.message.includes("\n") ? error.message : explain(error), query };
  }
}

export async function openSession(address: string, method: "passkey" | "wallet", label: string) {
  if ((method !== "passkey" && method !== "wallet") || !isAddress(address)) {
    throw new Error("That sign-in could not be saved.");
  }
  await requireTerms();
  const account = getAddress(address);
  let shown = label.trim().slice(0, 32);
  if (!chosenName(shown)) shown = (await knownDisplayName(account)) ?? shown;
  else shown = (await codedDisplayName(account, shown)) ?? shown;
  await rememberWallet(account, method, shown);
  if (chosenName(shown)) await keepDisplayName(account, shown);
  redirect("/home");
}

/** Connect an external wallet on a public receive page without touching the passkey/app session. */
export async function openContributeSession(address: string, method: "passkey" | "wallet", label: string) {
  if (method !== "wallet" || !isAddress(address)) {
    throw new Error("Connect an external wallet to contribute.");
  }
  await requireTerms();
  const account = getAddress(address);
  await rememberContributeWallet(account);
  return { address: account, name: label.trim().slice(0, 32) || "Wallet" };
}

/** Price a USD face into G$ units for public receive (UI preview + send sizing). */
export async function quoteContributeGdx(usd: string): Promise<{ gdx?: string; error?: string }> {
  try {
    const clean = usd.replace(/,/g, "").trim();
    if (!moneyOk(clean)) return { error: "Enter a USD amount." };
    const { formatUnits } = await import("viem");
    const { superForUsd } = await import("@/lib/funding");
    const gdx = formatUnits(await superForUsd(clean, "gdx"), 18);
    const trimmed = gdx.replace(/(\.\d*?[1-9])0+$/, "$1").replace(/\.0+$/, "");
    return { gdx: trimmed };
  } catch (error) {
    return { error: error instanceof Error ? error.message.slice(0, 120) : "The G$ price is not available." };
  }
}

/** Public balances for contribute token picks (injected / WalletConnect wallet). */
export async function readContributeBalances(
  owner: string,
  assets: string[],
): Promise<{ rows?: { asset: string; label: string; network: string; balance: string }[]; error?: string }> {
  try {
    if (!isAddress(owner)) return { error: "Connect a wallet first." };
    const { walletBalance, sendRoute } = await import("@/lib/send");
    const { formatAmount } = await import("@/lib/pay-math");
    const address = getAddress(owner);
    const wanted = assets.filter(isSendAsset);
    const rows = await Promise.all(
      wanted.map(async (asset) => {
        const balance = await walletBalance(address, asset);
        const route = sendRoute(asset);
        const digits = asset === "celo-gdx" ? 4 : 2;
        return {
          asset,
          label: route.label,
          network: route.network,
          balance: formatAmount(balance, sendDecimals(asset), digits),
        };
      }),
    );
    return { rows };
  } catch (error) {
    return { error: error instanceof Error ? error.message.slice(0, 120) : "Balances could not be loaded." };
  }
}

export async function saveDisplayName(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const who = await viewer();
    const next = await codedDisplayName(who.address, String(formData.get("name") ?? ""));
    if (!next) return { error: "Enter a name to continue." };
    await rememberName(next);
    await keepDisplayName(who.address, next);
    refresh();
    return null;
  } catch (error) {
    return spoken(error);
  }
}

export async function skipDisplayName() {
  await dismissNamePrompt();
  refresh();
}

export async function signOut() {
  await clearSession();
  redirect("/");
}

export async function switchAccount(formData: FormData) {
  const index = Number(formData.get("index"));
  await rememberTester(index);
  refresh();
}

export async function setCurrency(formData: FormData) {
  await rememberCurrency(String(formData.get("currency") ?? "fusdcx"));
  refresh();
}

export async function rememberPlace(country: string) {
  if (!/^[A-Za-z]{2}$/.test(country)) return;
  if (await currencyChoice()) return;
  const code = currencyForCountry(country);
  if (!code) return;
  await rememberCurrency(code);
}

const FLOW_MIN = 60;
const LOCK_MIN = 3600;
const MAX_SPAN = 30 * 365 * 86400;

function readSpan(formData: FormData, min: number): number {
  const duration = Number(formData.get("duration"));
  if (!Number.isInteger(duration) || duration < min || duration > MAX_SPAN) {
    throw new Error(min >= 3600 ? "Pick a day at least an hour from now, and no more than 30 years away." : "Pick a later day. The contract needs at least a minute, and no more than 30 years.");
  }
  return duration;
}

function readStart(formData: FormData): number | { error: string } {
  const startAt = Number(formData.get("startAt") ?? "0");
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isInteger(startAt) || startAt < 0 || (startAt !== 0 && (startAt < now - 120 || startAt > now + MAX_SPAN))) {
    return { error: "Pick a start date from today onward." };
  }
  return startAt;
}

export async function createSaving(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const start = readStart(formData);
  if (typeof start !== "number") return start;
  try {
    await requireTerms();
    const who = await viewer();
    const duration = readSpan(formData, FLOW_MIN);
    const sendTo = String(formData.get("recipient") ?? "");
    if (sendTo && sendTo.toLowerCase() !== who.address.toLowerCase()) {
      return { error: "A saving stays in your vault. Use Expense to pay another wallet." };
    }
    const names = await flowNames(networkField(formData), who.address, [1]);
    const name = filledName(String(formData.get("name") ?? ""), "saving", names);
    const pay = payField(formData);
    const amount = pay ? await usdField(formData) : await quotedAmount(String(formData.get("amount") ?? ""));
    const description = String(formData.get("description") ?? "").trim().slice(0, 280);
    const intent = refIntent({
      kind: "saving" as const,
      name,
      amount,
      duration,
      description,
      frequency: inferFrequency(duration),
      startedAt: Math.floor(Date.now() / 1000),
      startAt: start,
      pay,
      network: networkField(formData),
      ref: "",
    });
    await captureServerEvent(who.address, "saving_creation_started", { network: intent.network, has_external_payment: Boolean(pay) });
    if (who.method === "tester") {
      if (pay || intent.network !== appGroupNet()) return await finishTester(intent);
      const id = await openSaving(await accountIndex(), { name, amount, target: "", duration, startAt: start });
      await rememberIntent(who.address, intent, id);
      refresh();
      redirect(`/goals/${id}?fresh=1`);
    }
    return await handoff(intent);
  } catch (error) {
    rethrowRedirect(error);
    return { error: explain(error) };
  }
}

export async function createStream(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const start = readStart(formData);
  if (typeof start !== "number") return start;
  const startAt = start;
  const now = Math.floor(Date.now() / 1000);
  try {
    await requireTerms();
    const who = await viewer();
    const duration = readSpan(formData, FLOW_MIN);
    const flowKind = formData.get("kind") === "expense" ? "expense" : "flow";
    const names = await flowNames(networkField(formData), who.address, [flowKind === "expense" ? 0 : 2]);
    const name = filledName(String(formData.get("name") ?? ""), flowKind, names);
    const pay = payField(formData);
    const amount = pay ? await usdField(formData) : await quotedAmount(String(formData.get("amount") ?? ""));
    const description = String(formData.get("description") ?? "").trim().slice(0, 280);
    const intent = refIntent({
      kind: "stream" as const,
      name,
      amount,
      duration,
      flowKind,
      recipient: String(formData.get("recipient") ?? who.address),
      startAt,
      description,
      frequency: inferFrequency(duration),
      startedAt: now,
      pay,
      network: networkField(formData),
      ref: "",
    });
    await captureServerEvent(who.address, "stream_creation_started", { network: intent.network, stream_type: flowKind, has_external_payment: Boolean(pay) });
    if (who.method === "tester") {
      if (pay || intent.network !== appGroupNet()) return await finishTester(intent);
      const id = await openStream(await accountIndex(), {
        name,
        amount,
        duration,
        kind: flowKind,
        recipient: intent.recipient as Address,
        startAt,
      });
      await rememberIntent(who.address, intent, id);
      refresh();
      redirect(`/goals/${id}?fresh=1`);
    }
    return await handoff(intent);
  } catch (error) {
    rethrowRedirect(error);
    return { error: explain(error) };
  }
}

export async function createLock(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    await requireTerms();
    const who = await viewer();
    const duration = readSpan(formData, LOCK_MIN);
    const pay = payField(formData);
    const network = networkField(formData);
    const token = pay ? vaultSite(network).fusdcx : String(formData.get("token") ?? "");
    const amount = pay ? await usdField(formData) : await quotedAmount(String(formData.get("amount") ?? ""));
    const name = pay ? "USD" : String(formData.get("name") ?? "USD");
    const intent = refIntent({
      kind: "lock" as const,
      token,
      name,
      amount,
      duration,
      earnYield: formData.get("yield") === "on",
      startedAt: Math.floor(Date.now() / 1000),
      pay,
      network,
      ref: "",
    });
    await captureServerEvent(who.address, "lock_creation_started", { network, has_external_payment: Boolean(pay), earns_yield: intent.earnYield });
    await logPostHogInfo("Lock creation started", { action: "lock_creation", network, has_external_payment: Boolean(pay), earns_yield: intent.earnYield });
    if (who.method === "tester") {
      if (pay || network !== appGroupNet()) return await finishTester(intent);
      const id = await openLock(await accountIndex(), {
        name,
        amount,
        target: "",
        duration,
        earnYield: intent.earnYield,
        token: isAddress(token) ? getAddress(token) : undefined,
      });
      await rememberIntent(who.address, intent, id);
      refresh();
      redirect(id ? `/vaults/${id}?fresh=1` : "/vaults");
    }
    return await handoff(intent);
  } catch (error) {
    rethrowRedirect(error);
    return { error: explain(error) };
  }
}

export async function addMoney(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    await requireTerms();
    const who = await viewer();
    const pay = payField(formData);
    const network = networkField(formData);
    const amount = pay ? await usdField(formData) : await quotedAmount(String(formData.get("amount") ?? ""));
    const intent = refIntent({
      kind: "deposit" as const,
      token: vaultSite(network).fusdcx,
      amount,
      pay,
      network,
      ref: "",
    });
    await captureServerEvent(who.address, "deposit_started", { network, has_external_payment: Boolean(pay) });
    await logPostHogInfo("Deposit started", { action: "deposit", network, has_external_payment: Boolean(pay) });
    if (who.method === "tester") {
      if (pay || network !== appGroupNet()) return await finishTester(intent);
      const { depositIdle } = await import("@/lib/protocol");
      await depositIdle(await accountIndex(), amount);
      await rememberIntent(who.address, intent);
      refresh();
      redirect("/home");
    }
    return await handoff(intent);
  } catch (error) {
    rethrowRedirect(error);
    return { error: explain(error) };
  }
}

export async function createDraft(_prev: ActionState, formData: FormData): Promise<ActionState> {
  let id = "";
  try {
    const who = await viewer();
    const network = String(formData.get("network") ?? "");
    const token = String(formData.get("token") ?? "usd");
    id = await openDraft({
      name: String(formData.get("name") ?? ""),
      description: String(formData.get("description") ?? ""),
      contribution: String(formData.get("contribution") ?? ""),
      cycles: Number(formData.get("cycles") ?? "4"),
      cycle: String(formData.get("cycle") ?? ""),
      days: String(formData.get("days") ?? ""),
      plain: String(formData.get("payout") ?? "") === "plain",
      network,
      token,
    });
    await captureServerEvent(who.address, "group_draft_created", { network, token, uses_streaming_payout: String(formData.get("payout") ?? "") !== "plain" });
  } catch (error) {
    return spoken(error);
  }
  refresh();
  redirect(`/groups/draft/${id}`);
}

export async function saveDraft(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const id = String(formData.get("id") ?? "");
  try {
    await updateDraft(id, {
      name: String(formData.get("name") ?? ""),
      description: String(formData.get("description") ?? ""),
      contribution: String(formData.get("contribution") ?? ""),
      cycles: Number(formData.get("cycles") ?? "4"),
      cycle: String(formData.get("cycle") ?? ""),
      days: String(formData.get("days") ?? ""),
      plain: String(formData.get("payout") ?? "") === "plain",
      network: String(formData.get("network") ?? ""),
      token: String(formData.get("token") ?? "usd"),
    });
  } catch (error) {
    return spoken(error);
  }
  refresh();
  redirect(`/groups/draft/${id}`);
}

export async function saveGroupName(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const id = String(formData.get("id") ?? "");
  try {
    await renameGroup(id, String(formData.get("name") ?? ""), String(formData.get("description") ?? ""));
  } catch (error) {
    return spoken(error);
  }
  refresh();
  redirect(`/groups/${id}`);
}

export async function joinGroup(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const found = await findGroupCode(String(formData.get("code") ?? ""));
    if (!found) return { error: "No group uses that code." };
    redirect(found.href);
  } catch (error) {
    rethrowRedirect(error);
    return spoken(error);
  }
}

export async function addMember(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    await addDraftMember(String(formData.get("id") ?? ""), String(formData.get("who") ?? ""));
  } catch (error) {
    return spoken(error);
  }
  refresh();
  return null;
}

export async function moveMember(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const dir = formData.get("dir") === "up" ? -1 : 1;
    await moveDraftMember(String(formData.get("id") ?? ""), Number(formData.get("from")), dir);
  } catch (error) {
    return spoken(error);
  }
  refresh();
  return null;
}

export async function removeMember(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    await removeDraftMember(String(formData.get("id") ?? ""), String(formData.get("address") ?? ""));
  } catch (error) {
    return spoken(error);
  }
  refresh();
  return null;
}

export async function applyJoin(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const who = await viewer();
    await applyToDraft(String(formData.get("id") ?? ""));
    await captureServerEvent(who.address, "group_join_application_submitted");
  } catch (error) {
    return spoken(error);
  }
  refresh();
  return null;
}

export async function acceptJoin(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    await acceptApplicant(String(formData.get("id") ?? ""), String(formData.get("address") ?? ""));
  } catch (error) {
    return spoken(error);
  }
  refresh();
  return null;
}

export async function declineJoin(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    await declineApplicant(String(formData.get("id") ?? ""), String(formData.get("address") ?? ""));
  } catch (error) {
    return spoken(error);
  }
  refresh();
  return null;
}

export async function toggleApplications(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    await setDraftOpen(String(formData.get("id") ?? ""), formData.get("open") === "yes");
  } catch (error) {
    return spoken(error);
  }
  refresh();
  return null;
}

export async function removeDraft(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    await deleteDraft(String(formData.get("id") ?? ""));
  } catch (error) {
    return spoken(error);
  }
  refresh();
  redirect("/groups");
}

export async function startDraft(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    await requireTerms();
    const who = await viewer();
    const draftId = String(formData.get("id") ?? "");
    await captureServerEvent(who.address, "group_start_started");
    if (who.method === "tester") {
      const chainId = await launchDraft(draftId);
      refresh();
      redirect(chainId ? `/groups/${chainId}` : "/groups");
    }
    return await handoff(refIntent(await groupCreateIntent(draftId)));
  } catch (error) {
    return spoken(error);
  }
}

export async function moveTurn(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    await requireTerms();
    const who = await viewer();
    const id = String(formData.get("id"));
    const from = Number(formData.get("from"));
    const dir = formData.get("dir") === "up" ? -1 : 1;
    if (who.method === "tester") {
      const group = parseGroupKey(id);
      if (group.net !== appGroupNet()) {
        return { error: `This test account signs on ${groupNetLabel(appGroupNet())}. Connect a wallet to act on ${groupNetLabel(group.net)}.` };
      }
      await shiftPayout(await accountIndex(), group.id, from, dir);
      refresh();
      return null;
    }
    return await handoff(refIntent({ kind: "payout", id, from, dir, ref: "" }));
  } catch (error) {
    return spoken(error);
  }
}

export async function useMyPhone(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    await requireTerms();
    const who = await viewer();
    const id = String(formData.get("id"));
    const address = String(formData.get("address") ?? "");
    const phone = isAddress(address) ? await phoneFor(address as Address) : "";
    if (who.method === "tester") {
      const group = parseGroupKey(id);
      if (group.net !== appGroupNet()) {
        return { error: `This test account signs on ${groupNetLabel(appGroupNet())}. Connect a wallet to act on ${groupNetLabel(group.net)}.` };
      }
      await linkPhone(await accountIndex(), group.id, phone);
      refresh();
      return null;
    }
    return await handoff(refIntent({ kind: "phone", id, phone, ref: "" }));
  } catch (error) {
    return spoken(error);
  }
}

export async function addPhone(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    await savePhone(String(formData.get("phone") ?? ""));
  } catch (error) {
    return spoken(error);
  }
  refresh();
  return { saved: true };
}

export async function removePhone(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    await dropPhone(String(formData.get("phone") ?? ""));
  } catch (error) {
    return spoken(error);
  }
  refresh();
  return { saved: true };
}

export async function keepEmail(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    await saveEmail(String(formData.get("email") ?? ""));
  } catch (error) {
    return spoken(error);
  }
  refresh();
  return { saved: true };
}

export async function keepIdentity(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    await saveIdentity({
      memberCode: String(formData.get("memberCode") ?? ""),
      idStatus: String(formData.get("idStatus") ?? ""),
      kinName: String(formData.get("kinName") ?? ""),
      kinContact: String(formData.get("kinContact") ?? ""),
    });
  } catch (error) {
    return spoken(error);
  }
  refresh();
  return { saved: true };
}

export async function keepPassword(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    await savePassword(String(formData.get("password") ?? ""));
  } catch (error) {
    return spoken(error);
  }
  refresh();
  return { saved: true };
}

export async function doAddFunds(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    await requireTerms();
    const who = await viewer();
    const id = String(formData.get("id") ?? "");
    const pay = payField(formData);
    const crossed = wrongChain(id, formData);
    if (crossed) return { error: crossed };
    const amount = pay ? await usdField(formData) : await quotedAmount(String(formData.get("amount") ?? ""));
    const [data, notes] = await Promise.all([loadPortfolio(who), goalNotes(who.address)]);
    const flow = data.flows.find((item) => item.id === id);
    if (flow?.kind === "saving" && notes[id]?.paused) {
      return { error: "This saving goal is paused. Resume it to add money." };
    }
    const intent = refIntent({ kind: "goal" as const, fn: "topup" as const, id, amount, pay, ref: "" });
    if (who.method === "tester") {
      if (pay || parseGroupKey(id).net !== appGroupNet()) return await finishTester(intent);
      await addToGoal(await accountIndex(), parseGroupKey(id).id, amount);
      await rememberIntent(who.address, intent);
      refresh();
      return null;
    }
    return await handoff(intent);
  } catch (error) {
    rethrowRedirect(error);
    return { error: explain(error) };
  }
}

export async function doRelease(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    await requireTerms();
    const who = await viewer();
    const id = String(formData.get("id") ?? "");
    const amount = await quotedAmount(String(formData.get("amount") ?? ""));
    const intent = refIntent({ kind: "goal" as const, fn: "release" as const, id, amount, ref: "" });
    if (who.method === "tester") {
      if (parseGroupKey(id).net !== appGroupNet()) return await finishTester(intent);
      await releaseGoal(await accountIndex(), parseGroupKey(id).id, amount);
      await rememberIntent(who.address, intent);
      refresh();
      return null;
    }
    return await handoff(intent);
  } catch (error) {
    return { error: explain(error) };
  }
}

export async function doVault(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const fn = String(formData.get("fn")) as "pause" | "resume" | "cancel" | "settle" | "withdraw" | "start";
  const raw = String(formData.get("id") ?? "0");
  try {
    await requireTerms();
    const who = await viewer();
    if (fn === "pause" || fn === "resume") {
      const data = await loadPortfolio(who);
      const flow = data.flows.find((item) => item.id === raw);
      if (flow?.kind === "saving") {
        await patchGoalNote(who.address, raw, { paused: fn === "pause" });
        refresh();
        return null;
      }
    }
    const intent = refIntent(
      fn === "withdraw"
        ? { kind: "withdraw" as const, amount: raw, ref: "" }
        : { kind: "goal" as const, fn, id: raw, amount: "", ref: "" },
    );
    if (who.method === "tester") {
      if (fn !== "withdraw" && parseGroupKey(raw).net !== appGroupNet()) return await finishTester(intent);
      await vaultCall(await accountIndex(), fn, fn === "withdraw" ? BigInt(raw) : parseGroupKey(raw).id);
      if (fn === "withdraw") await rememberIntent(who.address, intent);
      refresh();
      return null;
    }
    return await handoff(intent);
  } catch (error) {
    return { error: explain(error) };
  }
}

export async function doLockTop(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    await requireTerms();
    const who = await viewer();
    const id = String(formData.get("id") ?? "");
    const pay = payField(formData);
    const crossed = wrongChain(id, formData);
    if (crossed) return { error: crossed };
    const data = await loadPortfolio(who);
    const lock = data.locks.find((item) => item.id === id);
    const amount = pay ? await usdField(formData) : await quotedAmount(String(formData.get("amount") ?? ""), lock ? assetKind(lock.token) === "ethx" : false);
    const intent = refIntent({ kind: "lockAct" as const, fn: "topup" as const, id, amount, pay, ref: "" });
    if (who.method === "tester") {
      if (pay || parseGroupKey(id).net !== appGroupNet()) return await finishTester(intent);
      await lockTopUp(await accountIndex(), parseGroupKey(id).id, amount);
      await rememberIntent(who.address, intent);
      refresh();
      return null;
    }
    return await handoff(intent);
  } catch (error) {
    rethrowRedirect(error);
    return { error: explain(error) };
  }
}

export async function doBreak(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    await requireTerms();
    const who = await viewer();
    const id = String(formData.get("id") ?? "");
    const intent = refIntent({ kind: "lockAct" as const, fn: "break" as const, id, amount: "", ref: "" });
    if (who.method === "tester") {
      if (parseGroupKey(id).net !== appGroupNet()) return await finishTester(intent);
      await lockBreak(await accountIndex(), parseGroupKey(id).id);
      refresh();
      redirect("/vaults");
    }
    return await handoff(intent);
  } catch (error) {
    return { error: explain(error) };
  }
}

export async function doMature(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    await requireTerms();
    const who = await viewer();
    const id = String(formData.get("id") ?? "");
    const intent = refIntent({ kind: "lockAct" as const, fn: "mature" as const, id, amount: "", ref: "" });
    if (who.method === "tester") {
      if (parseGroupKey(id).net !== appGroupNet()) return await finishTester(intent);
      await lockMature(await accountIndex(), parseGroupKey(id).id);
      refresh();
      redirect("/vaults");
    }
    return await handoff(intent);
  } catch (error) {
    return { error: explain(error) };
  }
}

export async function doGroup(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const fn = String(formData.get("fn")) as
    | "postCollateral"
    | "start"
    | "contribute"
    | "exitBeforeStart"
    | "cancelBeforeStart"
    | "claimCollateral";
  try {
    await requireTerms();
    const who = await viewer();
    const id = String(formData.get("id") ?? "");
    const pay = payField(formData);
    const crossed = wrongChain(id, formData);
    if (crossed) return { error: crossed };
    const intent = refIntent({ kind: "group" as const, fn, id, pay, ref: "" });
    if (who.method === "tester") {
      if (pay) return await finishTester(intent);
      const group = parseGroupKey(id);
      if (group.net !== appGroupNet()) {
        return { error: `This test account signs on ${groupNetLabel(appGroupNet())}. Connect a wallet to act on ${groupNetLabel(group.net)}.` };
      }
      await groupAct(await accountIndex(), group.id, fn);
      refresh();
      return null;
    }
    return await handoff(intent);
  } catch (error) {
    rethrowRedirect(error);
    return { error: explain(error) };
  }
}

export async function saveGoalDetails(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const who = await viewer();
    const id = String(formData.get("id") ?? "");
    const description = String(formData.get("description") ?? "").trim().slice(0, 280);
    const frequency = String(formData.get("frequency") ?? "Monthly");
    if (!["Once", "Daily", "Weekly", "Monthly", "Yearly"].includes(frequency)) {
      return { error: "Pick a frequency." };
    }
    await patchGoalNote(who.address, id, { description, frequency: frequency as "Once" | "Daily" | "Weekly" | "Monthly" | "Yearly" });
  } catch (error) {
    return { error: explain(error) };
  }
  refresh();
  return null;
}

function sendAssetField(value: string): SendAsset {
  if (!isSendAsset(value)) throw new Error("Pick a token.");
  return value;
}

export async function sendFunds(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    await requireTerms();
    const who = await viewer();
    const asset = sendAssetField(String(formData.get("asset") ?? ""));
    const amount = String(formData.get("amount") ?? "");
    parseSendAmount(asset, amount);
    const contact = String(formData.get("who") ?? "").trim();
    let to: Address;
    let label: string;
    if (contact) {
      const found = await findAccount(contact);
      to = found.address;
      label = found.name.slice(0, 64);
    } else {
      const raw = String(formData.get("to") ?? "").trim();
      if (!isAddress(raw)) return { error: "Enter a wallet address." };
      to = getAddress(raw);
      if (to.toLowerCase() === who.address.toLowerCase()) return { error: "That address is this account." };
      label = shortAddress(to);
    }
    const intent = refIntent({ kind: "send" as const, asset, amount: amount.replace(/,/g, "").trim(), to, label, ref: "" });
    await captureServerEvent(who.address, "funds_send_started", { asset, recipient_type: contact ? "saved_contact" : "wallet_address" });
    await logPostHogInfo("Funds send started", { action: "funds_send", asset, recipient_type: contact ? "saved_contact" : "wallet_address" });
    if (who.method === "tester") return await finishTester(intent);
    return await handoff(intent);
  } catch (error) {
    rethrowRedirect(error);
    return spoken(error);
  }
}

export async function withdrawUsd(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    await requireTerms();
    const who = await viewer();
    const amount = await usdField(formData);
    const receive = readReceive(String(formData.get("receive") ?? "usdc"));
    const intent = refIntent({ kind: "withdraw" as const, amount, receive, ref: "" });
    await captureServerEvent(who.address, "funds_withdrawal_started", { receive_asset: receive });
    if (who.method === "tester") return await finishTester(intent);
    return await handoff(intent);
  } catch (error) {
    rethrowRedirect(error);
    return { error: explain(error) };
  }
}

export async function topCeloIfNeeded() {
  const who = await viewer();
  const { topCeloFaucet } = await import("@/lib/good-faucet");
  return topCeloFaucet(who.address);
}

export async function topVerifiedCelo(address: string) {
  await viewer();
  if (!isAddress(address)) return "error" as const;
  const { topCeloFaucet } = await import("@/lib/good-faucet");
  return topCeloFaucet(getAddress(address));
}

export async function askCeloFaucet() {
  await requireTerms();
  const who = await viewer();
  const { requestCeloFaucet } = await import("@/lib/good-faucet");
  return requestCeloFaucet(who.address);
}

export async function linkWallet(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    await requireTerms();
    const who = await viewer();
    const target = String(formData.get("target") ?? "").trim();
    if (!isAddress(target)) return { error: "Enter the wallet to attach." };
    const intent = refIntent({ kind: "link" as const, target: getAddress(target), ref: "" });
    if (who.method === "tester") return await finishTester(intent);
    return await handoff(intent);
  } catch (error) {
    rethrowRedirect(error);
    return spoken(error);
  }
}

export async function swapGdx(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    await requireTerms();
    const who = await viewer();
    const { isGdxSide } = await import("@/lib/gdx-reserve");
    const { isGdxVia, gdxViaSend } = await import("@/lib/gdx-route");
    const side = String(formData.get("side") ?? "");
    if (!isGdxSide(side)) return { error: "Pick buy or sell." };
    const viaRaw = String(formData.get("via") ?? "usdm");
    if (!isGdxVia(viaRaw)) return { error: "Pick a token." };
    const amount = String(formData.get("amount") ?? "");
    parseSendAmount(side === "buy" ? gdxViaSend(viaRaw) : "celo-gdx", amount);
    const intent = refIntent({ kind: "gdxSwap" as const, side, via: viaRaw, amount: amount.replace(/,/g, "").trim(), ref: "" });
    await captureServerEvent(who.address, "gdx_swap_started", { side, via: viaRaw });
    if (who.method === "tester") return await finishTester(intent);
    return await handoff(intent);
  } catch (error) {
    rethrowRedirect(error);
    return spoken(error);
  }
}

export async function previewGdxSwap(input: { side: string; amount: string; via?: string }): Promise<{ out?: string; outLabel?: string; error?: string }> {
  try {
    await viewer();
    const { formatAmount } = await import("@/lib/pay-math");
    const { isGdxSide } = await import("@/lib/gdx-reserve");
    const { gdxViaSend, gdxVias, quoteGdxTrade, readGdxVia } = await import("@/lib/gdx-route");
    if (!isGdxSide(input.side)) return { error: "Pick buy or sell." };
    const via = readGdxVia(input.via || "usdm");
    const amount = parseSendAmount(input.side === "buy" ? gdxViaSend(via) : "celo-gdx", input.amount);
    const quoted = await quoteGdxTrade(input.side, via, amount);
    const outLabel = input.side === "buy" ? "G$" : gdxVias.find((row) => row.id === via)?.label ?? "USDm";
    const scale = input.side === "buy" || via === "usdm" || via === "celo" ? 18 : 6;
    const digits = input.side === "buy" ? 4 : scale === 6 ? 2 : 6;
    return { out: formatAmount(quoted.amountOut, scale, digits), outLabel };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "The quote failed." };
  }
}

export async function claimUbi(_prev: ActionState, _formData: FormData): Promise<ActionState> {
  try {
    await requireTerms();
    const who = await viewer();
    const intent = refIntent({ kind: "claim" as const, ref: "" });
    await captureServerEvent(who.address, "ubi_claim_started");
    if (who.method === "tester") return await finishTester(intent);
    return await handoff(intent);
  } catch (error) {
    rethrowRedirect(error);
    return spoken(error);
  }
}

export async function previewDeposit(input: { pay: string; usd: string }): Promise<{ preview?: DepositPreview; error?: string }> {
  try {
    const who = await viewer();
    const { depositPreview } = await import("@/lib/funding");
    return { preview: await depositPreview(who.address, readPay(input.pay), input.usd) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "The quote failed." };
  }
}

export async function previewPay(input: {
  pay: string;
  usd?: string;
  superWei?: string;
  mode: "vault" | "wallet" | "stream";
  duration?: number;
  protocolOnTop?: boolean;
  full?: boolean;
  network?: string;
}): Promise<{ lines: { label: string; value: string }[]; error?: string }> {
  try {
    const who = await viewer();
    const pay = readPay(input.pay);
    const quote = await loadQuote();
    const typed = input.usd?.replace(/,/g, "").trim();
    const usd = typed && pay !== "gdx" ? usdFromLocal(typed, quote) : typed;
    const covered = input.full ? 0n : input.mode === "wallet" ? await walletSuper(who.address) : await idleSuper(who.address);
    const lines = await previewLines({
      pay,
      usd,
      superWei: input.superWei,
      mode: input.mode,
      duration: input.duration,
      protocolOnTop: input.protocolOnTop,
      coveredWei: covered.toString(),
      full: input.full,
      network: input.network,
    });
    return { lines: lines.map((line) => ({ ...line, value: localizeDollars(line.value, quote) })) };
  } catch (error) {
    const message = error instanceof Error ? error.message : "The quote failed.";
    if (message.includes("Cannot decode zero data") || message.includes("viem@")) return { lines: [] };
    const quote = await loadQuote().catch(() => null);
    const gdx = input.pay === "gdx";
    const friendly = gdx && message === "Enter the amount in USD." ? "Enter the amount in G$." : quote && message === "Enter the amount in USD." ? `Enter the amount in ${quote.unit}.` : message;
    return { lines: [], error: friendly };
  }
}

export async function freshPayChoices() {
  try {
    const who = await viewer();
    const { loadPayChoices } = await import("@/lib/holdings");
    return await loadPayChoices(who.address);
  } catch {
    return [];
  }
}

export async function watchWallet(): Promise<{ stamp?: string; error?: string }> {
  try {
    const who = await viewer();
    return { stamp: await walletStamp(who.address) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "The wallet could not be read." };
  }
}

export async function noteWalletChange() {
  revalidatePath("/", "layout");
}

export async function saveOnboardingStep(step: number) {
  try {
    await saveTourStep(step);
  } catch {
    // Tour progress stays on the device if the directory is down.
  }
}

export async function skipOnboarding() {
  try {
    await skipTour();
  } catch {
    // Skip still closes the overlay even if the row did not save.
  }
  refresh();
}

export async function finishOnboarding() {
  try {
    await finishTour();
  } catch {
    // Finish still closes the overlay even if the row did not save.
  }
  refresh();
}

export async function restartOnboarding() {
  try {
    await restartTourRecord();
  } catch {
    // Send them home anyway. The tour stays off if the row did not save.
  }
  refresh();
  redirect("/home");
}

export async function previewReceive(input: { usd: string; receive: string }): Promise<{ lines: { label: string; value: string }[]; error?: string }> {
  try {
    const quote = await loadQuote();
    const lines = await previewWithdraw(usdFromLocal(input.usd, quote), readReceive(input.receive));
    return { lines: lines.map((line) => ({ ...line, value: localizeDollars(line.value, quote) })) };
  } catch (error) {
    const message = error instanceof Error ? error.message : "The quote failed.";
    const quote = await loadQuote().catch(() => null);
    return { lines: [], error: quote && message === "Enter the amount in USD." ? `Enter the amount in ${quote.unit}.` : message };
  }
}

async function requireContributor(): Promise<Viewer> {
  await requireTerms();
  const who = await contributeViewer();
  if (!who || who.method !== "wallet") throw new Error("Connect a wallet to contribute.");
  return who;
}

function receiveReturnPath(identifier: string, kind: "once" | "stream") {
  const slug = encodeURIComponent(identifier.trim());
  return `/r/${slug}?ok=${kind}`;
}

/** One-time contribution on a public receive link. Uses ERC-20 / native transfer — never creates a stream. */
export async function contributeOnce(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const who = await requireContributor();
    const identifier = String(formData.get("identifier") ?? "").trim();
    const resolved = await resolveReceiveIdentifier(identifier);
    if (resolved.status === "invalid" || resolved.status === "not_found") return { error: resolved.reason };
    if (resolved.status === "disabled") return { error: resolved.reason };
    if (!resolved.config.onceEnabled) return { error: "One-time contributions are turned off for this link." };

    const asset = sendAssetField(String(formData.get("asset") ?? ""));
    const amountRaw = String(formData.get("amount") ?? "");
    const usdAmount = clampOnceAmount(amountRaw, resolved.config);
    if (!usdAmount) {
      const min = String(onceMinimum(resolved.config));
      const max = resolved.config.onceMax ? ` and at most ${resolved.config.onceMax}` : "";
      return { error: `Enter an amount of at least ${min}${max}.` };
    }

    // UI amounts are USD. Stables are 1:1; G$ must be priced into token units.
    let payAmount = usdAmount;
    let receiveUsd: string | undefined;
    if (asset === "celo-gdx") {
      const { formatUnits } = await import("viem");
      const { superForUsd } = await import("@/lib/funding");
      payAmount = formatUnits(await superForUsd(usdAmount, "gdx"), 18);
      receiveUsd = usdAmount;
    }
    parseSendAmount(asset, payAmount);

    const route = sendRoute(asset);
    const net: "base" | "celo" = /celo/i.test(route.network) ? "celo" : "base";
    if (resolved.config.networks.length > 0 && !resolved.config.networks.includes(net)) {
      return { error: `This link only accepts contributions on ${resolved.config.networks.join(" and ")}.` };
    }
    if (resolved.config.tokens.length > 0 && !resolved.config.tokens.includes(asset)) {
      return { error: "That token is not accepted on this receive link." };
    }

    const to = resolved.payTo;
    if (to.toLowerCase() === who.address.toLowerCase()) return { error: "You cannot contribute to your own wallet." };

    const anonymous = resolved.config.anonymousOk && formData.get("anonymous") === "on";
    const message = resolved.config.messagesOk ? String(formData.get("message") ?? "").trim().slice(0, 280) : "";
    const label = resolved.profile.name.slice(0, 64) || shortAddress(to);
    const intent = refIntent({
      kind: "send" as const,
      asset,
      amount: payAmount,
      to,
      label,
      ref: "",
      returnPath: receiveReturnPath(identifier, "once"),
      receiveUsd,
    });

    await captureServerEvent(who.address, "receive_once_started", {
      recipient: to,
      asset,
      anonymous,
      has_message: Boolean(message),
    });

    if (who.method === "tester") return await finishTester(intent);
    return await handoffAs(who, intent);
  } catch (error) {
    rethrowRedirect(error);
    return spoken(error);
  }
}

/** Continuous stream contribution on a public receive link (expense flow via FlowVault). */
export async function contributeStream(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const who = await requireContributor();
    const identifier = String(formData.get("identifier") ?? "").trim();
    const resolved = await resolveReceiveIdentifier(identifier);
    if (resolved.status === "invalid" || resolved.status === "not_found") return { error: resolved.reason };
    if (resolved.status === "disabled") return { error: resolved.reason };
    if (!resolved.config.streamEnabled) return { error: "Streams are turned off for this link." };

    const config = resolved.config;
    const mode = config.streamMode;
    // Amount is the TOTAL to stream; duration spreads it (same as in-app createStream).
    let amount = String(formData.get("amount") ?? formData.get("rate") ?? "").replace(/,/g, "").trim();
    let durationDays = Number(formData.get("durationDays") ?? "0");

    if (mode === "fixed") {
      amount = config.streamAmount;
      durationDays = config.streamDurationDays;
    } else if (mode === "flexible") {
      if (!config.streamAmounts.includes(amount)) return { error: "Pick one of the suggested stream amounts." };
      if (!config.streamDurations.includes(durationDays)) return { error: "Pick a supported duration." };
    } else {
      if (!moneyOk(amount)) return { error: "Enter a stream amount greater than zero." };
      if (!Number.isInteger(durationDays) || durationDays < 1 || durationDays > 3650) {
        return { error: "Pick a duration between 1 and 3650 days." };
      }
    }

    const planned = streamPlanAmounts(amount, durationDays);
    if (!moneyOk(planned.amount) || planned.duration < FLOW_MIN) {
      return { error: "That stream is too small. Raise the amount or shorten the duration." };
    }

    const to = resolved.payTo;
    if (to.toLowerCase() === who.address.toLowerCase()) return { error: "You cannot stream to your own wallet." };

    const pay = payField(formData) ?? "usdc";
    const network = networkField(formData);
    // UI totals are USD; G$ streams need the priced token face (same as once).
    let streamAmount = planned.amount;
    let receiveUsd: string | undefined;
    if (pay === "gdx") {
      const { formatUnits } = await import("viem");
      const { superForUsd } = await import("@/lib/funding");
      streamAmount = formatUnits(await superForUsd(planned.amount, "gdx"), 18);
      receiveUsd = planned.amount;
    }
    const anonymous = config.anonymousOk && formData.get("anonymous") === "on";
    const message = config.messagesOk ? String(formData.get("message") ?? "").trim().slice(0, 280) : "";
    const name = `Support · ${resolved.profile.name}`.slice(0, 32);
    const now = Math.floor(Date.now() / 1000);
    const pace = inferFrequency(planned.duration);
    const intent = refIntent({
      kind: "stream" as const,
      name,
      amount: streamAmount,
      duration: planned.duration,
      flowKind: "expense" as const,
      recipient: to,
      startAt: 0,
      description: message || `Public receive · ${pace}`,
      frequency: pace,
      startedAt: now,
      pay,
      network,
      ref: "",
      returnPath: receiveReturnPath(identifier, "stream"),
      receiveUsd,
    });

    await captureServerEvent(who.address, "receive_stream_started", {
      recipient: to,
      duration_days: durationDays,
      amount: planned.amount,
      anonymous,
      has_message: Boolean(message),
    });

    if (who.method === "tester") {
      if (pay || intent.network !== appGroupNet()) return await finishTester(intent);
      const id = await openStream(await accountIndex(), {
        name,
        amount: streamAmount,
        duration: planned.duration,
        kind: "expense",
        recipient: to,
        startAt: 0,
      });
      await rememberIntent(who.address, intent, id);
      refresh();
      redirect(receiveReturnPath(identifier, "stream"));
    }
    return await handoffAs(who, intent);
  } catch (error) {
    rethrowRedirect(error);
    return spoken(error);
  }
}

export async function saveReceiveSettings(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    await requireTerms();
    const who = await viewer();
    if (who.method === "tester" && !(await signedInViewer())) {
      // Allow tester in local demo.
    }
    const modeRaw = String(formData.get("streamMode") ?? "open");
    const streamMode: StreamMode = isStreamMode(modeRaw) ? modeRaw : "open";
    const freqRaw = String(formData.get("streamFrequency") ?? "monthly");
    const streamFrequency: StreamFrequency = isStreamFrequency(freqRaw) ? freqRaw : "monthly";
    const walletRaw = String(formData.get("wallet") ?? "").trim();
    if (walletRaw && !isAddress(walletRaw)) return { error: "Enter a valid receiving wallet, or leave it blank." };

    await saveReceiveLink(who.address, {
      enabled: formData.get("enabled") === "on",
      streamEnabled: formData.get("streamEnabled") === "on",
      onceEnabled: formData.get("onceEnabled") === "on",
      streamMode,
      title: String(formData.get("title") ?? ""),
      description: String(formData.get("description") ?? ""),
      coverUrl: String(formData.get("coverUrl") ?? ""),
      fundingGoal: String(formData.get("fundingGoal") ?? "").replace(/,/g, "").trim(),
      anonymousOk: formData.get("anonymousOk") === "on",
      messagesOk: formData.get("messagesOk") === "on",
      onceMin: String(formData.get("onceMin") ?? "0.1").trim() || "0.1",
      onceMax: String(formData.get("onceMax") ?? "").trim(),
      oncePresets: String(formData.get("oncePresets") ?? "5,10,25,50")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
      streamAmount: String(formData.get("streamAmount") ?? "10").trim() || "10",
      streamFrequency,
      streamDurationDays: Math.max(1, Number(formData.get("streamDurationDays") ?? "30") || 30),
      streamAmounts: String(formData.get("streamAmounts") ?? "5,10,25,50")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
      streamFrequencies: String(formData.get("streamFrequencies") ?? "daily,weekly,monthly")
        .split(",")
        .map((item) => item.trim().toLowerCase())
        .filter(isStreamFrequency),
      streamDurations: String(formData.get("streamDurations") ?? "7,30,90")
        .split(",")
        .map((item) => Number(item.trim()))
        .filter((item) => Number.isInteger(item) && item > 0),
      wallet: walletRaw ? getAddress(walletRaw) : "",
      socials: {
        website: String(formData.get("website") ?? "").trim().slice(0, 200) || undefined,
        twitter: String(formData.get("twitter") ?? "").trim().slice(0, 80) || undefined,
        farcaster: String(formData.get("farcaster") ?? "").trim().slice(0, 80) || undefined,
        github: String(formData.get("github") ?? "").trim().slice(0, 80) || undefined,
      },
    });
    refresh();
    return { saved: true };
  } catch (error) {
    return spoken(error);
  }
}

export async function loadMyReceiveLink() {
  const who = await viewer();
  const config = await loadReceiveLink(who.address);
  return { address: who.address, config };
}
