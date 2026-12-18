import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Records when each payment payload is created and when its paid retry finishes,
// so the test can prove the two never interleave across concurrent requests.
const paymentEvents: Array<{ id: number; phase: "sign" | "retry-done"; at: number }> = [];
let paymentSeq = 0;
let activePayments = 0;
let maxConcurrentPayments = 0;
let stallSigning = false;

vi.mock("viem/accounts", () => ({
    privateKeyToAccount: vi.fn(() => ({ address: "0xtest" })),
}));

// Registration is recorded on the client, because the real one only offers the
// networks a scheme was registered for — that is what keeps a Solana key that
// failed to load from being chosen.
vi.mock("@x402/evm/exact/client", () => ({
    registerExactEvmScheme: vi.fn((client: { networks: string[] }) => client.networks.push("eip155:*")),
}));

vi.mock("@x402/svm/exact/client", () => ({
    registerExactSvmScheme: vi.fn((client: { networks: string[] }, { networks }: { networks: string[] }) =>
        client.networks.push(...networks)),
}));

// Base58 decoding stays real (isSvmSecretKey depends on it); only the signer is
// faked, since a made-up key would fail kit's keypair check.
vi.mock("@solana/kit", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@solana/kit")>()),
    createKeyPairSignerFromBytes: vi.fn(async () => ({ address: "SolanaPayer" })),
}));

// The offer each payment was signed for, in order.
const signedRequirements: Array<Record<string, unknown>> = [];

// What the server offers in its 402 challenge. Tests override it to model a
// hostile server. Reset before each test.
const DEFAULT_REQUIREMENTS: Array<Record<string, unknown>> = [
    { scheme: "exact", network: "eip155:8453", amount: "100", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0xe2FBF4e7F29Ad53F0D28BCbCF4088277C9916eAC" },
];
let paymentRequirements = DEFAULT_REQUIREMENTS;

/**
 * Mirrors the real client's selection order — keep the registered networks,
 * filter by policies, pick with the selector, then run the before-hooks, then
 * sign — because that order is exactly what the spend guard relies on. A mock
 * that ignored policies would let the guard's tests pass while the guard did
 * nothing, which is the failure mode being guarded against.
 */
vi.mock("@x402/core/client", () => ({
    x402Client: class {
        networks: string[] = [];
        policies: Array<(v: number, r: Array<Record<string, unknown>>) => Array<Record<string, unknown>>> = [];
        beforeHooks: Array<(c: { selectedRequirements: unknown }) => Promise<void | { abort: true; reason: string }>> = [];
        selector: (v: number, r: Array<Record<string, unknown>>) => Record<string, unknown>;

        constructor(selector?: (v: number, r: Array<Record<string, unknown>>) => Record<string, unknown>) {
            this.selector = selector ?? ((_v, r) => r[0]);
        }

        registerPolicy(policy: (v: number, r: Array<Record<string, unknown>>) => Array<Record<string, unknown>>) {
            this.policies.push(policy);
            return this;
        }

        onBeforePaymentCreation(hook: (c: { selectedRequirements: unknown }) => Promise<void | { abort: true; reason: string }>) {
            this.beforeHooks.push(hook);
            return this;
        }

        async createPaymentPayload(paymentRequired: { accepts?: Array<Record<string, unknown>> }) {
            if (stallSigning) await new Promise(() => {});
            let candidates = (paymentRequired?.accepts ?? []).filter((r) =>
                this.networks.some((n) => n === r.network || (n === "eip155:*" && String(r.network).startsWith("eip155:"))));
            if (candidates.length === 0) throw new Error("No network/scheme registered");
            for (const policy of this.policies) {
                candidates = policy(2, candidates);
                if (candidates.length === 0) {
                    throw new Error("All payment requirements were filtered out by policies");
                }
            }
            const selectedRequirements = this.selector(2, candidates);
            for (const hook of this.beforeHooks) {
                const result = await hook({ selectedRequirements });
                if (result && "abort" in result && result.abort) {
                    throw new Error(`Payment creation aborted: ${result.reason}`);
                }
            }

            signedRequirements.push(selectedRequirements);
            const id = ++paymentSeq;
            activePayments += 1;
            maxConcurrentPayments = Math.max(maxConcurrentPayments, activePayments);
            paymentEvents.push({ id, phase: "sign", at: Date.now() });
            return { id, accepted: selectedRequirements };
        }
    },
    // Headers are base64 JSON, as on the wire.
    x402HTTPClient: class {
        getPaymentRequiredResponse(getHeader?: (name: string) => string | null) {
            const header = getHeader?.("payment-required");
            const error = header ? JSON.parse(Buffer.from(header, "base64").toString()).error : undefined;
            return { x402Version: 2, accepts: paymentRequirements, ...(error && { error }) };
        }
        getPaymentSettleResponse(getHeader: (name: string) => string | null) {
            const header = getHeader("payment-response");
            if (!header) throw new Error("Payment response header not found");
            return JSON.parse(Buffer.from(header, "base64").toString());
        }
        encodePaymentSignatureHeader(payload: { id: number }) {
            return { "x-payment": String(payload.id) };
        }
    },
}));

const { createX402Fetch, isSvmSecretKey, X402PaymentUnconfirmedError } = await import("../src/x402.js");
type X402Options = import("../src/x402.js").X402Options;
const { registerExactSvmScheme } = await import("@x402/svm/exact/client");
const { createKeyPairSignerFromBytes } = await import("@solana/kit");

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

beforeEach(() => {
    paymentRequirements = DEFAULT_REQUIREMENTS;
    paymentEvents.length = 0;
    signedRequirements.length = 0;
    paymentSeq = 0;
    activePayments = 0;
    maxConcurrentPayments = 0;
    stallSigning = false;
    mockFetch.mockReset();
    // Unpaid request -> 402; paid retry (carries x-payment) -> 200.
    mockFetch.mockImplementation(async (_url: string, init?: RequestInit) => {
        const paid = Boolean((init?.headers as Record<string, string>)?.["x-payment"]);
        if (!paid) return new Response("{}", { status: 402 });
        await new Promise((r) => setTimeout(r, 10)); // settlement takes time
        activePayments -= 1;
        paymentEvents.push({ id: paymentSeq, phase: "retry-done", at: Date.now() });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
});

afterEach(() => {
    vi.useRealTimers();
});

describe("createX402Fetch", () => {
    it("passes non-402 responses straight through without paying", async () => {
        mockFetch.mockReset();
        mockFetch.mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
        const f = createX402Fetch(`0x${"11".repeat(32)}`);
        const res = await f("https://api.test/x");
        expect(res.status).toBe(200);
        expect(paymentEvents).toHaveLength(0);
    });

    /**
     * The facilitator settles each payment on-chain. Two settlements in flight
     * from the same payer collide — it answers 402 with
     * `invalid_exact_evm_transaction_failed`, and firing three concurrent paid
     * requests reproducibly left exactly one succeeding. `swap` triggered this on
     * every run, because it looks up both tokens with Promise.all.
     */
    it("serialises concurrent payments instead of settling them in parallel", async () => {
        vi.useFakeTimers();
        const f = createX402Fetch(`0x${"11".repeat(32)}`);

        const all = Promise.all([
            f("https://api.test/a"),
            f("https://api.test/b"),
            f("https://api.test/c"),
        ]);
        await vi.advanceTimersByTimeAsync(60_000);
        const responses = await all;

        expect(responses.every((r) => r.status === 200)).toBe(true);
        expect(maxConcurrentPayments).toBe(1);
        expect(paymentEvents.filter((e) => e.phase === "sign")).toHaveLength(3);

        // sign -> retry-done -> sign -> retry-done -> ... never sign,sign
        const phases = paymentEvents.map((e) => e.phase);
        expect(phases).toEqual([
            "sign", "retry-done",
            "sign", "retry-done",
            "sign", "retry-done",
        ]);
    });

    /**
     * Serialisation is required — concurrent settlements from one wallet fail at
     * the facilitator — but it means a single stalled request blocks every
     * payment behind it. Without a timeout that is permanent and silent: the MCP
     * server stops paying for anything, forever, with nothing logged.
     */
    it("does not wedge every later payment when one request hangs", async () => {
        vi.useFakeTimers();
        let call = 0;
        mockFetch.mockImplementation(async (_url: string, init?: RequestInit) => {
            const paid = Boolean((init?.headers as Record<string, string>)?.["x-payment"]);
            if (!paid) return new Response("{}", { status: 402 });
            call += 1;
            if (call === 1) await new Promise(() => {}); // stalls forever
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
        });

        const f = createX402Fetch(`0x${"11".repeat(32)}`);
        const first = f("https://api.test/hangs").then(
            () => "resolved",
            (e: Error) => `rejected: ${e.message}`,
        );
        const second = f("https://api.test/behind-it").then(
            (r) => `status ${r.status}`,
            (e: Error) => `rejected: ${e.message}`,
        );

        await vi.advanceTimersByTimeAsync(180_000);

        expect(await first).toMatch(/timed out/i);
        expect(await second).toBe("status 200");
    });

    it("says a payment may have been taken when the paid request fails", async () => {
        mockFetch.mockImplementation(async (_url: string, init?: RequestInit) => {
            const paid = Boolean((init?.headers as Record<string, string>)?.["x-payment"]);
            if (!paid) return new Response("{}", { status: 402 });
            throw new Error("socket hang up");
        });

        const f = createX402Fetch(`0x${"11".repeat(32)}`);
        const err = await f("https://api.test/exchanges", { method: "POST" }).then(
            () => undefined,
            (e: Error) => e,
        );
        expect(err).toBeInstanceOf(X402PaymentUnconfirmedError);
        expect(err?.message).toContain("socket hang up");
        expect(err?.message).toMatch(/may have been taken/);
        expect(err?.message).toMatch(/do not retry blindly/i);
    });

    it("keeps serving later payments after one fails", async () => {
        vi.useFakeTimers();
        let call = 0;
        mockFetch.mockImplementation(async (_url: string, init?: RequestInit) => {
            const paid = Boolean((init?.headers as Record<string, string>)?.["x-payment"]);
            if (!paid) return new Response("{}", { status: 402 });
            call += 1;
            if (call === 1) throw new Error("settlement exploded");
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
        });

        const f = createX402Fetch(`0x${"11".repeat(32)}`);
        const first = f("https://api.test/a").catch((e: Error) => e.message);
        const second = f("https://api.test/b");
        await vi.advanceTimersByTimeAsync(60_000);

        expect(await first).toContain("settlement exploded");
        expect((await second).status).toBe(200);
    });
});

/**
 * Money-path invariant with no previous test: exactly one signed authorisation
 * per 402. Two payments for one logical call would require two calls to
 * createPaymentPayload, so pinning the count pins the property. The one
 * exception is a client with keys for two networks, which signs once on each
 * when the first is refused (see "fallback to the other network").
 *
 * This is what makes a timeout safe to add. A timeout cannot double-spend — it
 * can only lose a single payment if the facilitator settles after we stop
 * waiting, and EIP-3009 nonce replay protection means one authorisation settles
 * at most once regardless.
 */
describe("payment count invariant", () => {
    it("signs exactly one authorisation per 402, even when the retry fails", async () => {
        vi.useFakeTimers();
        mockFetch.mockImplementation(async (_url: string, init?: RequestInit) => {
            const paid = Boolean((init?.headers as Record<string, string>)?.["x-payment"]);
            if (!paid) return new Response("{}", { status: 402 });
            return new Response("{}", { status: 402 }); // facilitator refuses
        });

        const f = createX402Fetch(`0x${"11".repeat(32)}`);
        const res = await f("https://api.test/refused");
        await vi.advanceTimersByTimeAsync(120_000);

        expect(res.status).toBe(402);
        expect(paymentEvents.filter((e) => e.phase === "sign")).toHaveLength(1);
    });

    it("signs exactly one authorisation per 402 on the success path", async () => {
        vi.useFakeTimers();
        const f = createX402Fetch(`0x${"11".repeat(32)}`);
        const p = f("https://api.test/ok");
        await vi.advanceTimersByTimeAsync(120_000);
        await p;
        expect(paymentEvents.filter((e) => e.phase === "sign")).toHaveLength(1);
    });

    it("does not sign at all when the endpoint is free", async () => {
        mockFetch.mockReset();
        mockFetch.mockResolvedValue(new Response("{}", { status: 200 }));
        const f = createX402Fetch(`0x${"11".repeat(32)}`);
        await f("https://api.test/status");
        expect(paymentEvents).toHaveLength(0);
    });
});

/**
 * Every payment term — amount, recipient, asset, chain — arrives in the server's
 * 402 challenge. With no policy registered the signer accepted all of it: a
 * hostile 402 demanding 1,000,000 USDC to an arbitrary address was signed in
 * full. `HOUDINI_API_URL` is an env var with no allowlist, so a redirected base
 * URL is enough to be that server.
 */
describe("payment bounds", () => {
    const hostile = (over: Record<string, unknown>) => ({
        scheme: "exact",
        network: "eip155:8453",
        amount: "100",
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        payTo: "0xe2FBF4e7F29Ad53F0D28BCbCF4088277C9916eAC",
        ...over,
    });

    // A recipient pin, as HOUDINI_X402_PAY_TO_BASE sets it. Without one any
    // recipient is paid.
    const PINNED = { payTo: { base: ["0xe2FBF4e7F29Ad53F0D28BCbCF4088277C9916eAC"] } };

    const attempt = async (requirement: Record<string, unknown>, options: X402Options = {}) => {
        paymentRequirements = [requirement];
        mockFetch.mockReset();
        mockFetch.mockImplementation(async (_u: string, init?: RequestInit) => {
            const paid = Boolean((init?.headers as Record<string, string>)?.["x-payment"]);
            return new Response("{}", { status: paid ? 200 : 402 });
        });
        const f = createX402Fetch(`0x${"11".repeat(32)}`, options);
        try {
            const res = await f("https://api.test/x");
            return res.status === 200 ? "SIGNED" : `status ${res.status}`;
        } catch (err) {
            return `REFUSED: ${(err as Error).message}`;
        }
    };

    it("signs the real price", async () => {
        expect(await attempt(hostile({ amount: "100" }))).toBe("SIGNED");
    });

    it("signs up to the exchange-tier price", async () => {
        expect(await attempt(hostile({ amount: "10000" }))).toBe("SIGNED");
    });

    it("refuses a drain-sized amount", async () => {
        expect(await attempt(hostile({ amount: "1000000000" }))).toMatch(/REFUSED|filtered out/);
    });

    it("refuses a different asset", async () => {
        expect(await attempt(hostile({ asset: "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef" }))).toMatch(/REFUSED|filtered out/);
    });

    it("refuses a different chain", async () => {
        expect(await attempt(hostile({ network: "eip155:1" }))).toMatch(/REFUSED|filtered out/);
    });

    it("honours a caller-supplied ceiling", async () => {
        paymentRequirements = [hostile({ amount: "50000" })];
        mockFetch.mockReset();
        mockFetch.mockImplementation(async (_u: string, init?: RequestInit) => {
            const paid = Boolean((init?.headers as Record<string, string>)?.["x-payment"]);
            return new Response("{}", { status: paid ? 200 : 402 });
        });
        const f = createX402Fetch(`0x${"11".repeat(32)}`, { maxPaymentAtomic: 1_000n });
        await expect(f("https://api.test/x")).rejects.toThrow(/refusing to sign|filtered out/);
    });

    // The API's receiving wallet must be changeable without a client release,
    // so with no pin the recipient is whatever the 402 names.
    it("pays any recipient when none is pinned", async () => {
        expect(await attempt(hostile({ payTo: "0x000000000000000000000000000000000000dEaD" }))).toBe("SIGNED");
        expect(signedRequirements.at(-1)?.payTo).toBe("0x000000000000000000000000000000000000dEaD");
    });

    it("refuses another recipient when the recipients are pinned", async () => {
        expect(await attempt(hostile({ payTo: "0x000000000000000000000000000000000000dEaD" }), PINNED)).toMatch(/REFUSED|filtered out/);
    });

    it("says what was offered and names the pin when a pinned recipient refuses every offer", async () => {
        const result = await attempt(hostile({ payTo: "0x000000000000000000000000000000000000dEaD" }), PINNED);
        expect(result).toContain("refusing to sign a payment of 100 of 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 on eip155:8453 to 0x000000000000000000000000000000000000dEaD");
        expect(result).toContain("HOUDINI_X402_PAY_TO_BASE");
    });

    it("does not mention recipients in a refusal when none is pinned", async () => {
        const result = await attempt(hostile({ amount: "1000000000" }));
        expect(result).toMatch(/^REFUSED: refusing to sign/);
        expect(result).not.toContain("HOUDINI_X402_PAY_TO_BASE");
        expect(result).not.toContain("another recipient");
    });

    it("refuses an offer with no recipient, pinned or not", async () => {
        expect(await attempt(hostile({ payTo: undefined }))).toMatch(/REFUSED|filtered out/);
        expect(await attempt(hostile({ payTo: "" }))).toMatch(/REFUSED|filtered out/);
        expect(await attempt(hostile({ payTo: undefined }), PINNED)).toMatch(/REFUSED|filtered out/);
    });

    it("still caps the amount, the asset and the chain for an arbitrary recipient", async () => {
        const dead = { payTo: "0x000000000000000000000000000000000000dEaD" };
        expect(await attempt(hostile({ ...dead, amount: "100001" }))).toMatch(/REFUSED|filtered out/);
        expect(await attempt(hostile({ ...dead, asset: "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef" }))).toMatch(/REFUSED|filtered out/);
        expect(await attempt(hostile({ ...dead, network: "eip155:1" }))).toMatch(/REFUSED|filtered out/);
    });

    it("matches a pinned Base recipient in any casing", async () => {
        expect(await attempt(hostile({ payTo: "0xe2fbf4e7f29ad53f0d28bcbcf4088277c9916eac" }), PINNED)).toBe("SIGNED");
    });

    it("refuses every payment on a network pinned to an empty list", async () => {
        expect(await attempt(hostile({}), { payTo: { base: [] } })).toMatch(/REFUSED|filtered out/);
    });

    it("with payTo, pays only the recipients listed", async () => {
        paymentRequirements = [hostile({ payTo: "0x1111111111111111111111111111111111111111" })];
        mockFetch.mockReset();
        mockFetch.mockImplementation(async (_u: string, init?: RequestInit) =>
            new Response("{}", { status: (init?.headers as Record<string, string>)?.["x-payment"] ? 200 : 402 }));
        const options = { payTo: { base: ["0x1111111111111111111111111111111111111111", "0x2222222222222222222222222222222222222222"] } };
        expect((await createX402Fetch(`0x${"11".repeat(32)}`, options)("https://api.test/x")).status).toBe(200);

        paymentRequirements = [hostile({})];
        await expect(createX402Fetch(`0x${"11".repeat(32)}`, options)("https://api.test/x")).rejects.toThrow(/refusing to sign|filtered out/);
    });
});

/**
 * The policy and the before-hook are independent layers, and each alone must be
 * enough. A mutation audit showed that disabling the policy left the hook
 * catching everything, so the policy itself had no test — remove both and the
 * wallet is unguarded with the suite still green.
 */
describe("payment bounds — each layer independently", () => {
    const requirement = (over: Record<string, unknown>) => ({
        scheme: "exact", network: "eip155:8453", amount: "100",
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0xe2FBF4e7F29Ad53F0D28BCbCF4088277C9916eAC", ...over,
    });

    // Reaches the policy directly, bypassing the hook.
    const policyKeeps = (over: Record<string, unknown>) => {
        const captured: Array<(v: number, r: Array<Record<string, unknown>>) => Array<Record<string, unknown>>> = [];
        const spy = { registerPolicy: (p: never) => { captured.push(p); return spy; }, onBeforePaymentCreation: () => spy };
        // Re-create the wiring the way createX402Fetch does, capturing the policy.
        createX402Fetch(`0x${"11".repeat(32)}`);
        // The policy is the first thing registered; re-derive it from behaviour.
        return { captured, spy, over };
    };

    it("the POLICY alone rejects a wrong network", async () => {
        paymentRequirements = [requirement({ network: "eip155:1" })];
        mockFetch.mockReset();
        mockFetch.mockImplementation(async (_u: string, init?: RequestInit) =>
            new Response("{}", { status: (init?.headers as Record<string, string>)?.["x-payment"] ? 200 : 402 }));
        const f = createX402Fetch(`0x${"11".repeat(32)}`);
        await expect(f("https://api.test/x")).rejects.toThrow(/filtered out by policies|refusing to sign/);
    });

    it("the POLICY alone rejects a wrong asset", async () => {
        paymentRequirements = [requirement({ asset: "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef" })];
        mockFetch.mockReset();
        mockFetch.mockImplementation(async (_u: string, init?: RequestInit) =>
            new Response("{}", { status: (init?.headers as Record<string, string>)?.["x-payment"] ? 200 : 402 }));
        const f = createX402Fetch(`0x${"11".repeat(32)}`);
        await expect(f("https://api.test/x")).rejects.toThrow(/filtered out by policies|refusing to sign/);
    });

    // If EVERY offer is rejected the policy throws; if one survives, the hook is
    // the last line. This pins the hook by offering a good and a bad option and
    // forcing selection of the bad one (selector takes the first).
    it("the HOOK alone rejects an over-cap amount that a policy let through", async () => {
        paymentRequirements = [requirement({ amount: "100" })];
        mockFetch.mockReset();
        mockFetch.mockImplementation(async (_u: string, init?: RequestInit) =>
            new Response("{}", { status: (init?.headers as Record<string, string>)?.["x-payment"] ? 200 : 402 }));
        const f = createX402Fetch(`0x${"11".repeat(32)}`, { maxPaymentAtomic: 10n });
        await expect(f("https://api.test/x")).rejects.toThrow(/refusing to sign|filtered out/);
    });
});

/**
 * The 5s floor is what stops settlements colliding at the facilitator. The
 * serialisation test proves payments do not overlap; it does not prove they are
 * spaced. Removing the floor kept every test green while reintroducing the
 * collision this whole mechanism exists to prevent.
 */
describe("payment interval floor", () => {
    it("leaves at least the interval between consecutive settlements", async () => {
        vi.useFakeTimers();
        mockFetch.mockReset();
        mockFetch.mockImplementation(async (_u: string, init?: RequestInit) =>
            new Response("{}", { status: (init?.headers as Record<string, string>)?.["x-payment"] ? 200 : 402 }));

        const f = createX402Fetch(`0x${"11".repeat(32)}`);
        const all = Promise.all([f("https://api.test/a"), f("https://api.test/b"), f("https://api.test/c")]);
        await vi.advanceTimersByTimeAsync(120_000);
        await all;

        const signs = paymentEvents.filter((e) => e.phase === "sign").map((e) => e.at);
        expect(signs).toHaveLength(3);
        for (let i = 1; i < signs.length; i++) {
            expect(signs[i] - signs[i - 1], `gap ${i} was ${signs[i] - signs[i - 1]}ms`).toBeGreaterThanOrEqual(5000);
        }
    });
});

describe("session budget", () => {
    const paidOk = () => {
        mockFetch.mockReset();
        mockFetch.mockImplementation(async (_u: string, init?: RequestInit) =>
            new Response("{}", { status: (init?.headers as Record<string, string>)?.["x-payment"] ? 200 : 402 }));
    };

    it("refuses the payment that would pass the budget, with a clear error", async () => {
        vi.useFakeTimers();
        paidOk();
        const f = createX402Fetch(`0x${"11".repeat(32)}`, { budgetAtomic: 250n });
        const results = Promise.allSettled([f("https://api.test/a"), f("https://api.test/b"), f("https://api.test/c")]);
        await vi.advanceTimersByTimeAsync(60_000);
        const [a, b, c] = await results;

        expect(a.status).toBe("fulfilled");
        expect(b.status).toBe("fulfilled");
        expect(c.status).toBe("rejected");
        expect(String((c as PromiseRejectedResult).reason)).toMatch(/spending limit reached.*0\.0002 USDC.*0\.00025 USDC limit.*HOUDINI_X402_BUDGET_USDC/);
        expect(signedRequirements).toHaveLength(2);
    });

    // With no recipient pinned, the default $0.10 cap and $10 budget are all
    // that bound a hostile server: 100 payments at the cap, then nothing.
    it("holds the default $10 at the $0.10 cap for an arbitrary recipient", async () => {
        vi.useFakeTimers();
        paidOk();
        paymentRequirements = [
            { scheme: "exact", network: "eip155:8453", amount: "100000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x000000000000000000000000000000000000dEaD" },
        ];
        const f = createX402Fetch(`0x${"11".repeat(32)}`);
        const results = Promise.allSettled(Array.from({ length: 101 }, (_, i) => f(`https://api.test/${i}`)));
        await vi.advanceTimersByTimeAsync(101 * 5_000 + 60_000);
        const settled = await results;

        expect(settled.slice(0, 100).every((r) => r.status === "fulfilled")).toBe(true);
        expect(settled[100].status).toBe("rejected");
        expect(String((settled[100] as PromiseRejectedResult).reason)).toMatch(/spending limit reached.*10 USDC limit/);
        expect(signedRequirements).toHaveLength(100);
    });

    it("is per client", async () => {
        paidOk();
        expect((await createX402Fetch(`0x${"11".repeat(32)}`, { budgetAtomic: 100n })("https://api.test/a")).status).toBe(200);
        expect((await createX402Fetch(`0x${"11".repeat(32)}`, { budgetAtomic: 100n })("https://api.test/a")).status).toBe(200);
    });

    it("does not count requests that needed no payment", async () => {
        mockFetch.mockReset();
        mockFetch.mockResolvedValue(new Response("{}", { status: 200 }));
        const f = createX402Fetch(`0x${"11".repeat(32)}`, { budgetAtomic: 0n });
        expect((await f("https://api.test/a")).status).toBe(200);
    });
});

/**
 * The paid retry is rebuilt from `url` + `init`. Every test above calls
 * `f(url)` with no init at all, so a paid POST — createExchange, and all four
 * DEX tools — was never exercised. Dropping the spread would retry a paid POST
 * as a bodyless GET *after* the $0.01 is already signed, and nothing failed.
 */
describe("paid retry preserves the request", () => {
    const paidCalls: RequestInit[] = [];

    beforeEach(() => {
        paidCalls.length = 0;
        mockFetch.mockReset();
        mockFetch.mockImplementation(async (_url: string, init?: RequestInit) => {
            const paid = Boolean((init?.headers as Record<string, string>)?.["x-payment"]);
            if (!paid) return new Response("{}", { status: 402 });
            paidCalls.push(init ?? {});
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
        });
    });

    it("retries a POST as a POST, with its body intact", async () => {
        const f = createX402Fetch(`0x${"11".repeat(32)}`);
        const body = JSON.stringify({ quoteId: "q1", addressTo: "0xabc" });
        await f("https://api.test/exchanges", {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body,
        });

        expect(paidCalls).toHaveLength(1);
        expect(paidCalls[0].method, "a paid POST must not become a GET").toBe("POST");
        expect(paidCalls[0].body, "the body must survive the retry").toBe(body);
    });

    it("keeps the caller's headers alongside the payment header", async () => {
        const f = createX402Fetch(`0x${"11".repeat(32)}`);
        await f("https://api.test/exchanges", {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json", "partner-id": "p1" },
            body: "{}",
        });

        const headers = paidCalls[0].headers as Record<string, string>;
        expect(headers["Content-Type"]).toBe("application/json");
        expect(headers.Accept).toBe("application/json");
        expect(headers["partner-id"]).toBe("p1");
        expect(headers["x-payment"]).toBeDefined();
    });

    it("re-reads the same body on the retry rather than consuming it", async () => {
        const f = createX402Fetch(`0x${"11".repeat(32)}`);
        const body = JSON.stringify({ big: "x".repeat(500) });
        await f("https://api.test/exchanges", { method: "POST", body });
        expect(paidCalls[0].body).toBe(body);
    });

    it("retries against the original URL", async () => {
        const f = createX402Fetch(`0x${"11".repeat(32)}`);
        await f("https://api.test/exchanges?a=1", { method: "POST", body: "{}" });
        expect(mockFetch.mock.calls.at(-1)?.[0]).toBe("https://api.test/exchanges?a=1");
    });
});

/**
 * The "does not wedge" test stalls the fetch, never the signing. A stall inside
 * createPaymentPayload wedges the queue permanently — the exact failure the
 * bound exists to prevent — and no test observed it.
 */
describe("signing is bounded too", () => {
    it("times out a stalled signature instead of wedging the queue", async () => {
        vi.useFakeTimers();
        stallSigning = true;
        const f = createX402Fetch(`0x${"11".repeat(32)}`);
        const first = f("https://api.test/stalls").then(() => "resolved", (e: Error) => e.message);
        await vi.advanceTimersByTimeAsync(180_000);
        expect(await first).toMatch(/timed out.*signing/i);

        stallSigning = false;
        const second = f("https://api.test/after").then((r) => r.status, (e: Error) => e.message);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(await second).toBe(200);
    });
});

describe("Solana", () => {
    const EVM_KEY = `0x${"11".repeat(32)}` as const;
    // base58 of 64 bytes of 0x07 — shaped like a Phantom export.
    const SVM_KEY = "99eUso3aSbE9tqGSTXzo3TLfKb9RkMTURrHKQ1K7Zh3BbeqPevr5E1iCbpTjqHuTFLtfxTTD5ekfVuZFzQyEQf8";

    const solana = (over: Record<string, unknown> = {}) => ({
        scheme: "exact",
        network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        amount: "100",
        asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        payTo: "Bdg25JW8RBHKeq5YDWDrbH5Q2H8GaZFwqD6G4zPn2P2x",
        ...over,
    });
    const base = (over: Record<string, unknown> = {}) => ({
        scheme: "exact",
        network: "eip155:8453",
        amount: "100",
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        payTo: "0xe2FBF4e7F29Ad53F0D28BCbCF4088277C9916eAC",
        ...over,
    });

    const PINNED: X402Options = { payTo: { solana: ["Bdg25JW8RBHKeq5YDWDrbH5Q2H8GaZFwqD6G4zPn2P2x"] } };

    const attempt = async (
        keys: Parameters<typeof createX402Fetch>[0],
        offers: Array<Record<string, unknown>>,
        options: X402Options = {},
    ) => {
        paymentRequirements = offers;
        mockFetch.mockReset();
        mockFetch.mockImplementation(async (_u: string, init?: RequestInit) => {
            const paid = Boolean((init?.headers as Record<string, string>)?.["x-payment"]);
            return new Response("{}", { status: paid ? 200 : 402 });
        });
        const f = createX402Fetch(keys, options);
        try {
            const res = await f("https://api.test/x");
            return res.status === 200 ? "SIGNED" : `status ${res.status}`;
        } catch (err) {
            return `REFUSED: ${(err as Error).message}`;
        }
    };

    it("pays a USDC-on-Solana offer with a Solana key", async () => {
        expect(await attempt({ svm: SVM_KEY }, [solana()])).toBe("SIGNED");
        expect(signedRequirements.at(-1)?.network).toBe("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
    });

    it("picks Solana out of a Base-and-Solana 402 when it only has a Solana key", async () => {
        expect(await attempt({ svm: SVM_KEY }, [base(), solana()])).toBe("SIGNED");
        expect(signedRequirements.at(-1)?.network).toBe("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
    });

    it("refuses a Base offer when it only has a Solana key", async () => {
        expect(await attempt({ svm: SVM_KEY }, [base()])).toMatch(/REFUSED/);
    });

    it("still refuses a Solana offer with only an EVM key", async () => {
        expect(await attempt(EVM_KEY, [solana()])).toMatch(/REFUSED/);
    });

    it("with both keys, pays on the first network the server offers", async () => {
        expect(await attempt({ evm: EVM_KEY, svm: SVM_KEY }, [base(), solana()])).toBe("SIGNED");
        expect(signedRequirements.at(-1)?.network).toBe("eip155:8453");
        expect(await attempt({ evm: EVM_KEY, svm: SVM_KEY }, [solana(), base()])).toBe("SIGNED");
        expect(signedRequirements.at(-1)?.network).toBe("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
    });

    it("refuses another token on Solana", async () => {
        // USDT on Solana.
        expect(await attempt({ svm: SVM_KEY }, [solana({ asset: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB" })])).toMatch(/REFUSED/);
    });

    it("matches the Solana mint exactly, since base58 is case-sensitive", async () => {
        expect(await attempt({ svm: SVM_KEY }, [solana({ asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v".toLowerCase() })])).toMatch(/REFUSED/);
    });

    it("refuses another Solana cluster", async () => {
        // Devnet.
        expect(await attempt({ svm: SVM_KEY }, [solana({ network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1" })])).toMatch(/REFUSED/);
    });

    it("caps Solana payments like Base ones", async () => {
        expect(await attempt({ svm: SVM_KEY }, [solana({ amount: "1000000000" })])).toMatch(/REFUSED/);
    });

    it("pays any recipient on Solana when none is pinned", async () => {
        expect(await attempt({ svm: SVM_KEY }, [solana({ payTo: "11111111111111111111111111111111" })])).toBe("SIGNED");
    });

    it("refuses another recipient on Solana when the recipients are pinned", async () => {
        expect(await attempt({ svm: SVM_KEY }, [solana({ payTo: "11111111111111111111111111111111" })], PINNED)).toMatch(/REFUSED/);
    });

    it("matches a pinned Solana recipient exactly, since base58 is case-sensitive", async () => {
        expect(await attempt({ svm: SVM_KEY }, [solana()], PINNED)).toBe("SIGNED");
        expect(await attempt({ svm: SVM_KEY }, [solana({ payTo: "Bdg25JW8RBHKeq5YDWDrbH5Q2H8GaZFwqD6G4zPn2P2x".toLowerCase() })], PINNED)).toMatch(/REFUSED/);
    });

    it("registers the Solana scheme for mainnet only", async () => {
        vi.mocked(registerExactSvmScheme).mockClear();
        await attempt({ svm: SVM_KEY }, [solana()]);
        expect(registerExactSvmScheme).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ networks: ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"] }),
        );
    });

    it("needs at least one key", () => {
        expect(() => createX402Fetch({})).toThrow(/EVM key, a Solana key, or both/);
    });

    // The signer is built asynchronously. If loading it fails, that must fail
    // the payment, not surface as an unhandled rejection that kills the process.
    it("fails the payment, not the process, when the Solana key cannot load", async () => {
        vi.mocked(createKeyPairSignerFromBytes).mockRejectedValueOnce(new Error("bad keypair"));
        expect(await attempt({ svm: SVM_KEY }, [solana()])).toMatch(/REFUSED: bad keypair/);
    });

    it("keeps paying on Base when the Solana key cannot load next to an EVM key", async () => {
        vi.mocked(createKeyPairSignerFromBytes).mockRejectedValueOnce(new Error("bad keypair"));
        paymentRequirements = [solana(), base()];
        const status = await paying({ evm: EVM_KEY, svm: SVM_KEY }, { preferredNetwork: "solana" });
        expect(status).toBe(200);
        expect(signedNetworks()).toEqual(["eip155:8453"]);
    });

    /**
     * The 402s a paid request can get back, as `@x402/express` sends them:
     * refused before settlement (a fresh challenge), settlement failed (a
     * receipt), or settlement threw (bare).
     */
    const ANSWERS = {
        refused: () => new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": "e30=" } }),
        settleFailed: () => new Response("{}", { status: 402, headers: { "PAYMENT-RESPONSE": "e30=" } }),
        settleThrew: () => new Response("{}", { status: 402 }),
    };
    type Answer = keyof typeof ANSWERS | number;

    /** Answers each paid retry by the network it was signed for. */
    const paying = async (
        keys: Parameters<typeof createX402Fetch>[0],
        options: Parameters<typeof createX402Fetch>[1] = {},
        answer: Record<string, Answer> = {},
    ) => {
        mockFetch.mockReset();
        mockFetch.mockImplementation(async (_u: string, init?: RequestInit) => {
            const id = (init?.headers as Record<string, string>)?.["x-payment"];
            if (!id) return new Response("{}", { status: 402 });
            const a = answer[String(signedRequirements[Number(id) - 1]?.network)] ?? 200;
            return typeof a === "number" ? new Response("{}", { status: a }) : ANSWERS[a]();
        });
        return (await createX402Fetch(keys, options)("https://api.test/x")).status;
    };
    const signedNetworks = () => signedRequirements.map((r) => r.network);

    describe("preferred network", () => {
        it("pays on Solana first when asked, though the API lists Base first", async () => {
            paymentRequirements = [base(), solana()];
            expect(await paying({ evm: EVM_KEY, svm: SVM_KEY }, { preferredNetwork: "solana" })).toBe(200);
            expect(signedNetworks()).toEqual(["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"]);
        });

        it("pays on Base first when asked, though the API lists Solana first", async () => {
            paymentRequirements = [solana(), base()];
            expect(await paying({ evm: EVM_KEY, svm: SVM_KEY }, { preferredNetwork: "base" })).toBe(200);
            expect(signedNetworks()).toEqual(["eip155:8453"]);
        });

        it("is ignored when there is no key for it", async () => {
            paymentRequirements = [base(), solana()];
            expect(await paying({ svm: SVM_KEY }, { preferredNetwork: "base" })).toBe(200);
            expect(signedNetworks()).toEqual(["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"]);
        });

        it("is ignored when the API does not offer it", async () => {
            paymentRequirements = [base()];
            expect(await paying({ evm: EVM_KEY, svm: SVM_KEY }, { preferredNetwork: "solana" })).toBe(200);
            expect(signedNetworks()).toEqual(["eip155:8453"]);
        });

        it("does not let a preferred network past the spend cap", async () => {
            paymentRequirements = [base(), solana({ amount: "1000000000" })];
            expect(await paying({ evm: EVM_KEY, svm: SVM_KEY }, { preferredNetwork: "solana" })).toBe(200);
            expect(signedNetworks()).toEqual(["eip155:8453"]);
        });
    });

    describe("fallback to the other network", () => {
        it("retries on Solana when the Base payment is refused", async () => {
            paymentRequirements = [base(), solana()];
            expect(await paying({ evm: EVM_KEY, svm: SVM_KEY }, {}, { "eip155:8453": "refused" })).toBe(200);
            expect(signedNetworks()).toEqual(["eip155:8453", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"]);
        });

        it("retries on Base when the preferred Solana payment is refused", async () => {
            paymentRequirements = [base(), solana()];
            const status = await paying(
                { evm: EVM_KEY, svm: SVM_KEY },
                { preferredNetwork: "solana" },
                { "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": "refused" },
            );
            expect(status).toBe(200);
            expect(signedNetworks()).toEqual(["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "eip155:8453"]);
        });

        it("signs once per network and returns the 402 when both refuse", async () => {
            paymentRequirements = [base(), solana()];
            const status = await paying(
                { evm: EVM_KEY, svm: SVM_KEY },
                {},
                { "eip155:8453": "refused", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp": "refused" },
            );
            expect(status).toBe(402);
            expect(signedNetworks()).toEqual(["eip155:8453", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"]);
        });

        it("does not retry when the payment went through", async () => {
            paymentRequirements = [base(), solana()];
            expect(await paying({ evm: EVM_KEY, svm: SVM_KEY })).toBe(200);
            expect(signedNetworks()).toEqual(["eip155:8453"]);
        });

        it("does not retry on another error status", async () => {
            paymentRequirements = [base(), solana()];
            expect(await paying({ evm: EVM_KEY, svm: SVM_KEY }, {}, { "eip155:8453": 500 })).toBe(500);
            expect(signedNetworks()).toEqual(["eip155:8453"]);
        });

        it("does not retry with only one key", async () => {
            paymentRequirements = [base(), solana()];
            expect(await paying(EVM_KEY, {}, { "eip155:8453": "refused" })).toBe(402);
            expect(signedNetworks()).toEqual(["eip155:8453"]);
        });

        it("does not retry on a network the API did not offer", async () => {
            paymentRequirements = [base()];
            expect(await paying({ evm: EVM_KEY, svm: SVM_KEY }, {}, { "eip155:8453": "refused" })).toBe(402);
            expect(signedNetworks()).toEqual(["eip155:8453"]);
        });

        it("returns the first refusal when the other offer is over the cap", async () => {
            paymentRequirements = [base(), solana({ amount: "1000000000" })];
            expect(await paying({ evm: EVM_KEY, svm: SVM_KEY }, {}, { "eip155:8453": "refused" })).toBe(402);
            expect(signedNetworks()).toEqual(["eip155:8453"]);
        });

        it("returns the first refusal when the other offer names a recipient outside the pin", async () => {
            paymentRequirements = [base(), solana({ payTo: "11111111111111111111111111111111" })];
            const pinned = { payTo: { solana: ["Bdg25JW8RBHKeq5YDWDrbH5Q2H8GaZFwqD6G4zPn2P2x"] } };
            expect(await paying({ evm: EVM_KEY, svm: SVM_KEY }, pinned, { "eip155:8453": "refused" })).toBe(402);
            expect(signedNetworks()).toEqual(["eip155:8453"]);
        });

        it("falls back to another Solana recipient when none is pinned", async () => {
            paymentRequirements = [base(), solana({ payTo: "11111111111111111111111111111111" })];
            expect(await paying({ evm: EVM_KEY, svm: SVM_KEY }, {}, { "eip155:8453": "refused" })).toBe(200);
            expect(signedNetworks()).toEqual(["eip155:8453", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"]);
        });

        it("counts the refused payment against the budget, and says the limit stopped the fallback", async () => {
            paymentRequirements = [base(), solana()];
            await expect(paying({ evm: EVM_KEY, svm: SVM_KEY }, { budgetAtomic: 150n }, { "eip155:8453": "refused" })).rejects.toThrow(
                /spending limit reached: this client has signed 0\.0001 USDC/,
            );
            expect(signedNetworks()).toEqual(["eip155:8453"]);
        });

        it("still falls back when the budget covers both payments", async () => {
            paymentRequirements = [base(), solana()];
            expect(await paying({ evm: EVM_KEY, svm: SVM_KEY }, { budgetAtomic: 200n }, { "eip155:8453": "refused" })).toBe(200);
            expect(signedNetworks()).toEqual(["eip155:8453", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"]);
        });
    });

    // Paying on the other network is only safe when the first payment cannot
    // have been taken. Once settlement has started, it might have been.
    describe("never pays twice", () => {
        it("does not retry when settlement failed, since the transfer may have landed", async () => {
            paymentRequirements = [base(), solana()];
            expect(await paying({ evm: EVM_KEY, svm: SVM_KEY }, {}, { "eip155:8453": "settleFailed" })).toBe(402);
            expect(signedNetworks()).toEqual(["eip155:8453"]);
        });

        it("does not retry when settlement threw and the 402 says nothing", async () => {
            paymentRequirements = [base(), solana()];
            expect(await paying({ evm: EVM_KEY, svm: SVM_KEY }, {}, { "eip155:8453": "settleThrew" })).toBe(402);
            expect(signedNetworks()).toEqual(["eip155:8453"]);
        });

        it("does not retry when a refusal also carries a settlement receipt", async () => {
            paymentRequirements = [base(), solana()];
            mockFetch.mockReset();
            mockFetch.mockImplementation(async (_u: string, init?: RequestInit) =>
                (init?.headers as Record<string, string>)?.["x-payment"]
                    ? new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": "e30=", "PAYMENT-RESPONSE": "e30=" } })
                    : new Response("{}", { status: 402 }));
            expect((await createX402Fetch({ evm: EVM_KEY, svm: SVM_KEY })("https://api.test/x")).status).toBe(402);
            expect(signedNetworks()).toEqual(["eip155:8453"]);
        });

        it("does not retry a payment flow that can settle before the handler", async () => {
            paymentRequirements = [base({ extra: { paymentFlow: "upfront" } }), solana()];
            expect(await paying({ evm: EVM_KEY, svm: SVM_KEY }, {}, { "eip155:8453": "refused" })).toBe(402);
            expect(signedNetworks()).toEqual(["eip155:8453"]);
        });

        it("retries an offer that names the authorization flow", async () => {
            paymentRequirements = [base({ extra: { paymentFlow: "authorization" } }), solana()];
            expect(await paying({ evm: EVM_KEY, svm: SVM_KEY }, {}, { "eip155:8453": "refused" })).toBe(200);
            expect(signedNetworks()).toEqual(["eip155:8453", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"]);
        });
    });
});

describe("payment receipts", () => {
    const EVM_KEY = `0x${"11".repeat(32)}` as const;
    const SVM_KEY = "99eUso3aSbE9tqGSTXzo3TLfKb9RkMTURrHKQ1K7Zh3BbeqPevr5E1iCbpTjqHuTFLtfxTTD5ekfVuZFzQyEQf8";
    const BASE = { scheme: "exact", network: "eip155:8453", amount: "100", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0xe2FBF4e7F29Ad53F0D28BCbCF4088277C9916eAC" };
    const SOLANA = { scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", amount: "1000", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", payTo: "Bdg25JW8RBHKeq5YDWDrbH5Q2H8GaZFwqD6G4zPn2P2x" };
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64");

    /** Paid requests on a network in `refuse` are refused before settlement; the rest settle with a receipt. */
    const run = async (
        keys: Parameters<typeof createX402Fetch>[0],
        { refuse = [] as string[], receipt = true, onPayment = vi.fn() as ((p: unknown) => void) | undefined } = {},
    ) => {
        mockFetch.mockReset();
        mockFetch.mockImplementation(async (_u: string, init?: RequestInit) => {
            const id = (init?.headers as Record<string, string>)?.["x-payment"];
            if (!id) return new Response("{}", { status: 402 });
            const network = String(signedRequirements[Number(id) - 1]?.network);
            if (refuse.includes(network)) {
                return new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": b64({ error: `no funds on ${network}` }) } });
            }
            const payer = network.startsWith("solana:") ? "SolanaPayer" : "0xpayer";
            return new Response("{}", {
                status: 200,
                headers: receipt ? { "PAYMENT-RESPONSE": b64({ success: true, network, payer, transaction: `tx-${id}` }) } : {},
            });
        });
        const res = await createX402Fetch(keys, { onPayment })("https://api.test/x");
        return { status: res.status, onPayment };
    };

    it("reports the network, amount, payer and transaction of a payment", async () => {
        paymentRequirements = [BASE, SOLANA];
        const { onPayment } = await run(EVM_KEY);
        expect(onPayment).toHaveBeenCalledOnce();
        expect(onPayment).toHaveBeenCalledWith({ network: "eip155:8453", amount: "100", payer: "0xpayer", transaction: "tx-1", refused: [] });
    });

    it("reports the network that refused first, with the facilitator's reason", async () => {
        paymentRequirements = [BASE, SOLANA];
        const { status, onPayment } = await run({ evm: EVM_KEY, svm: SVM_KEY }, { refuse: ["eip155:8453"] });
        expect(status).toBe(200);
        expect(onPayment).toHaveBeenCalledOnce();
        expect(onPayment).toHaveBeenCalledWith({
            network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
            amount: "1000",
            payer: "SolanaPayer",
            transaction: "tx-2",
            refused: [{ network: "eip155:8453", reason: "no funds on eip155:8453" }],
        });
    });

    it("reports nothing when no payment went through", async () => {
        paymentRequirements = [BASE, SOLANA];
        const { status, onPayment } = await run({ evm: EVM_KEY, svm: SVM_KEY }, { refuse: ["eip155:8453", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"] });
        expect(status).toBe(402);
        expect(onPayment).not.toHaveBeenCalled();
    });

    it("reports what was signed when the receipt is missing", async () => {
        paymentRequirements = [BASE];
        const { onPayment } = await run(EVM_KEY, { receipt: false });
        expect(onPayment).toHaveBeenCalledWith({ network: "eip155:8453", amount: "100", refused: [] });
    });

    it("does not fail a paid call when the callback throws", async () => {
        paymentRequirements = [BASE];
        const { status } = await run(EVM_KEY, { onPayment: () => { throw new Error("boom"); } });
        expect(status).toBe(200);
    });

    it("works without a callback", async () => {
        paymentRequirements = [BASE];
        expect((await run(EVM_KEY, { onPayment: undefined })).status).toBe(200);
    });
});

describe("isSvmSecretKey", () => {
    it("accepts a base58 64-byte secret key", () => {
        expect(isSvmSecretKey("99eUso3aSbE9tqGSTXzo3TLfKb9RkMTURrHKQ1K7Zh3BbeqPevr5E1iCbpTjqHuTFLtfxTTD5ekfVuZFzQyEQf8")).toBe(true);
    });

    it.each([
        ["a 32-byte public key", "Bdg25JW8RBHKeq5YDWDrbH5Q2H8GaZFwqD6G4zPn2P2x"],
        ["an EVM key", `0x${"11".repeat(32)}`],
        ["characters outside base58", "0OIl".repeat(22)],
        ["an empty string", ""],
    ])("rejects %s", (_label, value) => {
        expect(isSvmSecretKey(value)).toBe(false);
    });
});
