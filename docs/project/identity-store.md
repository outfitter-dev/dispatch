# Stable local identities

DIS-99 implements the identity decisions in the architecture using one private
SQLite connection shared by the later event and inbox stores. It does not infer
write authority or liveness from discovery.

## Identity and references

Canonical conversation IDs are `rs_` plus 26 lowercase Crockford base32 digits
encoding 128 random bits. Station IDs use `st_`. The first payload digit is
0–7. Full IDs are persisted in native mappings, lineage, and future messages.
A conversation prefix requires at least 12 payload digits and must resolve
uniquely; ambiguous prefixes fail visibly.

Native keys include station, provider, profile, and native conversation ID.
Registering the same key is idempotent and preserves the logical ID. Explicit
forks require an unused native key and a parent from the same station, provider,
and profile. A new logical identity retains its parent relationship. If a fork
response is uncertain, reconcile by registering the same scoped native key
before requesting another fork; registration returns the existing fork.

Aliases are normalized and scoped to station/provider; the `rs_` prefix is
reserved for canonical conversation IDs and cannot be assigned as an alias. Provider-qualified
references disambiguate otherwise identical names. A reference can also name the
host, as in `mini/reviewer` or `mini/codex/reviewer`. References are read from the
right: a provider name beside the alias is always the provider, and what is left
is the host name. They only find an agent; every operation continues with the
canonical ID. Assigning an existing alias
to another conversation conflicts. A conversation can acquire another alias
without changing its ID. Full canonical IDs remain location-independent.

## Runtime associations

Bindings retain exact native scope and optional Rex server/instance/session/
block/process references, authority, and a monotonically increasing generation.
The default authority is observe. A caller must explicitly request manage;
registration itself creates no managed owner.

The first compare-and-set expects generation 0. A changed association retires
the previous row and increments its generation. An identical current request
or immediate identical replay returns the existing binding; older requests
remain stale after subsequent generations, even if fields later match again.
A generation ended by a stop is never a replay target: a request that expects
it starts the next generation, and the ended row keeps its stop time.

`currentBinding` means the latest persisted association. It does not assert that
the process, Rex block, native owner, or session is still alive. Event projection
and immediate provider checks must establish those facts before delivery.

## Storage and resource

The lazy `store.identity` Trails resource uses an absolute DISPATCH_NEXT_DB
override, otherwise XDG_STATE_HOME or the standard local state directory:
`~/.local/state/dispatch-next/dispatch.db`. Empty XDG_STATE_HOME falls back to
the absolute home directory; a nonempty relative state/home path is rejected.
No fallback depends on the current working directory. Resource health performs
a bounded schema read and reports an error for unavailable storage.
The in-memory resource mock and
isolated test databases never touch native provider storage.

Database, WAL, and SHM files are private 0600 files. Final-component symlinks
are refused. An existing configured parent directory keeps its own permissions.
Foreign keys, strict tables, WAL, bounded busy timeout, and synchronous migrations
protect storage. Composite constraints fence station/provider provenance across
conversations, native keys, aliases, and bindings.

Expected failures return typed Results. The internal transactionResult helper
rolls back even when a transaction callback returns Result.err; returning an
error must never commit partial conversation/native/alias data. Later stores
reuse the same typed database handle to make cross-domain transactions atomic.

Public CLI/MCP identity/event inspection is intentionally authored in DIS-101.
The resource registration here declares ownership without opening a database for
the unrelated system.status call.
