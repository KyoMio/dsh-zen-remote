/**
 * 普通对象判定的唯一实现（gateway-server 子包内）。
 *
 * 语义与主仓 src/plain-object.ts 相同：非 null 的 object，且不是数组。
 * 子包不引用主仓 src/，所以在子包内单独保留一份；子包内别处不得再定义
 * isPlainObject / isRecord（由主仓 test/architecture-guardrails.test.cjs ⑭ 机器检查）。
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
