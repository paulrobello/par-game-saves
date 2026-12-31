import {
	AccessDenied,
	type Auth,
	Conflict,
	type Snapshot,
	type Transport,
} from "./types";

export interface Options<T> {
	auth: Auth;
	transport: Transport;
	storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
	key: string;
	version: number;
	local: () => T;
	apply: (value: T) => void | Promise<void>;
	validate: (value: unknown) => value is T;
	active: () => boolean;
	changed: () => void;
}
interface Link {
	user: string;
	id: string;
	revision: number;
	value: string;
	updatedAt: number;
}
interface Copy<T> {
	value: T;
	time: number;
}
interface File<T> {
	version: number;
	value: T;
	history: Copy<T>[];
}
export type Status =
	| "denied"
	| "guest"
	| "ready"
	| "busy"
	| "offline"
	| "expired"
	| "preview"
	| "conflict"
	| "invalid"
	| "changed"
	| "deleteFailed"
	| "logoutFailed";
class Invalid extends Error {}
export class GameSaves<T> {
	status: Status = "guest";
	private running = false;
	private pendingBackup = false;
	private queued = false;
	private remote: Snapshot | null | undefined;
	private file: File<T> | undefined;
	private link: Link | null = null;
	private readonly options: Options<T>;
	constructor(options: Options<T>) {
		this.options = options;
		this.refresh();
	}
	get connected() {
		return Boolean(this.link);
	}
	get updatedAt() {
		return this.link?.updatedAt;
	}
	get cloudUpdatedAt() {
		return this.remote?.updatedAt;
	}
	get other() {
		return this.status === "conflict" || this.status === "preview"
			? this.file?.value
			: undefined;
	}
	get history(): readonly Copy<T>[] {
		return this.file?.history ?? [];
	}
	private refresh() {
		try {
			const raw = this.options.storage.getItem(this.options.key);
			this.link = raw ? JSON.parse(raw) : null;
			if (this.link && typeof this.link.user !== "string") throw new Invalid();
			this.status = this.link ? "ready" : "guest";
		} catch {
			this.link = null;
			this.status = "invalid";
		}
	}
	private remember(link: Link | null) {
		if (link)
			this.options.storage.setItem(this.options.key, JSON.stringify(link));
		else this.options.storage.removeItem(this.options.key);
		this.link = link;
	}
	private decode(snapshot: Snapshot): File<T> {
		try {
			const data = JSON.parse(snapshot.payload);
			if (
				data.version === this.options.version &&
				this.options.validate(data.value) &&
				Array.isArray(data.history) &&
				data.history.length <= 3 &&
				data.history.every(
					(copy: Copy<T>) =>
						Number.isFinite(copy.time) && this.options.validate(copy.value),
				)
			)
				return data;
		} catch {}
		throw new Invalid();
	}
	private async run(action: () => Promise<void>) {
		if (this.running || !this.options.active()) return;
		this.running = true;
		this.status = "busy";
		try {
			this.options.changed();
			await action();
		} catch (e) {
			this.status =
				e instanceof AccessDenied
					? "denied"
					: e instanceof Conflict
						? "changed"
						: e instanceof Invalid
							? "invalid"
							: "offline";
		} finally {
			this.running = false;
			if (this.status === "busy") this.status = this.link ? "ready" : "guest";
			this.options.changed();
			if (this.queued) {
				this.queued = false;
				void this.sync(true);
			}
		}
	}
	async signIn() {
		return this.run(async () => {
			const user = await this.options.auth.signIn();
			this.refresh();
			if (this.link?.user !== user) {
				// A new account never inherits a previous account's upload permission.
				this.remote = undefined;
				this.file = undefined;
				this.remember({ user, id: "", revision: 0, value: "", updatedAt: 0 });
			}
			this.status = "busy";
			if (this.options.active()) await this.reconcile();
		});
	}
	async signOut({ deleteCloud = false }: { deleteCloud?: boolean } = {}) {
		return this.run(async () => {
			if (deleteCloud) {
				const { auth, transport, active, storage, key } = this.options;
				const link = this.link;
				if (!link || !transport.remove) {
					this.status = "deleteFailed";
					return;
				}
				try {
					if ((await auth.current()) !== link.user) {
						this.status = "expired";
						return;
					}
					const remote = await transport.read(link.user);
					if (!active() || storage.getItem(key) !== JSON.stringify(link))
						throw new Conflict();
					if (remote) {
						const expected = this.remote === undefined ? link : this.remote;
						if (
							remote.id !== expected?.id ||
							remote.revision !== expected.revision
						)
							throw new Conflict();
						await transport.remove(link.user, remote);
					}
				} catch (error) {
					if (error instanceof Conflict || error instanceof AccessDenied)
						throw error;
					this.status = "deleteFailed";
					return;
				}
				if (storage.getItem(key) !== JSON.stringify(link)) throw new Conflict();
			}
			this.queued = false;
			this.remember(null);
			this.file = undefined;
			this.remote = undefined;
			this.pendingBackup = false;
			try {
				await this.options.auth.signOut();
			} catch {
				this.status = "logoutFailed";
			}
		});
	}
	async sync(backup = false) {
		if (backup && this.running) {
			this.queued = true;
			return;
		}
		this.pendingBackup ||= backup && this.connected;
		if (this.running || !this.options.active()) return;
		const before = this.link;
		this.refresh();
		if (!this.link) {
			this.file = undefined;
			if (before) this.options.changed();
			return;
		}
		if (this.link.user !== before?.user) {
			this.file = undefined;
			this.remote = undefined;
		}
		return this.run(() => this.reconcile());
	}
	// A closing page may not finish this write. The next sync compares the local save again.
	async flush() {
		const o = this.options,
			link = this.link,
			remote = this.remote,
			file = this.file;
		if (
			this.status !== "ready" ||
			!link ||
			!remote ||
			!file ||
			remote.id !== link.id ||
			remote.revision !== link.revision
		)
			return;
		const value = structuredClone(o.local());
		const serialized = JSON.stringify(value);
		if (serialized === link.value || !o.validate(value)) return;
		const next = { ...file, value };
		const payload = JSON.stringify(next);
		if (new TextEncoder().encode(payload).length > 512 * 1024) return;
		return this.run(async () => {
			if ((await o.auth.current()) !== link.user) {
				this.status = "expired";
				return;
			}
			if (o.storage.getItem(o.key) !== JSON.stringify(link)) return;
			const saved = await o.transport.write(link.user, remote, payload);
			if (o.storage.getItem(o.key) !== JSON.stringify(link)) return;
			this.file = next;
			this.remote = saved;
			this.remember({
				...link,
				revision: saved.revision,
				updatedAt: saved.updatedAt,
				value: serialized,
			});
		});
	}
	preview() {
		return this.run(() => this.reconcile("preview"));
	}
	cancelPreview() {
		if (this.status !== "preview") return;
		this.status =
			this.link?.id === this.remote?.id &&
			this.link?.revision === this.remote?.revision
				? "ready"
				: "conflict";
		this.options.changed();
	}
	private async reconcile(choice?: "local" | "cloud" | "preview" | number) {
		const o = this.options,
			link = this.link;
		if (!link) return;
		const sameLink = () => o.storage.getItem(o.key) === JSON.stringify(link);
		const stillLinked = () => o.active() && sameLink();
		const current = await o.auth.current();
		if (!stillLinked()) return;
		if (current !== link.user) {
			this.status = "expired";
			this.file = undefined;
			return;
		}
		const remote = await o.transport.read(current);
		if (!stillLinked()) return;
		const previous = this.remote;
		const file = remote ? this.decode(remote) : undefined;
		this.remote = remote;
		this.file = file;
		if (choice === "preview") {
			this.status = remote ? "preview" : "conflict";
			return;
		}
		if (
			choice !== undefined &&
			(previous === undefined ||
				remote?.id !== previous?.id ||
				remote?.revision !== previous?.revision)
		) {
			this.status = "changed";
			return;
		}
		const local = o.local(),
			serialized = JSON.stringify(local);
		const same =
			remote && remote.id === link.id && remote.revision === link.revision;
		const accept = (snap: Snapshot, value: T) => {
			this.remember({
				user: current,
				id: snap.id,
				revision: snap.revision,
				value: JSON.stringify(value),
				updatedAt: snap.updatedAt,
			});
			this.pendingBackup = false;
		};
		if (
			file &&
			remote &&
			choice === undefined &&
			JSON.stringify(file.value) === serialized
		) {
			accept(remote, local);
			return;
		}
		if (
			choice === "cloud" ||
			(choice === undefined && remote && !same && serialized === link.value)
		) {
			if (!file || !remote) throw new Invalid();
			await o.apply(structuredClone(file.value));
			if (stillLinked()) accept(remote, file.value);
			return;
		}
		if (choice === undefined && !same) {
			this.status = "conflict";
			return;
		}
		let selected = local;
		if (typeof choice === "number") {
			const copy = file?.history[choice];
			if (!copy) throw new Invalid();
			selected = copy.value;
			this.pendingBackup = true;
		}
		const value = structuredClone(selected);
		if (!o.validate(value)) throw new Invalid();
		const history = file?.history.slice() ?? [];
		if (
			remote &&
			file &&
			(choice !== undefined ||
				this.pendingBackup ||
				!history[0] ||
				Date.now() - history[0].time >= 3600000)
		) {
			history.unshift({ time: remote.updatedAt, value: file.value });
			history.length = Math.min(3, history.length);
		}
		const next = { version: o.version, value, history };
		const payload = JSON.stringify(next);
		if (new TextEncoder().encode(payload).length > 512 * 1024)
			throw new Invalid();
		const result = await o.transport.write(current, remote, payload);
		// The upload has already committed. A new local move or focus loss
		// must not discard its acknowledgement and turn the next sync into
		// a false cross-device conflict. Never acknowledge a replaced link.
		if (!sameLink()) return;
		if (typeof choice === "number") {
			// Restoring history also mutates local progress; it still requires
			// active ownership and a successful durable application.
			if (!stillLinked()) return;
			await o.apply(structuredClone(value));
			if (!stillLinked()) return;
		}
		this.remote = result;
		this.file = next;
		accept(result, value);
	}
	resolve(choice: "local" | "cloud" | number) {
		if (!this.link || this.remote === undefined) return;
		return this.run(() => this.reconcile(choice));
	}
}
