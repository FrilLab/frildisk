# Architecture and capability gates

Popup/dashboard -> extension service worker -> validated document-scoped adapter -> browser storage APIs. The foundation implements only origin normalization and a read-only adapter contract. Navigation, sender validation, capability negotiation, partition identity and deletion contracts are tracked in #5.

Measurements are estimates; unknown is not zero. Do not add per-origin HTTP cache sizes, sum quota values or assume unpartitioned storage. Cookie retention is not login retention. A future cleanup plan must be scoped, confirmed, revalidated, protected-origin aware and fail closed. No browsingData permission is requested by this foundation.

#4 requires real Chromium tests for multiple origins, partitioning, locked files, large files, quota and permission failures. The lab is a starting fixture, not evidence that these cases passed.
