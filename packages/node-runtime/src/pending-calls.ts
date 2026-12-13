export function pendingCalls() {
	const pending = new Set<Promise<unknown>>();
	return {
		track<T>(running: Promise<T>) {
			pending.add(running);
			const remove = () => pending.delete(running);
			void running.then(remove, remove);
			return running;
		},
		drain: () => Promise.allSettled(pending),
	};
}
