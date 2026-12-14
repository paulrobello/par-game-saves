export type Snapshot = {
	id: string;
	revision: number;
	payload: string;
	updatedAt: number;
};
export class AccessDenied extends Error {}
export class Conflict extends Error {}
export interface Transport {
	remove?(user: string, expected: Snapshot): Promise<void>;
	read(user: string): Promise<Snapshot | null>;
	write(
		user: string,
		expected: Snapshot | null,
		payload: string,
	): Promise<Snapshot>;
}
export interface Auth {
	current(): Promise<string | null>;
	signIn(): Promise<string>;
	signOut(): Promise<void>;
}
