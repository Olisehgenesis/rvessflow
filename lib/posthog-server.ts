import "server-only";

import { after } from "next/server";
import { PostHog } from "posthog-node";

let client: PostHog | null | undefined;

function prerenderBlocked() {
  try {
    void Date.now();
    void Math.random();
    return false;
  } catch {
    return true;
  }
}

function getPostHogClient() {
  if (prerenderBlocked()) return null;
  if (client !== undefined) return client;

  const projectToken = process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN;
  const host = process.env.NEXT_PUBLIC_POSTHOG_HOST;
  if (!projectToken || !host) {
    if (process.env.NODE_ENV === "development") {
      const missingVariable = !projectToken ? "NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN" : "NEXT_PUBLIC_POSTHOG_HOST";
      throw new Error(
        `${missingVariable} variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once ${missingVariable} is configured`,
      );
    }
    client = null;
    return client;
  }

  client = new PostHog(projectToken, {
    host,
    enableExceptionAutocapture: false,
    flushAt: 1,
    flushInterval: 0,
  });
  return client;
}

/** Fire-and-forget so analytics never sits in the critical path of a payment action. */
export function captureServerEvent(distinctId: string, event: string, properties?: Record<string, string | number | boolean>) {
  if (prerenderBlocked()) return;
  const posthog = getPostHogClient();
  if (!posthog) return;

  try {
    posthog.capture({ distinctId, event, properties });
    after(() => {
      posthog.flush().catch(() => undefined);
    });
  } catch {
    // Analytics delivery must not interrupt a financial action.
  }
}

export function captureServerException(error: unknown, properties?: Record<string, string>) {
  if (prerenderBlocked()) return;
  const posthog = getPostHogClient();
  if (!posthog) return;

  try {
    posthog.captureException(error, undefined, properties);
    after(() => {
      posthog.flush().catch(() => undefined);
    });
  } catch {
    // Error reporting must not hide the original failure.
  }
}
