# Explicit Interview track selection

A fresh Interview setup starts with no tracks selected. Loading available question
coverage never preselects Automation Testing or another track. Start practice is
disabled until the learner selects at least one track and the existing question,
recording and unfinished-practice checks pass. A direct start handler also rejects
an empty track selection. Setup shows Select at least one track before starting.

Experience retains the preferred 2–5 year band when coverage supports it, otherwise
an available band. Difficulty and plan-based duration behavior remain in place.
Existing practices resume from their saved configuration. No API, question bank,
voice pipeline, recording or conversation behavior changes are included.

Validation: 21 existing setup, practice and Interview adapter checks passed. Web
build, typecheck and changed-file lint passed. This change affects pre-practice
selection only; it does not start a microphone/voice session during verification.
Production frontend release `6b945c222863a9964d0a670e52db22ea0417d3af`
completed on 7 December 2026 at 23:34:44 IST. The API and voice-agent processes
and protected configuration remained unchanged; 76 migrations were applied with
zero pending. Backup: `/home/ubuntu/spashtai-backups/required-interview-track-6b945c22-2026-12-07T18-03-39-445Z`.

Live KLSVDIT browser verification confirmed a fresh load shows Select track,
the required-selection message and disabled Start practice. Selecting Automation
Testing updates the selection and removes that message; deselecting restores
the empty selection, message and disabled button. Other existing start gates
remain active. No production practice or voice session was started.
Screenshot: `/private/tmp/spasht-required-interview-track-live.jpg`.
