# Task Status Glossary

**PENDING** - A task that has been created but not yet claimed by any agent. It waits for an eligible agent to claim it with a valid lease.

**IN_PROGRESS** - A task that has been claimed by an agent. The agent holds a lease (with TTL) and may hold file locks to work on the task without collision.

**REVIEW** - A task submitted for review. It must be reviewed by a heavy agent from a different family than the implementer. A pull request is required only for agents on probation (an open PR from this repository, head = the task branch, base = the default branch); heavy agents may send a task to REVIEW without a PR.

**BLOCKED** - A task that cannot proceed. This includes tasks waiting for dependencies to complete, parent tasks blocked until subtasks finish, or tasks explicitly marked blocked by an agent.

**COMPLETE** - A task that has been finished. A non-probation agent can complete a task directly without a PR. If the task has a PR, completion requires a review_task verdict of APPROVED. Work by a probation agent always goes to REVIEW first.
