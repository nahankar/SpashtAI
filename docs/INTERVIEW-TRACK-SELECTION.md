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
Production web deployment and browser setup checks are pending SSH restoration.
Release publishes the frontend only, preserving the API and voice-agent processes.
