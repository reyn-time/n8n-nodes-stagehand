import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AIMessage } from '@langchain/core/messages';
import { z } from 'zod-v4';

const { instances, stagehandCreate, browserConnect, browserDisconnect, state } = vi.hoisted(() => {
	const instances = [];
	const state = {
		stagehandCloseError: undefined,
		stagehandClosePending: false,
		stagehandClosePromise: undefined,
	};
	const browserDisconnect = vi.fn(async () => {
		await Promise.resolve();
		if (state.stagehandClosePending) return;
		if (state.stagehandClosePromise) await state.stagehandClosePromise;
	});
	const page = {
		locator: vi.fn(() => ({
			click: vi.fn(async () => undefined),
			innerText: vi.fn(async () => 'Example title'),
		})),
		goto: vi.fn(async (url) => ({
			url: () => url,
			status: () => 200,
			statusText: () => 'OK',
			ok: () => true,
		})),
		title: vi.fn(async () => 'Page title'),
	};
	const browser = {
		context: { activePage: vi.fn(async () => page) },
		disconnect: browserDisconnect,
	};
	const browserConnect = vi.fn(async () => browser);
	const stagehandCreate = vi.fn(async (options) => {
		const close = vi.fn(() => {
			state.stagehandClosePromise = state.stagehandClosePending
				? new Promise(() => undefined)
				: state.stagehandCloseError
					? Promise.reject(state.stagehandCloseError)
					: Promise.resolve();
			return state.stagehandClosePromise;
		});
		instances.push({ options, close });
		const generateStructured = async (name, schema, text) => {
			const output = await options.model.generate({
				messages: [{ role: 'user', content: [{ type: 'text', text }] }],
				responseFormat: { type: 'json_schema', name, schema },
			});
			return output.structuredContent;
		};
		return {
			act: async (instruction) => {
				options.logging.onLog?.({ level: 'info', message: 'Act requested', data: {} });
				const result = await generateStructured(
					'actResult',
					{
						type: 'object',
						properties: { instruction: { type: 'string' } },
						required: ['instruction'],
					},
					instruction,
				);
				return { instruction: result.instruction };
			},
			observe: async (instruction) => {
				options.logging.onLog?.({ level: 'info', message: 'Observe requested', data: {} });
				return generateStructured(
					'observeResult',
					{
						type: 'object',
						properties: { instruction: { type: 'string' } },
						required: ['instruction'],
					},
					instruction ?? '',
				);
			},
			extract: async (instruction, schema) => {
				const result = await generateStructured(
					'extractResult',
					z.toJSONSchema(schema),
					instruction,
				);
				return { data: result };
			},
			close,
		};
	});
	return { instances, stagehandCreate, browserConnect, browserDisconnect, state };
});

vi.mock('@browserbasehq/stagehand', () => ({
	Stagehand: { create: stagehandCreate },
	localBrowser: { connect: browserConnect },
}));

import { Stagehand } from '../nodes/Stagehand/Stagehand.node';

function chatModel(response) {
	const structuredInvoke = vi.fn(async () => ({
		parsed: response,
		raw: new AIMessage({
			content: '',
			usage_metadata: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
		}),
	}));
	const invoke = vi.fn(async () => new AIMessage('response text'));
	const withStructuredOutput = vi.fn(() => ({ invoke: structuredInvoke }));
	const bindTools = vi.fn(() => ({ invoke }));
	return {
		model: { modelName: 'connected-chat-model', invoke, withStructuredOutput, bindTools },
		invoke,
		structuredInvoke,
		withStructuredOutput,
		bindTools,
	};
}

function executionContext(operation, model, options = {}) {
	const parameters = {
		operation,
		cdpUrl: 'ws://localhost:9222',
		instruction: 'click continue',
		'options.enableCaching': true,
		'options.logMessages': true,
		'options.verbose': 1,
		...options,
	};
	return {
		getInputData: () => options.items ?? [{ json: options.input ?? {} }],
		getInputConnectionData: async () => model,
		getNodeParameter: (name, _index, fallback) => parameters[name] ?? fallback,
		getNode: () => ({ name: 'Stagehand' }),
		getExecutionCancelSignal: () => options.signal,
	};
}

describe('Stagehand connected Chat Model', () => {
	beforeEach(() => {
		instances.splice(0);
		stagehandCreate.mockClear();
		browserConnect.mockClear();
		browserDisconnect.mockClear();
		state.stagehandCloseError = undefined;
		state.stagehandClosePending = false;
		state.stagehandClosePromise = undefined;
	});

	it('uses the connected model for Act and reports logs without exposing credentials', async () => {
		const connected = chatModel({ instruction: 'click continue' });
		const result = await Stagehand.prototype.execute.call(executionContext('act', connected.model));
		const options = instances[0].options;

		expect(result[0][0].json.result).toEqual({ instruction: 'click continue' });
		expect(options.cache).toBe(true);
		expect(options.model).toBeDefined();
		expect(connected.withStructuredOutput).toHaveBeenCalledWith(expect.any(Object), {
			name: 'actResult',
			includeRaw: true,
		});
		expect(connected.structuredInvoke).toHaveBeenCalledWith(expect.any(Array), { maxTokens: 4096 });
		expect(result[0][0].json.messages).toEqual([
			{ level: 'info', message: 'Act requested', data: {} },
		]);
		expect(browserConnect).toHaveBeenCalledWith({ cdpUrl: 'ws://localhost:9222' });
		expect(browserDisconnect).toHaveBeenCalledOnce();
	});

	it('uses the connected model for Observe and honors the token limit', async () => {
		const connected = chatModel({ instruction: 'find continue' });
		const result = await Stagehand.prototype.execute.call(
			executionContext('observe', connected.model, {
				'options.maxOutputTokens': 1200,
			}),
		);

		expect(result[0][0].json.result).toEqual({ instruction: 'find continue' });
		expect(connected.structuredInvoke).toHaveBeenCalledWith(expect.any(Array), { maxTokens: 1200 });
		expect(result[0][0].json.messages).toEqual([
			{ level: 'info', message: 'Observe requested', data: {} },
		]);
	});

	it('validates extraction output through the connected model schema boundary', async () => {
		const connected = chatModel({ title: 'Page title' });
		const context = executionContext('extract', connected.model, {
			schemaSource: 'example',
			exampleJson: '{"title":"Example"}',
		});
		const result = await Stagehand.prototype.execute.call(context);

		expect(result[0][0].json.result).toEqual({ title: 'Page title' });
		expect(connected.withStructuredOutput).toHaveBeenCalledWith(expect.any(Object), {
			name: 'extractResult',
			includeRaw: true,
		});
	});

	it('returns a node error when structured output is unsupported', async () => {
		const connected = chatModel({ title: 'Page title' });
		delete connected.model.withStructuredOutput;
		const result = await Stagehand.prototype.execute.call(executionContext('act', connected.model));

		expect(result[0][0].error.message).toContain('does not support structured output');
	});

	it('passes screenshot content and tool calls through the Stagehand model callback', async () => {
		const connected = chatModel({});
		await Stagehand.prototype.execute.call(executionContext('act', connected.model));
		connected.invoke.mockResolvedValue(
			new AIMessage({
				content: '',
				tool_calls: [{ id: 'call-1', name: 'click', args: { element: 2 } }],
			}),
		);
		const result = await instances[0].options.model.generate({
			messages: [
				{
					role: 'user',
					content: [
						{ type: 'text', text: 'Click the button' },
						{ type: 'image', data: 'c2NyZWVuc2hvdA==', mimeType: 'image/png' },
					],
				},
			],
			tools: [{ name: 'click', description: 'Click an element', inputSchema: { type: 'object' } }],
			toolChoice: { mode: 'required' },
			responseFormat: { type: 'text' },
		});

		expect(connected.bindTools).toHaveBeenCalledWith(
			[{ name: 'click', description: 'Click an element', parameters: { type: 'object' } }],
			{ tool_choice: 'required' },
		);
		expect(connected.invoke.mock.calls.at(-1)[0][0].content).toEqual([
			{ type: 'text', text: 'Click the button' },
			{ type: 'image_url', image_url: { url: 'data:image/png;base64,c2NyZWVuc2hvdA==' } },
		]);
		expect(result).toMatchObject({
			role: 'assistant',
			outputFormat: 'text',
			content: [{ type: 'tool_use', id: 'call-1', name: 'click', input: { element: 2 } }],
		});
	});

	it('runs multiple asynchronous browser and Stagehand calls with item data and logging in one script', async () => {
		const connected = chatModel({ instruction: 'click continue' });
		const context = executionContext('runScript', connected.model, {
			script: `
				const titles = [];
				for (let index = 0; index < input.steps; index++) {
					await page.goto('https://example.com/' + index);
					titles.push(await page.title());
					await stagehand.act('continue');
				}
				logger.info('finished', input.label);
				return { titles, label: input.label, processType: typeof process };
			`,
			input: { steps: 2, label: 'quoted source: `; process.exit()`' },
		});
		const result = await Stagehand.prototype.execute.call(context);

		expect(result[0][0].error?.message).toBeUndefined();
		expect(result[0][0].json.result).toEqual({
			titles: ['Page title', 'Page title'],
			label: 'quoted source: `; process.exit()`',
			processType: 'object',
		});
		expect(stagehandCreate).toHaveBeenCalledOnce();
		expect(connected.structuredInvoke).toHaveBeenCalledTimes(2);
		expect(result[0][0].json.messages).toContainEqual({
			level: 'info',
			message: 'finished quoted source: `; process.exit()`',
			data: ['finished', 'quoted source: `; process.exit()`'],
		});
		expect(instances[0].close).toHaveBeenCalledOnce();
		expect(browserDisconnect).toHaveBeenCalledOnce();
	});

	it('runs locators, AI actions, and Zod structured extraction sequentially in one script session', async () => {
		const connected = chatModel({ instruction: 'clicked', title: 'Example title' });
		const result = await Stagehand.prototype.execute.call(
			executionContext('runScript', connected.model, {
				script: `
					const heading = await page.locator('h1').innerText();
					const action = await stagehand.act('click the first link');
					const details = await stagehand.extract(
						'extract the title',
						z.object({ title: z.string(), score: z.number().int().optional() }),
					);
					return { heading, action, details };
				`,
			}),
		);

		expect(result[0][0].error?.message).toBeUndefined();
		expect(result[0][0].json.result).toEqual({
			heading: 'Example title',
			action: { instruction: 'clicked' },
			details: { instruction: 'clicked', title: 'Example title' },
		});
		expect(stagehandCreate).toHaveBeenCalledOnce();
		expect(connected.structuredInvoke).toHaveBeenCalledTimes(2);
		expect(connected.withStructuredOutput).toHaveBeenCalledTimes(2);
		expect(instances[0].close).toHaveBeenCalledOnce();
	});

	it('returns an informative script error and closes Stagehand and the CDP connection', async () => {
		const connected = chatModel({});
		const result = await Stagehand.prototype.execute.call(
			executionContext('runScript', connected.model, {
				script: "throw new Error('script exploded')",
			}),
		);

		expect(result[0][0].error.message).toContain('script exploded');
		expect(instances[0].close).toHaveBeenCalledOnce();
		expect(browserDisconnect).toHaveBeenCalledOnce();
	});

	it('returns a broker error and closes Stagehand and the CDP connection', async () => {
		const connected = chatModel({});
		const result = await Stagehand.prototype.execute.call(
			executionContext('runScript', connected.model, {
				script: 'await page.notARealMethod()',
			}),
		);

		expect(result[0][0].error.message).toContain('Unsupported page method: notARealMethod');
		expect(instances[0].close).toHaveBeenCalledOnce();
		expect(browserDisconnect).toHaveBeenCalledOnce();
	});

	it('times out a non-yielding script and releases the browser session', async () => {
		const connected = chatModel({});
		const result = await Stagehand.prototype.execute.call(
			executionContext('runScript', connected.model, {
				script: 'while (true) {}',
				timeoutMs: 100,
			}),
		);

		expect(result[0][0].error.message).toContain('timed out after 100 ms');
		expect(instances[0].close).toHaveBeenCalledOnce();
		expect(browserDisconnect).toHaveBeenCalledOnce();
	});

	it('releases the browser session when Run Script is cancelled', async () => {
		const controller = new AbortController();
		controller.abort();
		const connected = chatModel({});
		const result = await Stagehand.prototype.execute.call(
			executionContext('runScript', connected.model, {
				script: 'return 1',
				signal: controller.signal,
			}),
		);

		expect(result[0][0].error.message).toContain('cancelled');
		expect(instances[0].close).toHaveBeenCalledOnce();
		expect(browserDisconnect).toHaveBeenCalledOnce();
	});

	it('returns a cleanup error after a successful operation and still disconnects CDP', async () => {
		state.stagehandCloseError = new Error('Stagehand close failed');
		const connected = chatModel({ instruction: 'click continue' });
		const result = await Stagehand.prototype.execute.call(executionContext('act', connected.model));

		expect(result[0][0].error.message).toContain('Stagehand close failed');
		expect(instances[0].close).toHaveBeenCalledOnce();
		expect(browserDisconnect).toHaveBeenCalledOnce();
	});

	it('preserves the operation error when Stagehand close also fails', async () => {
		state.stagehandCloseError = new Error('Stagehand close failed');
		const connected = chatModel({});
		const result = await Stagehand.prototype.execute.call(
			executionContext('runScript', connected.model, {
				script: "throw new Error('script exploded')",
			}),
		);

		expect(result[0][0].error.message).toContain('script exploded');
		expect(result[0][0].error.message).toContain('Stagehand close failed');
		expect(browserDisconnect).toHaveBeenCalledOnce();
	});

	it('returns a CDP disconnect error after Stagehand has closed', async () => {
		browserDisconnect.mockRejectedValueOnce(new Error('CDP disconnect failed'));
		const connected = chatModel({ instruction: 'click continue' });
		const result = await Stagehand.prototype.execute.call(executionContext('act', connected.model));

		expect(result[0][0].error.message).toContain('CDP disconnect failed');
		expect(instances[0].close).toHaveBeenCalledOnce();
		expect(browserDisconnect).toHaveBeenCalledOnce();
	});

	it('continues to CDP disconnect when Stagehand close stalls after timeout', async () => {
		state.stagehandClosePending = true;
		const connected = chatModel({});
		const result = await Stagehand.prototype.execute.call(
			executionContext('runScript', connected.model, {
				script: 'while (true) {}',
				timeoutMs: 100,
			}),
		);

		expect(result[0][0].error.message).toContain('timed out after 100 ms');
		expect(result[0][0].error.message).toContain('Stagehand close did not finish');
		expect(instances[0].close).toHaveBeenCalledOnce();
		expect(browserDisconnect).toHaveBeenCalledOnce();
	});
});
