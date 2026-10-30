export const COLUMNS = ["order_id", "region", "municipality", "year", "order_date", "quantity", "amount", "note"];
export const NUMERIC = [true, false, false, true, false, true, true, false];

const REGIONS = ["Flanders", "Wallonia", "Brussels", "East Cantons", "Coast"];
const START = ["Ber", "Dor", "Hoe", "Kas", "Lin", "Mar", "Ned", "Oos", "Ros", "Ste", "Ter", "Wes", "Zan", "Vel", "Bra"];
const END = ["gem", "dorp", "hout", "kerke", "lo", "meer", "rode", "veld", "zele", "beek", "berg", "ingen"];
const WORDS = ["late", "rush", "gift", "repeat", "return", "bulk", "sample", "promo", "fragile", "pickup"];

export function largeRows(n) {
  let seed = 20261030;
  const next = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const pick = (list) => list[Math.floor(next() * list.length)];
  const rows = [];
  for (let i = 0; i < n; i++) {
    const year = 2015 + Math.floor(next() * 11);
    const month = String(1 + Math.floor(next() * 12)).padStart(2, "0");
    const day = String(1 + Math.floor(next() * 28)).padStart(2, "0");
    const quantity = Math.floor(next() * next() * 5000);
    const amount = ((next() < 0.04 ? -1 : 1) * next() * next() * 250000).toFixed(2);
    rows.push([
      String(100001 + i),
      pick(REGIONS),
      `${pick(START)}${pick(END)}`,
      String(year),
      `${year}-${month}-${day}`,
      next() < 0.02 ? null : String(quantity),
      next() < 0.01 ? "" : amount,
      next() < 0.3 ? null : `${pick(WORDS)} ${pick(WORDS)} ${Math.floor(next() * 100000)}`,
    ]);
  }
  return rows;
}
