# Goals availability

`GET /api/goals/availability` requires the existing identity authentication and workspace binding.
It returns `200 { "available": boolean }`, with `Cache-Control: no-store`, for a valid caller.
The decision uses the same global switch, Personal grant, workspace entitlement and member access
as the Goals data routes. Disabled or ungranted Goals returns `available: false` without querying
or exposing goals, assignments or sessions. Missing/invalid identity retains 401; invalid workspace
context retains its existing error. Unexpected availability failures retain the normal server error.

The learner checks availability before requesting goal lists or session outcomes. Responses belong
to the person/workspace that requested them; a late response cannot trigger a data request or show
previous data after an identity switch. Direct Goals data requests remain denied when unavailable.

The existing goal read/write contracts and server authorization checks are unchanged. This separate
capability response avoids probing protected data routes and generating browser 403 errors during
ordinary Elevate use with the pilot disabled. No client availability check grants server access.
