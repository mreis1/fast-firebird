# Authentication, encryption & compression

## Defaults

`wireCrypt` is `'enabled'` by default (`'required'` / `'disabled'`
available). SRP256/SRP are the default authentication for modern servers —
the driver implements Firebird's exact (non-standard) SRP-6a variant with
`node:crypto` + BigInt.

```ts
const db = await connect({
  host, database, user, password,
  wireCrypt: 'required',                  // refuse an unencrypted wire
  wireCryptPlugin: ['ChaCha64', 'ChaCha'], // FB4+; never settle for Arc4
  authPlugins: ['Srp256', 'Srp'],         // never use Legacy_Auth
});
```

| Option | Default | Meaning |
| --- | --- | --- |
| `wireCrypt` | `'enabled'` | `'enabled'`: encrypt when the server offers it; `'required'`: fail otherwise; `'disabled'`: never. |
| `wireCryptPlugin` | `['Arc4', 'ChaCha64', 'ChaCha']` | Cipher preference, matched against the list the server sends. One name = that plugin, falling back to Arc4; an array = exactly those, in order. |
| `authPlugins` | `['Srp256', 'Srp', 'Legacy_Auth']` | Ordered allow-list of auth plugins (fbclient's default `AuthClient`). Plugins left out are never used. |
| `authPlugin` | — | Put one plugin first. Alone, `'Legacy_Auth'` means Legacy_Auth only. |
| `rememberAuthPlugin` | `true` | Offer the plugin the server accepted last time (per host:port + user) first. |

`db.authPlugin`, `db.wireCryptPlugin` and `db.wireEncrypted` report what was
negotiated.

## How wire encryption is negotiated

After authentication the server sends the wire-crypt plugins it can use
(its `WireCryptPlugin` setting, e.g. `ChaCha ChaCha64 Arc4` on Firebird 4+,
`Arc4` on Firebird 3) and, on protocol 16+, the ChaCha IVs. The driver
takes the first plugin of `wireCryptPlugin` that the server lists — the same
rule fbclient applies with its own `WireCryptPlugin` list — so:

- the default keeps Arc4 wherever the server offers it (what earlier
  releases always negotiated), and picks ChaCha64/ChaCha on a server
  configured without Arc4 instead of failing;
- `wireCryptPlugin: ['ChaCha64', 'ChaCha']` (recommended on Firebird 4+:
  Arc4 is RC4) never falls back to Arc4. If the server offers none of them,
  the connection stays unencrypted under `'enabled'` and fails with the
  server's list in the message under `'required'`;
- a server with `WireCrypt = Disabled` offers nothing: with the default
  `wireCrypt: 'enabled'` the driver now connects unencrypted, as fbclient
  does (earlier releases sent Arc4 anyway and failed). `'required'` fails.

## Auth plugins: allow-list and memory

The client offers an ordered plugin list and sends its first plugin's data
up front. Exclude a plugin by leaving it out of `authPlugins`:

```ts
await connect({ host, database, user, password, authPlugins: ['Srp256', 'Srp'] });
```

The default still includes `Legacy_Auth` (changing it would break existing
legacy-account logins). Excluding it matters even when your server lists
`Legacy_Auth` after SRP: Firebird always adds its **last** `AuthServer`
plugin to the negotiation, whatever the client offered, so a server
configured `Srp256, Srp, Legacy_Auth` can steer a client to the DES-based
`Legacy_Auth` when SRP fails. The driver refuses such a switch to a plugin
outside `authPlugins` with a clear error.

When the server declines the first plugin — a legacy-only account fails
Srp256 and Srp before `Legacy_Auth`, or a server that lacks Srp256 — the
driver remembers the plugin that worked, per host:port and user, and offers
it first next time. Measured against a mixed-auth Firebird 3 server, a
legacy-only account went from 3 round trips to 2 per connect. The memory
only reorders within `authPlugins`, never overrides an explicit
`authPlugin`, and is bounded (256 entries). If a remembered plugin stops
working (the account moved to SRP), the driver forgets it and retries once
in the configured order. `rememberAuthPlugin: false` turns it off;
`clearAuthPluginMemory()` empties it.

## Wire compression

`wireCompression` (zlib) is off by default and requires
`WireCompression = true` on the server; when both are on, the wire is
compressed then encrypted, matching fbclient.

```ts
const db = await connect({ host, database, user, password, wireCompression: true });
```

## Legacy_Auth (old servers)

For migrating from legacy setups (`AuthServer = Legacy_Auth`):

```ts
const db = await connect({
  host, database, user: 'MYUSER', password: 'secret',
  authPlugin: 'Legacy_Auth',
  wireCrypt: 'disabled',   // Legacy_Auth servers typically disable wire crypt
});
```

Uses the DES `crypt(3)` hash (UTF-8 password bytes, matching node-firebird and
fbclient).

## Connect timeouts

`connectTimeout` covers the **whole handshake** — TCP connect, protocol
negotiation, authentication, and wire-crypt setup — not just the socket
connect, so a hung server can't stall startup indefinitely.
