<p><img src="https://raw.githubusercontent.com/Expressive-Tea/green-tea/main/assets/logo.png" width="80" alt="" /></p>

# Green Tea

Green Tea is a TypeScript HTTP framework for APIs built around a dependency graph. Each step
declares what it needs and provides. Green Tea works out the execution order, catches missing
dependencies at startup, and runs the steps each route needs. You can inspect that order while
debugging or reviewing a route.

## Install

For the Node quick start, use Node.js 22 or newer. In a new project directory, run:

```bash
npm init -y
npm install @green-tea/core@rc
npm install --save-dev tsx
```

`reflect-metadata` is installed with core. On Node, install the optional peer `ws` for WebSockets
or mesh, and `busboy` for multipart uploads.

## Quick start

Save this as `tsconfig.json` to enable TypeScript's legacy decorators:

```json
{
  "compilerOptions": {
    "experimentalDecorators": true
  }
}
```

Save this as `server.ts`:

```ts
import { createApp, Get, Module, needs, Route, Step } from '@green-tea/core';

@Step({ provides: 'greeting' })
class Greeting {
  run() {
    return { greeting: 'Hello from Green Tea' };
  }
}

@Route('/hello')
class Hello {
  @Get('/')
  get(@needs('greeting') greeting: string) {
    return { greeting };
  }
}

@Module({ mountpoint: '/', steps: [Greeting], controllers: [Hello] })
class Api {}

const app = createApp({ modules: [Api] });
void app.listen(3000);
```

Run `npx tsx server.ts`, then open `http://localhost:3000/hello` in your browser.
The response is `{"greeting":"Hello from Green Tea"}`. The handler's `@needs('greeting')`
tells Green Tea to run the `Greeting` step first.

## Features

- Compile-time dependency checks with typed `flow` and startup checks for decorated routes.
- Steps that do not need each other run at the same time; `guard: true` makes auth or a rate limit run first.
- Pipeline inspection with `app.explain()` and `app.graph()`, plus OpenAPI 3.1 generation.
- Standard Schema validation, JSON and form parsing, and optional multipart uploads.
- SSE, NDJSON, and WebSockets built on `AsyncIterable`, with backpressure and cleanup.
- Secure response headers, CORS, request limits, health probes, and graceful shutdown where supported.
- Scoped plugins, request lifecycle events, and dependency overrides for tests.

## Runtime support

| Runtime | Entry point |
| --- | --- |
| Node.js 22+ | `@green-tea/core` with `app.listen()` |
| Deno | `@green-tea/core/deno` with `serveDeno()` |
| Bun | `@green-tea/core/bun` with `serveBun()` |
| Cloudflare Workers | `@green-tea/core/edge` with `edgeHandler()` and `nodejs_compat` |

See the [runtime guide](https://green-tea.expressive-tea.io/docs/guides/runtimes/) for runtime-specific limits.

## Stability

Core is on the release-candidate track. The public API has been frozen since RC.1, with fixes
through the first stable release. [API stability and calendar versioning](https://green-tea.expressive-tea.io/docs/stability/)

Mesh is in beta and requires `experimental: true`. Its API and wire protocol may change
between releases. [Mesh guide and current limits](https://green-tea.expressive-tea.io/docs/guides/mesh/)

## Documentation

- [Full docs](https://green-tea.expressive-tea.io/docs/) and [getting started](https://green-tea.expressive-tea.io/docs/getting-started/), including the Matcha CLI.
- [Why Green Tea uses a dependency graph](https://green-tea.expressive-tea.io/docs/concepts/the-graph/) and [what work the framework handles](https://green-tea.expressive-tea.io/#:~:text=Who%20should%20do%20the%20infrastructure%20work).
- [Typed flow and the decorator layer](https://green-tea.expressive-tea.io/docs/concepts/the-graph/#two-layers) and [why the decorators are legacy](https://green-tea.expressive-tea.io/docs/concepts/the-graph/#why-legacy-decorators).
- [Routing](https://green-tea.expressive-tea.io/docs/guides/routing/) and [argument decorators](https://green-tea.expressive-tea.io/docs/guides/arguments/).
- [Real-time streaming and fan-out](https://green-tea.expressive-tea.io/docs/guides/streaming/).
- [Security defaults](https://green-tea.expressive-tea.io/docs/guides/security/), [plugins](https://green-tea.expressive-tea.io/docs/guides/plugins/), and [observability](https://green-tea.expressive-tea.io/docs/guides/observability/).
- [Release-candidate scope and ecosystem](https://green-tea.expressive-tea.io/#:~:text=Honest%3A%20it%27s%20a%20release%20candidate).
- [Comparison with Express, Fastify, and NestJS](https://green-tea.expressive-tea.io/compare/).
- [Benchmark write-up](https://green-tea.expressive-tea.io/blog/honest-benchmarks/) and [reproducible benchmark tables](https://github.com/Expressive-Tea/green-tea/blob/main/BENCHMARKS.md).
- [Roadmap](https://green-tea.expressive-tea.io/docs/roadmap/), [release notes](https://green-tea.expressive-tea.io/docs/whats-new/) and [pre-release install channels](https://green-tea.expressive-tea.io/docs/getting-started/#or-install-by-hand).
- [Docs for coding agents](https://green-tea.expressive-tea.io/docs/guides/ai-agents/), including the version-matched `llms.txt` shipped with core.

## Contributing

See the [contributing guide](https://github.com/Expressive-Tea/green-tea/blob/main/CONTRIBUTING.md)
for local development and DCO sign-off.

## License

[MIT](https://github.com/Expressive-Tea/green-tea/blob/main/LICENSE) © Green Tea contributors.
