import { afterEach, describe, expect, it, vi } from 'vitest';

const { workers } = vi.hoisted(() => ({ workers: [] as any[] }));

vi.mock('node:worker_threads', () => ({
	Worker: class {
		listeners = new Map<string, ((message: unknown) => void)[]>();
		terminationPromise: Promise<number> = Promise.resolve(0);
		terminate = vi.fn(() => this.terminationPromise);
		postMessage = vi.fn();

		constructor() {
			workers.push(this);
		}

		on(event: string, listener: (message: unknown) => void) {
			const listeners = this.listeners.get(event) ?? [];
			listeners.push(listener);
			this.listeners.set(event, listeners);
			return this;
		}

		emit(event: string, message: unknown) {
			for (const listener of this.listeners.get(event) ?? []) listener(message);
		}
	},
}));

import { runScriptInWorker } from '../nodes/Stagehand/run-script-worker';

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function runWorker(
	timeoutMs = 10000,
	options: { page?: Record<string, unknown>; signal?: AbortSignal } = {},
) {
	return runScriptInWorker({
		source: 'return "done"',
		timeoutMs,
		page: options.page ?? {},
		stagehand: {},
		input: {},
		onLog: () => undefined,
		jsonSchemaToZod: () => '',
		z: {},
		signal: options.signal,
	});
}

describe('Run Script worker lifecycle', () => {
	afterEach(() => {
		workers.splice(0);
		vi.useRealTimers();
	});

	it('waits for worker termination before returning its result', async () => {
		const termination = deferred<number>();
		const result = runWorker();
		workers[0].terminationPromise = termination.promise;
		workers[0].emit('message', { type: 'result', serialized: '"done"' });

		let completed = false;
		void result.finally(() => {
			completed = true;
		});
		await new Promise((resolve) => setImmediate(resolve));
		expect(completed).toBe(false);

		termination.resolve(0);
		await expect(result).resolves.toBe('done');
	});

	it('reports worker termination failure instead of returning a successful result', async () => {
		const result = runWorker();
		const worker = workers[0];
		worker.terminationPromise = Promise.reject(new Error('termination failed'));
		worker.emit('message', { type: 'result', serialized: '"done"' });

		await expect(result).rejects.toThrow('worker termination failed: termination failed');
	});

	it('stops broker admission after timeout and abandons pending calls at the grace bound', async () => {
		vi.useFakeTimers();
		const title = vi.fn(() => new Promise<string>(() => undefined));
		const result = runWorker(50, { page: { title } });
		const rejection = expect(result).rejects.toThrow('Run Script timed out after 50 ms');
		workers[0].emit('message', { id: 1, method: 'page.title', args: [] });

		await vi.advanceTimersByTimeAsync(50);
		workers[0].emit('message', { id: 2, method: 'page.title', args: [] });
		workers[0].emit('message', { type: 'result', serialized: '"late result"' });
		workers[0].emit('message', { type: 'failure', error: 'late failure' });
		expect(title).toHaveBeenCalledOnce();

		let completed = false;
		void result.then(
			() => {
				completed = true;
			},
			() => {
				completed = true;
			},
		);
		await vi.advanceTimersByTimeAsync(9999);
		expect(completed).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		await rejection;
		expect(completed).toBe(true);
	});

	it('stops broker admission after cancellation and waits only through the grace bound', async () => {
		vi.useFakeTimers();
		const controller = new AbortController();
		const title = vi.fn(() => new Promise<string>(() => undefined));
		const result = runWorker(10000, { page: { title }, signal: controller.signal });
		const rejection = expect(result).rejects.toThrow('Run Script was cancelled');
		workers[0].emit('message', { id: 1, method: 'page.title', args: [] });
		controller.abort();
		await vi.advanceTimersByTimeAsync(0);
		workers[0].emit('message', { id: 2, method: 'page.title', args: [] });
		expect(title).toHaveBeenCalledOnce();

		await vi.advanceTimersByTimeAsync(10000);
		await rejection;
	});
});
