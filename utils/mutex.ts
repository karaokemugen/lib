// Mutual exclusion class, for serializing race-sensitive functions where queues like fastq are not suited
// Lightweight own implementation of async-mutex since the npm package is unmaintained 

export class Mutex {
	private last = Promise.resolve();

	// Wait for a lock release and aquire the current slot
	async acquire(): Promise<() => void> {
		const previous = this.last;
		let release: () => void;
		this.last = new Promise(resolve => {
			release = resolve;
		});
		await previous;
		return release;
	}

	// Run a function serially per class instance, so it is never called twice at the same moment
	async run<T>(fn: () => Promise<T>): Promise<T> {
		const release = await this.acquire();
		try {
			return await fn();
		} finally {
			release();
		}
	}
}
