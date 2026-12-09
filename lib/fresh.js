// A value that is slow to build (bl processes) kept warm while someone is looking (CHITO-23). get() answers from memory
// when the value is at most freshMs old; while it has been asked for in the last watchMs, it is rebuilt in the background
// every freshMs, so a page polling every 10 s always gets an answer a few seconds old at most, without waiting.
// clear() drops it: the next get() waits for a build that starts after the clear.
export function keepFresh(build, { freshMs = 3000, watchMs = 30000 } = {}) {
  let value, at = 0, has = false, building = null, buildGen = -1, gen = 0, asked = 0, timer = null;
  function rebuild() {
    if (building && buildGen === gen) return building;
    const g = gen;
    const p = Promise.resolve().then(build).then(v => { if (g === gen) { value = v; at = Date.now(); has = true; } return v; })
      .finally(() => { if (building === p) building = null; });
    building = p; buildGen = g;
    return p;
  }
  function tick() {
    timer = null;
    if (Date.now() - asked > watchMs) return;
    rebuild().catch(() => { }).finally(() => { if (!timer) { timer = setTimeout(tick, freshMs); timer.unref?.(); } });
  }
  return {
    async get() {
      asked = Date.now();
      if (!timer) { timer = setTimeout(tick, freshMs); timer.unref?.(); }
      if (has && Date.now() - at <= freshMs + 2000) return value;   // + one build's time: the refresher keeps it here
      return rebuild();
    },
    warm() { rebuild().catch(() => { }); },
    clear() { has = false; gen++; },
  };
}
