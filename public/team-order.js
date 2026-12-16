// The Projects tab's team-section order (CHITO-50): kept as a list of team keys in the global bl setting
// board_team_order (POST /api/teams/order), so it is the same in every browser. Pure helpers, shared with the tests.

// keys in the saved order; keys the saved list doesn't name (new teams) follow in their given order.
export function orderKeys(keys, saved) {
  const at = new Map((Array.isArray(saved) ? saved : []).map((k, i) => [k, i]));
  return keys.map((k, i) => [k, i]).sort((a, b) => (at.has(a[0]) ? at.get(a[0]) : Infinity) - (at.has(b[0]) ? at.get(b[0]) : Infinity) || a[1] - b[1]).map(x => x[0]);
}
// The new saved order after moving key to the top: every other key keeps its place (A B C D, move C -> C A B D).
export function moveToTop(keys, saved, key) {
  const cur = orderKeys(keys, saved);
  return cur.includes(key) ? [key, ...cur.filter(k => k !== key)] : cur;
}
