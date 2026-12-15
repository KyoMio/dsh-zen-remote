/**
 * 普通对象判定的唯一实现（host 侧）。
 *
 * 语义：非 null 的 object，且不是数组。数组、null、原始值一律返回 false。
 * 此前 src/ 下有二十来份同名的 isPlainObject / isRecord 各自定义，其中两份
 * 不排除数组，已经出现语义分叉；现在统一从这里导入，别处不得再定义这两个名字
 * （由 test/architecture-guardrails.test.cjs ⑭ 机器检查）。
 *
 * 有意保留的差异在调用方基于本函数组合，不另起一份基础判定：
 * - src/invoke-binary.ts 额外排除 TypedArray（二进制载荷要单独编码）；
 * - src/telemetry/schema.ts 额外检查原型，只接受普通对象。
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
