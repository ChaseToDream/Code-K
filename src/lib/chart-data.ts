/**
 * 图表时间序列工具。
 *
 * lightweight-charts 要求 time 严格升序且唯一；同一秒的多个 commit 会产生重复时间，
 * 这里仅调整展示用时间（+1s 顺延），不改变底层业务数据。
 */
export function toUniqueTimes<T extends { time: number }>(points: T[]): T[] {
  let last = -Infinity
  return points.map(point => {
    let time = point.time
    if (time <= last) time = last + 1
    last = time
    return time === point.time ? point : { ...point, time }
  })
}
