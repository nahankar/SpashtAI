import type { AudienceInput } from './goalsAdminApi'

/** True while the chosen audience cannot be submitted yet (nothing selected). */
export const audienceIncomplete = (a: AudienceInput): boolean => (a.mode === 'rule' && a.selections.length === 0) || (a.mode === 'individual' && a.userIds.length === 0)
