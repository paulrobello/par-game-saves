import { expect, test } from "bun:test";
import { GoogleAuth } from "../src/auth";

const origin = "https://game.example";

test("GoogleAuth uses cookie-mode OAuth and returns the account id", async () => {
	const requests: Request[] = [];
	const previousFetch = globalThis.fetch;
	const previousWindow = globalThis.window;
	const opened: string[] = [];
	const popup = { closed: true } as Window;
	Object.defineProperty(popup, "location", {
		value: {
			set href(value: string) {
				opened.push(value);
			},
		},
	});
	globalThis.window = {
		location: { origin },
		open: () => popup,
	} as unknown as Window & typeof globalThis;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		requests.push(request);
		if (new URL(request.url).pathname === "/auth/google/begin")
			return Response.json({
				authorizeUrl: "https://accounts.google.com/o",
				state: "state-1",
			});
		if (requests.length === 2) return Response.json({ status: "pending" });
		return Response.json({ status: "complete", user: { userId: "acct-7" } });
	}) as typeof fetch;
	try {
		expect(await new GoogleAuth(origin).signIn()).toBe("acct-7");
		expect(opened).toEqual(["https://accounts.google.com/o"]);
		await new GoogleAuth(origin, { selectAccount: true }).signIn();
		const [begin, poll] = requests;
		if (!opened[1] || !begin || !poll)
			throw new Error("Missing OAuth requests");
		expect(new URL(opened[1]).searchParams.get("prompt")).toBe(
			"select_account",
		);
		expect(new URL(begin.url).pathname).toBe("/auth/google/begin");
		expect(new URL(begin.url).searchParams.get("mode")).toBe("cookie");
		expect(begin.credentials).toBe("include");
		expect(new URL(poll.url).pathname).toBe("/auth/state");
		expect(poll.credentials).toBe("include");
	} finally {
		globalThis.fetch = previousFetch;
		globalThis.window = previousWindow;
	}
});

test("current and signOut use the cookie session without exposing a token", async () => {
	const requests: Request[] = [];
	const previousFetch = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		requests.push(request);
		return request.method === "GET"
			? Response.json({
					user: { userId: "acct-9", email: "player@example.com" },
				})
			: new Response(null, { status: 204 });
	}) as typeof fetch;
	try {
		const auth = new GoogleAuth(origin);
		expect(await auth.current()).toBe("acct-9");
		expect(auth.accountEmail).toBe("player@example.com");
		await auth.signOut();
		expect(auth.accountEmail).toBeNull();
		expect(
			requests.map((request) => [
				request.method,
				new URL(request.url).pathname,
			]),
		).toEqual([
			["GET", "/auth/me"],
			["POST", "/auth/logout"],
		]);
		expect(requests.every((request) => request.credentials === "include")).toBe(
			true,
		);
	} finally {
		globalThis.fetch = previousFetch;
	}
});
