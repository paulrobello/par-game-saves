import { expect, test } from "bun:test";
import { AccessDenied, Conflict, GameSaves, type Snapshot } from "../src";

function fixture() {
	let row: Snapshot | null = null,
		user = "paul",
		offline = false,
		denied = false,
		race = false,
		requests = 0;
	let afterWrite: (() => void) | undefined;
	function device(points = 0, beforeApply?: () => Promise<void>) {
		let local = { points },
			active = true;
		const map = new Map<string, string>();
		const make = () =>
			new GameSaves({
				key: "game",
				version: 1,
				local: () => local,
				apply: async (value) => {
					await beforeApply?.();
					local = value;
				},
				storage: {
					getItem: (k) => map.get(k) ?? null,
					setItem: (k, v) => map.set(k, v),
					removeItem: (k) => map.delete(k),
				},
				validate: (v): v is { points: number } =>
					Number.isInteger((v as typeof local)?.points),
				active: () => active,
				changed: () => {},
				auth: {
					async current() {
						requests++;
						if (offline) throw new Error();
						return user;
					},
					async signIn() {
						return user;
					},
					async signOut() {},
				},
				transport: {
					async read() {
						if (denied) throw new AccessDenied();
						return row;
					},
					async remove(owner, expected) {
						if (race || owner !== user || row?.revision !== expected.revision)
							throw new Conflict();
						row = null;
					},
					async write(_, expected, payload) {
						if (race || expected?.revision !== row?.revision)
							throw new Conflict();
						row = {
							id: "row",
							revision: (row?.revision ?? 0) + 1,
							payload,
							updatedAt: Date.now(),
						};
						const callback = afterWrite;
						afterWrite = undefined;
						callback?.();
						return row;
					},
				},
			});
		return {
			s: make(),
			make,
			forget: () => map.delete("game"),
			points: () => local.points,
			play: (n: number) => {
				local.points = n;
			},
			resume: () => {
				active = true;
			},
			pause: () => {
				active = false;
			},
		};
	}
	return {
		device,
		afterWrite: (callback: () => void) => {
			afterWrite = callback;
		},
		requests: () => requests,
		points: () => (row ? JSON.parse(row.payload).value.points : null),
		other: () => {
			user = "other";
		},
		offline: (v: boolean) => {
			offline = v;
		},
		deny: () => {
			denied = true;
		},
		race: () => {
			race = true;
		},
		corrupt: () => {
			if (row) row.payload = "{}";
		},
	};
}
test("guests never contact auth, first upload requires consent, sign out leaves local progress", async () => {
	const f = fixture(),
		a = f.device(9);
	await a.s.sync();
	expect(f.requests()).toBe(0);
	await a.s.signIn();
	expect(f.points()).toBeNull();
	expect(a.s.status).toBe("conflict");
	await a.s.resolve("local");
	expect(f.points()).toBe(9);
	await a.s.signOut();
	a.play(11);
	await a.make().sync();
	expect(f.points()).toBe(9);
	expect(a.points()).toBe(11);
});
test("two devices resume and preserve divergent saves, including a second edit during review", async () => {
	const f = fixture(),
		a = f.device(10),
		b = f.device(5);
	await a.s.signIn();
	await a.s.resolve("local");
	await b.s.signIn();
	expect(b.s.other?.points).toBe(10);
	await b.s.resolve("cloud");
	expect(b.points()).toBe(10);
	a.play(11);
	await a.s.sync();
	await b.make().sync();
	expect(b.points()).toBe(11);
	b.play(12);
	a.play(13);
	await a.s.sync();
	await b.s.sync();
	expect(b.s.status).toBe("conflict");
	a.play(14);
	await a.s.sync();
	await b.s.resolve("local");
	expect(b.s.status).toBe("changed");
	expect(f.points()).toBe(14);
	await b.s.sync();
	await b.s.resolve("local");
	expect(f.points()).toBe(12);
});
test("offline progress survives reload, a different session never inherits it", async () => {
	const f = fixture(),
		a = f.device(2);
	await a.s.signIn();
	await a.s.resolve("local");
	f.offline(true);
	a.play(3);
	await a.s.sync();
	expect(a.s.status).toBe("offline");
	f.offline(false);
	await a.make().sync();
	expect(f.points()).toBe(3);
	f.other();
	a.play(4);
	await a.s.sync();
	expect(a.s.status).toBe("expired");
	expect(f.points()).toBe(3);
});
test("guards stale, unauthorized and malformed writes", async () => {
	const f = fixture(),
		a = f.device(1);
	await a.s.signIn();
	await a.s.resolve("local");
	a.play(2);
	f.race();
	await a.s.sync();
	expect(a.s.status).toBe("changed");
	expect(f.points()).toBe(1);
	f.corrupt();
	await a.s.sync();
	expect(a.s.status).toBe("invalid");
	expect(a.points()).toBe(2);
	f.deny();
	await a.s.sync();
	expect(a.s.status).toBe("denied");
});
test("restructuring retains three previous saves, restore preserves the replaced version", async () => {
	const f = fixture(),
		a = f.device(1);
	await a.s.signIn();
	await a.s.resolve("local");
	for (const n of [2, 3, 4, 5]) {
		a.play(n);
		await a.s.sync(true);
	}
	expect(a.s.history.map((c) => c.value.points)).toEqual([4, 3, 2]);
	await a.s.resolve(1);
	expect(a.points()).toBe(3);
	expect(f.points()).toBe(3);
	expect(a.s.history[0]?.value.points).toBe(5);
	a.pause();
	a.play(6);
	await a.s.sync();
	expect(f.points()).toBe(3);
});
test("a failed local restore cannot authorize a later overwrite", async () => {
	const f = fixture();
	const a = f.device(1);
	await a.s.signIn();
	await a.s.resolve("local");
	a.play(2);
	await a.s.sync(true);
	let failed = true;
	const b = f.device(9, async () => {
		if (failed) throw new Error("Local save failed");
	});
	await b.s.signIn();
	await b.s.resolve("cloud");
	expect(b.s.status).toBe("offline");
	expect(b.points()).toBe(9);
	await b.s.sync();
	expect(b.s.status).toBe("conflict");
	expect(f.points()).toBe(2);
	failed = false;
	await b.s.resolve("cloud");
	expect(b.points()).toBe(2);
	failed = true;
	await b.s.resolve(0);
	expect(b.s.status).toBe("offline");
	expect(b.points()).toBe(2);
	expect(f.points()).toBe(1);
	failed = false;
	await b.s.sync();
	expect(b.points()).toBe(1);
});
test("flush captures the outgoing device without advancing a paused game", async () => {
	const f = fixture(),
		a = f.device(2);
	await a.s.signIn();
	await a.s.resolve("local");
	a.play(3);
	const flight = a.s.flush();
	a.pause();
	await flight;
	expect(f.points()).toBe(3);
});
test("a stale restore never changes the local game", async () => {
	const f = fixture(),
		a = f.device(1);
	await a.s.signIn();
	await a.s.resolve("local");
	a.play(2);
	await a.s.sync(true);
	f.race();
	await a.s.resolve(0);
	expect(a.s.status).toBe("changed");
	expect(a.points()).toBe(2);
});
test("confirmed deletion clears history and link, preserves local progress and prevents silent re-upload", async () => {
	const f = fixture(),
		a = f.device(2),
		b = f.device(4);
	await a.s.signIn();
	await a.s.resolve("local");
	a.play(5);
	await a.s.sync(true);
	await b.s.signIn();
	await b.s.resolve("cloud");
	expect(a.s.history.length).toBe(1);
	await a.s.signOut({ deleteCloud: true });
	expect(f.points()).toBeNull();
	expect(a.points()).toBe(5);
	expect(a.make().connected).toBe(false);
	expect(a.s.history).toHaveLength(0);
	await b.s.sync();
	expect(b.s.status).toBe("conflict");
	expect(f.points()).toBeNull();
});
test("failed, stale or wrong-account deletion never detaches or erases progress", async () => {
	const f = fixture(),
		a = f.device(5);
	await a.s.signIn();
	await a.s.resolve("local");
	f.offline(true);
	await a.s.signOut({ deleteCloud: true });
	expect(a.s.status).toBe("deleteFailed");
	f.offline(false);
	f.race();
	await a.s.signOut({ deleteCloud: true });
	expect(a.s.status).toBe("changed");
	f.other();
	await a.s.signOut({ deleteCloud: true });
	expect(a.s.status).toBe("expired");
	expect(a.make().connected).toBe(true);
	expect(f.points()).toBe(5);
});
test("linked device can preview, cancel and load without uploading unsynced play", async () => {
	const f = fixture(),
		a = f.device(10);
	await a.s.signIn();
	await a.s.resolve("local");
	a.play(12);
	const resumed = a.make();
	await resumed.preview();
	expect(resumed.status).toBe("preview");
	expect(resumed.other?.points).toBe(10);
	expect(resumed.cloudUpdatedAt).toBeGreaterThan(0);
	resumed.cancelPreview();
	expect(resumed.status).toBe("ready");
	expect(a.points()).toBe(12);
	await resumed.preview();
	await resumed.resolve("cloud");
	expect(a.points()).toBe(10);
	expect(f.points()).toBe(10);
});
test("sign-in finishing while phone is inactive can load on return and rejects a stale preview", async () => {
	const f = fixture(),
		a = f.device(10),
		b = f.device(2);
	await a.s.signIn();
	await a.s.resolve("local");
	const login = b.s.signIn();
	b.pause();
	await login;
	b.resume();
	expect(b.s.connected).toBe(true);
	await b.s.preview();
	expect(b.s.other?.points).toBe(10);
	a.play(11);
	await a.s.sync();
	await b.s.resolve("cloud");
	expect(b.s.status).toBe("changed");
	expect(b.points()).toBe(2);
	await b.s.preview();
	await b.s.resolve("cloud");
	expect(b.points()).toBe(11);
});

test("an upload that completes during rapid play acknowledges its revision without replacing newer local progress", async () => {
	const f = fixture();
	const a = f.device(1);
	await a.s.signIn();
	await a.s.resolve("local");
	a.play(2);
	f.afterWrite(() => {
		a.pause();
		a.play(3);
	});
	await a.s.sync();
	expect(f.points()).toBe(2);
	expect(a.points()).toBe(3);
	a.resume();
	await a.s.sync();
	expect(a.s.status).toBe("ready");
	expect(f.points()).toBe(3);
	expect(a.points()).toBe(3);
});

test("a late upload acknowledgement never recreates a detached link", async () => {
	const f = fixture();
	const a = f.device(1);
	await a.s.signIn();
	await a.s.resolve("local");
	a.play(2);
	f.afterWrite(() => {
		a.pause();
		a.forget();
	});
	await a.s.sync();
	expect(f.points()).toBe(2);
	expect(a.make().connected).toBe(false);
	a.resume();
	a.play(3);
	await a.s.sync();
	expect(f.points()).toBe(2);
});
