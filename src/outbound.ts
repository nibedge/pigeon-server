import type { Env } from "./types";

/** Injected only by the independent runtime; Workers retain their native transport. */
export function apnsFetch(env: Pick<Env, "APNS_FETCH">, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return (env.APNS_FETCH ?? fetch)(input, init);
}

export function outboundFetch(env: Pick<Env, "OUTBOUND_FETCH"> | undefined, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return (env?.OUTBOUND_FETCH ?? fetch)(input, init);
}
