import type { Row } from './row-mappers.js';

export interface SqlResult {
  rows: Row[];
}

export interface SqlQueryExecutor {
  query(sql: string, params?: readonly unknown[]): Promise<SqlResult>;
  queryOne(sql: string, params?: readonly unknown[]): Promise<Row | undefined>;
  execute(sql: string, params?: readonly unknown[]): Promise<void>;
}

export interface SqlExecutor extends SqlQueryExecutor {
  readonly dialect: SqlDialect;
  inTransaction<T>(fn: (tx: SqlQueryExecutor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface TextInChunk {
  clause: string;
  params: unknown[];
}

export interface SqlDialect {
  readonly kind: 'sqlite' | 'pg';
  readonly boolTrue: string;
  readonly boolFalse: string;
  readonly forUpdate: string;
  readonly forKeyShare: string;
  encodeBool(value: boolean): number | boolean;
  encodeTimestamp(date: Date): string | Date;
  castBigIntAsText(expr: string): string;
  formatQuery(sql: string, params?: readonly unknown[]): { sql: string; params: unknown[] };
  buildTextInChunks(column: string, values: ReadonlyArray<string>): TextInChunk[];
  isUniqueViolation(error: unknown, columnHint?: string): boolean;
  acquireAdvisoryLock(tx: SqlQueryExecutor, key: string): Promise<void>;
}

/**
 * Translates PostgreSQL-style numbered placeholders ($1..$N) to SQLite positional `?`,
 * expanding reused parameters in order while ignoring single-quoted string literals.
 */
export function convertNumberedToQuestionParams(
  sql: string,
  params: readonly unknown[] = [],
): { sql: string; params: unknown[] } {
  if (!sql.includes('$')) {
    return { sql, params: params.length === 0 ? [] : [...params] };
  }
  const outParams: unknown[] = [];
  let outSql = '';
  let inSingleQuote = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i] as string;
    if (inSingleQuote) {
      outSql += ch;
      if (ch === "'") {
        if (sql[i + 1] === "'") {
          outSql += "'";
          i += 1;
        } else {
          inSingleQuote = false;
        }
      }
      continue;
    }
    if (ch === "'") {
      inSingleQuote = true;
      outSql += ch;
      continue;
    }
    if (ch === '$') {
      let j = i + 1;
      while (j < sql.length && sql.charCodeAt(j) >= 48 && sql.charCodeAt(j) <= 57) {
        j += 1;
      }
      if (j > i + 1) {
        const index = Number(sql.slice(i + 1, j));
        outSql += '?';
        outParams.push(params[index - 1]);
        i = j - 1;
        continue;
      }
    }
    outSql += ch;
  }
  return { sql: outSql, params: outParams };
}

/**
 * Translates positional `?` placeholders to PostgreSQL-style `$1..$N`,
 * ignoring single-quoted string literals.
 */
export function convertQuestionToNumberedParams(
  sql: string,
  params: readonly unknown[] = [],
): { sql: string; params: unknown[] } {
  if (!sql.includes('?')) {
    return { sql, params: params.length === 0 ? [] : [...params] };
  }
  let index = 0;
  let outSql = '';
  let inSingleQuote = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i] as string;
    if (inSingleQuote) {
      outSql += ch;
      if (ch === "'") {
        if (sql[i + 1] === "'") {
          outSql += "'";
          i += 1;
        } else {
          inSingleQuote = false;
        }
      }
      continue;
    }
    if (ch === "'") {
      inSingleQuote = true;
      outSql += ch;
      continue;
    }
    if (ch === '?') {
      index += 1;
      outSql += `$${index}`;
      continue;
    }
    outSql += ch;
  }
  return { sql: outSql, params: params.length === 0 ? [] : [...params] };
}

export function isPgUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505';
}

export function isSqliteUniqueViolation(error: unknown, columnHint?: string): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  if (!msg.includes('UNIQUE constraint failed')) return false;
  return columnHint === undefined || msg.includes(columnHint);
}

const SQLITE_IN_CHUNK_SIZE = 500;

export const SQLITE_DIALECT: SqlDialect = {
  kind: 'sqlite',
  boolTrue: '1',
  boolFalse: '0',
  forUpdate: '',
  forKeyShare: '',
  encodeBool(value: boolean): number {
    return value ? 1 : 0;
  },
  encodeTimestamp(date: Date): string {
    return date.toISOString();
  },
  castBigIntAsText(expr: string): string {
    return `CAST(${expr} AS TEXT)`;
  },
  formatQuery(sql: string, params: readonly unknown[] = []): { sql: string; params: unknown[] } {
    return convertNumberedToQuestionParams(sql, params);
  },
  buildTextInChunks(column: string, values: ReadonlyArray<string>): TextInChunk[] {
    const chunks: TextInChunk[] = [];
    for (let offset = 0; offset < values.length; offset += SQLITE_IN_CHUNK_SIZE) {
      const slice = values.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
      const placeholders = slice.map((_, idx) => `$${idx + 1}`).join(', ');
      chunks.push({ clause: `${column} IN (${placeholders})`, params: slice });
    }
    return chunks;
  },
  isUniqueViolation(error: unknown, columnHint?: string): boolean {
    return isSqliteUniqueViolation(error, columnHint);
  },
  async acquireAdvisoryLock(): Promise<void> {
    // SQLite serializes writers at transaction start via BEGIN IMMEDIATE.
  },
};

export const PG_DIALECT: SqlDialect = {
  kind: 'pg',
  boolTrue: 'TRUE',
  boolFalse: 'FALSE',
  forUpdate: ' FOR UPDATE',
  forKeyShare: ' FOR KEY SHARE',
  encodeBool(value: boolean): boolean {
    return value;
  },
  encodeTimestamp(date: Date): Date {
    return date;
  },
  castBigIntAsText(expr: string): string {
    return expr;
  },
  formatQuery(sql: string, params: readonly unknown[] = []): { sql: string; params: unknown[] } {
    return convertQuestionToNumberedParams(sql, params);
  },
  buildTextInChunks(column: string, values: ReadonlyArray<string>): TextInChunk[] {
    return [{ clause: `${column} = ANY($1::text[])`, params: [values] }];
  },
  isUniqueViolation(error: unknown): boolean {
    return isPgUniqueViolation(error);
  },
  async acquireAdvisoryLock(tx: SqlQueryExecutor, key: string): Promise<void> {
    await tx.execute('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
  },
};
