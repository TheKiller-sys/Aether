function lcsTable(before, after) {
  const left = before.split('\n');
  const right = after.split('\n');
  const table = Array.from({ length: left.length + 1 }, () => new Uint32Array(right.length + 1));
  for (let i = left.length - 1; i >= 0; i--) {
    for (let j = right.length - 1; j >= 0; j--) {
      table[i][j] = left[i] === right[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  return { left, right, table };
}

export function diffLines(before, after) {
  const { left, right, table } = lcsTable(before, after);
  const result = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) {
      result.push({ type: 'same', text: left[i++] });
      j++;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      result.push({ type: 'remove', text: left[i++] });
    } else {
      result.push({ type: 'add', text: right[j++] });
    }
  }
  while (i < left.length) result.push({ type: 'remove', text: left[i++] });
  while (j < right.length) result.push({ type: 'add', text: right[j++] });
  return result;
}

export function renderDiff(container, before, after) {
  const columns = [document.createElement('pre'), document.createElement('pre')];
  columns.forEach(column => { column.className = 'diff-column'; });
  for (const line of diffLines(before, after)) {
    const oldLine = document.createElement('span');
    const newLine = document.createElement('span');
    oldLine.textContent = line.type === 'add' ? '' : line.text;
    newLine.textContent = line.type === 'remove' ? '' : line.text;
    if (line.type !== 'same') {
      oldLine.className = line.type === 'remove' ? 'diff-remove' : '';
      newLine.className = line.type === 'add' ? 'diff-add' : '';
    }
    columns[0].append(oldLine, '\n');
    columns[1].append(newLine, '\n');
  }
  container.replaceChildren(...columns);
}
