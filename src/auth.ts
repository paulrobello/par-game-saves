type AuthUser = {
	userId?: unknown;
	email?: unknown;
};

type BeginResponse = {
	authorizeUrl: string;
	state: string;
};

type PollResponse = {
	status: "pending" | "complete" | "expired" | "error";
	user?: AuthUser;
};

const POLL_INTERVAL_MS = 800;
const POLL_TIMEOUT_MS = 180_000;
const REQUEST_TIMEOUT_MS = 15_000;

function apiUrl(origin: string, path: string): string {
	return `${origin.replace(/\/+$/, "")}${path}`;
}

async function json<T>(response: Response): Promise<T> {
	if (!response.ok)
		throw new Error(`authentication request failed (${response.status})`);
	return (await response.json()) as T;
}

function fetchBounded(
	input: RequestInfo | URL,
	init: RequestInit,
): Promise<Response> {
	return fetch(input, {
		...init,
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		cache: "no-store",
		redirect: "error",
	});
}

export class GoogleAuth {
	private readonly origin: string;

	private email: string | null = null;
	get accountEmail() {
		return this.email;
	}
	constructor(
		origin: string,
		private readonly options: { selectAccount?: boolean } = {},
	) {
		this.origin = origin.replace(/\/+$/, "");
	}

	async current(): Promise<string | null> {
		this.email = null;
		const response = await fetchBounded(apiUrl(this.origin, "/auth/me"), {
			credentials: "include",
		});
		if (response.status === 401) return null;
		const body = await json<{ user?: AuthUser }>(response);
		if (typeof body.user?.userId !== "string") return null;
		this.email = typeof body.user.email === "string" ? body.user.email : null;
		return body.user.userId;
	}

	async signIn(): Promise<string> {
		this.email = null;
		const popup =
			typeof window === "undefined"
				? null
				: window.open("about:blank", "_blank", "popup,width=560,height=720");
		if (!popup) throw new Error("Google popup blocked");
		popup.opener = null;
		const appOrigin =
			typeof window !== "undefined" && window.location?.origin
				? window.location.origin
				: this.origin;
		try {
			const begin = await json<BeginResponse>(
				await fetchBounded(
					apiUrl(
						this.origin,
						`/auth/google/begin?origin=${encodeURIComponent(appOrigin)}&mode=cookie`,
					),
					{ credentials: "include" },
				),
			);
			const authorizeUrl = new URL(begin.authorizeUrl);
			if (authorizeUrl.origin !== "https://accounts.google.com")
				throw new Error("Google sign-in returned an invalid authorize URL");
			if (this.options.selectAccount)
				authorizeUrl.searchParams.set("prompt", "select_account");
			popup.location.href = authorizeUrl.href;

			const deadline = Date.now() + POLL_TIMEOUT_MS;
			while (Date.now() < deadline) {
				const poll = await json<PollResponse>(
					await fetchBounded(
						apiUrl(
							this.origin,
							`/auth/state?state=${encodeURIComponent(begin.state)}`,
						),
						{ credentials: "include" },
					),
				);
				if (poll.status === "complete") {
					const accountId = poll.user?.userId;
					if (typeof accountId !== "string" || accountId.length === 0)
						throw new Error("authentication completed without an account id");
					return accountId;
				}
				if (poll.status === "expired" || poll.status === "error")
					throw new Error(`Google sign-in ${poll.status}`);
				// Cross-origin opener isolation can report a live Google popup as closed.
				await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
			}
			throw new Error("Google sign-in timed out");
		} catch (error) {
			try {
				popup?.close();
			} catch {
				// Popup may already be closed or inaccessible.
			}
			throw error;
		}
	}

	async signOut(): Promise<void> {
		this.email = null;
		const response = await fetchBounded(apiUrl(this.origin, "/auth/logout"), {
			method: "POST",
			credentials: "include",
		});
		if (!response.ok)
			throw new Error(`authentication request failed (${response.status})`);
	}
}
