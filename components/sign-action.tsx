"use client";

import { useActionState, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { continueIntent, reportSignTiming, type ActionState } from "@/lib/actions";
import { sendCalls } from "@/lib/client-sign";
import { setSignTrack } from "@/components/sign-progress";
import { knownRevert } from "@/lib/revert-reason";
import { describeCalls, humanArt, humanTrack, phaseTitle, type HumanPhase, type SignStep } from "@/lib/sign-steps";
import type { Intent } from "@/lib/intent";

function explain(error: unknown): string {
  const message = error instanceof Error ? error.message : "The transaction failed.";
  const known = knownRevert(message);
  if (known) return known;
  if (/reject|denied|dismiss/i.test(message)) return "The signature was dismissed.";
  if (/gas required exceeds allowance \(0\)|insufficient funds/i.test(message)) {
    return "This wallet does not have enough of the native coin for the network fee.";
  }
  if (/transfer amount exceeds balance|insufficient balance/i.test(message)) {
    return "This account does not have enough for that amount. The swap and the stream are checked together.";
  }
  if (/0x4239717c/i.test(message)) {
    return "This account already has a vault. Wait a moment and create the flow again.";
  }
  if (/0x1dc930eb/i.test(message)) {
    return "The vault did not receive enough after the protocol fee to open the stream. Try again.";
  }
  if (/perUserMaximumSpend|Celo gas sponsorship for this passkey/i.test(message)) {
    return "Celo gas sponsorship for this passkey is used up. Send a little CELO to this passkey address, then try again.";
  }
  if (/AA21|didn't pay prefund/i.test(message)) {
    return "This passkey has no CELO for the network fee, and Celo gas sponsorship did not attach. Send a little CELO here, then try again.";
  }
  if (/Invalid parameters were provided to the RPC method/i.test(message)) {
    return "That didn't go through. Refresh and try again.";
  }
  if (/UserOperation reverted during simulation/i.test(message)) {
    return "This didn't go through. Try again.";
  }
  if (/0x[0-9a-f]{8}/i.test(message) || /https?:\/\//i.test(message)) {
    return "This didn't go through. Try again.";
  }
  const line = message.split("\n").find((item) => item.trim()) ?? message;
  return line.replace(/^Error:\s*/, "").slice(0, 120);
}

function show(intent: Intent, phase: HumanPhase, extra?: { error?: string; busy?: boolean }) {
  const failed = Boolean(extra?.error);
  setSignTrack({
    open: true,
    title: phaseTitle(intent, phase, failed),
    body: extra?.error ?? "",
    art: humanArt(intent),
    steps: humanTrack(phase, failed),
    error: extra?.error,
    busy: extra?.busy ?? !failed,
  });
}

export function useSignedAction(
  action: (prev: ActionState, data: FormData) => Promise<ActionState>,
  options?: { art?: string; title?: string; onSuccess?: (href?: string) => void },
): [ActionState, (payload: FormData) => void, boolean] {
  const router = useRouter();
  const [state, run, pending] = useActionState(action, null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [signing, setSigning] = useState(false);
  const sent = useRef("");
  const actionStarted = useRef(0);
  const onSuccess = useRef(options?.onSuccess);
  onSuccess.current = options?.onSuccess;

  useEffect(() => {
    if (signing) return;
    if (pending) {
      actionStarted.current = performance.now();
      setSignTrack({
        open: true,
        title: options?.title ?? "Creating",
        body: "",
        art: options?.art ?? "/marks/saving.png",
        busy: true,
        steps: humanTrack("create"),
      });
      return;
    }
    if (state?.error && !state.sign) {
      setSignTrack({
        open: true,
        title: "Didn't go through",
        body: state.error,
        art: options?.art ?? "/marks/saving.png",
        busy: false,
        error: state.error,
        steps: humanTrack("create", true),
      });
    }
  }, [pending, signing, state, options?.art, options?.title]);

  useEffect(() => {
    const sign = state?.sign;
    if (!sign) return;
    let cancel = false;
    const go = async () => {
      await Promise.resolve();
      if (cancel || sent.current === sign.nonce) return;
      sent.current = sign.nonce;
      setSigning(true);
      setLocalError(null);
        const finished: SignStep[] = [];
        let current = sign;
        const report = (sendMs: number, failed: boolean) => {
          void reportSignTiming({
            intent: current.intent.kind,
            method: current.method,
            chain_id: String(current.chainId ?? ""),
            action_ms: actionStarted.current ? Math.round(performance.now() - actionStarted.current) : 0,
            send_ms: sendMs,
            failed,
          }).catch(() => undefined);
        };
        try {
          for (let attempt = 0; attempt < 8; attempt += 1) {
            if (cancel) return;
            show(current.intent, "sign", { busy: true });
            const sendStarted = performance.now();
            try {
              if (current.calls.length) await sendCalls(current);
            } catch (error) {
              report(Math.round(performance.now() - sendStarted), true);
              throw error;
            }
            report(Math.round(performance.now() - sendStarted), false);
          for (const row of describeCalls(current.calls)) {
            if (!finished.some((item) => item.id === row.id)) finished.push({ ...row, status: "done" });
          }
          show(current.intent, "send", { busy: true });
          const next = await continueIntent(current.intent);
          if (next.error) throw new Error(next.error);
          if (next.href) {
            show(current.intent, "done", { busy: false });
            if (onSuccess.current) {
              onSuccess.current(next.href);
              router.refresh();
              return;
            }
            router.push(next.href);
            return;
          }
          if (!next.sign) {
            show(current.intent, "done", { busy: false });
            onSuccess.current?.();
            router.refresh();
            return;
          }
          current = next.sign;
        }
        throw new Error("That didn't finish.");
      } catch (error) {
        if (cancel) return;
        const raw =
          error instanceof Error
            ? {
                name: error.name,
                message: error.message,
                shortMessage: "shortMessage" in error ? String((error as { shortMessage?: unknown }).shortMessage ?? "") : "",
                details: "details" in error ? String((error as { details?: unknown }).details ?? "") : "",
                cause: error.cause instanceof Error ? error.cause.message : error.cause ? String(error.cause) : "",
                stack: error.stack,
              }
            : { message: String(error) };
        console.error("[sign-action] signing failed", {
          method: current.method,
          address: current.address,
          chainId: current.chainId,
          intent: current.intent.kind,
          calls: current.calls.map((call) => ({ to: call.to, data: call.data.slice(0, 10) })),
          error: raw,
        });
        const message = explain(error);
        setLocalError(message);
        show(current.intent, finished.length ? "send" : "sign", { error: message, busy: false });
      } finally {
        if (!cancel) setSigning(false);
      }
    };
    void go();
    return () => {
      cancel = true;
    };
  }, [state, router]);

  const error = localError || state?.error;
  const merged: ActionState = error ? { error } : null;
  return [merged, run, pending || signing];
}
