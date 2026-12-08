// 仅用于独立本机验收，不进入 Site Function 或静态发布包。
export function memoryDatabase() {
  const rows = new Map();
  return { rows, from() {
    let action = null, filters = [];
    return {
      select() { return this; }, limit() { return this; },
      gte(key, value) { filters.push([key, { op: 'gte', value }]); return this; },
      lte(key, value) { filters.push([key, { op: 'lte', value }]); return this; },
      eq(key, value) { filters.push([key, value]); return this; },
      insertIfAbsent(value) { action = { insert: value }; return this; },
      update(value) { action = { update: value }; return this; },
      then(resolve, reject) {
        try {
          let result;
          if (action?.insert) {
            result = rows.has(action.insert.id) ? [] : [structuredClone(action.insert)];
            if (result.length) rows.set(action.insert.id, structuredClone(action.insert));
          } else {
            result = [...rows.values()].filter(row => filters.every(([key, value]) => value instanceof Set ? value.has(row[key]) : value?.op === 'gte' ? row[key] >= value.value : value?.op === 'lte' ? row[key] <= value.value : row[key] === value));
            if (action?.update) {
              result = result.map(row => ({ ...row, ...structuredClone(action.update) }));
              for (const row of result) rows.set(row.id, row);
            }
          }
          resolve({ data: structuredClone(result), error: null });
        } catch (error) { reject(error); }
      }
    };
  } };
}
