import pg from "pg";

// Postgres DATE values must stay plain "YYYY-MM-DD" strings. The default parser turns them
// into JavaScript Dates at local midnight, which silently shifts days across time zones.
const POSTGRES_DATE_TYPE_ID = 1082;
const POSTGRES_BIGINT_TYPE_ID = 20;
const POSTGRES_NUMERIC_TYPE_ID = 1700;
pg.types.setTypeParser(POSTGRES_DATE_TYPE_ID, (value: string) => value);
// Ids and counts in this app stay far below Number.MAX_SAFE_INTEGER.
pg.types.setTypeParser(POSTGRES_BIGINT_TYPE_ID, (value: string) => Number(value));
pg.types.setTypeParser(POSTGRES_NUMERIC_TYPE_ID, (value: string) => Number.parseFloat(value));

export type QueryRow = pg.QueryResultRow;

export interface DatabaseExecutor {
  query<RowType extends QueryRow = QueryRow>(
    sqlText: string,
    parameters?: readonly unknown[],
  ): Promise<pg.QueryResult<RowType>>;
}

export class Database implements DatabaseExecutor {
  constructor(private readonly pool: pg.Pool) {}

  query<RowType extends QueryRow = QueryRow>(
    sqlText: string,
    parameters: readonly unknown[] = [],
  ): Promise<pg.QueryResult<RowType>> {
    return this.pool.query<RowType>(sqlText, [...parameters]);
  }

  /** Runs `work` inside BEGIN/COMMIT and rolls back if it throws. */
  async withTransaction<ResultType>(work: (transaction: DatabaseExecutor) => Promise<ResultType>): Promise<ResultType> {
    const client = await this.pool.connect();
    const transaction: DatabaseExecutor = {
      query<RowType extends QueryRow = QueryRow>(sqlText: string, parameters: readonly unknown[] = []) {
        return client.query<RowType>(sqlText, [...parameters]);
      },
    };
    try {
      await client.query("begin");
      const result = await work(transaction);
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export function createDatabase(connectionString: string): Database {
  const pool = new pg.Pool({ connectionString, max: 10 });
  return new Database(pool);
}

/** Returns the single row of a query, or throws if there is none. */
export async function queryOneRow<RowType extends QueryRow>(
  executor: DatabaseExecutor,
  sqlText: string,
  parameters: readonly unknown[] = [],
): Promise<RowType> {
  const result = await executor.query<RowType>(sqlText, parameters);
  const firstRow = result.rows[0];
  if (firstRow === undefined) {
    throw new Error(`Expected one row but the query returned none: ${sqlText.slice(0, 120)}`);
  }
  return firstRow;
}

export async function queryOptionalRow<RowType extends QueryRow>(
  executor: DatabaseExecutor,
  sqlText: string,
  parameters: readonly unknown[] = [],
): Promise<RowType | null> {
  const result = await executor.query<RowType>(sqlText, parameters);
  return result.rows[0] ?? null;
}
