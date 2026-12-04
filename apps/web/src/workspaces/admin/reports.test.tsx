import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { LearnerActivityView, ProgressPulseView, type FeatureUsage } from './reports'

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
    expect(html).toContain('Neelesh: view 5 Elevate attempts')
    expect(html).toContain('Neelesh: view 3 Prepare journeys')
    expect(html).toContain('Asha: best Replay score 0.0 out of 10')
    expect(html).toContain('Not scored')
    expect(html).toContain('No overall interview score')
    expect(html).toContain('Journey scoring is not applicable')
    expect(html).toContain('Ravi')
    expect(html).not.toContain('No learners match')
  })
})


describe('Progress Pulse sample explanation', () => {
  it('separates two sessions from their six skill measurements', () => {
    const html = renderToStaticMarkup(<ProgressPulseView data={{
      range: {from:'2026-11-05',to:'2026-12-04',timeZone:'Asia/Kolkata',learner:null,product:null,skill:null},
      skills:[],days:[],learners:[{memberId:'m',name:'Example learner',email:null,role:'LEARNER',average:7.2,samples:6,scoredSessions:2,progress:[{source:'elevate',change:0.8,sessions:2,comparableSkills:5}],
        strongestSkill:{skill:'clarity',average:8.2},focusSkill:{skill:'structure',average:6.5},lastActiveDay:'2026-12-04'}],
    }} />)
    expect(html).toContain('Scored sessions')
    expect(html).toContain('Improvement')
    expect(html).not.toContain('Skill scores</th>')
    expect(html).toContain('Clarity · 8.2')
    expect(html).toContain('Structure · 6.5')
    expect(html).toContain('Average /10')
    expect(html).toContain('↑ +0.8')
    expect(html).toContain('Example learner: view 2 scored sessions')
  })
})
