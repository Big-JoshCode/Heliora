# Clinical Safety and Escalation

Heliora treats clinical safety checks as decision support, not as a substitute for
clinician judgment. The UI must label every result as a safety check and preserve
the clinician's ability to review the underlying evidence.

## openFDA API integration

The medication safety service uses the openFDA drug endpoints for regulatory
product information:

- `https://api.fda.gov/drug/label.json` for approved labeling, boxed warnings,
  contraindications, and adverse-reaction text.
- `https://api.fda.gov/drug/event.json` for reported adverse events.

Requests are server-side, are limited to the minimum product or generic-name
query needed, and include a timeout. Product names are normalized before lookup;
the response is validated before any field is shown in the UI. openFDA data is
not a complete interaction database and must never be presented as a final
clinical determination.

### Fallback tables

When openFDA is unavailable, rate-limited, malformed, or returns no usable
result, Heliora uses the local fallback table maintained by
`src/services/drugInteractionService.ts`. The fallback is deliberately
conservative and covers known high-risk pairs and allergy cross-reactivity.

| Condition                   | Fallback behavior                                                               |
| --------------------------- | ------------------------------------------------------------------------------- |
| Network timeout or HTTP 5xx | Use local interaction rules and show a "fallback data" warning.                 |
| HTTP 429 or quota exhausted | Use local rules, back off, and do not retry in a tight loop.                    |
| Invalid/malformed response  | Reject the response, use local rules, and record a non-PHI telemetry error.     |
| No openFDA match            | Use local rules; show "No external match found" and keep the result reviewable. |
| Local rule match            | Display severity, rationale, and recommendation; require clinician review.      |

Fallback results must not be silently promoted to a definitive answer. If the
local table has no match, the UI must show an "Unable to verify" state and ask
the clinician to consult an authoritative drug reference.

## Doctor override audit requirements

A clinician may override a safety warning only when the override is clinically
appropriate and documented. Every override record must contain:

- clinician wallet address and display name;
- patient and encounter/record identifiers;
- the exact warning or rule that was overridden;
- a free-text rationale;
- the proposed medication or intervention;
- UTC timestamp;
- a signed, immutable audit entry or transaction hash when on-chain audit is
  available.

The rationale is required for severe warnings and must be at least a meaningful
clinical explanation, not a generic acknowledgement. The UI must make the
override visibly distinct from a normal acceptance and must retain the original
warning in the audit trail. Overrides are never anonymous and cannot be edited
after signing.

## Emergency escalation guidelines

Escalate immediately when a patient describes or a clinician observes any of the
following:

- chest pain with breathing difficulty, fainting, new neurologic deficit, or
  severe bleeding;
- suspected anaphylaxis or rapidly worsening airway compromise;
- suicidal intent with a plan or intent to harm another person;
- severe overdose or poisoning;
- a life-threatening medication interaction or contraindication.

For an emergency:

1. Stop the telemedicine workflow and advise the patient to call local emergency
   services or go to the nearest emergency department.
2. If the patient is in immediate danger and contact is still available, keep the
   patient on the line and involve local emergency dispatch where permitted.
3. Preserve only the minimum clinical facts needed for handoff.
4. Document the escalation time, symptoms, advice given, and outcome in the
   encounter record.
5. Do not wait for openFDA, an interaction database, or a non-emergency
   clinician-review queue.

Emergency escalation is a clinical safety workflow. It must remain available
even when external APIs or fallback lookups fail.
