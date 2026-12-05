# Release notes — continuum-system-tests 0.0.1

## Unreleased

- Extend the API Loop suite to verify structured `iterationCount` and effective `maxIterations` in active and stored run snapshots, including failures, zero-iteration loops, nested re-entry, and backend replacement of forged request values.
- Extend the Loop browser scenario to verify structured iteration counts while a run is active, at terminal state, and when reopened from the stored Workflow Runs tree. Assertions read the rendered iteration-count element and stored runtime fields rather than parsing progress messages.
