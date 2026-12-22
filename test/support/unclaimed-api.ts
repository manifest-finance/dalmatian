// HTTP helpers for the unclaimed-team tests: a bearer call, a monitor fixture and plan-then-apply.
export const call = async (
  url: string,
  method: string,
  path: string,
  token: string,
  body?: unknown,
  ifMatch?: string,
) => {
  const res = await fetch(url + path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body ? { "content-type": "application/json" } : {}),
      ...(ifMatch === undefined ? {} : { "if-match": ifMatch }),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
};

export const monitor = (name: string) => ({
  name,
  network: "ethereum_mainnet",
  address: "0x0000000000000000000000000000000000000001",
  events: ["event Upgraded(address indexed implementation)"],
  expression: null,
  severity: "HIGH",
  channels: [],
  enabled: true,
});

export const plan = (url: string, slug: string, token: string, monitors: unknown[], rev: number) =>
  call(url, "POST", `/v1/teams/${slug}/plan`, token, { base_revision: rev, monitors, lookback: "7d" });

export const put = (url: string, slug: string, token: string, planId: string, monitors: unknown[], rev: number) =>
  call(url, "PUT", `/v1/teams/${slug}/monitors`, token, { plan_id: planId, monitors, prune: false }, `"${rev}"`);

export async function apply(url: string, slug: string, token: string, monitors: unknown[], rev: number) {
  const p = await plan(url, slug, token, monitors, rev);
  return p.status !== 200 ? p : put(url, slug, token, p.body.plan_id, monitors, rev);
}
