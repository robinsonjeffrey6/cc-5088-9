// 确定性随机数：所有“按个体采样播散”的结果都可用 seed 复现。

export function hashString(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function createRng(seed) {
  const next = mulberry32(seed);
  return {
    seed: seed >>> 0,
    next,
    uniform(min = 0, max = 1) {
      return min + (max - min) * next();
    },
    int(maxExclusive) {
      return Math.floor(next() * maxExclusive);
    },
    // 按权重做一次类别抽样，返回下标；权重不必归一化。
    categorical(weights) {
      let total = 0;
      for (const w of weights) total += w;
      let r = next() * total;
      for (let i = 0; i < weights.length; i++) {
        r -= weights[i];
        if (r < 0) return i;
      }
      return weights.length - 1;
    },
  };
}

// 每一轮使用独立但稳定的随机流：seed + 场景 + 轮次，且不随风向等输入变化，
// 这样修改输入时相当于公共随机数对比，归因更干净。
export function roundRng(scenarioId, seed, round) {
  return createRng(hashString(`${scenarioId}|seed=${seed}|round=${round}`));
}
