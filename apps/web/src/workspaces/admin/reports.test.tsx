import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { LearnerActivityView, type FeatureUsage } from './reports'

describe('learner attempts and best-score presentation', () => {
  it('distinguishes a valid zero score, a missing assessment, no attempts and unsupported scoring', () => {
    const empty = () => ({ bestScore: null, scoredAttempts: 0, bestAttemptDay: null })
    const data: FeatureUsage = {
      range: { from: '2026-11-04', to: '2026-12-03', timeZone: 'Asia/Kolkata', learner: null, product: null, skill: null },
      features: [], days: [], totalLearners: 3, learnersTruncated: false,
      learners: [
        { memberId: 'm-1', name: 'Neelesh', email: null, role: 'LEARNER', elevate: 5, interviews: 4, replay: 3, prepare: 3, practices: 15, lastActiveDay: '2026-12-01',
          scores: { elevate: { bestScore: 8.2, scoredAttempts: 3, bestAttemptDay: '2026-11-28' }, replay: { bestScore: 7.8, scoredAttempts: 3, bestAttemptDay: '2026-12-01' } } },
        { memberId: 'm-2', name: 'Asha', email: null, role: 'LEARNER', elevate: 2, interviews: 0, replay: 1, prepare: 0, practices: 3, lastActiveDay: '2026-12-01',
          scores: { elevate: empty(), replay: { bestScore: 0, scoredAttempts: 1, bestAttemptDay: '2026-12-01' } } },
        { memberId: 'm-3', name: 'Ravi', email: null, role: 'LEARNER', elevate: 0, interviews: 0, replay: 0, prepare: 0, practices: 0, lastActiveDay: null,
          scores: { elevate: empty(), replay: empty() } },
      ],
    }
    const html = renderToStaticMarkup(<LearnerActivityView data={data} />)
    expect(html).toContain('Neelesh: best Elevate score 8.2 out of 10')
    expect(html).toContain('3 scored')
    expect(html).toContain('Asha: best Replay score 0.0 out of 10')
    expect(html).toContain('Not scored')
    expect(html).toContain('No overall interview score')
    expect(html).toContain('Journey scoring is not applicable')
    expect(html).toContain('Ravi')
    expect(html).not.toContain('No learners match')
  })
})
