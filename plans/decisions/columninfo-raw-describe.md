# Decision: raw describe fields in `ColumnInfo`

Status: **decided and implemented, 2026-12-30.** Option 1 (DM-27).

Interactive comparison of the options: [`columninfo-raw-describe-simulator.html`](./columninfo-raw-describe-simulator.html)
(open it in a browser; pick a column or edit the XSQLVAR numbers).

## Context

A downstream consumer asked for the exact statement describe of each output column in
`QueryResult.columns`: the XSQLVAR `sqltype` (without the nullable bit), `sqlsubtype`, `sqlscale`
and `sqllen`, never corrected or guessed. Its use: rebuild `NUMERIC(p,s)` / `DECIMAL(p,s)` exactly,
tell `NUMERIC(18,0)` from `BIGINT`, cross-check text byte lengths. `NUMERIC(18,2)` and `NUMERIC(9,2)`
both read `type: 'NUMERIC'` in 0.3.0, so `type` cannot carry this.

DM-26 (unreleased at the time) had already added `sqlType`, `subType`, `scale`, `length`, `alias`,
but with two differences from that request:

| Field | DM-26 (before decision) | Requested |
| --- | --- | --- |
| `sqlType` | string, full declaration (`'NUMERIC(?,2)'`) | number, type code without the nullable bit |
| `scale` | positive, SQL style, only on exact numerics | as described (negative; charset id on text blobs) |

Neither was released (0.3.0 had only `name`, `field`, `relation`, `type`, `nullable`), so they could
change without breaking anyone.

## Options

| | Shape | Trade-off |
| --- | --- | --- |
| **1 (chosen)** | `sqlType: number`, `typeDeclaration: string` (the former text), `scale` unchanged (positive), new `rawScale: number` | Firebird's own naming for `sqlType`; friendly fields stay friendly; one extra property gives every wire number back |
| 2 | keep `sqlType: string`, add `sqlTypeCode` and `rawScale` | no rename, but the natural name holds the less useful value |
| 3 | add `raw: { sqlType, subType, scale, length }` | literal "never corrected" block, but duplicates `subType` and `length` |

## Result

```ts
interface ColumnInfo {
  name: string; field?: string; relation?: string; type: string; nullable: boolean; // 0.3.0
  sqlType: number;          // XSQLVAR sqltype & ~1
  typeDeclaration: string;  // 'NUMERIC(?,2)', 'VARCHAR(50)', … (precision with columnMetadata: 'catalog')
  subType: number;          // raw sqlsubtype
  scale?: number;           // positive, exact numerics only
  rawScale: number;         // raw sqlscale (−2 for NUMERIC(9,2); charset id for BLOB SUB_TYPE TEXT)
  length: number;           // raw sqllen
  alias?: string;
  // … charset, charLength, precision, owner, relationAlias, domain, declaredCharset
}
```

Zero extra round trips: everything comes from the describe the driver already parses.

## Related decisions made the same day

| Item | Decision |
| --- | --- |
| `noDBTriggers` connection option (`isc_dpb_no_db_triggers`) | Accepted and implemented. Needs SYSDBA, the database owner, or a user connecting WITH role RDB$ADMIN (merely granted is not enough) on FB3; the `IGNORE_DB_TRIGGERS` system privilege on FB4+ (RDB$ADMIN has it, a custom role can be given it). Refusal: `isc_adm_task_denied` (335544788), SQLSTATE 28000. Verified on FB3–6 |
| Pool `validateTimeoutMs` | Accepted, default 5 s (an unbounded wait is a bug); `0` opts out. `@fast-firebird/native` can only abandon a stuck fbclient ping; limitation documented and tracked in a GitHub issue |
