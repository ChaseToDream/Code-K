import { describe, expect, it } from 'vitest'
import { toUniqueTimes } from './chart-data'

describe('toUniqueTimes', () => {
  it('把重复/回退的时间调整为严格递增', () => {
    const points = [{ time: 100 }, { time: 100 }, { time: 99 }, { time: 200 }]
    const result = toUniqueTimes(points)
    expect(result.map(p => p.time)).toEqual([100, 101, 102, 200])
  })

  it('已递增的数据不产生拷贝', () => {
    const points = [{ time: 1 }, { time: 2 }]
    const result = toUniqueTimes(points)
    expect(result[0]).toBe(points[0])
    expect(result[1]).toBe(points[1])
  })
})
