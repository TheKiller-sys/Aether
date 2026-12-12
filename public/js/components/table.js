export function mountTable(host, { columns, rows, onRowClick, empty = 'Sin resultados.' }) {
  const table = document.createElement('table');
  table.className = 'page-table';
  const head = document.createElement('thead');
  const headerRow = document.createElement('tr');
  for (const column of columns) {
    const cell = document.createElement('th');
    cell.textContent = column.label;
    headerRow.append(cell);
  }
  head.append(headerRow);
  const body = document.createElement('tbody');
  if (!rows.length) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = columns.length;
    cell.textContent = empty;
    row.append(cell);
    body.append(row);
  } else {
    rows.forEach((item, index) => {
      const row = document.createElement('tr');
      if (onRowClick) {
        row.tabIndex = 0;
        row.addEventListener('click', event => {
          if (event.target.closest('a, button, input, select, textarea')) return;
          onRowClick(item, index);
        });
        row.addEventListener('keydown', event => {
          if (event.target !== row) return;
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onRowClick(item, index);
          }
        });
      }
      columns.forEach(column => {
        const cell = document.createElement('td');
        const value = column.render ? column.render(item, index) : item[column.key];
        if (value instanceof Node) cell.append(value);
        else cell.textContent = value === null || value === undefined || value === '' ? '—' : String(value);
        row.append(cell);
      });
      body.append(row);
    });
  }
  table.append(head, body);
  host.replaceChildren(table);
  return table;
}
