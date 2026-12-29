# Run Script

Stagehand's **Run Script** operation executes asynchronous JavaScript in a Node worker thread and exposes the active browser page and Stagehand methods through a small asynchronous broker.

## Trust boundary

Run Script is for fully trusted workflow authors. The worker is a lifecycle and timeout boundary, not a security sandbox. Script code has the same n8n process identity and can access Node APIs, environment variables, files, network, and any credentials available to the n8n process. Do not run scripts written by untrusted users. Node's [`vm` module is not a security mechanism](https://nodejs.org/api/vm.html); this operation does not use it.

## Inputs

- **Script**: JavaScript with top-level `await` and `return`. The script receives `page`, `stagehand`, the current item's JSON as `input`, `logger` with `log`, `info`, `warn`, `error`, and `debug` methods, and Zod v4 as `z`. Multiple browser and Stagehand calls can run in one script against the same page and Stagehand instance.
- **Script Timeout (ms)**: wall-clock deadline from 100 to 600000 ms; defaults to 30000 ms.

## Browser API

The broker keeps the live page and Stagehand instance in the parent n8n execution. Calls are asynchronous and return JSON-serializable values.

`page` supports `goto(url, options?)`, `reload(options?)`, `goBack(options?)`, `goForward(options?)`, `url()`, `title()`, `waitForLoadState(state, timeout?)`, `waitForTimeout(ms)`, `waitForSelector(selector, options?)`, `waitForFunction(expression, arg?, options?)`, and `evaluate(expression, arg?)`. `evaluate` and `waitForFunction` take expression strings. Navigation methods return a response object with `{ url, status, statusText, ok }`, or `null` when there is no response. `url()` and `title()` return strings; `waitForSelector()` returns a boolean; waits return `undefined`; evaluate and waitForFunction return their JSON-compatible page value.

`page.locator(selector)` supports `click(options?)`, `hover(options?)`, `fill(value, options?)`, `count()`, `isChecked()`, `inputValue()`, `isVisible()`, `innerText()`, `innerHtml()`, `textContent()`, `type(value, options?)`, and `selectOption(value, options?)`. These return the Stagehand Locator result: action methods return `undefined`, `count()` returns a number, `isChecked()` and `isVisible()` return booleans, text/value methods return strings (or `null` for `textContent()`), and `selectOption()` returns a string array.

`stagehand` supports `act(instruction)`, `observe(instruction?)`, and `extract(instruction, schema)`. `act()` returns Stagehand's `{ data, metadata }` result, where `data` contains `success`, `message`, `actionDescription`, and `actions`. `observe()` returns `{ data, metadata }`, where `data` is an array of observed actions with `selector`, `description`, and optional method and arguments. `extract()` takes a Zod v4 schema built with `z` and returns only Stagehand's extracted `.data` value. The schema is converted to JSON Schema for the worker broker, then rebuilt for Stagehand in the owning node process.

`logger` calls are included in the node's `messages` output when **Log Messages** is enabled. The item data is transferred to the script as structured worker data; it is not inserted into the script source.

Example:

```js
await page.goto('https://example.com');
const heading = await page.locator('h1').innerText();
await stagehand.act('click the first link');
const details = await stagehand.extract(
	'extract the page title and whether it has a heading',
	z.object({ title: z.string(), hasHeading: z.boolean() }),
);
return { heading, currentUrl: await page.url(), details };
```

The final result and broker responses must be JSON serializable. An `undefined` script result becomes `null`. Cyclic values, `BigInt`, and other values JSON cannot encode produce an operation error.

## Timeouts and failures

Script exceptions, worker errors, invalid results, timeout, and n8n execution cancellation fail the operation. On every terminal outcome, the node waits for worker termination before returning from the worker runner. After an error, timeout, or cancellation, it stops accepting broker requests and ignores later worker messages. Broker calls already in flight are allowed to finish for up to 10 seconds; if they remain pending after that grace period, the worker runner stops waiting for them and proceeds to Stagehand and CDP cleanup. An abandoned browser call can still finish later and change the page.

Stagehand close and CDP disconnect are both attempted after the worker runner finishes. The Stagehand browser handle's disconnect may wait up to 10 seconds for Stagehand close before dropping the CDP connection; if Stagehand close is still pending when the connection disconnects, the node reports that cleanup failure. Disconnect does not close the persistent remote browser. Terminating the worker does not roll back browser actions already sent through the broker. A call already in flight can finish and change the page after the script has timed out or been cancelled. Use a browser session where those side effects are acceptable.
