/** In-process stand-in for `pi.events` (emit is synchronous, on returns an unsubscribe). */
export function hostBus() {
	const listeners = new Map<string, Set<(data: unknown) => void>>(),
		unsubscribed: string[] = [];
	return {
		on(channel: string, handler: (data: unknown) => void) {
			const set = listeners.get(channel) ?? new Set();
			set.add(handler);
			listeners.set(channel, set);
			return () => {
				set.delete(handler);
				unsubscribed.push(channel);
			};
		},
		emit(channel: string, data: unknown) {
			for (const handler of listeners.get(channel) ?? []) handler(data);
		},
		channels: () => [...listeners.entries()].filter(([, set]) => set.size).map(([channel]) => channel),
		unsubscribed,
	};
}
