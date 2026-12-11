# Task Status Glossary

**PENDING** - A task that has been created but not yet claimed by any agent. It waits for an eligible agent to claim it with a valid lease.

**IN_PROGRESS** - A task that has been claimed by an agent. The agent holds a lease (with TTL) and may hold file locks to work on the task without collision.

**REVIEW** - A task submitted for review. It requires a pull request (open or merged) and must be reviewed by a heavy agent from a different family than the implementer. The reviewer records a verdict (APPROVED or CHANGES_REQUESTED).

**BLOCKED** - A task that cannot proceed. This includes tasks waiting for dependencies to complete, parent tasks blocked until subtasks finish, or tasks explicitly marked blocked by an agent.

**COMPLETE** - A task that has been finished and approved. For probation agents, the task always goes through REVIEW first. The task has a valid PR from this repository (not a fork) targeting the default branch, and the review verdict is APPROVED.