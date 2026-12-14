import { afterEach, describe, expect, mock, test } from "bun:test";
import { ParTransport } from "../src/transport";
import { Conflict } from "../src/types";

const row = {
	userId: "user-a",
	game: "death",
	_id: "save-1",
	revision: 1,
	payload: "{}",
	updatedAt: 123,
};

const originalFetch = globalThis.fetch;
afterEach(() => {
	mock.restore();
	Object.defineProperty(globalThis, "fetch", {
		value: originalFetch,
		writable: true,
		configurable: true,
	});
});

describe("ParTransport", () => {
	test("reads the owner-filtered game row with cookie credentials", async () => {
		const fetch = mock(() =>
			Promise.resolve(
				new Response(JSON.stringify({ result: row }), { status: 200 }),
			),
		);
		Object.defineProperty(globalThis, "fetch", {
			value: fetch,
			writable: true,
			configurable: true,
		});
		const transport = new ParTransport("https://db.example/", "saves", "death");

		expect(await transport.read("user-a")).toEqual({
			id: "save-1",
			revision: 1,
			payload: "{}",
			updatedAt: 123,
		});
		expect(fetch).toHaveBeenCalledTimes(1);
		const request = fetch.mock.calls[0] as unknown as [string, RequestInit];
		expect(request[0]).toBe("https://db.example/api/query");
		expect(request[1].credentials).toBe("include");
		expect(JSON.parse(String(request[1].body))).toEqual({
			db: "saves",
			query: {
				table: "saves",
				index: "by_user_game",
				eq: ["user-a", "death"],
				first: true,
			},
		});
	});

	test("replaces only the expected revision in one transaction", async () => {
		const responses = [
			new Response(JSON.stringify({ results: [null] }), { status: 200 }),
			new Response(
				JSON.stringify({ result: { ...row, revision: 2, payload: "next" } }),
				{ status: 200 },
			),
		];
		const fetch = mock(() => Promise.resolve(responses.shift() as Response));
		Object.defineProperty(globalThis, "fetch", {
			value: fetch,
			writable: true,
			configurable: true,
		});
		const expected = {
			id: "save-1",
			revision: 1,
			payload: "{}",
			updatedAt: 123,
		};
		const result = await new ParTransport(
			"https://db.example",
			"saves",
			"death",
		).write("user-a", expected, "next");

		expect(result.revision).toBe(2);
		const request = fetch.mock.calls[0] as unknown as [string, RequestInit];
		expect(JSON.parse(String(request[1].body))).toEqual({
			db: "saves",
			txn: {
				steps: [
					{
						op: "expectFields",
						table: "saves",
						id: "save-1",
						expected: [{ path: ["revision"], value: 1 }],
					},
					{
						op: "replace",
						table: "saves",
						id: "save-1",
						doc: {
							userId: "user-a",
							game: "death",
							payload: "next",
							revision: 2,
							updatedAt: expect.any(Number),
						},
					},
				],
			},
		});
	});

	test("maps a stale revision response to Conflict", async () => {
		const fetch = mock(() =>
			Promise.resolve(
				new Response(JSON.stringify({ error: { code: "CONFLICT" } }), {
					status: 409,
				}),
			),
		);
		Object.defineProperty(globalThis, "fetch", {
			value: fetch,
			writable: true,
			configurable: true,
		});
		await expect(
			new ParTransport("https://db.example", "saves", "death").write(
				"user-a",
				{ id: "save-1", revision: 1, payload: "{}", updatedAt: 123 },
				"stale",
			),
		).rejects.toBeInstanceOf(Conflict);
	});
});
test("cloud delete checks owner, game and revision atomically", async () => {
	const fetch = mock(async () => Response.json({ results: [null, null] }));
	Object.defineProperty(globalThis, "fetch", {
		value: fetch,
		writable: true,
		configurable: true,
	});
	await new ParTransport("https://db.example", "saves", "death").remove(
		"user-a",
		{ id: "save-1", revision: 4, payload: "{}", updatedAt: 1 },
	);
	const [url, request] = fetch.mock.calls[0] as unknown as [
		string,
		RequestInit,
	];
	expect(url).toBe("https://db.example/api/mutate");
	expect(request.credentials).toBe("include");
	expect(JSON.parse(String(request.body)).txn.steps).toEqual([
		{
			op: "expectFields",
			table: "saves",
			id: "save-1",
			expected: [
				{ path: ["userId"], value: "user-a" },
				{ path: ["game"], value: "death" },
				{ path: ["revision"], value: 4 },
			],
		},
		{ op: "delete", table: "saves", id: "save-1" },
	]);
});
