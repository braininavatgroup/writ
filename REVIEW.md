# Pull request review

<!-- shared review rules: start. Owned by braininavatgroup/repo-template REVIEW.md; change them there. -->
These rules apply in every Brain in a Vat repository.

- **Failed reads.** Flag a read that can fail, time out or come back partial and then continues as empty, zero, false or done. It is worst where the value decides money, a message or a deletion: there the code must refuse.
- **Lint exceptions.** An `allow-default:` comment names a test or an issue. Open the named test and flag the comment when that test does not make the read fail. Flag any line added to `tools/check-silent-defaults.unproven.txt`. In Python the same exception is a `# noqa` for `BLE001`, `E722`, `S110` or `S112`: flag a new one that names no test or issue.
- **Loosened checks.** Flag a change that weakens a check, threshold, timeout, permission rule or test, or skips one, unless the pull request shows evidence that the old value was wrong.
- **Effects a revert cannot undo.** Flag code that can send a message, move money, or delete or overwrite production data as soon as it merges, deploys or runs unattended, when the pull request description does not say so.
- **Secrets and personal data.** Flag a credential that can reach an argument, a log, an artifact or a page, and a person's private data committed to a public repository.

How to report what you find:

- **Show the evidence.** Cite the file and line that proves each finding, and say what goes wrong there. Leave out a suspicion the code does not show.
- **Skip what CI already checks.** Do not report what a required check in this repository already fails on, such as formatting, types or a lint rule.
- **Stop at five nits.** A nit is a remark on style, naming or wording that changes no behavior. Report at most five in a review, and say how many more there were.

When a rule here leads to a finding, name the rule and cite `REVIEW.md`.
<!-- shared review rules: end -->
