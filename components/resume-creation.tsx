"use client";

import { dismissPendingCreation, resumePendingCreation } from "@/lib/actions";
import { useSignedAction } from "@/components/sign-action";
import type { Intent } from "@/lib/intent";

function describe(intent: Intent): { title: string; body: string; art: string; amount: string } {
  if (intent.kind === "saving") {
    return { title: `Finish saving \u201c${intent.name}\u201d`, body: "You left before signing. Continue to open this goal.", art: "/marks/saving.png", amount: intent.amount };
  }
  if (intent.kind === "stream") {
    return {
      title: `Finish ${intent.flowKind === "expense" ? "expense" : "flow"} \u201c${intent.name}\u201d`,
      body: "You left before signing. Continue to start it.",
      art: intent.flowKind === "expense" ? "/marks/expense.png" : "/marks/flow.png",
      amount: intent.amount,
    };
  }
  if (intent.kind === "lock") {
    return { title: `Finish lock \u201c${intent.name}\u201d`, body: "You left before signing. Continue to lock the funds.", art: "/marks/lock.png", amount: intent.amount };
  }
  if (intent.kind === "deposit") {
    return { title: "Finish your top up", body: "You left before signing. Continue to move the money in.", art: "/marks/card.png", amount: intent.amount };
  }
  return { title: "Finish creating", body: "You left before signing.", art: "/marks/saving.png", amount: "" };
}

export function ResumeCreation({ intent }: { intent: Intent }) {
  const words = describe(intent);
  const [state, run, signing] = useSignedAction(resumePendingCreation, { title: words.title, art: words.art });
  const amount = words.amount.replace(/,/g, "").trim();
  return (
    <section className="flex items-center justify-between gap-4 overflow-hidden rounded-[1.75rem] border border-[#D7E7B0] bg-[#E7F4C4] px-5 py-4" aria-busy={signing}>
      <div className="min-w-0">
        <h2 className="font-[family-name:var(--font-manrope)] text-lg font-semibold tracking-[-0.03em] text-[#141414]">{words.title}</h2>
        <p className="mt-1 max-w-md text-sm leading-relaxed text-[#3C4A2E]">
          {amount ? `${words.body} \u2014 ${amount}.` : `${words.body}.`}
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <form action={run}>
            <button
              type="submit"
              disabled={signing}
              className="inline-flex h-11 items-center rounded-full bg-[#17210C] px-4 text-sm font-semibold text-white disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#141414]"
            >
              Continue
            </button>
          </form>
          <form action={dismissPendingCreation}>
            <button
              type="submit"
              disabled={signing}
              className="inline-flex h-11 items-center rounded-full border border-[#141414]/15 px-4 text-sm font-medium text-[#3C4A2E] hover:bg-black/5 disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#141414]"
            >
              Discard
            </button>
          </form>
        </div>
        {state?.error ? (
          <p className="mt-2 text-sm leading-relaxed text-[#E24B4A]" role="alert">
            {state.error}
          </p>
        ) : null}
      </div>
      <img src={words.art} alt="" className="hidden size-24 shrink-0 rounded-2xl object-contain sm:block" />
    </section>
  );
}
