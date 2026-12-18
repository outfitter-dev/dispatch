# Managed Codex actor MCP readiness

Verified December 10, 2026 for DIS-183 against Dispatch 0.14.2 source plus this repair. Bun 1.4.5, Rex 1.0.1 API revision 31, and the successful worker reported Codex 0.176.0. All live resources belonged to a disposable `radio-test` session on a separate temporary Rex server and an isolated database.

Managed launches previously configured only the database environment explicitly for the actor MCP. Codex filters subprocess environment, so the pane's launch token needs explicit forwarding. The actor entrypoint also required registration before serving MCP, while Codex discovers MCP before the new native session has completed Dispatch registration.

The managed entrypoint now starts discovery immediately, resolves the fixed launch-token binding for each tool call with a bounded five-second readiness wait, and closes only its per-call lookup store. Unresolved calls have no actor context and fail authorization. Static actor configuration retains its existing path. Tool implementations still check the current managed binding and generation.

The live worker called its actor inbox tool, received the sole synthetic input, and called actor message reply with an exact input ID. The stored reply had `native_tool` provenance and the original message's reply-to reference. The worker did not use the operator CLI. Operator authority was used only to enroll the synthetic sender and admit the input. The worker ended with DONE. Its owned server was stopped afterward, preserving the isolated database for evidence.

Two setup attempts were inconclusive: one waited on a provider update prompt until readiness timed out, and another exited after submission. The successful run used a temporary launch wrapper that disabled the provider update check without changing global configuration. These setup holds do not establish readiness behavior for an unhandled provider dialog.

Focused tests cover token forwarding, discovery before registration, unresolved and stale actor denial, later binding resolution, and a real stdio tool call after initialization. The live actor proof is separate from hosted OAuth and cloud return-path qualification.
