import { AccessDenied, Conflict, type Snapshot, type Transport } from "./types";

type Document = {
	_id?: string;
	revision?: number;
	payload?: string;
	updatedAt?: number;
};
type JsonObject = Record<string, unknown>;

/** Cookie-authenticated, one-shot HTTP transport for a game's private save. */
export class ParTransport implements Transport {
	private readonly origin: string;
	private readonly database: string;
	private readonly game: string;

	constructor(origin: string, database: string, game: string) {
		this.origin = origin.replace(/\/+$/, "");
		this.database = database;
		this.game = game;
	}

	async read(user: string): Promise<Snapshot | null> {
		const body = await this.request("/api/query", {
			db: this.database,
			query: {
				table: "saves",
				index: "by_user_game",
				eq: [user, this.game],
				first: true,
			},
		});
		if (
			body.result !== null &&
			(!isRecord(body.result) ||
				body.result.userId !== user ||
				body.result.game !== this.game)
		)
			throw new AccessDenied();
		const document = body.result as Document | null;
		return document ? toSnapshot(document) : null;
	}

	async remove(user: string, expected: Snapshot): Promise<void> {
		const id = expected.id;
		const result = await this.request("/api/mutate", {
			db: this.database,
			txn: {
				steps: [
					{
						op: "expectFields",
						table: "saves",
						id,
						expected: [
							{ path: ["userId"], value: user },
							{ path: ["game"], value: this.game },
							{ path: ["revision"], value: expected.revision },
						],
					},
					{ op: "delete", table: "saves", id },
				],
			},
		});
		if (!Array.isArray(result.results) || result.results.length !== 2)
			throw new Error("Delete was not confirmed");
	}
	async write(
		user: string,
		expected: Snapshot | null,
		payload: string,
	): Promise<Snapshot> {
		const revision = (expected?.revision ?? 0) + 1;
		const document = {
			userId: user,
			game: this.game,
			payload,
			revision,
			updatedAt: Date.now(),
		};
		const steps = expected
			? [
					{
						op: "expectFields" as const,
						table: "saves",
						id: expected.id,
						expected: [{ path: ["revision"], value: expected.revision }],
					},
					{
						op: "replace" as const,
						table: "saves",
						id: expected.id,
						doc: document,
					},
				]
			: [{ op: "insert" as const, table: "saves", doc: document }];
		const body = await this.request("/api/mutate", {
			db: this.database,
			txn: { steps },
		});
		const results = body.results;
		if (
			expected === null &&
			(!Array.isArray(results) ||
				!isRecord(results[0]) ||
				typeof results[0].id !== "string")
		) {
			throw new Error("save insert returned no id");
		}
		const saved = await this.read(user);
		if (!saved) throw new Error("save mutation returned no document");
		if (saved.id !== expected?.id && expected !== null)
			throw new Conflict("save conflict");
		if (saved.revision !== revision || saved.payload !== payload)
			throw new Conflict("save conflict");
		return saved;
	}

	private async request(path: string, value: unknown): Promise<JsonObject> {
		const response = await fetch(`${this.origin}${path}`, {
			method: "POST",
			credentials: "include",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(value),
			signal: AbortSignal.timeout(15000),
			redirect: "error",
		});
		const body = (await response.json().catch(() => null)) as unknown;
		if (response.status === 403) throw new AccessDenied();
		if (!response.ok) {
			if (response.status === 409 || isConflict(body))
				throw new Conflict("save conflict");
			throw new Error(
				errorMessage(body) ?? `par-rt-db request failed (${response.status})`,
			);
		}
		if (!isRecord(body)) throw new Error("par-rt-db returned invalid JSON");
		return body;
	}
}

function isConflict(value: unknown): boolean {
	if (!isRecord(value)) return false;
	const error = value.error;
	return Boolean(isRecord(error) && error.code === "CONFLICT");
}

function errorMessage(value: unknown): string | undefined {
	if (!isRecord(value)) return undefined;
	const error = value.error;
	if (!isRecord(error)) return undefined;
	const message = error.message;
	return typeof message === "string" ? message : undefined;
}

function isRecord(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toSnapshot(document: Document): Snapshot {
	if (
		typeof document._id !== "string" ||
		typeof document.revision !== "number" ||
		typeof document.payload !== "string" ||
		typeof document.updatedAt !== "number"
	) {
		throw new Error("par-rt-db returned an invalid save document");
	}
	return {
		id: document._id,
		revision: document.revision,
		payload: document.payload,
		updatedAt: document.updatedAt,
	};
}
