import type {
  ColumnBaseConfig,
  ColumnBuilderBaseConfig,
  ColumnBuilderRuntimeConfig,
  MakeColumnConfig,
} from 'drizzle-orm';
import { PgColumn, PgColumnBuilder, type AnyPgTable } from 'drizzle-orm/pg-core';
import { ZonedDate } from '@fast-firebird/core';

/**
 * Firebird-specific column types. Unlike the reused pg columns, these avoid
 * pg's string-based value mapping: `@fast-firebird/core` round-trips Date and
 * Buffer natively, so these columns use IDENTITY mapping (no mapTo/From
 * overrides) and just declare the Firebird SQL type. `build` is `@internal` in
 * drizzle (stripped from its d.ts) so it carries no `override` modifier.
 */

// ── timestamp / date / time (JS Date both ways) ─────────────────────────────

type TemporalCfg<TName extends string> = {
  name: TName;
  dataType: 'date';
  columnType: 'FbTemporal';
  data: Date;
  driverParam: Date;
  enumValues: undefined;
};

/** `mode: 'zoned'` WITH TIME ZONE columns: ZonedDate out, Date or ZonedDate in. */
type ZonedCfg<TName extends string> = {
  name: TName;
  dataType: 'custom';
  columnType: 'FbZonedTemporal';
  data: ZonedDate;
  driverParam: Date | ZonedDate;
  enumValues: undefined;
};

/**
 * Options for `timestamp()` and `time()`.
 *
 * - `withTimezone: true` declares `timestamp with time zone` /
 *   `time with time zone` (FB4+), like pg-core's option of the same name.
 * - `mode` (WITH TIME ZONE only) picks the JS type: `'date'` (default) gives
 *   a `Date`, the exact instant, whatever the connection's `timeZones`
 *   setting; `'zoned'` gives a `ZonedDate` (instant + stored zone) and
 *   requires the connection option `timeZones: 'zoned'` — reading such a
 *   column through a connection that decodes zoned values as `Date` throws,
 *   because the stored zone is not on the wire.
 */
export interface FbTemporalConfig<TMode extends 'date' | 'zoned' = 'date' | 'zoned'> {
  withTimezone?: boolean;
  mode?: TMode;
}

// Named module-scope classes (an anonymous exported class with inherited
// private members can't be emitted to .d.ts — TS4094). The Firebird SQL type
// is a runtime field; timestamp/date/time differ only by it.
class FbTemporalColumn<T extends ColumnBaseConfig<'date', 'FbTemporal'>> extends PgColumn<T> {
  private readonly fbSqlType: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor(table: AnyPgTable, config: any, sqlType: string) {
    super(table, config);
    this.fbSqlType = sqlType;
  }
  getSQLType(): string {
    return this.fbSqlType;
  }
}
/**
 * A WITH TIME ZONE column in `'date'` mode: the instant as a `Date`. On a
 * `timeZones: 'zoned'` connection the driver hands over a ZonedDate, so it is
 * unwrapped here and the declared type stays true.
 */
class FbTemporalTzColumn<T extends ColumnBaseConfig<'date', 'FbTemporal'>> extends FbTemporalColumn<T> {
  override mapFromDriverValue(value: unknown): T['data'] {
    return (value instanceof ZonedDate ? value.date : value) as T['data'];
  }
}
class FbTemporalBuilder<T extends ColumnBuilderBaseConfig<'date', 'FbTemporal'>> extends PgColumnBuilder<T> {
  private readonly fbSqlType: string;
  private readonly fbWithTz: boolean;
  constructor(name: T['name'], sqlType: string, withTimezone: boolean) {
    super(name, 'date', 'FbTemporal');
    this.fbSqlType = withTimezone ? `${sqlType} with time zone` : sqlType;
    this.fbWithTz = withTimezone;
  }
  build<TTableName extends string>(table: AnyPgTable<{ name: TTableName }>) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const config = this.config as any;
    return this.fbWithTz
      ? new FbTemporalTzColumn<MakeColumnConfig<T, TTableName>>(table, config, this.fbSqlType)
      : new FbTemporalColumn<MakeColumnConfig<T, TTableName>>(table, config, this.fbSqlType);
  }
}

class FbZonedTemporalColumn<T extends ColumnBaseConfig<'custom', 'FbZonedTemporal'>> extends PgColumn<T> {
  private readonly fbSqlType: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor(table: AnyPgTable, config: any, sqlType: string) {
    super(table, config);
    this.fbSqlType = sqlType;
  }
  getSQLType(): string {
    return this.fbSqlType;
  }
  override mapFromDriverValue(value: unknown): T['data'] {
    if (value instanceof ZonedDate) return value as T['data'];
    throw new TypeError(
      `column ${this.name} (${this.fbSqlType}, mode 'zoned') received ${value instanceof Date ? 'a Date' : typeof value}: ` +
        `connect with timeZones: 'zoned' so the stored zone is decoded, or use mode 'date'`,
    );
  }
}
class FbZonedTemporalBuilder<T extends ColumnBuilderBaseConfig<'custom', 'FbZonedTemporal'>> extends PgColumnBuilder<T> {
  private readonly fbSqlType: string;
  constructor(name: T['name'], sqlType: string) {
    super(name, 'custom', 'FbZonedTemporal');
    this.fbSqlType = `${sqlType} with time zone`;
  }
  build<TTableName extends string>(table: AnyPgTable<{ name: TTableName }>) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return new FbZonedTemporalColumn<MakeColumnConfig<T, TTableName>>(table, this.config as any, this.fbSqlType);
  }
}

function temporal(name: string, sqlType: 'timestamp' | 'time', config: FbTemporalConfig | undefined) {
  const mode = config?.mode ?? 'date';
  if (mode === 'zoned') {
    if (!config?.withTimezone) throw new TypeError(`${sqlType}('${name}'): mode 'zoned' requires withTimezone: true`);
    return new FbZonedTemporalBuilder(name, sqlType);
  }
  if (mode !== 'date') throw new TypeError(`${sqlType}('${name}'): unknown mode '${String(mode)}'`);
  return new FbTemporalBuilder(name, sqlType, config?.withTimezone === true);
}

/**
 * `timestamp` column. `{ withTimezone: true }` → `timestamp with time zone`
 * (FB4+); add `mode: 'zoned'` to read `ZonedDate` (see FbTemporalConfig).
 */
export function timestamp<TName extends string>(
  name: TName,
  config: FbTemporalConfig<'zoned'> & { withTimezone: true; mode: 'zoned' },
): FbZonedTemporalBuilder<ZonedCfg<TName>>;
export function timestamp<TName extends string>(
  name?: TName,
  config?: FbTemporalConfig<'date'>,
): FbTemporalBuilder<TemporalCfg<TName>>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the overloads above carry the types
export function timestamp(name = '', config?: FbTemporalConfig): any {
  return temporal(name, 'timestamp', config);
}
export function date<TName extends string>(name: TName = '' as TName) {
  return new FbTemporalBuilder<TemporalCfg<TName>>(name, 'date', false);
}
/**
 * `time` column. `{ withTimezone: true }` → `time with time zone` (FB4+);
 * add `mode: 'zoned'` to read `ZonedDate` (see FbTemporalConfig).
 */
export function time<TName extends string>(
  name: TName,
  config: FbTemporalConfig<'zoned'> & { withTimezone: true; mode: 'zoned' },
): FbZonedTemporalBuilder<ZonedCfg<TName>>;
export function time<TName extends string>(name?: TName, config?: FbTemporalConfig<'date'>): FbTemporalBuilder<TemporalCfg<TName>>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the overloads above carry the types
export function time(name = '', config?: FbTemporalConfig): any {
  return temporal(name, 'time', config);
}

// ── binary blob (Buffer both ways) ──────────────────────────────────────────

type BlobCfg<TName extends string> = {
  name: TName;
  dataType: 'buffer';
  columnType: 'FbBlob';
  data: Buffer;
  driverParam: Buffer;
  enumValues: undefined;
};

class FbBlob<T extends ColumnBaseConfig<'buffer', 'FbBlob'>> extends PgColumn<T> {
  getSQLType(): string {
    return 'blob sub_type binary';
  }
}
class FbBlobBuilder<T extends ColumnBuilderBaseConfig<'buffer', 'FbBlob'>> extends PgColumnBuilder<T> {
  constructor(name: T['name']) {
    super(name, 'buffer', 'FbBlob');
  }
  build<TTableName extends string>(table: AnyPgTable<{ name: TTableName }>) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return new FbBlob<MakeColumnConfig<T, TTableName>>(table, this.config as ColumnBuilderRuntimeConfig<any, any>);
  }
}
export function blob<TName extends string>(name: TName = '' as TName) {
  return new FbBlobBuilder<BlobCfg<TName>>(name);
}

// ── text blob (string both ways; subtype 1) ─────────────────────────────────

type BlobTextCfg<TName extends string> = {
  name: TName;
  dataType: 'string';
  columnType: 'FbBlobText';
  data: string;
  driverParam: string;
  enumValues: undefined;
};

class FbBlobText<T extends ColumnBaseConfig<'string', 'FbBlobText'>> extends PgColumn<T> {
  getSQLType(): string {
    return 'blob sub_type text';
  }
}
class FbBlobTextBuilder<T extends ColumnBuilderBaseConfig<'string', 'FbBlobText'>> extends PgColumnBuilder<T> {
  constructor(name: T['name']) {
    super(name, 'string', 'FbBlobText');
  }
  build<TTableName extends string>(table: AnyPgTable<{ name: TTableName }>) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return new FbBlobText<MakeColumnConfig<T, TTableName>>(table, this.config as ColumnBuilderRuntimeConfig<any, any>);
  }
}
export function blobText<TName extends string>(name: TName = '' as TName) {
  return new FbBlobTextBuilder<BlobTextCfg<TName>>(name);
}
