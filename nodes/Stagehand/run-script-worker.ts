import { Worker } from 'node:worker_threads';

type RpcRequest = { id: number; method: string; args: unknown[] };
type RpcResponse = { id: number; value?: unknown; error?: string };

const BROKER_CLEANUP_GRACE_MS = 10000;

const workerSource = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const { z } = require(workerData.zodModulePath);
const pending = new Map();
let nextId = 0;
parentPort.on('message', ({ id, value, error }) => {
  const entry = pending.get(id);
  if (!entry) return;
  pending.delete(id);
  if (error) entry.reject(new Error(error)); else entry.resolve(value);
});
function rpc(method, ...args) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    parentPort.postMessage({ id, method, args });
  });
}
const locator = (selector) => new Proxy({}, { get: (_, method) => (...args) => rpc('page.locator', selector, String(method), ...args) });
const page = new Proxy({}, { get: (_, method) => method === 'locator' ? locator : (...args) => rpc('page.' + String(method), ...args) });
const stagehand = new Proxy({}, { get: (_, method) => (...args) => {
  if (method === 'extract') args[1] = z.toJSONSchema(args[1]);
  return rpc('stagehand.' + String(method), ...args);
} });
const logger = new Proxy({}, { get: (_, level) => (...args) => rpc('logger.' + String(level), ...args) });
(async () => {
  try {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const script = new AsyncFunction('page', 'stagehand', 'input', 'logger', 'z', workerData.source);
    const result = await script(page, stagehand, workerData.input, logger, z);
    const serialized = result === undefined ? 'null' : JSON.stringify(result);
    if (serialized === undefined) throw new Error('Run Script result is not JSON serializable');
    parentPort.postMessage({ type: 'result', serialized });
  } catch (error) {
    parentPort.postMessage({ type: 'failure', error: error instanceof Error ? error.message : String(error) });
  }
})();
`;

function toJsonValue(value: unknown): unknown {
	if (value === undefined) return null;
	const serialized = JSON.stringify(value);
	if (serialized === undefined) throw new Error('Operation result is not JSON serializable');
	return JSON.parse(serialized) as unknown;
}

export async function runScriptInWorker(options: {
	source: string;
	timeoutMs: number;
	signal?: AbortSignal;
	page: any;
	stagehand: any;
	input: unknown;
	onLog: (level: string, args: unknown[]) => void;
	jsonSchemaToZod: (schema: never) => string;
	z: any;
}): Promise<unknown> {
	const { source, timeoutMs, signal, page, stagehand, input, onLog, jsonSchemaToZod, z } = options;
	if (signal?.aborted) throw new Error('Run Script was cancelled');
	return await new Promise((resolve, reject) => {
		const worker = new Worker(workerSource, {
			eval: true,
			workerData: {
				source,
				input: toJsonValue(input),
				zodModulePath: require.resolve('zod-v4'),
			},
		});
		const inFlightBrokerCalls = new Set<Promise<void>>();
		let settled = false;
		const finish = (error?: Error, value?: unknown) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			void (async () => {
				let terminationError: Error | undefined;
				try {
					await worker.terminate();
				} catch (error) {
					terminationError = error instanceof Error ? error : new Error(String(error));
				}

				if (error && inFlightBrokerCalls.size) {
					const drain = Promise.allSettled([...inFlightBrokerCalls]);
					let graceTimer: ReturnType<typeof setTimeout> | undefined;
					const gracePeriod = new Promise<void>((done) => {
						graceTimer = setTimeout(done, BROKER_CLEANUP_GRACE_MS);
					});
					await Promise.race([drain, gracePeriod]);
					if (graceTimer) clearTimeout(graceTimer);
				}

				if (terminationError) {
					const message = error
						? `${error.message}; worker termination failed: ${terminationError.message}`
						: `Run Script worker termination failed: ${terminationError.message}`;
					const cause = error ?? terminationError;
					reject(new Error(message, { cause }));
				} else if (error) reject(error);
				else resolve(value);
			})();
		};
		const onAbort = () => finish(new Error('Run Script was cancelled'));
		const timer = setTimeout(
			() => finish(new Error(`Run Script timed out after ${timeoutMs} ms`)),
			timeoutMs,
		);
		signal?.addEventListener('abort', onAbort, { once: true });
		if (signal?.aborted) onAbort();
		worker.on('error', (error) => finish(error));
		worker.on('exit', (code) => {
			if (!settled)
				finish(new Error(`Run Script worker exited before returning a result (code ${code})`));
		});
		worker.on(
			'message',
			async (message: RpcRequest | { type: string; serialized?: string; error?: string }) => {
				if (settled) return;
				if ('type' in message) {
					if (message.type === 'result') {
						try {
							finish(undefined, JSON.parse(message.serialized ?? 'null') as unknown);
						} catch (error) {
							finish(error as Error);
						}
					} else if (message.type === 'failure')
						finish(new Error(message.error ?? 'Run Script failed'));
					return;
				}
				const brokerCall = (async () => {
					let response: RpcResponse;
					try {
						const args = message.args;
						let value: unknown;
						if (message.method.startsWith('page.locator')) {
							const [selector, method, ...methodArgs] = args as [string, string, ...unknown[]];
							const target = page.locator(selector);
							if (
								![
									'click',
									'hover',
									'fill',
									'count',
									'isChecked',
									'inputValue',
									'isVisible',
									'innerText',
									'innerHtml',
									'textContent',
									'type',
									'selectOption',
								].includes(method)
							)
								throw new Error(`Unsupported locator method: ${method}`);
							value = await target[method](...methodArgs);
						} else if (message.method.startsWith('page.')) {
							const method = message.method.slice(5);
							if (
								![
									'goto',
									'reload',
									'goBack',
									'goForward',
									'url',
									'title',
									'waitForLoadState',
									'waitForTimeout',
									'waitForSelector',
									'waitForFunction',
									'evaluate',
								].includes(method)
							)
								throw new Error(`Unsupported page method: ${method}`);
							if (method === 'evaluate' && typeof args[0] !== 'string')
								throw new Error('page.evaluate accepts a JavaScript expression string');
							value = await page[method](...args);
							if (['goto', 'reload', 'goBack', 'goForward'].includes(method)) {
								const response = value as {
									url: () => string;
									status: () => number;
									statusText: () => string;
									ok: () => boolean;
								} | null;
								value = response
									? {
											url: response.url(),
											status: response.status(),
											statusText: response.statusText(),
											ok: response.ok(),
										}
									: null;
							}
						} else if (message.method.startsWith('stagehand.')) {
							const method = message.method.slice(10);
							if (!['act', 'observe', 'extract'].includes(method))
								throw new Error(`Unsupported Stagehand method: ${method}`);
							if (method === 'extract') {
								const schema = new Function('z', `return ${jsonSchemaToZod(args[1] as never)};`)(z);
								value = (await stagehand.extract(args[0], schema, { page })).data;
							} else {
								value = await stagehand[method](args[0], { page });
							}
						} else if (message.method.startsWith('logger.')) {
							const level = message.method.slice(7);
							if (!['log', 'info', 'warn', 'error', 'debug'].includes(level))
								throw new Error(`Unsupported logger method: ${level}`);
							onLog(level, args);
							value = null;
						} else throw new Error(`Unsupported broker method: ${message.method}`);
						response = { id: message.id, value: toJsonValue(value) };
					} catch (error) {
						response = {
							id: message.id,
							error: error instanceof Error ? error.message : String(error),
						};
					}
					if (!settled) worker.postMessage(response);
				})();
				inFlightBrokerCalls.add(brokerCall);
				void brokerCall.finally(() => inFlightBrokerCalls.delete(brokerCall));
			},
		);
	});
}
