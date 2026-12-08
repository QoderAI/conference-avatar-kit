// The venue repository uses only these event_world queries. All data is bound as parameters.
export function postgresDatabase(pool) {
  return { from(table) {
    if (table !== 'event_world') throw Error('unsupported table');
    let fields, insert, update, limit;
    const filters = [];
    return {
      select(columns) {
        if (!['id', 'id,version,state'].includes(columns)) throw Error('unsupported projection');
        fields = columns;
        return this;
      },
      eq(key, value) {
        if (!['id', 'version'].includes(key)) throw Error('unsupported equality');
        filters.push([key, '=', value]); return this;
      },
      gte(key, value) { if (key !== 'id') throw Error('unsupported range'); filters.push([key, '>=', value]); return this; },
      lte(key, value) { if (key !== 'id') throw Error('unsupported range'); filters.push([key, '<=', value]); return this; },
      limit(value) { if (!Number.isSafeInteger(value) || value < 0) throw Error('invalid limit'); limit = value; return this; },
      insertIfAbsent(row) { insert = row; return this; },
      update(row) { update = row; return this; },
      async then(resolve, reject) {
        try {
          if (!fields) throw Error('missing projection');
          const params = [];
          const bind = value => { params.push(value); return '$' + params.length; };
          let sql;
          if (insert) {
            sql = `INSERT INTO app.event_world (id,version,state) VALUES (${bind(insert.id)},${bind(insert.version)},${bind(insert.state)}) ON CONFLICT (id) DO NOTHING`;
          } else if (update) {
            if (!filters.some(([key, op]) => key === 'id' && op === '=')) throw Error('missing update id');
            sql = `UPDATE app.event_world SET state=${bind(update.state)}`;
            if (update.version !== undefined) sql += `, version=${bind(update.version)}`;
          } else sql = `SELECT ${fields} FROM app.event_world`;
          if (filters.length) sql += ' WHERE ' + filters.map(([key, op, value]) => `${key} ${op} ${bind(value)}`).join(' AND ');
          if (limit !== undefined) sql += ` ORDER BY id LIMIT ${bind(limit)}`;
          if (update || insert) sql += ` RETURNING ${fields}`;
          const { rows } = await pool.query(sql, params);
          // node-postgres returns bigint as text. The venue repository increments numeric versions.
          for (const row of rows) if (row.version !== undefined) {
            row.version = Number(row.version);
            if (!Number.isSafeInteger(row.version)) throw Error('invalid row version');
          }
          resolve({ data: rows, error: null });
        } catch (error) { reject(error); }
      }
    };
  } };
}
