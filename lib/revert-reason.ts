import { BaseError } from "viem";

const lines: Record<string, string> = {
  "0xfa3505cf": "Earn yield isn't funded for this token yet. Leave it off and create the lock.",
  "0x1dc930eb": "The vault did not receive enough after the protocol fee to open the stream. Try again.",
  "0x4239717c": "This account already has a vault. Wait a moment and create the flow again.",
  "0x085de625": "This stream is not ready to start yet. It waits for its start date, or for the goal before it.",
  "0xf0b778da": "This stream is already flowing.",
  "0x80cb55e2": "This stream already ended.",
  "0xc5723b51": "This goal is not on this account. Refresh and try again.",
  "0x9e87fac8": "Saving is paused protocol-wide right now. Try again later.",
  "0xa29c4986": "This token is not allowed right now.",
  "0x36dc7fb8": "That rate is above the per-stream cap. Pick a shorter duration or a smaller amount.",
  "0x9e3f33de": "The network did not confirm the stream rate. Try again.",
  "0x46550ea7": "This account has too many open goals. Close one before starting another.",
  "0x78c754c9": "The goal before this one has not reached its target yet.",
  "0xff6c68ff": "That goal is too large for its duration. Pick a shorter duration or a smaller amount.",
  "0x4198b715": "That goal needs an amount to aim for.",
  "0xdd91a35e": "A goal amount only fits a saving or stream, not an expense.",
  "0x61929f0a": "A saving stays in your vault. It cannot pay another wallet.",
};

const phrases: [RegExp, string][] = [
  [/transfer amount exceeds balance|insufficient balance of/i, "The vault does not have enough free USD for this right now. Add money to the goal, then try again."],
  [/CFA_STATE_IS_CRITICAL|ACCOUNT_IS_CRITICAL|isAccountCritical|would be undercollateralized|insufficient deposit/i, "The vault would run out while this stream is open. Add money to the goal, then try again."],
  [/HOST_|AGREEMENT_|CALLSPACE|SUPERFLUID/i, "The streaming layer refused this call. Try again in a moment."],
];

export function knownRevert(text: string): string | null {
  const found = text.toLowerCase().match(/0x[0-9a-f]{8}/g) ?? [];
  for (const selector of found) {
    const line = lines[selector];
    if (line) return line;
  }
  for (const [pattern, line] of phrases) {
    if (pattern.test(text)) return line;
  }
  return null;
}

export function explainRevert(error: unknown): string {
  const parts: string[] = [];
  if (error instanceof BaseError) {
    error.walk((item) => {
      if (item instanceof Error) parts.push(item.message);
      if (item && typeof item === "object" && "data" in item && typeof item.data === "string") parts.push(item.data);
      return false;
    });
  } else if (error instanceof Error) {
    parts.push(error.message);
  } else {
    parts.push(String(error));
  }
  return knownRevert(parts.join("\n")) ?? "The transaction reverted.";
}
