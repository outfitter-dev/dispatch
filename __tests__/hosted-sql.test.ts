import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';

import type { HostedSqlDatabase } from '../src/hosted/sql.js';

test('the native SQLite database supports the hosted transaction contract', () => {
  const database = new Database(':memory:');
  try {
    const hosted: HostedSqlDatabase = database;
    hosted.run('CREATE TABLE sample (name TEXT PRIMARY KEY) STRICT');
    const write = hosted.query('INSERT INTO sample VALUES (?)');
    const select = hosted.query<{ name: string }, [string]>(
      'SELECT name FROM sample WHERE name = ?'
    );
    const reserve = hosted.transaction((name: string) => {
      write.run(name);
      write.run(name);
    });
    expect(() => reserve.immediate('duplicate')).toThrow();
    expect(select.get('duplicate')).toBeNull();
    write.run('single');
    expect(select.all('single')).toEqual([{ name: 'single' }]);
  } finally {
    database.close();
  }
});
