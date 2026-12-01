import { cookies } from "next/headers";
import { appNetwork } from "@/lib/network";
import { prepareCeloBundlerBody } from "@/lib/celo-sponsor";

const methodCookie = "rvess-auth";

function pimlicoUrl() {
  const chainId = appNetwork() === "sepolia" ? 84532 : 8453;
  const key = process.env.PIMLICO_API_KEY?.trim();
  const host = key ? "api.pimlico.io" : "public.pimlico.io";
  const suffix = key ? `?apikey=${encodeURIComponent(key)}` : "";
  return `https://${host}/v2/${chainId}/rpc${suffix}`;
}

function rpcError(id: unknown, message: string, status: number) {
  return Response.json({ jsonrpc: "2.0", id: id ?? null, error: { code: -32000, message } }, { status });
}

export async function POST(request: Request) {
  const jar = await cookies();
  const method = jar.get(methodCookie)?.value;
  if (method !== "passkey" && method !== "wallet") {
    return rpcError(null, "Sign in first.", 401);
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return rpcError(null, "Parse error.", 400);
  }
  const forwarded = prepareCeloBundlerBody(body);
  const upstream = await fetch(pimlicoUrl(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(forwarded),
  });
  const text = await upstream.text();
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string } };
    if (parsed?.error?.message) {
      const method =
        forwarded && typeof forwarded === "object" && "method" in forwarded ? String((forwarded as { method: unknown }).method) : "batch";
      console.error(`base bundler ${method}: ${parsed.error.message}`);
    }
  } catch {
    /* keep the upstream body */
  }
  return new Response(text, {
    status: upstream.status,
    headers: { "content-type": upstream.headers.get("content-type") || "application/json" },
  });
}
