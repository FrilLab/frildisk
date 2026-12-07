# Security policy

FrilDisk is pre-release. Report vulnerabilities privately via GitHub's Security tab (if private reporting is available), or contact support@frillab.com. Do not include real tokens, cookies, site data or exploit artifacts in public issues. Include the affected version, synthetic reproduction, impact and proposed mitigation. No response SLA is promised.

Design: least privilege; no external telemetry; no remote code; no deletion without verified scope and explicit user confirmation; fail closed for ambiguous origins or partitions. Never silently fall back to clearing all browser data. Treat all inspected content as untrusted.
