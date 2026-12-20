// A3 performance fixture: a pure-compute workload shaped like the DCF tool (projection, discounting,
// a sensitivity grid, JSON round trips and sorting), repeated so engine speed dominates process start.
function grid(history, rate) {
  const first = history[0];
  const last = history[history.length - 1];
  const growth = (last / first) ** (1 / (history.length - 1)) - 1;
  const rows = [];
  for (let step = -2; step <= 2; step++) {
    const r = rate + step / 100;
    const row = [];
    for (const terminal of [0.02, 0.03, 0.04]) {
      let value = last;
      let total = 0;
      for (let year = 1; year <= 10; year++) {
        value *= 1 + growth;
        total += value / (1 + r) ** year;
      }
      row.push(total + (value * (1 + terminal)) / (r - terminal) / (1 + r) ** 10);
    }
    rows.push(row);
  }
  return rows;
}

export default function createTools() {
  return {
    async bench_dcf({ iterations }) {
      let checksum = 0;
      const history = [52, 58, 64, 69, 75, 80].map(value => value * 1e9);
      for (let i = 0; i < iterations; i++) {
        const rows = JSON.parse(JSON.stringify(grid(history, 0.08 + (i % 7) / 1000)));
        const flat = rows.flat().sort((a, b) => a - b);
        checksum += flat[7] / 1e12;
      }
      return { iterations, checksum: Number(checksum.toFixed(3)) };
    },
  };
}
